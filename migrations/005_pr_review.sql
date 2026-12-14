-- Arbiter reviews PRs (ADR 0002). One row per PR head commit it judged.
CREATE TABLE pr_reviews (
  repo        text NOT NULL,
  number      int NOT NULL,
  head_sha    text NOT NULL,
  author      text NOT NULL,
  title       text,
  url         text,
  state       text NOT NULL CHECK (state IN ('pass', 'fail', 'waiting')),
  verdict     text NOT NULL,                    -- the check's title
  summary     text NOT NULL,
  posted_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repo, number, head_sha)
);

-- A person's approval of a PR at one head commit. A new push needs a new approval.
-- Break glass passes the check in an emergency and is flagged for review afterwards.
CREATE TABLE pr_approvals (
  id          serial PRIMARY KEY,
  repo        text NOT NULL,
  number      int NOT NULL,
  head_sha    text NOT NULL,
  approved_by text NOT NULL,
  why         text NOT NULL,
  break_glass boolean NOT NULL DEFAULT false,
  rulings     text[] NOT NULL DEFAULT '{}',     -- decisions recorded with the approval
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX pr_approvals_pr ON pr_approvals (repo, number, head_sha);

-- Problems with the gate itself: protection missing, or changes that reached a
-- protected branch without Arbiter's pass. `key` stops the same alert repeating.
CREATE TABLE alerts (
  id          serial PRIMARY KEY,
  repo        text NOT NULL,
  key         text NOT NULL UNIQUE,
  kind        text NOT NULL,
  detail      text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolved_by text
);

CREATE TABLE posture_state (
  repo              text PRIMARY KEY,
  commits_checked_to timestamptz NOT NULL
);
