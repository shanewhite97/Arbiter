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

describe("MCP endpoint", () => {
  it("lists the tools and runs the ask → answer loop", async () => {
    const client = new Client({ name: "test", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${agentToken}` } } }),
    );
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(tools).toEqual(["answer", "ask", "log_decision", "search", "verify_receipt"]);

    const ask = async () => {
      const r = await client.callTool({ name: "ask", arguments: { question: "Which colour for the shop's buy button?", options: ["gold", "green"] } });
      return JSON.parse((r.content as { text: string }[])[0]!.text);
    };
    const first = await ask();
    expect(first.status).toBe("needs_person");
    await client.callTool({ name: "answer", arguments: { escalation_id: first.escalation_id, answer: "gold", why: "Gold means spending everywhere in the game." } });
    const second = await ask();
    expect(second).toMatchObject({ status: "answered", answer: "gold" });
    await client.close();
  });
});
