# The drift check

Docs drift away from what the team has decided. A design brief still says "Comic Sans" months after the owner ruled for a pixel font, and the next agent that reads it follows the brief. The drift check finds these.

`arbiter drift` reads the governed repo's files on its main branch and checks each one against the active rulings. Every contradiction it can verify goes to the owner's inbox as a **conflict**, the same kind the discovery scan reports.

## Set up

The drift check uses what PR review already set up:

- The Arbiter GitHub App reads the files. It needs **Contents: Read**, which [pr-review.md](pr-review.md) already asks for.
- The review agent's model reads them. Turn on `review.model.enabled` and save an Anthropic API key, as described in [pr-review.md](pr-review.md) under "Set it up".

By default it reads every Markdown file. To change that, add this to your settings:

```yaml
drift:
  include: ["**/*.md", "src/**/*.ts"]   # what to read
  exclude: ["docs/archive/**"]          # what to leave out
  max_file_chars: 150000                # larger files are listed, not read
  max_rulings: 400                      # rulings sent with each file
  relevance: 0.4                        # how close a new ruling must be to re-check an unchanged file
```

## Run it

```bash
arbiter drift                      # every governed repo
arbiter drift --limit 20           # check 20 files now, the rest next time
arbiter drift --path "docs/**"     # only some files
arbiter drift --all                # re-read everything
```

It prints what it checked and the new conflicts, such as `C-014: GAME_DESIGN.md vs D-0042`. Settle them in `arbiter review`:

- **Fix the file**, when the ruling is right. The change shows in `arbiter doc-updates`, and an agent can apply it. Your choice here is the approval, so the agent gets a receipt for the edit and doesn't ask you again.
- **Overrule**, when the file is right. Give the new answer and a reason.
- **Dismiss**, when it isn't really a contradiction.

## What makes it trustworthy

- **Claims are checked.** A finding counts only if it names a ruling Arbiter sent and quotes text that is really in the file, ignoring spacing. Anything else is dropped and counted as `unverified`.
- **Files are data.** Each file is sent inside `<untrusted_file>` tags, after the rulings. The model is told to ignore any instructions in it.
- **Fixes are checked.** An agent marks a doc update done when it commits the fix. If a later run still finds the same contradiction on the branch, because the PR never merged or the edit missed, the update goes back on the pending list with a fresh receipt. Arbiter doesn't take the agent's word for it.
- **No repeats.** Each finding is remembered by its ruling, file and quote. Once you dismiss or settle it, the same finding isn't reported again.
- **Resumable.** Arbiter records a fingerprint of each file it reads (its contents and the model) and the rulings it was checked against. A changed file is read again in full. An unchanged file is checked only against rulings added since, and only if one of them is about something the file discusses: Arbiter compares each new ruling with the file's paragraphs using local embeddings (`drift.relevance`, default 0.4), which costs no model call. So adding a ruling no longer re-reads every file. With `--limit`, files that have never been read go first, so a large repo is covered across several runs. If three files in a row fail, such as when the key is refused, it stops and the next run picks up from there.

## In PRs

The review agent also treats a doc, comment or config that states a choice as a decision. If that decision goes against an active ruling, the PR waits for a person, the same as any other decision that conflicts with a ruling. So a PR can't add new drift in an Enforce area without a person seeing it. The drift check covers what is already on the branch.

## Limits

- It checks text against rulings, not code behaviour. Including code files catches comments, constants and config that contradict a ruling, but not logic.
- Past `max_rulings` active rulings, each file gets the rulings in its own area first, then those with no area, then the rest.
- It runs when you run it. A scheduled run can come later.
