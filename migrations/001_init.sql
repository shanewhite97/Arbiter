-- Arbiter core schema. The rows are the source of truth; embeddings are derived
-- and can be rebuilt with `arbiter reindex`.

CREATE EXTENSION IF NOT EXISTS vector;

-- Who can call the service. Tokens are stored as SHA-256 hashes.
CREATE TABLE principals (
  id          text PRIMARY KEY,                 -- e.g. agent:claude-code, human:S
  kind        text NOT NULL CHECK (kind IN ('agent', 'human', 'admin')),
  token_hash  text UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  revoked_at  timestamptz
);

-- One row per ruling. `kind` separates single precedents from approved rules.
CREATE TABLE rulings (
  id           text PRIMARY KEY,                -- D-0001 for precedents, R-001 for rules
  kind         text NOT NULL CHECK (kind IN ('precedent', 'rule')),
  question     text NOT NULL,
  options      jsonb NOT NULL DEFAULT '[]',
  answer       text NOT NULL,
  why          text,
  area         text,
  scope        text[] NOT NULL DEFAULT '{}',
  decided_by   text NOT NULL,                   -- human:S, model:precedent-vote, agent:claude-code
  recorded_by  text,                            -- who wrote it to the ledger, if not the decider
  confidence   real,                            -- set when a model answered
  stakes       text NOT NULL DEFAULT 'medium',
  reversible   boolean NOT NULL DEFAULT true,
  mode         text NOT NULL DEFAULT 'enforce' CHECK (mode IN ('enforce', 'advise', 'record', 'off')),
  status       text NOT NULL DEFAULT 'active' CHECK (status IN ('proposed', 'active', 'superseded', 'expired')),
  supersedes   text REFERENCES rulings(id),
  source       text,
  review_after date,
  outcome      jsonb,
  ask_id       text,                            -- the ask this ruling answered, if any
  created_at   timestamptz NOT NULL DEFAULT now(),
  embedding    vector(384)
);
CREATE INDEX rulings_area_status ON rulings (area, status);
CREATE INDEX rulings_embedding ON rulings USING hnsw (embedding vector_cosine_ops);

-- The graph: typed links between rulings and other things.
CREATE TABLE links (
  from_id    text NOT NULL,
  rel        text NOT NULL,                     -- precedent_of, supersedes, generalises
  to_id      text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (from_id, rel, to_id)
);

-- Every call to ask or log_decision, answered or not. The checker trusts this
-- log, never the agent's account.
CREATE TABLE asks (
  id             text PRIMARY KEY,              -- ask_...
  kind           text NOT NULL CHECK (kind IN ('ask', 'log')),
  asked_by       text NOT NULL,
  task           text,
  question       text NOT NULL,
  options        jsonb NOT NULL DEFAULT '[]',
  area           text,
  paths          text[] NOT NULL DEFAULT '{}',
  stakes         text NOT NULL,
  mode           text NOT NULL,
  result         text NOT NULL CHECK (result IN ('answered', 'needs_person', 'logged')),
  answer         text,
  confidence     real,
  threshold      real,
  ruling_id      text REFERENCES rulings(id),
  escalation_id  text,
  evidence       jsonb NOT NULL DEFAULT '{}',
  receipt        text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX asks_created ON asks (created_at);

-- Questions waiting for a person.
CREATE TABLE escalations (
  id           text PRIMARY KEY,                -- esc_...
  ask_id       text NOT NULL REFERENCES asks(id),
  owner        text,
  question     text NOT NULL,
  options      jsonb NOT NULL DEFAULT '[]',
  area         text,
  split        jsonb NOT NULL DEFAULT '[]',     -- what the evidence said, and why
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'dismissed')),
  ruling_id    text REFERENCES rulings(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  answered_at  timestamptz
);
CREATE INDEX escalations_open ON escalations (status, created_at);

-- Defined terms (a glossary). Searchable, but separate from rulings.
CREATE TABLE terms (
  term        text PRIMARY KEY,
  definition  text NOT NULL,
  source      text,
  embedding   vector(384),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE SEQUENCE ruling_seq START 1;
CREATE SEQUENCE rule_seq START 1;
