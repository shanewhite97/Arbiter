import type { Config } from "./config.js";
import type { Db } from "./db.js";
import { receiptsFromMessage } from "./enforce.js";
import type { Forge, PullRequest, Verdict } from "./forge.js";
import { HttpError, type AreaCheck, type DecisionService } from "./service.js";
import { ReviewError, type Decision, type Reviewer, type ReviewFile } from "./reviewer.js";
import type { ChangedFile } from "./forge.js";

// Arbiter as the gate (ADR 0002): it reads each open PR with its own access,
// judges the whole diff at the head commit from its own data, and posts a check
// the platform requires. Nothing in the repo feeds the verdict.

export interface Judgement extends Verdict {
  flow: "agent" | "person";
  areas: AreaCheck[];
}

export interface Approval {
  approved_by: string;
  why: string;
  break_glass: boolean;
}

export interface PostureReport {
  repo: string;
  problems: string[];
  unguarded_commits: string[];
}

const shortReceipt = (r: string) => (r.length > 24 ? `${r.slice(0, 20)}…` : r);

const where = (c: AreaCheck) => {
  const files = c.paths.length > 5 ? `${c.paths.slice(0, 5).join(", ")} and ${c.paths.length - 5} more` : c.paths.join(", ");
  return `**${c.area}** (${c.mode}): ${files}`;
};

interface ReviewItem {
  line: string;
  areas: string[];
  covered: boolean;
  decision?: string;
}

/** What the review agent found, after its claims were checked. */
export interface ReviewOutcome {
  /** Decisions in Enforce areas that nothing settles, or that go against a ruling. */
  held: ReviewItem[];
  /** The same, in Advise areas: shown, not blocking. */
  notes: ReviewItem[];
  covered: ReviewItem[];
  error?: string;
}

export class Gate {
  constructor(
    private readonly db: Db,
    private readonly service: DecisionService,
    private readonly config: Config,
    private readonly forge: Forge,
    private readonly log: (line: string) => void = () => {},
    private readonly reviewer: Reviewer | null = null,
  ) {}

  /** Whose rules a PR follows: people listed in the config, or agent rules for every other account. */
  personFor(account: string): string | null {
    return this.config.review.people[account] ?? null;
  }

  async approvals(pr: Pick<PullRequest, "repo" | "number" | "head_sha">): Promise<Approval[]> {
    const r = await this.db.query<Approval>(
      `SELECT approved_by, why, break_glass FROM pr_approvals WHERE repo = $1 AND number = $2 AND head_sha = $3 ORDER BY created_at`,
      [pr.repo, pr.number, pr.head_sha],
    );
    return r.rows;
  }

  /**
   * A receipt counts for one PR only (red-team row 16). The first PR that cites
   * an ask claims it; another PR may claim it only once that PR has been closed
   * without merging. Receipts that don't resolve to an ask in the log are passed
   * through, so the check reports why they don't count.
   */
  async claimReceipts(pr: PullRequest, cited: string[]): Promise<{ receipts: string[]; refused: { receipt: string; reason: string }[] }> {
    const receipts: string[] = [];
    const refused: { receipt: string; reason: string }[] = [];
    for (const r of [...new Set(cited)]) {
      let askId = r;
      if (r.startsWith("rcpt.")) {
        const v = await this.service.verifyReceipt(r);
        if (!v.valid) {
          receipts.push(r);
          continue;
        }
        askId = v.payload!.ask;
      }
      const known = await this.db.query(`SELECT 1 FROM asks WHERE id = $1`, [askId]);
      if (!known.rowCount) {
        receipts.push(r);
        continue;
      }
      await this.db.query(
        `INSERT INTO receipt_bindings (ask_id, repo, number) VALUES ($1, $2, $3) ON CONFLICT (ask_id) DO NOTHING`,
        [askId, pr.repo, pr.number],
      );
      const b = (await this.db.query<{ repo: string; number: number }>(`SELECT repo, number FROM receipt_bindings WHERE ask_id = $1`, [askId])).rows[0]!;
      if (b.repo === pr.repo && b.number === pr.number) {
        receipts.push(r);
        continue;
      }
      const state = await this.forge.pullState(b.repo, b.number);
      if (state === "closed") {
        await this.db.query(`UPDATE receipt_bindings SET repo = $2, number = $3, bound_at = now() WHERE ask_id = $1`, [askId, pr.repo, pr.number]);
        receipts.push(r);
      } else {
        refused.push({ receipt: shortReceipt(r), reason: `already used by ${b.repo}#${b.number} (${state}). A receipt counts for one PR: ask again for this one.` });
      }
    }
    return { receipts, refused };
  }

  /** Judges one PR at its head commit. */
  async judge(pr: PullRequest): Promise<Judgement> {
    const files = await this.forge.pullFiles(pr.repo, pr.number);
    // Renames count on both sides, so moving a file out of an area is still a change to it.
    const paths = [...new Set(files.flatMap((f) => (f.previous_path ? [f.path, f.previous_path] : [f.path])))];
    const approvals = await this.approvals(pr);
    const commits = await this.forge.pullCommits(pr.repo, pr.number);
    const markers = this.config.review.agent_markers.map((m) => new RegExp(m, "im"));
    const agentMade = commits.some((c) => markers.some((m) => m.test(c.message)));
    // A person's PR that an agent helped write follows agent rules.
    const person = agentMade ? null : this.personFor(pr.author);
    const flow = person ? "person" : "agent";

    const glass = approvals.find((a) => a.break_glass);
    if (glass) {
      return {
        state: "pass", flow, areas: [],
        title: `Passed by break glass (${glass.approved_by})`,
        summary: `Break glass by ${glass.approved_by}: ${glass.why}\n\nThis is recorded and must be reviewed afterwards.`,
      };
    }
    if (!paths.length) return { state: "pass", flow, areas: [], title: "No files changed", summary: "Nothing to check." };

    const unmatched = this.config.review.unmatched;
    if (flow === "agent") {
      const cited = commits.flatMap((c) => receiptsFromMessage(c.message));
      const { receipts, refused } = await this.claimReceipts(pr, cited);
      const r = await this.service.checkChange({ paths, receipts }, `github:${pr.author}`, { unmatched });
      const blocked = r.areas.filter((a) => a.verdict === "block");
      const notes = r.areas.filter((a) => a.verdict === "warn");
      const approvedBy = this.coveringApproval(blocked, approvals);
      const bad = [...refused, ...r.invalid_receipts].map((b) => `- Ignored \`${b.receipt}\`: ${b.reason}`);
      if (!blocked.length && !approvedBy && this.reviewer) {
        // Every area is covered by the rules. The review agent now checks that
        // what was asked matches what the diff decides (red-team row 15).
        const review = await this.reviewPr(pr, files, r.areas);
        if (review.held.length) {
          const heldAreas = r.areas.filter((a) => review.held.some((h) => h.areas.includes(a.area)));
          const approved = this.coveringApproval(heldAreas, approvals);
          if (!approved) {
            return {
              state: "waiting", flow, areas: r.areas,
              title: review.error ? "Waiting for a person: the review agent couldn't run" : `${review.held.length} decision(s) need a person`,
              summary: [
                review.error
                  ? `The receipts cover every area, but the review agent couldn't check the diff against them (${review.error}), so a person looks instead.`
                  : "The receipts cover every area, but the review agent found decisions in Enforce areas that no ask or ruling settles:",
                "",
                ...review.held.map((h) => `- ${h.line}`),
                ...(review.notes.length ? ["", "Also, in Advise areas (not blocking):", ...review.notes.map((n) => `- ${n.line}`)] : []),
                ...bad,
                "",
                `The agent can ask about each one and add the receipts, or the owner can confirm them: \`arbiter prs approve ${pr.repo}#${pr.number} -w "<why>"${review.held.filter((h) => h.decision).map((h) => ` -d "${h.decision!.replace(/"/g, "'")}"`).join("")}\`.`,
              ].join("\n"),
            };
          }
          return {
            state: "pass", flow, areas: r.areas,
            title: `Approved by ${approved.approved_by}`,
            summary: [`Approved by ${approved.approved_by}: ${approved.why}`, "", ...review.held.map((h) => `- ${h.line}`)].join("\n"),
          };
        }
        return {
          state: "pass", flow, areas: r.areas,
          title: review.notes.length || notes.length ? "Covered, with notes" : "Every decision is covered",
          summary: [
            review.error ? `The review agent couldn't run (${review.error}); only Advise areas were affected, so this isn't blocking.` : "",
            ...review.covered.map((c) => `- ${c.line}`),
            ...review.notes.map((n) => `- ${n.line}`),
            ...notes.map((a) => `- ${where(a)}: no ask (Advise, so not blocking)`),
            ...bad,
          ].filter(Boolean).join("\n") || "Every governed change is covered.",
        };
      }
      if (!blocked.length || approvedBy) {
        return {
          state: "pass", flow, areas: r.areas,
          title: approvedBy ? `Approved by ${approvedBy.approved_by}` : notes.length ? "Covered, with notes" : "Every governed change is covered",
          summary: [
            approvedBy ? `Approved by ${approvedBy.approved_by}: ${approvedBy.why}` : "",
            ...r.areas.filter((a) => a.verdict === "allow" && a.covered_by.length).map((a) => `- ${where(a)}: covered by ${a.covered_by.join(", ")}`),
            ...notes.map((a) => `- ${where(a)}: no ask (Advise, so not blocking)`),
            ...bad,
          ].filter(Boolean).join("\n"),
        };
      }
      const waiting = blocked.filter((a) => a.waiting_on.length);
      // Nothing was asked, but the owner may still approve. The review agent
      // lists what the change decides, so each decision can become a ruling
      // instead of the approval passing it through unrecorded.
      const review = this.reviewer ? await this.reviewPr(pr, files, r.areas) : null;
      const found = review && !review.error ? [...review.held, ...review.notes, ...review.covered] : [];
      const suggested = found.filter((f) => f.decision && !f.covered);
      return {
        state: waiting.length === blocked.length ? "waiting" : "fail", flow, areas: r.areas,
        title: waiting.length === blocked.length ? "Waiting for a person's answer" : `${blocked.length} area(s) changed without asking`,
        summary: [
          agentMade && this.personFor(pr.author)
            ? "An agent helped write this PR (its commits carry an agent's marker), so it follows agent rules: changes in Enforce areas need a receipt for an ask in that area, in an `Arbiter-Receipt:` line of a commit message."
            : "Changes in Enforce areas need a receipt for an ask in that area, in an `Arbiter-Receipt:` line of a commit message.",
          "",
          ...blocked.map((a) => `- ${where(a)}: ${a.reason}`),
          ...notes.map((a) => `- ${where(a)}: no ask (Advise, so not blocking)`),
          ...bad,
          ...(found.length ? ["", "Decisions the review agent found:", ...found.map((f) => `- ${f.line}`)] : []),
          "",
          suggested.length
            ? `The owner can also approve this commit in Arbiter, recording each decision as a ruling: \`arbiter prs approve ${pr.repo}#${pr.number} -w "<why>"${suggested.map((d) => ` -d "${d.decision!.replace(/"/g, "'")}"`).join("")}\`.`
            : `The owner can also approve this commit in Arbiter: \`arbiter prs approve ${pr.repo}#${pr.number} -w "<why>"\`.`,
        ].join("\n"),
      };
    }

    // A person's PR: they don't have to ask first, but the decisions it makes are
    // confirmed in Arbiter, by the owner of each governed area it touches.
    const r = await this.service.checkChange({ paths, receipts: [] }, person!, { unmatched });
    const governed = r.areas.filter((a) => a.mode === "enforce");
    const approvedBy = this.coveringApproval(governed, approvals);
    if (!governed.length || approvedBy) {
      return {
        state: "pass", flow, areas: r.areas,
        title: approvedBy ? `Decisions confirmed by ${approvedBy.approved_by}` : "No Enforce areas changed",
        summary: [
          approvedBy ? `${approvedBy.approved_by}: ${approvedBy.why}` : "",
          ...r.areas.filter((a) => a.mode === "advise").map((a) => `- ${where(a)} (Advise)`),
        ].filter(Boolean).join("\n") || "Nothing governed changed.",
      };
    }
    const owners = [...new Set(governed.map((a) => this.ownerOf(a.area)))];
    // The review agent lists the decisions, so the owner can confirm each one.
    const review = this.reviewer ? await this.reviewPr(pr, files, r.areas) : null;
    const found = review && !review.error ? [...review.held, ...review.notes, ...review.covered] : [];
    const suggested = found.filter((f) => f.decision && !f.covered);
    return {
      state: "waiting", flow, areas: r.areas,
      title: `Waiting for ${owners.join(", ")} to confirm the decisions`,
      summary: [
        `This PR by ${person} changes Enforce areas. People don't have to ask first, but the decisions a change makes are confirmed in Arbiter so nothing drifts.`,
        "",
        ...governed.map((a) => `- ${where(a)}, owned by ${this.ownerOf(a.area)}`),
        ...(found.length ? ["", "Decisions the review agent found:", ...found.map((f) => `- ${f.line}`)] : []),
        "",
        suggested.length
          ? `Confirm with \`arbiter prs approve ${pr.repo}#${pr.number} -w "<why>"${suggested.map((s) => ` -d "${s.decision!.replace(/"/g, "'")}"`).join("")}\`. Each \`-d\` becomes a ruling; edit or drop any that aren't right.`
          : `Confirm with \`arbiter prs approve ${pr.repo}#${pr.number} -w "<why>"\`, adding \`-d "<decision>"\` for each decision it makes so it becomes a ruling.`,
      ].join("\n"),
    };
  }

  /**
   * Runs the review agent on a PR's head commit (once per commit) and checks
   * each claim it makes against Arbiter's own data. Its answer can only hold a
   * PR back: a decision counts as covered only if it names an ask the PR cites
   * with a valid receipt, or an active ruling, in the same area.
   */
  async reviewPr(pr: PullRequest, files: ChangedFile[], areas: AreaCheck[]): Promise<ReviewOutcome> {
    const modeOf = new Map<string, { area: string; mode: string }>();
    for (const a of areas) for (const p of a.paths) modeOf.set(p, { area: a.area, mode: a.mode });
    const governed = (m?: { mode: string }) => m?.mode === "enforce" || m?.mode === "advise";
    const reviewFiles: ReviewFile[] = files
      .filter((f) => governed(modeOf.get(f.path)) || (f.previous_path && governed(modeOf.get(f.previous_path))))
      .map((f) => {
        const m = governed(modeOf.get(f.path)) ? modeOf.get(f.path)! : modeOf.get(f.previous_path!)!;
        return { path: f.path, ...(f.previous_path ? { previous_path: f.previous_path } : {}), area: m.area, mode: m.mode, ...(f.patch !== undefined ? { patch: f.patch } : {}) };
      });
    const outcome: ReviewOutcome = { held: [], notes: [], covered: [] };
    if (!reviewFiles.length) return outcome;
    const enforceAreas = [...new Set(reviewFiles.filter((f) => f.mode === "enforce").map((f) => f.area))];
    const holdAll = (why: string): ReviewOutcome => ({
      ...outcome, error: why,
      held: enforceAreas.length ? [{ line: `Enforce areas ${enforceAreas.join(", ")}: not reviewed`, areas: enforceAreas, covered: false }] : [],
    });

    // Files the model can't see (binary or too large for the platform's diff) go to a person.
    for (const f of reviewFiles.filter((x) => x.patch === undefined && x.mode === "enforce")) {
      outcome.held.push({ line: `\`${f.path}\` (${f.area}): no diff to review, so a person checks it`, areas: [f.area], covered: false });
    }
    const size = reviewFiles.reduce((n, f) => n + (f.patch?.length ?? 0), 0);
    if (size > this.config.review.model.max_diff_chars) return holdAll(`the diff is ${size} characters, over the limit of ${this.config.review.model.max_diff_chars}`);

    const askIds = [...new Set(areas.flatMap((a) => a.covered_by))];
    const asks = askIds.length
      ? (await this.db.query<{ id: string; area: string; question: string; answer: string | null }>(
          `SELECT a.id, a.area, a.question, COALESCE(a.answer, r.answer) AS answer
           FROM asks a LEFT JOIN escalations e ON e.id = a.escalation_id LEFT JOIN rulings r ON r.id = e.ruling_id
           WHERE a.id = ANY($1)`, [askIds])).rows
      : [];
    const touched = [...new Set(reviewFiles.map((f) => f.area))];
    const rulings = (await Promise.all(touched.map((area) => this.service.listRulings({ area, status: "active", limit: 40 })))).flat()
      .map((r) => ({ id: r.id, area: r.area, question: r.question, answer: r.answer }));

    let decisions: Decision[];
    const cached = await this.db.query<{ decisions: Decision[] }>(
      `SELECT decisions FROM pr_decisions WHERE repo = $1 AND number = $2 AND head_sha = $3`, [pr.repo, pr.number, pr.head_sha]);
    if (cached.rows[0]) {
      decisions = cached.rows[0].decisions;
    } else {
      try {
        const res = await this.reviewer!.review({ repo: pr.repo, number: pr.number, title: pr.title, files: reviewFiles, asks, rulings });
        decisions = res.decisions;
        await this.db.query(
          `INSERT INTO pr_decisions (repo, number, head_sha, decisions, model) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
          [pr.repo, pr.number, pr.head_sha, JSON.stringify(decisions), res.model]);
      } catch (e) {
        if (!(e instanceof ReviewError)) throw e;
        this.log(`review agent on ${pr.repo}#${pr.number}: ${e.message}`);
        return holdAll(e.message);
      }
    }

    const fileArea = new Map(reviewFiles.flatMap((f) => [[f.path, f], ...(f.previous_path ? [[f.previous_path, f] as const] : [])]));
    for (const d of decisions) {
      const where = d.paths.map((p) => fileArea.get(p)).filter((f): f is ReviewFile => Boolean(f));
      // A decision the model can't place is held to the strictest area in the PR.
      const dAreas = where.length ? [...new Set(where.map((f) => f.area))] : enforceAreas.length ? enforceAreas : touched;
      const enforce = where.length ? where.some((f) => f.mode === "enforce") : enforceAreas.length > 0;
      const ask = asks.find((a) => a.id === d.covered_by && dAreas.includes(a.area));
      const ruling = rulings.find((r) => r.id === d.covered_by && (r.area === null || dAreas.includes(r.area)));
      const conflict = d.conflicts_with ? rulings.find((r) => r.id === d.conflicts_with) : undefined;
      const covered = Boolean(ask || ruling) && !d.conflicts_with;
      const place = `${dAreas.join(", ")}`;
      let line: string;
      if (d.conflicts_with) {
        line = `**${d.summary}** (${place}): goes against ${conflict ? `${conflict.id} ("${conflict.answer}")` : d.conflicts_with}. ${d.note}`;
      } else if (covered) {
        line = `${d.summary} (${place}): covered by ${d.covered_by}.`;
      } else {
        line = `**${d.summary}** (${place}): ${d.covered_by ? `${d.covered_by} doesn't cover it here. ` : "no ask or ruling settles it. "}${d.note}`;
      }
      const item: ReviewItem = { line, areas: dAreas, covered, decision: d.summary };
      if (covered) outcome.covered.push(item);
      else if (enforce) outcome.held.push(item);
      else outcome.notes.push(item);
    }
    return outcome;
  }

  private ownerOf(area: string): string {
    return (this.config.areas.find((a) => a.name === area) ?? this.config.default_area).owner;
  }

  /** An approval counts when the person who gave it owns every area that needs one. */
  private coveringApproval(areas: AreaCheck[], approvals: Approval[]): Approval | undefined {
    return approvals.find((a) => !a.break_glass && areas.every((x) => this.ownerOf(x.area) === a.approved_by));
  }

  /** Judges every open PR in the configured repos and posts the check when the verdict changed. */
  async poll(): Promise<{ repo: string; number: number; state: string; posted: boolean }[]> {
    const out = [];
    for (const { name } of this.config.review.repos) {
      let pulls: PullRequest[];
      try {
        pulls = await this.forge.openPulls(name);
      } catch (e) {
        this.log(`Arbiter: can't list PRs in ${name}: ${(e as Error).message}`);
        continue;
      }
      try {
        await this.learnFromClosed(name, pulls);
      } catch (e) {
        this.log(`Arbiter: can't learn from closed PRs in ${name}: ${(e as Error).message}`);
      }
      for (const pr of pulls) {
        try {
          const j = await this.judge(pr);
          const prev = await this.db.query<{ state: string; verdict: string; summary: string }>(
            `SELECT state, verdict, summary FROM pr_reviews WHERE repo = $1 AND number = $2 AND head_sha = $3`, [pr.repo, pr.number, pr.head_sha],
          );
          const p = prev.rows[0];
          const changed = !p || p.state !== j.state || p.verdict !== j.title || p.summary !== j.summary;
          if (changed) {
            await this.forge.postVerdict(pr.repo, pr.head_sha, j);
            await this.db.query(
              `INSERT INTO pr_reviews (repo, number, head_sha, author, title, url, state, verdict, summary)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
               ON CONFLICT (repo, number, head_sha) DO UPDATE SET state = $7, verdict = $8, summary = $9, posted_at = now()`,
              [pr.repo, pr.number, pr.head_sha, pr.author, pr.title, pr.url, j.state, j.title, j.summary],
            );
            this.log(`Arbiter: ${pr.repo}#${pr.number} ${j.state}: ${j.title}`);
          }
          out.push({ repo: pr.repo, number: pr.number, state: j.state, posted: changed });
        } catch (e) {
          this.log(`Arbiter: can't judge ${pr.repo}#${pr.number}: ${(e as Error).message}`);
        }
      }
    }
    return out;
  }

  /**
   * Learns from PRs Arbiter reviewed that are no longer open. For a merged PR,
   * each decision the review agent found that nothing settled, and that the
   * owner didn't record with -d, becomes a proposed ruling for the owner to
   * confirm. A decision that went against a ruling and merged anyway (a person
   * approved it, or it was in an Advise area) becomes a conflict: either the
   * ruling changes or the code does.
   */
  async learnFromClosed(repo: string, open: PullRequest[]): Promise<{ number: number; state: string; proposals: string[]; conflicts: string[] }[]> {
    const openNow = new Set(open.map((p) => p.number));
    const rows = (await this.db.query<{ number: number; head_sha: string; url: string | null; author: string }>(
      `SELECT DISTINCT ON (number) number, head_sha, url, author FROM pr_reviews r
       WHERE repo = $1 AND NOT EXISTS (SELECT 1 FROM pr_outcomes o WHERE o.repo = r.repo AND o.number = r.number)
       ORDER BY number, posted_at DESC`,
      [repo],
    )).rows.filter((r) => !openNow.has(r.number));
    const out = [];
    for (const row of rows) {
      const state = await this.forge.pullState(repo, row.number);
      if (state === "open") continue;
      const learned = state === "merged" ? await this.learnFromMerged(repo, row) : { proposals: [], conflicts: [] };
      await this.db.query(
        `INSERT INTO pr_outcomes (repo, number, head_sha, state, proposals, conflicts) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
        [repo, row.number, row.head_sha, state, learned.proposals, learned.conflicts],
      );
      if (learned.proposals.length || learned.conflicts.length) {
        this.log(`Arbiter: learned from ${repo}#${row.number}: ${learned.proposals.length} proposal(s), ${learned.conflicts.length} conflict(s)`);
      }
      out.push({ number: row.number, state, ...learned });
    }
    return out;
  }

  private async learnFromMerged(repo: string, row: { number: number; head_sha: string; url: string | null; author: string }) {
    const proposals: string[] = [];
    const conflicts: string[] = [];
    const decisions = (await this.db.query<{ decisions: Decision[] }>(
      `SELECT decisions FROM pr_decisions WHERE repo = $1 AND number = $2 AND head_sha = $3`, [repo, row.number, row.head_sha],
    )).rows[0]?.decisions ?? [];
    if (!decisions.length) return { proposals, conflicts };
    const recorded = (await this.db.query<{ answer: string }>(
      `SELECT r.answer FROM pr_approvals a JOIN rulings r ON r.id = ANY(a.rulings) WHERE a.repo = $1 AND a.number = $2`, [repo, row.number],
    )).rows.map((r) => r.answer.replace(/["']/g, "").trim().toLowerCase());
    const where = row.url ?? `${repo}#${row.number}`;
    const person = this.personFor(row.author);
    for (const d of decisions) {
      if (recorded.includes(d.summary.replace(/["']/g, "").trim().toLowerCase())) continue;
      const area = d.paths.length ? this.service.areaForPaths(d.paths) : undefined;
      if (d.conflicts_with) {
        const ruling = await this.service.getRuling(d.conflicts_with);
        if (!ruling || ruling.status !== "active") continue;
        const c = await this.service.reportConflict(
          { ruling_id: ruling.id, artifact: where, description: `${repo}#${row.number} merged "${d.summary}", which goes against ${ruling.id} (${ruling.answer}). ${d.note}`.trim() },
          "arbiter:learning",
        );
        conflicts.push(c.id);
      } else if (!d.covered_by) {
        const r = await this.service.addRuling(
          {
            question: d.question || `What did ${repo}#${row.number} decide?`, answer: d.summary, title: d.summary.slice(0, 80),
            why: `Merged in ${where} without an ask or ruling. ${d.note}`.trim(), area, status: "proposed", source: where,
            ...(person ? { decided_by: person } : {}),
          },
          "arbiter:learning",
        );
        proposals.push(r.id);
      }
    }
    return { proposals, conflicts };
  }

  /**
   * Checks the gate is still in place: the ruleset requires Arbiter's check from
   * Arbiter's app, needs PRs, blocks force pushes and deletion, and lets nobody
   * bypass it. Also finds commits that reached the branch without Arbiter's pass.
   * Each problem becomes an alert (once).
   */
  async posture(): Promise<PostureReport[]> {
    const reports: PostureReport[] = [];
    for (const { name, branch } of this.config.review.repos) {
      const problems: string[] = [];
      try {
        const p = await this.forge.protection(name, branch);
        if (!p.check_required_from_app) {
          problems.push(p.check_required_any_source
            ? `The ${this.config.review.check_name} check is required on ${branch}, but not pinned to Arbiter's app, so anything could satisfy it.`
            : `The ${this.config.review.check_name} check isn't required on ${branch}, so PRs can merge without Arbiter.`);
        }
        if (!p.pull_request_required) problems.push(`${branch} doesn't require a pull request, so changes can be pushed straight to it.`);
        if (!p.force_push_blocked) problems.push(`Force pushes to ${branch} aren't blocked.`);
        if (!p.deletion_blocked) problems.push(`Deleting ${branch} isn't blocked.`);
        if (p.bypass_allowed) problems.push(`Someone is allowed to bypass the ruleset on ${branch}.`);
      } catch (e) {
        const msg = (e as Error).message;
        problems.push(/Upgrade to GitHub|make this repository public/i.test(msg)
          ? `GitHub's plan doesn't allow rulesets on this private repo, so nothing can be required on ${branch}. It needs GitHub Pro (personal) or Team (organisation), or a public repo.`
          : `Can't read the protection on ${branch}: ${msg}. Is the app still installed, with read access to administration?`);
      }

      const unguarded: string[] = [];
      try {
        const st = await this.db.query<{ commits_checked_to: Date }>(`SELECT commits_checked_to FROM posture_state WHERE repo = $1`, [name]);
        const started = new Date();
        // The first run starts the watch from now, so history from before Arbiter isn't flagged.
        const since = st.rows[0]?.commits_checked_to;
        for (const c of since ? await this.forge.branchCommits(name, branch, since) : []) {
          if (!c.pulls.length) {
            unguarded.push(c.sha);
            await this.alert(name, `direct:${c.sha}`, "unguarded_commit", `${c.sha.slice(0, 12)} reached ${branch} without a pull request.`);
            continue;
          }
          for (const pull of c.pulls) {
            const passed = await this.db.query(
              `SELECT 1 FROM pr_reviews WHERE repo = $1 AND number = $2 AND head_sha = $3 AND state = 'pass'`, [name, pull.number, pull.head_sha],
            );
            if (!passed.rowCount) {
              unguarded.push(c.sha);
              await this.alert(name, `unpassed:${pull.number}:${pull.head_sha}`, "unguarded_merge",
                `PR #${pull.number} was merged into ${branch} at ${pull.head_sha.slice(0, 12)} without Arbiter's pass.`);
            }
          }
        }
        await this.db.query(
          `INSERT INTO posture_state (repo, commits_checked_to) VALUES ($1, $2) ON CONFLICT (repo) DO UPDATE SET commits_checked_to = $2`,
          [name, started],
        );
      } catch (e) {
        problems.push(`Can't read recent commits on ${branch}: ${(e as Error).message}`);
      }

      for (const problem of problems) await this.alert(name, `posture:${problem}`, "posture", problem);
      // A posture problem that has gone away is resolved automatically.
      await this.db.query(
        `UPDATE alerts SET resolved_at = now(), resolved_by = 'arbiter' WHERE repo = $1 AND kind = 'posture' AND resolved_at IS NULL AND NOT (detail = ANY($2))`,
        [name, problems],
      );
      reports.push({ repo: name, problems, unguarded_commits: [...new Set(unguarded)] });
    }
    return reports;
  }

  private async alert(repo: string, key: string, kind: string, detail: string): Promise<void> {
    const r = await this.db.query(
      `INSERT INTO alerts (repo, key, kind, detail) VALUES ($1, $2, $3, $4)
       ON CONFLICT (key) DO UPDATE SET resolved_at = NULL, resolved_by = NULL WHERE alerts.kind = 'posture' AND alerts.resolved_at IS NOT NULL
       RETURNING id`,
      [repo, key, kind, detail],
    );
    if (r.rowCount) this.log(`Arbiter ALERT (${repo}): ${detail}`);
  }
}

// --- the owner's side: approvals, break glass and alerts -------------------

/** Parses "owner/repo#12". */
export function parsePrRef(ref: string): { repo: string; number: number } {
  const m = /^([^/\s]+\/[^#\s]+)#(\d+)$/.exec(ref.trim());
  if (!m) throw new HttpError(400, `Give the PR as owner/repo#number, such as shanewhite97/duck-idle-rpg#12 (got "${ref}")`);
  return { repo: m[1]!, number: Number(m[2]) };
}

/**
 * A person approves a PR at the head commit Arbiter last judged. Decisions
 * given with the approval are recorded as rulings. Break glass passes the
 * check whatever the areas, and is flagged for review.
 */
export async function approvePr(
  db: Db, service: DecisionService,
  ref: string, by: string, why: string, opts: { decisions?: string[]; breakGlass?: boolean } = {},
): Promise<{ repo: string; number: number; head_sha: string; rulings: string[] }> {
  if (!by.startsWith("human:")) throw new HttpError(403, "Only people can approve a PR");
  if (why.trim().length < 3) throw new HttpError(400, "Give a reason with -w");
  const { repo, number } = parsePrRef(ref);
  const last = await db.query<{ head_sha: string; url: string | null; summary: string }>(
    `SELECT head_sha, url, summary FROM pr_reviews WHERE repo = $1 AND number = $2 ORDER BY posted_at DESC LIMIT 1`, [repo, number],
  );
  const row = last.rows[0];
  if (!row) throw new HttpError(404, `Arbiter hasn't judged ${repo}#${number} yet. Wait for the next poll or run \`arbiter prs check\`.`);
  // Each -d becomes a ruling. When it is one of the decisions the review agent
  // found, it takes that decision's question and area, so it answers the same
  // question next time instead of sitting in the default area.
  const found = (await db.query<{ decisions: Decision[] }>(
    `SELECT decisions FROM pr_decisions WHERE repo = $1 AND number = $2 AND head_sha = $3`, [repo, number, row.head_sha],
  )).rows[0]?.decisions ?? [];
  const same = (a: string, b: string) => a.replace(/["']/g, "").trim().toLowerCase() === b.replace(/["']/g, "").trim().toLowerCase();
  const rulings: string[] = [];
  for (const d of opts.decisions ?? []) {
    const match = found.find((f) => same(f.summary, d));
    // A decision that goes against an active ruling replaces it, so the two
    // never stand side by side; the old one is kept as superseded.
    const against = match?.conflicts_with ? await service.getRuling(match.conflicts_with) : null;
    if (against && against.status === "active") {
      const r = await service.overrule(against.id, d, why, by, { title: d.slice(0, 80) });
      rulings.push(r.id);
      continue;
    }
    const r = await service.addRuling(
      {
        question: match?.question || `What did ${repo}#${number} decide?`, answer: d, why, title: d.slice(0, 80),
        source: row.url ?? `${repo}#${number}`, area: match?.paths.length ? service.areaForPaths(match.paths) : undefined,
      },
      by,
    );
    rulings.push(r.id);
  }
  await db.query(
    `INSERT INTO pr_approvals (repo, number, head_sha, approved_by, why, break_glass, rulings) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [repo, number, row.head_sha, by, why, Boolean(opts.breakGlass), rulings],
  );
  if (opts.breakGlass) {
    await db.query(
      `INSERT INTO alerts (repo, key, kind, detail) VALUES ($1, $2, 'break_glass', $3) ON CONFLICT (key) DO NOTHING`,
      [repo, `glass:${number}:${row.head_sha}`, `Break glass on #${number} at ${row.head_sha.slice(0, 12)} by ${by}: ${why}. Review it.`],
    );
  }
  return { repo, number, head_sha: row.head_sha, rulings };
}

export async function listAlerts(db: Db, all = false): Promise<unknown[]> {
  const r = await db.query(
    `SELECT id, repo, kind, detail, created_at, resolved_at, resolved_by FROM alerts ${all ? "" : "WHERE resolved_at IS NULL"} ORDER BY created_at`,
  );
  return r.rows;
}

export async function resolveAlert(db: Db, id: number, by: string): Promise<void> {
  const r = await db.query(`UPDATE alerts SET resolved_at = now(), resolved_by = $2 WHERE id = $1 AND resolved_at IS NULL`, [id, by]);
  if (!r.rowCount) throw new HttpError(404, `No open alert ${id}`);
}

export async function listPrReviews(db: Db): Promise<unknown[]> {
  const r = await db.query(
    `SELECT DISTINCT ON (repo, number) repo, number, head_sha, author, title, state, verdict, posted_at
     FROM pr_reviews ORDER BY repo, number, posted_at DESC`,
  );
  return r.rows;
}
