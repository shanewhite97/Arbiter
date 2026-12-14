import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import type { Db } from "../src/db.js";
import type { DecisionService, NeedsPerson, Answered } from "../src/service.js";
import { bypassReason, claudeHookOutput, commits, filesFromToolCall, receiptsFromMessage, relativePaths } from "../src/enforce.js";
import { installHooks, mergeClaudeSettings, HOOK_MARKER } from "../src/install.js";
import { freshService } from "./helpers.js";

let db: Db;
let service: DecisionService;

beforeEach(async () => {
  if (db) await db.end();
  ({ db, service } = await freshService());
});
afterAll(async () => {
  await db?.end();
});

const AGENT = "agent:claude-code";
const OTHER = "agent:antigravity";
const OWNER = "human:S";

async function answeredInUi(by = AGENT): Promise<Answered> {
  await service.addRuling({ question: "Which font for UI text?", answer: "pixel-8", why: "Retro look.", kind: "rule", area: "ui" }, OWNER);
  const r = await service.ask({ question: "Which font for UI text?", area: "ui" }, by);
  expect(r.status).toBe("answered");
  return r as Answered;
}

describe("checking a change before an edit", () => {
  it("blocks an Enforce area until the agent has asked there", async () => {
    const before = await service.checkChange({ paths: ["src/ui/menu.ts"] }, AGENT);
    expect(before.verdict).toBe("block");
    expect(before.message).toMatch(/Enforce mode.*call the Arbiter ask tool.*area "ui"/s);

    const a = await answeredInUi();
    const after = await service.checkChange({ paths: ["src/ui/menu.ts"] }, AGENT);
    expect(after).toMatchObject({ verdict: "allow", areas: [{ area: "ui", covered_by: [a.ask_id] }] });
  });

  it("only counts the caller's own asks", async () => {
    await answeredInUi(OTHER);
    expect((await service.checkChange({ paths: ["src/ui/menu.ts"] }, AGENT)).verdict).toBe("block");
  });

  it("only counts asks in the same area", async () => {
    await answeredInUi();
    const r = await service.checkChange({ paths: ["src/ui/menu.ts", "art/duck.png"] }, AGENT);
    expect(r.verdict).toBe("block");
    expect(r.areas.find((x) => x.area === "art")?.verdict).toBe("block");
    expect(r.areas.find((x) => x.area === "ui")?.verdict).toBe("allow");
  });

  it("warns in Advise areas and ignores Record areas", async () => {
    expect((await service.checkChange({ paths: ["README.md"] }, AGENT)).verdict).toBe("warn");
    expect((await service.checkChange({ paths: ["lab/x.ts"] }, AGENT)).verdict).toBe("allow");
  });

  it("holds an edit while a person hasn't answered, then lets it through", async () => {
    const q = (await service.ask({ question: "Should the shop button glow?", area: "ui" }, AGENT)) as NeedsPerson;
    expect(q.status).toBe("needs_person");
    const waiting = await service.checkChange({ paths: ["src/ui/shop.ts"] }, AGENT);
    expect(waiting).toMatchObject({ verdict: "block", areas: [{ waiting_on: [q.escalation_id] }] });
    expect(waiting.message).toMatch(/Waiting on a person/);
    await service.answer({ escalation_id: q.escalation_id, answer: "No", why: "Too busy." }, AGENT);
    expect((await service.checkChange({ paths: ["src/ui/shop.ts"] }, AGENT)).verdict).toBe("block");
    await service.confirmAnswer(q.escalation_id, OWNER);
    expect((await service.checkChange({ paths: ["src/ui/shop.ts"] }, AGENT)).verdict).toBe("allow");
  });

  it("doesn't let a logged decision stand in for asking in Enforce areas", async () => {
    await service.logDecision({ question: "Which padding for buttons?", choice: "8px", why: "Looks fine.", area: "ui" }, AGENT);
    expect((await service.checkChange({ paths: ["src/ui/button.ts"] }, AGENT)).verdict).toBe("block");
    await service.logDecision({ question: "Which README heading?", choice: "Setup", why: "Clear." }, AGENT);
    expect((await service.checkChange({ paths: ["README.md"] }, AGENT)).verdict).toBe("allow");
  });
});

describe("checking a commit's receipts", () => {
  it("passes with a receipt for the area and blocks without one", async () => {
    const a = await answeredInUi();
    expect((await service.checkChange({ paths: ["src/ui/a.ts"], receipts: [] }, AGENT)).verdict).toBe("block");
    expect((await service.checkChange({ paths: ["src/ui/a.ts"], receipts: [a.receipt] }, AGENT)).verdict).toBe("allow");
    expect((await service.checkChange({ paths: ["src/ui/a.ts"], receipts: [a.ask_id] }, OWNER)).verdict).toBe("allow");
  });

  it("uses only the receipts given, not recent asks", async () => {
    await answeredInUi();
    expect((await service.checkChange({ paths: ["src/ui/a.ts"], receipts: [] }, AGENT)).verdict).toBe("block");
  });

  it("reports forged receipts and unknown asks", async () => {
    const a = await answeredInUi();
    const forged = a.receipt.slice(0, -4) + "AAAA";
    const r = await service.checkChange({ paths: ["src/ui/a.ts"], receipts: [forged, "ask_nope"] }, AGENT);
    expect(r.verdict).toBe("block");
    expect(r.invalid_receipts.map((x) => x.reason)).toEqual(["bad signature or malformed receipt", "ask not in the service log"]);
    expect(r.message).toMatch(/Arbiter-Receipt/);
  });
});

describe("hook helpers", () => {
  it("reads receipts and ask ids from commit trailers", () => {
    const msg = "Add shop\n\nBody text.\n\nArbiter-Receipt: rcpt.abc.def\narbiter-ask: ask_123\nNot-Arbiter: x\n";
    expect(receiptsFromMessage(msg)).toEqual(["rcpt.abc.def", "ask_123"]);
  });

  it("finds the files a tool call changes, relative to the repo", () => {
    expect(filesFromToolCall("Edit", { file_path: "/r/src/ui/a.ts" })).toEqual(["/r/src/ui/a.ts"]);
    expect(filesFromToolCall("NotebookEdit", { notebook_path: "/r/n.ipynb" })).toEqual(["/r/n.ipynb"]);
    expect(filesFromToolCall("Bash", { command: "ls" })).toEqual([]);
    expect(relativePaths("/r", ["/r/src/ui/a.ts", "/elsewhere/x.ts", "art/b.png"])).toEqual(["src/ui/a.ts", "art/b.png"]);
  });

  it("stops agents skipping or changing the checks", () => {
    const bash = (command: string) => bypassReason("Bash", { command }, "/r");
    expect(bash("git commit --no-verify -m x")).toMatch(/--no-verify/);
    expect(bash("git commit -nm x")).toMatch(/-n/);
    expect(bash("git -c core.hooksPath=/dev/null commit -m x")).toMatch(/hooksPath/);
    expect(bash("rm .git/hooks/commit-msg")).toMatch(/git hooks/);
    expect(bash("echo {} > .claude/settings.local.json")).toMatch(/Claude Code settings/);
    expect(bash("git commit -m 'Add -n flag docs' --amend")).toBeNull();
    expect(bash("git commit -am 'Fix menu'")).toBeNull();
    expect(bash("npm test")).toBeNull();
    expect(bypassReason("Write", { file_path: "/r/.git/hooks/commit-msg" }, "/r")).toMatch(/enforced/);
    expect(bypassReason("Edit", { file_path: "/r/.claude/settings.local.json" }, "/r")).toMatch(/enforced/);
    expect(bypassReason("Edit", { file_path: "/r/src/ui/a.ts" }, "/r")).toBeNull();
  });

  it("denies on block, adds context on warn and stays quiet on allow", () => {
    const base = { areas: [], invalid_receipts: [], message: "m" };
    expect(claudeHookOutput({ ...base, verdict: "block" })).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    const warn = claudeHookOutput({ ...base, verdict: "warn" }) as { hookSpecificOutput: Record<string, unknown> };
    expect(warn.hookSpecificOutput.additionalContext).toBe("Arbiter: m");
    expect(warn.hookSpecificOutput.permissionDecision).toBeUndefined();
    expect(claudeHookOutput({ ...base, verdict: "allow" })).toBeNull();
  });

  it("merges into Claude Code settings without losing other hooks, and replaces its own", () => {
    const existing = {
      model: "opus",
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "lint.sh" }] }] },
    };
    const once = mergeClaudeSettings(existing, `node cli.js ${HOOK_MARKER} --url a`);
    const twice = mergeClaudeSettings(once, `node cli.js ${HOOK_MARKER} --url b`);
    expect(twice.model).toBe("opus");
    expect(twice.hooks!.PreToolUse).toEqual([
      { matcher: "Bash", hooks: [{ type: "command", command: "lint.sh" }] },
      { matcher: "Edit|Write|MultiEdit|NotebookEdit|Bash", hooks: [{ type: "command", command: `node cli.js ${HOOK_MARKER} --url b` }] },
    ]);
  });
});

describe("installing into a repo", () => {
  const repo = () => {
    const dir = mkdtempSync(join(tmpdir(), "arbiter-repo-"));
    const g = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    g("init", "-q");
    g("config", "user.email", "t@example.com");
    g("config", "user.name", "T");
    return { dir, g };
  };

  it("writes the commit-msg hook and Claude Code settings, and keeps the settings out of git", () => {
    const { dir } = repo();
    const lines = installHooks({ repo: dir, cli: "/x/dist/cli.js", url: "http://127.0.0.1:7300", tokenFile: "/home/s/.config/arbiter/token" });
    expect(lines).toHaveLength(2);
    const hook = join(dir, ".git", "hooks", "commit-msg");
    expect(readFileSync(hook, "utf8")).toContain(`exec node '/x/dist/cli.js' hook commit-msg "$1"`);
    expect(statSync(hook).mode & 0o111).toBeTruthy();
    expect(readFileSync(join(dir, ".claude", "settings.local.json"), "utf8")).toContain(HOOK_MARKER);
    expect(readFileSync(join(dir, ".git", "info", "exclude"), "utf8")).toContain(".claude/settings.local.json");
  });

  it("won't replace someone else's commit-msg hook without --force", () => {
    const { dir } = repo();
    writeFileSync(join(dir, ".git", "hooks", "commit-msg"), "#!/bin/sh\necho mine\n");
    const lines = installHooks({ repo: dir, cli: "/x/cli.js", url: "u", tokenFile: "t" });
    expect(lines[0]).toMatch(/already exists/);
    expect(readFileSync(join(dir, ".git", "hooks", "commit-msg"), "utf8")).toContain("echo mine");
  });

  it("lists commits with their files and receipts", () => {
    const { dir, g } = repo();
    writeFileSync(join(dir, "a.txt"), "a");
    g("add", ".");
    g("commit", "-q", "-m", "First\n\nArbiter-Receipt: rcpt.x.y");
    writeFileSync(join(dir, "b.txt"), "b");
    g("add", ".");
    g("commit", "-q", "-m", "Second");
    const list = commits(dir, undefined, 10);
    expect(list.map((c) => [c.subject, c.files, c.receipts])).toEqual([
      ["First", ["a.txt"], ["rcpt.x.y"]],
      ["Second", ["b.txt"], []],
    ]);
  });
});
