#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { Command } from "commander";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig, type Config } from "./config.js";
import { connect, migrate, type Db } from "./db.js";
import { makeEmbedder } from "./embed.js";
import { Ed25519Signer } from "./receipts.js";
import { DecisionService } from "./service.js";
import { createApp } from "./http.js";
import { registerTools, SERVER_INSTRUCTIONS } from "./tools.js";
import { DISCOVERY_PROMPT } from "./discovery.js";
import { review } from "./review.js";

async function readInput(file?: string): Promise<string> {
  if (file && file !== "-") return readFileSync(file, "utf8");
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

// Load .env when present, so local runs pick up DATABASE_URL without exporting it.
if (existsSync(".env")) process.loadEnvFile(".env");

const program = new Command();
program.name("arbiter").description("Learns a team's decisions and answers agents' questions from past rulings.");

async function open(): Promise<{ config: Config; db: Db; service: DecisionService }> {
  const config = loadConfig();
  const db = connect(config.service.database_url);
  const service = new DecisionService(db, config, makeEmbedder(config.embedder), Ed25519Signer.fromFile(config.service.key_file));
  return { config, db, service };
}

/** Runs a command against the local database, acting as a person (the CLI is the owner's console). */
function withService(fn: (s: DecisionService, config: Config) => Promise<unknown>) {
  return async () => {
    const { db, service, config } = await open();
    try {
      const out = await fn(service, config);
      if (out !== undefined) console.log(typeof out === "string" ? out : JSON.stringify(out, null, 2));
    } finally {
      await db.end();
    }
  };
}

function me(config: Config, by?: string): string {
  return by ?? process.env.ARBITER_USER ?? config.default_area.owner;
}

program
  .command("migrate")
  .description("Create or update the database schema")
  .action(async () => {
    const { db } = await open();
    const applied = await migrate(db);
    console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Schema is up to date.");
    await db.end();
  });

program
  .command("serve")
  .description("Run the decision service (HTTP API and MCP endpoint)")
  .action(async () => {
    const { config, db, service } = await open();
    await migrate(db);
    const app = createApp(service);
    app.listen(config.service.port, config.service.host, () => {
      console.log(`Arbiter listening on http://${config.service.host}:${config.service.port} (MCP at /mcp, embedder: ${config.embedder})`);
    });
  });

const token = program.command("token").description("Manage access tokens");
token
  .command("add <id>")
  .description("Create a token for an agent (agent:claude-code), a person (human:S) or an admin. Replaces any existing token for that id.")
  .action((id: string) =>
    withService(async (s) => {
      const kind = id.split(":")[0] as "agent" | "human" | "admin";
      const t = await s.addPrincipal(id, kind);
      return `Token for ${id} (shown once, keep it secret):\n${t}`;
    })(),
  );

program
  .command("inbox")
  .description("List questions waiting for a person")
  .option("--owner <owner>")
  .action((o: { owner?: string }) => withService((s) => s.inbox(o.owner))());

program
  .command("answer <escalation_id>")
  .description("Answer a question in the inbox")
  .requiredOption("-a, --answer <answer>")
  .requiredOption("-w, --why <why>")
  .option("--by <human>", "who decided, as human:<name>")
  .action((id: string, o: { answer: string; why: string; by?: string }) =>
    withService((s, c) => s.answer({ escalation_id: id, answer: o.answer, why: o.why, decided_by: me(c, o.by) }, me(c, o.by)))(),
  );

const rulings = program.command("rulings").description("Read and change rulings");
rulings
  .command("list")
  .option("--area <area>")
  .option("--status <status>", "proposed, active, superseded or expired")
  .option("--limit <n>", "how many", "50")
  .action((o: { area?: string; status?: string; limit: string }) =>
    withService((s) => s.listRulings({ area: o.area, status: o.status, limit: Number(o.limit) }))(),
  );
rulings
  .command("add")
  .description("Record a ruling directly")
  .requiredOption("-q, --question <question>")
  .requiredOption("-a, --answer <answer>")
  .requiredOption("-w, --why <why>")
  .option("--rule", "record it as an approved rule rather than a single precedent")
  .option("--area <area>")
  .option("--options <list>", "comma-separated options")
  .option("--stakes <stakes>")
  .option("--by <human>")
  .action((o: { question: string; answer: string; why: string; rule?: boolean; area?: string; options?: string; stakes?: string; by?: string }) =>
    withService((s, c) =>
      s.addRuling(
        {
          question: o.question, answer: o.answer, why: o.why, kind: o.rule ? "rule" : "precedent", area: o.area,
          options: o.options ? o.options.split(",").map((x) => x.trim()) : [], stakes: o.stakes as never, decided_by: me(c, o.by),
        },
        me(c, o.by),
      ),
    )(),
  );
rulings
  .command("confirm <id>")
  .description("Confirm a proposed ruling or a model answer")
  .option("--by <human>")
  .action((id: string, o: { by?: string }) => withService((s, c) => s.confirm(id, me(c, o.by)))());
rulings
  .command("overrule <id>")
  .description("Replace a ruling with a new answer. A rule stays a rule, and its title, tags and constraints carry over.")
  .requiredOption("-a, --answer <answer>")
  .requiredOption("-w, --why <why>")
  .option("--title <title>", "a new title")
  .option("--by <human>")
  .action((id: string, o: { answer: string; why: string; title?: string; by?: string }) =>
    withService((s, c) => s.overrule(id, o.answer, o.why, me(c, o.by), { title: o.title }))());
rulings
  .command("retract <id>")
  .description("Withdraw an active ruling without replacing it, such as a test ruling. Kept as expired; model answers built on it are withdrawn too.")
  .requiredOption("-w, --why <why>")
  .option("--by <human>")
  .action((id: string, o: { why: string; by?: string }) => withService((s, c) => s.retract(id, o.why, me(c, o.by)))());
rulings
  .command("show <id>")
  .action((id: string) => withService(async (s) => (await s.getRuling(id)) ?? `No ruling ${id}`)());

const openQs = program.command("open").description("Questions the team has deliberately left undecided");
openQs
  .command("list")
  .option("--status <status>", "open, decided or dropped", "open")
  .action((o: { status: string }) => withService((s) => s.listOpenQuestions(o.status))());
openQs
  .command("add <question>")
  .option("-n, --notes <notes>", "what's been considered so far")
  .option("--area <area>")
  .option("--by <human>")
  .action((question: string, o: { notes?: string; area?: string; by?: string }) =>
    withService((s, c) => s.recordOpenQuestion({ question, notes: o.notes, area: o.area }, me(c, o.by)))());
openQs
  .command("close <id>")
  .description("Close an open question: decided by a ruling, or dropped")
  .option("--ruling <id>", "the ruling that decided it")
  .option("--drop", "it no longer needs deciding")
  .action((id: string, o: { ruling?: string; drop?: boolean }) =>
    withService((s) => s.closeOpenQuestion(id, { ruling_id: o.ruling, dropped: o.drop }))());

program
  .command("doc-updates")
  .description("Docs and code that must change to match settled conflicts")
  .action(() => withService((s) => s.pendingDocUpdates())());

rulings
  .command("reject <id>")
  .description("Turn down a proposed ruling")
  .option("-w, --why <reason>")
  .option("--by <human>")
  .action((id: string, o: { why?: string; by?: string }) => withService((s, c) => s.reject(id, me(c, o.by), o.why))());

program
  .command("review")
  .description("Go through open conflicts and proposed rulings one by one: confirm, edit, reject or settle")
  .option("--by <human>")
  .action(async (o: { by?: string }) => {
    const { db, service, config } = await open();
    try {
      await review(service, me(config, o.by));
    } finally {
      await db.end();
    }
  });

const conflicts = program.command("conflicts").description("Disagreements between rulings, docs and code");
conflicts
  .command("list")
  .option("--status <status>", "open, resolved or dismissed", "open")
  .action((o: { status: string }) => withService((s) => s.listConflicts(o.status))());
conflicts
  .command("resolve <id>")
  .description("Settle a conflict")
  .requiredOption("--action <action>", "keep, overrule, fix_artifact, reject_and_fix or dismiss")
  .option("--keep <ruling>", "for keep: the ruling that wins")
  .option("-a, --answer <answer>", "for overrule")
  .option("-w, --why <why>", "for overrule; a note otherwise")
  .option("--by <human>")
  .action((id: string, o: { action: string; keep?: string; answer?: string; why?: string; by?: string }) =>
    withService((s, c) => s.resolveConflict(id, { action: o.action as never, keep: o.keep, answer: o.answer, why: o.why }, me(c, o.by)))(),
  );

const terms = program.command("terms").description("Defined terms from the glossary");
terms
  .command("import [file]")
  .description("Import a glossary from a file, or from stdin when the file is - or left out")
  .option("--source <name>", "name to record as the source", "GLOSSARY.md")
  .action((file: string | undefined, o: { source: string }) =>
    withService(async (s) => s.importGlossary(await readInput(file), o.source))(),
  );
terms.command("list").action(() => withService((s) => s.listTerms())());

const adr = program.command("adr").description("ADRs generated from rulings");
adr.command("topics").description("Scope tags with active rulings: each can become an ADR").action(() => withService((s) => s.adrTopics())());
adr
  .command("export")
  .description("Print an ADR for a scope tag or a list of rulings")
  .option("--scope <tag>")
  .option("--ids <list>", "comma-separated ruling ids")
  .option("--title <title>")
  .action((o: { scope?: string; ids?: string; title?: string }) =>
    withService((s) => s.exportAdr({ scope: o.scope, ids: o.ids?.split(",").map((x) => x.trim()), title: o.title }))(),
  );

program
  .command("discovery-prompt")
  .description("Print the discovery scan instructions to paste into an agent")
  .action(() => console.log(DISCOVERY_PROMPT));

program
  .command("search <query>")
  .action((q: string) => withService((s) => s.search(q))());

program
  .command("stats")
  .description("Ask rate and ledger counts")
  .action(() => withService((s) => s.stats())());

program
  .command("verify <receipt>")
  .action((r: string) => withService((s) => s.verifyReceipt(r))());

program
  .command("reindex")
  .description("Recompute all embeddings, for example after changing the embedder")
  .action(() => withService(async (s) => `Reindexed ${await s.reindex()} rows.`)());

program
  .command("mcp-stdio")
  .description("Run an MCP server over stdio that forwards to a running Arbiter service. Needs ARBITER_TOKEN.")
  .option("--url <url>", "service URL", process.env.ARBITER_URL ?? "http://127.0.0.1:7300")
  .action(async (o: { url: string }) => {
    const tokenValue = process.env.ARBITER_TOKEN;
    if (!tokenValue) {
      console.error("Set ARBITER_TOKEN to this agent's token.");
      process.exit(1);
    }
    const call = async (method: "GET" | "POST", path: string, body?: unknown) => {
      const res = await fetch(`${o.url}${path}`, {
        method,
        headers: { authorization: `Bearer ${tokenValue}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`Arbiter ${res.status}: ${text}`);
      return res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text;
    };
    const qs = (o: Record<string, string | undefined>) =>
      new URLSearchParams(Object.entries(o).filter((e): e is [string, string] => e[1] !== undefined)).toString();
    const server = new McpServer({ name: "arbiter", version: "0.1.0" }, { instructions: SERVER_INSTRUCTIONS });
    registerTools(server, {
      ask: (i) => call("POST", "/v1/ask", i),
      answer: (i) => call("POST", "/v1/answer", i),
      logDecision: (i) => call("POST", "/v1/log", i),
      search: (q) => call("GET", `/v1/search?q=${encodeURIComponent(q)}`),
      verifyReceipt: (r) => call("POST", "/v1/verify", { receipt: r }),
      propose: (i) => call("POST", "/v1/proposals", i),
      reportConflict: (i) => call("POST", "/v1/conflicts", i),
      importGlossary: (markdown, source) => call("POST", "/v1/terms/import", { markdown, source }),
      listConflicts: () => call("GET", "/v1/conflicts"),
      exportAdr: (a) => call("GET", `/v1/adr?${qs({ scope: a.scope, ids: a.ids?.join(","), title: a.title })}`),
      getRuling: (id) => call("GET", `/v1/rulings/${encodeURIComponent(id)}`),
      pendingDocUpdates: () => call("GET", "/v1/doc-updates"),
      markDocUpdated: (c) => call("POST", `/v1/doc-updates/${encodeURIComponent(c)}/done`, {}),
      recordOpenQuestion: (i) => call("POST", "/v1/open-questions", i),
      listOpenQuestions: () => call("GET", "/v1/open-questions"),
    });
    await server.connect(new StdioServerTransport());
  });

program.parseAsync().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
