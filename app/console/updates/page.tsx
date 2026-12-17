import { loadAgents } from "@/lib/agents/load";
import { listUpdates, type Update } from "@/lib/db/updates";

export const metadata = { title: "Updates" };

const when = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });

export default async function UpdatesPage() {
  let updates: Update[] = [];
  let failed = false;
  try {
    updates = await listUpdates({ limit: 50 });
  } catch {
    failed = true;
  }
  const names = new Map(loadAgents().agents.map((a) => [a.config.id, a.config.name]));
  return (
    <main>
      <h1 className="text-2xl font-semibold">Updates</h1>
      {failed ? (
        <p className="mt-4 text-sm text-zinc-600">The updates could not be loaded. Check the database connection.</p>
      ) : updates.length === 0 ? (
        <p className="mt-4 text-sm text-zinc-600">Nothing yet. Your agents&apos; updates will appear here.</p>
      ) : (
        <ul className="mt-4 space-y-4">
          {updates.map((u) => (
            <li key={u.id} className="rounded border border-zinc-300 p-4">
              <div className="flex items-baseline justify-between gap-4 text-sm text-zinc-600">
                <span>{(u.agentId && names.get(u.agentId)) || u.agentId || "An agent"}</span>
                <time dateTime={u.sentAt.toISOString()}>{when.format(u.sentAt)} UTC</time>
              </div>
              {u.title ? <h2 className="mt-1 text-lg font-semibold">{u.title}</h2> : null}
              {/* Plain text only: React escapes it, whitespace is preserved. */}
              <p className="mt-2 whitespace-pre-wrap break-words">{u.text}</p>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
