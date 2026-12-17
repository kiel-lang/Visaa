-- 0001_init: VISAAA core schema, roles and grants.
--
-- SECURITY MODEL, stated honestly
-- -------------------------------
-- The app opens ONE connection (POSTGRES_URL) as the database user that ran
-- this migration. That user is granted both NOLOGIN roles below, and the app
-- calls `SET LOCAL ROLE visaaa_runtime | visaaa_control` inside a transaction
-- (lib/db withRole). So the split is DEFENSE IN DEPTH AGAINST CODE BUGS: an
-- agent/tool code path that runs under visaaa_runtime cannot, by mistake or
-- through an injected SQL fragment, touch owners, sessions, or write
-- approvals / change_events. It is NOT a defense against a compromised
-- connection string: whoever holds POSTGRES_URL can `SET ROLE visaaa_control`
-- (or just act as the owning user, which also bypasses RLS). Treat the
-- connection string as full database access. Separate LOGIN roles per
-- deployment target would be needed for a real boundary; that is future work.
--
-- RLS is enabled on every table with NO policy for Supabase's anon and
-- authenticated API roles, and their table privileges are revoked, so the
-- PostgREST/Data API exposes nothing. This app only talks to Postgres
-- server-side. The two app roles get explicit, narrow policies.
--
-- Migrations are expand-contract only and run in a serialized release step
-- (scripts/migrate.mts), never during `next build`.

------------------------------------------------------------------------
-- Roles
------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'visaaa_runtime') THEN
    CREATE ROLE visaaa_runtime NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'visaaa_control') THEN
    CREATE ROLE visaaa_control NOLOGIN NOINHERIT;
  END IF;
END $$;

-- The connection user may assume either role (SET LOCAL ROLE).
GRANT visaaa_runtime, visaaa_control TO CURRENT_USER;

GRANT USAGE ON SCHEMA public TO visaaa_runtime, visaaa_control;

------------------------------------------------------------------------
-- Shared helpers
------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION visaaa_touch_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

------------------------------------------------------------------------
-- installation: exactly one row
------------------------------------------------------------------------
CREATE TABLE installation (
  id                     smallint PRIMARY KEY DEFAULT 1 CONSTRAINT installation_single_row CHECK (id = 1),
  install_id             uuid NOT NULL DEFAULT gen_random_uuid(),
  github_repo            text CONSTRAINT installation_repo_format CHECK (github_repo ~ '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$'),
  github_installation_id bigint,
  github_app_id          bigint,
  slack_team_id          text,
  setup_state            text NOT NULL DEFAULT 'new'
                         CONSTRAINT installation_setup_state CHECK (setup_state IN ('new', 'in_progress', 'complete')),
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE installation IS 'Single row (id = 1). Repo, GitHub App installation ids, setup state, random install id used for opt-in telemetry.';
COMMENT ON COLUMN installation.install_id IS 'Random UUID, not derived from any account. Immutable once set.';

CREATE FUNCTION installation_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'installation row cannot be deleted' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.install_id <> OLD.install_id THEN
    RAISE EXCEPTION 'installation.install_id is immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER installation_guard BEFORE UPDATE OR DELETE ON installation
  FOR EACH ROW EXECUTE FUNCTION installation_guard();

------------------------------------------------------------------------
-- owners / sessions
------------------------------------------------------------------------
CREATE TABLE owners (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  github_id      bigint NOT NULL CONSTRAINT owners_github_id_key UNIQUE,
  github_login   text NOT NULL CONSTRAINT owners_login_format CHECK (github_login ~ '^[A-Za-z0-9-]{1,39}$'),
  slack_team_id  text,
  slack_user_id  text,
  role           text NOT NULL DEFAULT 'approver' CONSTRAINT owners_role CHECK (role IN ('owner', 'approver')),
  disabled_at    timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT owners_slack_pair CHECK ((slack_team_id IS NULL) = (slack_user_id IS NULL))
);
CREATE UNIQUE INDEX owners_login_lower_key ON owners (lower(github_login));
CREATE UNIQUE INDEX owners_slack_key ON owners (slack_team_id, slack_user_id) WHERE slack_user_id IS NOT NULL;
COMMENT ON TABLE owners IS 'People allowed to approve changes. Control role only.';

CREATE TABLE sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash   text NOT NULL CONSTRAINT sessions_token_hash_key UNIQUE CONSTRAINT sessions_token_hash_format CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  owner_id     uuid NOT NULL REFERENCES owners (id) ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  last_seen_at timestamptz,
  revoked_at   timestamptz,
  CONSTRAINT sessions_expiry CHECK (expires_at > created_at)
);
CREATE INDEX sessions_owner_idx ON sessions (owner_id);
CREATE INDEX sessions_expires_idx ON sessions (expires_at);
COMMENT ON TABLE sessions IS 'Web console sessions. Only the sha256 (hex) of the token is stored, never the token.';

------------------------------------------------------------------------
-- agent_runs
------------------------------------------------------------------------
CREATE TABLE agent_runs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id     text NOT NULL CONSTRAINT agent_runs_agent_id_format CHECK (agent_id ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  trigger_kind text NOT NULL CONSTRAINT agent_runs_trigger_kind CHECK (trigger_kind IN ('schedule', 'event', 'chat')),
  trigger_ref  text,
  dedupe_key   text NOT NULL CONSTRAINT agent_runs_dedupe_key_key UNIQUE CONSTRAINT agent_runs_dedupe_key_nonempty CHECK (length(dedupe_key) BETWEEN 1 AND 512),
  status       text NOT NULL DEFAULT 'queued'
               CONSTRAINT agent_runs_status CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  tainted      boolean NOT NULL DEFAULT false,
  cost_usd     numeric(12, 6) NOT NULL DEFAULT 0 CONSTRAINT agent_runs_cost_nonneg CHECK (cost_usd >= 0),
  error_code   text CONSTRAINT agent_runs_error_code_format CHECK (error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  created_at   timestamptz NOT NULL DEFAULT now(),
  started_at   timestamptz,
  finished_at  timestamptz,
  CONSTRAINT agent_runs_timing CHECK (finished_at IS NULL OR started_at IS NULL OR finished_at >= started_at)
);
CREATE INDEX agent_runs_agent_created_idx ON agent_runs (agent_id, created_at DESC);
CREATE INDEX agent_runs_status_idx ON agent_runs (status) WHERE status IN ('queued', 'running');
COMMENT ON TABLE agent_runs IS 'One row per run. dedupe_key is globally unique, so a retried trigger claims the same row (INSERT ... ON CONFLICT DO NOTHING).';
COMMENT ON COLUMN agent_runs.tainted IS 'True when the trigger was untrusted input (inbound email, webhook, non-owner message, fetched web content).';

------------------------------------------------------------------------
-- approvals: single use, expiring, bound
------------------------------------------------------------------------
CREATE TABLE approvals (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash     text NOT NULL CONSTRAINT approvals_token_hash_key UNIQUE CONSTRAINT approvals_token_hash_format CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  repo           text NOT NULL CONSTRAINT approvals_repo_format CHECK (repo ~ '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$'),
  pr             integer NOT NULL CONSTRAINT approvals_pr_positive CHECK (pr > 0),
  head_sha       text NOT NULL CONSTRAINT approvals_head_sha_format CHECK (head_sha ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
  base_sha       text NOT NULL CONSTRAINT approvals_base_sha_format CHECK (base_sha ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
  policy_version text NOT NULL CONSTRAINT approvals_policy_version_nonempty CHECK (length(policy_version) BETWEEN 1 AND 128),
  card_digest    text NOT NULL CONSTRAINT approvals_card_digest_format CHECK (card_digest ~ '^[0-9a-f]{64}$'),
  run_id         uuid REFERENCES agent_runs (id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL,
  consumed_at    timestamptz,
  consumed_by    uuid REFERENCES owners (id) ON DELETE SET NULL,
  CONSTRAINT approvals_expiry CHECK (expires_at > created_at),
  CONSTRAINT approvals_consumed_order CHECK (consumed_at IS NULL OR consumed_at >= created_at)
);
CREATE INDEX approvals_pr_idx ON approvals (repo, pr);
CREATE INDEX approvals_expires_idx ON approvals (expires_at) WHERE consumed_at IS NULL;
COMMENT ON TABLE approvals IS 'Single-use approval grants. Consume with one atomic UPDATE ... WHERE consumed_at IS NULL AND expires_at > now() AND <binding> RETURNING.';
COMMENT ON COLUMN approvals.token_hash IS 'sha256 (hex) of the bearer token. The token itself is never stored.';
COMMENT ON COLUMN approvals.card_digest IS 'sha256 (hex) of the approval card the owner saw. A changed card means a different digest means no match.';

------------------------------------------------------------------------
-- change_events: append-only
------------------------------------------------------------------------
CREATE TABLE change_events (
  id       bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at       timestamptz NOT NULL DEFAULT now(),
  kind     text NOT NULL CONSTRAINT change_events_kind
           CHECK (kind IN ('proposed', 'classified', 'approved', 'merged', 'paused', 'restored', 'rejected')),
  repo     text CONSTRAINT change_events_repo_format CHECK (repo ~ '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$'),
  pr       integer CONSTRAINT change_events_pr_positive CHECK (pr > 0),
  head_sha text CONSTRAINT change_events_head_sha_format CHECK (head_sha ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
  lane     text CONSTRAINT change_events_lane CHECK (lane IN ('auto', 'owner', 'developer')),
  agent_id text,
  run_id   uuid,
  actor    text NOT NULL CONSTRAINT change_events_actor_nonempty CHECK (length(actor) BETWEEN 1 AND 128),
  detail   jsonb NOT NULL DEFAULT '{}'::jsonb CONSTRAINT change_events_detail_object CHECK (jsonb_typeof(detail) = 'object')
);
CREATE INDEX change_events_pr_idx ON change_events (repo, pr, id);
CREATE INDEX change_events_at_idx ON change_events (at);
COMMENT ON TABLE change_events IS 'Append-only timeline. UPDATE, DELETE and TRUNCATE are blocked by trigger and privileges. run_id deliberately has no FK so run retention never touches the audit trail.';

CREATE FUNCTION change_events_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'change_events is append-only (% blocked)', TG_OP USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER change_events_no_update_delete BEFORE UPDATE OR DELETE ON change_events
  FOR EACH ROW EXECUTE FUNCTION change_events_append_only();
CREATE TRIGGER change_events_no_truncate BEFORE TRUNCATE ON change_events
  FOR EACH STATEMENT EXECUTE FUNCTION change_events_append_only();

------------------------------------------------------------------------
-- outbox
------------------------------------------------------------------------
CREATE TABLE outbox (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dedupe_key      text NOT NULL CONSTRAINT outbox_dedupe_key_key UNIQUE CONSTRAINT outbox_dedupe_key_nonempty CHECK (length(dedupe_key) BETWEEN 1 AND 512),
  run_id          uuid REFERENCES agent_runs (id) ON DELETE SET NULL,
  channel         text NOT NULL CONSTRAINT outbox_channel CHECK (channel IN ('slack', 'email', 'web')),
  kind            text NOT NULL CONSTRAINT outbox_kind_nonempty CHECK (length(kind) BETWEEN 1 AND 64),
  payload         jsonb NOT NULL CONSTRAINT outbox_payload_object CHECK (jsonb_typeof(payload) = 'object'),
  status          text NOT NULL DEFAULT 'pending'
                  CONSTRAINT outbox_status CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'dead')),
  attempts        integer NOT NULL DEFAULT 0 CONSTRAINT outbox_attempts_nonneg CHECK (attempts >= 0),
  max_attempts    integer NOT NULL DEFAULT 5 CONSTRAINT outbox_max_attempts_pos CHECK (max_attempts > 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  sent_at         timestamptz,
  CONSTRAINT outbox_sent_consistent CHECK ((status = 'sent') = (sent_at IS NOT NULL))
);
CREATE INDEX outbox_due_idx ON outbox (next_attempt_at) WHERE status IN ('pending', 'failed');
CREATE TRIGGER outbox_touch BEFORE UPDATE ON outbox FOR EACH ROW EXECUTE FUNCTION visaaa_touch_updated_at();
COMMENT ON TABLE outbox IS 'Side effects (Slack post, email). dedupe_key makes enqueue idempotent.';

------------------------------------------------------------------------
-- spend_ledger: reserve, then settle or release
------------------------------------------------------------------------
CREATE TABLE spend_ledger (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id       uuid REFERENCES agent_runs (id) ON DELETE SET NULL,
  agent_id     text NOT NULL,
  day          date NOT NULL DEFAULT ((now() AT TIME ZONE 'UTC')::date),
  state        text NOT NULL DEFAULT 'reserved'
               CONSTRAINT spend_ledger_state CHECK (state IN ('reserved', 'settled', 'released')),
  reserved_usd numeric(12, 6) NOT NULL CONSTRAINT spend_ledger_reserved_pos CHECK (reserved_usd > 0),
  settled_usd  numeric(12, 6) CONSTRAINT spend_ledger_settled_nonneg CHECK (settled_usd >= 0),
  note         text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT spend_ledger_state_amounts CHECK ((state = 'settled') = (settled_usd IS NOT NULL))
);
CREATE INDEX spend_ledger_day_idx ON spend_ledger (day, state);
CREATE INDEX spend_ledger_run_idx ON spend_ledger (run_id);
CREATE TRIGGER spend_ledger_touch BEFORE UPDATE ON spend_ledger FOR EACH ROW EXECUTE FUNCTION visaaa_touch_updated_at();
COMMENT ON TABLE spend_ledger IS 'Reserve before a call, then settle with the actual cost or release. Daily committed spend = sum(reserved_usd where reserved) + sum(settled_usd where settled), by UTC day.';

------------------------------------------------------------------------
-- pauses
------------------------------------------------------------------------
CREATE TABLE pauses (
  agent_id   text PRIMARY KEY CONSTRAINT pauses_agent_id_format CHECK (agent_id = '*' OR agent_id ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  paused     boolean NOT NULL DEFAULT true,
  reason     text,
  paused_by  text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER pauses_touch BEFORE UPDATE ON pauses FOR EACH ROW EXECUTE FUNCTION visaaa_touch_updated_at();
COMMENT ON TABLE pauses IS 'Agent id to paused flag, checked at the side-effect boundary. The agent id ''*'' pauses every agent. Written by the control role only, so an agent cannot unpause itself.';

------------------------------------------------------------------------
-- brain
------------------------------------------------------------------------
CREATE TABLE brain_facts (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  section    text NOT NULL CONSTRAINT brain_facts_section_format CHECK (section ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  key        text NOT NULL CONSTRAINT brain_facts_key_nonempty CHECK (length(key) BETWEEN 1 AND 256),
  value      jsonb NOT NULL,
  source     text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT brain_facts_section_key_key UNIQUE (section, key)
);
CREATE TRIGGER brain_facts_touch BEFORE UPDATE ON brain_facts FOR EACH ROW EXECUTE FUNCTION visaaa_touch_updated_at();
COMMENT ON TABLE brain_facts IS 'Structured business facts, by brain section. Owner knowledge is never stored in Git.';

CREATE TABLE brain_documents (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  section      text NOT NULL CONSTRAINT brain_documents_section_format CHECK (section ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  title        text NOT NULL CONSTRAINT brain_documents_title_nonempty CHECK (length(title) BETWEEN 1 AND 256),
  content_type text NOT NULL DEFAULT 'text/markdown',
  body         text NOT NULL,
  sha256       text NOT NULL CONSTRAINT brain_documents_sha256_format CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT brain_documents_section_title_key UNIQUE (section, title)
);
CREATE TRIGGER brain_documents_touch BEFORE UPDATE ON brain_documents FOR EACH ROW EXECUTE FUNCTION visaaa_touch_updated_at();
COMMENT ON TABLE brain_documents IS 'Longer documents (brand book, policies) by brain section.';

------------------------------------------------------------------------
-- telemetry_daily: local aggregates, one row per UTC day, task and model
------------------------------------------------------------------------
CREATE TABLE telemetry_daily (
  day           date NOT NULL,
  task          text NOT NULL CONSTRAINT telemetry_daily_task_format CHECK (task ~ '^[a-z0-9][a-z0-9._-]{0,47}$'),
  model         text NOT NULL CONSTRAINT telemetry_daily_model_format CHECK (model ~ '^[a-z0-9-]{1,32}/[a-z0-9.-]{1,64}$'),
  calls         bigint NOT NULL DEFAULT 0 CHECK (calls >= 0),
  failed        bigint NOT NULL DEFAULT 0 CHECK (failed >= 0),
  input_tokens  bigint NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens bigint NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  usd           numeric(14, 6) NOT NULL DEFAULT 0 CHECK (usd >= 0),
  p50_ms        integer CHECK (p50_ms >= 0),
  approved      bigint NOT NULL DEFAULT 0 CHECK (approved >= 0),
  rejected      bigint NOT NULL DEFAULT 0 CHECK (rejected >= 0),
  edited        bigint NOT NULL DEFAULT 0 CHECK (edited >= 0),
  retried       bigint NOT NULL DEFAULT 0 CHECK (retried >= 0),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (day, task, model)
);
CREATE TRIGGER telemetry_daily_touch BEFORE UPDATE ON telemetry_daily FOR EACH ROW EXECUTE FUNCTION visaaa_touch_updated_at();
COMMENT ON TABLE telemetry_daily IS 'Local aggregates only: identifiers, counts and costs, no content. A telemetry payload is built from these (plus counts from agent_runs / change_events) only when telemetry is on.';

------------------------------------------------------------------------
-- Row level security: on everywhere, no policy for anon/authenticated
------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['installation','owners','sessions','agent_runs','approvals','change_events',
                           'outbox','spend_ledger','pauses','brain_facts','brain_documents','telemetry_daily']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;

-- visaaa_control: every row of every table (operations are still bounded by GRANTs below).
CREATE POLICY control_all ON installation     FOR ALL TO visaaa_control USING (true) WITH CHECK (true);
CREATE POLICY control_all ON owners           FOR ALL TO visaaa_control USING (true) WITH CHECK (true);
CREATE POLICY control_all ON sessions         FOR ALL TO visaaa_control USING (true) WITH CHECK (true);
CREATE POLICY control_all ON agent_runs       FOR ALL TO visaaa_control USING (true) WITH CHECK (true);
CREATE POLICY control_all ON approvals        FOR ALL TO visaaa_control USING (true) WITH CHECK (true);
CREATE POLICY control_all ON change_events    FOR ALL TO visaaa_control USING (true) WITH CHECK (true);
CREATE POLICY control_all ON outbox           FOR ALL TO visaaa_control USING (true) WITH CHECK (true);
CREATE POLICY control_all ON spend_ledger     FOR ALL TO visaaa_control USING (true) WITH CHECK (true);
CREATE POLICY control_all ON pauses           FOR ALL TO visaaa_control USING (true) WITH CHECK (true);
CREATE POLICY control_all ON brain_facts      FOR ALL TO visaaa_control USING (true) WITH CHECK (true);
CREATE POLICY control_all ON brain_documents  FOR ALL TO visaaa_control USING (true) WITH CHECK (true);
CREATE POLICY control_all ON telemetry_daily  FOR ALL TO visaaa_control USING (true) WITH CHECK (true);

-- visaaa_runtime: runtime tables only. No policy on installation, owners, sessions.
CREATE POLICY runtime_all  ON agent_runs      FOR ALL    TO visaaa_runtime USING (true) WITH CHECK (true);
CREATE POLICY runtime_all  ON outbox          FOR ALL    TO visaaa_runtime USING (true) WITH CHECK (true);
CREATE POLICY runtime_all  ON spend_ledger    FOR ALL    TO visaaa_runtime USING (true) WITH CHECK (true);
CREATE POLICY runtime_all  ON brain_facts     FOR ALL    TO visaaa_runtime USING (true) WITH CHECK (true);
CREATE POLICY runtime_all  ON brain_documents FOR ALL    TO visaaa_runtime USING (true) WITH CHECK (true);
CREATE POLICY runtime_all  ON telemetry_daily FOR ALL    TO visaaa_runtime USING (true) WITH CHECK (true);
CREATE POLICY runtime_read ON approvals       FOR SELECT TO visaaa_runtime USING (true);
CREATE POLICY runtime_read ON change_events   FOR SELECT TO visaaa_runtime USING (true);
CREATE POLICY runtime_read ON pauses          FOR SELECT TO visaaa_runtime USING (true);

------------------------------------------------------------------------
-- Grants
------------------------------------------------------------------------
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;

-- Supabase API roles: nothing, now and for future tables created by this user.
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I', r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I', r);
    END IF;
  END LOOP;
END $$;

-- visaaa_runtime: agents and tools.
GRANT SELECT, INSERT, UPDATE ON agent_runs, outbox, spend_ledger, telemetry_daily TO visaaa_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON brain_facts, brain_documents TO visaaa_runtime;
GRANT SELECT ON approvals, change_events, pauses TO visaaa_runtime;
-- No access at all: installation, owners, sessions, vault.*

-- visaaa_control: gatekeeper, setup, auth, approval endpoints.
GRANT SELECT, INSERT, UPDATE ON installation, approvals, pauses, telemetry_daily TO visaaa_control;
GRANT SELECT, INSERT, UPDATE, DELETE ON owners, sessions, outbox, brain_facts, brain_documents TO visaaa_control;
GRANT SELECT, INSERT, UPDATE ON agent_runs, spend_ledger TO visaaa_control;
GRANT SELECT, INSERT ON change_events TO visaaa_control;  -- append-only: no UPDATE/DELETE/TRUNCATE for anyone
REVOKE UPDATE, DELETE, TRUNCATE ON change_events FROM PUBLIC, visaaa_runtime, visaaa_control;

-- Supabase Vault (secrets): control only. The schema is absent on plain Postgres.
-- lib/secrets.ts reads Vault as the connection's own user today, so the grants to
-- visaaa_control are best-effort: on Supabase the connecting user may hold Vault
-- privileges without the right to pass them on, and that must not stop setup.
-- Keeping runtime out of Vault is not best-effort: it fails loudly.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'vault') THEN
    BEGIN
      EXECUTE 'GRANT USAGE ON SCHEMA vault TO visaaa_control';
      IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = 'vault' AND c.relname = 'decrypted_secrets') THEN
        EXECUTE 'GRANT SELECT ON vault.decrypted_secrets TO visaaa_control';
      END IF;
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE WARNING 'visaaa: could not grant Vault access to visaaa_control (%); secrets are read as the connection user', SQLERRM;
    END;
    EXECUTE 'REVOKE ALL ON SCHEMA vault FROM visaaa_runtime';
  END IF;
END $$;
