-- Fan-out runs share attempt 1 but differ by model. Null means the deployment default; the expression
-- index treats it as one retry lineage without backfilling a concrete model into old rows.
ALTER TABLE runs ADD COLUMN model text;

ALTER TABLE runs DROP CONSTRAINT runs_task_id_attempt_key;
CREATE UNIQUE INDEX runs_task_attempt_model_key
  ON runs (task_id, attempt, (COALESCE(model, '')));
