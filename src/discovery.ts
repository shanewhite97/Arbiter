/**
 * Instructions for the discovery scan. An agent that already has the repo
 * open runs it (as the MCP prompt `discover`, or by pasting docs/discovery.md),
 * so Arbiter needs no model of its own to read prose. Every ruling it drafts
 * is a proposal until the owner confirms it with `arbiter review`.
 */
export const DISCOVERY_PROMPT = `Seed Arbiter with the decisions already written down in this repository. Don't change any files in the repo.

1. Find the sources. Read the product brief and design docs (such as GAME_DESIGN.md), the glossary, any ADRs (docs/adr/), coding standards, and CLAUDE.md or AGENTS.md. List what you found before you start.

2. Load the glossary. Send the full text of the glossary file to import_glossary. Terms are stored as definitions, not rulings.

3. Draft rulings. Go through each source section by section and call propose_rulings in batches of up to 20. Rules for drafting:
   - Only what the source states as current direction. Anything it calls open, possible, provisional, an idea, an alternative, under reconsideration, to be explored, undecided, or that it hedges with "may" or "could" is an open question, not a decision: record it with record_open_question (with what the source says has been considered) instead of proposing it.
   - Glossaries and standards often restate the brief. If a glossary entry presents as settled something the brief calls open, record the open question and report_conflict against the glossary entry.
   - One decision per proposal. Split sentences that decide two things.
   - Write the question the way an agent would ask it before acting, such as "Should ordinary combat require active input?".
   - Give the answer in the source's words, and the reason the source gives. If it gives none, write "Not stated in the source." Don't invent reasons.
   - Fill context: options_considered when the source names alternatives (including glossary "Avoid" terms), constraints the decision rests on, and consequences it states.
   - kind "rule" for broad principles that cover many future questions (such as "AFK play is never hindered"); "precedent" for one specific choice.
   - Tag scope with one or two topic words. Related decisions must share a tag, because ADRs are generated per tag.
   - stakes: low for naming and layout, medium for UI, copy and small balance, high for core mechanics, monetisation and art direction.
   - source is the file name, source_ref the heading it came from.

4. Reconcile. propose_rulings returns similar existing rulings for each proposal. If one gives a different answer to the same question, call report_conflict with both ids. If two sources in the repo disagree with each other (for example the brief and the glossary), propose the decision from the more authoritative source and report_conflict against the other file as the artifact. Don't decide conflicts yourself.

5. Draft areas. Propose an areas block for arbiter.config.yaml based on the systems the docs describe: a name, the owner, a mode (enforce for things that are expensive to get wrong, advise otherwise), stakes, and the folders the code for each will probably live in. Show it to me; don't write it anywhere.

6. Gaps. Make sure every open decision is recorded with record_open_question (check list_open_questions to avoid repeats). List them grouped by topic, highest stakes first. Offer to settle up to 5 of them now: for each one I pick, call ask with the question; it will say it's an open question and return needs_person. Ask me, and record my answer and reason with answer, which closes the open question.

7. Report: how many proposals you made, how many were duplicates, how many open questions you recorded, which conflicts you reported, the draft areas block, and the gaps. Tell me to run \`arbiter review\` to confirm, edit or reject the proposals and settle the conflicts.`;
