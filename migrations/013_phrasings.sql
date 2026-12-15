-- Other ways to ask a ruling's question. Embeddings match wording, not meaning,
-- so a ruling is also found by these: paraphrases a model writes when the
-- ruling is made, and questions people answered the same way later.
CREATE TABLE ruling_phrasings (
  id         serial PRIMARY KEY,
  ruling_id  text NOT NULL REFERENCES rulings(id),
  question   text NOT NULL,
  source     text NOT NULL CHECK (source IN ('paraphrase', 'answered', 'kept')),
  embedding  vector(384) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (ruling_id, question)
);
CREATE INDEX ruling_phrasings_embedding ON ruling_phrasings USING hnsw (embedding vector_cosine_ops);
-- When the background job last wrote paraphrases for a ruling (null: not yet).
ALTER TABLE rulings ADD COLUMN paraphrased_at timestamptz;
