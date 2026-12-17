-- 0004_console_chat: the owner's web chat conversation. Expand only.
--
-- One row per owner: the conversation is an ordered list of AI SDK UI
-- messages (jsonb). The app keeps the newest 200. Clearing it ("Start over")
-- deletes the row; brain facts are separate and untouched.

CREATE TABLE console_chats (
  owner_id   uuid PRIMARY KEY REFERENCES owners (id) ON DELETE CASCADE,
  messages   jsonb NOT NULL DEFAULT '[]'::jsonb CONSTRAINT console_chats_messages_array CHECK (jsonb_typeof(messages) = 'array'),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER console_chats_touch BEFORE UPDATE ON console_chats FOR EACH ROW EXECUTE FUNCTION visaaa_touch_updated_at();
COMMENT ON TABLE console_chats IS 'The owner''s console chat history, one row per owner. Control role only; capped by the app.';

ALTER TABLE console_chats ENABLE ROW LEVEL SECURITY;
CREATE POLICY control_all ON console_chats FOR ALL TO visaaa_control USING (true) WITH CHECK (true);
-- No policy for anon/authenticated or visaaa_runtime: agents never read the owner's chat.
GRANT SELECT, INSERT, UPDATE, DELETE ON console_chats TO visaaa_control;
