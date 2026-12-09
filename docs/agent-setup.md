# Connecting agents

Each agent gets its own token, so the log shows who asked. Create one with `arbiter token add agent:<name>`.

## Claude Code

Arbiter speaks MCP over HTTP. From the game repo:

```bash
claude mcp add --transport http --scope project arbiter http://127.0.0.1:7300/mcp \
  --header "Authorization: Bearer <claude-code token>"
```

`--scope project` writes `.mcp.json` into the repo. Keep the token out of git: put it in an environment variable and use `"Authorization": "Bearer ${ARBITER_TOKEN}"` in `.mcp.json`, or use `--scope local` instead.

## Antigravity, or any agent that runs MCP servers as commands

Use the stdio bridge, which forwards to the running service:

```json
{
  "mcpServers": {
    "arbiter": {
      "command": "node",
      "args": ["/home/<you>/arbiter/dist/cli.js", "mcp-stdio"],
      "env": { "ARBITER_TOKEN": "<antigravity token>", "ARBITER_URL": "http://127.0.0.1:7300" }
    }
  }
}
```

Run `npm install && npm run build` in the Arbiter repo first so `dist/` exists. If Antigravity runs on Windows rather than inside WSL, use `"command": "wsl"` with `"args": ["node", "/home/<you>/arbiter/dist/cli.js", "mcp-stdio"]`, and pass the token the same way.

## Telling agents to ask

This is the soft level of force: a rules file plus the tools. Add this to the game repo's `CLAUDE.md` (and `AGENTS.md` or Antigravity's rules):

```markdown
## Decisions

Before you make a choice I might care about (naming, structure, UI, copy, art, balance, behaviour, new dependencies), call Arbiter's `ask` tool with the question, the options and the files it affects. One choice per ask.

- "answered": follow the answer, and note the receipt.
- "needs_person": stop and ask me in this chat, show me what past rulings said, and ask for my reason. Then call `answer` with my answer and reason, and follow it.
- If you made a choice without asking, call `log_decision`.

When you finish a task, list the receipts you were given.
```

Hooks that block edits to gated folders, a pre-commit check and the receipt checker come in step 3 of the plan.
