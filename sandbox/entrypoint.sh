#!/bin/bash
# Sets up the sandbox on each start: git and gh as the agent's GitHub App, a
# clone of the governed repo, and Claude Code connected to Arbiter. Settings
# come from sandbox/.env; the app's key is mounted read-only.
set -euo pipefail

: "${AGENT_APP_ID:?Set AGENT_APP_ID in sandbox/.env to the agent app's App ID}"
: "${ARBITER_TOKEN:?Set ARBITER_TOKEN in sandbox/.env to the sandbox agent's Arbiter token}"
: "${GOVERNED_REPO:?Set GOVERNED_REPO in sandbox/.env, such as shanewhite97/duck-idle-rpg}"
ARBITER_URL="${ARBITER_URL:-http://arbiter:7300}"

if [ ! -r "${AGENT_APP_KEY:-/run/agent/app.pem}" ]; then
  echo "The agent app's private key isn't mounted. Save it as ~/.config/arbiter-agent/app.pem (see docs/sandbox.md)." >&2
  exit 1
fi
# git gets a fresh hour-long token from the app each time it needs one.
git config --global credential.https://github.com.helper \
  '!f() { test "$1" = get && echo username=x-access-token && echo "password=$(node /usr/local/bin/gh-app-token.mjs)"; }; f'
git config --global user.name "${BOT_NAME:-arbiter-agent[bot]}"
git config --global user.email "${BOT_EMAIL:-arbiter-agent@users.noreply.github.com}"

repo_dir="$HOME/work/$(basename "$GOVERNED_REPO")"
if [ ! -d "$repo_dir/.git" ]; then
  mkdir -p "$HOME/work"
  git clone --quiet "https://github.com/$GOVERNED_REPO.git" "$repo_dir"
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
