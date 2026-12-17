import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { connect, migrate, type Db } from "../src/db.js";
import { parseConfig } from "../src/config.js";
import { HashEmbedder } from "../src/embed.js";
import { Ed25519Signer } from "../src/receipts.js";
import { DecisionService, type Answered, type NeedsPerson } from "../src/service.js";
import { CascadeMatcher, type Matcher, type MatchInput, type MatchResult } from "../src/matching.js";
import { metrics } from "../src/metrics.js";
import { ReviewError } from "../src/reviewer.js";
import { TEST_DATABASE_URL, testConfig } from "./helpers.js";

class Step implements Matcher {
  calls = 0;
  constructor(public next: string | null | Error, public model: string) {}
  async match(_input: MatchInput): Promise<MatchResult> {
    this.calls++;
    if (this.next instanceof Error) throw this.next;
    return { ruling_id: this.next, option: null, reason: "r", model: this.model };
  }
  async paraphrase(): Promise<string[]> {
    return [this.model];
  }
}
const input: MatchInput = { question: "q", options: [], context: null, candidates: [] };

describe("the cascade of models", () => {
  it("stops at the first model that finds a ruling", async () => {
    const cheap = new Step("D-1", "cheap"), strong = new Step("D-2", "strong");
    expect((await new CascadeMatcher([cheap, strong], strong).match(input)).model).toBe("cheap");
    expect(strong.calls).toBe(0);
  });

  it("asks the stronger model only when the cheaper finds none", async () => {
    const cheap = new Step(null, "cheap"), strong = new Step("D-2", "strong");
    expect(await new CascadeMatcher([cheap, strong], strong).match(input)).toMatchObject({ ruling_id: "D-2", model: "strong" });
  });

  it("skips a model that fails, and fails only when all do", async () => {
    const broken = new Step(new ReviewError("529"), "cheap"), strong = new Step(null, "strong");
    expect((await new CascadeMatcher([broken, strong], strong).match(input)).ruling_id).toBeNull();
    await expect(new CascadeMatcher([broken], broken).match(input)).rejects.toThrow("529");
  });

  it("counts as agreement only when every model names the same ruling", async () => {
    const a = new Step("D-1", "a"), b = new Step("D-1", "b"), c = new Step("D-2", "c");
    expect(await new CascadeMatcher([a, b], a).agree(input)).toMatchObject({ ruling_id: "D-1", model: "a + b" });
    expect(await new CascadeMatcher([a, c], a).agree(input)).toBeNull();
    expect(await new CascadeMatcher([new Step(null, "x"), new Step(null, "y")], a).agree(input)).toBeNull();
  });

  it("takes paraphrases from the fixed model", async () => {
    const cheap = new Step(null, "cheap"), strong = new Step(null, "strong");
    expect(await new CascadeMatcher([cheap, strong], strong).paraphrase({ question: "q", answer: "a" })).toEqual(["strong"]);
  });
});

// With the hash embedder reworded questions score low, so every ruling is shortlisted.
const ART_Q = "Which palette do the pond sprites use?";
const ART_Q2 = "What colours should the pond sprite sheet be drawn in?";
const AGENT = "agent:claude-code";

let db: Db;
afterAll(async () => {
  await db?.end();
});
async function fresh(matcher: Matcher, retrieval: Record<string, unknown> = {}): Promise<DecisionService> {
  if (db) await db.end();
  db = connect(TEST_DATABASE_URL);
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(db);
  const config = parseConfig({ ...testConfig, retrieval: { shortlist: 0, ...retrieval } });
  return new DecisionService(db, config, new HashEmbedder(), Ed25519Signer.generate(), matcher);
}

describe("high stakes and agreement", () => {
  let ruling: string;
  const setup = async (models: Step[], retrieval: Record<string, unknown>) => {
    const service = await fresh(new CascadeMatcher(models, models[0]!), retrieval);
    ruling = (await service.addRuling({ question: ART_Q, answer: "Four greens", why: "The pond reads as one place.", area: "art" }, "human:S")).id;
    for (const m of models) m.next = ruling;
    return service;
  };

  it("sends high stakes to a person by default, without asking the models", async () => {
    const a = new Step(null, "a"), b = new Step(null, "b");
    const service = await setup([a, b], {});
    const r = await service.ask({ question: ART_Q2, paths: ["art/pond.png"] }, AGENT);
    expect(r.status).toBe("needs_person");
    expect(a.calls + b.calls).toBe(0);
  });

  it("answers high stakes when agreement_match is on and every model names the ruling", async () => {
    const a = new Step(null, "a"), b = new Step(null, "b");
    const service = await setup([a, b], { agreement_match: true });
    const r = (await service.ask({ question: ART_Q2, paths: ["art/pond.png"] }, AGENT)) as Answered;
    expect(r).toMatchObject({ status: "answered", answer: "Four greens", basis: "matched", confidence: 0.97, precedents: [ruling] });
    expect(a.calls).toBe(1);
    expect(b.calls).toBe(1);
  });

  it("still asks a person when the models disagree", async () => {
    const a = new Step(null, "a"), b = new Step(null, "b");
    const service = await setup([a, b], { agreement_match: true });
    b.next = null;
    expect((await service.ask({ question: ART_Q2, paths: ["art/pond.png"] }, AGENT)).status).toBe("needs_person");
  });

  it("uses one model's match below high stakes, even with agreement_match on", async () => {
    const a = new Step(null, "a"), b = new Step(null, "b");
    const service = await setup([a, b], { agreement_match: true });
    const r = (await service.ask({ question: ART_Q2, area: "general" }, AGENT)) as Answered;
    expect(r).toMatchObject({ status: "answered", confidence: 0.9 });
    expect(b.calls).toBe(0);
  });
});

describe("asking again while waiting", () => {
  const Q = "What tick rate should the idle simulation use?";

  it("joins the open escalation instead of opening another, and counts once in the ask rate", async () => {
    const service = await fresh(new Step(null, "x"));
    const first = (await service.ask({ question: Q, area: "general" }, AGENT)) as NeedsPerson;
    const again = (await service.ask({ question: "what tick rate should the idle simulation use", area: "general" }, AGENT)) as NeedsPerson;
    expect(again.escalation_id).toBe(first.escalation_id);
    expect((await db.query(`SELECT count(*)::int AS n FROM escalations`)).rows[0].n).toBe(1);
    const m = await metrics(db);
    expect(m.asks).toMatchObject({ total: 1, to_people: 1 });

    await service.answer({ escalation_id: first.escalation_id, answer: "10 per second", why: "Smooth enough, cheap on battery." }, "human:S");
    const later = await service.getAnswer(again.escalation_id, AGENT);
    expect(later).toMatchObject({ status: "answered", answer: "10 per second" });
  });

  it("opens a new escalation for another agent, or once the first is answered", async () => {
    const service = await fresh(new Step(null, "x"));
    const first = (await service.ask({ question: Q, area: "general" }, AGENT)) as NeedsPerson;
    const other = (await service.ask({ question: Q, area: "general" }, "agent:antigravity")) as NeedsPerson;
    expect(other.escalation_id).not.toBe(first.escalation_id);
    const withOptions = (await service.ask({ question: Q, area: "general", options: ["10", "20"] }, AGENT)) as NeedsPerson;
    expect(withOptions.escalation_id).not.toBe(first.escalation_id);
  });
});
