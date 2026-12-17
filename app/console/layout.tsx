import { Suspense, type ReactNode } from "react";
import { connection } from "next/server";
import Link from "next/link";
import { requireOwner } from "@/lib/auth";

/** Console pages are per-request and owner-only, so the gate runs behind Suspense. */
async function OwnerGate({ children }: { children: ReactNode }) {
  await connection();
  const auth = await requireOwner();
  if (!auth.ok) {
    return (
      <main>
        <h1 className="text-2xl font-semibold">Please sign in</h1>
        <p className="mt-2 text-zinc-600">The console is for the owner of this VISAAA.</p>
        <p className="mt-4">
          <a className="inline-block rounded bg-black px-4 py-2 text-white" href="/login">
            Sign in with GitHub
          </a>
        </p>
      </main>
    );
  }
  return (
    <>
      <div className="mb-4 flex items-center justify-between text-sm text-zinc-600">
        <span>Signed in as {auth.githubLogin}</span>
        <form action="/logout" method="post">
          <button type="submit" className="underline">
            Sign out
          </button>
        </form>
      </div>
      {children}
    </>
  );
}

export default function ConsoleLayout({ children }: { children: ReactNode }) {
  return (
    <div className="mx-auto max-w-3xl p-8">
      <nav aria-label="Console" className="mb-6 flex gap-4 text-sm underline">
        <Link href="/console/chat">Chat</Link>
        <Link href="/console/inbox">Inbox</Link>
        <Link href="/console/updates">Updates</Link>
        <Link href="/doctor">Health</Link>
        <Link href="/console/telemetry">Telemetry</Link>
        <Link href="/setup">Setup</Link>
      </nav>
      <Suspense fallback={<p role="status">Loading…</p>}>
        <OwnerGate>{children}</OwnerGate>
      </Suspense>
    </div>
  );
}
