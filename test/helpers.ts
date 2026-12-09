import { connect, migrate, type Db } from "../src/db.js";
import { parseConfig, type Config } from "../src/config.js";
import { HashEmbedder } from "../src/embed.js";
import { Ed25519Signer } from "../src/receipts.js";
import { DecisionService } from "../src/service.js";

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? "postgres://arbiter:arbiter@localhost:5432/arbiter_test";

export const testConfig: Config = parseConfig({
  embedder: "hash",
  default_area: { name: "general", owner: "human:S", mode: "advise", stakes: "medium" },
  areas: [
    { name: "ui", owner: "human:S", mode: "enforce", stakes: "medium", paths: ["src/ui/**"] },
    { name: "art", owner: "human:S", mode: "enforce", stakes: "high", paths: ["art/**"] },
    { name: "lab", owner: "human:S", mode: "record", stakes: "low", paths: ["lab/**"] },
  ],
});

/** A fresh, empty, migrated database and a service over it. */
export async function freshService(config: Config = testConfig): Promise<{ db: Db; service: DecisionService; signer: Ed25519Signer }> {
  const db = connect(TEST_DATABASE_URL);
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(db);
  const signer = Ed25519Signer.generate();
  return { db, service: new DecisionService(db, config, new HashEmbedder(), signer), signer };
}
