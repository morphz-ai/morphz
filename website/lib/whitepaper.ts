import type { Locale } from "./docs";
import { renderMarkdown, type Heading } from "./markdown";
import { generatedWhitepapers } from "./whitepaper.generated";

export type WhitepaperSlug = "technology-and-cognition";

export interface WhitepaperRecord {
  locale: Locale;
  slug: WhitepaperSlug;
  title: string;
  subtitle: string;
  description: string;
  edition: string;
  published: string;
  author: string;
  volume: string;
  order: number;
  label: string;
  audience: string;
  pdf: string;
  pdfFilename: string;
  pages: number;
  body: string;
}

export const WHITEPAPER_FIGURE_DIMENSIONS: Record<string, readonly [number, number]> = {
  "b1-context.svg": [1000, 478],
  "b2-evaluators.svg": [1000, 483],
  "b3-learning.svg": [1000, 562],
};

function escapeAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function escapeText(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

const records = generatedWhitepapers as readonly WhitepaperRecord[];

export function whitepapersFor(locale: Locale): WhitepaperRecord[] {
  return records
    .filter((item) => item.locale === locale)
    .sort((a, b) => a.order - b.order);
}

export function whitepaperFor(locale: Locale, slug: string): WhitepaperRecord | undefined {
  return whitepapersFor(locale).find((item) => item.slug === slug);
}

export function whitepaperHref(locale: Locale, slug?: string): string {
  const prefix = locale === "zh" ? "" : "/en";
  return slug ? `${prefix}/whitepaper/${slug}` : `${prefix}/whitepaper`;
}

export function otherWhitepaperLocaleHref(locale: Locale, slug?: string): string {
  const otherLocale: Locale = locale === "zh" ? "en" : "zh";
  return whitepaperHref(otherLocale, slug);
}

export function whitepaperBodyForWeb(wp: WhitepaperRecord): string {
  const withLinks = wp.body.replaceAll(
    "](B_technology_and_cognition.md)",
    `](${whitepaperHref(wp.locale, "technology-and-cognition")})`,
  );

  return withLinks.replace(
    /!\[([^\]]*)\]\(figures\/([a-z0-9-]+\.svg)\)\n\n\*([^\n]+)\*/g,
    (_, alt: string, filename: string, caption: string) => {
      const [width, height] = WHITEPAPER_FIGURE_DIMENSIONS[filename] ?? [1000, 480];
      const src = `/whitepaper/figures/${wp.locale}/${filename}`;
      const openLabel = wp.locale === "zh"
        ? `在新窗口打开原尺寸图示：${caption}`
        : `Open full-size diagram in a new tab: ${caption}`;
      return [
        `<figure class="whitepaper-figure">`,
        `<a href="${escapeAttr(src)}" target="_blank" rel="noopener noreferrer" aria-label="${escapeAttr(openLabel)}">`,
        `<img src="${escapeAttr(src)}" alt="${escapeAttr(alt)}" width="${width}" height="${height}" loading="lazy" decoding="async" />`,
        `</a>`,
        `<figcaption>${escapeText(caption)}</figcaption>`,
        `</figure>`,
      ].join("");
    },
  );
}

export function renderWhitepaperHtml(wp: WhitepaperRecord): { html: string; headings: Heading[] } {
  const { html, headings } = renderMarkdown(whitepaperBodyForWeb(wp));
  const regionLabel = wp.locale === "zh" ? "数据表格（可左右滚动）" : "Data table (horizontally scrollable)";
  const wrappedHtml = html.replace(
    /<table[\s\S]*?<\/table>/g,
    (table) => `<div class="table-wrapper" tabindex="0" role="region" aria-label="${escapeAttr(regionLabel)}">${table}</div>`,
  );
  return { html: wrappedHtml, headings };
}
