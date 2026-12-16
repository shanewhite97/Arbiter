import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { connect, migrate, type Db } from "../src/db.js";
import { parseConfig } from "../src/config.js";
import { HashEmbedder } from "../src/embed.js";
import { Ed25519Signer } from "../src/receipts.js";
import { DecisionService, type Answered, type NeedsPerson } from "../src/service.js";
import type { Matcher, MatchInput, MatchResult } from "../src/matching.js";
import { ReviewError } from "../src/reviewer.js";
import { TEST_DATABASE_URL, testConfig } from "./helpers.js";

class FakeMatcher implements Matcher {
  calls: MatchInput[] = [];
  next: string | null | Error = null;
  option: string | null = null;
  wordings: string[] = [];
  async match(input: MatchInput): Promise<MatchResult> {
    this.calls.push(input);
    if (this.next instanceof Error) throw this.next;
    return { ruling_id: this.next, option: this.option, reason: "Same question.", model: "fake" };
  }
  async paraphrase(): Promise<string[]> {
    return this.wordings;
  }
}

// The hash embedder scores reworded questions low, so every ruling is shortlisted here.
const config = parseConfig({ ...testConfig, retrieval: { shortlist: 0 } });
const AGENT = "agent:claude-code";
const DEFAULT_Q = "Which difficulty level is the default?";
const NEW_SAVE_Q = "Which difficulty does a brand new save start on?";

let db: Db;
let service: DecisionService;
let matcher: FakeMatcher;

beforeEach(async () => {
  if (db) await db.end();
  db = connect(TEST_DATABASE_URL);
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(db);
  matcher = new FakeMatcher();
  service = new DecisionService(db, config, new HashEmbedder(), Ed25519Signer.generate(), matcher);
});
afterAll(async () => {
  await db?.end();
});

const ruleDefault = () =>
  service.addRuling({ question: DEFAULT_Q, answer: "Normal", why: "Most players should meet the game as designed.", area: "general" }, "human:S");

describe("matching a reworded question to a ruling", () => {
  it("answers from the person's ruling the model names, citing it", async () => {
    const r = await ruleDefault();
    matcher.next = r.id;
    const a = (await service.ask({ question: NEW_SAVE_Q, area: "general" }, AGENT)) as Answered;
    expect(a).toMatchObject({ status: "answered", answer: "Normal", basis: "matched", precedents: [r.id], confidence: 0.9 });
    expect(a.why).toContain(r.id);
    expect(matcher.calls[0]!.candidates.map((c) => c.id)).toContain(r.id);
  });

  it("doesn't take the model's word for a ruling it wasn't shown", async () => {
    await ruleDefault();
    matcher.next = "D-9999";
    expect((await service.ask({ question: NEW_SAVE_Q, area: "general" }, AGENT)).status).toBe("needs_person");
  });

  it("escalates when the matched answer isn't one of the options", async () => {
    const r = await ruleDefault();
    matcher.next = r.id;
    const a = await service.ask({ question: NEW_SAVE_Q, options: ["Easy", "Hard"], area: "general" }, AGENT);
    expect(a.status).toBe("needs_person");
  });

  it("maps a ruling answered in a sentence onto the option it amounts to", async () => {
    const r = await service.addRuling({ question: DEFAULT_Q, answer: "Normal is the default difficulty.", why: "Normal is the game as designed.", area: "general" }, "human:S");
    matcher.next = r.id;
    matcher.option = "Normal";
    const a = (await service.ask({ question: NEW_SAVE_Q, options: ["Easy", "Normal", "Hard"], area: "general" }, AGENT)) as Answered;
    expect(a).toMatchObject({ status: "answered", answer: "Normal", basis: "matched", precedents: [r.id] });
    matcher.option = "Nightmare";
    expect((await service.ask({ question: NEW_SAVE_Q, options: ["Easy", "Normal", "Hard"], area: "general" }, AGENT)).status).toBe("needs_person");
  });

  it("never matches at high stakes, where one ruling isn't enough", async () => {
    const r = await service.addRuling({ question: "Which palette for duck sprites?", answer: "warm", why: "Matches the pond art.", area: "art" }, "human:S");
    matcher.next = r.id;
    expect((await service.ask({ question: "What colours do the ducks use?", area: "art" }, AGENT)).status).toBe("needs_person");
    expect(matcher.calls).toHaveLength(0);
  });

  it("asks a person when the model can't be reached", async () => {
    await ruleDefault();
    matcher.next = new ReviewError("the Anthropic API returned 529");
    const a = (await service.ask({ question: NEW_SAVE_Q, area: "general" }, AGENT)) as NeedsPerson;
    expect(a.status).toBe("needs_person");
  });

  it("doesn't match a question deliberately left open", async () => {
    const r = await ruleDefault();
    await service.recordOpenQuestion({ question: NEW_SAVE_Q, notes: "Maybe let players pick." }, "human:S");
    matcher.next = r.id;
    const a = (await service.ask({ question: NEW_SAVE_Q, area: "general" }, AGENT)) as NeedsPerson;
    expect(a).toMatchObject({ status: "needs_person", reason: "open_question" });
    expect(matcher.calls).toHaveLength(0);
  });
});

describe("other wordings of a ruling", () => {
  it("uses a model-written paraphrase to shortlist a ruling, never to answer from it alone", async () => {
    const r = await ruleDefault();
    matcher.wordings = [NEW_SAVE_Q, "  ", DEFAULT_Q];
    expect(await service.paraphrasePending(10)).toEqual({ rulings: 1, phrasings: 1 });
    expect(await service.paraphrasePending(10)).toEqual({ rulings: 0, phrasings: 0 });
    // Shortlist from the paraphrase only, then the model check decides.
    const strict = new DecisionService(db, parseConfig({ ...testConfig, retrieval: { shortlist: 0.95 } }), new HashEmbedder(), Ed25519Signer.generate(), matcher);
    expect((await strict.ask({ question: NEW_SAVE_Q, area: "general" }, AGENT)).status).toBe("needs_person");
    expect(matcher.calls[0]!.candidates.map((c) => c.id)).toEqual([r.id]);
    matcher.next = r.id;
    const a = (await strict.ask({ question: NEW_SAVE_Q, area: "general" }, AGENT)) as Answered;
    expect(a).toMatchObject({ status: "answered", basis: "matched", precedents: [r.id] });
  });

  it("answers from a wording a person confirmed, without the model", async () => {
    const r = await ruleDefault();
    const q = (await service.ask({ question: NEW_SAVE_Q, area: "general" }, AGENT)) as NeedsPerson;
    await service.answer({ escalation_id: q.escalation_id, answer: "Normal", why: "Same as the default." }, "human:S");
    await service.retract((await service.getRuling((await db.query(`SELECT from_id FROM links WHERE rel = 'restates'`)).rows[0].from_id))!.id, "Keep one ruling", "human:S");
    matcher.calls = [];
    const a = (await service.ask({ question: NEW_SAVE_Q, area: "general" }, AGENT)) as Answered;
    expect(a).toMatchObject({ status: "answered", basis: "ruling", precedents: [r.id] });
    expect(matcher.calls).toHaveLength(0);
  });

  it("learns a wording when a person answers a shortlisted ruling's question the same way", async () => {
    const r = await ruleDefault();
    const q = (await service.ask({ question: NEW_SAVE_Q, area: "general" }, AGENT)) as NeedsPerson;
    const ans = await service.answer({ escalation_id: q.escalation_id, answer: "normal", why: "Same as the default." }, "human:S");
    const p = await db.query(`SELECT ruling_id, question, source FROM ruling_phrasings`);
    expect(p.rows).toEqual([{ ruling_id: r.id, question: NEW_SAVE_Q, source: "answered" }]);
    const l = await db.query(`SELECT from_id, rel, to_id FROM links WHERE rel = 'restates'`);
    expect(l.rows).toEqual([{ from_id: ans.ruling_id, rel: "restates", to_id: r.id }]);
  });
});

describe("the paraphrase job", () => {
  it("releases rulings it didn't reach when the model fails, for the next run", async () => {
    const r = await ruleDefault();
    const failing = new FakeMatcher();
    failing.paraphrase = async () => { throw new ReviewError("the Anthropic API returned 529"); };
    const s2 = new DecisionService(db, config, new HashEmbedder(), Ed25519Signer.generate(), failing);
    expect(await s2.paraphrasePending(10)).toEqual({ rulings: 0, phrasings: 0 });
    matcher.wordings = [NEW_SAVE_Q];
    const seen: number[] = [];
    expect(await service.paraphrasePending(10, { concurrency: 3, progress: (d) => seen.push(d) })).toEqual({ rulings: 1, phrasings: 1 });
    expect(seen).toEqual([1]);
    expect((await db.query(`SELECT paraphrased_at FROM rulings WHERE id = $1`, [r.id])).rows[0].paraphrased_at).not.toBeNull();
  });
});
