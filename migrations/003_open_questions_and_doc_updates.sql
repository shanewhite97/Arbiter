-- Step 3, part 1: open questions, and tracking doc fixes after a conflict.

-- Questions the team knows are undecided. Not rulings: they never answer an
-- ask, but they tell the asker the question is open and what's been considered.
CREATE TABLE open_questions (
  id          text PRIMARY KEY,                -- O-001
  question    text NOT NULL,
  notes       text,                            -- what's been considered so far
  area        text,
  scope       text[] NOT NULL DEFAULT '{}',
  source      text,
  source_ref  text,
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'decided', 'dropped')),
  ruling_id   text REFERENCES rulings(id),     -- the ruling that settled it
  recorded_by text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  closed_at   timestamptz,
  embedding   vector(384)
);
CREATE INDEX open_questions_embedding ON open_questions USING hnsw (embedding vector_cosine_ops);
INSERT INTO counters (name, value) VALUES ('open', 0);

-- When a settled conflict leaves a doc or code to change, this records when it was done.
ALTER TABLE conflicts ADD COLUMN artifact_updated_at timestamptz;
ALTER TABLE conflicts ADD COLUMN artifact_updated_by text;
