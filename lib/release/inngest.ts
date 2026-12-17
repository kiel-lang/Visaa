import type { Inngest } from "inngest";
import { RELEASE_EVENT, releaseMigrate } from "./migrate";

/**
 * `visaaa/release.migrate`: sent by the setup wizard's "Apply updates"
 * button, and checked every 15 minutes by cron (a no-op unless migrations
 * are pending). One at a time; the migrator's advisory lock serializes too.
 */
export function createReleaseFunction(client: Inngest) {
  return client.createFunction(
    {
      id: "release-migrate",
      name: "Release: apply database updates",
      triggers: [{ event: RELEASE_EVENT }, { cron: "*/15 * * * *" }],
      retries: 2,
      concurrency: { limit: 1 },
    },
    async ({ event, step }) => {
      const fromButton = event.name === RELEASE_EVENT;
      const actor = fromButton && typeof event.data?.requestedBy === "string" ? `owner:${event.data.requestedBy}` : undefined;
      return step.run("migrate", () => releaseMigrate({}, { source: fromButton ? "event" : "cron", actor }));
    },
  );
}
