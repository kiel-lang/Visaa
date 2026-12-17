import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
  cacheComponents: true,
  // Owner configuration is read from the deployed filesystem by the Inngest route.
  outputFileTracingIncludes: {
    "/api/inngest": [
      "./agents/*.yaml",
      "./playbooks/*.md",
      "./visaaa.permissions.json",
      "./visaaa.telemetry.json",
      "./visaaa.packs.json",
      "./supabase/migrations/*.sql",
    ],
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
