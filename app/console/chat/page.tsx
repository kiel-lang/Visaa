import { Suspense } from "react";
import { connection } from "next/server";
import { validateUIMessages, type UIMessage } from "ai";
import { requireOwner } from "@/lib/auth";
import { openingMessage } from "@/lib/chat/opening";
import { dbChatStore } from "@/lib/chat/store";
import { topicsCovered } from "@/lib/chat/view";
import { interviewTools } from "@/lib/interview/agent";
import { dbInterviewDeps } from "@/lib/interview/deps-db";
import { ChatClient } from "./chat-client";

async function ChatLoader() {
  await connection();
  const auth = await requireOwner();
  if (!auth.ok) return null; // the layout shows the sign-in prompt
  const deps = dbInterviewDeps();
  let messages: UIMessage[] = [];
  let covered = 0;
  try {
    const [stored, facts] = await Promise.all([dbChatStore.load(auth.owner.id), deps.facts.list()]);
    covered = topicsCovered(facts);
    messages = stored.length ? ((await validateUIMessages({ messages: stored, tools: interviewTools(deps) })) as UIMessage[]) : [];
  } catch {
    messages = [];
  }
  return <ChatClient initialMessages={messages.length ? messages : [openingMessage()]} initialCovered={covered} />;
}

export default function ChatPage() {
  return (
    <main>
      <h1 className="text-2xl font-semibold">Chat</h1>
      <Suspense fallback={<p role="status">Loading your conversation…</p>}>
        <ChatLoader />
      </Suspense>
    </main>
  );
}
