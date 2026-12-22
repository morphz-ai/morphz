import Link from "next/link";
import { LinkArrow } from "./LinkArrow";
import type { Locale } from "@/lib/docs";
import { onlineExperiencePublished } from "@/lib/public-experience";
import { sitePath, SITE_LINKS } from "@/lib/site";

const copy = {
  zh: {
    statement: "面向持久智能体的结构化上下文运行时：内核采用 Rust 实现，提供版本化认知状态、并发调度与原生沙箱。",
    maintained: "由新变元（Newvar）开源并维护 · Apache-2.0",
    technical: "文档与研究",
    experience: "产品",
    experiences: "认识官方 Morphz · 我的 Agent",
    ecosystem: "源码与商业支持",
    essay: "技术文章",
    paper: "研究论文",
    whitepaper: "技术白皮书",
    standards: "开放规范",
    docs: "产品文档",
    download: "下载与运行",
    source: "GitHub 源码",
    releases: "GitHub Releases",
    enterprise: "企业方案与 FDE 支持（newvar.ai）",
  },
  en: {
    statement: "A Structured Context Runtime for durable agents, implemented in Rust with versioned cognition, concurrent scheduling, and native sandboxing.",
    maintained: "Open-sourced and maintained by Newvar · Apache-2.0",
    technical: "Docs & Research",
    experience: "Product",
    experiences: "Meet Morphz · My Agent",
    ecosystem: "Source & Commercial",
    essay: "Technical articles",
    paper: "Research paper",
    whitepaper: "Technical whitepaper",
    standards: "Open standards",
    docs: "Documentation",
    download: "Download & run",
    source: "GitHub source",
    releases: "GitHub Releases",
    enterprise: "Enterprise & FDE support (newvar.ai)",
  },
} as const;

export function SiteFooter({ locale }: { locale: Locale }) {
  const t = copy[locale];
  return (
    <footer className="site-footer">
      <div className="site-footer__identity">
        <span className="brand brand--footer">
          <span className="brand__name">
            <span className="brand__paren" aria-hidden="true">(</span>
            <span>Morphz</span>
            <span className="brand__paren" aria-hidden="true">)</span>
          </span>
        </span>
        <p>{t.statement}</p>
        <small>{t.maintained}</small>
      </div>

      <div className="site-footer__index">
        {onlineExperiencePublished() && <section>
          <span>{t.experience}</span>
          <div className="site-footer__links"><Link href={sitePath(locale, "/product")}>{t.experiences}</Link></div>
        </section>}
        <section>
          <span>{t.technical}</span>
          <div className="site-footer__links">
            <Link href={sitePath(locale, "/docs")}>{t.docs}</Link>
            <Link href={sitePath(locale, "/whitepaper")}>{t.whitepaper}</Link>
            <Link href={sitePath(locale, "/paper")}>{t.paper}</Link>
            <Link href={sitePath(locale, "/standards")}>{t.standards}</Link>
            <Link href={sitePath(locale, "/blog")}>{t.essay}</Link>
            <Link href={sitePath(locale, "/download")}>{t.download}</Link>
          </div>
        </section>
        <section>
          <span>{t.ecosystem}</span>
          <div className="site-footer__links">
            <a href={SITE_LINKS.source}>{t.source}<LinkArrow external /></a>
            <a href={SITE_LINKS.releases}>{t.releases}<LinkArrow external /></a>
            <a href={SITE_LINKS.newvar} target="_blank" rel="noopener noreferrer">{t.enterprise}<LinkArrow external /></a>
          </div>
        </section>
      </div>
    </footer>
  );
}
