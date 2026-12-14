# PR review: Arbiter as the gate

This is the enforcement that agents can't get round ([ADR 0002](adr/0002-trusted-review.md)). Arbiter acts as a GitHub App. It reads each open PR in the governed repos with its own access, judges the whole diff at the latest commit from its own data, and posts a check called **Arbiter**. A GitHub ruleset requires that check, pinned to Arbiter's app, so nothing merges without it. Nothing in the repo feeds the verdict, so deleting or editing files there changes nothing.

GitHub can't reach Arbiter on your PC, so Arbiter polls: every 60 seconds it lists open PRs and judges any that are new or not yet passed. The check only changes when the verdict does.

## How a PR is judged

Every changed file is placed in an area. Renames count on both sides. **Paths that match no area count as Enforce** (`review.unmatched`), so new folders don't escape.

**An agent's PR** (any GitHub account not listed under `review.people`):

- An Enforce area needs a receipt for an ask in that area, in an `Arbiter-Receipt:` (or `Arbiter-Ask:`) line in one of the PR's commit messages. The ask must have been answered by Arbiter, or by a person (an answer an agent passed on counts only once the person confirms it). A receipt counts for one PR only: the first PR that cites it claims it, and another PR can use it only once that PR is closed without merging. To reuse a decision in a new PR, the agent asks again; a settled question is answered at once from its ruling, with a fresh receipt.
- If an ask is still waiting for a person, the check shows **in progress** until they answer.
- Otherwise the check **fails**, listing the areas and files. The owner can approve the PR in Arbiter instead.
- Advise areas are listed but never block.

**A person's PR** (an account listed under `review.people`):

- If any of its commits carries an agent's marker (by default Claude Code's `Co-Authored-By: Claude ... <noreply@anthropic.com>` line, or similar lines from other agents, set in `review.agent_markers`), an agent helped write it, so it follows agent rules instead. An agent could remove the marker, so this check only ever makes the gate stricter.

- People don't have to ask first. If the PR changes an Enforce area, the check waits until the area's owner confirms the decisions in Arbiter. Add `-d "<decision>"` for each decision it makes, so it becomes a ruling and nothing drifts.

**Approvals are for one commit.** A new push gets judged again and needs a new approval. An approval only counts if the person who gave it owns every area that needs one.

**Break glass.** In an emergency, `arbiter prs approve <pr> -w "<why>" --break-glass` passes the check whatever the PR changes. It is recorded and raised as an alert to review afterwards. Nobody needs to remove the check.

## Posture: is the gate still in place?

Every 10 minutes (`review.posture_minutes`), and with `arbiter posture`, Arbiter checks each governed repo and raises an alert for each gap:

- the Arbiter check isn't required on the branch, or is required but not pinned to Arbiter's app,
- the branch doesn't require a PR, or allows force pushes or deletion,
- someone is allowed to bypass the ruleset,
- a commit reached the branch without a PR, or a PR was merged without Arbiter's pass. The watch starts at the first posture run, so earlier history isn't flagged.

Alerts show in `arbiter alerts`. A posture problem resolves itself when fixed; resolve the others with `arbiter alerts resolve <id>`. For now Arbiter only alerts; repairing the ruleset itself (managed mode) needs admin permission and comes later.

## Set it up

### 1. The GitHub App

Create it under **Settings → Developer settings → GitHub Apps**, with the webhook off and these repository permissions: Checks read and write, Contents read, Pull requests read, Administration read. Install it on the governed repo. Save its private key as `~/.config/arbiter/github-app.pem`, mode 600. Docker mounts `~/.config/arbiter` into the container read-only.

### 2. The config

Add this to `arbiter.config.yaml`, with your App ID, repo and GitHub username:

```yaml
review:
  app_id: 6211217
  repos:
    - name: shanewhite97/duck-idle-rpg
      branch: main
  # GitHub accounts of people. Every other account follows agent rules.
  people:
    shanewhite97: human:S
```

Then restart: `docker compose up -d --build`. The logs (`docker compose logs -f arbiter`) show `Reviewing PRs in ...`.

### 3. A first check

Open any PR in the governed repo. Within a minute, the **Arbiter** check appears on it. Run `arbiter prs list` to see the verdict. Or run `arbiter prs check` to judge straight away. In Docker, prefix the commands with `docker compose exec arbiter node dist/cli.js`.

### 4. The ruleset

GitHub only offers the check in a ruleset once it has run, so do this after step 3. In the governed repo, go to **Settings → Rules → Rulesets → New ruleset → New branch ruleset**:

- **Name:** `Arbiter gate`. **Enforcement status:** Active.
- **Bypass list:** leave it empty.
- **Target branches:** add **Include default branch**.
- **Rules:**
  - Tick **Restrict deletions** and **Block force pushes**.
  - Tick **Require a pull request before merging**.
  - Tick **Require status checks to pass**, then add `Arbiter`. Next to it, choose your Arbiter app as the source, not "any source".
- Click **Create**.

Then run `arbiter posture`. It should report no problems.

## Limits in the POC

- **Who is a person:** Arbiter decides from the GitHub account that opened the PR. If an agent pushes to a person's PR, the person flow still applies, but the person confirms the decisions themselves. Agents get their own GitHub identity in the isolation step.
- **Coverage is per area:** one receipt in an area covers any change in it within that PR. Matching the diff against what was asked comes with the review agent.
- **Bypass actors:** GitHub may only show a ruleset's bypass list to admins. If the app can't see it, Arbiter can't tell you if someone was added. Keep the bypass list empty.
- **Arbiter must be running.** While your PC is off, checks stay as they were, and new PRs wait.
