-- The drift check: docs, ADRs and code that contradict an active ruling.

-- One row per file Arbiter has read. The fingerprint covers the file's
-- content and the rulings it was checked against, so a re-run skips a file
-- only when neither has changed. This is what makes a large scan resumable.
CREATE TABLE drift_scans (
  repo        text NOT NULL,
  path        text NOT NULL,
  fingerprint text NOT NULL,
  findings    integer NOT NULL,
  model       text,
  scanned_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repo, path)
);

-- A contradiction found by the drift check is a conflict. Its fingerprint
-- (ruling, file and quoted text) stops the same finding being reported again,
-- including after the owner dismisses it.
ALTER TABLE conflicts ADD COLUMN fingerprint text;
CREATE INDEX conflicts_fingerprint ON conflicts (fingerprint) WHERE fingerprint IS NOT NULL;
