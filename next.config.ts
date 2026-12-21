import type { NextConfig } from "next";

const OWNER_CONFIG = ["./agents/*.yaml", "./playbooks/*.md", "./visaaa.permissions.json"];

const nextConfig: NextConfig = {
  /* config options here */
  cacheComponents: true,
  // Owner configuration is read from the deployed filesystem. Every route that
  // calls loadAgents() must list it here: a route that can't see
  // visaaa.permissions.json silently gets empty limits (the web chat fell back
  // to its $2/day default instead of the owner's ceiling).
  outputFileTracingIncludes: {
    "/api/inngest": [...OWNER_CONFIG, "./visaaa.telemetry.json", "./visaaa.packs.json", "./supabase/migrations/*.sql"],
    "/api/chat": OWNER_CONFIG,
    "/console/updates": OWNER_CONFIG,
    "/console/telemetry": ["./visaaa.telemetry.json", "./visaaa.packs.json"],
    // The setup wizard and doctor compare applied migrations with these files.
    "/setup": ["./supabase/migrations/*.sql"],
    "/doctor": ["./supabase/migrations/*.sql"],
  },
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
