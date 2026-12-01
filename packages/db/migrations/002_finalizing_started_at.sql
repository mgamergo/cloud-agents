ALTER TABLE runs ADD COLUMN finalizing_started_at timestamptz;

UPDATE runs SET finalizing_started_at = updated_at WHERE status = 'FINALIZING';

CREATE OR REPLACE FUNCTION runs_before_update() RETURNS trigger AS $$
BEGIN
  NEW.updated_at := now();
  IF NEW.status = 'FINALIZING' AND OLD.status <> 'FINALIZING' THEN
    NEW.finalizing_started_at := clock_timestamp();
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
