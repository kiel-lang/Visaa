import "server-only";
import { z } from "zod";
import type { EventDedupeStore } from "../channels/types";
import { withRole } from "./index";

const Key = z.string().min(1).max(512);
const Ttl = z.number().int().positive().max(30 * 24 * 60 * 60);

/**
 * EventDedupeStore on `inbound_dedupe`. A claim inserts the key, or takes
 * over an expired one; a live key means "seen". Control role (the inbound
 * routes are verified control code).
 */
export const dbEventDedupe: EventDedupeStore = {
  async claim(key, ttlSeconds) {
    const k = Key.parse(key);
    const ttl = Ttl.parse(ttlSeconds);
    return withRole("visaaa_control", async (tx) => {
      const rows = await tx`
        INSERT INTO inbound_dedupe (key, expires_at) VALUES (${k}, now() + make_interval(secs => ${ttl}))
        ON CONFLICT (key) DO UPDATE SET expires_at = EXCLUDED.expires_at, created_at = now()
          WHERE inbound_dedupe.expires_at <= now()
        RETURNING key`;
      // Opportunistic cleanup, about one claim in fifty.
      if (Math.random() < 0.02) await tx`DELETE FROM inbound_dedupe WHERE expires_at < now() - interval '1 day'`;
      return rows.length > 0;
    });
  },
  async release(key) {
    const k = Key.parse(key);
    await withRole("visaaa_control", (tx) => tx`DELETE FROM inbound_dedupe WHERE key = ${k}`);
  },
};
