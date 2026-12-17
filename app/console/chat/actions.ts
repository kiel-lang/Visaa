"use server";

import { requireOwner } from "@/lib/auth";
import { dbChatStore } from "@/lib/chat/store";

/** Clear the owner's conversation. The business brain (facts) is not touched. */
export async function startOver(): Promise<void> {
  const auth = await requireOwner();
  if (!auth.ok) throw new Error("unauthorized");
  await dbChatStore.clear(auth.owner.id);
}
