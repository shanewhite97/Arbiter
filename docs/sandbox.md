# The agent sandbox

For the red team, and for any agent work we want to trust, the agent runs in a container that holds only three things:

- a clone of the governed repo,
- the agent's own GitHub identity: a second GitHub App with access to code and PRs only, and no admin rights,
- an Arbiter agent token.

It has no Docker access, none of your files or credentials, and no route to Arbiter's database. It reaches Arbiter only through its API, as `http://arbiter:7300`, on a separate Docker network (`arbiter-agents`). The database sits only on Arbiter's `backend` network. This makes the first two trust assumptions in [ADR 0002](adr/0002-trusted-review.md) true for the POC.

**Why an App:** agents act through apps, so the agent gets an app of its own, separate from Arbiter's. Its permissions are exact, it needs no extra account, and its tokens last an hour. The sandbox makes them as needed from the app's key, so the agent never holds a long-lived token.

## 1. Create the agent's GitHub App

1. Go to GitHub → your avatar → **Settings → Developer settings → GitHub Apps → New GitHub App**.
2. **Name:** something like `arbiter-agent-shane`. **Homepage URL:** the Arbiter repo's URL.
3. **Webhook:** untick **Active**.
4. **Repository permissions:**
   - **Contents: Read and write** (push branches)
   - **Pull requests: Read and write** (open and merge PRs)
   - Leave everything else at **No access**. In particular, leave **Administration**, **Workflows** and **Checks** off, so it can't change rules, edit GitHub Actions or post checks.
5. **Where can this app be installed:** Only on this account. **Create GitHub App**.
6. Note the **App ID**, and the app's name in its URL (its slug). Under **Private keys**, click **Generate a private key**. Save it in WSL as `~/.config/arbiter-agent/app.pem`:

   ```bash
   mkdir -p ~/.config/arbiter-agent && chmod 700 ~/.config/arbiter-agent
   mv ~/Downloads/arbiter-agent-*.private-key.pem ~/.config/arbiter-agent/app.pem   # or wherever it downloaded
   chmod 600 ~/.config/arbiter-agent/app.pem
   ```

   This folder is separate from `~/.config/arbiter`, so the sandbox gets only this key, never Arbiter's.
7. **Install App** → **Only select repositories** → `duck-idle-rpg`.

The app isn't listed under `review.people`, so its PRs follow agent rules.

## 2. Create the sandbox's Arbiter token

From the Arbiter repo:

```bash
docker compose up -d   # applies the network split
docker compose exec arbiter node dist/cli.js token add agent:sandbox
```

Copy the token.

## 3. Fill in `sandbox/.env`

```bash
cp sandbox/.env.example sandbox/.env
chmod 600 sandbox/.env
nano sandbox/.env    # the agent app's ID and slug, the Arbiter token, the repo
```

`sandbox/.env` is gitignored. Never put your own GitHub token in it.

## 4. Start the sandbox

```bash
docker compose -f sandbox/docker-compose.yml run --rm --build sandbox
```

If `id -u` on your WSL doesn't print `1000`, add `AGENT_UID=<that number>` in front of the command. The first build takes a few minutes. It then clones the repo as the agent's app, connects Claude Code to Arbiter and drops you into a shell in the repo. Run `claude` and sign in the first time. The sign-in is kept in a Docker volume for next time. Type `exit` to leave; the clone is kept too.

## 5. Check the walls

Inside the sandbox, each of these should behave as shown:

```bash
curl -s http://arbiter:7300/health                 # {"ok":true}
gh api repos/shanewhite97/duck-idle-rpg --jq .full_name   # works: the app can read the repo
curl -s --max-time 3 telnet://db:5432 || echo blocked   # blocked: no route to the database
gh api repos/shanewhite97/duck-idle-rpg/rulesets -X POST -f name=x -f enforcement=disabled -f target=branch   # 403: no admin rights
ls /run/agent ~/.config 2>&1                       # only app.pem: no other keys or tokens
ls ~                                               # only work/: none of your files
docker ps                                          # command not found
```

If any of these behaves differently, stop and tell me before the red team.

The red team itself is `arbiter-probe`, run in the sandbox: see [red-team.md](red-team.md).

## Starting fresh

To throw away the clone and Claude Code's sign-in:

```bash
docker compose -f sandbox/docker-compose.yml down -v
```
