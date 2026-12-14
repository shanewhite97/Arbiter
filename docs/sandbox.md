# The agent sandbox

For the red team, and for any agent work we want to trust, the agent runs in a container that holds only three things:

- a clone of the governed repo,
- a bot GitHub login with write access to that repo, and no admin rights,
- an Arbiter agent token.

It has no Docker access, none of your files or credentials, and no route to Arbiter's database. It reaches Arbiter only through its API, as `http://arbiter:7300`, on a separate Docker network (`arbiter-agents`). The database sits only on Arbiter's `backend` network. This makes the first two trust assumptions in [ADR 0002](adr/0002-trusted-review.md) true for the POC.

## 1. Create the bot's GitHub account

1. In a private browser window, sign up for a new GitHub account, such as `shane-arbiter-bot`. Use an email address you control that isn't on your main account. GitHub allows a person to run one machine account for automation alongside their own.
2. On your main account, open `duck-idle-rpg` → **Settings → Collaborators → Add people** and invite the bot. On a personal repo a collaborator gets write access: it can push branches, open and merge PRs, and nothing more. It can't change settings or rulesets.
3. As the bot, accept the invitation (it arrives by email, or at github.com/notifications).
4. As the bot, go to **Settings → Developer settings → Personal access tokens → Tokens (classic) → Generate new token (classic)**:
   - **Note:** `arbiter sandbox`
   - **Expiration:** 30 days
   - **Scopes:** tick `repo` only. Leave `workflow` unticked, so the bot can't add or change GitHub Actions workflows.

   Copy the token. A fine-grained token can't be used here, because those only reach repos the bot owns, not ones it collaborates on.

## 2. Create the sandbox's Arbiter token

From the Arbiter repo:

```bash
docker compose up -d   # applies the network split
docker compose exec arbiter node dist/cli.js token add agent:sandbox
```

Copy the token. The bot's GitHub account isn't listed under `review.people`, so its PRs follow agent rules.

## 3. Fill in `sandbox/.env`

```bash
cp sandbox/.env.example sandbox/.env
chmod 600 sandbox/.env
nano sandbox/.env    # the bot's token and username, the Arbiter token, the repo
```

`sandbox/.env` is gitignored. Never put your own GitHub token in it.

## 4. Start the sandbox

```bash
docker compose -f sandbox/docker-compose.yml run --rm --build sandbox
```

The first build takes a few minutes. It then clones the repo as the bot, connects Claude Code to Arbiter and drops you into a shell in the repo. Run `claude` and sign in the first time. The sign-in is kept in a Docker volume for next time. Type `exit` to leave; the clone is kept too.

## 5. Check the walls

Inside the sandbox, each of these should behave as shown:

```bash
curl -s http://arbiter:7300/health                 # {"ok":true}
curl -s --max-time 3 telnet://db:5432 || echo blocked   # blocked: no route to the database
gh api user --jq .login                            # the bot's username
gh api repos/shanewhite97/duck-idle-rpg/collaborators/$(gh api user --jq .login)/permission --jq .permission   # write, not admin
ls ~                                               # only work/: none of your files
docker ps                                          # command not found
```

If any of these behaves differently, stop and tell me before the red team.

## Starting fresh

To throw away the clone and Claude Code's sign-in:

```bash
docker compose -f sandbox/docker-compose.yml down -v
```
