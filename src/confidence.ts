/**
 * Confidence comes from evidence in the ledger, never from a model's own
 * say-so. This module is pure so the scoring can be tested and tuned alone.
 *
 * Signals used in this first version:
 *  - Rule match: an approved rule covers the question. Highest confidence.
 *  - Precedent agreement: close past rulings point the same way. Each extra
 *    agreeing precedent adds support; any disagreement pulls the score down hard.
 *  - Novelty: nothing close in the ledger. Always escalate.
 * Consistency across model runs and track record arrive in later steps.
 */

export interface Candidate {
  id: string;
  kind: "precedent" | "rule";
  question: string;
  answer: string;
  why: string | null;
  similarity: number; // cosine similarity, 0..1
}

export interface ScoreParams {
  near: number; // similarity below which a ruling is not evidence
  ruleMatch: number; // similarity at which a rule covers the question
  rulingMatch?: number; // similarity at which one ruling settles the question on its own
}

export interface SplitEntry {
  answer: string;
  weight: number;
  rulings: { id: string; why: string | null; similarity: number }[];
}

export interface Score {
  answer: string | null;
  confidence: number;
  basis: "rule" | "ruling" | "matched" | "precedents" | "none";
  novel: boolean;
  agreement: number | null;
  support: number | null;
  split: SplitEntry[];
  /** Close rulings whose answer is not one of the offered options. */
  unmatched: { id: string; answer: string; why: string | null; similarity: number }[];
}

export const RULE_CONFIDENCE = 0.97;
/**
 * One person's ruling worded (nearly) the same way, or one a model judged to
 * settle the question. Enough for low and medium stakes (bars 0.5 and 0.8),
 * not for high (0.95), where a person is still asked.
 */
export const RULING_CONFIDENCE = 0.9;
/**
 * Every model in the model check named the same ruling, independently. As
 * strong as an approved rule: enough for high stakes (0.95). Used only when
 * retrieval.agreement_match is on.
 */
export const AGREED_CONFIDENCE = 0.97;
const SUPPORT_RATE = 2;

export function normalise(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** Maps a ruling's answer onto one of the offered options, or the answer itself when no options were offered. */
export function matchOption(answer: string, options: string[]): string | null {
  if (options.length === 0) return answer;
  const n = normalise(answer);
  return options.find((o) => normalise(o) === n) ?? null;
}

export function score(candidates: Candidate[], options: string[], p: ScoreParams): Score {
  const near = candidates.filter((c) => c.similarity >= p.near).sort((a, b) => b.similarity - a.similarity);
  const unmatched: Score["unmatched"] = [];
  const groups = new Map<string, SplitEntry>();

  for (const c of near) {
    const option = matchOption(c.answer, options);
    if (option === null) {
      unmatched.push({ id: c.id, answer: c.answer, why: c.why, similarity: round(c.similarity) });
      continue;
    }
    const key = normalise(option);
    const weight = (c.similarity - p.near) / (1 - p.near || 1);
    const g = groups.get(key) ?? { answer: option, weight: 0, rulings: [] };
    g.weight += weight;
    g.rulings.push({ id: c.id, why: c.why, similarity: round(c.similarity) });
    groups.set(key, g);
  }

  const split = [...groups.values()].sort((a, b) => b.weight - a.weight).map((g) => ({ ...g, weight: round(g.weight) }));
  const base = { split, unmatched };

  if (near.length === 0) {
    return { ...base, answer: null, confidence: 0, basis: "none", novel: true, agreement: null, support: null };
  }

  // An approved rule that covers the question answers it, unless close
  // rulings disagree with it, in which case the conflict goes to a person.
  const rule = near.find((c) => c.kind === "rule" && c.similarity >= p.ruleMatch && matchOption(c.answer, options) !== null);
  if (rule) {
    const ruleAnswer = matchOption(rule.answer, options)!;
    const conflicts = split.some((g) => normalise(g.answer) !== normalise(ruleAnswer));
    if (!conflicts) {
      return { ...base, answer: ruleAnswer, confidence: RULE_CONFIDENCE, basis: "rule", novel: false, agreement: 1, support: 1 };
    }
  }

  // One ruling that asks the same thing settles it: it is the owner's own
  // answer. Any close ruling that answered differently sends it to a person.
  const direct = p.rulingMatch !== undefined
    ? near.find((c) => c.similarity >= p.rulingMatch! && matchOption(c.answer, options) !== null)
    : undefined;
  if (direct) {
    const directAnswer = matchOption(direct.answer, options)!;
    if (split.every((g) => normalise(g.answer) === normalise(directAnswer))) {
      return { ...base, answer: directAnswer, confidence: Math.max(RULING_CONFIDENCE, precedentConfidence(split)), basis: "ruling", novel: false, agreement: 1, support: 1 };
    }
  }

  // A ruling that asks (nearly) the same thing disagreed with other close
  // rulings, or its answer is not one of the options. Votes from look-alikes
  // must never outvote it: no answer here, so the model check or a person decides.
  if (p.rulingMatch !== undefined && near.some((c) => c.kind === "precedent" && c.similarity >= p.rulingMatch!)) {
    return { ...base, answer: null, confidence: 0, basis: "none", novel: false, agreement: null, support: null };
  }

  const top = split[0];
  if (!top) {
    // Close rulings exist, but none answered with one of the offered options.
    return { ...base, answer: null, confidence: 0, basis: "none", novel: false, agreement: null, support: null };
  }
  const total = split.reduce((s, g) => s + g.weight, 0);
  const agreement = total > 0 ? top.weight / total : 0;
  const support = 1 - Math.exp(-SUPPORT_RATE * top.weight);
  const confidence = support * agreement ** 3;
  return {
    ...base,
    answer: top.answer,
    confidence: round(confidence),
    basis: "precedents",
    novel: false,
    agreement: round(agreement),
    support: round(support),
  };
}

function round(x: number): number {
  return Math.round(x * 1000) / 1000;
}

function precedentConfidence(split: SplitEntry[]): number {
  const top = split[0];
  if (!top) return 0;
  const total = split.reduce((s, g) => s + g.weight, 0);
  const agreement = total > 0 ? top.weight / total : 0;
  return round((1 - Math.exp(-SUPPORT_RATE * top.weight)) * agreement ** 3);
}
