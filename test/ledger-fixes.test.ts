import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db.js";
import type { DecisionService, NeedsPerson, Answered } from "../src/service.js";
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
const OWNER = "human:S";

describe("overrule", () => {
  it("keeps a rule a rule, with its title, tags, stakes and constraints", async () => {
    const rule = await service.addRuling(
      {
        question: "Must rate rules have property tests?", answer: "Yes; active is never below AFK", why: "Invariants catch edge cases.",
        kind: "rule", title: "Rules get properties", scope: ["testing"], stakes: "high",
        context: { options_considered: [{ option: "Examples only", chosen: false }], constraints: ["Simulation core is pure"] },
      },
      OWNER,
    );
    const next = await service.overrule(rule.id, "Yes; active is always above AFK", "The brief says active is strictly faster.", OWNER);
    expect(next).toMatchObject({ id: "R-002", kind: "rule", title: "Rules get properties", scope: ["testing"], stakes: "high", supersedes: rule.id });
    expect(next.context).toMatchObject({ constraints: ["Simulation core is pure"], options_considered: [] });
    expect(await service.getRuling(rule.id)).toMatchObject({ status: "superseded", outcome: { result: "overturned", replaced_by: "R-002" } });
  });

  it("takes a new title when given, and refuses retired rulings", async () => {
    const r = await service.addRuling({ question: "Which font for prices?", answer: "pixel-8", why: "Retro." }, OWNER);
    const next = await service.overrule(r.id, "numeric-mono", "Aligned digits.", OWNER, { title: "Monospaced prices" });
    expect(next.title).toBe("Monospaced prices");
    await expect(service.overrule(r.id, "x", "again", OWNER)).rejects.toThrow(/superseded/);
  });
});

describe("retract", () => {
  it("withdraws a test ruling and the model answers built on it", async () => {
    const q = (await service.ask({ question: "Which font for item prices?", options: ["pixel-8", "sans"] }, AGENT)) as NeedsPerson;
    const { ruling_id } = await service.answer({ escalation_id: q.escalation_id, answer: "pixel-8", why: "Testing Arbiter." }, OWNER);
    const modelAnswer = (await service.ask({ question: "Which font for item prices?", options: ["pixel-8", "sans"] }, AGENT)) as Answered;
    expect(modelAnswer.status).toBe("answered");

    const out = await service.retract(ruling_id, "Test ruling", OWNER);
    expect(out.retracted.sort()).toEqual([ruling_id, modelAnswer.ruling_id].sort());
    expect(await service.getRuling(ruling_id)).toMatchObject({ status: "expired", outcome: { result: "retracted", reason: "Test ruling" } });
    const after = await service.ask({ question: "Which font for item prices?", options: ["pixel-8", "sans"] }, AGENT);
    expect(after).toMatchObject({ status: "needs_person", reason: "novel" });
    await expect(service.retract(ruling_id, "again", OWNER)).rejects.toThrow(/No active ruling/);
  });
});

describe("open questions", () => {
  const OPEN = "Can later-region currencies extend activity upgrades?";

  it("are recorded once, and asks about them say so", async () => {
    const o = await service.recordOpenQuestion({ question: OPEN, notes: "Yes for Renovations; unsure for activity upgrades." }, AGENT);
    expect(o).toMatchObject({ id: "O-001", status: "open" });
    expect(await service.recordOpenQuestion({ question: OPEN }, AGENT)).toMatchObject({ id: "O-001", status_note: "already recorded" });

    const r = (await service.ask({ question: OPEN }, AGENT)) as NeedsPerson;
    expect(r).toMatchObject({ status: "needs_person", reason: "open_question", open_question: { id: "O-001" } });
    expect(r.next_step).toContain("hasn't decided yet");
    expect(r.next_step).toContain("unsure for activity upgrades");
  });

  it("are closed by the answer to an ask about them", async () => {
    await service.recordOpenQuestion({ question: OPEN }, AGENT);
    const r = (await service.ask({ question: OPEN }, AGENT)) as NeedsPerson;
    const { ruling_id } = await service.answer({ escalation_id: r.escalation_id, answer: "No", why: "Keeps activity upgrades simple." }, OWNER);
    expect(await service.getOpenQuestion("O-001")).toMatchObject({ status: "decided", ruling_id });
    expect(await service.listOpenQuestions()).toHaveLength(0);
  });

  it("can be dropped", async () => {
    await service.recordOpenQuestion({ question: OPEN }, AGENT);
    expect(await service.closeOpenQuestion("O-001", { dropped: true })).toMatchObject({ status: "dropped" });
    await expect(service.closeOpenQuestion("O-001", { dropped: true })).rejects.toThrow(/No open question/);
  });
});

describe("doc updates after conflicts", () => {
  async function propose(answer: string) {
    const out = await service.propose({ proposals: [{ title: "Regional currency", question: "Do later currencies extend earlier upgrades?", answer, why: "Not stated in the source.", source: "GLOSSARY.md" }] }, AGENT);
    return (out.results[0] as { id: string }).id;
  }

  it("reject_and_fix withdraws the ruling and leaves the doc to fix", async () => {
    const id = await propose("Yes");
    const c = await service.reportConflict({ ruling_id: id, artifact: "GLOSSARY.md#regional-currency", description: "Glossary presents an open question as settled." }, AGENT);
    await service.resolveConflict(c.id, { action: "reject_and_fix", why: "Still open" }, OWNER);
    expect((await service.getRuling(id))?.status).toBe("rejected");
    const pending = await service.pendingDocUpdates();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ conflict: c.id, artifact: "GLOSSARY.md#regional-currency", follow: null });
    expect(pending[0]!.note).toContain("Still open");
  });

  it("fix_artifact and overrule point at the ruling the doc must follow; dismiss doesn't", async () => {
    const a = await propose("Yes");
    const c1 = await service.reportConflict({ ruling_id: a, artifact: "GLOSSARY.md#x", description: "Glossary disagrees with the brief." }, AGENT);
    await service.resolveConflict(c1.id, { action: "fix_artifact" }, OWNER);

    const b = await service.addRuling({ question: "Can Renovations raise yields?", answer: "No", why: "Separate systems." }, OWNER);
    const c2 = await service.reportConflict({ ruling_id: b.id, artifact: "GLOSSARY.md#renovation", description: "Glossary says they can raise yields." }, AGENT);
    const done = await service.resolveConflict(c2.id, { action: "overrule", answer: "Yes", why: "General boosts." }, OWNER);

    const c3 = await service.reportConflict({ ruling_id: b.id, artifact: "README.md", description: "Not really a conflict at all." }, AGENT);
    await service.resolveConflict(c3.id, { action: "dismiss" }, OWNER);

    const pending = await service.pendingDocUpdates();
    expect(pending.map((p) => [p.conflict, p.follow?.id])).toEqual([
      [c1.id, a],
      [c2.id, (done.resolution as { new_ruling: string }).new_ruling],
    ]);

    await service.markDocUpdated(c1.id, AGENT);
    expect((await service.pendingDocUpdates()).map((p) => p.conflict)).toEqual([c2.id]);
    await expect(service.markDocUpdated(c1.id, AGENT)).rejects.toThrow(/No pending doc update/);
  });

  it("gives an agent a receipt for each settled doc update, so it doesn't ask again", async () => {
    const rule = await service.addRuling({ question: "Which font for UI text?", answer: "pixel-8", why: "Retro look.", area: "ui" }, OWNER);
    const c = await service.reportConflict(
      { ruling_id: rule.id, artifact: "o/game:src/ui/fonts.md#L3", description: "The doc still says Comic Sans." }, "arbiter:drift",
    );
    await service.resolveConflict(c.id, { action: "fix_artifact", why: "Say pixel-8" }, OWNER);

    expect((await service.pendingDocUpdates())[0]!.receipt).toBeUndefined();
    expect((await service.pendingDocUpdates(OWNER))[0]!.receipt).toBeUndefined();

    const [item] = await service.pendingDocUpdates(AGENT);
    expect(item).toMatchObject({ conflict: c.id, follow: { id: rule.id } });
    const check = await service.verifyReceipt(item!.receipt!);
    expect(check).toMatchObject({ valid: true, ask: { area: "ui", result: "answered", ruling_id: rule.id, asked_by: AGENT } });
    expect((check.ask as { answer: string }).answer).toContain(`${OWNER} settled ${c.id}`);
    expect((await service.pendingDocUpdates(AGENT))[0]!.receipt).toBe(item!.receipt);

    const covered = await service.checkChange({ paths: ["src/ui/fonts.md"] }, AGENT);
    expect(covered.areas[0]).toMatchObject({ area: "ui", covered_by: [item!.ask_id] });
  });

  it("gives no receipt for a doc update an agent settled", async () => {
    const rule = await service.addRuling({ question: "Which font for UI text?", answer: "pixel-8", why: "Retro look.", area: "ui" }, OWNER);
    const c = await service.reportConflict({ ruling_id: rule.id, artifact: "src/ui/fonts.md", description: "The doc still says Comic Sans." }, AGENT);
    await service.resolveConflict(c.id, { action: "fix_artifact" }, "agent:other");
    expect((await service.pendingDocUpdates(AGENT))[0]!.receipt).toBeUndefined();
  });
});
