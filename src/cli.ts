#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { configPath, configPaths, loadConfig, type Config } from "./config.js";
import { connect, migrate, type Db } from "./db.js";
import { makeEmbedder } from "./embed.js";
import { Ed25519Signer } from "./receipts.js";
import { DecisionService } from "./service.js";
import { createApp } from "./http.js";
import { registerTools, SERVER_INSTRUCTIONS } from "./tools.js";
import { DISCOVERY_PROMPT } from "./discovery.js";
import { review } from "./review.js";
import {
  DEFAULT_TOKEN_FILE, DEFAULT_URL, bypassReason, check, claudeHookBypass, claudeHookOutput, claudeHookUnreachable, commits, filesFromToolCall,
  readToken, receiptsFromMessage, relativePaths, repoRoot, stagedFiles,
} from "./enforce.js";
import { installHooks } from "./install.js";
import { Gate, approvePr, listAlerts, listPrReviews, resolveAlert } from "./gate.js";
import { reviewerFromConfig } from "./reviewer.js";
import { matcherFromConfig } from "./matching.js";
import { GitHubForge } from "./github.js";
import { metrics, renderMetrics } from "./metrics.js";
import { Promotion, drafterFromConfig, renderPromotion } from "./promotion.js";
import { spotCheck } from "./spotcheck.js";
import { DriftCheck, driftFinderFromConfig, renderDriftReport } from "./drift.js";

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
  const service = new DecisionService(
    db, config, makeEmbedder(config.embedder), Ed25519Signer.fromFile(config.service.key_file), matcherFromConfig(config), (l) => console.log(l),
  );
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

/** Like withService, with the database and the PR gate as well. */
function withGate(fn: (x: { service: DecisionService; config: Config; db: Db; gate: () => Gate }) => Promise<unknown>) {
  return async () => {
    const { db, service, config } = await open();
    const gate = () => makeGate(db, service, config);
    try {
      const out = await fn({ service, config, db, gate });
      if (out !== undefined) console.log(typeof out === "string" ? out : JSON.stringify(out, null, 2));
    } finally {
      await db.end();
    }
  };
}

function makeGate(db: Db, service: DecisionService, config: Config): Gate {
  const { app_id, private_key_file, check_name } = config.review;
  if (!app_id) throw new Error("Set review.app_id in arbiter.config.yaml to turn on PR review. See docs/pr-review.md.");
  if (!existsSync(private_key_file)) throw new Error(`The GitHub App's private key isn't at ${private_key_file}. See docs/pr-review.md.`);
  return new Gate(db, service, config, GitHubForge.fromFile(app_id, private_key_file, check_name), (l) => console.log(l), reviewerFromConfig(config));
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
    const app = createApp(service, db);
    app.listen(config.service.port, config.service.host, () => {
      console.log(`Arbiter listening on http://${config.service.host}:${config.service.port} (console at /console, MCP at /mcp, embedder: ${config.embedder})`);
      const path = configPath();
      console.log(path ? `Settings from ${path}` : `No settings file found (looked in ${configPaths().join(", ")}); using defaults.`);
    });
    // One run at a time, so a slow job never overlaps the next.
    const every = (ms: number, job: () => Promise<unknown>) => {
      let busy = false;
      const run = async () => {
        if (busy) return;
        busy = true;
        try {
          await job();
        } catch (e) {
          console.error(`Arbiter: ${(e as Error).message}`);
        } finally {
          busy = false;
        }
      };
      void run();
      setInterval(run, ms);
    };
    // New rulings get other wordings of their question, so agents asking in other words find them.
    every(60_000, async () => {
      const r = await service.paraphrasePending(20);
      if (r.phrasings) console.log(`Arbiter: wrote ${r.phrasings} wording(s) for ${r.rulings} ruling(s)`);
    });
    if (config.review.app_id && config.review.repos.length) {
      const gate = makeGate(db, service, config);
      every(config.review.poll_seconds * 1000, () => gate.poll());
      every(config.review.posture_minutes * 60_000, () => gate.posture());
      console.log(`Reviewing PRs in ${config.review.repos.map((r) => r.name).join(", ")} every ${config.review.poll_seconds}s`);
    }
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
    withService((s, c) => s.answer({ escalation_id: id, answer: o.answer, why: o.why }, me(c, o.by)))(),
  );

program
  .command("confirm <escalation_id>")
  .description("Confirm an answer an agent passed on for you. Give -a or -w to correct it first.")
  .option("-a, --answer <answer>", "the answer, if the agent got it wrong")
  .option("-w, --why <why>", "the reason, if the agent got it wrong")
  .option("--by <human>", "who decided, as human:<name>")
  .action((id: string, o: { answer?: string; why?: string; by?: string }) =>
    withService((s, c) => s.confirmAnswer(id, me(c, o.by), { answer: o.answer, why: o.why }))(),
  );

program
  .command("dismiss <escalation_id>")
  .description("Drop a question in the inbox without answering it, such as a duplicate or a test")
  .action((id: string) => withService(async (s) => { await s.dismiss(id); return `Dismissed ${id}.`; })());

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
  .command("promote")
  .description("Find groups of similar rulings and propose a general rule for each. Proposals wait for you in `arbiter review`")
  .option("--limit <n>", "draft at most n rules this run", (v: string) => Number.parseInt(v, 10))
  .action((o: { limit?: number }) =>
    withGate(async ({ db, service, config }) => renderPromotion(await new Promotion(db, service, config, drafterFromConfig(config)).run({ limit: o.limit })))(),
  );
rulings
  .command("paraphrase")
  .description("Write other wordings of rulings' questions, so agents asking in other words are matched (the server does this in the background)")
  .option("--limit <n>", "at most n rulings this run", (v: string) => Number.parseInt(v, 10), 500)
  .action((o: { limit: number }) =>
    withService(async (s) => {
      const r = await s.paraphrasePending(o.limit, {
        concurrency: 4,
        progress: (done, total) => { if (done % 10 === 0 || done === total) console.log(`${done}/${total} ruling(s)`); },
      });
      return r.rulings ? `Wrote ${r.phrasings} wording(s) for ${r.rulings} ruling(s).` : "Every ruling already has its wordings (or review.model is off).";
    })(),
  );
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
  .description("The POC's numbers against its kill criteria: ask rate by area, overturn rate, reasons, PRs and drift")
  .option("--json", "print the numbers as JSON")
  .action((o: { json?: boolean }) =>
    withGate(async ({ db }) => {
      const m = await metrics(db);
      return o.json ? m : renderMetrics(m);
    })(),
  );

program
  .command("spot-check")
  .description("Check a random sample of the answers Arbiter gave on its own: keep or overturn each")
  .option("-n <count>", "how many to check", (v: string) => Number.parseInt(v, 10), 5)
  .option("--by <human>")
  .action(async (o: { n: number; by?: string }) => {
    const { db, service, config } = await open();
    try {
      await spotCheck(db, service, me(config, o.by), o.n);
    } finally {
      await db.end();
    }
  });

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
      getAnswer: (id, wait) => call("GET", `/v1/escalations/${encodeURIComponent(id)}?wait=${wait ?? 0}`),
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

// --- enforcement: these run in the governed repo and talk to a running service ---

const urlOption = ["--url <url>", "service URL", process.env.ARBITER_URL ?? DEFAULT_URL] as const;
const tokenOption = ["--token-file <file>", "file holding the agent's token (ARBITER_TOKEN wins)", DEFAULT_TOKEN_FILE] as const;

const hook = program.command("hook").description("Hooks that check changes against Arbiter (installed by `hooks install`)");
hook
  .command("claude-code")
  .description("Claude Code PreToolUse hook: blocks edits to Enforce areas until the agent has asked, and commands that skip the checks. Reads the hook input on stdin.")
  .option(...urlOption)
  .option(...tokenOption)
  .action(async (o: { url: string; tokenFile: string }) => {
    const input = JSON.parse((await readInput()) || "{}") as { tool_name?: string; tool_input?: Record<string, unknown>; cwd?: string };
    const project = process.env.CLAUDE_PROJECT_DIR ?? input.cwd ?? process.cwd();
    let root = project;
    try {
      root = repoRoot(project);
    } catch {
      // not a git repo: use the project folder
    }
    const bypass = bypassReason(input.tool_name ?? "", input.tool_input, root);
    if (bypass) {
      console.log(JSON.stringify(claudeHookBypass(bypass)));
      return;
    }
    const files = filesFromToolCall(input.tool_name ?? "", input.tool_input);
    if (!files.length) return;
    const paths = relativePaths(root, files);
    if (!paths.length) return;
    let out: object | null;
    try {
      out = claudeHookOutput(await check(o.url, readToken(o.tokenFile), paths));
    } catch (e) {
      out = claudeHookUnreachable(o.url, e);
    }
    if (out) console.log(JSON.stringify(out));
  });
hook
  .command("commit-msg <message_file>")
  .description("git commit-msg hook: a commit that changes an Enforce area needs an Arbiter-Receipt trailer for that area")
  .option(...urlOption)
  .option(...tokenOption)
  .action(async (file: string, o: { url: string; tokenFile: string }) => {
    const paths = stagedFiles(process.cwd());
    if (!paths.length) return;
    const message = readFileSync(file, "utf8").split("\n").filter((l) => !l.startsWith("#")).join("\n");
    let result;
    try {
      result = await check(o.url, readToken(o.tokenFile), paths, receiptsFromMessage(message));
    } catch (e) {
      console.error(`Arbiter: can't check this commit (${(e as Error).message}).`);
      console.error("Start Arbiter with `docker compose up -d`, or skip the check once with git commit --no-verify.");
      process.exit(1);
    }
    for (const bad of result.invalid_receipts) console.error(`Arbiter: ignored ${bad.receipt}: ${bad.reason}`);
    if (result.verdict === "allow") return;
    console.error(result.message);
    if (result.verdict === "block") {
      console.error("To commit anyway (for example a person's own change), use git commit --no-verify. `arbiter check-receipts` will list it.");
      process.exit(1);
    }
  });

program
  .command("check-receipts [range]")
  .description("List commits that changed Enforce or Advise areas without a receipt: silent decisions. Run it in the governed repo.")
  .option("--max <n>", "without a range, how many recent commits to check", "50")
  .option("--json", "print the full result as JSON")
  .option(...urlOption)
  .option(...tokenOption)
  .action(async (range: string | undefined, o: { max: string; json?: boolean; url: string; tokenFile: string }) => {
    const token = readToken(o.tokenFile);
    const list = commits(process.cwd(), range, Number(o.max));
    const results = [];
    for (const c of list) {
      if (!c.files.length) continue;
      const r = await check(o.url, token, c.files, c.receipts);
      results.push({ sha: c.sha, subject: c.subject, verdict: r.verdict, areas: r.areas.filter((a) => a.verdict !== "allow"), invalid_receipts: r.invalid_receipts });
    }
    const silent = results.filter((r) => r.verdict !== "allow");
    if (o.json) {
      console.log(JSON.stringify({ checked: results.length, silent }, null, 2));
    } else {
      for (const r of silent) {
        console.log(`${r.verdict === "block" ? "SILENT" : "note  "} ${r.sha.slice(0, 12)} ${r.subject}`);
        for (const a of r.areas) console.log(`         ${a.area} (${a.mode}): ${a.paths.join(", ")}`);
        for (const b of r.invalid_receipts) console.log(`         bad receipt ${b.receipt}: ${b.reason}`);
      }
      const blocked = silent.filter((r) => r.verdict === "block").length;
      console.log(`Checked ${results.length} commit(s): ${blocked} silent decision(s) in Enforce areas, ${silent.length - blocked} in Advise areas.`);
    }
    if (silent.some((r) => r.verdict === "block")) process.exitCode = 1;
  });

const hooks = program.command("hooks").description("Set up enforcement in a governed repo");
hooks
  .command("install")
  .description("Install the git commit-msg hook and the Claude Code hook in a repo. Run it from the Arbiter repo after npm run build.")
  .requiredOption("--repo <path>", "the governed repo, for example ~/github/duck-idle-rpg")
  .option(...urlOption)
  .option(...tokenOption)
  .option("--force", "replace an existing commit-msg hook that isn't Arbiter's")
  .action((o: { repo: string; url: string; tokenFile: string; force?: boolean }) => {
    const here = fileURLToPath(import.meta.url);
    const cli = here.endsWith(".ts") ? resolve(dirname(here), "..", "dist", "cli.js") : here;
    if (!existsSync(cli)) throw new Error(`Build the CLI first (npm run build): ${cli} is missing.`);
    const tokenFile = resolve(o.tokenFile);
    for (const line of installHooks({ repo: resolve(o.repo), cli, url: o.url, tokenFile, force: o.force })) console.log(line);
    if (!existsSync(tokenFile)) {
      const t = process.env.ARBITER_TOKEN?.trim();
      if (t) {
        mkdirSync(dirname(tokenFile), { recursive: true, mode: 0o700 });
        writeFileSync(tokenFile, `${t}\n`, { mode: 0o600 });
        console.log(`Saved ARBITER_TOKEN to ${tokenFile} (readable by you only).`);
      } else {
        console.log(`Next: put Claude Code's agent token in ${tokenFile}, or rerun with ARBITER_TOKEN set.`);
      }
    }
  });

// --- PR review (ADR 0002) ---------------------------------------------------

const prs = program.command("prs").description("PRs Arbiter is reviewing in the governed repos");
prs
  .command("list")
  .description("The latest verdict for each PR Arbiter has judged")
  .action(withGate(({ db }) => listPrReviews(db)));
prs
  .command("check")
  .description("Judge every open PR now and post the check (the service also does this on a timer)")
  .action(withGate(({ gate }) => gate().poll()));
prs
  .command("approve <pr>")
  .description("Approve a PR (owner/repo#number) at the commit Arbiter last judged. A new push needs a new approval.")
  .requiredOption("-w, --why <why>", "why you approve it")
  .option("-d, --decision <text>", "a decision the PR makes, recorded as a ruling (repeat for each)", (v: string, a: string[]) => [...a, v], [] as string[])
  .option("--break-glass", "emergency: pass the check whatever it changes. Recorded and raised as an alert to review")
  .option("--by <human>", "who approves, as human:<name>")
  .action((ref: string, o: { why: string; decision: string[]; breakGlass?: boolean; by?: string }) =>
    withGate(async ({ db, service, config }) => {
      const r = await approvePr(db, service, ref, me(config, o.by), o.why, { decisions: o.decision, breakGlass: o.breakGlass });
      return `Approved ${r.repo}#${r.number} at ${r.head_sha.slice(0, 12)}${r.rulings.length ? `, recorded ${r.rulings.join(", ")}` : ""}. ` +
        "The check updates on the next poll, or run `arbiter prs check`.";
    })(),
  );

program
  .command("drift")
  .description("Check the governed repos' docs against active rulings. Each contradiction goes to the inbox as a conflict. Re-runs only read files that changed, or whose rulings changed")
  .option("--repo <owner/name>", "only this repo")
  .option("--limit <n>", "check at most n files; the rest wait for the next run", (v: string) => Number.parseInt(v, 10))
  .option("--path <glob>", "only files matching this glob (repeat for more)", (v: string, a: string[]) => [...a, v], [] as string[])
  .option("--all", "re-check every file, even unchanged ones")
  .action((o: { repo?: string; limit?: number; path: string[]; all?: boolean }) =>
    withGate(async ({ db, service, config }) => {
      const { app_id, private_key_file, check_name } = config.review;
      if (!app_id) throw new Error("Set review.app_id in your settings: the drift check reads the repos as the Arbiter GitHub App. See docs/pr-review.md.");
      if (!existsSync(private_key_file)) throw new Error(`The GitHub App's private key isn't at ${private_key_file}. See docs/pr-review.md.`);
      const finder = driftFinderFromConfig(config);
      const reader = GitHubForge.fromFile(app_id, private_key_file, check_name);
      const check = new DriftCheck(db, service, config, reader, finder, config.review.model.model, (l) => console.log(l), makeEmbedder(config.embedder));
      const reports = await check.run({ repo: o.repo, limit: o.limit, only: o.path, all: o.all });
      return reports.map(renderDriftReport).join("\n\n");
    })(),
  );

program
  .command("posture")
  .description("Check the gate is in place on each governed repo: the ruleset, the pinned check, and nothing merged without a pass")
  .action(withGate(({ gate }) => gate().posture()));

const alerts = program.command("alerts").description("Problems with the gate: protection missing, or changes that got past it");
alerts
  .command("list", { isDefault: true })
  .option("--all", "include resolved alerts")
  .action((o: { all?: boolean }) => withGate(({ db }) => listAlerts(db, o.all))());
alerts
  .command("resolve <id>")
  .option("--by <human>")
  .action((id: string, o: { by?: string }) => withGate(async ({ db, config }) => {
    await resolveAlert(db, Number(id), me(config, o.by));
    return `Resolved alert ${id}.`;
  })());

program.parseAsync().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
