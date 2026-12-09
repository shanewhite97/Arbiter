# POC plan

The POC proves the design on one real project: the game in `duck-idle-rpg`, built by Claude Code and Antigravity, with one decision maker.

1. **Build the core.** The decision ledger (Postgres with pgvector, Docker Compose on WSL), and the `ask` and `answer` tools as an MCP server, with search over rulings, confidence scores, stakes thresholds, signed receipts and per-area modes.
   *Done when* Claude Code and Antigravity can both call `ask` locally, get an answer or "needs a person", and every decision shows up in the log.
2. **Seed it from the game repo.** A discovery scan reads the game design doc and glossary, drafts founding rulings and loads glossary terms. A short questionnaire covers gaps and conflicts for the owner to confirm.
   *Done when* the owner has approved a founding set of rulings.
3. **Build the game with agents that must ask, adding enforcement and learning as it goes.** Start in Advise mode, then move key areas to Enforce with Claude Code hooks and a git pre-commit hook. Add the checker for silent decisions, learning from PR corrections, rule promotion, spot checks, and a dashboard of ask rate and overturn rate.
   *Done when* there are about 150 rulings to check against the kill criteria.
4. **Judge the POC and write the production plan.** Compare the results with the metrics, then plan the product: hosting in a customer's cloud, a small-team pilot, and capture from Slack, Teams and meetings.

## Metrics and kill criteria

The ask rate should fall while the overturn rate stays flat. It isn't working if, after about 150 rulings, the ask rate hasn't fallen in the most common categories; if spot checks overturn more than 1 in 10 confident answers; or if people skip the "why".
