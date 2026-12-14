import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import type { RepoReader } from "./drift.js";
import type { BranchCommit, ChangedFile, Commit, Forge, Protection, PullRequest, Verdict } from "./forge.js";

const API = "https://api.github.com";

/** A short-lived JWT that proves Arbiter is the GitHub App (RS256, as GitHub requires). */
export function appJwt(appId: number, key: KeyObject, now = Math.floor(Date.now() / 1000)): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const body = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iat: now - 60, exp: now + 540, iss: String(appId) })}`;
  return `${body}.${sign("RSA-SHA256", Buffer.from(body), key).toString("base64url")}`;
}

/** GitHub, reached as the Arbiter GitHub App with an installation token per repo. */
export class GitHubForge implements Forge, RepoReader {
  private readonly key: KeyObject;
  private readonly tokens = new Map<string, { token: string; expires: number }>();

  constructor(
    private readonly appId: number,
    keyPem: string,
    private readonly checkName = "Arbiter",
    private readonly fetcher: typeof fetch = fetch,
  ) {
    this.key = createPrivateKey(keyPem);
  }

  static fromFile(appId: number, keyFile: string, checkName = "Arbiter"): GitHubForge {
    return new GitHubForge(appId, readFileSync(keyFile, "utf8"), checkName);
  }

  private async request<T>(method: string, path: string, auth: string, body?: unknown): Promise<T> {
    const res = await this.fetcher(`${API}${path}`, {
      method,
      headers: {
        authorization: auth,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "arbiter",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`GitHub ${method} ${path}: ${res.status} ${text.slice(0, 300)}`);
    return (text ? JSON.parse(text) : null) as T;
  }

  private async token(repo: string): Promise<string> {
    const cached = this.tokens.get(repo);
    if (cached && cached.expires > Date.now() + 5 * 60_000) return cached.token;
    const jwt = `Bearer ${appJwt(this.appId, this.key)}`;
    const inst = await this.request<{ id: number }>("GET", `/repos/${repo}/installation`, jwt);
    const t = await this.request<{ token: string; expires_at: string }>("POST", `/app/installations/${inst.id}/access_tokens`, jwt, {});
    this.tokens.set(repo, { token: t.token, expires: Date.parse(t.expires_at) });
    return t.token;
  }

  private async api<T>(repo: string, method: string, path: string, body?: unknown): Promise<T> {
    return this.request<T>(method, path, `token ${await this.token(repo)}`, body);
  }

  /** Reads every page (100 a page), since --paginate-style helpers can stop early. */
  private async pages<T>(repo: string, path: string): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; page <= 50; page++) {
      const sep = path.includes("?") ? "&" : "?";
      const batch = await this.api<T[]>(repo, "GET", `${path}${sep}per_page=100&page=${page}`);
      out.push(...batch);
      if (batch.length < 100) break;
    }
    return out;
  }

  async openPulls(repo: string): Promise<PullRequest[]> {
    const pulls = await this.pages<{ number: number; title: string; head: { sha: string }; base: { ref: string }; user: { login: string }; html_url: string }>(
      repo, `/repos/${repo}/pulls?state=open`,
    );
    return pulls.map((p) => ({ repo, number: p.number, title: p.title, head_sha: p.head.sha, base_ref: p.base.ref, author: p.user.login, url: p.html_url }));
  }

  async pullFiles(repo: string, number: number): Promise<ChangedFile[]> {
    const files = await this.pages<{ filename: string; previous_filename?: string; patch?: string }>(repo, `/repos/${repo}/pulls/${number}/files`);
    return files.map((f) => ({
      path: f.filename,
      ...(f.previous_filename ? { previous_path: f.previous_filename } : {}),
      ...(f.patch !== undefined ? { patch: f.patch } : {}),
    }));
  }

  async pullCommits(repo: string, number: number): Promise<Commit[]> {
    const commits = await this.pages<{ sha: string; commit: { message: string } }>(repo, `/repos/${repo}/pulls/${number}/commits`);
    return commits.map((c) => ({ sha: c.sha, message: c.commit.message }));
  }

  async pullState(repo: string, number: number): Promise<"open" | "merged" | "closed"> {
    const p = await this.api<{ state: string; merged: boolean }>(repo, "GET", `/repos/${repo}/pulls/${number}`);
    return p.merged ? "merged" : p.state === "open" ? "open" : "closed";
  }

  async postVerdict(repo: string, sha: string, v: Verdict): Promise<void> {
    const name = this.checkName;
    const output = { title: v.title, summary: v.summary.slice(0, 60000) };
    const body = v.state === "waiting"
      ? { name, head_sha: sha, status: "in_progress", output }
      : { name, head_sha: sha, status: "completed", conclusion: v.state === "pass" ? "success" : "failure", output };
    await this.api(repo, "POST", `/repos/${repo}/check-runs`, body);
  }

  async protection(repo: string, branch: string): Promise<Protection> {
    type Rule = { type: string; ruleset_id: number; parameters?: { required_status_checks?: { context: string; integration_id?: number }[] } };
    const rules = await this.api<Rule[]>(repo, "GET", `/repos/${repo}/rules/branches/${encodeURIComponent(branch)}`);
    const checks = rules.filter((r) => r.type === "required_status_checks").flatMap((r) => r.parameters?.required_status_checks ?? []);
    const ours = checks.filter((c) => c.context === this.checkName);
    let bypass = false;
    for (const id of new Set(rules.map((r) => r.ruleset_id))) {
      const rs = await this.api<{ bypass_actors?: unknown[] }>(repo, "GET", `/repos/${repo}/rulesets/${id}`);
      if ((rs.bypass_actors ?? []).length > 0) bypass = true;
    }
    return {
      check_required_from_app: ours.some((c) => c.integration_id === this.appId),
      check_required_any_source: ours.some((c) => c.integration_id === undefined || c.integration_id === null),
      pull_request_required: rules.some((r) => r.type === "pull_request"),
      force_push_blocked: rules.some((r) => r.type === "non_fast_forward"),
      deletion_blocked: rules.some((r) => r.type === "deletion"),
      bypass_allowed: bypass,
    };
  }

  async branchCommits(repo: string, branch: string, since: Date): Promise<BranchCommit[]> {
    const commits = await this.pages<{ sha: string }>(repo, `/repos/${repo}/commits?sha=${encodeURIComponent(branch)}&since=${since.toISOString()}`);
    const out: BranchCommit[] = [];
    for (const c of commits) {
      const pulls = await this.api<{ number: number; head: { sha: string }; merged_at: string | null }[]>(repo, "GET", `/repos/${repo}/commits/${c.sha}/pulls`);
      out.push({ sha: c.sha, pulls: pulls.filter((p) => p.merged_at).map((p) => ({ number: p.number, head_sha: p.head.sha })) });
    }
    return out;
  }
  /** Needs the app's Contents: Read permission. */
  async tree(repo: string, branch: string): Promise<{ path: string; sha: string; size: number }[]> {
    const t = await this.api<{ tree: { path: string; type: string; sha: string; size?: number }[]; truncated: boolean }>(
      repo, "GET", `/repos/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    );
    if (t.truncated) throw new Error(`${repo} has too many files for one listing; narrow drift.include`);
    return t.tree.filter((e) => e.type === "blob").map((e) => ({ path: e.path, sha: e.sha, size: e.size ?? 0 }));
  }

  async blob(repo: string, sha: string): Promise<string> {
    const b = await this.api<{ content: string; encoding: string }>(repo, "GET", `/repos/${repo}/git/blobs/${sha}`);
    return b.encoding === "base64" ? Buffer.from(b.content, "base64").toString("utf8") : b.content;
  }
}
