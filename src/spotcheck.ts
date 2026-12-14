import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import type { Db } from "./db.js";
import { DECIDER, type DecisionService } from "./service.js";

// Spot checks: a person reviews a random sample of the answers Arbiter gave on
// its own. Keeping one makes it precedent; overturning one replaces it and
// counts against the overturn rate, a kill criterion (docs/plan.md).

export interface UncheckedAnswer {
  id: string;
  area: string | null;
  stakes: string;
  question: string;
  options: string[];
  answer: string;
  why: string | null;
  confidence: number | null;
  created_at: string;
}

/** Answers Arbiter gave that no person has checked yet, in random order. */
export async function uncheckedAnswers(db: Db, limit: number): Promise<UncheckedAnswer[]> {
  const r = await db.query<UncheckedAnswer>(
    `SELECT id, area, stakes, question, options, answer, why, confidence, created_at FROM rulings
     WHERE decided_by = $1 AND status = 'active' AND (outcome IS NULL OR NOT (outcome ? 'result'))
     ORDER BY random() LIMIT $2`,
    [DECIDER, limit],
  );
  return r.rows;
}

class EndOfInput extends Error {}

export async function spotCheck(db: Db, service: DecisionService, by: string, n: number): Promise<void> {
  const sample = await uncheckedAnswers(db, n);
  if (!sample.length) {
    console.log("Nothing to check: every answer Arbiter gave on its own has been checked.");
    return;
  }
  const rl = createInterface({ input: stdin, output: stdout, terminal: stdin.isTTY });
  const lines = rl[Symbol.asyncIterator]();
  const ask = async (q: string) => {
    stdout.write(q);
    const next = await lines.next();
    if (next.done) throw new EndOfInput();
    return String(next.value).trim();
  };
  const done = { kept: 0, overturned: 0, skipped: 0 };
  console.log(`\nSpot check: ${sample.length} answer(s) Arbiter gave without asking you. Would you have answered the same?\n`);
  try {
    for (const a of sample) {
      console.log(`── ${a.id} (${a.area ?? "no area"}, ${a.stakes} stakes, confidence ${a.confidence === null ? "n/a" : a.confidence.toFixed(2)}) ──`);
      console.log(`  Q: ${a.question}`);
      if (a.options.length) a.options.forEach((o, i) => console.log(`    ${i + 1}. ${o}`));
      console.log(`  Arbiter answered: ${a.answer}`);
      if (a.why) console.log(`  Because: ${a.why}`);
      for (;;) {
        const x = (await ask("[k]eep  [o]verturn  [s]kip  [q]uit > ")).toLowerCase();
        if (x === "k") {
          await service.confirm(a.id, by);
          done.kept++;
        } else if (x === "o") {
          let answer = await ask(a.options.length ? "Your answer (or option number): " : "Your answer: ");
          const n = Number(answer);
          if (Number.isInteger(n) && n >= 1 && n <= a.options.length) answer = a.options[n - 1]!;
          const why = await ask("Why (this is what lets Arbiter do better next time): ");
          try {
            const next = await service.overrule(a.id, answer, why, by);
            console.log(`Overturned. ${next.id} replaces ${a.id}.`);
            done.overturned++;
          } catch (e) {
            console.log(`Not recorded: ${(e as Error).message}`);
            continue;
          }
        } else if (x === "s") {
          done.skipped++;
        } else if (x === "q") {
          return;
        } else {
          continue;
        }
        break;
      }
      console.log();
    }
  } catch (e) {
    if (!(e instanceof EndOfInput)) throw e;
  } finally {
    rl.close();
    console.log(`Done: ${done.kept} kept, ${done.overturned} overturned, ${done.skipped} skipped. \`arbiter stats\` shows the overturn rate.`);
  }
}
