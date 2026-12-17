import { AGENT_NOTE_LABEL } from "@/lib/channels/slack/render";
import type { ApprovalCard as Card } from "@/lib/channels/types";

/** The same ApprovalCard data as the Slack blocks, as accessible HTML. React escapes all text. */
export function ApprovalCardView({ card }: { card: Card }) {
  const headingId = `approval-${card.tokenId}`;
  return (
    <article aria-labelledby={headingId} className="rounded border border-zinc-300 p-4">
      <h2 id={headingId} className="text-lg font-semibold">
        {card.title}
      </h2>
      <p className="text-sm text-zinc-600">
        Lane: <strong>{card.lane}</strong>
      </p>

      {card.facts.length > 0 && (
        <dl className="mt-3 space-y-2">
          {card.facts.map((f, i) => (
            <div key={i}>
              <dt className="text-sm font-medium">{f.label}</dt>
              <dd className="text-sm">
                {f.before !== undefined && (
                  <>
                    <span className="line-through">{f.before}</span> <span aria-label="changes to">→</span>{" "}
                  </>
                )}
                {f.after}
              </dd>
            </div>
          ))}
        </dl>
      )}

      {card.irreversible.length > 0 && (
        <section className="mt-3" aria-label="Can't be undone">
          <h3 className="text-sm font-semibold">Can&apos;t be undone</h3>
          <ul className="list-disc pl-5 text-sm">
            {card.irreversible.map((x, i) => (
              <li key={i}>{x}</li>
            ))}
          </ul>
        </section>
      )}

      {card.agentNote && card.agentNote.trim() !== "" && (
        <section className="mt-3 border-t border-zinc-200 pt-3" aria-label={AGENT_NOTE_LABEL}>
          <h3 className="text-sm font-semibold">{AGENT_NOTE_LABEL}</h3>
          <blockquote className="mt-1 whitespace-pre-wrap border-l-4 border-zinc-300 pl-3 text-sm text-zinc-700">
            {card.agentNote}
          </blockquote>
        </section>
      )}

      <p className="mt-4 text-sm">
        Available actions: {card.actions.map((a) => (a === "allow" ? "Allow" : a === "reject" ? "Reject" : "Ask me later")).join(", ")}
      </p>
    </article>
  );
}
