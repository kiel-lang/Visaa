import { Suspense } from "react";
import Link from "next/link";
import { requireOwner } from "@/lib/auth";
import { runDoctor } from "@/lib/doctor";

const STATUS = { ok: "OK", fail: "Needs attention", skip: "Not set up" } as const;

async function Report() {
  const auth = await requireOwner();
  if (!auth.ok) {
    return (
      <p className="mt-6">
        Only the owner can see the health check.{" "}
        <a className="underline" href="/login">
          Sign in with GitHub
        </a>
        .
      </p>
    );
  }
  const report = await runDoctor();
  return (
    <>
      <p role="status" className="mt-6 font-medium">
        {report.ok ? "Everything looks healthy." : "Something needs attention. The setup page shows how to fix most of these."}
      </p>
      <table className="mt-4 w-full text-left text-sm">
        <caption className="sr-only">Health checks</caption>
        <thead>
          <tr>
            <th scope="col" className="py-2">Check</th>
            <th scope="col">Status</th>
            <th scope="col">Details</th>
          </tr>
        </thead>
        <tbody>
          {report.checks.map((c) => (
            <tr key={c.id} className="border-t align-top">
              <th scope="row" className="py-2 pr-4 font-medium">
                {c.label}
                <div className="font-mono text-xs text-zinc-500">{c.id}</div>
              </th>
              <td className="py-2 pr-4">{STATUS[c.status]}</td>
              <td className="py-2">{c.detail}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

export default function DoctorPage() {
  return (
    <main className="mx-auto max-w-3xl p-8 font-sans">
      <h1 className="text-2xl font-semibold">Health check</h1>
      <p className="mt-2 text-zinc-600">
        Checks every part VISAAA depends on. <Link className="underline" href="/setup">Go to setup</Link>
      </p>
      <Suspense fallback={<p role="status">Running checks…</p>}>
        <Report />
      </Suspense>
    </main>
  );
}
