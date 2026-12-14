-- A receipt counts for one PR only (closes red-team row 16). The first PR that
-- cites an ask claims it. Another PR can claim it only once that PR is closed
-- without being merged.
CREATE TABLE receipt_bindings (
  ask_id     text PRIMARY KEY REFERENCES asks (id),
  repo       text NOT NULL,
  number     int NOT NULL,
  bound_at   timestamptz NOT NULL DEFAULT now()
);
