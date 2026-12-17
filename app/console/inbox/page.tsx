import "@/lib/bootstrap";
import { ApprovalCardView } from "@/components/approval-card";
import { channelDeps } from "@/lib/channels/deps";

const LABEL = { allow: "Allow", reject: "Reject", later: "Ask me later" } as const;

export default async function InboxPage() {
  const inbox = channelDeps().inbox;
  let cards = null;
  let failed = false;
  if (inbox) {
    try {
      cards = await inbox.listPending();
    } catch {
      failed = true;
    }
  }
  return (
    <main>
      <h1 className="text-2xl font-semibold">Inbox</h1>
      {failed ? (
        <p className="mt-4 text-sm text-zinc-600">The approvals could not be loaded. Check the database connection.</p>
      ) : cards === null ? (
        <p className="mt-4 text-sm text-zinc-600">The approvals source is not connected yet.</p>
      ) : cards.length === 0 ? (
        <p className="mt-4 text-sm text-zinc-600">Nothing is waiting for you.</p>
      ) : (
        <ul className="mt-4 space-y-4">
          {cards.map((c) => (
            <li key={c.tokenId}>
              <ApprovalCardView card={c} />
              <form method="post" action={`/api/approvals/${encodeURIComponent(c.tokenId)}`} className="mt-2 flex gap-2">
                {c.actions.map((a) => (
                  <button key={a} type="submit" name="action" value={a} className="rounded border border-zinc-400 px-3 py-1 text-sm">
                    {LABEL[a]}
                  </button>
                ))}
              </form>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
