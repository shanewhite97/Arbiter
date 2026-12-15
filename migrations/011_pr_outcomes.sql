-- Learning from merged PRs. Once a reviewed PR closes, Arbiter records how it
-- ended. For a merged one, decisions the review agent found that nothing
-- settled become proposed rulings, and decisions that went against a ruling
-- become conflicts for the owner: the ruling may need to change.
CREATE TABLE pr_outcomes (
  repo         text NOT NULL,
  number       int NOT NULL,
  head_sha     text NOT NULL,
  state        text NOT NULL CHECK (state IN ('merged', 'closed')),
  proposals    text[] NOT NULL DEFAULT '{}',
  conflicts    text[] NOT NULL DEFAULT '{}',
  processed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repo, number)
);
