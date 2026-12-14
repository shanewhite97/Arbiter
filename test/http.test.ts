import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Db } from "../src/db.js";
import { createApp } from "../src/http.js";
import { freshService } from "./helpers.js";

let db: Db;
let server: Server;
let base: string;
let agentToken: string;
let humanToken: string;

beforeAll(async () => {
  const { db: d, service } = await freshService();
  db = d;
  agentToken = await service.addPrincipal("agent:claude-code", "agent");
  humanToken = await service.addPrincipal("human:S", "human");
  server = createApp(service).listen(0);
  await new Promise((r) => server.once("listening", r));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});
afterAll(async () => {
  server?.close();
  await db?.end();
});

const post = (path: string, token: string | null, body: unknown) =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

describe("HTTP API", () => {
  it("requires a token", async () => {
    expect((await post("/v1/ask", null, { question: "Which?" })).status).toBe(401);
    expect((await post("/v1/ask", "arb_wrong", { question: "Which?" })).status).toBe(401);
  });

  it("validates input", async () => {
    expect((await post("/v1/ask", agentToken, { options: [] })).status).toBe(400);
  });

  it("lets people, but not agents, record rulings directly", async () => {
    const body = { question: "Which font for UI text?", answer: "pixel-8", why: "Retro look." };
    expect((await post("/v1/rulings", agentToken, body)).status).toBe(403);
    const res = await post("/v1/rulings", humanToken, body);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ decided_by: "human:S" });
  });
});

describe("enforcement over HTTP", () => {
  it("lets agents check a change", async () => {
    const res = await post("/v1/check", agentToken, { paths: ["src/ui/menu.ts", "lab/x.ts"] });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ verdict: "block", areas: [{ area: "ui", verdict: "block" }, { area: "lab", verdict: "allow" }] });
  });
});

describe("reconciliation over HTTP", () => {
  it("lets agents propose and report conflicts, but only people settle them", async () => {
    const proposed = await post("/v1/proposals", agentToken, {
      proposals: [{ title: "Gold for spending", question: "Which colour marks spending?", answer: "gold", why: "Convention.", source: "GAME_DESIGN.md" }],
    });
    expect(proposed.status).toBe(200);
    const id = (await proposed.json()).results[0].id;
    const conflict = await post("/v1/conflicts", agentToken, { ruling_id: id, artifact: "GLOSSARY.md#bills", description: "The glossary says Bills are green." });
    expect(conflict.status).toBe(200);
    const cid = (await conflict.json()).id;
    expect((await post(`/v1/conflicts/${cid}/resolve`, agentToken, { action: "dismiss" })).status).toBe(403);
    expect((await post(`/v1/conflicts/${cid}/resolve`, humanToken, { action: "fix_artifact" })).status).toBe(200);
    const updates = await fetch(`${base}/v1/doc-updates`, { headers: { authorization: `Bearer ${agentToken}` } });
    expect((await updates.json())[0]).toMatchObject({ conflict: cid, artifact: "GLOSSARY.md#bills" });
    expect((await post(`/v1/rulings/${id}/retract`, agentToken, { why: "test" })).status).toBe(403);
  });
});

describe("MCP endpoint", () => {
  it("lists the tools and runs the ask → answer loop", async () => {
    const client = new Client({ name: "test", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${agentToken}` } } }),
    );
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(tools).toEqual([
      "answer", "ask", "export_adr", "get_answer", "get_ruling", "import_glossary", "list_conflicts", "list_open_questions", "log_decision",
      "mark_doc_updated", "pending_doc_updates", "propose_rulings", "record_open_question", "report_conflict", "search", "verify_receipt",
    ]);
    const prompts = (await client.listPrompts()).prompts.map((p) => p.name);
    expect(prompts).toEqual(["discover"]);

    const ask = async () => {
      const r = await client.callTool({ name: "ask", arguments: { question: "Which colour for the shop's buy button?", options: ["gold", "green"] } });
      return JSON.parse((r.content as { text: string }[])[0]!.text);
    };
    const first = await ask();
    expect(first.status).toBe("needs_person");
    const relayed = await client.callTool({ name: "answer", arguments: { escalation_id: first.escalation_id, answer: "gold", why: "Gold means spending everywhere in the game." } });
    expect(JSON.parse((relayed.content as { text: string }[])[0]!.text)).toMatchObject({ status: "awaiting_confirmation" });
    expect((await post(`/v1/escalations/${first.escalation_id}/confirm`, agentToken, {})).status).toBe(403);
    expect((await post(`/v1/escalations/${first.escalation_id}/confirm`, humanToken, {})).status).toBe(200);
    const got = await client.callTool({ name: "get_answer", arguments: { escalation_id: first.escalation_id } });
    expect(JSON.parse((got.content as { text: string }[])[0]!.text)).toMatchObject({ status: "answered", answer: "gold", answered_by: "human:S" });
    const second = await ask();
    expect(second).toMatchObject({ status: "answered", answer: "gold" });
    await client.close();
  });
});
