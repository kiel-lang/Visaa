import "server-only";
import type { RepoRef } from "./github-flow";

/** The repository this deployment was cloned into, as Vercel reports it. */
export function deployedRepo(): RepoRef | null {
  const owner = process.env.VERCEL_GIT_REPO_OWNER;
  const name = process.env.VERCEL_GIT_REPO_SLUG;
  if (owner && name) return { owner, name };
  // Local development only.
  if (process.env.NODE_ENV !== "production" && process.env.VISAAA_DEV_REPO) {
    const [o, n] = process.env.VISAAA_DEV_REPO.split("/");
    if (o && n) return { owner: o, name: n };
  }
  return null;
}

/** Public base URL of this deployment (production domain when available). */
export function baseUrl(req: Request): string {
  const prod = process.env.VERCEL_PROJECT_PRODUCTION_URL;
  if (prod && process.env.VERCEL_ENV === "production") return `https://${prod}`;
  return new URL(req.url).origin;
}
