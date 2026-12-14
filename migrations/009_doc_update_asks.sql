-- When the owner settles a conflict by having a doc or code fixed, that is
-- the person's decision about the edit. An agent applying it gets an ask
-- already answered by that decision, and a receipt for it, instead of asking
-- again. One per conflict and agent.
CREATE TABLE doc_update_asks (
  conflict_id text NOT NULL REFERENCES conflicts(id),
  asked_by    text NOT NULL,
  ask_id      text NOT NULL REFERENCES asks(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (conflict_id, asked_by)
);
