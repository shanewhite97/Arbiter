# Arbiter

Arbiter learns a team's decisions from reviewed agent work and human answers. Agents ask it before they make a choice. It answers from past rulings with a confidence score, and when it isn't sure it asks the right person. Their answer goes back into the log.

The log of rulings is the asset. The models doing the work are swappable.

This repository holds the proof of concept. See [docs/plan.md](docs/plan.md) for the plan.

## How it works

1. An agent calls `ask` with a question, its options and the files it affects.
2. Arbiter finds the area (from the paths), searches past rulings, and scores its confidence from that evidence alone: an approved rule, agreeing precedents, disagreement, or nothing close (novel).
3. If confidence clears the bar for the stakes (`λ / (1 + λ)`; critical always asks), it answers and records a model ruling. Otherwise it returns `needs_person` with what past rulings said.
4. The agent asks you in the chat and records your answer and reason with `answer`. That ruling is precedent from then on.
5. Every result carries a signed receipt, so a later check can prove an agent asked and what it was told.

Model answers don't become precedent until a person confirms them, and choices an agent logs without asking stay proposals. Rulings are never overwritten: overruling supersedes and keeps the history.

## Run it (WSL), from scratch

These steps start from a Windows PC with nothing installed. Skip any step you've already done. Every command after step 1 runs in the Ubuntu (WSL) terminal.

### 1. Install WSL with Ubuntu

In **PowerShell as Administrator** on Windows:

```powershell
wsl --install -d Ubuntu-24.04
```

Restart Windows if asked. Open **Ubuntu** from the Start menu and create your Linux username and password when prompted.

Check that systemd is on (Docker needs it):

```bash
systemctl is-system-running
```

If that prints `offline` or an error, turn systemd on. Then run `wsl --shutdown` in PowerShell and reopen Ubuntu:

```bash
printf '[boot]\nsystemd=true\n' | sudo tee /etc/wsl.conf
```

### 2. Install the basic tools

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y git curl wget ca-certificates openssl
git config --global user.name "Your Name"
git config --global user.email "you@example.com"
```

### 3. Install Docker Engine

These commands follow [Docker's Ubuntu instructions](https://docs.docker.com/engine/install/ubuntu/):

```bash
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
sudo tee /etc/apt/sources.list.d/docker.sources <<EOF
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: $(. /etc/os-release && echo "${UBUNTU_CODENAME:-$VERSION_CODENAME}")
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
EOF
sudo apt update
sudo apt install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo usermod -aG docker $USER
```

Close and reopen the Ubuntu terminal so the `docker` group applies, then check that Docker works:

```bash
docker run --rm hello-world
```

If you already use Docker Desktop on Windows, skip this step. Instead, turn on **Settings → Resources → WSL integration** for Ubuntu.

### 4. Install Node.js 22

Node is needed for development and for the stdio bridge that Antigravity uses. These commands install it system-wide, so agents that launch `node` can find it:

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
node --version   # v22.x
```

### 5. Sign in to GitHub and get the code

The repository is private, so install the [GitHub CLI](https://github.com/cli/cli/blob/trunk/docs/install_linux.md) and sign in:

```bash
sudo mkdir -p -m 755 /etc/apt/keyrings
wget -nv -O- https://cli.github.com/packages/githubcli-archive-keyring.gpg | sudo tee /etc/apt/keyrings/githubcli-archive-keyring.gpg > /dev/null
sudo chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" | sudo tee /etc/apt/sources.list.d/github-cli.list > /dev/null
sudo apt update && sudo apt install -y gh
gh auth login    # choose GitHub.com, HTTPS, then "Login with a web browser"
gh auth setup-git
```

Clone into `~/github` in your Linux home folder rather than under `/mnt/c`, which is much slower:

```bash
mkdir -p ~/github && cd ~/github
git clone https://github.com/shanewhite97/arbiter
cd arbiter
```

### 6. Configure

Create `.env` with a random database password. It is gitignored and never committed:

```bash
PW=$(openssl rand -hex 24) && sed "s/change-me/$PW/g" .env.example > .env
```

Copy the template to your own settings file, outside the repo, so a `git pull` never overwrites it:

```bash
mkdir -p ~/.config/arbiter && cp arbiter.config.yaml ~/.config/arbiter/arbiter.config.yaml
```

Then edit `~/.config/arbiter/arbiter.config.yaml`: set your owner name (`human:<you>`) and the areas. Arbiter reads that file first, and falls back to the repo's `arbiter.config.yaml` only if it doesn't exist. `serve` prints which file it used.

Create the folder for Arbiter's local secrets (the hook token and, later, the GitHub App key), readable by you only:

```bash
mkdir -p ~/.config/arbiter && chmod 700 ~/.config/arbiter
```

### 7. Start Arbiter

```bash
docker compose up -d --build
curl http://127.0.0.1:7300/health    # {"ok":true}
```

The first `ask` downloads the embedding model, which is about 25 MB. The service listens only on `127.0.0.1`, so nothing outside your PC can reach it.

### 8. Create tokens and connect your agents

```bash
docker compose exec arbiter node dist/cli.js token add agent:claude-code
docker compose exec arbiter node dist/cli.js token add agent:antigravity
```

Each token is shown only once, so copy it somewhere safe. To use the stdio bridge, also build the CLI outside Docker:

```bash
npm install && npm run build
```

Then follow [docs/agent-setup.md](docs/agent-setup.md) to connect Claude Code and Antigravity.

To seed Arbiter with the decisions already in the game's docs, follow [docs/discovery.md](docs/discovery.md). To make Arbiter the gate on PRs, follow [docs/pr-review.md](docs/pr-review.md). To run agents in a sandbox they can't get out of, see [docs/sandbox.md](docs/sandbox.md).

### Updating

```bash
git pull
docker compose up -d --build   # rebuilds and applies any new database migrations
```

### Day to day

```bash
docker compose up -d             # start
docker compose logs -f arbiter   # watch the logs
docker compose down              # stop; your rulings stay in the pgdata volume
```

To run the app with npm instead of in Docker, start only the database with `docker compose up -d db`. Then run `npm run arbiter -- migrate` and `npm run dev`. The CLI reads `DATABASE_URL` from `.env`.

## Your console

### In the browser

Open <http://127.0.0.1:7300/console> while Arbiter is running. Sign in with a person's token, made once with:

```bash
docker compose exec arbiter node dist/cli.js token add human:<you>
```

The token stays in that browser only (use Sign out to remove it). The console covers the day-to-day work: answer the inbox, settle conflicts and proposed rulings, approve PRs (ticking the decisions to record as rulings), spot-check Arbiter's own answers, search rulings, and see the numbers against the kill criteria under "Is it working?". It is one page that calls the HTTP API below; anything an agent wrote is shown as plain text. Agents' tokens can read it but not settle anything.

### On the command line

The CLI covers everything, including what the browser doesn't (drift scans, promotion, tokens and the gate). Inside Docker, prefix commands with `docker compose exec arbiter node dist/cli.js`; outside it, use `npm run arbiter --`.

| Command | What it does |
| --- | --- |
| `inbox` | Questions waiting for a person |
| `answer <escalation_id> -a <answer> -w <why>` | Answer one from the inbox |
| `confirm <escalation_id> [-a <answer>] [-w <why>]` | Confirm (or correct) an answer an agent passed on for you. `review` shows these first |
| `rulings list [--status proposed]` | Read the ledger |
| `rulings add -q <question> -a <answer> -w <why> [--rule]` | Record a ruling or an approved rule directly |
| `rulings confirm <id>` | Accept a proposed ruling or a model answer as precedent |
| `rulings overrule <id> -a <answer> -w <why>` | Replace a ruling; the old one is kept as superseded. A rule stays a rule |
| `rulings paraphrase [--limit n]` | Write other wordings of rulings' questions so reworded asks are matched (the server also does this in the background; see [docs/matching.md](docs/matching.md)) |
| `rulings promote [--limit n]` | Find groups of similar rulings and propose a general rule for each (uses the review model). Confirm them in `review` |
| `rulings retract <id> -w <why>` | Withdraw a ruling without replacing it (such as a test ruling) |
| `rulings show <id>` | One ruling in full |
| `open list` / `open add <question>` / `open close <id>` | Questions deliberately left undecided |
| `doc-updates` | Docs and code that must change to match settled conflicts |
| `search <text>` | Search rulings and terms |
| `stats [--json]` | The POC's numbers against its kill criteria: ask rate by area and its trend, overturn rate, reasons, PRs and drift |
| `spot-check [-n 5]` | Check a random sample of the answers Arbiter gave on its own: keep or overturn each. Feeds the overturn rate |
| `verify <receipt>` | Check a receipt against the log |
| `review` | Go through conflicts and proposed rulings: confirm, edit, reject or settle (use `exec -it`) |
| `rulings reject <id> [-w <why>]` | Turn down a proposal |
| `conflicts list` / `conflicts resolve <id> --action ...` | Disagreements between rulings, docs and code |
| `drift [--limit n] [--path <glob>] [--all]` | Check the governed repos' docs against active rulings; contradictions go to the inbox (see [docs/drift.md](docs/drift.md)) |
| `terms import [file]` / `terms list` | Load a glossary as defined terms (stdin with `exec -T ... < GLOSSARY.md`) |
| `adr topics` / `adr export --scope <tag>` | Generate an ADR from rulings that share a tag |
| `discovery-prompt` | Print the discovery scan instructions for an agent |
| `token add <agent:name or human:name>` | Create an access token |
| `prs list` / `prs check` | PRs Arbiter is reviewing, and judge them now (see [docs/pr-review.md](docs/pr-review.md)) |
| `prs approve <owner/repo#n> -w <why> [-d <decision>]... [--break-glass]` | Approve a PR at its latest commit; each `-d` becomes a ruling |
| `posture` / `alerts` / `alerts resolve <id>` | Check the gate is in place, and see what got past it |
| `hooks install --repo <path>` | Turn on enforcement in a governed repo (run outside Docker; see [docs/enforcement.md](docs/enforcement.md)) |
| `check-receipts [range]` | List commits that changed governed areas without a receipt (run in the governed repo) |

## Develop

```bash
npm test          # needs TEST_DATABASE_URL: an empty Postgres database with pgvector, which the tests wipe
npm run typecheck
```

`docker compose exec db createdb -U arbiter arbiter_test` gives you a test database. Then `export TEST_DATABASE_URL=postgres://arbiter:<your password>@localhost:5432/arbiter_test`.
