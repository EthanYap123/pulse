import type { NextConfig } from "next";

const apiUrl = process.env.API_URL ?? "http://localhost:4000";

const nextConfig: NextConfig = {
  // Don't generate AGENTS.md during `next dev`.
  agentRules: false,
  // Status pages are cached for 60 s, then served once more while a new copy is built. This ends
  // that after 2 minutes: an older copy is never shown, the visitor waits for a fresh one
  // (docs/ARCHITECTURE.md §2). Only pages with a `revalidate` time are affected.
  expireTime: 120,
  // The browser only talks to this origin; /api/* is proxied to the Fastify API
  // so the refresh-token cookie stays first-party (docs/ARCHITECTURE.md §2).
  rewrites: () => Promise.resolve([{ source: "/api/:path*", destination: `${apiUrl}/:path*` }]),
};

export default nextConfig;
