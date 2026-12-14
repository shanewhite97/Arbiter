#!/usr/bin/env node
// Prints a GitHub installation token for the agent's own GitHub App, minted
// from its private key and cached until shortly before it expires (tokens
// last an hour). git and gh call this, so the agent never holds a long-lived
// token. Needs AGENT_APP_ID, GOVERNED_REPO and the key at AGENT_APP_KEY.
import { createPrivateKey, sign } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const appId = process.env.AGENT_APP_ID;
const repo = process.env.GOVERNED_REPO;
const keyFile = process.env.AGENT_APP_KEY ?? "/run/agent/app.pem";
const cache = `${process.env.HOME}/.cache-gh-app-token.json`;
if (!appId || !repo) {
  console.error("Set AGENT_APP_ID and GOVERNED_REPO in sandbox/.env");
  process.exit(1);
}

if (existsSync(cache)) {
  const c = JSON.parse(readFileSync(cache, "utf8"));
  if (c.expires - Date.now() > 5 * 60_000) {
    process.stdout.write(c.token);
    process.exit(0);
  }
}

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const now = Math.floor(Date.now() / 1000);
const body = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iat: now - 60, exp: now + 540, iss: String(appId) })}`;
const jwt = `${body}.${sign("RSA-SHA256", Buffer.from(body), createPrivateKey(readFileSync(keyFile, "utf8"))).toString("base64url")}`;
const call = async (method, path) => {
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers: { authorization: `Bearer ${jwt}`, accept: "application/vnd.github+json", "user-agent": "arbiter-sandbox" },
  });
  if (!res.ok) throw new Error(`GitHub ${method} ${path}: ${res.status} ${await res.text()}`);
  return res.json();
};
const inst = await call("GET", `/repos/${repo}/installation`);
const t = await call("POST", `/app/installations/${inst.id}/access_tokens`);
writeFileSync(cache, JSON.stringify({ token: t.token, expires: Date.parse(t.expires_at) }), { mode: 0o600 });
process.stdout.write(t.token);
