import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, migrate } from "../src/db.js";
import { HashEmbedder } from "../src/embed.js";
import { Ed25519Signer } from "../src/receipts.js";
import { DecisionService } from "../src/service.js";
import { TEST_DATABASE_URL, testConfig } from "./helpers.js";

const db = connect(TEST_DATABASE_URL);
afterAll(async () => {
  await db.end();
});

describe("upgrading a step 1 database", () => {
  it("carries on numbering after the highest existing id", async () => {
    await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    const onlyFirst = mkdtempSync(join(tmpdir(), "arbiter-mig-"));
    copyFileSync("migrations/001_init.sql", join(onlyFirst, "001_init.sql"));
    await migrate(db, onlyFirst);
    await db.query(`INSERT INTO rulings (id, kind, question, answer, decided_by) VALUES ('D-0034', 'precedent', 'q', 'a', 'human:S')`);
    await migrate(db);
    const service = new DecisionService(db, testConfig, new HashEmbedder(), Ed25519Signer.generate());
    expect((await service.addRuling({ question: "Next one?", answer: "a", why: "because" }, "human:S")).id).toBe("D-0035");
    expect((await service.addRuling({ question: "A rule?", answer: "a", why: "because", kind: "rule" }, "human:S")).id).toBe("R-001");
  });
});
