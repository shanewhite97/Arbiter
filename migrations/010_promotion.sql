-- Rule promotion: groups of similar rulings that a model was asked to
-- generalise. A declined group isn't asked about again until its members change.
CREATE TABLE promotion_checks (
  group_key  text PRIMARY KEY,               -- hash of the sorted ruling ids
  rulings    text[] NOT NULL,
  result     text NOT NULL CHECK (result IN ('proposed', 'declined')),
  note       text,                           -- the proposed rule's id, or why not
  model      text,
  checked_at timestamptz NOT NULL DEFAULT now()
);
