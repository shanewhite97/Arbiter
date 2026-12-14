import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { askInput, answerInput, logInput, proposeInput, conflictInput, openQuestionInput } from "./service.js";
import { DISCOVERY_PROMPT } from "./discovery.js";
import { z } from "zod";

/**
 * The calls an agent can make. Both the HTTP MCP endpoint and the stdio
 * bridge register these, so the tool descriptions live in one place.
 */
export interface AgentApi {
  ask(input: unknown): Promise<unknown>;
  answer(input: unknown): Promise<unknown>;
  getAnswer(escalationId: string, waitSeconds?: number): Promise<unknown>;
  logDecision(input: unknown): Promise<unknown>;
  search(query: string): Promise<unknown>;
  verifyReceipt(receipt: string): Promise<unknown>;
  propose(input: unknown): Promise<unknown>;
  reportConflict(input: unknown): Promise<unknown>;
  importGlossary(markdown: string, source?: string): Promise<unknown>;
  listConflicts(): Promise<unknown>;
  exportAdr(opts: { scope?: string; ids?: string[]; title?: string }): Promise<string>;
  getRuling(id: string): Promise<unknown>;
  pendingDocUpdates(): Promise<unknown>;
  markDocUpdated(conflictId: string): Promise<unknown>;
  recordOpenQuestion(input: unknown): Promise<unknown>;
  listOpenQuestions(): Promise<unknown>;
}

export const SERVER_INSTRUCTIONS = `Arbiter holds this project's past decisions and answers questions from them.
Before you make a choice a person might care about (naming, structure, UI, copy, art, balance, behaviour, dependencies), call ask. Pass the files the choice affects as paths: they decide the area, and the receipt only covers that area.
If ask returns status "answered", follow the answer and keep the receipt.
If it returns "needs_person", stop and ask the person in the chat. Only the person can give their answer: they answer in Arbiter, or tell you and you pass it on with answer for them to confirm. Then call get_answer (it can wait) for the answer and receipt. Don't carry on with that choice until it says "answered".
If you made a choice without asking, call log_decision so it can be reviewed.
When you commit, add one "Arbiter-Receipt: <receipt>" trailer per receipt that covers the change. In Enforce areas, edits and commits are blocked until you have asked. A receipt counts for one PR only: for a new PR, ask again (a settled question is answered at once from its ruling, with a fresh receipt).
When you hand in work, list the receipts you were given.
When you record an answer or a decision, fill its context: the options weighed and why, the constraints, the consequences.`;

function json(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

export function registerTools(server: McpServer, api: AgentApi): void {
  server.registerTool(
    "ask",
    {
      title: "Ask Arbiter for a decision",
      description:
        "Ask before making a choice a person might care about. Returns status \"answered\" with an answer to follow, " +
        "or \"needs_person\" with an escalation_id: then ask the person in the chat and record their answer with the answer tool. " +
        "Ask one choice at a time, and give the options when there is a fixed set.",
      inputSchema: askInput.shape,
    },
    async (args) => json(await api.ask(args)),
  );
  server.registerTool(
    "answer",
    {
      title: "Pass on a person's answer",
      description:
        "Pass on the answer a person gave you in the chat to a needs_person question, with their reason. Use only the person's own answer, never your own guess. " +
        "It doesn't count until the person confirms it in Arbiter: then call get_answer for the receipt.",
      inputSchema: answerInput.shape,
    },
    async (args) => json(await api.answer(args)),
  );
  server.registerTool(
    "get_answer",
    {
      title: "Check on a question waiting for a person",
      description:
        "Check a needs_person question by its escalation_id. Returns \"answered\" with the answer and your receipt once a person has answered or confirmed it, " +
        "otherwise \"waiting\" or \"awaiting_confirmation\". Set wait_seconds (up to 50) to wait for the answer; call again if it is still waiting.",
      inputSchema: {
        escalation_id: z.string().describe("The escalation_id that ask returned."),
        wait_seconds: z.number().int().min(0).max(50).default(0).describe("How long to wait for an answer before returning."),
      },
    },
    async (args) => json(await api.getAnswer(args.escalation_id, args.wait_seconds)),
  );
  server.registerTool(
    "log_decision",
    {
      title: "Log a decision made without asking",
      description:
        "Record a choice you made without asking, with your reason. It is kept as a proposal for a person to review, and you get a receipt.",
      inputSchema: logInput.shape,
    },
    async (args) => json(await api.logDecision(args)),
  );
  server.registerTool(
    "search",
    {
      title: "Search past rulings and terms",
      description: "Search past rulings and defined terms. Reading results is not a ruling: use ask to get a decision.",
      inputSchema: { query: z.string().min(2) },
      annotations: { readOnlyHint: true },
    },
    async ({ query }) => json(await api.search(query)),
  );
  server.registerTool(
    "verify_receipt",
    {
      title: "Verify a receipt",
      description: "Check that a receipt was issued by Arbiter and matches its log.",
      inputSchema: { receipt: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ receipt }) => json(await api.verifyReceipt(receipt)),
  );
  server.registerTool(
    "propose_rulings",
    {
      title: "Propose rulings found in docs",
      description:
        "Record decisions found in the repo's docs as proposals for the owner to confirm. Returns similar existing rulings for each, " +
        "so you can report conflicts. Proposals are not used to answer questions until confirmed.",
      inputSchema: proposeInput.shape,
    },
    async (args) => json(await api.propose(args)),
  );
  server.registerTool(
    "report_conflict",
    {
      title: "Report a conflict",
      description:
        "Report that a ruling disagrees with another ruling, or with a doc, ADR or piece of code. It goes to the owner's inbox. Don't settle it yourself.",
      inputSchema: conflictInput.shape,
    },
    async (args) => json(await api.reportConflict(args)),
  );
  server.registerTool(
    "import_glossary",
    {
      title: "Import a glossary",
      description: "Load glossary terms as defined terms. Send the file's full Markdown; terms are written as **Term**: followed by the definition.",
      inputSchema: { markdown: z.string().min(1), source: z.string().default("GLOSSARY.md") },
    },
    async ({ markdown, source }) => json(await api.importGlossary(markdown, source)),
  );
  server.registerTool(
    "list_conflicts",
    {
      title: "List open conflicts",
      description: "Open conflicts between rulings, docs and code, waiting for the owner.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => json(await api.listConflicts()),
  );
  server.registerTool(
    "export_adr",
    {
      title: "Generate an ADR",
      description:
        "Generate an ADR in Markdown from active rulings, by scope tag or by ids. ADRs are a view of the ledger: write the result to a file " +
        "if asked, but never edit an ADR by hand; change the rulings instead.",
      inputSchema: { scope: z.string().optional(), ids: z.array(z.string()).optional(), title: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    async (args) => ({ content: [{ type: "text" as const, text: await api.exportAdr(args) }] }),
  );
  server.registerTool(
    "get_ruling",
    {
      title: "Get a ruling by id",
      description: "Read one ruling in full (answer, reason, context, status, what it supersedes) by its id, such as D-0133 or R-005.",
      inputSchema: { id: z.string().regex(/^[DR]-\d+$/) },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => json(await api.getRuling(id)),
  );
  server.registerTool(
    "pending_doc_updates",
    {
      title: "List docs to bring in line",
      description:
        "Docs and code that must change to match conflicts the owner has settled, each with the ruling to follow. " +
        "The owner's settlement is the approval: each item comes with a receipt, so don't ask about these edits again. " +
        "Change only what's needed, cite each receipt in an Arbiter-Receipt: line of the commit, and call mark_doc_updated for each once it's committed.",
      inputSchema: {},
      annotations: { readOnlyHint: false },
    },
    async () => json(await api.pendingDocUpdates()),
  );
  server.registerTool(
    "mark_doc_updated",
    {
      title: "Mark a doc update done",
      description: "Record that the doc or code named by a settled conflict now matches its ruling.",
      inputSchema: { conflict_id: z.string() },
    },
    async ({ conflict_id }) => json(await api.markDocUpdated(conflict_id)),
  );
  server.registerTool(
    "record_open_question",
    {
      title: "Record an open question",
      description:
        "Record a question the team has deliberately left undecided, with what has been considered so far. " +
        "Later asks about it are told it's open instead of drawing a blank. Not a ruling.",
      inputSchema: openQuestionInput.shape,
    },
    async (args) => json(await api.recordOpenQuestion(args)),
  );
  server.registerTool(
    "list_open_questions",
    {
      title: "List open questions",
      description: "Questions the team knows are undecided.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => json(await api.listOpenQuestions()),
  );
  server.registerPrompt(
    "discover",
    {
      title: "Seed Arbiter from this repo",
      description: "Read the repo's docs, glossary and ADRs, and propose founding rulings, conflicts and areas for the owner to review.",
    },
    () => ({ messages: [{ role: "user" as const, content: { type: "text" as const, text: DISCOVERY_PROMPT } }] }),
  );
}
