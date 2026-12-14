import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db.js";
import type { DecisionService, NeedsPerson } from "../src/service.js";
import { parseGlossary } from "../src/docs.js";
import { freshService } from "./helpers.js";

let db: Db;
let service: DecisionService;

beforeEach(async () => {
  if (db) await db.end();
  ({ db, service } = await freshService());
});
afterAll(async () => {
  await db?.end();
});

const AGENT = "agent:claude-code";
const OWNER = "human:S";

const afk = {
  title: "AFK play is never hindered",
  question: "Can a feature slow down or penalise AFK progress?",
  answer: "No. AFK play remains a legitimate route and should never be hindered.",
  why: "Casual players must be able to check in occasionally without falling behind.",
  kind: "rule" as const,
  scope: ["progression"],
  stakes: "high" as const,
  source: "GAME_DESIGN.md",
  source_ref: "purpose-and-design-principles",
  context: {
    options_considered: [
      { option: "Never hinder AFK", chosen: true, reason: "Respects casual players" },
      { option: "Penalise long absences", chosen: false, reason: "Punishes casual play" },
    ],
    constraints: ["Mobile is the priority"],
    consequences: "Active play must be faster through other means, not by slowing AFK.",
  },
};

describe("ids", () => {
  it("are gap-free even when a transaction rolls back", async () => {
    await expect(service.addRuling({ question: "Q one?", answer: "a", why: "because", supersedes: "D-9999" }, OWNER)).rejects.toThrow();
    const r = await service.addRuling({ question: "Q two?", answer: "a", why: "because" }, OWNER);
    expect(r.id).toBe("D-0001");
  });
});

describe("proposals", () => {
  it("are stored with their context, owned by the area owner, and not used as evidence until confirmed", async () => {
    const out = await service.propose({ proposals: [afk] }, AGENT);
    const id = (out.results[0] as { id: string }).id;
    expect(id).toBe("R-001");
    const r = await service.getRuling(id);
    expect(r).toMatchObject({ status: "proposed", decided_by: OWNER, recorded_by: AGENT, title: afk.title, source_ref: afk.source_ref });
    expect(r?.context).toMatchObject({ constraints: ["Mobile is the priority"] });

    const before = await service.ask({ question: afk.question, stakes: "medium" }, AGENT);
    expect(before).toMatchObject({ status: "needs_person", reason: "novel" });
    await service.confirm(id, OWNER);
    const after = await service.ask({ question: afk.question, stakes: "medium" }, AGENT);
    expect(after).toMatchObject({ status: "answered", basis: "rule" });
  });

  it("skips duplicates and proposals the owner already rejected", async () => {
    const first = await service.propose({ proposals: [afk] }, AGENT);
    const again = await service.propose({ proposals: [afk] }, AGENT);
    expect(again.results[0]).toMatchObject({ status: "duplicate", of: (first.results[0] as { id: string }).id });
    await service.reject((first.results[0] as { id: string }).id, OWNER, "Too broad");
    const third = await service.propose({ proposals: [afk] }, AGENT);
    expect(third.results[0]).toMatchObject({ status: "previously_rejected" });
  });

  it("returns similar rulings that give a different answer, so the agent can report a conflict", async () => {
    await service.addRuling({ question: afk.question, answer: "Yes, after 24 hours offline gains slow down.", why: "Encourages check-ins." }, OWNER);
    const out = await service.propose({ proposals: [{ ...afk, kind: "precedent" }] }, AGENT);
    const res = out.results[0] as { status: string; similar: { id: string }[] };
    expect(res.status).toBe("proposed");
    expect(res.similar.map((s) => s.id)).toEqual(["D-0001"]);
  });

  it("can be edited before confirmation, and not after", async () => {
    const out = await service.propose({ proposals: [afk] }, AGENT);
    const id = (out.results[0] as { id: string }).id;
    await service.editProposal(id, { why: "Clearer reason." });
    expect((await service.getRuling(id))?.why).toBe("Clearer reason.");
    await service.confirm(id, OWNER);
    await expect(service.editProposal(id, { why: "x" })).rejects.toThrow(/No proposed ruling/);
  });
});

describe("conflicts", () => {
  async function twoSides() {
    const old = await service.addRuling({ question: "Which currency do bosses pay?", answer: "Bread", why: "Main currency." }, OWNER);
    const out = await service.propose(
      { proposals: [{ title: "Bosses pay Bills", question: "Which currency do bosses pay?", answer: "Bills", why: "Bills reward combat.", source: "GAME_DESIGN.md" }] },
      AGENT,
    );
    const proposed = (out.results[0] as { id: string }).id;
    const c = await service.reportConflict({ ruling_id: proposed, other_id: old.id, description: "The brief says Bills; the old ruling says Bread." }, AGENT);
    return { old: old.id, proposed, c };
  }

  it("go to the area owner's list, with gap-free ids", async () => {
    const { c } = await twoSides();
    expect(c).toMatchObject({ id: "C-001", owner: OWNER, status: "open", reported_by: AGENT });
    expect(await service.listConflicts()).toHaveLength(1);
  });

  it("keep: the winner becomes active and the loser is superseded", async () => {
    const { old, proposed, c } = await twoSides();
    await service.resolveConflict(c.id, { action: "keep", keep: proposed }, OWNER);
    expect((await service.getRuling(proposed))?.status).toBe("active");
    expect((await service.getRuling(old))?.status).toBe("superseded");
    expect(await service.listConflicts()).toHaveLength(0);
  });

  it("keep: a losing proposal is rejected", async () => {
    const { old, proposed, c } = await twoSides();
    await service.resolveConflict(c.id, { action: "keep", keep: old }, OWNER);
    expect((await service.getRuling(proposed))?.status).toBe("rejected");
    expect((await service.getRuling(old))?.status).toBe("active");
  });

  it("overrule: a new ruling replaces both sides", async () => {
    const { old, proposed, c } = await twoSides();
    const done = await service.resolveConflict(c.id, { action: "overrule", answer: "Both, by boss tier", why: "Early bosses pay Bread, later ones Bills." }, OWNER);
    const newId = (done.resolution as { new_ruling: string }).new_ruling;
    expect((await service.getRuling(newId))).toMatchObject({ status: "active", supersedes: proposed });
    expect((await service.getRuling(proposed))?.status).toBe("superseded");
    expect((await service.getRuling(old))?.status).toBe("superseded");
  });

  it("fix_artifact: the ruling stands and the artifact is recorded for fixing", async () => {
    const r = await service.addRuling({ question: "Is Foraging a skill?", answer: "Yes", why: "It trains like other skills." }, OWNER);
    const c = await service.reportConflict({ ruling_id: r.id, artifact: "GLOSSARY.md#foraging", description: "The glossary calls Foraging a minigame." }, AGENT);
    const done = await service.resolveConflict(c.id, { action: "fix_artifact" }, OWNER);
    expect(done).toMatchObject({ status: "resolved", resolution: { artifact_to_fix: "GLOSSARY.md#foraging" } });
    await expect(service.resolveConflict(c.id, { action: "dismiss" }, OWNER)).rejects.toThrow(/already resolved/);
  });

  it("need something to conflict with", async () => {
    const r = await service.addRuling({ question: "Which Q?", answer: "a", why: "because" }, OWNER);
    await expect(service.reportConflict({ ruling_id: r.id, description: "Conflicts with nothing at all." }, AGENT)).rejects.toThrow(/other_id or artifact/);
  });
});

describe("glossary", () => {
  const md = `# Duck Idle RPG

Intro text.

## Language

**Main Duck**:
The player's central character.
_Avoid_: Player character, avatar

**Home Pond**:
The player's main home.

**Prestige**: A separate progression system.
`;

  it("parses bold terms with multi-line definitions", () => {
    expect(parseGlossary(md)).toEqual([
      { term: "Main Duck", definition: "The player's central character.\nAvoid: Player character, avatar" },
      { term: "Home Pond", definition: "The player's main home." },
      { term: "Prestige", definition: "A separate progression system." },
    ]);
  });

  it("imports terms that search can find, and re-imports without duplicating", async () => {
    expect((await service.importGlossary(md)).imported).toBe(3);
    await service.importGlossary(md);
    expect(await service.listTerms()).toHaveLength(3);
    const found = await service.search("Home Pond main home");
    expect(found.terms[0]?.term).toBe("Home Pond");
  });
});

describe("ADR export", () => {
  it("renders a cluster of rulings by scope tag, with options and replaced decisions", async () => {
    const out = await service.propose({ proposals: [afk] }, AGENT);
    const id = (out.results[0] as { id: string }).id;
    await service.confirm(id, OWNER);
    const q = (await service.ask({ question: "How fast should offline progress be?", area: "general" }, AGENT)) as NeedsPerson;
    const first = await service.answer({ escalation_id: q.escalation_id, answer: "Same rate as online", why: "Simplest.", scope: ["progression"] }, OWNER);
    await service.overrule(first.ruling_id, "80% of the online rate", "Active play must stay faster.", OWNER);

    expect(await service.adrTopics()).toEqual([{ scope: "progression", rulings: 2 }]);
    const md = await service.exportAdr({ scope: "progression" });
    expect(md).toContain("# Progression");
    expect(md).toContain("Don't edit this file");
    expect(md).toContain("### AFK play is never hindered (R-001)");
    expect(md).toContain("- Penalise long absences: Punishes casual play");
    expect(md).toContain("- Mobile is the priority");
    expect(md).toContain("**Decision:** 80% of the online rate");
    expect(md).toContain(`Replaces ${first.ruling_id}`);
    expect(md).toContain("## Earlier decisions");
    expect(md).toContain("Same rate as online, because simplest.");
  });

  it("refuses an empty cluster", async () => {
    await expect(service.exportAdr({ scope: "nothing" })).rejects.toThrow(/No active rulings/);
  });
});
