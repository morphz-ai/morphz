import Link from "next/link";
import { LinkArrow } from "./LinkArrow";
import type { Locale } from "@/lib/docs";
import { onlineExperiencePublished } from "@/lib/public-experience";
import { sitePath, SITE_LINKS } from "@/lib/site";
import { BrandMark } from "./BrandMark";
import { MobileMenuController } from "./MobileMenuController";
import { ThemeToggle } from "./ThemeToggle";

const copy = {
  zh: {
    experience: "产品",
    essay: "文章",
    paper: "论文",
    whitepaper: "白皮书",
    standards: "规范",
    docs: "文档",
    download: "下载",
    source: "源码",
    language: "切换到英文",
    languageShort: "EN",
    home: "Morphz 首页",
    navigation: "主要导航",
    mobileNav: "移动端导航",
    menu: "导航",
    theme: "切换明暗主题",
    skip: "跳至正文",
  },
  en: {
    experience: "Product",
    essay: "Articles",
    paper: "Paper",
    whitepaper: "Whitepaper",
    standards: "Standards",
    docs: "Docs",
    download: "Download",
    source: "Source",
    language: "Switch to Chinese",
    languageShort: "CN",
    home: "Morphz home",
    navigation: "Primary navigation",
    mobileNav: "Mobile navigation",
    menu: "Menu",
    theme: "Toggle color theme",
    skip: "Skip to main content",
  },
} as const;

export type HeaderSection = "product" | "blog" | "paper" | "whitepaper" | "standards" | "docs" | "download";

export function SiteHeader({
  locale,
  otherLanguageHref,
  immersive = false,
  activeSection,
}: {
  locale: Locale;
  otherLanguageHref?: string;
  immersive?: boolean;
  activeSection?: HeaderSection;
}) {
  const t = copy[locale];
  const home = sitePath(locale, "/");
  const essay = sitePath(locale, "/blog");
  const experience = sitePath(locale, "/product");
  const paper = sitePath(locale, "/paper");
  const whitepaper = sitePath(locale, "/whitepaper");
  const standards = sitePath(locale, "/standards");
  const docs = sitePath(locale, "/docs");
  const download = sitePath(locale, "/download");
  const otherLanguage = otherLanguageHref ?? (locale === "zh" ? "/en" : "/");
  const navigation: readonly (readonly [HeaderSection, string, string])[] = [
    ...(onlineExperiencePublished() ? [["product", experience, t.experience] as const] : []),
    ["blog", essay, t.essay],
    ["paper", paper, t.paper],
    ["whitepaper", whitepaper, t.whitepaper],
    ["standards", standards, t.standards],
    ["docs", docs, t.docs],
    ["download", download, t.download],
  ];

  return (
    <>
      <a className="skip-link" href="#main-content">{t.skip}</a>
      <header className={`site-header${immersive ? " site-header--immersive" : ""}`}>
        <div className="site-header__inner">
          <Link className="brand" href={home} aria-label={t.home}>
            <BrandMark />
            <span className="brand__name">Morphz</span>
          </Link>

          <nav className="site-nav" aria-label={t.navigation}>
            {navigation.map(([key, href, label]) => (
              <Link
                aria-current={activeSection === key ? "page" : undefined}
                data-active={activeSection === key ? "true" : undefined}
                href={href}
                key={href}
              >
                {label}
              </Link>
            ))}
            <a href={SITE_LINKS.source}>{t.source}</a>
          </nav>

          <details className="site-menu">
            <summary aria-label={t.menu}>
              <span className="site-menu__label">{t.menu}</span>
              <span className="site-menu__icon" aria-hidden="true"><i /><i /><i /></span>
            </summary>
            <nav className="site-menu__panel" aria-label={t.mobileNav}>
              {navigation.map(([key, href, label]) => (
                <Link
                  aria-current={activeSection === key ? "page" : undefined}
                  data-active={activeSection === key ? "true" : undefined}
                  href={href}
                  key={href}
                >
                  {label}
                </Link>
              ))}
              <a href={SITE_LINKS.source}>{t.source}<LinkArrow external /></a>
            </nav>
          </details>

          <div className="site-header__meta">
            <ThemeToggle label={t.theme} />
            <Link className="language-switch" href={otherLanguage} aria-label={t.language}>{t.languageShort}</Link>
          </div>
        </div>
      </header>
      <MobileMenuController />
    </>
  );
}
