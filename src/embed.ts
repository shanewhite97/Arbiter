import { createHash } from "node:crypto";

export const EMBEDDING_DIMS = 384;

export interface Embedder {
  readonly name: string;
  embed(text: string): Promise<number[]>;
}

/**
 * Sentence embeddings from all-MiniLM-L6-v2, run locally on the CPU with
 * transformers.js. The model (about 25 MB) downloads on first use and is
 * cached, so nothing about the ledger leaves the machine.
 */
export class MiniLmEmbedder implements Embedder {
  readonly name = "minilm";
  private pipe: Promise<(text: string, opts: object) => Promise<{ data: Float32Array }>> | null = null;

  async embed(text: string): Promise<number[]> {
    if (!this.pipe) {
      this.pipe = import("@huggingface/transformers").then(
        ({ pipeline }) =>
          pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2", { dtype: "fp32" }) as never,
      );
    }
    const extractor = await this.pipe;
    const out = await extractor(text, { pooling: "mean", normalize: true });
    return Array.from(out.data);
  }
}

/**
 * A deterministic bag-of-words embedder for tests and offline use. Questions
 * that share words score as similar; it knows nothing about meaning.
 */
export class HashEmbedder implements Embedder {
  readonly name = "hash";

  async embed(text: string): Promise<number[]> {
    const v = new Array<number>(EMBEDDING_DIMS).fill(0);
    const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
    for (const w of words) {
      if (STOPWORDS.has(w)) continue;
      const h = createHash("sha256").update(w).digest();
      const i = h.readUInt16BE(0) % EMBEDDING_DIMS;
      v[i] = (v[i] ?? 0) + (h[2]! & 1 ? 1 : -1);
    }
    const norm = Math.hypot(...v) || 1;
    return v.map((x) => x / norm);
  }
}

const STOPWORDS = new Set(
  "a an the of for to in on at by with and or is are be should which what how do does we our this that it".split(" "),
);

export function makeEmbedder(kind: "minilm" | "hash"): Embedder {
  return kind === "hash" ? new HashEmbedder() : new MiniLmEmbedder();
}

export function toPgVector(v: number[]): string {
  return `[${v.join(",")}]`;
}
