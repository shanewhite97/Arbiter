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
const FONT_Q = "Which font for item prices in the shop?";
const FONTS = ["pixel-8", "body-sans", "numeric-mono"];

async function teach(question: string, answer: string, area = "ui") {
  const r = (await service.ask({ question, options: FONTS, area }, AGENT)) as NeedsPerson;
  expect(r.status).toBe("needs_person");
  return service.answer({ escalation_id: r.escalation_id, answer, why: "All UI text uses pixel-8 for the retro look." }, "human:S");
}

describe("ask", () => {
  it("lets the files decide the area over a guessed area name", async () => {
    const r = await service.ask({ question: "Which tick rate?", area: "general", paths: ["src/ui/menu.ts"] }, "agent:claude-code");
    expect(r.area).toBe("ui");
    const named = await service.ask({ question: "Which tick rate, again?", area: "art" }, "agent:claude-code");
    expect(named.area).toBe("art");
  });

  it("escalates a novel question to the area owner, with a receipt and a logged ask", async () => {
    const r = (await service.ask({ question: FONT_Q, options: FONTS, paths: ["src/ui/shop.tsx"] }, AGENT)) as NeedsPerson;
    expect(r).toMatchObject({ status: "needs_person", reason: "novel", owner: "human:S", area: "ui", mode: "enforce", threshold: 0.8 });
    expect(r.next_step).toContain(r.escalation_id);
    expect(await service.inbox()).toHaveLength(1);
    expect((await service.verifyReceipt(r.receipt)).valid).toBe(true);
  });

  it("learns from an answer and answers the same question next time", async () => {
    const ruled = await teach(FONT_Q, "pixel-8");
    expect(ruled.ruling_id).toBe("D-0001");
    const ruling = await service.getRuling("D-0001");
    expect(ruling).toMatchObject({ decided_by: "human:S", status: "active", area: "ui" });
    expect(await service.inbox()).toHaveLength(0);

    const again = (await service.ask({ question: FONT_Q, options: FONTS, area: "ui" }, AGENT)) as Answered;
    expect(again).toMatchObject({ status: "answered", answer: "pixel-8", basis: "precedents", precedents: ["D-0001"] });
    expect(again.why).toContain("retro look");
    expect((await service.verifyReceipt(again.receipt)).valid).toBe(true);
  });

  it("always asks at critical stakes, whatever the ledger says", async () => {
    await teach(FONT_Q, "pixel-8");
    const r = (await service.ask({ question: FONT_Q, options: FONTS, area: "ui", stakes: "critical" }, AGENT)) as NeedsPerson;
    expect(r).toMatchObject({ status: "needs_person", reason: "always_ask", suggestion: "pixel-8" });
  });

  it("needs more agreement at high stakes", async () => {
    await teach(FONT_Q, "pixel-8", "art");
    const r = await service.ask({ question: FONT_Q, options: FONTS, area: "art" }, AGENT);
    expect(r).toMatchObject({ status: "needs_person", reason: "low_confidence", suggestion: "pixel-8" });
  });

  it("escalates when people have ruled both ways, showing the split", async () => {
    await teach(FONT_Q, "pixel-8");
    await service.addRuling({ question: FONT_Q, answer: "numeric-mono", why: "Prices need aligned digits.", area: "ui", options: FONTS }, "human:S");
    const r = (await service.ask({ question: FONT_Q, options: FONTS, area: "ui" }, AGENT)) as NeedsPerson;
    expect(r.status).toBe("needs_person");
    expect(r.split.map((g) => g.answer).sort()).toEqual(["numeric-mono", "pixel-8"]);
  });

  it("answers from an approved rule", async () => {
    await service.addRuling({ question: "Which font for UI text?", answer: "pixel-8", why: "Retro look everywhere.", kind: "rule", area: "ui" }, "human:S");
    const r = await service.ask({ question: "Which font for UI text?", options: FONTS, area: "ui" }, AGENT);
    expect(r).toMatchObject({ status: "answered", basis: "rule", confidence: 0.97 });
  });

  it("does not treat its own answers as precedent until a person confirms them", async () => {
    await teach(FONT_Q, "pixel-8");
    const first = (await service.ask({ question: FONT_Q, options: FONTS, area: "ui" }, AGENT)) as Answered;
    const modelRuling = await service.getRuling(first.ruling_id);
    expect(modelRuling).toMatchObject({ decided_by: "model:precedent-vote", status: "active" });
    // A second answer still rests on the one human ruling only.
    const second = (await service.ask({ question: FONT_Q, options: FONTS, area: "ui" }, AGENT)) as Answered;
    expect(second.precedents).toEqual(["D-0001"]);
    await service.confirm(first.ruling_id, "human:S");
    const third = (await service.ask({ question: FONT_Q, options: FONTS, area: "ui" }, AGENT)) as Answered;
    expect(third.precedents.sort()).toEqual(["D-0001", first.ruling_id].sort());
  });
});

describe("rulings", () => {
  it("overruling supersedes, records the outcome, and changes later answers", async () => {
    await teach(FONT_Q, "pixel-8");
    const next = await service.overrule("D-0001", "numeric-mono", "Prices need aligned digits.", "human:S");
    expect(next.supersedes).toBe("D-0001");
    expect(await service.getRuling("D-0001")).toMatchObject({ status: "superseded", outcome: { result: "overturned" } });
    const r = await service.ask({ question: FONT_Q, options: FONTS, area: "ui" }, AGENT);
    expect(r).toMatchObject({ status: "answered", answer: "numeric-mono" });
  });

  it("logs agent decisions as proposals that are not precedent", async () => {
    const logged = await service.logDecision({ question: FONT_Q, choice: "body-sans", why: "Looked fine.", area: "ui" }, AGENT);
    expect(await service.getRuling(logged.ruling_id)).toMatchObject({ status: "proposed", decided_by: AGENT, mode: "record" });
    expect((await service.verifyReceipt(logged.receipt)).valid).toBe(true);
    const r = await service.ask({ question: FONT_Q, options: FONTS, area: "ui" }, AGENT);
    expect(r).toMatchObject({ status: "needs_person", reason: "novel" });
  });

  it("keeps rulings made in a record-only area out of precedent", async () => {
    await teach(FONT_Q, "pixel-8", "lab");
    expect((await service.getRuling("D-0001"))?.mode).toBe("record");
    const r = await service.ask({ question: FONT_Q, options: FONTS, area: "lab" }, AGENT);
    expect(r).toMatchObject({ status: "needs_person", reason: "novel" });
  });

  it("rejects answering an escalation twice", async () => {
    const r = (await service.ask({ question: FONT_Q, options: FONTS, area: "ui" }, AGENT)) as NeedsPerson;
    await service.answer({ escalation_id: r.escalation_id, answer: "pixel-8", why: "Retro look." }, "human:S");
    await expect(service.answer({ escalation_id: r.escalation_id, answer: "x", why: "again" }, "human:S")).rejects.toThrow(/already answered/);
  });

  it("refuses answers and reasons with no words, such as a copied \"...\" placeholder", async () => {
    const r = (await service.ask({ question: FONT_Q, options: FONTS, area: "ui" }, AGENT)) as NeedsPerson;
    for (const [answer, why] of [["...", "Retro look."], ["pixel-8", "..."], ["   ", "Retro look."], ["pixel-8", " - "]]) {
      await expect(service.answer({ escalation_id: r.escalation_id, answer, why }, "human:S")).rejects.toThrow(/in words/);
    }
    expect((await service.answer({ escalation_id: r.escalation_id, answer: "8", why: "Retro look." }, "human:S")).status).toBe("answered");
    await expect(service.overrule("D-0001", "…", "…", "human:S")).rejects.toThrow(/in words/);
    await expect(service.logDecision({ question: FONT_Q, choice: "?", why: "Looked fine.", area: "ui" }, AGENT)).rejects.toThrow(/in words/);
  });
});

describe("receipts", () => {
  it("fail when the ask is not in the log", async () => {
    const r = (await service.ask({ question: FONT_Q, options: FONTS, area: "ui" }, AGENT)) as NeedsPerson;
    await db.query("DELETE FROM escalations; DELETE FROM asks;");
    expect(await service.verifyReceipt(r.receipt)).toMatchObject({ valid: false, reason: "ask not in the service log" });
  });

  it("fail when forged with another key", async () => {
    const { Ed25519Signer } = await import("../src/receipts.js");
    const forged = Ed25519Signer.generate().sign({ v: 1, ask: "ask_x", by: AGENT, q: "x", result: "answered", answer: "a", ruling: null, conf: 1, at: "" });
    expect(await service.verifyReceipt(forged)).toMatchObject({ valid: false });
  });
});

describe("stats", () => {
  it("reports the ask rate", async () => {
    await teach(FONT_Q, "pixel-8");
    await service.ask({ question: FONT_Q, options: FONTS, area: "ui" }, AGENT);
    expect(await service.stats()).toMatchObject({ asks: 2, answered_by_model: 1, sent_to_people: 1, ask_rate: 0.5 });
  });
});
