-- The review agent's findings for each PR head commit, so it runs once per commit.
CREATE TABLE pr_decisions (
  repo        text NOT NULL,
  number      int NOT NULL,
  head_sha    text NOT NULL,
  decisions   jsonb NOT NULL,
  model       text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repo, number, head_sha)
);
