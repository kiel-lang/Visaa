import "server-only";
import { z } from "zod";
import { withRole } from "../db";

/** The console chat history: one conversation per owner, newest MAX_STORED_MESSAGES kept. */

export const MAX_STORED_MESSAGES = 200;

export type ChatStore = {
  /** Stored UI messages (unvalidated), oldest first. Empty when there is no conversation. */
  load(ownerId: string): Promise<unknown[]>;
  save(ownerId: string, messages: unknown[]): Promise<void>;
  clear(ownerId: string): Promise<void>;
};

const OwnerId = z.uuid();

export const dbChatStore: ChatStore = {
  async load(ownerId) {
    const id = OwnerId.parse(ownerId);
    const rows = await withRole("visaaa_control", (tx) => tx`SELECT messages FROM console_chats WHERE owner_id = ${id}`);
    const parsed = z.array(z.unknown()).safeParse(rows[0]?.messages);
    return parsed.success ? parsed.data : [];
  },
  async save(ownerId, messages) {
    const id = OwnerId.parse(ownerId);
    const kept = messages.slice(-MAX_STORED_MESSAGES);
    await withRole("visaaa_control", (tx) => tx`
      INSERT INTO console_chats (owner_id, messages) VALUES (${id}, ${tx.json(kept as never)})
      ON CONFLICT (owner_id) DO UPDATE SET messages = EXCLUDED.messages`);
  },
  async clear(ownerId) {
    const id = OwnerId.parse(ownerId);
    await withRole("visaaa_control", (tx) => tx`DELETE FROM console_chats WHERE owner_id = ${id}`);
  },
};
