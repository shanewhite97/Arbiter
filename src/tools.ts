import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { askInput, answerInput, logInput } from "./service.js";
import { z } from "zod";

/**
 * The calls an agent can make. Both the HTTP MCP endpoint and the stdio
 * bridge register these, so the tool descriptions live in one place.
 */
export interface AgentApi {
  ask(input: unknown): Promise<unknown>;
  answer(input: unknown): Promise<unknown>;
  logDecision(input: unknown): Promise<unknown>;
  search(query: string): Promise<unknown>;
  verifyReceipt(receipt: string): Promise<unknown>;
}

export const SERVER_INSTRUCTIONS = `Arbiter holds this project's past decisions and answers questions from them.
Before you make a choice a person might care about (naming, structure, UI, copy, art, balance, behaviour, dependencies), call ask.
If ask returns status "answered", follow the answer and keep the receipt.
If it returns "needs_person", stop, ask the person in the chat, then record their answer and reason with answer.
If you made a choice without asking, call log_decision so it can be reviewed.
When you hand in work, list the receipts you were given.`;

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
      title: "Record a person's answer",
      description:
        "Record the answer a person gave to a needs_person question, with their reason. Use only the person's own answer, never your own guess.",
      inputSchema: answerInput.shape,
    },
    async (args) => json(await api.answer(args)),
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
}
