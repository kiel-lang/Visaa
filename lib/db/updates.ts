import "server-only";
import { z } from "zod";
import { withRole } from "./index";
import { ConsolePayloadSchema } from "./runtime";

/**
 * The owner's Updates feed: web console posts the dispatcher has delivered.
 * Read as visaaa_control (the console role, like the approvals inbox).
 */

export type Update = { id: string; agentId: string | null; title: string | null; text: string; sentAt: Date };

const RowSchema = z.object({
  id: z.uuid(),
  agent_id: z.string().nullable(),
  payload: z.unknown(),
  sent_at: z.date(),
});

export async function listUpdates({ limit = 50 }: { limit?: number } = {}): Promise<Update[]> {
  const n = Math.max(1, Math.min(200, Math.floor(limit)));
  return withRole("visaaa_control", async (tx) => {
    const rows = await tx`
      SELECT id, agent_id, payload, sent_at FROM outbox
       WHERE channel = 'web' AND kind = 'console.post' AND status = 'sent'
       ORDER BY sent_at DESC, id DESC
       LIMIT ${n}`;
    const out: Update[] = [];
    for (const r of rows) {
      const row = RowSchema.parse(r);
      const p = ConsolePayloadSchema.safeParse(row.payload);
      if (!p.success) continue; // a malformed row is skipped, never rendered
      out.push({ id: row.id, agentId: row.agent_id, title: p.data.title ?? null, text: p.data.text, sentAt: row.sent_at });
    }
    return out;
  });
}
