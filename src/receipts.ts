import { generateKeyPairSync, createPrivateKey, createPublicKey, sign, verify, createHash, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * What a receipt proves: the decision service gave this result to this agent
 * for this question at this time. Agents never hold the signing key.
 */
export interface ReceiptPayload {
  v: 1;
  ask: string; // ask id
  by: string; // who asked
  q: string; // sha256 of the question and options
  result: "answered" | "needs_person" | "logged" | "ruled";
  answer: string | null;
  ruling: string | null;
  conf: number | null;
  at: string; // ISO time
}

export interface Signer {
  sign(payload: ReceiptPayload): string;
  verify(receipt: string): ReceiptPayload | null;
  publicKeyPem(): string;
}

export function questionHash(question: string, options: string[]): string {
  return createHash("sha256").update(JSON.stringify([question.trim(), options])).digest("hex").slice(0, 32);
}

export class Ed25519Signer implements Signer {
  constructor(
    private readonly privateKey: KeyObject,
    private readonly publicKey: KeyObject = createPublicKey(privateKey),
  ) {}

  static generate(): Ed25519Signer {
    return new Ed25519Signer(generateKeyPairSync("ed25519").privateKey);
  }

  /** Loads the key from a PEM file, creating one (readable by the owner only) if it doesn't exist. */
  static fromFile(path: string): Ed25519Signer {
    if (!existsSync(path)) {
      mkdirSync(dirname(path), { recursive: true });
      const { privateKey } = generateKeyPairSync("ed25519");
      writeFileSync(path, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    }
    return new Ed25519Signer(createPrivateKey(readFileSync(path)));
  }

  sign(payload: ReceiptPayload): string {
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const sig = sign(null, Buffer.from(body), this.privateKey).toString("base64url");
    return `rcpt.${body}.${sig}`;
  }

  verify(receipt: string): ReceiptPayload | null {
    const [prefix, body, sig] = receipt.trim().split(".");
    if (prefix !== "rcpt" || !body || !sig) return null;
    try {
      if (!verify(null, Buffer.from(body), this.publicKey, Buffer.from(sig, "base64url"))) return null;
      return JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as ReceiptPayload;
    } catch {
      return null;
    }
  }

  publicKeyPem(): string {
    return this.publicKey.export({ type: "spki", format: "pem" }).toString();
  }
}
