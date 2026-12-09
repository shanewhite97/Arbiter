# Arbiter

Arbiter learns a team's decisions from reviewed agent work and human answers. Agents ask it before they make a choice. It answers from past rulings with a confidence score, and when it isn't sure it asks the right person. Their answer goes back into the log.

The log of rulings is the asset. The models doing the work are swappable.

This repository holds the proof of concept. See [docs/plan.md](docs/plan.md) for the plan.

## How it works

1. An agent calls `ask` with a question, its options and the files it affects.
2. Arbiter finds the area (from the paths), searches past rulings, and scores its confidence from that evidence alone: an approved rule, agreeing precedents, disagreement, or nothing close (novel).
3. If confidence clears the bar for the stakes (`λ / (1 + λ)`; critical always asks), it answers and records a model ruling. Otherwise it returns `needs_person` with what past rulings said.
4. The agent asks you in the chat and records your answer and reason with `answer`. That ruling is precedent from then on.
5. Every result carries a signed receipt, so a later check can prove an agent asked and what it was told.

Model answers don't become precedent until a person confirms them, and choices an agent logs without asking stay proposals. Rulings are never overwritten: overruling supersedes and keeps the history.

## Run it (WSL)

You need Docker (Docker Desktop with WSL integration, or Docker Engine in WSL) and Node 22.

```bash
git clone https://github.com/shanewhite97/arbiter && cd arbiter
PW=$(openssl rand -hex 24) && sed "s/change-me/$PW/g" .env.example > .env
# Edit arbiter.config.yaml: set your owner name and the areas of the game repo.
docker compose up -d --build
docker compose exec arbiter node dist/cli.js token add agent:claude-code
docker compose exec arbiter node dist/cli.js token add agent:antigravity
```

The service listens on `http://127.0.0.1:7300`, with MCP at `/mcp`. Then connect your agents: see [docs/agent-setup.md](docs/agent-setup.md).

`.env` holds the database password and is never committed.

To run without Docker for the app itself, start only the database and use npm (the CLI reads `DATABASE_URL` from `.env`):

```bash
docker compose up -d db
npm install
npm run arbiter -- migrate
npm run dev
```

## Your console

The CLI is the owner's console. Inside Docker, prefix commands with `docker compose exec arbiter node dist/cli.js`; outside it, use `npm run arbiter --`.

| Command | What it does |
| --- | --- |
| `inbox` | Questions waiting for a person |
| `answer <escalation_id> -a <answer> -w <why>` | Answer one from the inbox |
| `rulings list [--status proposed]` | Read the ledger |
| `rulings add -q <question> -a <answer> -w <why> [--rule]` | Record a ruling or an approved rule directly |
| `rulings confirm <id>` | Accept a proposed ruling or a model answer as precedent |
| `rulings overrule <id> -a <answer> -w <why>` | Replace a ruling; the old one is kept as superseded |
| `search <text>` | Search rulings and terms |
| `stats` | Ask rate and ledger counts |
| `verify <receipt>` | Check a receipt against the log |
| `token add <agent:name or human:name>` | Create an access token |

## Develop

```bash
npm test          # needs TEST_DATABASE_URL: an empty Postgres database with pgvector, which the tests wipe
npm run typecheck
```

`docker compose exec db createdb -U arbiter arbiter_test` gives you a test database. Then `export TEST_DATABASE_URL=postgres://arbiter:<your password>@localhost:5432/arbiter_test`.
