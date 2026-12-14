-- Only a person can give a person's answer (ADR 0002). When an agent passes
-- on an answer, it is kept on the escalation, which waits as 'relayed' until
-- a person confirms it. Until then it is not a ruling and covers nothing.
ALTER TABLE escalations DROP CONSTRAINT escalations_status_check;
ALTER TABLE escalations ADD CONSTRAINT escalations_status_check
  CHECK (status IN ('open', 'relayed', 'answered', 'dismissed'));
ALTER TABLE escalations ADD COLUMN relayed jsonb;
ALTER TABLE escalations ADD COLUMN relayed_by text;
ALTER TABLE escalations ADD COLUMN relayed_at timestamptz;
ALTER TABLE escalations ADD COLUMN answered_by text;
