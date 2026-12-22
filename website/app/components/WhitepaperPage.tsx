import Link from "next/link";
import type { Locale } from "@/lib/docs";
import { whitepaperArticleJsonLd, whitepaperHubJsonLd } from "@/lib/seo";
import { sitePath } from "@/lib/site";
import {
  otherWhitepaperLocaleHref,
  renderWhitepaperHtml,
  whitepaperHref,
  whitepapersFor,
  type WhitepaperRecord,
  type WhitepaperSlug,
} from "@/lib/whitepaper";
import { JsonLd } from "./JsonLd";
import { SiteFooter } from "./SiteFooter";
import { SiteHeader } from "./SiteHeader";

const hubCopy = {
  zh: {
    eyebrow: "MORPHZ · 技术白皮书 · 2026 年 12 月",
    title: ["结构化上下文", "技术与认知范式白皮书"],
    lead: "面向系统架构师、智能体工程师与研究团队的 2026 年 12 月版技术白皮书，提供在线全文阅读与正式 A4 PDF 下载。",
    status: [
      ["版本", "2026-12"],
      ["形式", "全文 · PDF"],
      ["发布", "Newvar"],
    ],
    readOnline: "在线阅读",
    downloadPdf: (pages: number) => `下载 PDF（${pages} 页）`,
    highlights: {
      "technology-and-cognition": [
        "自维护结构化上下文、原子事务与双求值器抽象",
        "选择性退役、有界召回与前缀缓存权衡",
        "多会话共享认知、原生多线程并发与 Agent Cell 架构",
        "认知版本、分叉实验与无后见泄漏的执行轨迹",
      ],
    } as Record<WhitepaperSlug, readonly string[]>,
    pathsLabel: "建议阅读路径",
    paths: [
      ["01", "系统架构师与基础设施团队", "重点阅读第 1 至 3 章与附录，结合开放规范与 Rust 源码核验事务、选择性退役与权限边界设计。"],
      ["02", "运行时与多端工程师", "重点阅读第 4 至 5 章，了解原生多线程并发、持久任务调度、跨端执行分离与 Agent Cell 有状态运行架构。"],
      ["03", "研究人员与后训练团队", "重点阅读第 6 至 7 章（认知版本、分叉与无后见泄漏轨迹），并对照研究预印本与公开评测目录。"],
    ],
    closingLabel: "延伸阅读",
    closingBody: "形式化计算模型与定量实验结果已另行发布在研究预印本与开放规范工作区中；如需进一步了解产品规划与商业合作资料，可联系新变元获取。",
    closingPaper: "查看研究预印本",
    closingStandards: "浏览 12 份开放规范草案",
    closingDocs: "打开快速开始文档",
    closingContact: "联系新变元",
  },
  en: {
    eyebrow: "MORPHZ · TECHNICAL WHITEPAPER · DECEMBER 2026",
    title: ["Structured Context,", "technical whitepaper."],
    lead: "December 2026 systems architecture whitepaper for architects, agent engineers, and post-training researchers, available to read online or download as a print-ready A4 PDF.",
    status: [
      ["Edition", "2026-12"],
      ["Format", "Web · PDF"],
      ["Publisher", "Newvar"],
    ],
    readOnline: "Read online",
    downloadPdf: (pages: number) => `Download PDF (${pages} pp.)`,
    highlights: {
      "technology-and-cognition": [
        "Self-maintained Structured Context, atomic transactions, and Dual-Evaluator abstraction",
        "Selective Retirement, bounded recall, and prefix-cache economics",
        "Multi-session shared cognition, native multi-threaded concurrency, and Agent Cell",
        "Cognitive versions, forking experiments, and leakage-free execution trajectories",
      ],
    } as Record<WhitepaperSlug, readonly string[]>,
    pathsLabel: "Suggested reading paths",
    paths: [
      ["01", "Systems architects & infra teams", "Focus on Chapters 1–3 and the Appendix alongside the open specs and Rust source to inspect transactions, Selective Retirement, and permission boundaries."],
      ["02", "Runtime & multi-device engineers", "Read Chapters 4–5 for native multi-threaded concurrency, durable scheduling, cognition-execution separation, and Agent Cell stateful hosting."],
      ["03", "Researchers & post-training teams", "Focus on Chapters 6–7 (cognitive versioning, forks, and leakage-free trajectories), paired with the research preprint and public evaluation directory."],
    ],
    closingLabel: "Further reading",
    closingBody: "Formal semantics and quantitative benchmark tables live separately in the research preprint and open standards workspace. For product planning or commercial partnership materials, contact Newvar directly.",
    closingPaper: "View the research preprint",
    closingStandards: "Browse 12 open standard drafts",
    closingDocs: "Open the getting-started guide",
    closingContact: "Contact Newvar",
  },
} as const;

const readerCopy = {
  zh: {
    backHub: "技术白皮书",
    downloadsHeading: "正式 PDF 下载",
    downloadCurrent: (pages: number) => `下载 PDF（${pages} 页）`,
    relatedHeading: "配套资源",
    relatedPaper: "研究预印本",
    relatedStandards: "开放规范草案",
    onThisPage: "本页目录",
    minute: "分钟阅读",
    editionLabel: "2026 年 12 月版",
    footerBack: "返回白皮书总览",
  },
  en: {
    backHub: "Technical whitepaper",
    downloadsHeading: "Print-ready PDF",
    downloadCurrent: (pages: number) => `Download PDF (${pages} pp.)`,
    relatedHeading: "Related resources",
    relatedPaper: "Research preprint",
    relatedStandards: "Open standards",
    onThisPage: "On this page",
    minute: "min read",
    editionLabel: "December 2026 edition",
    footerBack: "Back to overview",
  },
} as const;

function readingMinutes(wp: WhitepaperRecord): number {
  if (wp.locale === "zh") {
    return Math.max(1, Math.ceil(wp.body.replace(/\s+/g, "").length / 480));
  }
  return Math.max(1, Math.ceil(wp.body.trim().split(/\s+/).length / 220));
}

export function WhitepaperHub({ locale }: { locale: Locale }) {
  const t = hubCopy[locale];
  const otherLocale: Locale = locale === "zh" ? "en" : "zh";
  const volumes = whitepapersFor(locale);

  return (
    <div className="content-site whitepaper-site">
      <JsonLd data={whitepaperHubJsonLd(locale)} />
      <SiteHeader
        locale={locale}
        otherLanguageHref={sitePath(otherLocale, "/whitepaper")}
        activeSection="whitepaper"
      />
      <main id="main-content" tabIndex={-1}>
        <article className={`project-page whitepaper-page whitepaper-page--${locale}`}>
          <header className="whitepaper-hero">
            <div>
              <p className="eyebrow">{t.eyebrow}</p>
              <h1>{t.title.map((line) => <span key={line}>{line}</span>)}</h1>
            </div>
            <div className="whitepaper-hero__intro">
              <p>{t.lead}</p>
              <dl className="whitepaper-status">
                {t.status.map(([label, value]) => (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd>{value}</dd>
                  </div>
                ))}
              </dl>
            </div>
          </header>

          <section
            className={volumes.length === 1 ? "whitepaper-volumes whitepaper-volumes--single" : "whitepaper-volumes"}
            aria-label={locale === "zh" ? "白皮书" : "Whitepaper"}
          >
            {volumes.map((wp) => {
              return (
                <article className="whitepaper-card" key={wp.slug}>
                  <div className="whitepaper-card__meta">
                    <span>{wp.label}</span>
                    <em>{wp.published.slice(0, 7)}</em>
                  </div>
                  <h2>{wp.title}</h2>
                  <p className="whitepaper-card__subtitle">{wp.subtitle}</p>
                  <p className="whitepaper-card__audience">{wp.audience}</p>
                  <p className="whitepaper-card__desc">{wp.description}</p>
                  <ul className="whitepaper-card__points">
                    {t.highlights[wp.slug].map((point) => (
                      <li key={point}>{point}</li>
                    ))}
                  </ul>
                  <div className="whitepaper-card__actions">
                    <Link className="button button--primary" href={whitepaperHref(locale, wp.slug)}>
                      {t.readOnline} <span aria-hidden="true">→</span>
                    </Link>
                    <a className="button" href={wp.pdf} download={wp.pdfFilename}>
                      {t.downloadPdf(wp.pages)} <span aria-hidden="true">↓</span>
                    </a>
                  </div>
                </article>
              );
            })}
          </section>

          <section className="project-page__section">
            <p className="project-page__label">{t.pathsLabel}</p>
            <div className="project-page__rows project-page__rows--compact">
              {t.paths.map(([index, title, body]) => (
                <article key={index}>
                  <span>{index}</span>
                  <h2>{title}</h2>
                  <p>{body}</p>
                </article>
              ))}
            </div>
          </section>

          <section className="project-page__closing">
            <div>
              <span>{t.closingLabel}</span>
              <p>{t.closingBody}</p>
            </div>
            <div className="project-page__closing-links">
              <Link href={sitePath(locale, "/paper")}>{t.closingPaper} <span aria-hidden="true">→</span></Link>
              <Link href={sitePath(locale, "/standards")}>{t.closingStandards} <span aria-hidden="true">→</span></Link>
              <Link href={sitePath(locale, "/docs/getting-started")}>{t.closingDocs} <span aria-hidden="true">→</span></Link>
              <a href="https://newvar.ai#contact" target="_blank" rel="noopener noreferrer">{t.closingContact} <span aria-hidden="true">↗</span></a>
            </div>
          </section>
        </article>
      </main>
      <SiteFooter locale={locale} />
    </div>
  );
}

export function WhitepaperArticle({
  locale,
  whitepaper,
}: {
  locale: Locale;
  whitepaper: WhitepaperRecord;
}) {
  const t = readerCopy[locale];
  const { html, headings } = renderWhitepaperHtml(whitepaper);

  return (
    <div className="content-site whitepaper-site whitepaper-reader-site">
      <JsonLd data={whitepaperArticleJsonLd(whitepaper)} />
      <SiteHeader
        locale={locale}
        otherLanguageHref={otherWhitepaperLocaleHref(locale, whitepaper.slug)}
        activeSection="whitepaper"
      />
      <main id="main-content" tabIndex={-1}>
        <div className="whitepaper-reader">
          <aside className="whitepaper-reader__sidebar" aria-label={locale === "zh" ? "白皮书导航" : "Whitepaper navigation"}>
            <Link className="whitepaper-reader__home" href={whitepaperHref(locale)}>
              <span aria-hidden="true">←</span> {t.backHub}
            </Link>

            <section>
              <h2>{t.downloadsHeading}</h2>
              <a href={whitepaper.pdf} download={whitepaper.pdfFilename}>
                {t.downloadCurrent(whitepaper.pages)} ↓
              </a>
            </section>

            <section>
              <h2>{t.relatedHeading}</h2>
              <Link href={sitePath(locale, "/paper")}>{t.relatedPaper} →</Link>
              <Link href={sitePath(locale, "/standards")}>{t.relatedStandards} →</Link>
            </section>
          </aside>

          <article className="whitepaper-article">
            <header className="whitepaper-article__header">
              <p className="eyebrow">{`${whitepaper.label} · ${t.editionLabel}`}</p>
              <h1>{whitepaper.title}</h1>
              <p className="whitepaper-article__subtitle">{whitepaper.subtitle}</p>
              <div className="whitepaper-article__meta">
                <span>{whitepaper.author}</span>
                <span>{readingMinutes(whitepaper)} {t.minute}</span>
              </div>
              <div className="whitepaper-article__actions">
                <a className="button button--primary" href={whitepaper.pdf} download={whitepaper.pdfFilename}>
                  {t.downloadCurrent(whitepaper.pages)} <span aria-hidden="true">↓</span>
                </a>
              </div>
            </header>

            <details className="whitepaper-mobile-toc">
              <summary>{t.onThisPage}</summary>
              <nav aria-label={t.onThisPage}>
                {headings.map((heading) => (
                  <a
                    className={heading.level === 3 ? "is-nested" : undefined}
                    href={`#${heading.id}`}
                    key={heading.id}
                  >
                    {heading.text}
                  </a>
                ))}
              </nav>
            </details>

            <div className="doc-prose whitepaper-prose" dangerouslySetInnerHTML={{ __html: html }} />

            <footer className="whitepaper-article__footer">
              <div />
              <div className="whitepaper-article__footer-links">
                <a href={whitepaper.pdf} download={whitepaper.pdfFilename}>
                  {t.downloadCurrent(whitepaper.pages)} <span aria-hidden="true">↓</span>
                </a>
                <Link href={whitepaperHref(locale)}>{t.footerBack}</Link>
              </div>
            </footer>
          </article>

          <aside className="whitepaper-reader__toc" aria-label={t.onThisPage}>
            <strong>{t.onThisPage}</strong>
            {headings.map((heading) => (
              <a
                className={heading.level === 3 ? "is-nested" : undefined}
                href={`#${heading.id}`}
                key={heading.id}
              >
                {heading.text}
              </a>
            ))}
          </aside>
        </div>
      </main>
      <SiteFooter locale={locale} />
    </div>
  );
}
