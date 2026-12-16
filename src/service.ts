import { randomBytes, createHash } from "node:crypto";
import { z } from "zod";
import type { Db } from "./db.js";
import { type Config, type Mode, type Stakes, STAKES, areaForPath, resolveArea, thresholdFor } from "./config.js";
import { type Embedder, toPgVector } from "./embed.js";
import { type Signer, type ReceiptPayload, questionHash } from "./receipts.js";
import { type Candidate, type Score, AGREED_CONFIDENCE, RULING_CONFIDENCE, score, normalise, matchOption } from "./confidence.js";
import type { Matcher } from "./matching.js";
import { ReviewError } from "./reviewer.js";
import { parseGlossary, renderAdr, titleFor } from "./docs.js";

export const DECIDER = "model:precedent-vote";
/** Similarity above which two questions with the same answer are the same decision. */
const DUPLICATE_SIMILARITY = 0.97;

// ---------------------------------------------------------------------------
// Inputs. The same schemas back the HTTP API and the MCP tools.

export const askInput = z.object({
  question: z.string().min(3).describe("The choice to make, as a question. One choice per ask."),
  options: z.array(z.string().min(1)).default([]).describe("The options you are choosing between, if there is a fixed set."),
  area: z.string().optional().describe("Area name from the Arbiter settings. Only for questions that touch no files: when paths match an area, the paths decide."),
  paths: z.array(z.string()).default([]).describe("Files this choice affects, relative to the repo root. Always give them when you know them: they decide the area, and a receipt only covers files in its area."),
  stakes: z.enum(STAKES).optional().describe("low, medium, high or critical. Defaults to the area's stakes."),
  task: z.string().optional().describe("The task you are working on, in a few words."),
  context: z.string().optional().describe("Anything a person would need to answer well."),
});
export type AskInput = z.input<typeof askInput>;

export const decisionContext = z
  .object({
    options_considered: z
      .array(
        z.object({
          option: z.string().min(1),
          chosen: z.boolean().default(false),
          reason: z.string().optional().describe("Why it was chosen or rejected."),
        }),
      )
      .default([])
      .describe("Every option that was weighed, including the ones turned down, with the reason for each."),
    constraints: z.array(z.string()).default([]).describe("Facts or principles the decision rests on, such as 'mobile is the priority'."),
    consequences: z.string().optional().describe("What follows from the decision: what it makes easier, harder or necessary."),
    background: z.string().optional().describe("The situation that raised the question."),
  })
  .describe("The full context of the decision, so later readers and models can reason from it.");
export type DecisionContext = z.infer<typeof decisionContext>;

/** Text a person wrote: it must contain a letter or digit, so "", "   " and "..." are refused. */
const said = (min: number) =>
  z.string().min(min).refine((s) => /[\p{L}\p{N}]/u.test(s), { message: "Write it in words: this can't be empty or only punctuation, such as \"...\"" });

export const answerInput = z.object({
  escalation_id: z.string().describe("The escalation_id that ask returned."),
  answer: said(1).describe("The person's answer, in their words or as the chosen option."),
  why: said(3).describe("The person's reason. Ask them for it: it is what lets Arbiter answer similar questions later."),
  scope: z.array(z.string()).default([]).describe("Optional tags, such as ui or typography."),
  reversible: z.boolean().default(true),
  source: z.string().optional().describe("Link to where the answer was given, if any."),
  title: z.string().optional().describe("A short name for the decision, such as 'Pixel font for all UI text'."),
  context: decisionContext.optional(),
});
export type AnswerInput = z.input<typeof answerInput>;

export type AnswerResult =
  | { status: "answered"; ruling_id: string; receipt: string; escalation_id: string }
  | { status: "awaiting_confirmation"; escalation_id: string; next_step: string };

export type EscalationStatus =
  | { status: "answered"; escalation_id: string; answer: string | null; why: string | null; ruling_id: string | null; answered_by: string | null; receipt?: string }
  | { status: "waiting" | "awaiting_confirmation" | "dismissed"; escalation_id: string; owner: string; relayed_answer?: string };

export const logInput = z.object({
  question: z.string().min(3).describe("The choice you made without asking, as a question."),
  choice: said(1).describe("What you chose."),
  why: said(3).describe("Why you chose it."),
  options: z.array(z.string()).default([]),
  area: z.string().optional(),
  paths: z.array(z.string()).default([]),
  task: z.string().optional(),
});
export type LogInput = z.input<typeof logInput>;

export const ruleInput = z.object({
  question: z.string().min(3),
  answer: said(1),
  why: said(3),
  kind: z.enum(["precedent", "rule"]).default("precedent"),
  options: z.array(z.string()).default([]),
  area: z.string().optional(),
  scope: z.array(z.string()).default([]),
  stakes: z.enum(STAKES).optional(),
  decided_by: z.string().regex(/^human:.+/).optional(),
  source: z.string().optional(),
  supersedes: z.string().optional(),
  reversible: z.boolean().default(true),
  title: z.string().optional(),
  context: decisionContext.optional(),
  source_ref: z.string().optional(),
  status: z.enum(["active", "proposed"]).default("active"),
});
export type RuleInput = z.input<typeof ruleInput>;

export const proposalInput = z.object({
  title: z.string().min(3).describe("A short name for the decision."),
  question: z.string().min(3).describe("The question this decision answers, phrased as an agent would ask it."),
  answer: said(1).describe("What was decided, as stated in the source."),
  why: said(3).describe("The reason, from the source. If the source gives none, say so."),
  options: z.array(z.string()).default([]),
  area: z.string().optional(),
  scope: z.array(z.string()).default([]).describe("Topic tags, such as currency or combat. Related decisions should share a tag: ADRs are generated per tag."),
  stakes: z.enum(STAKES).optional(),
  kind: z.enum(["precedent", "rule"]).default("precedent").describe("rule for a general principle that covers many questions; precedent for one specific choice."),
  context: decisionContext.optional(),
  source: z.string().min(1).describe("The file it came from, such as GAME_DESIGN.md."),
  source_ref: z.string().optional().describe("Where in the file, such as a heading anchor or line range."),
});
export type ProposalInput = z.input<typeof proposalInput>;

export const proposeInput = z.object({
  proposals: z.array(proposalInput).min(1).max(50),
});

export const conflictInput = z.object({
  ruling_id: z.string().describe("The ruling (active or proposed) involved in the conflict."),
  other_id: z.string().optional().describe("The other ruling, when two rulings disagree."),
  artifact: z.string().optional().describe("The doc, ADR or code location that contradicts the ruling, such as GAME_DESIGN.md#currency."),
  description: z.string().min(10).describe("What disagrees, quoting both sides briefly."),
});
export type ConflictInput = z.input<typeof conflictInput>;

export interface DocUpdate {
  conflict: string;
  artifact: string;
  follow: Ruling | null;
  note: string | null;
  settled: string;
  /** For an agent: an ask already answered by the owner's settlement, and its receipt to cite in the commit. */
  ask_id?: string;
  receipt?: string;
}

/** The repo path in a conflict's artifact, such as "owner/repo:docs/a.md#L4" or "GLOSSARY.md#term". */
export function artifactPath(artifact: string): string {
  return artifact.replace(/^[^\s/:]+\/[^\s/:]+:/, "").replace(/#.*$/, "");
}

export const openQuestionInput = z.object({
  question: z.string().min(3).describe("The undecided question, phrased as an agent would ask it."),
  notes: z.string().optional().describe("What has been considered so far: options, leanings, what it depends on."),
  area: z.string().optional(),
  scope: z.array(z.string()).default([]),
  source: z.string().optional(),
  source_ref: z.string().optional(),
});

export interface OpenQuestion {
  id: string;
  question: string;
  notes: string | null;
  area: string | null;
  scope: string[];
  source: string | null;
  source_ref: string | null;
  status: string;
  ruling_id: string | null;
  recorded_by: string;
  created_at: string;
}
const OPEN_COLUMNS = `id, question, notes, area, scope, source, source_ref, status, ruling_id, recorded_by, created_at`;

export const resolveInput = z.object({
  action: z.enum(["keep", "overrule", "fix_artifact", "reject_and_fix", "dismiss"]),
  keep: z.string().optional().describe("For keep: the ruling id that wins."),
  answer: z.string().optional().describe("For overrule: the new answer."),
  why: z.string().optional().describe("For overrule: the reason. For the others: an optional note."),
});
export type ResolveInput = z.input<typeof resolveInput>;

export const checkInput = z.object({
  paths: z.array(z.string().min(1)).min(1).max(1000)
    .describe("Files the change touches, relative to the governed repo's root."),
  receipts: z.array(z.string().min(1)).optional()
    .describe("Proof that the agent asked: receipts or ask ids, for example from a commit's Arbiter-Receipt trailers. Without them, the caller's recent asks count."),
});
export type CheckInput = z.input<typeof checkInput>;

export type Verdict = "allow" | "warn" | "block";

export interface AreaCheck {
  area: string;
  mode: Mode;
  paths: string[];
  verdict: Verdict;
  /** Asks that cover this area: answered, ruled by a person, or (in Advise) logged. */
  covered_by: string[];
  /** Escalations in this area still waiting for a person. */
  waiting_on: string[];
  reason: string;
}

export interface CheckResult {
  verdict: Verdict;
  areas: AreaCheck[];
  invalid_receipts: { receipt: string; reason: string }[];
  message: string;
}

export interface Conflict {
  id: string;
  ruling_id: string;
  other_id: string | null;
  artifact: string | null;
  description: string;
  area: string | null;
  owner: string | null;
  reported_by: string;
  status: string;
  resolution: unknown;
  created_at: string;
}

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
  reason: "always_ask" | "novel" | "low_confidence" | "no_matching_option" | "open_question";
  /** Set when the question matches one the team has recorded as undecided. */
  open_question?: { id: string; question: string; notes: string | null };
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
  title: string | null;
  context: DecisionContext | Record<string, never>;
  source_ref: string | null;
  created_at: string;
}

const RULING_COLUMNS = `id, kind, question, options, answer, why, area, scope, decided_by, recorded_by, confidence, stakes,
  reversible, mode, status, supersedes, source, outcome, ask_id, title, context, source_ref, created_at`;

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
    private readonly matcher: Matcher | null = null,
    private readonly log: (line: string) => void = () => {},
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
    let s = score(candidates, input.options, {
      near: this.config.retrieval.near,
      ruleMatch: this.config.retrieval.rule_match,
      rulingMatch: this.config.retrieval.ruling_match,
    });
    const shortlist = candidates.filter((c) => c.recall >= this.config.retrieval.shortlist);

    let open: Awaited<ReturnType<DecisionService["nearestOpenQuestion"]>> = null;
    let match: { ruling: string; reason: string; model: string } | null = null;
    if (threshold !== null && !(s.answer !== null && s.confidence > threshold) && s.basis !== "rule") {
      open = await this.nearestOpenQuestion(embedding);
      // A deliberately undecided question is never matched to a ruling.
      // One model's match (0.9) is enough below high stakes. At high stakes it
      // takes every model naming the same ruling, and only when the owner allows it.
      const agreeing = RULING_CONFIDENCE <= threshold && AGREED_CONFIDENCE > threshold &&
        this.config.retrieval.agreement_match && !!this.matcher?.agree;
      if (!open && this.matcher && shortlist.length && (RULING_CONFIDENCE > threshold || agreeing)) {
        const m = await this.modelMatch(input.question, input.options, input.context ?? null, shortlist, s, agreeing);
        if (m) {
          s = m.score;
          match = m.match;
        }
      }
    }

    const askId = newId("ask");
    const confident = threshold !== null && s.answer !== null && s.confidence > threshold;
    const evidence = {
      basis: s.basis, agreement: s.agreement, support: s.support, novel: s.novel, split: s.split, unmatched: s.unmatched,
      ...(match ? { match } : {}),
    };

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

      if (!open && s.basis !== "rule" && threshold === null) open = await this.nearestOpenQuestion(embedding);
      const reason: NeedsPerson["reason"] =
        threshold === null ? "always_ask" : open ? "open_question" : s.novel ? "novel" : s.answer === null ? "no_matching_option" : "low_confidence";
      const openInfo = open ? { id: open.id, question: open.question, notes: open.notes } : undefined;
      // The same agent asking the same question again while it still waits joins
      // that escalation: the person answers once, and the ask rate counts it once.
      const repeatOf = await this.waitingEscalation(client, askedBy, input.question, input.options, area.name);
      const escalationId = repeatOf ?? newId("esc");
      const receipt = this.receipt(askId, askedBy, input.question, input.options, "needs_person", null, null, s.confidence);
      await client.query(
        `INSERT INTO asks (id, kind, asked_by, task, question, options, area, paths, stakes, mode, result, confidence, threshold, escalation_id, evidence, receipt)
         VALUES ($1, 'ask', $2, $3, $4, $5, $6, $7, $8, $9, 'needs_person', $10, $11, $12, $13, $14)`,
        [askId, askedBy, input.task ?? null, input.question, JSON.stringify(input.options), area.name, input.paths, stakes, area.mode,
          s.confidence, threshold, escalationId, JSON.stringify({ ...evidence, context: input.context ?? null, ...(repeatOf ? { repeat_of: repeatOf } : {}) }), receipt],
      );
      if (!repeatOf) {
        await client.query(
          `INSERT INTO escalations (id, ask_id, owner, question, options, area, split) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [escalationId, askId, area.owner, input.question, JSON.stringify(input.options), area.name, JSON.stringify({ split: s.split, unmatched: s.unmatched, reason, context: input.context ?? null, open_question: openInfo?.id ?? null, shortlist: shortlist.map((c) => c.id) })],
        );
      }
      await client.query("COMMIT");
      const who = area.owner.replace(/^human:/, "");
      return {
        status: "needs_person", ask_id: askId, escalation_id: escalationId, owner: area.owner, reason,
        suggestion: s.answer, split: s.split, unmatched: s.unmatched, confidence: s.confidence, threshold,
        area: area.name, mode: area.mode, stakes, receipt,
        ...(openInfo ? { open_question: openInfo } : {}),
        next_step:
          (openInfo
            ? `This matches open question ${openInfo.id}, which ${who} hasn't decided yet${openInfo.notes ? ` (considered so far: ${openInfo.notes})` : ""}. ` +
              `Don't assume an answer. Ask ${who} whether they want to decide it now; if not, avoid depending on it. `
            : "") +
          `Stop and ask ${who} this question in the chat${s.split.length ? ", showing what past rulings said" : ""}. ` +
          `Ask for their reason too. They can answer in Arbiter themselves (\`arbiter answer ${escalationId}\`), or tell you and ` +
          `you pass it on with the answer tool, which they then confirm. Call get_answer with escalation_id ${escalationId} ` +
          `(it can wait) to get the answer and its receipt, then follow the answer.`,
      };
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  // --- answer an escalation --------------------------------------------------

  /**
   * Records an answer to an escalation. Only a person can give a person's
   * answer (ADR 0002): when a person calls this, the answer becomes a ruling
   * at once. When an agent passes on an answer, it waits on the escalation
   * until a person confirms it with confirmAnswer.
   */
  async answer(raw: AnswerInput, recordedBy: string): Promise<AnswerResult> {
    const input = answerInput.parse(raw);
    if (!recordedBy.startsWith("human:")) return this.relayAnswer(input, recordedBy);
    return this.ruleOnEscalation(input, recordedBy, recordedBy);
  }

  /** An agent passes on what it says the person answered. Nothing is decided until a person confirms it. */
  private async relayAnswer(input: z.infer<typeof answerInput>, relayedBy: string): Promise<AnswerResult> {
    const r = await this.db.query<{ owner: string }>(
      `UPDATE escalations SET status = 'relayed', relayed = $2, relayed_by = $3, relayed_at = now()
       WHERE id = $1 AND status IN ('open', 'relayed') RETURNING owner`,
      [input.escalation_id, JSON.stringify(input), relayedBy],
    );
    if (r.rowCount === 0) {
      const e = await this.db.query<{ status: string }>(`SELECT status FROM escalations WHERE id = $1`, [input.escalation_id]);
      if (!e.rows[0]) throw new HttpError(404, `No escalation ${input.escalation_id}`);
      throw new HttpError(409, `Escalation ${input.escalation_id} is already ${e.rows[0].status}`);
    }
    const who = r.rows[0]!.owner.replace(/^human:/, "");
    return {
      status: "awaiting_confirmation",
      escalation_id: input.escalation_id,
      next_step:
        `Only ${who} can confirm their own answer. Ask them to run \`arbiter confirm ${input.escalation_id}\` ` +
        `(or \`arbiter review\`). Then call get_answer with this escalation_id to get the receipt. ` +
        `Until it is confirmed, the answer isn't a ruling and edits in Enforce areas stay blocked.`,
    };
  }

  /** A person confirms an answer an agent passed on, optionally changing it. */
  async confirmAnswer(escalationId: string, by: string, changes: { answer?: string; why?: string } = {}): Promise<AnswerResult> {
    if (!by.startsWith("human:")) throw new HttpError(403, "Only people can confirm an answer");
    const e = await this.db.query<{ status: string; relayed: z.infer<typeof answerInput> | null; relayed_by: string | null }>(
      `SELECT status, relayed, relayed_by FROM escalations WHERE id = $1`, [escalationId],
    );
    const row = e.rows[0];
    if (!row) throw new HttpError(404, `No escalation ${escalationId}`);
    if (row.status !== "relayed" || !row.relayed) throw new HttpError(409, `Escalation ${escalationId} has no answer waiting to be confirmed (it is ${row.status})`);
    const input = { ...row.relayed, ...(changes.answer ? { answer: changes.answer } : {}), ...(changes.why ? { why: changes.why } : {}) };
    return this.ruleOnEscalation(input, by, row.relayed_by ?? by);
  }

  /** What an agent gets back when it checks on an escalation: the status, and once a person has answered, the answer and a receipt. */
  async getAnswer(escalationId: string, askedBy: string, waitSeconds = 0): Promise<EscalationStatus> {
    const deadline = Date.now() + Math.min(Math.max(waitSeconds, 0), 50) * 1000;
    for (;;) {
      const r = await this.db.query<{
        id: string; status: string; ask_id: string; asked_by: string; question: string; options: string[]; ruling_id: string | null;
        answer: string | null; why: string | null; answered_by: string | null; relayed: { answer: string } | null; owner: string;
      }>(
        `SELECT e.id, e.status, e.ask_id, a.asked_by, e.question, e.options, e.ruling_id, r.answer, r.why, e.answered_by, e.relayed, e.owner
         FROM escalations e JOIN asks a ON a.id = e.ask_id LEFT JOIN rulings r ON r.id = e.ruling_id WHERE e.id = $1`,
        [escalationId],
      );
      const e = r.rows[0];
      if (!e) throw new HttpError(404, `No escalation ${escalationId}`);
      if (e.status === "answered") {
        const mine = e.asked_by === askedBy;
        return {
          status: "answered", escalation_id: e.id, answer: e.answer, why: e.why, ruling_id: e.ruling_id, answered_by: e.answered_by,
          ...(mine ? { receipt: this.receipt(e.ask_id, e.asked_by, e.question, e.options, "ruled", e.answer, e.ruling_id, null) } : {}),
        };
      }
      if (e.status === "dismissed" || Date.now() >= deadline) {
        const status = e.status === "open" ? "waiting" : e.status === "relayed" ? "awaiting_confirmation" : "dismissed";
        return {
          status, escalation_id: e.id, owner: e.owner,
          ...(e.relayed ? { relayed_answer: e.relayed.answer } : {}),
        };
      }
      await new Promise((res) => setTimeout(res, 1000));
    }
  }

  /** Turns an escalation into a ruling. `decidedBy` is always a person here. */
  private async ruleOnEscalation(
    input: z.infer<typeof answerInput>, decidedBy: string, recordedBy: string,
  ): Promise<AnswerResult> {
    const esc = await this.db.query<{ id: string; ask_id: string; owner: string; question: string; options: string[]; area: string; status: string; stakes: Stakes; asked_by: string }>(
      `SELECT e.id, e.ask_id, e.owner, e.question, e.options, e.area, e.status, a.stakes, a.asked_by
       FROM escalations e JOIN asks a ON a.id = e.ask_id WHERE e.id = $1`,
      [input.escalation_id],
    );
    const e = esc.rows[0];
    if (!e) throw new HttpError(404, `No escalation ${input.escalation_id}`);
    if (e.status !== "open" && e.status !== "relayed") throw new HttpError(409, `Escalation ${e.id} is already ${e.status}`);
    const ruling = await this.addRuling(
      {
        question: e.question, answer: input.answer, why: input.why, options: e.options, area: e.area, scope: input.scope,
        stakes: e.stakes, decided_by: decidedBy, source: input.source ?? `escalation:${e.id}`, reversible: input.reversible,
        title: input.title, context: input.context,
      },
      recordedBy,
      e.ask_id,
    );
    await this.db.query(
      `UPDATE escalations SET status = 'answered', ruling_id = $1, answered_at = now(), answered_by = $3 WHERE id = $2`,
      [ruling.id, e.id, decidedBy],
    );
    // An answer to a recorded open question decides it.
    await this.db.query(
      `UPDATE open_questions SET status = 'decided', ruling_id = $1, closed_at = now()
       WHERE status = 'open' AND id = (SELECT split->>'open_question' FROM escalations WHERE id = $2)`,
      [ruling.id, e.id],
    );
    await this.db.query(`UPDATE asks SET ruling_id = $1, answer = $2 WHERE id = $3`, [ruling.id, input.answer, e.ask_id]);
    await this.learnWording(e.id, e.question, input.answer, ruling.id);
    const receipt = this.receipt(e.ask_id, e.asked_by, e.question, e.options, "ruled", input.answer, ruling.id, null);
    return { status: "answered", ruling_id: ruling.id, receipt, escalation_id: e.id };
  }

  async dismiss(escalationId: string): Promise<void> {
    const r = await this.db.query(`UPDATE escalations SET status = 'dismissed' WHERE id = $1 AND status IN ('open', 'relayed')`, [escalationId]);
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
        `INSERT INTO rulings (id, kind, question, options, answer, why, area, scope, decided_by, recorded_by, stakes, reversible, mode, status,
           supersedes, source, ask_id, embedding, title, context, source_ref)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)`,
        [id, input.kind, input.question, JSON.stringify(input.options), input.answer, input.why, area.name, input.scope, decidedBy,
          recordedBy === decidedBy ? null : recordedBy, input.stakes ?? area.stakes, input.reversible,
          area.mode, input.status, input.supersedes ?? null, input.source ?? null, askId, toPgVector(embedding),
          input.title ?? null, JSON.stringify(input.context ?? {}), input.source_ref ?? null],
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
  /**
   * A person overrules a ruling: the new ruling supersedes it and keeps its
   * kind (a rule stays a rule), title, tags, stakes and context, unless new ones are given.
   */
  async overrule(
    id: string, answer: string, why: string, by: string,
    changes: { title?: string; context?: DecisionContext } = {},
  ): Promise<Ruling> {
    const old = await this.getRuling(id);
    if (!old) throw new HttpError(404, `No ruling ${id}`);
    if (!["active", "proposed"].includes(old.status)) throw new HttpError(409, `${id} is ${old.status}; only active or proposed rulings can be overruled`);
    const oldContext = (old.context ?? {}) as Partial<DecisionContext>;
    const next = await this.addRuling(
      {
        question: old.question, answer, why, kind: old.kind, options: old.options, area: old.area ?? undefined, scope: old.scope,
        stakes: old.stakes as Stakes, supersedes: id, decided_by: by.startsWith("human:") ? by : undefined, reversible: old.reversible,
        title: changes.title ?? old.title ?? undefined,
        // Constraints and background usually still hold; which option was chosen doesn't.
        context: changes.context ?? { options_considered: [], constraints: oldContext.constraints ?? [], background: oldContext.background },
      },
      by,
    );
    await this.db.query(`UPDATE rulings SET outcome = $1 WHERE id = $2`, [
      JSON.stringify({ checked_at: new Date().toISOString(), result: "overturned", by, replaced_by: next.id }),
      id,
    ]);
    return next;
  }

  /**
   * Withdraws an active ruling without replacing it, for example a test
   * ruling. It is kept as expired, never deleted. Model answers that rested on
   * it are withdrawn too, since their evidence is gone.
   */
  async retract(id: string, why: string, by: string): Promise<{ retracted: string[] }> {
    const old = await this.getRuling(id);
    if (!old || old.status !== "active") throw new HttpError(404, `No active ruling ${id}`);
    const outcome = (reason: string) => JSON.stringify({ checked_at: new Date().toISOString(), result: "retracted", by, reason });
    await this.db.query(`UPDATE rulings SET status = 'expired', outcome = $2 WHERE id = $1`, [id, outcome(why)]);
    const dependents = await this.db.query<{ id: string }>(
      `UPDATE rulings SET status = 'expired', outcome = $2
       WHERE status = 'active' AND decided_by LIKE 'model:%'
         AND id IN (SELECT to_id FROM links WHERE from_id = $1 AND rel = 'precedent_of')
       RETURNING id`,
      [id, outcome(`Rested on ${id}, which was retracted`)],
    );
    return { retracted: [id, ...dependents.rows.map((r) => r.id)] };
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
    const phrasings = (await this.db.query<{ id: number; question: string }>(`SELECT id, question FROM ruling_phrasings`)).rows;
    for (const p of phrasings) {
      await this.db.query(`UPDATE ruling_phrasings SET embedding = $1 WHERE id = $2`, [toPgVector(await this.embedder.embed(p.question)), p.id]);
    }
    const terms = (await this.db.query<{ term: string; definition: string }>(`SELECT term, definition FROM terms`)).rows;
    for (const t of terms) {
      await this.db.query(`UPDATE terms SET embedding = $1 WHERE term = $2`, [toPgVector(await this.embedder.embed(`${t.term}: ${t.definition}`)), t.term]);
    }
    return rows.length + terms.length;
  }

  // --- reconciliation: proposals and conflicts ----------------------------

  /**
   * Records decisions found in docs as proposals for the owner to confirm.
   * For each one, returns close existing rulings so the caller can judge
   * whether they agree, and report a conflict when they don't.
   */
  async propose(raw: z.input<typeof proposeInput>, recordedBy: string) {
    const { proposals } = proposeInput.parse(raw);
    const results = [];
    for (const p of proposals) {
      const area = this.area(p.area);
      const embedding = await this.embedder.embed(p.question);
      const similar = await this.similar(embedding, ["active", "proposed", "rejected"], 5);
      const same = similar.find((r) => r.similarity >= DUPLICATE_SIMILARITY && normalise(r.answer) === normalise(p.answer));
      if (same) {
        results.push({ title: p.title, status: same.status === "rejected" ? "previously_rejected" : "duplicate", of: same.id });
        continue;
      }
      const ruling = await this.addRuling(
        { ...p, area: area.name, decided_by: area.owner, status: "proposed" },
        recordedBy,
      );
      results.push({
        title: p.title,
        status: "proposed",
        id: ruling.id,
        similar: similar
          .filter((r) => r.status !== "rejected")
          .map((r) => ({ id: r.id, status: r.status, question: r.question, answer: r.answer, why: r.why, similarity: r.similarity })),
      });
    }
    return {
      results,
      next_step:
        "For each proposal with similar rulings, compare the answers. If one disagrees with another, call report_conflict. " +
        "Proposals stay inactive until the owner confirms them with `arbiter review`.",
    };
  }

  async reportConflict(raw: ConflictInput, reportedBy: string, opts: { fingerprint?: string } = {}): Promise<Conflict> {
    const input = conflictInput.parse(raw);
    if (!input.other_id && !input.artifact) throw new HttpError(400, "Give other_id or artifact: what does the ruling conflict with?");
    const ruling = await this.getRuling(input.ruling_id);
    if (!ruling) throw new HttpError(404, `No ruling ${input.ruling_id}`);
    if (input.other_id && !(await this.getRuling(input.other_id))) throw new HttpError(404, `No ruling ${input.other_id}`);
    const area = this.area(ruling.area ?? undefined);
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      const id = await this.nextId(client, "conflict");
      await client.query(
        `INSERT INTO conflicts (id, ruling_id, other_id, artifact, description, area, owner, reported_by, fingerprint)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [id, input.ruling_id, input.other_id ?? null, input.artifact ?? null, input.description, area.name, area.owner, reportedBy, opts.fingerprint ?? null],
      );
      await client.query("COMMIT");
      return (await this.getConflict(id))!;
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  async getConflict(id: string): Promise<Conflict | null> {
    const r = await this.db.query<Conflict>(`SELECT * FROM conflicts WHERE id = $1`, [id]);
    return r.rows[0] ?? null;
  }

  async listConflicts(status = "open"): Promise<Conflict[]> {
    const r = await this.db.query<Conflict>(`SELECT * FROM conflicts WHERE status = $1 ORDER BY created_at`, [status]);
    return r.rows;
  }

  /**
   * Settles a conflict. keep: one ruling wins and the other is superseded (or
   * rejected, if it was only proposed). overrule: a new ruling replaces both.
   * fix_artifact: the ruling stands and the doc or code must change.
   * dismiss: not a real conflict.
   */
  async resolveConflict(id: string, raw: ResolveInput, by: string): Promise<Conflict> {
    const input = resolveInput.parse(raw);
    const c = await this.getConflict(id);
    if (!c) throw new HttpError(404, `No conflict ${id}`);
    if (c.status !== "open") throw new HttpError(409, `Conflict ${id} is already ${c.status}`);
    const resolution: Record<string, unknown> = { action: input.action, by, at: new Date().toISOString(), note: input.why ?? null };

    if (input.action === "keep") {
      const sides = [c.ruling_id, c.other_id].filter(Boolean) as string[];
      if (!input.keep || !sides.includes(input.keep)) throw new HttpError(400, `keep must be one of ${sides.join(", ")}`);
      const loser = sides.find((x) => x !== input.keep);
      await this.activate(input.keep, by);
      if (loser) await this.retire(loser, input.keep);
      resolution.kept = input.keep;
    } else if (input.action === "overrule") {
      if (!input.answer || !input.why) throw new HttpError(400, "overrule needs answer and why");
      const replaced = await this.overrule(c.ruling_id, input.answer, input.why, by);
      if (c.other_id) await this.retire(c.other_id, replaced.id);
      resolution.new_ruling = replaced.id;
      if (c.artifact) resolution.artifact_to_fix = c.artifact;
    } else if (input.action === "reject_and_fix") {
      // The doc is wrong and so is the ruling drafted from it: reject or retire the ruling, and the doc still needs changing.
      if (!c.artifact) throw new HttpError(400, "reject_and_fix is for conflicts with a doc or code");
      const r = await this.getRuling(c.ruling_id);
      if (r?.status === "proposed") await this.reject(c.ruling_id, by, input.why);
      else if (r?.status === "active") await this.retract(c.ruling_id, input.why ?? "Rejected when settling a conflict", by);
      resolution.artifact_to_fix = c.artifact;
    } else if (input.action === "fix_artifact") {
      if (!c.artifact) throw new HttpError(400, "fix_artifact is for conflicts with a doc or code; this one is between two rulings");
      await this.activate(c.ruling_id, by);
      resolution.artifact_to_fix = c.artifact;
    }

    await this.db.query(
      `UPDATE conflicts SET status = $2, resolution = $3, resolved_at = now() WHERE id = $1`,
      [id, input.action === "dismiss" ? "dismissed" : "resolved", JSON.stringify(resolution)],
    );
    return (await this.getConflict(id))!;
  }

  /** Turns down a proposal. It is kept, marked rejected, so it isn't proposed again. */
  async reject(id: string, by: string, reason?: string): Promise<Ruling> {
    const r = await this.db.query(
      `UPDATE rulings SET status = 'rejected', outcome = $2 WHERE id = $1 AND status = 'proposed'`,
      [id, JSON.stringify({ checked_at: new Date().toISOString(), result: "rejected", by, reason: reason ?? null })],
    );
    if (r.rowCount === 0) throw new HttpError(404, `No proposed ruling ${id}`);
    return (await this.getRuling(id))!;
  }

  /** Edits a proposal before it is confirmed. Active rulings are changed by overruling, never edited. */
  async editProposal(id: string, changes: { answer?: string; why?: string; title?: string; question?: string; scope?: string[] }): Promise<Ruling> {
    const old = await this.getRuling(id);
    if (!old || old.status !== "proposed") throw new HttpError(404, `No proposed ruling ${id}`);
    said(1).parse(changes.answer ?? old.answer);
    said(3).parse(changes.why ?? old.why);
    const question = changes.question ?? old.question;
    const embedding = changes.question ? toPgVector(await this.embedder.embed(question)) : null;
    await this.db.query(
      `UPDATE rulings SET answer = $2, why = $3, title = $4, question = $5, scope = $6, embedding = coalesce($7::vector, embedding) WHERE id = $1`,
      [id, changes.answer ?? old.answer, changes.why ?? old.why, changes.title ?? old.title, question, changes.scope ?? old.scope, embedding],
    );
    return (await this.getRuling(id))!;
  }

  // --- doc updates after conflicts ----------------------------------------

  /**
   * Docs and code that must change to match a settled conflict, with the
   * ruling each must follow. An agent applies them, then marks each done.
   *
   * Settling a conflict this way is the owner's decision about the edit, so an
   * agent asking for the list gets a receipt for each one: an ask already
   * answered by that decision. It cites the receipt instead of asking again.
   */
  async pendingDocUpdates(forAgent?: string): Promise<DocUpdate[]> {
    const rows = await this.db.query<Conflict & { resolved_at: string }>(
      `SELECT * FROM conflicts
       WHERE status = 'resolved' AND artifact IS NOT NULL AND artifact_updated_at IS NULL
         AND resolution->>'action' IN ('fix_artifact', 'overrule', 'reject_and_fix')
       ORDER BY resolved_at`,
    );
    const out: DocUpdate[] = [];
    for (const c of rows.rows) {
      const res = c.resolution as { action: string; by?: string; new_ruling?: string; note?: string | null };
      const followId = res.action === "overrule" ? res.new_ruling : res.action === "fix_artifact" ? c.ruling_id : null;
      const note = res.action === "reject_and_fix"
        ? `The doc states something that isn't decided. Remove or soften it so it doesn't read as settled.${res.note ? ` Owner's note: ${res.note}` : ""}`
        : res.note ?? null;
      const item: DocUpdate = {
        conflict: c.id,
        artifact: c.artifact!,
        follow: followId ? await this.getRuling(followId) : null,
        note,
        settled: c.resolved_at,
      };
      if (forAgent && !forAgent.startsWith("human:") && res.by?.startsWith("human:")) {
        Object.assign(item, await this.docUpdateAsk(c, res.action, res.by, followId ?? null, note, forAgent));
      }
      out.push(item);
    }
    return out;
  }

  /** The ask and receipt that let an agent apply a settled doc update without asking again. */
  private async docUpdateAsk(
    c: Conflict, action: string, settledBy: string, followId: string | null, note: string | null, agent: string,
  ): Promise<{ ask_id: string; receipt: string }> {
    const known = await this.db.query<{ ask_id: string; receipt: string }>(
      `SELECT d.ask_id, a.receipt FROM doc_update_asks d JOIN asks a ON a.id = d.ask_id WHERE d.conflict_id = $1 AND d.asked_by = $2`,
      [c.id, agent],
    );
    if (known.rows[0]) return known.rows[0];
    const path = artifactPath(c.artifact!);
    const area = areaForPath(this.config, path).area;
    const question = `Update ${path} as settled in conflict ${c.id}?`;
    const what = action === "reject_and_fix"
      ? "remove or soften the text so it doesn't read as decided"
      : `change only what's needed so it follows ${followId}`;
    const answer = `Yes. ${settledBy} settled ${c.id}: ${what}.${note ? ` Note: ${note}` : ""}`;
    const askId = newId("ask");
    const receipt = this.receipt(askId, agent, question, [], "answered", answer, followId, null);
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO asks (id, kind, asked_by, question, options, area, paths, stakes, mode, result, answer, ruling_id, evidence, receipt)
         VALUES ($1, 'ask', $2, $3, '[]', $4, $5, $6, $7, 'answered', $8, $9, $10, $11)`,
        [askId, agent, question, area.name, [path], area.stakes, area.mode, answer, followId, JSON.stringify({ doc_update: c.id, settled_by: settledBy }), receipt],
      );
      await client.query(`INSERT INTO doc_update_asks (conflict_id, asked_by, ask_id) VALUES ($1, $2, $3)`, [c.id, agent, askId]);
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
    return { ask_id: askId, receipt };
  }

  async markDocUpdated(conflictId: string, by: string): Promise<{ ok: true }> {
    const r = await this.db.query(
      `UPDATE conflicts SET artifact_updated_at = now(), artifact_updated_by = $2
       WHERE id = $1 AND status = 'resolved' AND artifact IS NOT NULL AND artifact_updated_at IS NULL`,
      [conflictId, by],
    );
    if (r.rowCount === 0) throw new HttpError(404, `No pending doc update for ${conflictId}`);
    return { ok: true };
  }

  // --- open questions ------------------------------------------------------

  /** Records a question the team knows is undecided, so asks about it are told so instead of drawing a blank. */
  async recordOpenQuestion(raw: z.input<typeof openQuestionInput>, by: string): Promise<OpenQuestion & { status_note?: string }> {
    const input = openQuestionInput.parse(raw);
    const area = this.area(input.area);
    const embedding = await this.embedder.embed(input.question);
    const dup = await this.db.query<{ id: string }>(
      `SELECT id FROM open_questions WHERE status = 'open' AND (1 - (embedding <=> $1)) >= $2 LIMIT 1`,
      [toPgVector(embedding), DUPLICATE_SIMILARITY],
    );
    if (dup.rows[0]) return { ...(await this.getOpenQuestion(dup.rows[0].id))!, status_note: "already recorded" };
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      const id = await this.nextId(client, "open");
      await client.query(
        `INSERT INTO open_questions (id, question, notes, area, scope, source, source_ref, recorded_by, embedding)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [id, input.question, input.notes ?? null, area.name, input.scope, input.source ?? null, input.source_ref ?? null, by, toPgVector(embedding)],
      );
      await client.query("COMMIT");
      return (await this.getOpenQuestion(id))!;
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  async getOpenQuestion(id: string): Promise<OpenQuestion | null> {
    const r = await this.db.query<OpenQuestion>(`SELECT ${OPEN_COLUMNS} FROM open_questions WHERE id = $1`, [id]);
    return r.rows[0] ?? null;
  }

  async listOpenQuestions(status = "open"): Promise<OpenQuestion[]> {
    return (await this.db.query<OpenQuestion>(`SELECT ${OPEN_COLUMNS} FROM open_questions WHERE status = $1 ORDER BY id`, [status])).rows;
  }

  /** Closes an open question: decided (by a ruling) or dropped. */
  async closeOpenQuestion(id: string, how: { ruling_id?: string; dropped?: boolean }): Promise<OpenQuestion> {
    if (!how.ruling_id && !how.dropped) throw new HttpError(400, "Give the ruling that decided it, or drop it");
    if (how.ruling_id && !(await this.getRuling(how.ruling_id))) throw new HttpError(404, `No ruling ${how.ruling_id}`);
    const r = await this.db.query(
      `UPDATE open_questions SET status = $2, ruling_id = $3, closed_at = now() WHERE id = $1 AND status = 'open'`,
      [id, how.dropped ? "dropped" : "decided", how.ruling_id ?? null],
    );
    if (r.rowCount === 0) throw new HttpError(404, `No open question ${id}`);
    return (await this.getOpenQuestion(id))!;
  }

  private async nearestOpenQuestion(embedding: number[]): Promise<(OpenQuestion & { similarity: number }) | null> {
    const r = await this.db.query<OpenQuestion & { similarity: number }>(
      `SELECT ${OPEN_COLUMNS}, round((1 - (embedding <=> $1))::numeric, 3)::float AS similarity
       FROM open_questions WHERE status = 'open' AND (1 - (embedding <=> $1)) >= $2
       ORDER BY embedding <=> $1 LIMIT 1`,
      [toPgVector(embedding), this.config.retrieval.near],
    );
    return r.rows[0] ?? null;
  }

  // --- glossary and ADRs ---------------------------------------------------

  /**
   * Loads a glossary written as `**Term**:` followed by its definition, the
   * format of the game's GLOSSARY.md. Lines such as `_Avoid_: x` are kept with the definition.
   */
  async importGlossary(markdown: string, source = "GLOSSARY.md"): Promise<{ imported: number; terms: string[] }> {
    const terms = parseGlossary(markdown);
    for (const t of terms) await this.upsertTerm(t.term, t.definition, source);
    return { imported: terms.length, terms: terms.map((t) => t.term) };
  }

  async listTerms(): Promise<{ term: string; definition: string; source: string | null }[]> {
    return (await this.db.query(`SELECT term, definition, source FROM terms ORDER BY term`)).rows;
  }

  /** Scope tags on active rulings, with counts: each is a candidate ADR. */
  async adrTopics(): Promise<{ scope: string; rulings: number }[]> {
    const r = await this.db.query<{ scope: string; rulings: number }>(
      `SELECT s AS scope, count(*)::int AS rulings FROM rulings, unnest(scope) AS s
       WHERE status = 'active' GROUP BY s ORDER BY count(*) DESC, s`,
    );
    return r.rows;
  }

  /**
   * Generates an ADR from a cluster of active rulings, picked by scope tag or
   * by id. The ADR is a view: to change it, change the rulings.
   */
  async exportAdr(opts: { scope?: string; ids?: string[]; title?: string }): Promise<string> {
    if (!opts.scope && !opts.ids?.length) throw new HttpError(400, "Give a scope tag or a list of ruling ids");
    const rulings = (
      await this.db.query<Ruling>(
        `SELECT ${RULING_COLUMNS} FROM rulings
         WHERE status = 'active' AND (($1::text IS NOT NULL AND $1 = ANY(scope)) OR id = ANY($2::text[]))
         ORDER BY created_at, id`,
        [opts.scope ?? null, opts.ids ?? []],
      )
    ).rows;
    if (rulings.length === 0) throw new HttpError(404, "No active rulings match");
    const replaced = (
      await this.db.query<Ruling>(
        `SELECT ${RULING_COLUMNS} FROM rulings WHERE id = ANY($1::text[]) ORDER BY created_at`,
        [rulings.map((r) => r.supersedes).filter(Boolean)],
      )
    ).rows;
    return renderAdr(opts.title ?? titleFor(opts.scope, rulings), rulings, replaced);
  }

  private async similar(embedding: number[], statuses: string[], limit: number) {
    const r = await this.db.query<{ id: string; status: string; question: string; answer: string; why: string | null; similarity: number }>(
      `SELECT id, status, question, answer, why, round((1 - (embedding <=> $1))::numeric, 3)::float AS similarity
       FROM rulings WHERE status = ANY($2::text[]) AND (1 - (embedding <=> $1)) >= $3
       ORDER BY embedding <=> $1 LIMIT $4`,
      [toPgVector(embedding), statuses, this.config.retrieval.near, limit],
    );
    return r.rows;
  }

  private async activate(id: string, by: string): Promise<void> {
    const r = await this.getRuling(id);
    if (r?.status === "proposed") await this.confirm(id, by);
  }

  private async retire(id: string, replacedBy: string): Promise<void> {
    const r = await this.getRuling(id);
    if (!r) return;
    if (r.status === "proposed") {
      await this.db.query(`UPDATE rulings SET status = 'rejected' WHERE id = $1`, [id]);
    } else if (r.status === "active") {
      await this.db.query(`UPDATE rulings SET status = 'superseded' WHERE id = $1`, [id]);
    }
    await this.db.query(`INSERT INTO links (from_id, rel, to_id) VALUES ($1, 'supersedes', $2) ON CONFLICT DO NOTHING`, [replacedBy, id]);
  }

  // --- enforcement -----------------------------------------------------------

  /**
   * Decides whether a change may go ahead. Paths are grouped by area. Record and
   * Off areas always pass. An Enforce area needs an ask in that area that was
   * answered, or that a person has since ruled on; a logged decision doesn't
   * count, because it means the agent didn't ask. An Advise area only warns.
   *
   * With receipts (a commit), only those asks count. Without them (an agent
   * about to edit), the caller's own asks from the last window count.
   */
  async checkChange(raw: CheckInput, by: string, opts: { unmatched?: Mode } = {}): Promise<CheckResult> {
    const input = checkInput.parse(raw);
    type AskRow = { id: string; area: string; result: string; escalation_id: string | null; esc_status: string | null };
    const invalid: { receipt: string; reason: string }[] = [];
    let asks: AskRow[];
    const select = `SELECT a.id, a.area, a.result, a.escalation_id, e.status AS esc_status
       FROM asks a LEFT JOIN escalations e ON e.id = a.escalation_id`;
    if (input.receipts) {
      const ids: string[] = [];
      for (const r of input.receipts) {
        if (r.startsWith("rcpt.")) {
          const v = await this.verifyReceipt(r);
          if (v.valid) ids.push(v.payload!.ask);
          else invalid.push({ receipt: shorten(r), reason: v.reason ?? "invalid" });
        } else {
          ids.push(r);
        }
      }
      asks = ids.length ? (await this.db.query<AskRow>(`${select} WHERE a.id = ANY($1)`, [ids])).rows : [];
      for (const id of ids) {
        if (!asks.some((a) => a.id === id)) invalid.push({ receipt: shorten(id), reason: "ask not in the service log" });
      }
    } else {
      asks = (await this.db.query<AskRow>(
        `${select} WHERE a.asked_by = $1 AND a.created_at > now() - make_interval(mins => $2) ORDER BY a.created_at`,
        [by, this.config.enforcement.window_minutes],
      )).rows;
    }

    const groups = new Map<string, { area: ReturnType<typeof resolveArea>; paths: string[] }>();
    for (const p of input.paths) {
      const found = areaForPath(this.config, p);
      // In PR review, paths that match no area are held to a stricter mode (ADR 0002).
      const area = !found.matched && opts.unmatched ? { ...found.area, mode: opts.unmatched } : found.area;
      const g = groups.get(area.name) ?? { area, paths: [] };
      g.paths.push(p);
      groups.set(area.name, g);
    }

    const areas: AreaCheck[] = [];
    for (const { area, paths } of groups.values()) {
      const here = asks.filter((a) => a.area === area.name);
      const covered = here.filter((a) =>
        a.result === "answered" ||
        (a.result === "needs_person" && a.esc_status === "answered") ||
        (area.mode === "advise" && a.result === "logged"));
      const waiting = here.filter((a) => a.result === "needs_person" && (a.esc_status === "open" || a.esc_status === "relayed"))
        .map((a) => a.escalation_id!);
      let verdict: Verdict = "allow";
      let reason = covered.length ? `Covered by ${covered.map((a) => a.id).join(", ")}.` : "";
      if (area.mode === "record" || area.mode === "off") {
        reason = `The ${area.name} area is in ${area.mode} mode, so nothing is checked.`;
      } else if (!covered.length) {
        verdict = area.mode === "enforce" ? "block" : "warn";
        reason = waiting.length
          ? `Waiting on a person for ${waiting.join(", ")}. They answer or confirm in Arbiter; then call get_answer for the receipt.`
          : `No ask in the ${area.name} area${input.receipts ? " among the receipts given" : ` in the last ${this.config.enforcement.window_minutes} minutes`}.`;
      }
      areas.push({ area: area.name, mode: area.mode, paths, verdict, covered_by: covered.map((a) => a.id), waiting_on: waiting, reason });
    }

    const verdict: Verdict = areas.some((a) => a.verdict === "block") ? "block" : areas.some((a) => a.verdict === "warn") ? "warn" : "allow";
    return { verdict, areas, invalid_receipts: invalid, message: checkMessage(areas, Boolean(input.receipts)) };
  }

  // --- inbox and receipts --------------------------------------------------

  async inbox(owner?: string): Promise<unknown[]> {
    const r = await this.db.query(
      `SELECT e.id, e.status, e.question, e.options, e.area, e.owner, e.split, e.created_at, a.asked_by, a.task, a.stakes,
         e.relayed->>'answer' AS relayed_answer, e.relayed->>'why' AS relayed_why, e.relayed_by
       FROM escalations e JOIN asks a ON a.id = e.ask_id
       WHERE e.status IN ('open', 'relayed') AND ($1::text IS NULL OR e.owner = $1)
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
         count(*) FILTER (WHERE kind = 'ask' AND NOT evidence ? 'repeat_of') AS asks,
         count(*) FILTER (WHERE result = 'answered') AS answered,
         count(*) FILTER (WHERE result = 'needs_person' AND NOT evidence ? 'repeat_of') AS to_people,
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

  /** The area that governs these files. */
  areaForPaths(paths: string[]): string {
    return this.area(undefined, paths).name;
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

  /** An escalation the same agent opened for the same question (and options, in the same area) that still waits on a person. */
  private async waitingEscalation(
    client: { query: Db["query"] }, askedBy: string, question: string, options: string[], area: string,
  ): Promise<string | null> {
    const r = await client.query<{ id: string; question: string }>(
      `SELECT e.id, e.question FROM escalations e JOIN asks a ON a.id = e.ask_id
       WHERE e.status IN ('open', 'relayed') AND a.asked_by = $1 AND e.area = $2 AND e.options = $3::jsonb
       ORDER BY e.created_at DESC`,
      [askedBy, area, JSON.stringify(options)],
    );
    return r.rows.find((e) => normalise(e.question) === normalise(question))?.id ?? null;
  }

  /**
   * Past rulings that count as evidence: active, in a binding mode, and either
   * made by a person, an approved rule, or a model answer that survived review.
   * A specific area searches itself and the default area; the default area searches everything.
   */
  private async evidence(embedding: number[], area: string): Promise<(Candidate & { recall: number })[]> {
    const general = this.config.default_area.name;
    // Scoring uses how close a ruling's own question is, or a wording a person
    // confirmed by answering it. Model-written paraphrases only widen the
    // shortlist for the model check: taking the best of many paraphrases
    // inflates near-misses (measured: precision at 0.85 fell from 97% to 93%).
    const r = await this.db.query<Candidate & { recall: number }>(
      `WITH eligible AS (
         SELECT id FROM rulings
         WHERE status = 'active' AND mode IN ('enforce', 'advise')
           AND (decided_by LIKE 'human:%' OR kind = 'rule' OR outcome->>'result' = 'kept')
           AND ($2::text = $3::text OR area = $2 OR area = $3 OR area IS NULL)
       ), sims AS (
         SELECT r.id, 1 - (r.embedding <=> $1) AS similarity, true AS direct FROM rulings r JOIN eligible USING (id)
         UNION ALL
         SELECT p.ruling_id, 1 - (p.embedding <=> $1), p.source <> 'paraphrase' FROM ruling_phrasings p JOIN eligible e ON e.id = p.ruling_id
       ), best AS (
         SELECT id, max(similarity) FILTER (WHERE direct) AS similarity, max(similarity) AS recall FROM sims GROUP BY id
       )
       SELECT r.id, r.kind, r.question, r.answer, r.why, b.similarity::float AS similarity, b.recall::float AS recall
       FROM best b JOIN rulings r USING (id)
       ORDER BY b.recall DESC LIMIT $4`,
      [toPgVector(embedding), area, general, this.config.retrieval.limit],
    );
    return r.rows;
  }

  /**
   * Below the bar, the review model reads the shortlist and says which ruling,
   * if any, settles the question. Arbiter checks the claim: the ruling must be
   * one it was shown, its answer one of the options, and no close ruling may
   * have answered differently. Then the answer is that ruling's own.
   */
  private async modelMatch(
    question: string, options: string[], context: string | null, shortlist: Candidate[], s: Score, agreeing = false,
  ): Promise<{ score: Score; match: { ruling: string; reason: string; model: string } } | null> {
    let res;
    try {
      const input = {
        question, options, context,
        candidates: shortlist.map((c) => ({ id: c.id, question: c.question, answer: c.answer, why: c.why })),
      };
      res = agreeing ? await this.matcher!.agree!(input) : await this.matcher!.match(input);
      if (!res) return null;
    } catch (e) {
      if (!(e instanceof ReviewError)) throw e;
      this.log(`Arbiter: couldn't match "${question}" to a ruling: ${e.message}`);
      return null;
    }
    const hit = res.ruling_id ? shortlist.find((c) => c.id === res.ruling_id) : undefined;
    if (!hit) return null;
    // A ruling often answers in a sentence ("Normal is the default difficulty.")
    // where the agent offered short options ("Normal"). The model says which
    // option it amounts to; it must be one of the options, word for word.
    const answer = matchOption(hit.answer, options)
      ?? (options.length && res.option ? options.find((o) => normalise(o) === normalise(res.option!)) ?? null : null);
    if (answer === null) return null;
    if (s.split.some((g) => normalise(g.answer) !== normalise(answer))) return null;
    return {
      score: {
        ...s, answer, confidence: agreeing ? AGREED_CONFIDENCE : RULING_CONFIDENCE, basis: "matched", novel: false, agreement: 1, support: 1,
        split: [{ answer, weight: 1, rulings: [{ id: hit.id, why: hit.why, similarity: Math.round(hit.similarity * 1000) / 1000 }] }],
      },
      match: { ruling: hit.id, reason: res.reason, model: res.model },
    };
  }

  /**
   * When a person answers a question the same way as a ruling Arbiter had
   * shortlisted, the question is another wording of that ruling. Storing it
   * means the next agent asking it this way is answered without asking.
   */
  private async learnWording(escalationId: string, question: string, answer: string, newRuling: string): Promise<void> {
    const r = await this.db.query<{ id: string; answer: string }>(
      `SELECT r.id, r.answer FROM escalations e, jsonb_array_elements_text(coalesce(e.split->'shortlist', '[]'::jsonb)) AS s(id)
       JOIN rulings r ON r.id = s.id
       WHERE e.id = $1 AND r.status = 'active'`,
      [escalationId],
    );
    const same = r.rows.filter((x) => normalise(x.answer) === normalise(answer) && x.id !== newRuling);
    if (!same.length) return;
    const v = toPgVector(await this.embedder.embed(question));
    for (const x of same) {
      await this.db.query(
        `INSERT INTO ruling_phrasings (ruling_id, question, source, embedding) VALUES ($1, $2, 'answered', $3) ON CONFLICT DO NOTHING`,
        [x.id, question, v],
      );
      await this.db.query(`INSERT INTO links (from_id, rel, to_id) VALUES ($1, 'restates', $2) ON CONFLICT DO NOTHING`, [newRuling, x.id]);
    }
  }

  /**
   * The background job: has the model write other wordings for rulings that
   * can answer agents (people's, rules, kept answers) and don't have them yet.
   */
  async paraphrasePending(
    limit: number, opts: { concurrency?: number; progress?: (done: number, total: number) => void } = {},
  ): Promise<{ rulings: number; phrasings: number }> {
    if (!this.matcher) return { rulings: 0, phrasings: 0 };
    // Claim the rulings first, so the server's background job and a manual run never do the same one.
    const rows = (await this.db.query<{ id: string; question: string; answer: string }>(
      `UPDATE rulings SET paraphrased_at = now() WHERE id IN (
         SELECT id FROM rulings
         WHERE status = 'active' AND paraphrased_at IS NULL
           AND (decided_by LIKE 'human:%' OR kind = 'rule' OR outcome->>'result' = 'kept')
         ORDER BY created_at LIMIT $1 FOR UPDATE SKIP LOCKED)
       RETURNING id, question, answer`,
      [limit],
    )).rows;
    let phrasings = 0;
    let done = 0;
    let failed = false;
    const queue = [...rows];
    const worker = async () => {
      for (let r = queue.shift(); r && !failed; r = queue.shift()) {
        let qs: string[];
        try {
          qs = await this.matcher!.paraphrase({ question: r.question, answer: r.answer });
        } catch (e) {
          if (!(e instanceof ReviewError)) throw e;
          this.log(`Arbiter: couldn't paraphrase ${r.id}: ${e.message}`);
          failed = true;
          queue.unshift(r);
          break;
        }
        const clean = [...new Set(qs.map((q) => q.trim()).filter((q) => /[a-z0-9]/i.test(q) && q.length <= 500 && normalise(q) !== normalise(r!.question)))].slice(0, 8);
        for (const q of clean) {
          const res = await this.db.query(
            `INSERT INTO ruling_phrasings (ruling_id, question, source, embedding) VALUES ($1, $2, 'paraphrase', $3) ON CONFLICT DO NOTHING`,
            [r.id, q, toPgVector(await this.embedder.embed(q))],
          );
          phrasings += res.rowCount ?? 0;
        }
        done++;
        opts.progress?.(done, rows.length);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, opts.concurrency ?? 1) }, worker));
    // Rulings not reached (after a model error) are released for the next run.
    if (queue.length) await this.db.query(`UPDATE rulings SET paraphrased_at = NULL WHERE id = ANY($1)`, [queue.map((r) => r.id)]);
    return { rulings: done, phrasings };
  }

  private explain(s: Score): string {
    if (s.basis === "ruling" || s.basis === "matched") {
      const r = s.split[0]?.rulings[0];
      return `Settled by ${r?.id ?? "a past ruling"}${r?.why ? `: ${r.why}` : "."}`;
    }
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

  /** Gap-free ids: the counter row is updated in the caller's transaction, so a rollback returns the number. */
  private async nextId(client: { query: Db["query"] }, kind: "precedent" | "rule" | "conflict" | "open"): Promise<string> {
    const name = kind === "precedent" ? "ruling" : kind;
    const r = await client.query<{ value: string }>(`UPDATE counters SET value = value + 1 WHERE name = $1 RETURNING value`, [name]);
    const n = String(r.rows[0]!.value);
    if (kind === "rule") return `R-${n.padStart(3, "0")}`;
    if (kind === "conflict") return `C-${n.padStart(3, "0")}`;
    if (kind === "open") return `O-${n.padStart(3, "0")}`;
    return `D-${n.padStart(4, "0")}`;
  }
}

function shorten(s: string): string {
  return s.length > 40 ? `${s.slice(0, 37)}...` : s;
}

/** The text an agent or a person sees when a check doesn't pass. */
function checkMessage(areas: AreaCheck[], commit: boolean): string {
  const lines: string[] = [];
  for (const a of areas.filter((x) => x.verdict !== "allow")) {
    const files = a.paths.length > 3 ? `${a.paths.slice(0, 3).join(", ")} and ${a.paths.length - 3} more` : a.paths.join(", ");
    const how = commit
      ? `Add an "Arbiter-Receipt: <receipt>" trailer to the commit message for an ask in the ${a.area} area.`
      : `Before changing ${a.paths.length > 1 ? "them" : "it"}, call the Arbiter ask tool about the choice this change makes, with area "${a.area}" or these file paths.`;
    lines.push(
      a.verdict === "block"
        ? `Blocked: ${files} ${a.paths.length > 1 ? "are" : "is"} in the ${a.area} area, which is in Enforce mode. ${a.reason} ${a.waiting_on.length ? "" : how}`.trim()
        : `Note: ${files} ${a.paths.length > 1 ? "are" : "is"} in the ${a.area} area (Advise mode). ${a.reason} Consider asking Arbiter, or log the decision with log_decision.`,
    );
  }
  return lines.join("\n");
}
