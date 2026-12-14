-- Step 2: decision context on rulings, gap-free ids, and reconciliation.

-- Gap-free ids. Sequences skip up to 32 numbers after an unclean shutdown;
-- a counter row updated inside the ruling's own transaction never skips.
CREATE TABLE counters (
  name  text PRIMARY KEY,
  value bigint NOT NULL
);
INSERT INTO counters (name, value)
SELECT 'ruling', coalesce(max(substring(id from 3)::bigint), 0) FROM rulings WHERE id LIKE 'D-%';
INSERT INTO counters (name, value)
SELECT 'rule', coalesce(max(substring(id from 3)::bigint), 0) FROM rulings WHERE id LIKE 'R-%';
INSERT INTO counters (name, value) VALUES ('conflict', 0);
DROP SEQUENCE ruling_seq;
DROP SEQUENCE rule_seq;

-- Full decision context. `why` stays as the one-line reason; `context` holds
-- the rest: options weighed, constraints, consequences.
ALTER TABLE rulings ADD COLUMN title text;
ALTER TABLE rulings ADD COLUMN context jsonb NOT NULL DEFAULT '{}';
-- Where in a source a proposed ruling came from, e.g. GAME_DESIGN.md#combat-and-bosses.
ALTER TABLE rulings ADD COLUMN source_ref text;

-- Disagreements to settle: between two rulings, or between a ruling and a
-- doc, ADR or piece of code. Each is an inbox item for the area owner.
CREATE TABLE conflicts (
  id           text PRIMARY KEY,               -- C-001
  ruling_id    text NOT NULL REFERENCES rulings(id),
  other_id     text REFERENCES rulings(id),     -- the other ruling, if any
  artifact     text,                            -- or the doc/code location, e.g. GAME_DESIGN.md#currency
  description  text NOT NULL,
  area         text,
  owner        text,
  reported_by  text NOT NULL,
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  resolution   jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  resolved_at  timestamptz,
  CHECK (other_id IS NOT NULL OR artifact IS NOT NULL)
);
CREATE INDEX conflicts_open ON conflicts (status, created_at);

-- Proposals the owner turns down are kept, marked rejected, so the scan
-- doesn't propose them again and the history shows why.
ALTER TABLE rulings DROP CONSTRAINT rulings_status_check;
ALTER TABLE rulings ADD CONSTRAINT rulings_status_check
  CHECK (status IN ('proposed', 'active', 'superseded', 'expired', 'rejected'));
