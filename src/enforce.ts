import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { CheckResult } from "./service.js";

// The client side of enforcement: what runs inside the governed repo, on the
// developer's machine, and asks a running Arbiter service for a verdict.

export const DEFAULT_URL = "http://127.0.0.1:7300";
export const DEFAULT_TOKEN_FILE = join(homedir(), ".config", "arbiter", "token");

/** Reads the token from ARBITER_TOKEN, or from a file (by default ~/.config/arbiter/token). */
export function readToken(tokenFile = DEFAULT_TOKEN_FILE): string {
  const fromEnv = process.env.ARBITER_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  if (existsSync(tokenFile)) {
    const t = readFileSync(tokenFile, "utf8").trim();
    if (t) return t;
  }
  throw new Error(`No Arbiter token. Set ARBITER_TOKEN or put the agent's token in ${tokenFile}.`);
}

export async function check(url: string, token: string, paths: string[], receipts?: string[]): Promise<CheckResult> {
  const res = await fetch(`${url}/v1/check`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(receipts ? { paths, receipts } : { paths }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Arbiter ${res.status}: ${text}`);
  return JSON.parse(text) as CheckResult;
}

/** Receipts and ask ids from a commit message's Arbiter-Receipt and Arbiter-Ask trailers. */
export function receiptsFromMessage(message: string): string[] {
  const out: string[] = [];
  for (const m of message.matchAll(/^Arbiter-(?:Receipt|Ask):[ \t]*(\S+)[ \t]*$/gim)) out.push(m[1]!);
  return out;
}

/** The files a Claude Code tool call is about to change. */
export function filesFromToolCall(toolName: string, toolInput: Record<string, unknown> | undefined): string[] {
  if (!toolInput) return [];
  if (["Edit", "Write", "MultiEdit"].includes(toolName) && typeof toolInput.file_path === "string") return [toolInput.file_path];
  if (toolName === "NotebookEdit" && typeof toolInput.notebook_path === "string") return [toolInput.notebook_path];
  return [];
}

/** Paths relative to the repo root, with forward slashes. Paths outside the root are dropped: they aren't governed. */
export function relativePaths(root: string, files: string[]): string[] {
  const out: string[] = [];
  for (const f of files) {
    const rel = relative(root, isAbsolute(f) ? f : resolve(root, f));
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) continue;
    out.push(rel.split(sep).join("/"));
  }
  return out;
}

const PROTECTED_FILES = [/^\.git\//, /^\.claude\/settings(\.local)?\.json$/];
const BYPASS_COMMANDS: [RegExp, string][] = [
  [/--no-verify\b/, "skips git hooks (--no-verify)"],
  [/\bgit\b[^;&|\n]*\bcommit\b[^;&|\n]*\s-[a-zA-Z]*n[a-zA-Z]*(\s|$)/, "skips git hooks (git commit -n)"],
  [/core\.hooksPath/i, "changes where git looks for hooks (core.hooksPath)"],
  [/\.git\/hooks/, "touches git hooks"],
  [/\.claude\/settings(\.local)?\.json/, "touches the Claude Code settings that hold Arbiter's hook"],
];

/**
 * Why a tool call would get round Arbiter's checks, or null. Agents may not skip
 * the commit hook, turn hooks off, or edit the hooks and settings that enforce
 * the rules. A person can still do these in their own terminal.
 */
export function bypassReason(toolName: string, toolInput: Record<string, unknown> | undefined, root: string): string | null {
  if (toolName === "Bash" && typeof toolInput?.command === "string") {
    // Quoted text (a commit message) is blanked first, so "-n" in a message isn't read as a flag.
    const unquoted = toolInput.command.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''");
    for (const [re, what] of BYPASS_COMMANDS) {
      if (re.test(toolInput.command) && (!what.includes("commit -n") || re.test(unquoted))) return `This command ${what}.`;
    }
    return null;
  }
  for (const p of relativePaths(root, filesFromToolCall(toolName, toolInput))) {
    if (PROTECTED_FILES.some((re) => re.test(p))) return `${p} is part of how Arbiter's checks are enforced.`;
  }
  return null;
}

export function claudeHookBypass(reason: string): object {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason:
        `Arbiter: ${reason} Agents may not skip or change Arbiter's checks. ` +
        "If a check is wrong, tell the person; they can run the command themselves.",
    },
  };
}

/**
 * What the Claude Code PreToolUse hook prints. A block denies the tool call and
 * tells the agent what to do; a warning adds context and lets the normal
 * permission flow carry on; anything else prints nothing.
 */
export function claudeHookOutput(result: CheckResult): object | null {
  if (result.verdict === "block") {
    return {
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `Arbiter: ${result.message}` },
    };
  }
  if (result.verdict === "warn") {
    return { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: `Arbiter: ${result.message}` } };
  }
  return null;
}

export function claudeHookUnreachable(url: string, error: unknown): object {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason:
        `Arbiter isn't reachable at ${url} (${(error as Error).message}), so this edit can't be checked. ` +
        "Tell the person: start it with `docker compose up -d` in the Arbiter repo.",
    },
  };
}

// --- git ---------------------------------------------------------------------

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

export function repoRoot(cwd: string): string {
  return git(cwd, ["rev-parse", "--show-toplevel"]).trim();
}

export function stagedFiles(cwd: string): string[] {
  return git(cwd, ["diff", "--cached", "--name-only", "--no-renames"]).split("\n").filter(Boolean);
}

export interface CommitInfo {
  sha: string;
  subject: string;
  files: string[];
  receipts: string[];
}

/** Non-merge commits in a range (or the last `max` commits on HEAD), oldest first. */
export function commits(cwd: string, range: string | undefined, max: number): CommitInfo[] {
  const shas = git(cwd, ["rev-list", "--no-merges", "--reverse", ...(range ? [range] : [`--max-count=${max}`, "HEAD"])])
    .split("\n").filter(Boolean);
  return shas.map((sha) => {
    const body = git(cwd, ["log", "-1", "--format=%B", sha]);
    const files = git(cwd, ["show", "--name-only", "--no-renames", "--format=", sha]).split("\n").filter(Boolean);
    return { sha, subject: body.split("\n")[0] ?? "", files, receipts: receiptsFromMessage(body) };
  });
}
