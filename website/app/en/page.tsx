import type { Metadata } from "next";
import { buildPageMetadata } from "@/lib/seo";
import { LandingPage } from "../components/LandingPage";

export const metadata: Metadata = buildPageMetadata({
  locale: "en",
  basePath: "/",
  title: "Structured Context Runtime for Durable Agents",
  description:
    "Morphz is an open-source Rust Structured Context Runtime for durable agents: context transactions, concurrent scheduling, native OS sandboxes, and pluggable model routing.",
});

export default function EnglishHome() {
  return <LandingPage locale="en" />;
}
