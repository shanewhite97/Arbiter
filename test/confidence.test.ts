import { describe, expect, it } from "vitest";
import { score, matchOption, type Candidate } from "../src/confidence.js";

const p = { near: 0.6, ruleMatch: 0.85 }; // fixed here so tuning the default does not move these tests
const c = (id: string, answer: string, similarity: number, kind: Candidate["kind"] = "precedent"): Candidate => ({
  id, kind, question: "q", answer, why: `because ${id}`, similarity,
});

describe("score", () => {
  it("treats an empty ledger as novel", () => {
    const s = score([], ["a", "b"], p);
    expect(s).toMatchObject({ novel: true, answer: null, confidence: 0, basis: "none" });
  });

  it("ignores rulings below the near threshold", () => {
    expect(score([c("D-1", "a", 0.5)], ["a"], p).novel).toBe(true);
  });

  it("answers from one identical precedent above the medium bar", () => {
    const s = score([c("D-1", "a", 1)], ["a", "b"], p);
    expect(s.answer).toBe("a");
    expect(s.confidence).toBeGreaterThan(0.8);
    expect(s.confidence).toBeLessThan(0.95);
  });

  it("gains confidence with more agreeing precedents", () => {
    const one = score([c("D-1", "a", 0.9)], ["a", "b"], p).confidence;
    const three = score([c("D-1", "a", 0.9), c("D-2", "a", 0.9), c("D-3", "a", 0.9)], ["a", "b"], p).confidence;
    expect(three).toBeGreaterThan(one);
    expect(three).toBeGreaterThan(0.95);
  });

  it("pulls confidence down hard when precedents disagree", () => {
    const s = score([c("D-1", "a", 0.95), c("D-2", "a", 0.95), c("D-3", "b", 0.95)], ["a", "b"], p);
    expect(s.answer).toBe("a");
    expect(s.confidence).toBeLessThan(0.5);
    expect(s.split.map((g) => g.answer)).toEqual(["a", "b"]);
  });

  it("answers from a covering rule at rule confidence", () => {
    const s = score([c("R-1", "a", 0.9, "rule")], ["a", "b"], p);
    expect(s).toMatchObject({ basis: "rule", answer: "a", confidence: 0.97 });
  });

  it("does not let a rule override disagreeing precedents", () => {
    const s = score([c("R-1", "a", 0.9, "rule"), c("D-2", "b", 0.95)], ["a", "b"], p);
    expect(s.basis).toBe("precedents");
    expect(s.confidence).toBeLessThan(0.5);
  });

  it("keeps close rulings whose answer is not an option as unmatched evidence", () => {
    const s = score([c("D-1", "c", 0.95)], ["a", "b"], p);
    expect(s).toMatchObject({ answer: null, novel: false });
    expect(s.unmatched.map((u) => u.id)).toEqual(["D-1"]);
  });
});

describe("score with ruling_match", () => {
  const pr = { ...p, rulingMatch: 0.85 };

  it("answers from a ruling that asks the same thing", () => {
    const s = score([c("D-1", "a", 0.97), c("D-2", "a", 0.8)], ["a", "b"], pr);
    expect(s).toMatchObject({ basis: "ruling", answer: "a" });
  });

  it("never lets look-alikes outvote a ruling that asks the same thing", () => {
    // Several close look-alikes say "b"; the near-exact ruling says "a".
    const s = score([c("D-1", "a", 0.97), c("D-2", "b", 0.96), c("D-3", "b", 0.95), c("D-4", "b", 0.95)], ["a", "b"], pr);
    expect(s).toMatchObject({ answer: null, confidence: 0, basis: "none", novel: false });
    expect(s.split.map((g) => g.answer)).toEqual(["b", "a"]);
  });

  it("gives no answer when the near-exact ruling's answer is not an option", () => {
    const s = score([c("D-1", "c", 0.97), c("D-2", "a", 0.8)], ["a", "b"], pr);
    expect(s).toMatchObject({ answer: null, basis: "none" });
  });

  it("still votes among precedents when none asks the same thing", () => {
    const s = score([c("D-1", "a", 0.84), c("D-2", "a", 0.84)], ["a", "b"], pr);
    expect(s).toMatchObject({ basis: "precedents", answer: "a" });
  });
});

describe("matchOption", () => {
  it("matches ignoring case and punctuation", () => {
    expect(matchOption("Pixel-8", ["pixel 8", "sans"])).toBe("pixel 8");
    expect(matchOption("x", [])).toBe("x");
    expect(matchOption("x", ["y"])).toBeNull();
  });
});
