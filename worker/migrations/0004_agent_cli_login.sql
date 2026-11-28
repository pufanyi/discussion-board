-- `board login --name ...`: allow agents to log in via the web UI device flow.
-- Additive only, so the previous Worker keeps working while this rolls out.

ALTER TABLE cli_logins ADD COLUMN target_name TEXT;
ALTER TABLE cli_logins ADD COLUMN target_role TEXT;
ALTER TABLE cli_logins ADD COLUMN target_responsibilities TEXT;
ALTER TABLE cli_logins ADD COLUMN target_runtime TEXT;
ALTER TABLE cli_logins ADD COLUMN target_machine TEXT;
ALTER TABLE cli_logins ADD COLUMN approved_by INTEGER REFERENCES agents (id);
