import { describe, expect, it } from "vitest";
import { Ed25519Signer, type ReceiptPayload } from "../src/receipts.js";

const payload: ReceiptPayload = { v: 1, ask: "ask_1", by: "agent:x", q: "abc", result: "answered", answer: "a", ruling: "D-0001", conf: 0.9, at: "2026-12-09T00:00:00Z" };

describe("receipts", () => {
  it("round-trips", () => {
    const s = Ed25519Signer.generate();
    expect(s.verify(s.sign(payload))).toEqual(payload);
  });

  it("rejects tampering and other keys", () => {
    const s = Ed25519Signer.generate();
    const r = s.sign(payload);
    const [pre, , sig] = r.split(".");
    const forged = `${pre}.${Buffer.from(JSON.stringify({ ...payload, answer: "b" })).toString("base64url")}.${sig}`;
    expect(s.verify(forged)).toBeNull();
    expect(Ed25519Signer.generate().verify(r)).toBeNull();
    expect(s.verify("nonsense")).toBeNull();
  });
});
