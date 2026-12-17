import type { EventDedupeStore, GetSecret, InboxDataSource, OnApprovalAction } from "./types";

/**
 * Where other tracks plug their implementations in. Nothing is wired by
 * default: until `configureChannels()` is called at startup, the Slack
 * routes answer 503 and the inbox shows that it is not connected.
 *
 * - getSecret:        lib/secrets (Vault), control code only
 * - dedupe:           a DB-backed unique-key store
 * - onApprovalAction: consumes the approval row atomically (DB layer)
 * - inbox:            lists pending `approvals` rows as ApprovalCards
 */
export type ChannelDeps = {
  getSecret: GetSecret;
  dedupe: EventDedupeStore;
  onApprovalAction: OnApprovalAction;
  inbox: InboxDataSource;
};

let current: Partial<ChannelDeps> = {};

export function configureChannels(deps: Partial<ChannelDeps>): void {
  current = { ...current, ...deps };
}

export function channelDeps(): Partial<ChannelDeps> {
  return current;
}

export const notConfigured = () => Response.json({ error: "channel dependencies not configured" }, { status: 503 });
