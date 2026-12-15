import express, { type Request, type Response, type NextFunction } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ZodError } from "zod";
import { readFileSync } from "node:fs";
import type { Db } from "./db.js";
import { approvePr } from "./gate.js";
import { metrics } from "./metrics.js";
import { type DecisionService, HttpError } from "./service.js";
import { uncheckedAnswers } from "./spotcheck.js";
import { registerTools, SERVER_INSTRUCTIONS } from "./tools.js";

interface Principal {
  id: string;
  kind: string;
}

type Handler = (req: Request, me: Principal) => Promise<unknown>;

/** The owner's web console: one static page that calls the API below with a person's token. */
const CONSOLE = new URL("./console.html", import.meta.url);

export function createApp(service: DecisionService, db?: Db): express.Express {
  const app = express();
  app.use(express.json({ limit: "1mb" }));

  app.get("/", (_req, res) => res.redirect("/console"));
  app.get("/console", (_req, res) => {
    // Everything the page shows comes from the API; agents write some of it, so the page
    // only ever inserts it as text, and nothing else may run or frame it.
    res.set({
      "content-security-policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    });
    res.type("html").send(readFileSync(CONSOLE, "utf8"));
  });

  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });
  app.get("/v1/public-key", (_req, res) => {
    res.type("text/plain").send(service.publicKey());
  });

  const auth = async (req: Request, res: Response, next: NextFunction) => {
    const token = req.header("authorization")?.replace(/^Bearer\s+/i, "");
    const me = token ? await service.authenticate(token) : null;
    if (!me) {
      res.status(401).json({ error: "Missing or unknown token. Create one with: arbiter token add agent:<name>" });
      return;
    }
    res.locals.me = me;
    next();
  };

  const route = (handler: Handler, opts: { people?: boolean } = {}) =>
    async (req: Request, res: Response) => {
      const me = res.locals.me as Principal;
      try {
        if (opts.people && me.kind === "agent") throw new HttpError(403, "Only people can do this");
        res.json(await handler(req, me));
      } catch (e) {
        sendError(res, e);
      }
    };

  const v1 = express.Router();
  v1.use(auth);
  v1.post("/ask", route((req, me) => service.ask(req.body, me.id)));
  v1.post("/answer", route((req, me) => service.answer(req.body, me.id)));
  v1.post("/log", route((req, me) => service.logDecision(req.body, me.id)));
  v1.post("/check", route((req, me) => service.checkChange(req.body, me.id)));
  v1.post("/verify", route((req) => service.verifyReceipt(String(req.body?.receipt ?? ""))));
  v1.get("/search", route((req) => service.search(String(req.query.q ?? ""))));
  v1.get("/inbox", route((req) => service.inbox(req.query.owner ? String(req.query.owner) : undefined)));
  v1.get("/stats", route(() => service.stats()));
  v1.get("/rulings", route((req) =>
    service.listRulings({
      area: req.query.area ? String(req.query.area) : undefined,
      status: req.query.status ? String(req.query.status) : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    })));
  v1.get("/rulings/:id", route(async (req) => (await service.getRuling(String(req.params.id))) ?? Promise.reject(new HttpError(404, "Not found"))));
  v1.post("/rulings", route((req, me) => service.addRuling(req.body, me.id), { people: true }));
  v1.post("/rulings/:id/confirm", route((req, me) => service.confirm(String(req.params.id), me.id), { people: true }));
  v1.post("/rulings/:id/overrule", route((req, me) =>
    service.overrule(String(req.params.id), req.body?.answer, req.body?.why, me.id, { title: req.body?.title, context: req.body?.context }), { people: true }));
  v1.post("/rulings/:id/retract", route((req, me) => service.retract(String(req.params.id), String(req.body?.why ?? ""), me.id), { people: true }));
  v1.get("/doc-updates", route((_req, me) => service.pendingDocUpdates(me.id)));
  v1.post("/doc-updates/:conflict/done", route((req, me) => service.markDocUpdated(String(req.params.conflict), me.id)));
  v1.get("/open-questions", route((req) => service.listOpenQuestions(req.query.status ? String(req.query.status) : undefined)));
  v1.post("/open-questions", route((req, me) => service.recordOpenQuestion(req.body, me.id)));
  v1.post("/open-questions/:id/close", route((req) =>
    service.closeOpenQuestion(String(req.params.id), { ruling_id: req.body?.ruling_id, dropped: req.body?.dropped }), { people: true }));
  v1.get("/escalations/:id", route((req, me) => service.getAnswer(String(req.params.id), me.id, Number(req.query.wait ?? 0) || 0)));
  v1.post("/escalations/:id/confirm", route((req, me) =>
    service.confirmAnswer(String(req.params.id), me.id, { answer: req.body?.answer, why: req.body?.why }), { people: true }));
  v1.post("/escalations/:id/dismiss", route(async (req) => { await service.dismiss(String(req.params.id)); return { ok: true }; }, { people: true }));
  v1.post("/proposals", route((req, me) => service.propose(req.body, me.id)));
  v1.post("/rulings/:id/reject", route((req, me) => service.reject(String(req.params.id), me.id, req.body?.reason), { people: true }));
  v1.post("/rulings/:id/edit", route((req) => service.editProposal(String(req.params.id), req.body ?? {}), { people: true }));
  v1.get("/conflicts", route((req) => service.listConflicts(req.query.status ? String(req.query.status) : undefined)));
  v1.post("/conflicts", route((req, me) => service.reportConflict(req.body, me.id)));
  v1.post("/conflicts/:id/resolve", route((req, me) => service.resolveConflict(String(req.params.id), req.body, me.id), { people: true }));
  v1.post("/terms/import", route((req) => service.importGlossary(String(req.body?.markdown ?? ""), req.body?.source)));
  v1.get("/terms", route(() => service.listTerms()));
  v1.get("/adr/topics", route(() => service.adrTopics()));
  v1.get("/adr", async (req, res) => {
    try {
      const ids = req.query.ids ? String(req.query.ids).split(",") : undefined;
      const md = await service.exportAdr({ scope: req.query.scope ? String(req.query.scope) : undefined, ids, title: req.query.title ? String(req.query.title) : undefined });
      res.type("text/markdown").send(md);
    } catch (e) {
      sendError(res, e);
    }
  });
  if (db) {
    v1.get("/metrics", route(() => metrics(db)));
    v1.get("/prs", route(async () => (await db.query(
      `SELECT DISTINCT ON (r.repo, r.number) r.repo, r.number, r.head_sha, r.author, r.title, r.url, r.state, r.verdict, r.summary, r.posted_at,
         d.decisions, o.state AS outcome,
         (SELECT a.approved_by FROM pr_approvals a WHERE a.repo = r.repo AND a.number = r.number AND a.head_sha = r.head_sha ORDER BY a.id DESC LIMIT 1) AS approved_by
       FROM pr_reviews r
       LEFT JOIN pr_decisions d ON d.repo = r.repo AND d.number = r.number AND d.head_sha = r.head_sha
       LEFT JOIN pr_outcomes o ON o.repo = r.repo AND o.number = r.number
       ORDER BY r.repo, r.number DESC, r.posted_at DESC
       LIMIT 100`,
    )).rows));
    v1.post("/prs/approve", route((req, me) =>
      approvePr(db, service, String(req.body?.pr ?? ""), me.id, String(req.body?.why ?? ""), {
        decisions: Array.isArray(req.body?.decisions) ? req.body.decisions.map(String) : [],
      }), { people: true }));
    v1.get("/spot-check", route((req) => uncheckedAnswers(db, Math.min(Number(req.query.n ?? 5) || 5, 50)), { people: true }));
  }
  app.use("/v1", v1);

  // MCP over Streamable HTTP, stateless: a fresh server per request, bound to the caller.
  app.post("/mcp", auth, async (req, res) => {
    const me = res.locals.me as Principal;
    const server = new McpServer({ name: "arbiter", version: "0.1.0" }, { instructions: SERVER_INSTRUCTIONS });
    registerTools(server, {
      ask: (i) => service.ask(i as never, me.id),
      answer: (i) => service.answer(i as never, me.id),
      getAnswer: (id, wait) => service.getAnswer(id, me.id, wait ?? 0),
      logDecision: (i) => service.logDecision(i as never, me.id),
      search: (q) => service.search(q),
      verifyReceipt: (r) => service.verifyReceipt(r),
      propose: (i) => service.propose(i as never, me.id),
      reportConflict: (i) => service.reportConflict(i as never, me.id),
      importGlossary: (m, src) => service.importGlossary(m, src),
      listConflicts: () => service.listConflicts(),
      exportAdr: (o) => service.exportAdr(o),
      getRuling: async (id) => (await service.getRuling(id)) ?? { error: `No ruling ${id}` },
      pendingDocUpdates: () => service.pendingDocUpdates(me.id),
      markDocUpdated: (c) => service.markDocUpdated(c, me.id),
      recordOpenQuestion: (i) => service.recordOpenQuestion(i as never, me.id),
      listOpenQuestions: () => service.listOpenQuestions(),
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      if (!res.headersSent) sendError(res, e);
    }
  });
  const notAllowed = (_req: Request, res: Response) => {
    res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
  };
  app.get("/mcp", notAllowed);
  app.delete("/mcp", notAllowed);

  return app;
}

function sendError(res: Response, e: unknown): void {
  if (e instanceof HttpError) {
    res.status(e.status).json({ error: e.message });
  } else if (e instanceof ZodError) {
    res.status(400).json({ error: "Invalid input", issues: e.issues });
  } else {
    console.error(e);
    res.status(500).json({ error: "Internal error" });
  }
}
