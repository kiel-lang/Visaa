import { z } from "zod";

export type ChannelId = "slack" | "web";

export type OwnerRef = {
  /** Owner id from the `owners` table. */
  id: string;
  githubLogin?: string;
};

export type Recipient =
  | { channel: "slack"; channelId: string; threadTs?: string }
  | { channel: "web"; ownerId: string };

export type OutboundMessage = {
  /** Plain text. The channel escapes it for its own markup. */
  text: string;
  /** Idempotency key for the outbox row that produced this message. */
  dedupeKey?: string;
};

/** Where a sent message lives, so it can be updated later. */
export type SentRef = {
  channel: ChannelId;
  /** Slack: channel id. Web: owner id. */
  conversation: string;
  /** Slack: message `ts`. Web: approval id. */
  id: string;
};

export type ApprovalState = "approved" | "rejected" | "expired";

export interface Channel {
  id: ChannelId;
  send(to: Recipient, message: OutboundMessage): Promise<SentRef>;
  requestApproval(to: Recipient, card: ApprovalCard): Promise<SentRef>;
  updateApproval(ref: SentRef, state: ApprovalState): Promise<void>;
}

export const APPROVAL_ACTIONS = ["allow", "reject", "later"] as const;
export type ApprovalAction = (typeof APPROVAL_ACTIONS)[number];

/** Opaque, single-use approval token id. Carries no parameters. */
export const TokenIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16,128}$/, "invalid approval token id");

export const ApprovalFactSchema = z.object({
  label: z.string().min(1).max(100),
  before: z.string().max(2000).optional(),
  after: z.string().max(2000),
});

/**
 * Everything on an approval card is deterministic data built from the
 * approval row, except `agentNote`, which is unverified model text and is
 * always rendered labeled as such.
 */
export const ApprovalCardSchema = z.object({
  /** The approval token the buttons act on. Never parameters. */
  tokenId: TokenIdSchema,
  title: z.string().min(1).max(150),
  lane: z.enum(["auto", "owner", "developer"]),
  facts: z.array(ApprovalFactSchema).max(20),
  /** Things that can't be undone once allowed. */
  irreversible: z.array(z.string().max(500)).max(10),
  /** Unverified text written by a model. Optional. */
  agentNote: z.string().max(4000).optional(),
  actions: z.array(z.enum(APPROVAL_ACTIONS)).min(1).max(3),
});
export type ApprovalCard = z.infer<typeof ApprovalCardSchema>;
export type ApprovalFact = z.infer<typeof ApprovalFactSchema>;

export type InboundMessage = {
  channel: ChannelId;
  /** Present only when the sender was matched to an owner. */
  owner?: OwnerRef;
  text: string;
  /** Slack: `{channel}:{thread_ts}`. Web: conversation id. */
  threadRef: string;
  /** True only for a verified owner. Anything else taints runs it triggers. */
  trusted: boolean;
};

// --- Dependencies other tracks implement ---------------------------------

export type SecretName = "slack.bot_token" | "slack.signing_secret";
/** Reads a secret (backed by `lib/secrets`, control code only). */
export type GetSecret = (name: SecretName) => Promise<string>;

/** Event dedupe, backed by our DB (for example a unique-key insert). */
export interface EventDedupeStore {
  /** Returns true if this key was not seen before (and records it). */
  claim(key: string, ttlSeconds: number): Promise<boolean>;
  /** Forget a claimed key, used when the hand-off failed and Slack should retry. */
  release(key: string): Promise<void>;
}

export type SlackUserRef = { teamId?: string; userId: string };

/** Consumes the approval token. Implemented by the DB layer. */
export type OnApprovalAction = (tokenId: string, action: ApprovalAction, slackUser: SlackUserRef) => Promise<void>;

/** Pending approvals for the web inbox. */
export interface InboxDataSource {
  listPending(): Promise<ApprovalCard[]>;
}
