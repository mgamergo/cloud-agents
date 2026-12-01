CREATE TABLE repo_grants (
  owner_id text NOT NULL,
  repo_full_name text NOT NULL,
  installation_id bigint NOT NULL CHECK (installation_id > 0),
  PRIMARY KEY (owner_id, repo_full_name, installation_id)
);
