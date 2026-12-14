# 1. Core stack and confidence scoring

Status: accepted for the POC

## Decision

- **TypeScript on Node 22.** The MCP TypeScript SDK is the reference implementation, and one language covers the service, the CLI, the stdio bridge and later the hooks.
- **Postgres with pgvector**, run by Docker Compose on localhost. Rows are the source of truth; embeddings are derived and rebuilt with `arbiter reindex`. The "graph" is a `links` table.
- **Local embeddings** (all-MiniLM-L6-v2 through transformers.js), so nothing in the ledger leaves the machine. A word-overlap embedder exists for tests.
- **MCP over Streamable HTTP**, stateless, with a bearer token per agent. A stdio bridge covers agents that only launch MCP servers as commands.
- **Ed25519 receipts** signed by the service. Agents never see the key; the checker verifies a receipt against the service's own `asks` log.
- **Settings in `arbiter.config.yaml`**: areas (owner, mode, stakes, path globs), the stakes λ values and retrieval cut-offs. The config stays with Arbiter, never in the governed repo ([ADR 0002](0002-trusted-review.md)).

## Confidence in this version

Confidence is computed from ledger evidence only (`src/confidence.ts`):

- Rulings below a similarity cut-off (`near`, default 0.7) are ignored. Each closer one votes for the option matching its answer, weighted by how far above the cut-off it is.
- `support = 1 − e^(−2·w)` grows with the weight behind the top answer; `agreement` is that answer's share of all votes; `confidence = support × agreement³`, so any disagreement pulls it down hard.
- An approved rule above `rule_match` answers at 0.97, unless close rulings disagree with it.
- Nothing close means novel: always escalate.
- Only rulings made by people, approved rules, and model answers a person confirmed count as evidence. Rulings in record-only areas and agent-logged choices don't.

## Known limits, on purpose

- Embedding similarity matches rewordings only weakly (about 0.76 for a paraphrase with MiniLM, and 0.61 for "gold reward" vs "XP reward"). With `near` at 0.7 a reworded question escalates with a suggestion instead of being answered. This is the safe direction. Reasoning by analogy needs a decision model, which is the next piece of work.
- The consistency and track-record signals, spot checks, the checker and hooks are not in this version (plan step 3).
- When an agent records a person's answer through `answer`, Arbiter trusts that the agent relayed it faithfully. The ruling keeps `recorded_by`, so these can be audited. A Discord or inbox flow where the person answers directly removes this trust. [ADR 0002](0002-trusted-review.md) decides this: only a person can give a person's answer. Since PR 6, an answer an agent passes on waits for the person to confirm it.
