-- Apply with a migration role after reviewing the dry-run/readiness report.
-- Runtime role needs USAGE on this schema and SELECT/INSERT/UPDATE on this table only.
-- Direct or SESSION-pool connections required; transaction pooling is unsupported.
BEGIN;
CREATE SCHEMA IF NOT EXISTS urban_iron_checkin;
REVOKE ALL ON SCHEMA urban_iron_checkin FROM PUBLIC;
CREATE TABLE IF NOT EXISTS urban_iron_checkin.runtime_state (
  race_id text NOT NULL CHECK (char_length(race_id) BETWEEN 1 AND 200),
  namespace text NOT NULL CHECK (char_length(namespace) BETWEEN 1 AND 100),
  state_key text NOT NULL CHECK (char_length(state_key) BETWEEN 1 AND 500),
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (race_id, namespace, state_key)
);
REVOKE ALL ON urban_iron_checkin.runtime_state FROM PUBLIC;
ALTER TABLE urban_iron_checkin.runtime_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE urban_iron_checkin.runtime_state FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS runtime_race_scope ON urban_iron_checkin.runtime_state;
CREATE POLICY runtime_race_scope ON urban_iron_checkin.runtime_state
  USING (race_id = current_setting('urban_iron_checkin.race_id', true))
  WITH CHECK (race_id = current_setting('urban_iron_checkin.race_id', true));
COMMIT;
