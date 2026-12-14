import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db.js";
import type { DecisionService, NeedsPerson } from "../src/service.js";
import { criteria, metrics, renderMetrics, type Metrics } from "../src/metrics.js";
import { uncheckedAnswers } from "../src/spotcheck.js";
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
const FONT_Q = "Which font for item prices in the shop?";
const FONTS = ["pixel-8", "body-sans", "numeric-mono"];

async function askFont() {
  return service.ask({ question: FONT_Q, options: FONTS, area: "ui" }, AGENT);
}

describe("metrics", () => {
  it("shows the ask rate falling in an area as Arbiter learns, and counts its own answers", async () => {
    const first = (await askFont()) as NeedsPerson;
    expect(first.status).toBe("needs_person");
    await service.answer({ escalation_id: first.escalation_id, answer: "pixel-8", why: "All UI text uses pixel-8 for the retro look." }, OWNER);
    for (let i = 0; i < 19; i++) expect((await askFont()).status).toBe("answered");

    const m = await metrics(db);
    expect(m.asks).toMatchObject({ total: 20, answered_by_arbiter: 19, to_people: 1 });
    expect(m.asks.by_area).toEqual([{ area: "ui", asks: 20, to_people: 1, ask_rate: 1 / 20, earlier: 1 / 10, recent: 0 }]);
    expect(m.answers).toMatchObject({ total: 19, checked: 0, unchecked: 19, overturn_rate: null });

    const [a, b] = await uncheckedAnswers(db, 10);
    await service.confirm(a!.id, OWNER);
    await service.overrule(b!.id, "numeric-mono", "Prices need aligned digits.", OWNER);
    expect((await metrics(db)).answers).toMatchObject({ total: 19, checked: 2, kept: 1, overturned: 1, unchecked: 17, overturn_rate: 0.5 });
    expect(await uncheckedAnswers(db, 100)).toHaveLength(17);
  });

  it("leaves doc-update asks out of the ask rate", async () => {
    const rule = await service.addRuling({ question: "Which font for UI text?", answer: "pixel-8", why: "Retro look for every screen.", area: "ui" }, OWNER);
    const c = await service.reportConflict({ ruling_id: rule.id, artifact: "src/ui/fonts.md", description: "The doc still says Comic Sans." }, "arbiter:drift");
    await service.resolveConflict(c.id, { action: "fix_artifact" }, OWNER);
    await service.pendingDocUpdates(AGENT);
    expect((await metrics(db)).asks.total).toBe(0);
  });

  it("counts reasons too short to be useful, and drift findings by how they were settled", async () => {
    await service.addRuling({ question: "Coins to start?", answer: "50", why: "okay", area: "ui" }, OWNER);
    const r = await service.addRuling({ question: "Which font for UI text?", answer: "pixel-8", why: "Retro look for every screen.", area: "ui" }, OWNER);
    for (const action of ["fix_artifact", "dismiss", null] as const) {
      const c = await service.reportConflict({ ruling_id: r.id, artifact: `doc-${action}.md`, description: "The doc says something else." }, "arbiter:drift");
      if (action) await service.resolveConflict(c.id, { action }, OWNER);
    }
    const m = await metrics(db);
    expect(m.reasons).toEqual({ person_rulings: 2, thin: 1, thin_rate: 0.5 });
    expect(m.drift).toEqual({ found: 3, open: 1, fixed: 1, ruling_changed: 0, dismissed: 1, precision: 0.5 });
    expect(renderMetrics(m)).toContain("Kill criteria (2 of 150 active rulings)");
  });
});

describe("kill criteria", () => {
  const base = (): Metrics => ({
    rulings: { active: 160, by_status: {}, target: 150 },
    asks: { total: 40, answered_by_arbiter: 30, to_people: 10, ask_rate: 0.25, logged_without_asking: 0, by_area: [
      { area: "ui", asks: 20, to_people: 4, ask_rate: 0.2, earlier: 0.3, recent: 0.1 },
    ] },
    answers: { total: 30, checked: 20, kept: 19, overturned: 1, unchecked: 10, overturn_rate: 0.05 },
    reasons: { person_rulings: 50, thin: 2, thin_rate: 0.04 },
    prs: { reviewed: 5, review_agent_runs: 5, decisions_found: 9, approvals: 2, decisions_approved: 4, break_glass: 0 },
    drift: { found: 0, open: 0, fixed: 0, ruling_changed: 0, dismissed: 0, precision: null },
    criteria: [],
  });
  const statuses = (m: Metrics) => criteria(m).map((c) => c.status);

  it("passes when the ask rate falls, few answers are overturned and people give reasons", () => {
    expect(statuses(base())).toEqual(["ok", "ok", "ok", "ok"]);
  });

  it("fails on each kill criterion", () => {
    const flat = base();
    flat.asks.by_area[0] = { ...flat.asks.by_area[0]!, earlier: 0.2, recent: 0.25 };
    expect(statuses(flat)[0]).toBe("failing");
    const overturned = base();
    overturned.answers = { ...overturned.answers, overturned: 3, kept: 17, overturn_rate: 0.15 };
    expect(statuses(overturned)[1]).toBe("failing");
    const thin = base();
    thin.reasons = { person_rulings: 50, thin: 10, thin_rate: 0.2 };
    expect(statuses(thin)[2]).toBe("failing");
    const glass = base();
    glass.prs.break_glass = 1;
    expect(statuses(glass)[3]).toBe("failing");
  });

  it("waits for enough data before judging", () => {
    const early = base();
    early.rulings.active = 40;
    early.answers = { ...early.answers, checked: 3 };
    expect(statuses(early).slice(0, 2)).toEqual(["not enough data", "not enough data"]);
  });
});
