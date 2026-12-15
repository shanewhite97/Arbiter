import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db.js";
import { parseConfig } from "../src/config.js";
import type { DecisionService } from "../src/service.js";
import { Promotion, renderDraft, type Draft, type PromotionRuling, type RuleDrafter } from "../src/promotion.js";
import { freshService, testConfig } from "./helpers.js";

const config = parseConfig({ ...testConfig, promotion: { similarity: 0.6 } });
const OWNER = "human:S";

class FakeDrafter implements RuleDrafter {
  calls: { area: string; rulings: PromotionRuling[] }[] = [];
  next: (ids: string[]) => Draft = (ids) => ({
    promote: true, title: "Prices use a pixel font", question: "Which font for prices?", answer: "pixel-8 for every price",
    why: "Prices are UI text, and all UI text is pixel-8.", covers: [...ids, "D-9999"],
  });
  async draft(input: { area: string; rulings: PromotionRuling[] }) {
    this.calls.push(input);
    return { draft: this.next(input.rulings.map((r) => r.id)), model: "fake" };
  }
}

let db: Db;
let service: DecisionService;
let drafter: FakeDrafter;
let promotion: Promotion;

beforeEach(async () => {
  if (db) await db.end();
  ({ db, service } = await freshService(config));
  drafter = new FakeDrafter();
  promotion = new Promotion(db, service, config, drafter);
});
afterAll(async () => {
  await db?.end();
});

const PRICE_QS = [
  "Which font for item prices in the shop?",
  "Which font for item prices in the shop window?",
  "Which font for item prices in the shop menu?",
];

async function rule(question: string, area = "ui", by = OWNER) {
  return service.addRuling({ question, answer: "pixel-8", why: "All UI text uses pixel-8 for the retro look.", area }, by);
}

describe("rule promotion", () => {
  it("proposes a rule for similar rulings in an area, citing only rulings from the group", async () => {
    for (const q of PRICE_QS) await rule(q);
    await rule("How many coins does a new player start with?");
    const r = await promotion.run();
    expect(drafter.calls).toHaveLength(1);
    expect(drafter.calls[0]!.rulings.map((x) => x.id).sort()).toEqual(["D-0001", "D-0002", "D-0003"]);
    expect(r.proposed).toEqual([{ id: "R-001", title: "Prices use a pixel font", covers: ["D-0001", "D-0002", "D-0003"] }]);
    expect(await service.getRuling("R-001")).toMatchObject({
      kind: "rule", status: "proposed", area: "ui", answer: "pixel-8 for every price", source: "promotion of D-0001, D-0002, D-0003",
    });
    const links = await db.query(`SELECT to_id FROM links WHERE from_id = 'R-001' AND rel = 'generalises' ORDER BY to_id`);
    expect(links.rows.map((l) => l.to_id)).toEqual(["D-0001", "D-0002", "D-0003"]);

    // Its rulings aren't grouped again while the rule is proposed, or after it is turned down.
    expect((await promotion.run()).groups).toBe(0);
    await service.reject("R-001", OWNER, "Too broad");
    expect((await promotion.run()).groups).toBe(0);
  });

  it("remembers a declined group until a new ruling joins it", async () => {
    for (const q of PRICE_QS) await rule(q);
    drafter.next = () => ({ promote: false, title: "", question: "", answer: "", why: "They are about different screens.", covers: [] });
    expect((await promotion.run()).declined).toEqual([{ rulings: ["D-0001", "D-0002", "D-0003"], why: "They are about different screens." }]);
    expect(await promotion.run()).toMatchObject({ skipped: 1, declined: [] });
    expect(drafter.calls).toHaveLength(1);

    await rule("Which font for item prices in the shop tab?");
    await promotion.run();
    expect(drafter.calls).toHaveLength(2);
  });

  it("declines a draft that covers fewer rulings than the minimum", async () => {
    for (const q of PRICE_QS) await rule(q);
    drafter.next = (ids) => ({ ...new FakeDrafter().next(ids), covers: [ids[0]!, "D-9999"] });
    const r = await promotion.run();
    expect(r.proposed).toEqual([]);
    expect(r.declined[0]!.why).toMatch(/covered only 1/);
  });

  it("groups rulings only within one area", async () => {
    await rule(PRICE_QS[0]!, "ui");
    await rule(PRICE_QS[1]!, "art");
    await rule(PRICE_QS[2]!, "lab");
    expect((await promotion.run()).groups).toBe(0);
  });

  it("once confirmed, the rule answers new variants", async () => {
    for (const q of PRICE_QS) await rule(q);
    await promotion.run();
    await service.confirm("R-001", OWNER);
    const a = await service.ask({ question: "Which font for prices?", area: "ui" }, "agent:claude-code");
    expect(a).toMatchObject({ status: "answered", answer: "pixel-8 for every price" });
  });

  it("renders the group for the model with ids, answers and reasons", () => {
    expect(renderDraft({ area: "ui", rulings: [{ id: "D-1", question: "Q?", answer: "A", why: "W" }] })).toContain("- D-1: Q: Q? A: A Why: W");
  });
});
