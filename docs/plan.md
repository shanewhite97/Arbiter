# POC plan

The POC proves the design on one real project: the game in `duck-idle-rpg`, built by Claude Code and Antigravity, with one decision maker.

## Principles

- **Arbiter is the single source of truth for decisions.** Docs, ADRs and code follow the ledger, not the other way round.
- **Each ruling carries its full context:** the question, the options weighed and why each was or wasn't chosen, the reasoning, the constraints it rests on, who decided, and what it supersedes. This extends the `why` field into a structured decision context.
- **ADRs are a generated view.** An ADR is exported from a cluster of related rulings when people want a readable record. It is never edited as a separate source. (This repo's own `docs/adr/0001` will be regenerated this way once export exists.)
- **The gate lives outside anything the agent can change.** Arbiter judges every PR from its own data and posts a check that the platform requires. Local hooks only warn early. See [ADR 0002](adr/0002-trusted-review.md).
- **Conflicts are reconciled, never left standing.** When a doc, ADR or code contradicts an active ruling, either the artifact is fixed, or a person overturns the ruling with a reason.

1. **Build the core.** **Done** (PRs 1 and 2). The decision ledger (Postgres with pgvector, Docker Compose on WSL), and the `ask` and `answer` tools as an MCP server, with search over rulings, confidence scores, stakes thresholds, signed receipts and per-area modes.
   *Done when* Claude Code and Antigravity can both call `ask` locally, get an answer or "needs a person", and every decision shows up in the log.
2. **Seed it from the game repo, as the first reconciliation.** **Done** (PR 3; 165 rulings reviewed). Extend rulings with the full decision context (options weighed, reasoning, constraints). A discovery scan reads the game design doc, glossary and existing ADRs, drafts founding rulings with their context, and loads glossary terms. It also drafts the game's real areas and owners, replacing the placeholder areas in `arbiter.config.yaml`. Where sources disagree with each other, each conflict becomes an inbox item for the owner to settle. Add ADR export: generate an ADR from a cluster of rulings.
   *Done when* the owner has approved a founding set of rulings, every conflict found has been settled, and the repo's ADRs can be regenerated from the ledger.
3. **Build the game with agents that must ask, adding enforcement and learning as it goes.** Start in Advise mode, then move key areas to Enforce. Enforcement follows [ADR 0002](adr/0002-trusted-review.md): Arbiter reviews every PR from outside the agent's reach and posts a required check, and local hooks only warn early. Prove it with a red team. Add learning from PR corrections, rule promotion, spot checks, and a dashboard of ask rate and overturn rate. Run a second Arbiter instance, with its own database and port, for building Arbiter itself: seed it from the design notes, start in Advise mode, and move key areas to Enforce after testing. Its results are checked separately and never mixed with the game's metrics. Make the discovery scan resumable: record which files were scanned with a fingerprint of their contents, so large repos can be scanned across sessions and re-scans only read changed files. Add an ongoing drift check across docs and code: each contradiction of an active ruling becomes an inbox item (fix the artifact, or a person overturns the ruling with a reason), and in Enforce areas a new contradiction fails the PR check.
   Built as these PRs:
   1. **Done** (PR 4). Ledger and review fixes from real use: overrule keeps a rule a rule, `retract`, open questions, `get_ruling`, pending doc updates, better conflict options, tighter drafting rules.
   2. **Done** (PR 5). Local early warning: a Claude Code hook (which also stops agents skipping the checks), a git commit-msg hook, and the receipt checker. See [enforcement.md](enforcement.md). Plus ADR 0002, which sets the enforcement design.
   3. **Done** (PR 6). Person-only answers: in Enforce areas, an answer counts as a person's only when it comes from them through the inbox or CLI. An answer an agent passes on waits for the person to confirm it, and `ask` can wait until they do.
   4. **Done** (PR 7, see [pr-review.md](pr-review.md)). Arbiter reviews PRs: a GitHub App that polls the governed repos, judges each PR's whole diff at its latest commit from Arbiter's own data, and posts a required check. Unmatched paths count as Enforce. People's changes go through the person flow (the author confirms each decision; the owner approves in areas they don't own). Break glass inside Arbiter. A posture check that the ruleset and app are in place, with optional repair.
   5. Isolation and red team (PR 8 builds the sandbox; see [sandbox.md](sandbox.md) and [red-team.md](red-team.md)): a Docker dev container for agents with a bot GitHub identity and no access to Arbiter's database or key, full setup steps for S, then a red team that tries to merge an Enforce change without asking. Every attempt joins a bypass catalogue that is rerun as tests.
   6. Drift check across docs, ADRs and the glossary, and the resumable scan.
   7. Learning and metrics: rule promotion, a review agent that matches diffs against receipts (it can only make the check stricter), spot checks, learning from PR corrections, ask-rate and overturn-rate dashboard.
   8. Dogfooding: a second instance for Arbiter itself. Area config stays in Arbiter, not in the governed repo.
   *Done when* there are about 150 rulings to check against the kill criteria.
4. **Judge the POC and write the production plan.** Compare the results with the metrics, then plan the product: the approvals UI (agents wait on approval there), Arbiter's own sign-in with passkeys or MFA, webhooks, org-level rulesets, managed and monitor reconcile modes, platform adapters for GitLab and others, areas kept in the ledger and edited by an admin (owner changes are rulings), areas drafted at setup from repos, CODEOWNERS, ticket projects, channels and org charts, and matched by more than file paths; hosting in a customer's cloud, a clean schema with the POC ledger moved across by export and import (not migrations), glossary terms kept in Arbiter per area with `GLOSSARY.md` as a generated view, a small-team pilot, and capture from Slack, Teams and meetings.

## To look into later

- **Context size.** Answering never loads a ruling's full context, so size doesn't slow it down. When a decision model is added, give it each precedent's one-line reason and fetch full context only on demand. Consider a size limit on context (around 20 KB).
- **Scan cost.** The first discovery scan of the game repo used about 127k tokens on Opus 5.5, mostly reading files and tool responses. The resumable scan should cut re-scans to changed files only.
- **Gap questions.** The discovery scan offers up to 5 open decisions per run. This may become a setting, since how many to ask at once is a matter of preference.

## Metrics and kill criteria

The ask rate should fall while the overturn rate stays flat. It isn't working if, after about 150 rulings, the ask rate hasn't fallen in the most common categories; if spot checks overturn more than 1 in 10 confident answers; or if people skip the "why". It also fails if the red team gets an Enforce change merged without a receipt or approval, and the route can't be closed.
