// The platform Arbiter guards (ADR 0002). The core judges PRs through this
// small interface, so GitLab or others can be added without changing it.

export interface PullRequest {
  repo: string; // owner/name
  number: number;
  title: string;
  head_sha: string;
  base_ref: string;
  author: string; // the platform account that opened it
  url: string;
}

export interface ChangedFile {
  path: string;
  previous_path?: string; // set for renames: both sides count
  patch?: string; // the unified diff for this file, when the platform gives one
}

export interface Commit {
  sha: string;
  message: string;
}

export type CheckState = "pass" | "fail" | "waiting";

export interface Verdict {
  state: CheckState;
  title: string;
  summary: string;
}

/** What is protecting a branch, as the platform reports it. */
export interface Protection {
  /** The required check exists and only Arbiter's app can satisfy it. */
  check_required_from_app: boolean;
  /** The check is required, but any app or workflow can satisfy it. */
  check_required_any_source: boolean;
  pull_request_required: boolean;
  force_push_blocked: boolean;
  deletion_blocked: boolean;
  /** Accounts or teams that may bypass the rules. Should be empty. */
  bypass_allowed: boolean;
}

export interface BranchCommit {
  sha: string;
  /** PRs the platform links to this commit. Empty means it was pushed directly. */
  pulls: { number: number; head_sha: string }[];
}

export interface Forge {
  openPulls(repo: string): Promise<PullRequest[]>;
  pullFiles(repo: string, number: number): Promise<ChangedFile[]>;
  pullCommits(repo: string, number: number): Promise<Commit[]>;
  postVerdict(repo: string, sha: string, verdict: Verdict): Promise<void>;
  protection(repo: string, branch: string): Promise<Protection>;
  /** Whether a PR is still open, was merged, or was closed without merging. */
  pullState(repo: string, number: number): Promise<"open" | "merged" | "closed">;
  /** Commits on a branch since a time, newest first. */
  branchCommits(repo: string, branch: string, since: Date): Promise<BranchCommit[]>;
}
