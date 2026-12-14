import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const HOOK_MARKER = "hook claude-code";
const TOOL_MATCHER = "Edit|Write|MultiEdit|NotebookEdit|Bash";

export interface InstallOptions {
  repo: string;
  /** Absolute path of the built CLI (dist/cli.js). */
  cli: string;
  url: string;
  tokenFile: string;
  force?: boolean;
}

function sh(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function commitMsgScript(o: Pick<InstallOptions, "cli" | "url" | "tokenFile">): string {
  return [
    "#!/bin/sh",
    "# Installed by Arbiter: commits that change Enforce areas need an Arbiter-Receipt trailer.",
    "# Skip once with git commit --no-verify; `arbiter check-receipts` will still list the commit.",
    `exec node ${sh(o.cli)} hook commit-msg "$1" --url ${sh(o.url)} --token-file ${sh(o.tokenFile)}`,
    "",
  ].join("\n");
}

export function claudeHookCommand(o: Pick<InstallOptions, "cli" | "url" | "tokenFile">): string {
  return `node ${sh(o.cli)} ${HOOK_MARKER} --url ${sh(o.url)} --token-file ${sh(o.tokenFile)}`;
}

type Settings = { hooks?: Record<string, { matcher?: string; hooks: { type: string; command: string }[] }[]> } & Record<string, unknown>;

/** Adds Arbiter's PreToolUse hook to Claude Code settings, replacing an earlier Arbiter hook and keeping everything else. */
export function mergeClaudeSettings(existing: Settings, command: string): Settings {
  const settings: Settings = structuredClone(existing);
  settings.hooks ??= {};
  const pre = (settings.hooks.PreToolUse ?? [])
    .map((m) => ({ ...m, hooks: m.hooks.filter((h) => !h.command.includes(HOOK_MARKER)) }))
    .filter((m) => m.hooks.length > 0);
  pre.push({ matcher: TOOL_MATCHER, hooks: [{ type: "command", command }] });
  settings.hooks.PreToolUse = pre;
  return settings;
}

/** Installs the git commit-msg hook and the Claude Code hook in a governed repo. Returns what it did. */
export function installHooks(o: InstallOptions): string[] {
  const done: string[] = [];
  const git = (args: string[]) => execFileSync("git", args, { cwd: o.repo, encoding: "utf8" }).trim();
  const gitDir = git(["rev-parse", "--absolute-git-dir"]);

  let hooksPath = "";
  try {
    hooksPath = git(["config", "core.hooksPath"]);
  } catch {
    // not set
  }
  if (hooksPath) {
    done.push(
      `git uses core.hooksPath (${hooksPath}), so the commit-msg hook was not written. Add this line to its commit-msg hook:\n` +
      commitMsgScript(o).split("\n")[3],
    );
  } else {
    const hook = join(gitDir, "hooks", "commit-msg");
    if (existsSync(hook) && !readFileSync(hook, "utf8").includes("Installed by Arbiter") && !o.force) {
      done.push(`${hook} already exists and isn't Arbiter's. Rerun with --force to replace it.`);
    } else {
      mkdirSync(dirname(hook), { recursive: true });
      writeFileSync(hook, commitMsgScript(o));
      chmodSync(hook, 0o755);
      done.push(`Wrote the git commit-msg hook: ${hook}`);
    }
  }

  const settingsFile = join(o.repo, ".claude", "settings.local.json");
  const existing = existsSync(settingsFile) ? (JSON.parse(readFileSync(settingsFile, "utf8")) as Settings) : {};
  mkdirSync(dirname(settingsFile), { recursive: true });
  writeFileSync(settingsFile, `${JSON.stringify(mergeClaudeSettings(existing, claudeHookCommand(o)), null, 2)}\n`);
  done.push(`Added the Claude Code hook: ${settingsFile}`);

  // The settings file holds machine paths, so keep it out of the repo without touching .gitignore.
  const exclude = join(gitDir, "info", "exclude");
  const line = ".claude/settings.local.json";
  if (!existsSync(exclude) || !readFileSync(exclude, "utf8").split("\n").includes(line)) {
    mkdirSync(dirname(exclude), { recursive: true });
    appendFileSync(exclude, `${line}\n`);
  }
  return done;
}
