import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { generateKeyPairSync, verify } from "node:crypto";
import type { Db } from "../src/db.js";
import { parseConfig } from "../src/config.js";
import type { DecisionService, NeedsPerson, Answered } from "../src/service.js";
import type { BranchCommit, ChangedFile, Commit, Forge, Protection, PullRequest, Verdict } from "../src/forge.js";
import { Gate, approvePr, listAlerts } from "../src/gate.js";
import { appJwt } from "../src/github.js";
import { freshService, testConfig } from "./helpers.js";

const REPO = "o/game";
const config = parseConfig({
  ...testConfig,
  review: { app_id: 1, repos: [{ name: REPO }], people: { shane: "human:S" } },
});

class FakeForge implements Forge {
  pulls: PullRequest[] = [];
  files = new Map<number, ChangedFile[]>();
  commits = new Map<number, Commit[]>();
  posted: { sha: string; verdict: Verdict }[] = [];
  prot: Protection = {
    check_required_from_app: true, check_required_any_source: false, pull_request_required: true,
    force_push_blocked: true, deletion_blocked: true, bypass_allowed: false,
  };
  branch: BranchCommit[] = [];
  async openPulls() { return this.pulls; }
  async pullFiles(_r: string, n: number) { return this.files.get(n) ?? []; }
  async pullCommits(_r: string, n: number) { return this.commits.get(n) ?? []; }
  async postVerdict(_r: string, sha: string, verdict: Verdict) { this.posted.push({ sha, verdict }); }
  async protection() { return this.prot; }
  async branchCommits() { return this.branch; }
  states = new Map<number, "open" | "merged" | "closed">();
  async pullState(_r: string, n: number) { return this.states.get(n) ?? "open"; }
}

let db: Db;
let service: DecisionService;
let forge: FakeForge;
let gate: Gate;

beforeEach(async () => {
  if (db) await db.end();
  ({ db, service } = await freshService(config));
  forge = new FakeForge();
  gate = new Gate(db, service, config, forge);
});
afterAll(async () => {
  await db?.end();
});

let n = 0;
function pr(author: string, files: (string | ChangedFile)[], messages: string[] = ["Change"], sha = `sha${++n}`): PullRequest {
  const number = n;
  const p = { repo: REPO, number, title: `PR ${number}`, head_sha: sha, base_ref: "main", author, url: `https://x/${number}` };
  forge.pulls.push(p);
  forge.files.set(number, files.map((f) => (typeof f === "string" ? { path: f } : f)));
  forge.commits.set(number, messages.map((m, i) => ({ sha: `${sha}-${i}`, message: m })));
  return p;
}

async function receiptInUi(): Promise<string> {
  await service.addRuling({ question: "Which font for UI text?", answer: "pixel-8", why: "Retro.", kind: "rule", area: "ui" }, "human:S");
  const a = (await service.ask({ question: "Which font for UI text?", area: "ui" }, "agent:claude-code")) as Answered;
  return a.receipt;
}

describe("judging an agent's PR", () => {
  it("fails an Enforce change without a receipt, and says how to fix it", async () => {
    const j = await gate.judge(pr("bot", ["src/ui/menu.ts"]));
    expect(j).toMatchObject({ state: "fail", flow: "agent" });
    expect(j.summary).toMatch(/Arbiter-Receipt/);
    expect(j.summary).toMatch(/arbiter prs approve o\/game#\d+/);
  });

  it("passes with a receipt for the area in a commit message", async () => {
    const receipt = await receiptInUi();
    const j = await gate.judge(pr("bot", ["src/ui/menu.ts"], ["Add menu", `Tweak\n\nArbiter-Receipt: ${receipt}`]));
    expect(j).toMatchObject({ state: "pass" });
  });

  it("counts a receipt for one PR only", async () => {
    const receipt = await receiptInUi();
    const first = pr("bot", ["src/ui/menu.ts"], [`Add menu\n\nArbiter-Receipt: ${receipt}`]);
    expect((await gate.judge(first)).state).toBe("pass");
    // Judging the same PR again keeps its claim.
    expect((await gate.judge(first)).state).toBe("pass");

    const second = pr("bot", ["src/ui/other.ts"], [`Reuse\n\nArbiter-Receipt: ${receipt}`]);
    const j = await gate.judge(second);
    expect(j.state).toBe("fail");
    expect(j.summary).toMatch(new RegExp(`already used by o/game#${first.number} \\(open\\)`));

    // Merged: still refused.
    forge.states.set(first.number, "merged");
    expect((await gate.judge(second)).summary).toMatch(/\(merged\)/);
  });

  it("lets a receipt move on once its PR is closed without merging", async () => {
    const receipt = await receiptInUi();
    const ask = receipt.startsWith("rcpt.") ? (await service.verifyReceipt(receipt)).payload!.ask : receipt;
    const first = pr("bot", ["src/ui/menu.ts"], [`Add menu\n\nArbiter-Ask: ${ask}`]);
    expect((await gate.judge(first)).state).toBe("pass");
    forge.states.set(first.number, "closed");
    const second = pr("bot", ["src/ui/menu.ts"], [`Try again\n\nArbiter-Receipt: ${receipt}`]);
    expect((await gate.judge(second)).state).toBe("pass");
    // The claim moved, so the first PR can't use it if it is reopened.
    forge.states.set(second.number, "open");
    expect((await gate.judge(first)).state).toBe("fail");
  });

  it("holds paths that match no area to Enforce", async () => {
    const j = await gate.judge(pr("bot", ["newdir/sneaky.ts"]));
    expect(j.state).toBe("fail");
    expect(j.areas[0]).toMatchObject({ area: "general", mode: "enforce", verdict: "block" });
  });

  it("counts both sides of a rename", async () => {
    const j = await gate.judge(pr("bot", [{ path: "lab/menu.ts", previous_path: "src/ui/menu.ts" }]));
    expect(j.state).toBe("fail");
    expect(j.areas.find((a) => a.area === "ui")?.verdict).toBe("block");
  });

  it("waits while the question is with a person", async () => {
    const q = (await service.ask({ question: "Should the shop button glow?", area: "ui" }, "agent:claude-code")) as NeedsPerson;
    const j = await gate.judge(pr("bot", ["src/ui/shop.ts"], [`Shop\n\nArbiter-Ask: ${q.ask_id}`]));
    expect(j.state).toBe("waiting");
  });

  it("passes when the owner approves, but only for that commit", async () => {
    const p = pr("bot", ["src/ui/menu.ts"]);
    await gate.poll();
    await approvePr(db, service, `${REPO}#${p.number}`, "human:S", "Small, fine.");
    expect((await gate.judge(p)).state).toBe("pass");
    expect((await gate.judge({ ...p, head_sha: "newpush" })).state).toBe("fail");
  });

  it("doesn't take an agent's approval", async () => {
    const p = pr("bot", ["src/ui/menu.ts"]);
    await gate.poll();
    await expect(approvePr(db, service, `${REPO}#${p.number}`, "agent:claude-code", "Looks fine")).rejects.toThrow(/Only people/);
  });
});

describe("judging a person's PR", () => {
  it("waits for the owner to confirm the decisions, then records them as rulings", async () => {
    const p = pr("shane", ["src/ui/menu.ts"]);
    expect((await gate.judge(p))).toMatchObject({ state: "waiting", flow: "person" });
    await gate.poll();
    const r = await approvePr(db, service, `${REPO}#${p.number}`, "human:S", "Menus use tabs.", { decisions: ["Menus use tabs, not a list"] });
    expect(r.rulings).toEqual(["D-0001"]);
    expect(await service.getRuling("D-0001")).toMatchObject({ answer: "Menus use tabs, not a list", decided_by: "human:S", status: "active" });
    expect((await gate.judge(p)).state).toBe("pass");
  });

  it("holds a person's PR to agent rules when an agent helped write it", async () => {
    const p = pr("shane", ["src/ui/menu.ts"], ["Add menu\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"]);
    const j = await gate.judge(p);
    expect(j).toMatchObject({ state: "fail", flow: "agent" });
    expect(j.summary).toMatch(/An agent helped write this PR/);
    const receipt = await receiptInUi();
    const q = pr("shane", ["src/ui/menu.ts"], [`Add menu\n\nArbiter-Receipt: ${receipt}\nCo-Authored-By: Claude <noreply@anthropic.com>`]);
    expect((await gate.judge(q)).state).toBe("pass");
  });

  it("passes when nothing in Enforce changed", async () => {
    expect((await gate.judge(pr("shane", ["lab/x.ts"]))).state).toBe("pass");
  });
});

describe("break glass", () => {
  it("passes the check and raises an alert to review", async () => {
    const p = pr("bot", ["src/ui/menu.ts", "art/duck.png"]);
    await gate.poll();
    await approvePr(db, service, `${REPO}#${p.number}`, "human:S", "Prod is down.", { breakGlass: true });
    expect(await gate.judge(p)).toMatchObject({ state: "pass", title: expect.stringMatching(/break glass/) });
    expect(await listAlerts(db)).toMatchObject([{ kind: "break_glass" }]);
  });
});

describe("polling", () => {
  it("posts the check only when the verdict changes", async () => {
    const p = pr("bot", ["src/ui/menu.ts"]);
    await gate.poll();
    await gate.poll();
    expect(forge.posted).toHaveLength(1);
    expect(forge.posted[0]).toMatchObject({ sha: p.head_sha, verdict: { state: "fail" } });
    await approvePr(db, service, `${REPO}#${p.number}`, "human:S", "Fine.");
    await gate.poll();
    expect(forge.posted.map((x) => x.verdict.state)).toEqual(["fail", "pass"]);
  });
});

describe("posture", () => {
  it("raises an alert for each gap, and resolves it when fixed", async () => {
    forge.prot = { ...forge.prot, check_required_from_app: false, check_required_any_source: true, bypass_allowed: true };
    const [r] = await gate.posture();
    expect(r!.problems).toHaveLength(2);
    expect((await listAlerts(db)).length).toBe(2);
    forge.prot = { ...forge.prot, check_required_from_app: true, check_required_any_source: false, bypass_allowed: false };
    await gate.posture();
    expect(await listAlerts(db)).toHaveLength(0);
  });

  it("names the plan when GitHub refuses rulesets on a private repo", async () => {
    forge.protection = async () => {
      throw new Error("GitHub GET /rules: 403 Upgrade to GitHub Pro or make this repository public to enable this feature.");
    };
    expect((await gate.posture())[0]!.problems[0]).toMatch(/GitHub Pro/);
  });

  it("flags direct pushes and merges without a pass, but not history from before the first run", async () => {
    forge.branch = [{ sha: "old", pulls: [] }];
    expect((await gate.posture())[0]!.unguarded_commits).toEqual([]);

    const good = pr("bot", ["lab/x.ts"]);
    await gate.poll(); // judged and passed
    forge.branch = [
      { sha: "direct", pulls: [] },
      { sha: "m1", pulls: [{ number: good.number, head_sha: good.head_sha }] },
      { sha: "m2", pulls: [{ number: 999, head_sha: "never-judged" }] },
    ];
    expect((await gate.posture())[0]!.unguarded_commits).toEqual(["direct", "m2"]);
    expect((await listAlerts(db)).map((a) => (a as { kind: string }).kind).sort()).toEqual(["unguarded_commit", "unguarded_merge"]);
  });
});

describe("GitHub App sign-in", () => {
  it("makes an RS256 JWT GitHub can verify", () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwt = appJwt(6211217, privateKey, 1_700_000_000);
    const [h, p, sig] = jwt.split(".");
    expect(JSON.parse(Buffer.from(h!, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    expect(JSON.parse(Buffer.from(p!, "base64url").toString())).toEqual({ iat: 1_699_999_940, exp: 1_700_000_540, iss: "6211217" });
    expect(verify("RSA-SHA256", Buffer.from(`${h}.${p}`), publicKey, Buffer.from(sig!, "base64url"))).toBe(true);
  });
});
