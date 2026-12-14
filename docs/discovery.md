# Seeding Arbiter from a repo (step 2)

Arbiter doesn't read prose itself. An agent that already has the repo open does the reading and drafts rulings through Arbiter's tools. Every drafted ruling is a **proposal** until you confirm it, so nothing an agent writes becomes binding on its own.

Commands below that start with `arbiter` mean `docker compose exec arbiter node dist/cli.js`, run from `~/github/arbiter`.

## 0. Update Arbiter

```bash
cd ~/github/arbiter
git pull
docker compose up -d --build     # applies the new database migration on start
```

## 1. Run the discovery scan

Open your agent in the game repo (`~/github/duck-idle-rpg`).

- **Claude Code:** run the slash command `/mcp__arbiter__discover`.
- **Antigravity, or any agent without MCP prompts:** print the instructions with `arbiter discovery-prompt` and paste them in.

The agent will:

1. List the sources it found: the design brief, glossary, ADRs, coding standards and agent rules files.
2. Import the glossary as defined terms.
3. Propose rulings, each with its question, answer, reason, options weighed, constraints and source. It skips anything the docs call open or provisional.
4. Report conflicts: a proposal that disagrees with an existing ruling, or two docs that disagree with each other.
5. Draft a real `areas:` block for `arbiter.config.yaml`.
6. Record the open decisions it found as **open questions**, so later asks about them are told they're open, and offer to settle up to 5 with you now.

You can also import the glossary yourself:

```bash
docker compose exec -T arbiter node dist/cli.js terms import < ~/github/duck-idle-rpg/GLOSSARY.md
```

## 2. Review

```bash
docker compose exec -it arbiter node dist/cli.js review
```

Conflicts come first, then proposals, highest stakes first. For each proposal: **c**onfirm, **e**dit (then confirm), **r**eject or **s**kip. For each conflict, choose which ruling wins, edit one side, overrule with a new answer, record that the doc needs fixing (the ruling stands), reject the ruling *and* fix the doc (when the doc presents something undecided as settled), or dismiss it. Press **q** to stop at any time; `review` picks up where you left off.

Rejected proposals are kept and marked rejected, so a later scan won't propose them again.

## 3. Bring the docs in line

Settling a conflict often leaves a doc to change. In the game repo, ask your agent:

> Apply Arbiter's pending doc updates. For each one, change only what's needed to match the ruling, show me the diff, and after committing call mark_doc_updated.

`arbiter doc-updates` shows the same list.

You don't need to approve these edits again. Settling the conflict was the approval, so the agent gets a receipt for each update from `pending_doc_updates` and cites it in the commit. The gate accepts it, and the review agent still checks that the edit matches the ruling. Only a person's settlement gives a receipt.

## 4. Use the real areas

Paste the agent's draft `areas:` block into `arbiter.config.yaml`, adjust it, and restart:

```bash
docker compose restart arbiter
```

## 5. Generate ADRs

ADRs are a view of the ledger, generated from rulings that share a scope tag. Don't edit them by hand: change the rulings and generate them again.

```bash
arbiter adr topics                       # tags with active rulings, and how many
docker compose exec -T arbiter node dist/cli.js adr export --scope progression \
  > ~/github/duck-idle-rpg/docs/adr/progression.md
```

An agent can do the same with the `export_adr` tool.

## Step 2 is done when

- You've confirmed a founding set of rulings (`arbiter stats` shows them as active).
- `arbiter conflicts list` is empty.
- The game repo's ADRs can be regenerated from the ledger with `adr export`.
