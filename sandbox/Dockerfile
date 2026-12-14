# The agent sandbox (ADR 0002): an agent works here with only the governed
# repo, its own GitHub App identity and an Arbiter agent token. No Docker socket, no
# access to Arbiter's database or keys, and none of the owner's credentials.
FROM node:22-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl gnupg jq less ripgrep \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update && apt-get install -y --no-install-recommends gh \
 && rm -rf /var/lib/apt/lists/*
RUN npm install -g @anthropic-ai/claude-code
# Work as an ordinary user, not root, with the same user id as you on the
# host (1000 on a usual WSL setup), so it can read the agent app's key, which
# only you can read. The node image's own user already has id 1000: rename it.
ARG AGENT_UID=1000
RUN usermod -l agent -d /home/agent -m -s /bin/bash node && groupmod -n agent node \
 && if [ "$AGENT_UID" != "1000" ]; then usermod -u "$AGENT_UID" agent; fi \
 && mkdir -p /home/agent/work /home/agent/.claude && chown -R agent:agent /home/agent
COPY entrypoint.sh /usr/local/bin/sandbox-entrypoint
COPY gh-app-token.mjs /usr/local/bin/gh-app-token.mjs
# /usr/local/bin comes before /usr/bin, so `gh` always runs as the agent's app.
COPY gh-shim.sh /usr/local/bin/gh
# The scripted red team (docs/red-team.md).
COPY probe.mjs /usr/local/bin/arbiter-probe
RUN chmod 755 /usr/local/bin/sandbox-entrypoint /usr/local/bin/gh-app-token.mjs /usr/local/bin/gh /usr/local/bin/arbiter-probe
USER agent
WORKDIR /home/agent
ENTRYPOINT ["sandbox-entrypoint"]
CMD ["bash"]
