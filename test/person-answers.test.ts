import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db.js";
import type { DecisionService, NeedsPerson } from "../src/service.js";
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
const Q = "Should the shop button glow?";

async function escalate(by = AGENT): Promise<NeedsPerson> {
  const q = (await service.ask({ question: Q, options: ["yes", "no"], area: "ui" }, by)) as NeedsPerson;
  expect(q.status).toBe("needs_person");
  return q;
}

describe("only a person can give a person's answer", () => {
  it("keeps an agent's relayed answer out of the ledger until the person confirms it", async () => {
    const q = await escalate();
    const relayed = await service.answer({ escalation_id: q.escalation_id, answer: "yes", why: "It draws the eye." }, AGENT);
    expect(relayed).toMatchObject({ status: "awaiting_confirmation" });
    expect(await service.listRulings({})).toHaveLength(0);
    expect(await service.getAnswer(q.escalation_id, AGENT)).toMatchObject({ status: "awaiting_confirmation", relayed_answer: "yes" });

    // Not evidence yet: asking again still needs a person.
    expect((await service.ask({ question: Q, options: ["yes", "no"], area: "ui" }, AGENT)).status).toBe("needs_person");

    const confirmed = await service.confirmAnswer(q.escalation_id, OWNER);
    expect(confirmed).toMatchObject({ status: "answered" });
    const ruling = await service.getRuling((confirmed as { ruling_id: string }).ruling_id);
    expect(ruling).toMatchObject({ answer: "yes", decided_by: OWNER, recorded_by: AGENT, status: "active" });
  });

  it("lets the person correct a relayed answer when confirming", async () => {
    const q = await escalate();
    await service.answer({ escalation_id: q.escalation_id, answer: "yes", why: "Agent's summary." }, AGENT);
    const c = (await service.confirmAnswer(q.escalation_id, OWNER, { answer: "no", why: "Too busy next to the prices." })) as { ruling_id: string };
    expect(await service.getRuling(c.ruling_id)).toMatchObject({ answer: "no", why: "Too busy next to the prices." });
  });

  it("refuses confirmation from an agent", async () => {
    const q = await escalate();
    await service.answer({ escalation_id: q.escalation_id, answer: "yes", why: "It draws the eye." }, AGENT);
    await expect(service.confirmAnswer(q.escalation_id, "agent:other")).rejects.toThrow(/Only people/);
  });

  it("takes a person's own answer at once, and the asker gets the receipt from get_answer", async () => {
    const q = await escalate();
    expect(await service.getAnswer(q.escalation_id, AGENT)).toMatchObject({ status: "waiting", owner: OWNER });
    await service.answer({ escalation_id: q.escalation_id, answer: "no", why: "Calmer shop." }, OWNER);
    const got = await service.getAnswer(q.escalation_id, AGENT);
    expect(got).toMatchObject({ status: "answered", answer: "no", answered_by: OWNER });
    const receipt = (got as { receipt: string }).receipt;
    expect((await service.verifyReceipt(receipt)).valid).toBe(true);
    // Another agent can read the answer but doesn't get the asker's receipt.
    expect(await service.getAnswer(q.escalation_id, "agent:other")).not.toHaveProperty("receipt");
  });

  it("waits for an answer when asked to", async () => {
    const q = await escalate();
    const waiting = service.getAnswer(q.escalation_id, AGENT, 5);
    setTimeout(() => void service.answer({ escalation_id: q.escalation_id, answer: "no", why: "Calmer shop." }, OWNER), 300);
    expect(await waiting).toMatchObject({ status: "answered", answer: "no" });
  });

  it("lists relayed answers in the inbox, and a person can still answer over them", async () => {
    const q = await escalate();
    await service.answer({ escalation_id: q.escalation_id, answer: "yes", why: "It draws the eye." }, AGENT);
    expect(await service.inbox()).toMatchObject([{ id: q.escalation_id, status: "relayed", relayed_answer: "yes", relayed_by: AGENT }]);
    const r = (await service.answer({ escalation_id: q.escalation_id, answer: "no", why: "Changed my mind." }, OWNER)) as { ruling_id: string };
    expect(await service.getRuling(r.ruling_id)).toMatchObject({ answer: "no", decided_by: OWNER });
    await expect(service.answer({ escalation_id: q.escalation_id, answer: "yes", why: "again" }, AGENT)).rejects.toThrow(/already answered/);
  });
});
