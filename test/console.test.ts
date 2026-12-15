import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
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
  server = createApp(service, db).listen(0);
  await new Promise((r) => server.once("listening", r));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});
afterAll(async () => {
  server?.close();
  await db?.end();
});

const get = (path: string, token: string | null) =>
  fetch(`${base}${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {}, redirect: "manual" });
const post = (path: string, token: string, body: unknown) =>
  fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });

describe("web console", () => {
  it("serves the page without a token, locked down", async () => {
    expect((await get("/", null)).headers.get("location")).toBe("/console");
    const res = await get("/console", null);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/html/);
    expect(res.headers.get("content-security-policy")).toMatch(/frame-ancestors 'none'/);
    expect(await res.text()).toMatch(/<title>Arbiter<\/title>/);
  });

  it("shows metrics to any principal with a token", async () => {
    expect((await get("/v1/metrics", null)).status).toBe(401);
    const res = await get("/v1/metrics", agentToken);
    expect(res.status).toBe(200);
    expect(await res.json()).toHaveProperty("prs");
  });

  it("lists judged PRs with their decisions and lets only people approve them", async () => {
    await db.query(
      `INSERT INTO pr_reviews (repo, number, head_sha, author, title, url, state, verdict, summary)
       VALUES ('o/r', 7, 'abc', 'agent:claude-code', 'Menu tabs', 'https://github.com/o/r/pull/7', 'fail', '1 decision needs a person', '...')`,
    );
    await db.query(
      `INSERT INTO pr_decisions (repo, number, head_sha, decisions, model) VALUES ('o/r', 7, 'abc', $1, 'test')`,
      [JSON.stringify([{ summary: "Menus use tabs", question: "How are menus laid out?", paths: ["src/ui/menu.ts"], note: "" }])],
    );
    const list = await (await get("/v1/prs", humanToken)).json();
    expect(list).toMatchObject([{ repo: "o/r", number: 7, state: "fail", outcome: null, approved_by: null, decisions: [{ summary: "Menus use tabs" }] }]);

    const body = { pr: "o/r#7", why: "Tabs fit the layout.", decisions: ["Menus use tabs"] };
    expect((await post("/v1/prs/approve", agentToken, body)).status).toBe(403);
    const ok = await post("/v1/prs/approve", humanToken, body);
    expect(ok.status).toBe(200);
    const { rulings } = await ok.json();
    const r = await db.query(`SELECT question, area FROM rulings WHERE id = $1`, [rulings[0]]);
    expect(r.rows[0]).toEqual({ question: "How are menus laid out?", area: "ui" });
    expect((await (await get("/v1/prs", humanToken)).json())[0]).toMatchObject({ approved_by: "human:S" });
  });

  it("shows the spot check only to people", async () => {
    expect((await get("/v1/spot-check?n=5", agentToken)).status).toBe(403);
    const res = await get("/v1/spot-check?n=5", humanToken);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });
});
