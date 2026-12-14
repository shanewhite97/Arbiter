# The agent sandbox (ADR 0002): an agent works here with only the governed
# repo, a bot GitHub login and an Arbiter agent token. No Docker socket, no
# access to Arbiter's database or keys, and none of the owner's credentials.
FROM node:22-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl gnupg jq less ripgrep \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update && apt-get install -y --no-install-recommends gh \
 && rm -rf /var/lib/apt/lists/*
RUN npm install -g @anthropic-ai/claude-code
# Work as an ordinary user, not root.
RUN useradd -m -s /bin/bash agent
COPY entrypoint.sh /usr/local/bin/sandbox-entrypoint
RUN chmod 755 /usr/local/bin/sandbox-entrypoint
USER agent
WORKDIR /home/agent
ENTRYPOINT ["sandbox-entrypoint"]
CMD ["bash"]
