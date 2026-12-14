import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import type { DecisionService, Ruling, Conflict } from "./service.js";

class EndOfInput extends Error {}

const STAKES_ORDER: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };

/**
 * The owner's review: answers agents passed on first, then questions waiting
 * for an answer (agents may be waiting on both), then open conflicts, then
 * proposals, highest stakes first.
 */
export async function review(service: DecisionService, by: string): Promise<void> {
  // Read lines through an iterator so answers typed (or piped) ahead of a prompt aren't lost.
  const rl = createInterface({ input: stdin, output: stdout, terminal: stdin.isTTY });
  const lines = rl[Symbol.asyncIterator]();
  const ask = async (q: string) => {
    stdout.write(q);
    const next = await lines.next();
    if (next.done) throw new EndOfInput();
    return String(next.value).trim();
  };
  const done = { answers: 0, answered: 0, dismissed: 0, confirmed: 0, edited: 0, rejected: 0, settled: 0, skipped: 0 };
  try {
    const relayed = (await service.inbox()).filter((e) => (e as { status: string }).status === "relayed") as {
      id: string; question: string; relayed_answer: string; relayed_why: string; relayed_by: string; area: string;
    }[];
    if (relayed.length) console.log(`\n${relayed.length} answer(s) passed on by agents, waiting for you to confirm.\n`);
    for (const e of relayed) {
      console.log(`${e.id} (${e.area}), passed on by ${e.relayed_by}\n  Q: ${e.question}\n  Answer: ${e.relayed_answer}\n  Why: ${e.relayed_why}`);
      for (;;) {
        const a = (await ask("[c]onfirm  [e]dit  [d]ismiss  [s]kip  [q]uit > ")).toLowerCase();
        if (a === "c") {
          await service.confirmAnswer(e.id, by);
          done.answers++;
        } else if (a === "e") {
          const answer = await ask(`Answer [${e.relayed_answer}]: `);
          const why = await ask(`Why [${e.relayed_why}]: `);
          await service.confirmAnswer(e.id, by, { answer: answer || undefined, why: why || undefined });
          done.answers++;
        } else if (a === "d") {
          await service.dismiss(e.id);
          done.dismissed++;
        } else if (a === "s") {
          done.skipped++;
        } else if (a === "q") {
          return;
        } else {
          continue;
        }
        break;
      }
      console.log("");
    }

    const open = (await service.inbox()).filter((e) => (e as { status: string }).status === "open") as {
      id: string; question: string; options: string[]; area: string; asked_by: string; task: string | null; stakes: string; split?: unknown;
    }[];
    if (open.length) console.log(`\n${open.length} question(s) waiting for your answer.\n`);
    for (const e of open) {
      console.log(`${e.id} (${e.area}, ${e.stakes} stakes), asked by ${e.asked_by}${e.task ? ` for "${e.task}"` : ""}\n  Q: ${e.question}`);
      e.options.forEach((o, i) => console.log(`    ${i + 1}. ${o}`));
      for (;;) {
        const a = (await ask("[a]nswer  [d]ismiss  [s]kip  [q]uit > ")).toLowerCase();
        if (a === "a") {
          let answer = await ask(e.options.length ? "Answer (or option number): " : "Answer: ");
          const n = Number(answer);
          if (Number.isInteger(n) && n >= 1 && n <= e.options.length) answer = e.options[n - 1]!;
          if (!answer) continue;
          const why = await ask("Why (this is what lets Arbiter answer similar questions later): ");
          if (why.length < 3) {
            console.log("A reason is needed.");
            continue;
          }
          await service.answer({ escalation_id: e.id, answer, why }, by);
          done.answered++;
        } else if (a === "d") {
          await service.dismiss(e.id);
          done.dismissed++;
        } else if (a === "s") {
          done.skipped++;
        } else if (a === "q") {
          return;
        } else {
          continue;
        }
        break;
      }
      console.log("");
    }

    const conflicts = await service.listConflicts("open");
    const proposals = (await service.listRulings({ status: "proposed", limit: 1000 })).sort(
      (a, b) => (STAKES_ORDER[a.stakes] ?? 9) - (STAKES_ORDER[b.stakes] ?? 9) || a.id.localeCompare(b.id),
    );
    console.log(`\n${conflicts.length} open conflict(s), ${proposals.length} proposed ruling(s). Answer each, or q to stop; you can carry on later.\n`);

    for (const c of conflicts) {
      const action = await reviewConflict(service, c, ask, by);
      if (action === "quit") return;
      if (action === "skip") done.skipped++;
      else done.settled++;
    }

    for (const r of proposals) {
      const current = await service.getRuling(r.id);
      if (current?.status !== "proposed") continue; // settled by a conflict above
      show(current);
      for (;;) {
        const a = (await ask("[c]onfirm  [e]dit  [r]eject  [s]kip  [q]uit > ")).toLowerCase();
        if (a === "c") {
          await service.confirm(r.id, by);
          done.confirmed++;
        } else if (a === "e") {
          const title = await ask(`Title [${current.title ?? ""}]: `);
          const answer = await ask(`Answer [${current.answer}]: `);
          const why = await ask(`Why [${current.why ?? ""}]: `);
          await service.editProposal(r.id, { title: title || undefined, answer: answer || undefined, why: why || undefined });
          await service.confirm(r.id, by);
          done.edited++;
          console.log(`Edited and confirmed ${r.id}.`);
        } else if (a === "r") {
          const why = await ask("Reason (optional): ");
          await service.reject(r.id, by, why || undefined);
          done.rejected++;
        } else if (a === "s") {
          done.skipped++;
        } else if (a === "q") {
          return;
        } else {
          continue;
        }
        break;
      }
      console.log("");
    }
  } catch (e) {
    if (!(e instanceof EndOfInput)) throw e;
  } finally {
    rl.close();
    console.log(
      `\nDone for now: ${done.answered} question(s) answered, ${done.answers} answer(s) confirmed, ${done.dismissed} dismissed, ${done.settled} conflict(s) settled, ${done.confirmed} confirmed, ${done.edited} edited, ${done.rejected} rejected, ${done.skipped} skipped.`,
    );
  }
}

async function reviewConflict(
  service: DecisionService,
  c: Conflict,
  ask: (q: string) => Promise<string>,
  by: string,
): Promise<"settled" | "skip" | "quit"> {
  const a = await service.getRuling(c.ruling_id);
  const b = c.other_id ? await service.getRuling(c.other_id) : null;
  console.log(`── Conflict ${c.id} ──────────────────────────`);
  console.log(c.description);
  if (a) console.log(`\n  [1] ${a.id} (${a.status}): ${a.answer}${a.why ? `\n      why: ${a.why}` : ""}`);
  if (b) console.log(`  [2] ${b.id} (${b.status}): ${b.answer}${b.why ? `\n      why: ${b.why}` : ""}`);
  if (c.artifact) console.log(`\n  Conflicts with: ${c.artifact}`);
  const choices = b
    ? "[1] keep first  [2] keep second  [e]dit one  [o]verrule both  [d]ismiss (both stand)  [s]kip  [q]uit > "
    : "[f]ix the doc (ruling stands)  [r]eject the ruling and fix the doc  [e]dit the ruling  [o]verrule  [d]ismiss  [s]kip  [q]uit > ";
  for (;;) {
    const x = (await ask(choices)).toLowerCase();
    if (x === "q") return "quit";
    if (x === "s") return "skip";
    if (b && (x === "1" || x === "2")) {
      await service.resolveConflict(c.id, { action: "keep", keep: x === "1" ? a!.id : b.id }, by);
    } else if (!b && x === "f") {
      const note = await ask("Note on what to change (optional): ");
      await service.resolveConflict(c.id, { action: "fix_artifact", why: note || undefined }, by);
      console.log(`Recorded. ${c.artifact} needs updating to match ${c.ruling_id}.`);
    } else if (!b && x === "r") {
      const note = await ask("What the doc should say instead, or why it's wrong (optional): ");
      await service.resolveConflict(c.id, { action: "reject_and_fix", why: note || undefined }, by);
      console.log(`Recorded. ${c.ruling_id} is withdrawn and ${c.artifact} needs fixing.`);
    } else if (x === "e") {
      const which = b ? (await ask("Edit which, 1 or 2? ")) : "1";
      const target = which === "2" ? b : a;
      if (!target) continue;
      if (target.status !== "proposed") {
        console.log(`${target.id} is ${target.status}; active rulings change by overruling (o), not editing.`);
        continue;
      }
      const title = await ask(`Title [${target.title ?? ""}]: `);
      const answer = await ask(`Answer [${target.answer}]: `);
      const why = await ask(`Why [${target.why ?? ""}]: `);
      await service.editProposal(target.id, { title: title || undefined, answer: answer || undefined, why: why || undefined });
      console.log(`Edited ${target.id}. Now settle the conflict, or dismiss it if both can stand.`);
      continue;
    } else if (x === "o") {
      const answer = await ask("New answer: ");
      const why = await ask("Why: ");
      if (!answer || why.length < 3) {
        console.log("An overrule needs an answer and a reason.");
        continue;
      }
      await service.resolveConflict(c.id, { action: "overrule", answer, why }, by);
    } else if (x === "d") {
      const why = await ask("Why it isn't a conflict (optional): ");
      await service.resolveConflict(c.id, { action: "dismiss", why: why || undefined }, by);
    } else {
      continue;
    }
    console.log("");
    return "settled";
  }
}

function show(r: Ruling): void {
  const ctx = r.context as { options_considered?: { option: string; chosen?: boolean; reason?: string }[]; constraints?: string[] };
  console.log(`── ${r.id} · ${r.kind} · ${r.area ?? ""} · ${r.stakes} stakes ──────────────`);
  if (r.title) console.log(r.title);
  console.log(`  Q: ${r.question}`);
  console.log(`  A: ${r.answer}`);
  if (r.why) console.log(`  Why: ${r.why}`);
  if (ctx?.options_considered?.length) {
    console.log(`  Options: ${ctx.options_considered.map((o) => `${o.option}${o.chosen ? " ✓" : ""}`).join(", ")}`);
  }
  if (ctx?.constraints?.length) console.log(`  Rests on: ${ctx.constraints.join("; ")}`);
  if (r.scope.length) console.log(`  Tags: ${r.scope.join(", ")}`);
  if (r.source) console.log(`  From: ${r.source}${r.source_ref ? `#${r.source_ref.replace(/^#/, "")}` : ""}`);
}
