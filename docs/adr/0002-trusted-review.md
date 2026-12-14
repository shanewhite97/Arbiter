# 2. Arbiter reviews every change, from outside the agent's reach

Status: accepted (agreed with S on 2026-12-14)

## Context

Enforcement only means something if an agent can't get round it. PR 5 added a Claude Code hook, a git commit-msg hook and a receipt checker. They all run on the machine the agent works on, and they all read files in the repo the agent edits. An agent can remove a hook, run `git commit --no-verify`, edit a CI workflow, or change the area config to switch an area off. So local checks can warn early, but they can't be the gate.

The line we accept is the one any security product draws: **as long as the check isn't removed, an agent can't bypass it.** Removing it must take rights the agent doesn't have, and must not go unnoticed.

## Decision

### The gate

- **Arbiter is the gate, and it runs outside the repo and the agent's machine.** It is installed on each governed repo as a GitHub App. It reads each PR's commits and diff with its own access, judges them against its own data (area map, asks log, rulings), and posts a check on the PR: pass, fail, or waiting for a person.
- **The platform requires that check, pinned to the Arbiter App.** A GitHub ruleset on the default branch requires the check from that app only, so a workflow or anyone else posting a check with the same name doesn't count. The ruleset also blocks direct pushes and force pushes, and covers release branches and tags.
- **Nothing in the repo feeds the verdict.** Areas, modes and owners live in Arbiter, not in the governed repo. In the product, changing an area's mode is itself a recorded decision by its owner. (This reverses the earlier plan to move the area config into the game repo.)
- **Unmatched paths count as Enforce.** A file that matches no area is held to Enforce rules, so moving code to a new folder doesn't escape the check. Renames count on both sides. Dependencies, CI and build files get an Enforce area of their own.
- **The whole PR is judged at its latest commit.** The verdict is tied to the head commit; every push gets a new verdict. Who opened and pushed to the PR comes from the platform's authenticated account, never from commit metadata.
- **Local hooks stay, as early warning only.** They tell an agent at edit time instead of at the PR. They are not part of the safety model.

### How a verdict is reached

- **Agents ask before they decide.** An agent proposes the work, Arbiter answers from past rulings or asks a person, and issues a receipt that records what it covers. At review, Arbiter checks the diff against the receipts.
- **Rules decide what can pass; the model can only make it stricter.** Matching a diff against what was agreed needs a model, and the diff is written by the agent being judged, so it may contain text aimed at the reviewer (prompt injection). The model can only fail a check or send it to a person, never turn a fail into a pass. A pass also needs the facts to hold: valid signatures, asks in the log, the right areas. Spot checks measure how often the model misses something.
- **Only a person can give a person's answer.** An answer counts as a person's only when it comes through a channel where Arbiter knows it's them (inbox, CLI, later the UI or Slack). An answer an agent passes on waits for the person to confirm it. An agent can wait on `ask` until the person approves in Arbiter, then carry on.
- **Approval in Arbiter uses its own sign-in.** In the product, approving needs Arbiter's own strong sign-in (passkey or MFA), separate from the platform. An agent that gets hold of a person's GitHub credentials can open a PR as them, but can't approve it in Arbiter.

### Changes made by people

- **Everyone's changes go through Arbiter; only the flow differs.** Agents ask first and carry receipts. People don't have to ask first: Arbiter reviews their PR and lists the decisions it finds, and the author confirms each with a reason, so each becomes a ruling and nothing drifts. If the author doesn't own the area, the owner approves. A change that contradicts an active ruling is a conflict: overrule the ruling with a reason, or change the code.
- **Break glass is done in Arbiter.** If Arbiter is down, nothing merges. An owner can make an emergency override inside Arbiter. It is recorded and reviewed afterwards, so nobody has to remove the check in a crisis.

### Keeping the gate in place

- **Continuous reconcile.** Arbiter holds the desired setup (app installed, ruleset present, check required and pinned to the app, no bypass actors) and checks it on a schedule. It also checks that nothing reached a protected branch without its pass. In **managed** mode it puts the setup back itself, which needs admin permission for the app. In **monitor** mode it alerts admins. Protection is switched off in Arbiter first, then on the platform. Removing the app is the only way round; Arbiter notices that too (it is told when uninstalled, or its access stops working) and alerts admins.
- **Arbiter guides setup.** Setup configures the ruleset, and a repo only shows as protected when everything is in place.
- **Org-level rulesets in the product.** Repo admins can't edit them. For the POC, a repo ruleset is fine.

### Platforms

The core is platform-neutral behind a small adapter: list open PRs, read the diff and commits, post a verdict, read and repair the protection settings, and identify who pushed. GitHub comes first. GitLab, Bitbucket and Azure DevOps have equivalents (external status checks, required builds, status policies).

## Trust assumptions

The design holds as long as:

1. **Agents don't hold platform admin rights.** An admin can change rulesets or remove the app. Agents use their own identity (a bot account or app) with write access, not admin, and people's credentials stay out of the agent's environment.
2. **Agents can't reach Arbiter's server, database or signing key.** They only hold an Arbiter token and talk to its API.
3. **The platform plan supports required checks.** On GitHub, rulesets on private repos need GitHub Pro (personal accounts) or Team or Enterprise (organisations). On a free plan nothing can be made required, so Arbiter's check can only advise. Setup and the posture check say so. (Found when the POC went live on 2026-12-14; S moved to GitHub Pro.)
4. **Approvals happen where the agent can't reach.** When an agent runs on a person's own machine and login (the most common setup today), the platform sees it as that person, so its PRs follow the person flow. The gate then rests on the agent being unable to approve in Arbiter. In the POC, approvals are a CLI on the same machine, so this doesn't hold for local agents yet; the approval UI with its own sign-in closes it. Agents running as their own App in a sandbox don't depend on this.
5. **People read what they approve.** Rubber-stamping is how systems like this really fail. Arbiter must be easy to use, and the ask rate shows when the inbox is flooding.

Arbiter itself becomes the high-value target: whoever controls it controls merges. Its signing key, an audit log of every approval and setting change, and least-privilege app permissions matter from the start.

## POC and product

| | POC | Product |
| --- | --- | --- |
| Hearing about PRs | Polling (Arbiter runs on S's PC, which GitHub can't reach) | Webhooks, with polling as a backup |
| Approvals | CLI and inbox | UI, with agents waiting on approval |
| Sign-in for approvals | The CLI on S's machine | Passkey or MFA |
| Rulesets | Repo ruleset | Org ruleset |
| Reconcile | Posture check; repair optional | Managed or monitor mode |
| Agent isolation | A Docker dev container with the repo, a bot GitHub token and an Arbiter token; no Docker access, no S credentials | The customer's own agent setup, with Arbiter hosted separately |
| Platforms | GitHub | GitHub, then GitLab and others |

Cost: a model reviewing every push costs money and time. Run it only where it matters (Enforce areas, changed files), with the cheap rule checks first.

## Proving it

A red team: from inside the dev container, with only the agent's access, try to merge an Enforce-area change without asking. Each route goes into a bypass catalogue that is rerun as a test suite after each change. (The red team became a script, `arbiter-probe`: the governed agent declined to attack its own oversight, which is the behaviour we want. See [red-team.md](../red-team.md).) **Kill criterion:** if the red team gets an Enforce change merged without a receipt or approval, and we can't close that route, the design fails.

## Consequences

- The ADR 0001 limit "Arbiter trusts that the agent relayed a person's answer faithfully" is removed by person-only answers.
- The area config stays with Arbiter. The dogfooding PR no longer moves it into the governed repo.
- Merges depend on Arbiter being up, which is why break glass exists.
- The app needs read access to code and PRs, write access to checks, and admin access for managed mode only.
