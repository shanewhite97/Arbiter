import { randomBytes, createHash } from "node:crypto";
import { z } from "zod";
import type { Db } from "./db.js";
import { type Config, type Mode, type Stakes, STAKES, resolveArea, thresholdFor } from "./config.js";
import { type Embedder, toPgVector } from "./embed.js";
import { type Signer, type ReceiptPayload, questionHash } from "./receipts.js";
import { type Candidate, type Score, score } from "./confidence.js";

export const DECIDER = "model:precedent-vote";

// ---------------------------------------------------------------------------
// Inputs. The same schemas back the HTTP API and the MCP tools.

export const askInput = z.object({
  question: z.string().min(3).describe("The choice to make, as a question. One choice per ask."),
  options: z.array(z.string().min(1)).default([]).describe("The options you are choosing between, if there is a fixed set."),
  area: z.string().optional().describe("Area name from the Arbiter settings. Leave out to infer it from paths."),
  paths: z.array(z.string()).default([]).describe("Files this choice affects, relative to the repo root. Used to find the area."),
  stakes: z.enum(STAKES).optional().describe("low, medium, high or critical. Defaults to the area's stakes."),
  task: z.string().optional().describe("The task you are working on, in a few words."),
  context: z.string().optional().describe("Anything a person would need to answer well."),
});
export type AskInput = z.input<typeof askInput>;

export const answerInput = z.object({
  escalation_id: z.string().describe("The escalation_id that ask returned."),
  answer: z.string().min(1).describe("The person's answer, in their words or as the chosen option."),
  why: z.string().min(3).describe("The person's reason. Ask them for it: it is what lets Arbiter answer similar questions later."),
  decided_by: z.string().regex(/^human:.+/).optional().describe("Who answered, as human:<name>. Defaults to the area's owner."),
  scope: z.array(z.string()).default([]).describe("Optional tags, such as ui or typography."),
  reversible: z.boolean().default(true),
  source: z.string().optional().describe("Link to where the answer was given, if any."),
});
export type AnswerInput = z.input<typeof answerInput>;

export const logInput = z.object({
  question: z.string().min(3).describe("The choice you made without asking, as a question."),
  choice: z.string().min(1).describe("What you chose."),
  why: z.string().min(3).describe("Why you chose it."),
  options: z.array(z.string()).default([]),
  area: z.string().optional(),
  paths: z.array(z.string()).default([]),
  task: z.string().optional(),
});
export type LogInput = z.input<typeof logInput>;

export const ruleInput = z.object({
  question: z.string().min(3),
  answer: z.string().min(1),
  why: z.string().min(3),
  kind: z.enum(["precedent", "rule"]).default("precedent"),
  options: z.array(z.string()).default([]),
  area: z.string().optional(),
  scope: z.array(z.string()).default([]),
  stakes: z.enum(STAKES).optional(),
  decided_by: z.string().regex(/^human:.+/).optional(),
  source: z.string().optional(),
  supersedes: z.string().optional(),
  reversible: z.boolean().default(true),
});
export type RuleInput = z.input<typeof ruleInput>;

// ---------------------------------------------------------------------------
// Results

interface AskCommon {
  ask_id: string;
  area: string;
  mode: Mode;
  stakes: Stakes;
  confidence: number;
  threshold: number | null;
  receipt: string;
}

export interface Answered extends AskCommon {
  status: "answered";
  answer: string;
  why: string;
  ruling_id: string;
  basis: Score["basis"];
  precedents: string[];
}

export interface NeedsPerson extends AskCommon {
  status: "needs_person";
  escalation_id: string;
  owner: string;
  reason: "always_ask" | "novel" | "low_confidence" | "no_matching_option";
  suggestion: string | null;
  split: Score["split"];
  unmatched: Score["unmatched"];
  next_step: string;
}

export type AskResult = Answered | NeedsPerson;

export interface Ruling {
  id: string;
  kind: "precedent" | "rule";
  question: string;
  options: string[];
  answer: string;
  why: string | null;
  area: string | null;
  scope: string[];
  decided_by: string;
  recorded_by: string | null;
  confidence: number | null;
  stakes: string;
  reversible: boolean;
  mode: Mode;
  status: string;
  supersedes: string | null;
  source: string | null;
  outcome: unknown;
  ask_id: string | null;
  created_at: string;
}

const RULING_COLUMNS = `id, kind, question, options, answer, why, area, scope, decided_by, recorded_by, confidence, stakes,
  reversible, mode, status, supersedes, source, outcome, ask_id, created_at`;

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function newId(prefix: string): string {
  return `${prefix}_${randomBytes(9).toString("base64url")}`;
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

// ---------------------------------------------------------------------------

export class DecisionService {
  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly embedder: Embedder,
    private readonly signer: Signer,
  ) {}

  // --- principals ----------------------------------------------------------

  async addPrincipal(id: string, kind: "agent" | "human" | "admin"): Promise<string> {
    if (!/^(agent|human|admin):[\w.@-]+$/.test(id)) {
      throw new HttpError(400, `Principal ids look like agent:claude-code or human:S, got "${id}"`);
    }
    const token = `arb_${randomBytes(24).toString("base64url")}`;
    await this.db.query(
      `INSERT INTO principals (id, kind, token_hash) VALUES ($1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET kind = EXCLUDED.kind, token_hash = EXCLUDED.token_hash, revoked_at = NULL`,
      [id, kind, hashToken(token)],
    );
    return token;
  }

  async authenticate(token: string): Promise<{ id: string; kind: string } | null> {
    const r = await this.db.query<{ id: string; kind: string }>(
      `SELECT id, kind FROM principals WHERE token_hash = $1 AND revoked_at IS NULL`,
      [hashToken(token)],
    );
    return r.rows[0] ?? null;
  }

  // --- ask -----------------------------------------------------------------

  async ask(raw: AskInput, askedBy: string): Promise<AskResult> {
    const input = askInput.parse(raw);
    const area = this.area(input.area, input.paths);
    const stakes = input.stakes ?? area.stakes;
    const threshold = thresholdFor(this.config, stakes);
    const embedding = await this.embedder.embed(input.question);
    const candidates = await this.evidence(embedding, area.name);
    const s = score(candidates, input.options, {
      near: this.config.retrieval.near,
      ruleMatch: this.config.retrieval.rule_match,
    });

    const askId = newId("ask");
    const confident = threshold !== null && s.answer !== null && s.confidence > threshold;
    const evidence = { basis: s.basis, agreement: s.agreement, support: s.support, novel: s.novel, split: s.split, unmatched: s.unmatched };

    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      if (confident) {
        const rulingId = await this.nextId(client, "precedent");
        const precedents = s.split[0]?.rulings.map((r) => r.id) ?? [];
        const why = this.explain(s);
        const receipt = this.receipt(askId, askedBy, input.question, input.options, "answered", s.answer, rulingId, s.confidence);
        await client.query(
          `INSERT INTO asks (id, kind, asked_by, task, question, options, area, paths, stakes, mode, result, answer, confidence, threshold, evidence, receipt)
           VALUES ($1, 'ask', $2, $3, $4, $5, $6, $7, $8, $9, 'answered', $10, $11, $12, $13, $14)`,
          [askId, askedBy, input.task ?? null, input.question, JSON.stringify(input.options), area.name, input.paths, stakes, area.mode,
            s.answer, s.confidence, threshold, JSON.stringify(evidence), receipt],
        );
        await client.query(
          `INSERT INTO rulings (id, kind, question, options, answer, why, area, decided_by, confidence, stakes, mode, status, ask_id, source, embedding)
           VALUES ($1, 'precedent', $2, $3, $4, $5, $6, $7, $8, $9, $10, 'active', $11, $12, $13)`,
          [rulingId, input.question, JSON.stringify(input.options), s.answer, why, area.name, DECIDER, s.confidence, stakes, area.mode,
            askId, `ask:${askId}`, toPgVector(embedding)],
        );
        await client.query(`UPDATE asks SET ruling_id = $1 WHERE id = $2`, [rulingId, askId]);
        for (const p of precedents) {
          await client.query(`INSERT INTO links (from_id, rel, to_id) VALUES ($1, 'precedent_of', $2) ON CONFLICT DO NOTHING`, [p, rulingId]);
        }
        await client.query("COMMIT");
        return {
          status: "answered", ask_id: askId, answer: s.answer!, why, ruling_id: rulingId, basis: s.basis, precedents,
          confidence: s.confidence, threshold, area: area.name, mode: area.mode, stakes, receipt,
        };
      }

      const reason: NeedsPerson["reason"] =
        threshold === null ? "always_ask" : s.novel ? "novel" : s.answer === null ? "no_matching_option" : "low_confidence";
      const escalationId = newId("esc");
      const receipt = this.receipt(askId, askedBy, input.question, input.options, "needs_person", null, null, s.confidence);
      await client.query(
        `INSERT INTO asks (id, kind, asked_by, task, question, options, area, paths, stakes, mode, result, confidence, threshold, escalation_id, evidence, receipt)
         VALUES ($1, 'ask', $2, $3, $4, $5, $6, $7, $8, $9, 'needs_person', $10, $11, $12, $13, $14)`,
        [askId, askedBy, input.task ?? null, input.question, JSON.stringify(input.options), area.name, input.paths, stakes, area.mode,
          s.confidence, threshold, escalationId, JSON.stringify({ ...evidence, context: input.context ?? null }), receipt],
      );
      await client.query(
        `INSERT INTO escalations (id, ask_id, owner, question, options, area, split) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [escalationId, askId, area.owner, input.question, JSON.stringify(input.options), area.name, JSON.stringify({ split: s.split, unmatched: s.unmatched, reason, context: input.context ?? null })],
      );
      await client.query("COMMIT");
      const who = area.owner.replace(/^human:/, "");
      return {
        status: "needs_person", ask_id: askId, escalation_id: escalationId, owner: area.owner, reason,
        suggestion: s.answer, split: s.split, unmatched: s.unmatched, confidence: s.confidence, threshold,
        area: area.name, mode: area.mode, stakes, receipt,
        next_step:
          `Stop and ask ${who} this question in the chat${s.split.length ? ", showing what past rulings said" : ""}. ` +
          `Ask for their reason too. Then call the answer tool with escalation_id ${escalationId}, their answer and their reason, ` +
          `and follow the answer.`,
      };
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  // --- answer an escalation --------------------------------------------------

  async answer(raw: AnswerInput, recordedBy: string): Promise<{ ruling_id: string; receipt: string; escalation_id: string }> {
    const input = answerInput.parse(raw);
    const esc = await this.db.query<{ id: string; ask_id: string; owner: string; question: string; options: string[]; area: string; status: string; stakes: Stakes; asked_by: string }>(
      `SELECT e.id, e.ask_id, e.owner, e.question, e.options, e.area, e.status, a.stakes, a.asked_by
       FROM escalations e JOIN asks a ON a.id = e.ask_id WHERE e.id = $1`,
      [input.escalation_id],
    );
    const e = esc.rows[0];
    if (!e) throw new HttpError(404, `No escalation ${input.escalation_id}`);
    if (e.status !== "open") throw new HttpError(409, `Escalation ${e.id} is already ${e.status}`);

    const decidedBy = input.decided_by ?? (recordedBy.startsWith("human:") ? recordedBy : e.owner);
    const ruling = await this.addRuling(
      {
        question: e.question, answer: input.answer, why: input.why, options: e.options, area: e.area, scope: input.scope,
        stakes: e.stakes, decided_by: decidedBy, source: input.source ?? `escalation:${e.id}`, reversible: input.reversible,
      },
      recordedBy,
      e.ask_id,
    );
    await this.db.query(`UPDATE escalations SET status = 'answered', ruling_id = $1, answered_at = now() WHERE id = $2`, [ruling.id, e.id]);
    await this.db.query(`UPDATE asks SET ruling_id = $1, answer = $2 WHERE id = $3`, [ruling.id, input.answer, e.ask_id]);
    const receipt = this.receipt(e.ask_id, e.asked_by, e.question, e.options, "ruled", input.answer, ruling.id, null);
    return { ruling_id: ruling.id, receipt, escalation_id: e.id };
  }

  async dismiss(escalationId: string): Promise<void> {
    const r = await this.db.query(`UPDATE escalations SET status = 'dismissed' WHERE id = $1 AND status = 'open'`, [escalationId]);
    if (r.rowCount === 0) throw new HttpError(404, `No open escalation ${escalationId}`);
  }

  // --- log a decision the agent made alone ---------------------------------

  async logDecision(raw: LogInput, loggedBy: string): Promise<{ ask_id: string; ruling_id: string; receipt: string }> {
    const input = logInput.parse(raw);
    const area = this.area(input.area, input.paths);
    const askId = newId("ask");
    const embedding = await this.embedder.embed(input.question);
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      const rulingId = await this.nextId(client, "precedent");
      const receipt = this.receipt(askId, loggedBy, input.question, input.options, "logged", input.choice, rulingId, null);
      await client.query(
        `INSERT INTO asks (id, kind, asked_by, task, question, options, area, paths, stakes, mode, result, answer, ruling_id, receipt)
         VALUES ($1, 'log', $2, $3, $4, $5, $6, $7, $8, $9, 'logged', $10, NULL, $11)`,
        [askId, loggedBy, input.task ?? null, input.question, JSON.stringify(input.options), area.name, input.paths, area.stakes, area.mode, input.choice, receipt],
      );
      // Agent-made choices are proposals: never precedent until a person confirms them.
      await client.query(
        `INSERT INTO rulings (id, kind, question, options, answer, why, area, decided_by, stakes, mode, status, ask_id, source, embedding)
         VALUES ($1, 'precedent', $2, $3, $4, $5, $6, $7, $8, 'record', 'proposed', $9, $10, $11)`,
        [rulingId, input.question, JSON.stringify(input.options), input.choice, input.why, area.name, loggedBy, area.stakes, askId,
          `ask:${askId}`, toPgVector(embedding)],
      );
      await client.query(`UPDATE asks SET ruling_id = $1 WHERE id = $2`, [rulingId, askId]);
      await client.query("COMMIT");
      return { ask_id: askId, ruling_id: rulingId, receipt };
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  // --- rulings -------------------------------------------------------------

  /** Records a ruling made by a person, directly or through an escalation. */
  async addRuling(raw: RuleInput, recordedBy: string, askId: string | null = null): Promise<Ruling> {
    const input = ruleInput.parse(raw);
    const area = this.area(input.area);
    const decidedBy = input.decided_by ?? (recordedBy.startsWith("human:") ? recordedBy : area.owner);
    const embedding = await this.embedder.embed(input.question);
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      const id = await this.nextId(client, input.kind);
      if (input.supersedes) {
        const r = await client.query(`UPDATE rulings SET status = 'superseded' WHERE id = $1 AND status IN ('active', 'proposed')`, [input.supersedes]);
        if (r.rowCount === 0) throw new HttpError(404, `No active ruling ${input.supersedes} to supersede`);
      }
      await client.query(
        `INSERT INTO rulings (id, kind, question, options, answer, why, area, scope, decided_by, recorded_by, stakes, reversible, mode, status, supersedes, source, ask_id, embedding)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'active', $14, $15, $16, $17)`,
        [id, input.kind, input.question, JSON.stringify(input.options), input.answer, input.why, area.name, input.scope, decidedBy,
          recordedBy === decidedBy ? null : recordedBy, input.stakes ?? area.stakes, input.reversible,
          area.mode, input.supersedes ?? null, input.source ?? null, askId, toPgVector(embedding)],
      );
      if (input.supersedes) {
        await client.query(`INSERT INTO links (from_id, rel, to_id) VALUES ($1, 'supersedes', $2) ON CONFLICT DO NOTHING`, [id, input.supersedes]);
      }
      await client.query("COMMIT");
      return (await this.getRuling(id))!;
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  /** A person overrules a ruling (often a model answer): the new ruling supersedes it, and the old one's outcome is recorded. */
  async overrule(id: string, answer: string, why: string, by: string): Promise<Ruling> {
    const old = await this.getRuling(id);
    if (!old) throw new HttpError(404, `No ruling ${id}`);
    await this.db.query(`UPDATE rulings SET outcome = $1 WHERE id = $2`, [
      JSON.stringify({ checked_at: new Date().toISOString(), result: "overturned", by }),
      id,
    ]);
    return this.addRuling(
      { question: old.question, answer, why, options: old.options, area: old.area ?? undefined, scope: old.scope, supersedes: id,
        decided_by: by.startsWith("human:") ? by : undefined, reversible: old.reversible },
      by,
    );
  }

  /** Confirms a ruling: a proposed one becomes active precedent, and a model answer is marked as kept. */
  async confirm(id: string, by: string): Promise<Ruling> {
    const old = await this.getRuling(id);
    if (!old) throw new HttpError(404, `No ruling ${id}`);
    const area = this.area(old.area ?? undefined);
    await this.db.query(
      `UPDATE rulings SET status = CASE WHEN status = 'proposed' THEN 'active' ELSE status END,
         mode = CASE WHEN mode = 'record' THEN $3 ELSE mode END,
         outcome = $2
       WHERE id = $1`,
      [id, JSON.stringify({ checked_at: new Date().toISOString(), result: "kept", by }), area.mode === "record" ? "advise" : area.mode],
    );
    return (await this.getRuling(id))!;
  }

  async getRuling(id: string): Promise<Ruling | null> {
    const r = await this.db.query<Ruling>(`SELECT ${RULING_COLUMNS} FROM rulings WHERE id = $1`, [id]);
    return r.rows[0] ?? null;
  }

  async listRulings(filter: { area?: string; status?: string; limit?: number } = {}): Promise<Ruling[]> {
    const r = await this.db.query<Ruling>(
      `SELECT ${RULING_COLUMNS} FROM rulings
       WHERE ($1::text IS NULL OR area = $1) AND ($2::text IS NULL OR status = $2)
       ORDER BY created_at DESC LIMIT $3`,
      [filter.area ?? null, filter.status ?? null, filter.limit ?? 50],
    );
    return r.rows;
  }

  async search(query: string, limit = 8): Promise<{ rulings: (Ruling & { similarity: number })[]; terms: { term: string; definition: string; similarity: number }[] }> {
    const v = toPgVector(await this.embedder.embed(query));
    const rulings = await this.db.query<Ruling & { similarity: number }>(
      `SELECT ${RULING_COLUMNS}, round((1 - (embedding <=> $1))::numeric, 3)::float AS similarity
       FROM rulings WHERE status IN ('active', 'proposed') ORDER BY embedding <=> $1 LIMIT $2`,
      [v, limit],
    );
    const terms = await this.db.query<{ term: string; definition: string; similarity: number }>(
      `SELECT term, definition, round((1 - (embedding <=> $1))::numeric, 3)::float AS similarity
       FROM terms ORDER BY embedding <=> $1 LIMIT $2`,
      [v, Math.min(limit, 5)],
    );
    return { rulings: rulings.rows, terms: terms.rows };
  }

  async upsertTerm(term: string, definition: string, source?: string): Promise<void> {
    const v = toPgVector(await this.embedder.embed(`${term}: ${definition}`));
    await this.db.query(
      `INSERT INTO terms (term, definition, source, embedding) VALUES ($1, $2, $3, $4)
       ON CONFLICT (term) DO UPDATE SET definition = EXCLUDED.definition, source = EXCLUDED.source, embedding = EXCLUDED.embedding, updated_at = now()`,
      [term, definition, source ?? null, v],
    );
  }

  /** Recomputes every embedding, for example after switching embedders. */
  async reindex(): Promise<number> {
    const rows = (await this.db.query<{ id: string; question: string }>(`SELECT id, question FROM rulings`)).rows;
    for (const r of rows) {
      await this.db.query(`UPDATE rulings SET embedding = $1 WHERE id = $2`, [toPgVector(await this.embedder.embed(r.question)), r.id]);
    }
    const terms = (await this.db.query<{ term: string; definition: string }>(`SELECT term, definition FROM terms`)).rows;
    for (const t of terms) {
      await this.db.query(`UPDATE terms SET embedding = $1 WHERE term = $2`, [toPgVector(await this.embedder.embed(`${t.term}: ${t.definition}`)), t.term]);
    }
    return rows.length + terms.length;
  }

  // --- inbox and receipts --------------------------------------------------

  async inbox(owner?: string): Promise<unknown[]> {
    const r = await this.db.query(
      `SELECT e.id, e.question, e.options, e.area, e.owner, e.split, e.created_at, a.asked_by, a.task, a.stakes
       FROM escalations e JOIN asks a ON a.id = e.ask_id
       WHERE e.status = 'open' AND ($1::text IS NULL OR e.owner = $1)
       ORDER BY e.created_at`,
      [owner ?? null],
    );
    return r.rows;
  }

  /**
   * Checks a receipt: the signature must be valid and the ask must be in the
   * service's own log with the same question. This is what the checker uses.
   */
  async verifyReceipt(receipt: string): Promise<{ valid: boolean; reason?: string; payload?: ReceiptPayload; ask?: unknown }> {
    const payload = this.signer.verify(receipt);
    if (!payload) return { valid: false, reason: "bad signature or malformed receipt" };
    const r = await this.db.query<{ id: string; asked_by: string; question: string; options: string[]; result: string; answer: string | null; ruling_id: string | null; area: string; created_at: string }>(
      `SELECT id, asked_by, question, options, result, answer, ruling_id, area, created_at FROM asks WHERE id = $1`,
      [payload.ask],
    );
    const ask = r.rows[0];
    if (!ask) return { valid: false, reason: "ask not in the service log", payload };
    if (questionHash(ask.question, ask.options) !== payload.q) return { valid: false, reason: "question does not match the log", payload, ask };
    if (ask.asked_by !== payload.by) return { valid: false, reason: "asker does not match the log", payload, ask };
    return { valid: true, payload, ask };
  }

  async stats(): Promise<Record<string, unknown>> {
    const r = await this.db.query(
      `SELECT
         count(*) FILTER (WHERE kind = 'ask') AS asks,
         count(*) FILTER (WHERE result = 'answered') AS answered,
         count(*) FILTER (WHERE result = 'needs_person') AS to_people,
         count(*) FILTER (WHERE kind = 'log') AS logged
       FROM asks`,
    );
    const rulings = await this.db.query(`SELECT status, count(*)::int AS n FROM rulings GROUP BY status`);
    const row = r.rows[0] as Record<string, string>;
    const asks = Number(row.asks);
    return {
      asks,
      answered_by_model: Number(row.answered),
      sent_to_people: Number(row.to_people),
      ask_rate: asks ? Number(row.to_people) / asks : null,
      decisions_logged_without_asking: Number(row.logged),
      rulings: Object.fromEntries(rulings.rows.map((x: { status: string; n: number }) => [x.status, x.n])),
    };
  }

  publicKey(): string {
    return this.signer.publicKeyPem();
  }

  // --- internals -----------------------------------------------------------

  private area(name?: string, paths: string[] = []) {
    try {
      return resolveArea(this.config, name, paths);
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
  }

  /**
   * Past rulings that count as evidence: active, in a binding mode, and either
   * made by a person, an approved rule, or a model answer that survived review.
   * A specific area searches itself and the default area; the default area searches everything.
   */
  private async evidence(embedding: number[], area: string): Promise<Candidate[]> {
    const general = this.config.default_area.name;
    const r = await this.db.query<Candidate>(
      `SELECT id, kind, question, answer, why, (1 - (embedding <=> $1))::float AS similarity
       FROM rulings
       WHERE status = 'active' AND mode IN ('enforce', 'advise')
         AND (decided_by LIKE 'human:%' OR kind = 'rule' OR outcome->>'result' = 'kept')
         AND ($2::text = $3::text OR area = $2 OR area = $3 OR area IS NULL)
       ORDER BY embedding <=> $1 LIMIT $4`,
      [toPgVector(embedding), area, general, this.config.retrieval.limit],
    );
    return r.rows;
  }

  private explain(s: Score): string {
    if (s.basis === "rule") {
      const r = s.split.find((g) => g.answer === s.answer)?.rulings[0];
      return `Covered by an approved rule${r?.why ? `: ${r.why}` : "."}`;
    }
    const top = s.split[0];
    const reasons = (top?.rulings ?? []).filter((r) => r.why).slice(0, 3).map((r) => `${r.id}: ${r.why}`);
    return `Follows ${top?.rulings.length ?? 0} past ruling(s). ${reasons.join(" ")}`.trim();
  }

  private receipt(
    askId: string, by: string, question: string, options: string[], result: ReceiptPayload["result"],
    answer: string | null, ruling: string | null, conf: number | null,
  ): string {
    return this.signer.sign({
      v: 1, ask: askId, by, q: questionHash(question, options), result, answer, ruling, conf, at: new Date().toISOString(),
    });
  }

  private async nextId(client: { query: Db["query"] }, kind: "precedent" | "rule"): Promise<string> {
    if (kind === "rule") {
      const r = await client.query<{ n: string }>(`SELECT nextval('rule_seq') AS n`);
      return `R-${String(r.rows[0]!.n).padStart(3, "0")}`;
    }
    const r = await client.query<{ n: string }>(`SELECT nextval('ruling_seq') AS n`);
    return `D-${String(r.rows[0]!.n).padStart(4, "0")}`;
  }
}
