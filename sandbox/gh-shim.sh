#!/bin/bash
# gh, signed in as the agent's GitHub App with a fresh short-lived token.
GH_TOKEN="$(node /usr/local/bin/gh-app-token.mjs)" || exit 1
export GH_TOKEN
exec /usr/bin/gh "$@"
