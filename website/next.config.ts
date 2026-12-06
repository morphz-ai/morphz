import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // All dynamic generateMetadata calls read synchronous in-memory tables.
  // Rendering metadata inside <head> for every user agent prevents streaming
  // tags into <body> and eliminates cross-UA HTML cache poisoning for search
  // and AI crawlers (Googlebot, OAI-SearchBot, ClaudeBot, PerplexityBot, etc.).
  htmlLimitedBots: /.*/,
};

export default nextConfig;
