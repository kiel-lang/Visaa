-- 0003_setup: columns the setup wizard records, and a change-event kind for
-- the migration release step. Expand only.

------------------------------------------------------------------------
-- installation: both GitHub Apps and the repository id
------------------------------------------------------------------------
-- github_app_id / github_installation_id (0001) hold the gatekeeper app.
ALTER TABLE installation
  ADD COLUMN IF NOT EXISTS github_repository_id         bigint,
  ADD COLUMN IF NOT EXISTS agent_app_id                 bigint,
  ADD COLUMN IF NOT EXISTS agent_installation_id        bigint,
  ADD COLUMN IF NOT EXISTS channel                      text
    CONSTRAINT installation_channel CHECK (channel IN ('web', 'slack'));
COMMENT ON COLUMN installation.github_app_id IS 'Gatekeeper GitHub App id.';
COMMENT ON COLUMN installation.github_installation_id IS 'Gatekeeper GitHub App installation id.';
COMMENT ON COLUMN installation.channel IS 'Where the owner chose to talk to VISAAA during setup.';

------------------------------------------------------------------------
-- change_events: allow kind 'released' (migrations applied by the release step)
------------------------------------------------------------------------
-- Rebuilt from the constraint as it stands, so kinds another migration added
-- are kept.
DO $$
DECLARE
  def   text;
  kinds text[];
BEGIN
  SELECT pg_get_constraintdef(c.oid) INTO def
    FROM pg_constraint c
   WHERE c.conname = 'change_events_kind' AND c.conrelid = 'change_events'::regclass;
  IF def IS NULL THEN
    RAISE EXCEPTION 'change_events_kind constraint not found';
  END IF;
  SELECT array_agg(DISTINCT m[1] ORDER BY m[1]) INTO kinds
    FROM regexp_matches(def, '''([a-z_]+)''', 'g') AS m;
  IF NOT 'released' = ANY (kinds) THEN
    kinds := array_append(kinds, 'released');
  END IF;
  ALTER TABLE change_events DROP CONSTRAINT change_events_kind;
  EXECUTE format('ALTER TABLE change_events ADD CONSTRAINT change_events_kind CHECK (kind = ANY (%L::text[]))', kinds);
END $$;
