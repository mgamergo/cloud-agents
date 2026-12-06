-- Fan-out runs share attempt 1 but differ by model. Null remains only on legacy rows and means the
-- deployment default; the expression index treats it as one retry lineage without backfilling old rows.
ALTER TABLE runs ADD COLUMN model text;
ALTER TABLE runs ADD COLUMN created_with_task boolean NOT NULL DEFAULT false;
-- Every pre-fanout attempt 1 was created with its task; later attempts and added models are not.
UPDATE runs SET created_with_task = true WHERE attempt = 1;

ALTER TABLE runs DROP CONSTRAINT runs_task_id_attempt_key;
CREATE UNIQUE INDEX runs_task_attempt_model_key
  ON runs (task_id, attempt, (COALESCE(model, '')));
