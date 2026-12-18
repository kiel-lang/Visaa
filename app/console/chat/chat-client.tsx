"use client";

import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport, type UIMessage } from "ai";
import Link from "next/link";
import { useState, useTransition } from "react";
import { openingMessage } from "@/lib/chat/opening";
import { describeToolPart, TOPIC_TOTAL, topicsFromMessages } from "@/lib/chat/view";
import { startOver } from "./actions";

// The server keeps the conversation: send only the newest message.
const transport = new DefaultChatTransport({
  api: "/api/chat",
  prepareSendMessagesRequest: ({ messages }) => ({ body: { message: messages[messages.length - 1] } }),
});

export function ChatClient({ initialMessages, initialCovered }: { initialMessages: UIMessage[]; initialCovered: number }) {
  const { messages, sendMessage, setMessages, status, error } = useChat({ id: "console", messages: initialMessages, transport });
  const [input, setInput] = useState("");
  const [clearing, startClearing] = useTransition();
  const busy = status === "submitted" || status === "streaming";
  const covered = topicsFromMessages(messages, initialCovered);
  const proposed = messages.some((m) => m.parts.some((p) => p.type === "tool-propose_agent" && "state" in p && p.state === "output-available" && (p.output as { ok?: unknown } | undefined)?.ok === true));

  return (
    <div className="mt-4">
      <div className="flex items-center justify-between gap-4 text-sm text-zinc-600">
        <p role="status">
          {covered >= TOPIC_TOTAL ? "Getting to know your business: done" : `Getting to know your business: ${covered} of ${TOPIC_TOTAL} topics`}
        </p>
        <button
          type="button"
          disabled={busy || clearing}
          className="underline disabled:opacity-50"
          onClick={() => {
            if (!window.confirm("Start over? This clears the conversation. What I've learned about your business is kept.")) return;
            startClearing(async () => {
              await startOver();
              setMessages([openingMessage()]);
            });
          }}
        >
          Start over
        </button>
      </div>
      <progress className="mt-2 h-2 w-full" max={TOPIC_TOTAL} value={covered} aria-label="Interview progress" />

      <ol aria-live="polite" aria-label="Conversation" className="mt-4 space-y-3">
        {messages.map((m) => {
          const notes = m.parts.flatMap((p) => {
            const line = describeToolPart(p);
            return line ? [line] : [];
          });
          const text = m.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
          return (
            <li key={m.id} className="rounded border border-zinc-200 p-3">
              <span className="text-xs font-semibold uppercase text-zinc-500">{m.role === "user" ? "You" : "Assistant"}</span>
              {text && <p className="whitespace-pre-wrap text-sm">{text}</p>}
              {notes.map((n, i) => (
                <p key={i} className="mt-1 text-sm text-zinc-600">
                  {n}
                </p>
              ))}
            </li>
          );
        })}
      </ol>
      {proposed && (
        <p className="mt-3 text-sm">
          <Link className="underline" href="/console/inbox">
            Open your Inbox to approve the agent
          </Link>
        </p>
      )}
      {error && (
        <p role="alert" className="mt-3 text-sm text-red-700">
          {error.message && error.message.length < 400 ? error.message : "Something went wrong. Try again."}
        </p>
      )}
      <form
        className="mt-4 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          const text = input.trim();
          if (!text || busy) return;
          void sendMessage({ text });
          setInput("");
        }}
      >
        <label htmlFor="chat-input" className="sr-only">
          Message
        </label>
        <input
          id="chat-input"
          className="flex-1 rounded border border-zinc-400 px-3 py-2 text-sm"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Type your answer or ask something…"
        />
        <button type="submit" disabled={busy} className="rounded bg-zinc-900 px-4 py-2 text-sm text-white disabled:opacity-50">
          Send
        </button>
      </form>
    </div>
  );
}
