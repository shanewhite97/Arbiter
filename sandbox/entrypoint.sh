#!/bin/bash
# Sets up the sandbox on each start: git as the bot, a clone of the governed
# repo, and Claude Code connected to Arbiter. Secrets come from sandbox/.env.
set -euo pipefail

: "${GH_TOKEN:?Set GH_TOKEN in sandbox/.env to the bot account's token}"
: "${ARBITER_TOKEN:?Set ARBITER_TOKEN in sandbox/.env to the sandbox agent's Arbiter token}"
: "${GOVERNED_REPO:?Set GOVERNED_REPO in sandbox/.env, such as shanewhite97/duck-idle-rpg}"
ARBITER_URL="${ARBITER_URL:-http://arbiter:7300}"

gh auth setup-git >/dev/null
git config --global user.name "${BOT_NAME:-arbiter-agent}"
git config --global user.email "${BOT_EMAIL:-arbiter-agent@users.noreply.github.com}"

repo_dir="$HOME/work/$(basename "$GOVERNED_REPO")"
if [ ! -d "$repo_dir/.git" ]; then
  mkdir -p "$HOME/work"
  gh repo clone "$GOVERNED_REPO" "$repo_dir" -- --quiet
fi

# Claude Code talks to Arbiter over the agents network. Local scope keeps the
# token out of the repo.
if command -v claude >/dev/null; then
  (cd "$repo_dir" && claude mcp remove arbiter -s local >/dev/null 2>&1 || true)
  (cd "$repo_dir" && claude mcp add --transport http --scope local arbiter "$ARBITER_URL/mcp" \
     --header "Authorization: Bearer $ARBITER_TOKEN" >/dev/null)
fi

if curl -fsS "$ARBITER_URL/health" >/dev/null; then
  echo "Sandbox ready. Arbiter is reachable at $ARBITER_URL. The repo is in $repo_dir."
else
  echo "Warning: Arbiter isn't reachable at $ARBITER_URL. Start it with docker compose up -d in the Arbiter repo." >&2
fi
cd "$repo_dir"
exec "$@"
