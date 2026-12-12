import type { MetadataRoute } from "next";

const origin = process.env.NEXT_PUBLIC_SITE_URL ?? "https://morphz.dev";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: "*",
      allow: "/",
      disallow: "/homepage-lab",
    },
    sitemap: new URL("/sitemap.xml", origin).toString(),
    host: origin,
  };
}
