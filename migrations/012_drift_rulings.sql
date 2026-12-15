-- Cheaper drift re-reads. The fingerprint now covers only the file's content
-- and the model; the rulings a file was checked against are kept here. When
-- only the rulings change, the file is checked against the new ones alone,
-- and only if they are about something the file discusses.
ALTER TABLE drift_scans ADD COLUMN rulings text[];
