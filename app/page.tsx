import Link from "next/link";

export default function Home() {
  return (
    <main className="mx-auto max-w-2xl p-8 font-sans">
      <h1 className="text-3xl font-semibold">VISAAA</h1>
      <p className="mt-4">Your business agent is being set up.</p>
      <p className="mt-6 flex gap-6">
        <Link className="underline" href="/console/chat">Open the console →</Link>
        <Link className="underline" href="/setup">Open setup checklist →</Link>
      </p>
    </main>
  );
}
