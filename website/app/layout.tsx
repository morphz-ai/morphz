import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import "./clean-theme.css";
import "./motion.css";
import "./brand-motion.css";
import { LocaleLangSync } from "./components/LocaleLangSync";
import { SiteMotion } from "./components/SiteMotion";
import { DEFAULT_OG_IMAGE, SITE_ORIGIN } from "@/lib/seo";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

const canonicalOrigin = new URL(SITE_ORIGIN);
const themeInitScript = `try{const t=localStorage.getItem("morphz-theme");if(t==="light"||t==="dark"){document.documentElement.dataset.theme=t;document.documentElement.style.colorScheme=t}const p=location.pathname;if(p==="/en"||p.startsWith("/en/"))document.documentElement.lang="en"}catch{}`;

export const metadata: Metadata = {
  metadataBase: canonicalOrigin,
  title: { default: "Morphz — Structured Context Runtime for Durable Agents", template: "%s · Morphz" },
  description: "Morphz is an open-source Rust Structured Context Runtime for durable agents: context transactions, concurrent scheduling, native OS sandboxes, and pluggable model routing.",
  icons: {
    icon: [
      { url: "/brand/morphz-favicon-cyan-32.png", type: "image/png", sizes: "32x32" },
      { url: "/brand/morphz-favicon-cyan.svg", type: "image/svg+xml", sizes: "any" },
    ],
    apple: [
      { url: "/brand/morphz-mark-cyan-256.png", type: "image/png", sizes: "256x256" },
    ],
  },
  openGraph: {
    type: "website",
    siteName: "Morphz",
    title: "Morphz — Structured Context Runtime for Durable Agents",
    description: "Open-source Rust Structured Context Runtime for durable agents: context transactions, concurrent scheduling, native OS sandboxes, and pluggable model routing.",
    images: [DEFAULT_OG_IMAGE],
  },
  twitter: {
    card: "summary_large_image",
    title: "Morphz — Structured Context Runtime for Durable Agents",
    description: "Open-source Rust Structured Context Runtime for durable agents: context transactions, concurrent scheduling, native OS sandboxes, and pluggable model routing.",
    images: [DEFAULT_OG_IMAGE.url],
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <head>
        <link rel="alternate" type="text/plain" href="/llms.txt" title="LLMs.txt" />
        <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
      </head>
      <body
        className={`${geistSans.variable} ${geistMono.variable}`}
      >
        <LocaleLangSync />
        <SiteMotion />
        {children}
      </body>
    </html>
  );
}
