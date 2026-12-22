import type { Metadata } from "next";
import type { Locale } from "./docs";
import homepageMedia from "./homepage-media.json";
import { paperPdf, SITE_LINKS } from "./site";
import { whitepaperHref, whitepapersFor, type WhitepaperRecord } from "./whitepaper";

export const SITE_ORIGIN = process.env.NEXT_PUBLIC_SITE_URL ?? "https://morphz.dev";

export const DEFAULT_OG_IMAGE = {
  url: "/brand/og-cyan-v2.png",
  width: 1731,
  height: 909,
  alt: "Morphz — Autonomous context maintenance. Concurrent scheduling. Governed execution.",
} as const;

export function absoluteUrl(path: string): string {
  return new URL(path, SITE_ORIGIN).toString();
}

export function localizedAlternates(basePath: string) {
  const normalized = basePath === "/" ? "/" : basePath.startsWith("/") ? basePath : `/${basePath}`;
  const zhPath = normalized;
  const enPath = normalized === "/" ? "/en" : `/en${normalized}`;
  return { zhPath, enPath };
}

export function buildPageMetadata({
  locale,
  basePath,
  title,
  description,
  type = "website",
  publishedTime,
  authors,
  other,
}: {
  locale: Locale;
  basePath: string;
  title: string;
  description: string;
  type?: "website" | "article";
  publishedTime?: string;
  authors?: string[];
  other?: Record<string, string | string[]>;
}): Metadata {
  const { zhPath, enPath } = localizedAlternates(basePath);
  const canonical = locale === "zh" ? zhPath : enPath;
  const fullTitle = `${title} · Morphz`;

  return {
    title,
    description,
    ...(authors?.length ? { authors: authors.map((name) => ({ name })) } : {}),
    alternates: {
      canonical,
      languages: {
        "zh-CN": zhPath,
        en: enPath,
        "x-default": enPath,
      },
    },
    openGraph: {
      type,
      siteName: "Morphz",
      url: canonical,
      title: fullTitle,
      description,
      locale: locale === "zh" ? "zh_CN" : "en_US",
      alternateLocale: [locale === "zh" ? "en_US" : "zh_CN"],
      images: [DEFAULT_OG_IMAGE],
      ...(type === "article" && publishedTime ? { publishedTime } : {}),
      ...(type === "article" && authors?.length ? { authors } : {}),
    },
    twitter: {
      card: "summary_large_image",
      title: fullTitle,
      description,
      images: [DEFAULT_OG_IMAGE.url],
    },
    ...(other ? { other } : {}),
  };
}

export interface FaqEntry {
  question: string;
  answer: string;
}

export function homeJsonLd(locale: Locale, faqs: readonly FaqEntry[]) {
  const url = absoluteUrl(locale === "zh" ? "/" : "/en");
  const explainer = homepageMedia.explainers[locale];
  const isZh = locale === "zh";

  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "Organization",
        "@id": `${SITE_ORIGIN}/#organization`,
        name: "Newvar",
        alternateName: "新变元",
        url: SITE_LINKS.newvar,
        logo: absoluteUrl("/brand/morphz-mark-cyan-512.png"),
        sameAs: [SITE_LINKS.source],
      },
      {
        "@type": "WebSite",
        "@id": `${SITE_ORIGIN}/#website`,
        name: "Morphz",
        url: SITE_ORIGIN,
        inLanguage: ["zh-CN", "en"],
        publisher: { "@id": `${SITE_ORIGIN}/#organization` },
      },
      {
        "@type": "SoftwareApplication",
        "@id": `${SITE_ORIGIN}/#software`,
        name: "Morphz",
        applicationCategory: "DeveloperApplication",
        operatingSystem: "macOS 11+, Linux (glibc 2.35+), Windows x86_64",
        softwareRequirements: "Standalone Rust binary or embeddable SDK/HTTP runtime; SQLite or PostgreSQL storage",
        license: "https://www.apache.org/licenses/LICENSE-2.0",
        url,
        downloadUrl: SITE_LINKS.releases,
        softwareHelp: absoluteUrl(isZh ? "/docs" : "/en/docs"),
        codeRepository: SITE_LINKS.source,
        programmingLanguage: "Rust",
        description: isZh
          ? "面向持久智能体的开源 Rust 结构化上下文运行时：提供上下文事务、多会话并发调度、跨设备原生沙箱与可替换模型路由。"
          : "Open-source Rust Structured Context Runtime for durable agents: context transactions, concurrent scheduling, native OS sandboxes, and pluggable model routing.",
        author: { "@id": `${SITE_ORIGIN}/#organization` },
        offers: {
          "@type": "Offer",
          price: "0",
          priceCurrency: "USD",
        },
      },
      {
        "@type": "VideoObject",
        name: isZh
          ? "从对话补全，到结构化上下文求值"
          : "From Chat Completion to Structured Context Evaluation",
        description: isZh
          ? "Morphz 技术原理演示：介绍结构化上下文事务、并发工作流与受控执行边界。"
          : "Morphz technical explainer introducing structured context transactions, concurrent threads, and governed execution.",
        thumbnailUrl: absoluteUrl(explainer.poster),
        contentUrl: absoluteUrl(explainer.src),
        uploadDate: "2026-10-26",
        duration: "PT3M4S",
        inLanguage: isZh ? "zh-CN" : "en",
      },
      {
        "@type": "FAQPage",
        mainEntity: faqs.map((item) => ({
          "@type": "Question",
          name: item.question,
          acceptedAnswer: {
            "@type": "Answer",
            text: item.answer,
          },
        })),
      },
    ],
  };
}

export function paperJsonLd(locale: Locale) {
  const isZh = locale === "zh";
  const pageUrl = absoluteUrl(isZh ? "/paper" : "/en/paper");
  const pdfUrl = absoluteUrl(paperPdf(locale));

  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "ScholarlyArticle",
        headline: isZh
          ? "结构化上下文上的非确定性认知符号求值"
          : "Nondeterministic Cognitive Symbol Evaluation over Structured Context",
        description: isZh
          ? "论文给出 Morphz 计算模型的形式定义、实现边界与分层实验：大语言模型在智能体自有的结构化上下文上求值认知符号，确定性运行时保留对权限、版本、真实观察与权威状态提交的控制。"
          : "The paper defines the Morphz computational model, its implementation boundary, and layered experiments over agent-owned Structured Context.",
        author: { "@type": "Person", name: "Raymond Ren" },
        publisher: { "@type": "Organization", name: "Newvar", url: SITE_LINKS.newvar },
        datePublished: "2026",
        inLanguage: isZh ? "zh-CN" : "en",
        url: pageUrl,
        mainEntityOfPage: pageUrl,
        sameAs: [SITE_LINKS.research],
        encoding: {
          "@type": "MediaObject",
          contentUrl: pdfUrl,
          encodingFormat: "application/pdf",
        },
      },
      breadcrumbJsonLd([
        { name: "Morphz", path: isZh ? "/" : "/en" },
        { name: isZh ? "研究论文" : "Research paper", path: isZh ? "/paper" : "/en/paper" },
      ]),
    ],
  };
}

export function whitepaperHubJsonLd(locale: Locale) {
  const isZh = locale === "zh";
  const pageUrl = absoluteUrl(whitepaperHref(locale));
  const volumes = whitepapersFor(locale);

  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "CollectionPage",
        name: isZh ? "Morphz 技术与认知范式白皮书（2026 年 12 月版）" : "Morphz Technology & Cognition Whitepaper (December 2026)",
        description: isZh
          ? "从系统架构视角解析自维护结构化上下文、选择性退役、多会话共享认知、原生多线程并发、Agent Cell 有状态架构与无后见泄漏的执行轨迹，提供在线全文阅读与正式 A4 PDF。"
          : "A systems perspective on self-maintained Structured Context, Selective Retirement, multi-session shared cognition, native multi-threaded concurrency, Agent Cell, and leakage-free trajectories, available to read online or download as a print-ready PDF.",
        inLanguage: isZh ? "zh-CN" : "en",
        url: pageUrl,
        publisher: { "@type": "Organization", name: "Newvar", url: SITE_LINKS.newvar },
        hasPart: volumes.map((wp) => ({
          "@type": "TechArticle",
          headline: wp.title,
          alternativeHeadline: wp.subtitle,
          url: absoluteUrl(whitepaperHref(locale, wp.slug)),
          inLanguage: isZh ? "zh-CN" : "en",
          datePublished: wp.published,
          encoding: {
            "@type": "MediaObject",
            contentUrl: absoluteUrl(wp.pdf),
            encodingFormat: "application/pdf",
          },
        })),
      },
      breadcrumbJsonLd([
        { name: "Morphz", path: isZh ? "/" : "/en" },
        { name: isZh ? "技术白皮书" : "Technical Whitepaper", path: whitepaperHref(locale) },
      ]),
    ],
  };
}

export function whitepaperArticleJsonLd(wp: WhitepaperRecord) {
  const isZh = wp.locale === "zh";
  const url = absoluteUrl(whitepaperHref(wp.locale, wp.slug));
  const pdfUrl = absoluteUrl(wp.pdf);

  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "TechArticle",
        headline: wp.title,
        alternativeHeadline: wp.subtitle,
        description: wp.description,
        inLanguage: isZh ? "zh-CN" : "en",
        url,
        mainEntityOfPage: url,
        datePublished: wp.published,
        image: absoluteUrl(DEFAULT_OG_IMAGE.url),
        articleSection: wp.label,
        author: {
          "@type": "Organization",
          name: "Newvar",
          url: SITE_LINKS.newvar,
        },
        publisher: {
          "@type": "Organization",
          name: "Newvar",
          url: SITE_LINKS.newvar,
          logo: { "@type": "ImageObject", url: absoluteUrl("/brand/morphz-mark-cyan-512.png") },
        },
        encoding: {
          "@type": "MediaObject",
          contentUrl: pdfUrl,
          encodingFormat: "application/pdf",
        },
      },
      breadcrumbJsonLd([
        { name: "Morphz", path: isZh ? "/" : "/en" },
        { name: isZh ? "技术白皮书" : "Technical Whitepaper", path: whitepaperHref(wp.locale) },
        { name: wp.title, path: whitepaperHref(wp.locale, wp.slug) },
      ]),
    ],
  };
}

export function downloadJsonLd(locale: Locale) {
  const isZh = locale === "zh";
  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "SoftwareApplication",
        name: "Morphz",
        applicationCategory: "DeveloperApplication",
        operatingSystem: "macOS 11+, Linux (glibc 2.35+), Windows x86_64",
        license: "https://www.apache.org/licenses/LICENSE-2.0",
        downloadUrl: SITE_LINKS.releases,
        url: absoluteUrl(isZh ? "/download" : "/en/download"),
        offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
      },
      breadcrumbJsonLd([
        { name: "Morphz", path: isZh ? "/" : "/en" },
        { name: isZh ? "下载与运行" : "Download & run", path: isZh ? "/download" : "/en/download" },
      ]),
    ],
  };
}

export function articleJsonLd({
  locale,
  kind,
  path,
  indexPath,
  indexName,
  title,
  description,
  published,
  author,
  section,
}: {
  locale: Locale;
  kind: "TechArticle" | "BlogPosting";
  path: string;
  indexPath: string;
  indexName: string;
  title: string;
  description: string;
  published?: string;
  author?: string;
  section?: string;
}) {
  const isZh = locale === "zh";
  const url = absoluteUrl(path);
  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": kind,
        headline: title,
        description,
        inLanguage: isZh ? "zh-CN" : "en",
        url,
        mainEntityOfPage: url,
        image: absoluteUrl(DEFAULT_OG_IMAGE.url),
        ...(published ? { datePublished: published } : {}),
        ...(section ? { articleSection: section } : {}),
        author: { "@type": "Organization", name: author ?? "Morphz Project" },
        publisher: {
          "@type": "Organization",
          name: "Newvar",
          url: SITE_LINKS.newvar,
          logo: { "@type": "ImageObject", url: absoluteUrl("/brand/morphz-mark-cyan-512.png") },
        },
      },
      breadcrumbJsonLd([
        { name: "Morphz", path: isZh ? "/" : "/en" },
        { name: indexName, path: indexPath },
        { name: title, path },
      ]),
    ],
  };
}

export function breadcrumbJsonLd(items: readonly { name: string; path: string }[]) {
  return {
    "@type": "BreadcrumbList",
    itemListElement: items.map((item, idx) => ({
      "@type": "ListItem",
      position: idx + 1,
      name: item.name,
      item: absoluteUrl(item.path),
    })),
  };
}
