import "server-only";
import { headers } from "next/headers";

/**
 * Public base URL for pages and server actions (no Request object there).
 * Production uses the project's production domain; otherwise the request host.
 */
export async function requestBaseUrl(): Promise<string> {
  const prod = process.env.VERCEL_PROJECT_PRODUCTION_URL;
  if (prod && process.env.VERCEL_ENV === "production") return `https://${prod}`;
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host") ?? "localhost:3000";
  const proto = h.get("x-forwarded-proto") ?? (host.startsWith("localhost") ? "http" : "https");
  return `${proto}://${host}`;
}
