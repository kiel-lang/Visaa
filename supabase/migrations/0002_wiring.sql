-- 0002_wiring: tables and columns for the end-to-end loop.
--
--   proposals        head SHA -> taint, written when the agent app opens a PR
--   audit_log        capability allow/deny decisions (append-only)
--   drafts           email drafts the owner reviews
--   inbound_dedupe   Slack (and other inbound) event ids, with expiry
--   approval_messages where each approval card was posted (Slack ts), so it can be updated
--   approvals        + card, snoozed_until, superseded_at, decision
--   outbox           + agent_id (pause check at send time), sent_ref
--   agent_runs       + model, error_message
--   change_events    kind list extended for gatekeeper outcomes
--
-- Expand only: every change adds a table, a nullable column, or widens a
-- CHECK. Nothing is dropped or narrowed.
--
-- WHO WRITES proposals (decision): the control role, through plain grants.
-- `openPr` in lib/agents/deps-db.ts needs the agent GitHub App private key
-- from Vault, which only control code may read, so it already runs as
-- control. The runtime role gets no access at all to proposals: an agent
-- code path cannot record or rewrite taint. Taint can only go from false to
-- true (trigger below), and the head SHA is immutable.

------------------------------------------------------------------------
-- proposals
------------------------------------------------------------------------
CREATE TABLE proposals (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  head_sha      text NOT NULL CONSTRAINT proposals_head_sha_key UNIQUE
                CONSTRAINT proposals_head_sha_format CHECK (head_sha ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
  dedupe_key    text NOT NULL CONSTRAINT proposals_dedupe_key_key UNIQUE
                CONSTRAINT proposals_dedupe_key_nonempty CHECK (length(dedupe_key) BETWEEN 1 AND 512),
  repo          text NOT NULL CONSTRAINT proposals_repo_format CHECK (repo ~ '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$'),
  branch        text NOT NULL CONSTRAINT proposals_branch_format CHECK (branch ~ '^visaaa/[a-z0-9][a-z0-9_-]{0,63}-[0-9a-f]{8,16}$'),
  pr            integer CONSTRAINT proposals_pr_positive CHECK (pr > 0),
  agent_id      text NOT NULL CONSTRAINT proposals_agent_id_format CHECK (agent_id ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  run_id        uuid,
  tainted       boolean NOT NULL,
  taint_reasons text[] NOT NULL DEFAULT '{}',
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX proposals_pr_idx ON proposals (repo, pr);
COMMENT ON TABLE proposals IS 'One row per commit the agent app pushed for a PR. The gatekeeper reads taint by head SHA; an unknown head is tainted. Control role only.';
COMMENT ON COLUMN proposals.run_id IS 'Agent run that proposed it. No FK, like change_events, so run retention never touches it.';

CREATE FUNCTION proposals_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.head_sha <> OLD.head_sha OR NEW.dedupe_key <> OLD.dedupe_key THEN
    RAISE EXCEPTION 'proposals.head_sha and dedupe_key are immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.tainted AND NOT NEW.tainted THEN
    RAISE EXCEPTION 'a tainted proposal cannot be untainted' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER proposals_guard BEFORE UPDATE ON proposals FOR EACH ROW EXECUTE FUNCTION proposals_guard();

------------------------------------------------------------------------
-- audit_log: capability decisions, append-only
------------------------------------------------------------------------
CREATE TABLE audit_log (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at         timestamptz NOT NULL DEFAULT now(),
  agent_id   text NOT NULL CONSTRAINT audit_log_agent_id_format CHECK (agent_id ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  run_id     text NOT NULL CONSTRAINT audit_log_run_id_len CHECK (length(run_id) BETWEEN 1 AND 128),
  outcome    text NOT NULL CONSTRAINT audit_log_outcome CHECK (outcome IN ('allowed', 'denied')),
  capability text NOT NULL CONSTRAINT audit_log_capability_len CHECK (length(capability) BETWEEN 1 AND 64),
  reason     text NOT NULL CONSTRAINT audit_log_reason_len CHECK (length(reason) <= 1000),
  target     text CONSTRAINT audit_log_target_len CHECK (length(target) <= 300)
);
CREATE INDEX audit_log_agent_at_idx ON audit_log (agent_id, at DESC);
COMMENT ON TABLE audit_log IS 'Capability allow/deny decisions at the tool boundary. Targets (channel, host, path) only, never content. Append-only.';

CREATE FUNCTION audit_log_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only (% blocked)', TG_OP USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER audit_log_no_update_delete BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_append_only();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_append_only();

------------------------------------------------------------------------
-- drafts
------------------------------------------------------------------------
CREATE TABLE drafts (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dedupe_key   text NOT NULL CONSTRAINT drafts_dedupe_key_key UNIQUE
               CONSTRAINT drafts_dedupe_key_nonempty CHECK (length(dedupe_key) BETWEEN 1 AND 512),
  agent_id     text NOT NULL CONSTRAINT drafts_agent_id_format CHECK (agent_id ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  run_id       uuid,
  to_addresses text[] NOT NULL CONSTRAINT drafts_to_count CHECK (cardinality(to_addresses) BETWEEN 1 AND 20),
  subject      text NOT NULL CONSTRAINT drafts_subject_len CHECK (length(subject) BETWEEN 1 AND 200),
  body         text NOT NULL CONSTRAINT drafts_body_len CHECK (length(body) BETWEEN 1 AND 20000),
  status       text NOT NULL DEFAULT 'draft' CONSTRAINT drafts_status CHECK (status IN ('draft', 'sent', 'discarded')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX drafts_status_idx ON drafts (status, created_at DESC);
CREATE TRIGGER drafts_touch BEFORE UPDATE ON drafts FOR EACH ROW EXECUTE FUNCTION visaaa_touch_updated_at();
COMMENT ON TABLE drafts IS 'Email drafts written by agents. Drafting never sends; the owner reviews them.';

------------------------------------------------------------------------
-- inbound_dedupe
------------------------------------------------------------------------
CREATE TABLE inbound_dedupe (
  key        text PRIMARY KEY CONSTRAINT inbound_dedupe_key_len CHECK (length(key) BETWEEN 1 AND 512),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX inbound_dedupe_expires_idx ON inbound_dedupe (expires_at);
COMMENT ON TABLE inbound_dedupe IS 'Inbound event ids already handed off (e.g. slack:event:<id>). A key may be claimed again once expired.';

------------------------------------------------------------------------
-- approvals: card, snooze, supersede, decision; where cards were posted
------------------------------------------------------------------------
ALTER TABLE approvals
  ADD COLUMN card          jsonb CONSTRAINT approvals_card_object CHECK (card IS NULL OR jsonb_typeof(card) = 'object'),
  ADD COLUMN snoozed_until timestamptz,
  ADD COLUMN superseded_at timestamptz,
  ADD COLUMN decision      text CONSTRAINT approvals_decision CHECK (decision IN ('allowed', 'rejected'));
CREATE INDEX approvals_pending_idx ON approvals (created_at DESC) WHERE consumed_at IS NULL AND superseded_at IS NULL;
COMMENT ON COLUMN approvals.card IS 'The ApprovalCard shown to owners, without its token id (the token is never stored).';
COMMENT ON COLUMN approvals.snoozed_until IS '"Ask me later": hidden from the inbox until then. Still unconsumed.';
COMMENT ON COLUMN approvals.superseded_at IS 'Set when a newer approval for the same PR replaced this one.';

CREATE TABLE approval_messages (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  approval_id  uuid NOT NULL REFERENCES approvals (id) ON DELETE CASCADE,
  channel      text NOT NULL CONSTRAINT approval_messages_channel CHECK (channel IN ('slack', 'web')),
  conversation text NOT NULL CONSTRAINT approval_messages_conversation_len CHECK (length(conversation) BETWEEN 1 AND 128),
  message_id   text NOT NULL CONSTRAINT approval_messages_message_id_len CHECK (length(message_id) BETWEEN 1 AND 128),
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT approval_messages_unique UNIQUE (approval_id, channel, conversation, message_id)
);
CREATE INDEX approval_messages_approval_idx ON approval_messages (approval_id);
COMMENT ON TABLE approval_messages IS 'Where each approval card was posted, so its buttons can be replaced by the outcome. Control only.';

------------------------------------------------------------------------
-- outbox / agent_runs: new nullable columns
------------------------------------------------------------------------
ALTER TABLE outbox
  ADD COLUMN agent_id text CONSTRAINT outbox_agent_id_format CHECK (agent_id ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  ADD COLUMN sent_ref jsonb CONSTRAINT outbox_sent_ref_object CHECK (sent_ref IS NULL OR jsonb_typeof(sent_ref) = 'object');
COMMENT ON COLUMN outbox.agent_id IS 'Agent that produced the side effect; the dispatcher holds it while that agent (or *) is paused.';

ALTER TABLE agent_runs
  ADD COLUMN model         text CONSTRAINT agent_runs_model_len CHECK (length(model) <= 128),
  ADD COLUMN error_message text CONSTRAINT agent_runs_error_message_len CHECK (length(error_message) <= 1000);

------------------------------------------------------------------------
-- change_events: more kinds (widened CHECK)
------------------------------------------------------------------------
ALTER TABLE change_events DROP CONSTRAINT change_events_kind;
ALTER TABLE change_events ADD CONSTRAINT change_events_kind CHECK (kind IN (
  'proposed', 'classified', 'approved', 'merged', 'paused', 'restored', 'rejected',
  'approval_requested', 'approval_stale', 'merge_failed', 'snoozed', 'note'));

------------------------------------------------------------------------
-- RLS and policies
------------------------------------------------------------------------
ALTER TABLE proposals         ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log         ENABLE ROW LEVEL SECURITY;
ALTER TABLE drafts            ENABLE ROW LEVEL SECURITY;
ALTER TABLE inbound_dedupe    ENABLE ROW LEVEL SECURITY;
ALTER TABLE approval_messages ENABLE ROW LEVEL SECURITY;

CREATE POLICY control_all ON proposals         FOR ALL TO visaaa_control USING (true) WITH CHECK (true);
CREATE POLICY control_all ON audit_log         FOR ALL TO visaaa_control USING (true) WITH CHECK (true);
CREATE POLICY control_all ON drafts            FOR ALL TO visaaa_control USING (true) WITH CHECK (true);
CREATE POLICY control_all ON inbound_dedupe    FOR ALL TO visaaa_control USING (true) WITH CHECK (true);
CREATE POLICY control_all ON approval_messages FOR ALL TO visaaa_control USING (true) WITH CHECK (true);

CREATE POLICY runtime_all ON audit_log FOR ALL TO visaaa_runtime USING (true) WITH CHECK (true);
CREATE POLICY runtime_all ON drafts    FOR ALL TO visaaa_runtime USING (true) WITH CHECK (true);

------------------------------------------------------------------------
-- Grants
------------------------------------------------------------------------
REVOKE ALL ON proposals, audit_log, drafts, inbound_dedupe, approval_messages FROM PUBLIC;
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON proposals, audit_log, drafts, inbound_dedupe, approval_messages FROM %I', r);
    END IF;
  END LOOP;
END $$;

-- visaaa_runtime: append audit, write drafts. No proposals, inbound_dedupe or approval_messages.
GRANT SELECT, INSERT ON audit_log, drafts TO visaaa_runtime;

-- visaaa_control
GRANT SELECT, INSERT ON proposals TO visaaa_control;
GRANT UPDATE (pr, tainted, taint_reasons, updated_at) ON proposals TO visaaa_control;
GRANT SELECT ON audit_log TO visaaa_control;
GRANT SELECT, UPDATE, DELETE ON drafts TO visaaa_control;
GRANT SELECT, INSERT, UPDATE, DELETE ON inbound_dedupe, approval_messages TO visaaa_control;
REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM PUBLIC, visaaa_runtime, visaaa_control;
