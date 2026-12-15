import { createHash } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import type { Config } from "./config.js";
import type { Db } from "./db.js";
import { askClaude, readKey } from "./reviewer.js";
import type { DecisionService, Ruling } from "./service.js";

// Rule promotion. When several rulings in an area answer close variants of the
// same question the same way, the principle behind them can become a rule: one
// approved rule answers future variants directly, so agents ask less. Arbiter
// finds the groups and a model drafts the rule; it stays a proposal until a
// person confirms it in `arbiter review`. Every id the model cites is checked
// against the group it was given.

export interface PromotionRuling {
  id: string;
  question: string;
  answer: string;
  why: string | null;
}

export const draftSchema = z.object({
  promote: z.boolean().describe("True only if these rulings share one principle that a single general rule can state."),
  title: z.string().describe("A short name for the rule. Empty if promote is false."),
  question: z.string().describe("The general question the rule answers, as an agent would ask it. Empty if promote is false."),
  answer: z.string().describe("The rule itself, general enough to answer new variants. Empty if promote is false."),
  why: z.string().describe("The reason behind the rule, drawn from the rulings' reasons. If promote is false, why not."),
  covers: z.array(z.string()).describe("Ids of the rulings the rule generalises. Leave out any that don't fit."),
});
export type Draft = z.infer<typeof draftSchema>;

export interface RuleDrafter {
  draft(input: { area: string; rulings: PromotionRuling[] }): Promise<{ draft: Draft; model: string }>;
}

const SYSTEM = `You help Arbiter, which records a team's decisions, turn repeated decisions into general rules.

You get a group of rulings from one area of a project. Each is a question someone asked and the answer a person gave, with their reason. Decide whether they share one principle that a single general rule could state, so that future questions like these could be answered from the rule.

Promote only when the answers agree and the reasons point the same way. Don't promote when the rulings are about different things that only sound alike, when they disagree, or when a rule would have to guess beyond what the rulings say. The rule must not decide anything the rulings left open.

Write the rule in plain words, as the team would. List only the rulings it really covers.`;

export function renderDraft(input: { area: string; rulings: PromotionRuling[] }): string {
  return [
    `Area: ${input.area}`,
    "",
    "Rulings:",
    ...input.rulings.map((r) => `- ${r.id}: Q: ${r.question} A: ${r.answer}${r.why ? ` Why: ${r.why}` : ""}`),
  ].join("\n");
}

export class ClaudeRuleDrafter implements RuleDrafter {
  private readonly client: Anthropic;
  constructor(
    private readonly settings: Config["review"]["model"],
    client?: Anthropic,
  ) {
    this.client = client ?? new Anthropic({ apiKey: readKey(settings.key_file) });
  }
  async draft(input: { area: string; rulings: PromotionRuling[] }) {
    const { parsed, model } = await askClaude(this.client, this.settings, SYSTEM, renderDraft(input), draftSchema, "draft a rule");
    return { draft: parsed, model };
  }
}

export function drafterFromConfig(config: Config): ClaudeRuleDrafter {
  const m = config.review.model;
  if (!m.enabled) throw new Error("Rule promotion uses the review agent's model. Turn on review.model.enabled in your settings.");
  if (!readKey(m.key_file)) throw new Error(`There is no Anthropic API key. Set ANTHROPIC_API_KEY or save the key in ${m.key_file}.`);
  return new ClaudeRuleDrafter(m);
}

export interface PromotionReport {
  groups: number;
  proposed: { id: string; title: string; covers: string[] }[];
  declined: { rulings: string[]; why: string }[];
  /** Groups already looked at, with no new ruling since. */
  skipped: number;
  errors: string[];
}

type Row = { id: string; area: string; question: string; answer: string; why: string | null; scope: string[]; stakes: string };

export class Promotion {
  constructor(
    private readonly db: Db,
    private readonly service: DecisionService,
    private readonly config: Config,
    private readonly drafter: RuleDrafter,
  ) {}

  /**
   * Groups of similar rulings in each area: for each ruling, the others in its
   * area at least `similarity` alike. Largest groups first, and a ruling joins
   * one group per run.
   */
  async groups(): Promise<{ area: string; rulings: Row[] }[]> {
    const { min_rulings, similarity, max_group } = this.config.promotion;
    // Precedents that count as evidence, not yet generalised by a rule that is active, proposed or was turned down.
    const pairs = await this.db.query<{ a: string; b: string }>(
      `WITH eligible AS (
         SELECT r.id, r.area, r.embedding FROM rulings r
         WHERE r.status = 'active' AND r.kind = 'precedent' AND r.area IS NOT NULL
           AND (r.decided_by LIKE 'human:%' OR r.outcome->>'result' = 'kept')
           AND NOT EXISTS (
             SELECT 1 FROM links l JOIN rulings g ON g.id = l.from_id
             WHERE l.rel = 'generalises' AND l.to_id = r.id AND g.status IN ('active', 'proposed', 'rejected'))
       )
       SELECT x.id AS a, y.id AS b FROM eligible x JOIN eligible y
         ON x.area = y.area AND x.id <> y.id AND 1 - (x.embedding <=> y.embedding) >= $1`,
      [similarity],
    );
    const near = new Map<string, Set<string>>();
    for (const p of pairs.rows) {
      if (!near.has(p.a)) near.set(p.a, new Set());
      near.get(p.a)!.add(p.b);
    }
    // Greedy: the ruling with the most neighbours seeds a group of itself and its free neighbours.
    const used = new Set<string>();
    const ids: string[][] = [];
    const seeds = [...near.keys()].sort((x, y) => near.get(y)!.size - near.get(x)!.size || x.localeCompare(y));
    for (const seed of seeds) {
      if (used.has(seed)) continue;
      const members = [seed, ...[...near.get(seed)!].filter((m) => !used.has(m)).sort()].slice(0, max_group);
      if (members.length < min_rulings) continue;
      members.forEach((m) => used.add(m));
      ids.push(members);
    }
    if (!ids.length) return [];
    const rows = (await this.db.query<Row>(
      `SELECT id, area, question, answer, why, scope, stakes FROM rulings WHERE id = ANY($1)`, [ids.flat()],
    )).rows;
    const byId = new Map(rows.map((r) => [r.id, r]));
    return ids.map((g) => ({ area: byId.get(g[0]!)!.area, rulings: g.map((id) => byId.get(id)!) }));
  }

  async run(opts: { limit?: number } = {}): Promise<PromotionReport> {
    const report: PromotionReport = { groups: 0, proposed: [], declined: [], skipped: 0, errors: [] };
    const groups = await this.groups();
    report.groups = groups.length;
    let drafted = 0;
    for (const g of groups) {
      // A group the model already declined stays declined until its members change.
      const key = createHash("sha256").update(g.rulings.map((r) => r.id).sort().join(",")).digest("hex");
      if ((await this.db.query(`SELECT 1 FROM promotion_checks WHERE group_key = $1`, [key])).rowCount) {
        report.skipped++;
        continue;
      }
      if (opts.limit !== undefined && drafted >= opts.limit) break;
      drafted++;
      let draft: Draft;
      let model: string;
      try {
        ({ draft, model } = await this.drafter.draft({ area: g.area, rulings: g.rulings.map(({ id, question, answer, why }) => ({ id, question, answer, why })) }));
      } catch (e) {
        report.errors.push((e as Error).message);
        continue;
      }
      const inGroup = new Set(g.rulings.map((r) => r.id));
      const covers = [...new Set(draft.covers.filter((id) => inGroup.has(id)))];
      const ok = draft.promote && covers.length >= this.config.promotion.min_rulings && draft.answer.trim() && draft.question.trim();
      if (!ok) {
        const why = draft.promote ? `it covered only ${covers.length} of the rulings` : draft.why;
        await this.db.query(`INSERT INTO promotion_checks (group_key, rulings, result, note, model) VALUES ($1, $2, 'declined', $3, $4)`, [key, [...inGroup], why, model]);
        report.declined.push({ rulings: [...inGroup], why });
        continue;
      }
      const members = g.rulings.filter((r) => covers.includes(r.id));
      const rule = await this.propose(g.area, draft, members);
      await this.db.query(`INSERT INTO promotion_checks (group_key, rulings, result, note, model) VALUES ($1, $2, 'proposed', $3, $4)`, [key, [...inGroup], rule.id, model]);
      report.proposed.push({ id: rule.id, title: draft.title, covers });
    }
    return report;
  }

  private async propose(area: string, d: Draft, members: Row[]): Promise<Ruling> {
    const rank = ["low", "medium", "high", "critical"];
    const stakes = members.map((m) => m.stakes).sort((a, b) => rank.indexOf(b) - rank.indexOf(a))[0];
    const rule = await this.service.addRuling(
      {
        kind: "rule", status: "proposed", area, question: d.question, answer: d.answer, why: d.why, title: d.title || undefined,
        scope: [...new Set(members.flatMap((m) => m.scope))], stakes: stakes as never,
        source: `promotion of ${members.map((m) => m.id).join(", ")}`,
      },
      "arbiter:promotion",
    );
    for (const m of members) {
      await this.db.query(`INSERT INTO links (from_id, rel, to_id) VALUES ($1, 'generalises', $2) ON CONFLICT DO NOTHING`, [rule.id, m.id]);
    }
    return rule;
  }
}

export function renderPromotion(r: PromotionReport): string {
  const L: string[] = [];
  if (!r.groups) return "No groups of similar rulings to generalise yet.";
  L.push(`${r.groups} group(s) of similar rulings.`);
  if (r.proposed.length) {
    L.push(`${r.proposed.length} rule(s) proposed. Confirm, edit or reject them in \`arbiter review\`:`);
    for (const p of r.proposed) L.push(`  ${p.id}: ${p.title} (generalises ${p.covers.join(", ")})`);
  }
  for (const d of r.declined) L.push(`Not promoted (${d.rulings.join(", ")}): ${d.why}`);
  if (r.skipped) L.push(`${r.skipped} group(s) already looked at.`);
  for (const e of r.errors) L.push(`Couldn't draft one: ${e}`);
  return L.join("\n");
}
