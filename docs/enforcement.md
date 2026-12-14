# Enforcement

> These local hooks are early warning, not the gate. An agent on the same machine can remove them. The gate is Arbiter reviewing each PR from outside the agent's reach and posting a required check: see [ADR 0002](adr/0002-trusted-review.md). That is being built next.

Each area in `arbiter.config.yaml` has a mode. Enforcement makes the mode mean something when an agent changes files.

| Mode | Before an edit (Claude Code) | At commit (git) |
| --- | --- | --- |
| `enforce` | Blocked until the agent has asked in that area | Blocked without a receipt for that area |
| `advise` | Allowed, with a note telling the agent it hasn't asked | Allowed, with a note |
| `record`, `off` | Allowed | Allowed |

An ask *covers* an area when it was asked in that area (by `area`, or by file paths that match it) and either Arbiter answered it, or it went to a person who has since answered. A decision logged with `log_decision` covers an Advise area but not an Enforce one, because logging means the agent didn't ask. While a question is waiting for a person, edits in that area stay blocked, and the agent is told to ask the person and record the answer.

There are three parts:

1. **Claude Code hook.** Before each Edit, Write, MultiEdit or NotebookEdit, the hook sends the file's path to Arbiter. Arbiter looks for an ask in that area by the same agent (the same token) in the last 120 minutes (`enforcement.window_minutes` in the config). If there isn't one, the edit is denied and the agent is told to call `ask`.
2. **Git commit-msg hook.** A commit that changes an Enforce area needs an `Arbiter-Receipt: <receipt>` trailer for an ask in that area. Agents are told to add these. `Arbiter-Ask: <ask id>` works too. A person committing their own change in their own terminal can skip the check with `git commit --no-verify`.
   The Claude Code hook also checks Claude's shell commands, in every area, and denies any that would get round the checks: `--no-verify`, `git commit -n`, changing `core.hooksPath`, or touching `.git/hooks` or the Claude Code settings files. Claude's edits to those files are denied too.
3. **Receipt checker.** `arbiter check-receipts` goes through past commits and lists those that changed a governed area without a receipt. These are silent decisions: commits made with `--no-verify`, before the hook was installed, or by a tool with no hook.

If Arbiter isn't running, the Claude Code hook denies every edit in the repo and says to start it, and the commit hook refuses the commit. It can't tell which areas a file is in without the service.

## Set it up

From the Arbiter repo, outside Docker:

```bash
cd ~/github/arbiter
git pull && npm install && npm run build
docker compose up -d --build
```

Put Claude Code's agent token (the one in its MCP setup, `agent:claude-code`) in a file only you can read. The hook must use the same token as the MCP server, because it looks for that agent's own asks.

```bash
mkdir -p ~/.config/arbiter && chmod 700 ~/.config/arbiter
read -rs ARBITER_TOKEN && export ARBITER_TOKEN   # paste the token, then press Enter
npm run arbiter -- hooks install --repo ~/github/duck-idle-rpg
unset ARBITER_TOKEN
```

`hooks install`:

- writes `.git/hooks/commit-msg` in the repo (it won't replace a hook that isn't Arbiter's without `--force`),
- adds a PreToolUse hook to `.claude/settings.local.json` and keeps any settings already there,
- adds `.claude/settings.local.json` to `.git/info/exclude`, because it holds paths on your machine,
- saves the token to `~/.config/arbiter/token` with permissions 600, if the file doesn't exist yet.

Restart Claude Code in the repo so it loads the hook. Run `/hooks` in Claude Code to see it.

## Check it works

In the game repo, ask Claude Code to create a file in an Enforce area without asking first, for example `art/test.txt`. The edit should be denied with a message to call `ask`. After Claude asks and gets an answer (or you answer), the same edit goes through.

Then commit it without a trailer: the commit is refused. Commit again with the receipt from the ask as an `Arbiter-Receipt:` trailer, and it goes through.

To list silent decisions:

```bash
cd ~/github/duck-idle-rpg
node ~/github/arbiter/dist/cli.js check-receipts            # the last 50 commits
node ~/github/arbiter/dist/cli.js check-receipts main..HEAD # a branch
```

It exits with 1 when it finds a silent decision in an Enforce area, so it can run in a script.

## Limits

- Changes made through the shell (a `sed -i` or a redirect in Bash) don't go through the Claude Code hook. The commit hook and the receipt checker catch them.
- The hooks are guardrails, not a sandbox. An agent with a shell can always find a way round a local check, for example a script that commits for it. The receipt checker is the backstop: anything that gets round the hooks still shows up as a silent decision.
- Antigravity has no hooks like Claude Code's, so for its work only the commit hook and the checker apply.
- Coverage is per area, not per question: one ask in the `art` area lets the agent edit any file in `art/` for the window. The receipt shows what was asked, so a reviewer can judge whether it really covers the change.
- The checks need Arbiter running on your machine, so they don't run in GitHub Actions yet.
