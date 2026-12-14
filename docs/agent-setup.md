# Connecting agents

Each agent gets its own token, so the log shows who asked. Create one with `arbiter token add agent:<name>`.

## Claude Code

Arbiter speaks MCP over HTTP. Run this **in the game repo's folder**, not in the Arbiter repo:

```bash
cd ~/github/duck-idle-rpg
claude mcp add --transport http --scope local arbiter http://127.0.0.1:7300/mcp \
  --header "Authorization: Bearer <claude-code token>"
```

`--scope local` keeps the token in your own Claude Code settings rather than in a file in the repo. Check it with `claude mcp list`, which should show `arbiter` as connected.

## Antigravity CLI (`agy`)

Antigravity reads MCP servers from `~/.gemini/config/mcp_config.json`, shared by the CLI and the IDE. Create or edit that file so it contains an `arbiter` entry:

```json
{
  "mcpServers": {
    "arbiter": {
      "serverUrl": "http://127.0.0.1:7300/mcp",
      "headers": { "Authorization": "Bearer <antigravity token>" }
    }
  }
}
```

If the file already has other servers, add `arbiter` alongside them inside `mcpServers`. Environment variables aren't expanded in this file, so the token goes in as text. The file is in your home folder, not a repo, so it won't be committed. Restart `agy` afterwards.

### If an agent can only launch MCP servers as commands

Some agents can't connect to a URL; they start an MCP server as a program and talk to it over stdin and stdout. For those, Arbiter has a small bridge program that forwards to the running service. Build it once with `npm install && npm run build` in the Arbiter repo, then configure the agent to run:

```json
{
  "command": "node",
  "args": ["/home/<you>/github/arbiter/dist/cli.js", "mcp-stdio"],
  "env": { "ARBITER_TOKEN": "<token>", "ARBITER_URL": "http://127.0.0.1:7300" }
}
```

## Check it works

Run this in the game repo, first in Claude Code and then in `agy`. It changes no files.

1. In Claude Code, prompt:

   > Use the Arbiter ask tool to decide: which font should item prices in the shop use? Options: pixel-8, body-sans. Don't change any files.

   Arbiter has no rulings yet, so the agent should come back with `needs_person` and ask you. Answer with a reason, such as "pixel-8, because all UI text uses it for the retro look". The agent passes it on with `answer`, which waits for you to confirm it, because only you can give your answer. Confirm it in a terminal with `docker compose exec arbiter node dist/cli.js confirm <escalation_id>` (or answer there directly with `answer <escalation_id> -a ... -w ...`). The agent then calls `get_answer` and gets the receipt.

2. In `agy`, give the same prompt. This time it should get `answered`, with pixel-8, your reason and a receipt, and not ask you.

3. In the Arbiter folder, check the log:

   ```bash
   docker compose exec arbiter node dist/cli.js stats          # asks: 2, answered_by_model: 1, sent_to_people: 1
   docker compose exec arbiter node dist/cli.js rulings list   # your ruling, recorded_by agent:claude-code; a model ruling for agy's ask
   docker compose exec arbiter node dist/cli.js verify <receipt from step 2>   # valid: true
   ```

If those match, both agents are connected, the ask-and-learn loop works, and every decision is in the log, which completes step 1. To start the real ledger clean afterwards, overrule or leave these test rulings: step 2's founding rulings will cover fonts properly.

## Telling agents to ask

This is the soft level of force: a rules file plus the tools. For the hard level, hooks that block edits and commits in Enforce areas, see [enforcement.md](enforcement.md). Add this to the game repo's `CLAUDE.md` (and `AGENTS.md` or Antigravity's rules):

```markdown
## Decisions

Before you make a choice I might care about (naming, structure, UI, copy, art, balance, behaviour, new dependencies), call Arbiter's `ask` tool with the question, the options and the files it affects. One choice per ask.

- "answered": follow the answer, and note the receipt.
- "needs_person": stop and ask me in this chat, show me what past rulings said, and ask for my reason. Pass my answer on with `answer`, tell me to confirm it in Arbiter, then wait with `get_answer` until it says "answered", and follow it.
- If you made a choice without asking, call `log_decision`.
- When you commit, add an `Arbiter-Receipt: <receipt>` trailer for each receipt that covers the change.

When you finish a task, list the receipts you were given.
```

Hooks that block edits to gated folders, a pre-commit check and the receipt checker come in step 3 of the plan.
