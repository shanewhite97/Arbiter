import type { Db } from "./db.js";
import { DECIDER } from "./service.js";

// The numbers the POC is judged on (docs/plan.md, "Metrics and kill criteria"):
// the ask rate should fall while the overturn rate stays flat. It isn't working
// if, after about 150 rulings, the ask rate hasn't fallen in the most common
// areas; if spot checks overturn more than 1 in 10 confident answers; or if
// people skip the "why".

export const TARGET_RULINGS = 150;
export const MAX_OVERTURN_RATE = 0.1;
/** A reason shorter than this is counted as skipped: "ok", "yes", "fine". */
export const THIN_WHY_CHARS = 20;
export const MAX_THIN_WHY_RATE = 0.1;
/** An area needs this many asks before its trend means anything: fewer, and a few test or duplicate asks swing it. */
export const MIN_ASKS_FOR_TREND = 20;
/** Spot checks needed before the overturn rate counts. */
export const MIN_SPOT_CHECKS = 10;

export interface AreaTrend {
  area: string;
  asks: number;
  to_people: number;
  ask_rate: number;
  /** Ask rate in the first and second half of the area's asks, oldest first. Null until there are enough asks. */
  earlier: number | null;
  recent: number | null;
}

export type CriterionStatus = "ok" | "failing" | "not enough data";

export interface Criterion {
  name: string;
  status: CriterionStatus;
  detail: string;
}

export interface Metrics {
  rulings: { active: number; by_status: Record<string, number>; target: number };
  asks: { total: number; answered_by_arbiter: number; to_people: number; ask_rate: number | null; logged_without_asking: number; by_area: AreaTrend[] };
  answers: { total: number; checked: number; kept: number; overturned: number; unchecked: number; overturn_rate: number | null };
  reasons: { person_rulings: number; thin: number; thin_rate: number | null };
  prs: { reviewed: number; review_agent_runs: number; decisions_found: number; approvals: number; decisions_approved: number; break_glass: number };
  drift: { found: number; open: number; fixed: number; ruling_changed: number; dismissed: number; precision: number | null };
  criteria: Criterion[];
}

const rate = (n: number, d: number) => (d ? n / d : null);

export async function metrics(db: Db): Promise<Metrics> {
  const byStatus = Object.fromEntries(
    (await db.query<{ status: string; n: number }>(`SELECT status, count(*)::int AS n FROM rulings GROUP BY status`)).rows.map((r) => [r.status, r.n]),
  );

  // Asks that settled doc updates aren't questions an agent had, and a repeat of
  // a question still waiting on a person joins its escalation: leave both out of the ask rate.
  const askRows = (await db.query<{ area: string; result: string }>(
    `SELECT coalesce(area, '?') AS area, result FROM asks
     WHERE kind = 'ask' AND NOT evidence ? 'doc_update' AND NOT evidence ? 'repeat_of' ORDER BY created_at`,
  )).rows;
  const logged = Number((await db.query<{ n: string }>(`SELECT count(*) AS n FROM asks WHERE kind = 'log'`)).rows[0]!.n);
  const toPeople = askRows.filter((a) => a.result === "needs_person").length;
  const areas = new Map<string, string[]>();
  for (const a of askRows) areas.set(a.area, [...(areas.get(a.area) ?? []), a.result]);
  const byArea: AreaTrend[] = [...areas].map(([area, results]) => {
    const people = (xs: string[]) => xs.filter((r) => r === "needs_person").length;
    const half = Math.floor(results.length / 2);
    const enough = results.length >= MIN_ASKS_FOR_TREND;
    return {
      area,
      asks: results.length,
      to_people: people(results),
      ask_rate: people(results) / results.length,
      earlier: enough ? people(results.slice(0, half)) / half : null,
      recent: enough ? people(results.slice(half)) / (results.length - half) : null,
    };
  }).sort((a, b) => b.asks - a.asks);

  const ans = (await db.query<{ result: string | null; n: number }>(
    `SELECT outcome->>'result' AS result, count(*)::int AS n FROM rulings WHERE decided_by = $1 GROUP BY 1`, [DECIDER],
  )).rows;
  const count = (r: string | null) => ans.filter((a) => a.result === r).reduce((s, a) => s + a.n, 0);
  const kept = count("kept");
  const overturned = count("overturned");
  const answersTotal = ans.reduce((s, a) => s + a.n, 0);

  const why = (await db.query<{ total: number; thin: number }>(
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE length(trim(coalesce(why, ''))) < $1)::int AS thin
     FROM rulings WHERE decided_by LIKE 'human:%' AND status NOT IN ('rejected', 'proposed')`,
    [THIN_WHY_CHARS],
  )).rows[0]!;

  const prs = (await db.query<{ reviewed: number; runs: number; found: number; approvals: number; approved: number; glass: number }>(
    `SELECT
       (SELECT count(DISTINCT (repo, number))::int FROM pr_reviews) AS reviewed,
       (SELECT count(*)::int FROM pr_decisions) AS runs,
       (SELECT coalesce(sum(jsonb_array_length(decisions)), 0)::int FROM pr_decisions) AS found,
       (SELECT count(*)::int FROM pr_approvals) AS approvals,
       (SELECT coalesce(sum(cardinality(rulings)), 0)::int FROM pr_approvals) AS approved,
       (SELECT count(*)::int FROM pr_approvals WHERE break_glass) AS glass`,
  )).rows[0]!;

  const drift = (await db.query<{ found: number; open: number; fixed: number; changed: number; dismissed: number }>(
    `SELECT count(*)::int AS found,
       count(*) FILTER (WHERE status = 'open')::int AS open,
       count(*) FILTER (WHERE status = 'resolved' AND resolution->>'action' IN ('fix_artifact', 'reject_and_fix'))::int AS fixed,
       count(*) FILTER (WHERE status = 'resolved' AND resolution->>'action' NOT IN ('fix_artifact', 'reject_and_fix'))::int AS changed,
       count(*) FILTER (WHERE status = 'dismissed')::int AS dismissed
     FROM conflicts WHERE reported_by = 'arbiter:drift'`,
  )).rows[0]!;
  const settled = drift.fixed + drift.changed + drift.dismissed;

  const m: Metrics = {
    rulings: { active: byStatus.active ?? 0, by_status: byStatus, target: TARGET_RULINGS },
    asks: {
      total: askRows.length,
      answered_by_arbiter: askRows.filter((a) => a.result === "answered").length,
      to_people: toPeople,
      ask_rate: rate(toPeople, askRows.length),
      logged_without_asking: logged,
      by_area: byArea,
    },
    answers: { total: answersTotal, checked: kept + overturned, kept, overturned, unchecked: answersTotal - kept - overturned, overturn_rate: rate(overturned, kept + overturned) },
    reasons: { person_rulings: why.total, thin: why.thin, thin_rate: rate(why.thin, why.total) },
    prs: { reviewed: prs.reviewed, review_agent_runs: prs.runs, decisions_found: prs.found, approvals: prs.approvals, decisions_approved: prs.approved, break_glass: prs.glass },
    drift: { found: drift.found, open: drift.open, fixed: drift.fixed, ruling_changed: drift.changed, dismissed: drift.dismissed, precision: rate(drift.fixed + drift.changed, settled) },
    criteria: [],
  };
  m.criteria = criteria(m);
  return m;
}

const pct = (x: number | null) => (x === null ? "n/a" : `${Math.round(x * 100)}%`);

export function criteria(m: Metrics): Criterion[] {
  const out: Criterion[] = [];

  const trending = m.asks.by_area.filter((a) => a.earlier !== null).slice(0, 3);
  if (m.rulings.active < TARGET_RULINGS || !trending.length) {
    out.push({
      name: "Ask rate falls in the most common areas",
      status: "not enough data",
      detail: `${m.rulings.active} of ${TARGET_RULINGS} active rulings; ${trending.length} area(s) with at least ${MIN_ASKS_FOR_TREND} asks.`,
    });
  } else {
    const flat = trending.filter((a) => a.recent! >= a.earlier!);
    out.push({
      name: "Ask rate falls in the most common areas",
      status: flat.length ? "failing" : "ok",
      detail: trending.map((a) => `${a.area}: ${pct(a.earlier)} → ${pct(a.recent)}`).join("; "),
    });
  }

  out.push({
    name: `Spot checks overturn at most 1 in ${Math.round(1 / MAX_OVERTURN_RATE)} confident answers`,
    status: m.answers.checked < MIN_SPOT_CHECKS ? "not enough data" : m.answers.overturn_rate! > MAX_OVERTURN_RATE ? "failing" : "ok",
    detail: `${m.answers.overturned} overturned of ${m.answers.checked} checked (${pct(m.answers.overturn_rate)}); ${m.answers.unchecked} not checked yet. Run \`arbiter spot-check\`.`,
  });

  out.push({
    name: "People give a reason",
    status: m.reasons.person_rulings < 10 ? "not enough data" : m.reasons.thin_rate! > MAX_THIN_WHY_RATE ? "failing" : "ok",
    detail: `${m.reasons.thin} of ${m.reasons.person_rulings} rulings by people have a reason under ${THIN_WHY_CHARS} characters (${pct(m.reasons.thin_rate)}).`,
  });

  out.push({
    name: "Nothing gets past the gate",
    status: m.prs.break_glass ? "failing" : "ok",
    detail: m.prs.break_glass
      ? `${m.prs.break_glass} break-glass approval(s). Check \`arbiter alerts\` and docs/red-team.md.`
      : "No break-glass approvals. The red team result is in docs/red-team.md; problems the gate sees are in `arbiter alerts`.",
  });
  return out;
}

export function renderMetrics(m: Metrics): string {
  const L: string[] = [];
  const mark = { ok: "ok     ", failing: "FAILING", "not enough data": "waiting" } as const;
  L.push(`Kill criteria (${m.rulings.active} of ${m.rulings.target} active rulings)`);
  for (const c of m.criteria) L.push(`  [${mark[c.status]}] ${c.name}\n            ${c.detail}`);

  L.push("", "Asks");
  L.push(`  ${m.asks.total} asks: ${m.asks.answered_by_arbiter} answered by Arbiter, ${m.asks.to_people} sent to people (ask rate ${pct(m.asks.ask_rate)}).`);
  if (m.asks.logged_without_asking) L.push(`  ${m.asks.logged_without_asking} decision(s) logged without asking.`);
  for (const a of m.asks.by_area) {
    const trend = a.earlier === null ? "trend after " + MIN_ASKS_FOR_TREND + " asks" : `${pct(a.earlier)} → ${pct(a.recent)}`;
    L.push(`  ${a.area.padEnd(20)} ${String(a.asks).padStart(4)} asks, ask rate ${pct(a.ask_rate).padStart(4)}  (${trend})`);
  }

  L.push("", "Arbiter's own answers");
  L.push(`  ${m.answers.total} answered: ${m.answers.kept} kept, ${m.answers.overturned} overturned, ${m.answers.unchecked} not checked.`);

  L.push("", "PRs");
  L.push(`  ${m.prs.reviewed} PR(s) reviewed. The review agent ran ${m.prs.review_agent_runs} time(s) and found ${m.prs.decisions_found} decision(s).`);
  L.push(`  ${m.prs.approvals} approval(s), recording ${m.prs.decisions_approved} decision(s) as rulings; ${m.prs.break_glass} break-glass.`);

  L.push("", "Drift");
  L.push(`  ${m.drift.found} found: ${m.drift.fixed} doc(s) fixed, ${m.drift.ruling_changed} ruling(s) changed, ${m.drift.dismissed} dismissed, ${m.drift.open} open.`);
  if (m.drift.precision !== null) L.push(`  ${pct(m.drift.precision)} of settled findings were real.`);
  return L.join("\n");
}
