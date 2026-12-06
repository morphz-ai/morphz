"use client";

import Link from "next/link";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { DocRecord, Locale } from "@/lib/docs";
import { docHref } from "@/lib/docs";

export function DocSearch({ locale, docs }: { locale: Locale; docs: Pick<DocRecord, "slug" | "title" | "description" | "section">[] }) {
  const [query, setQuery] = useState("");
  const containerRef = useRef<HTMLDivElement | null>(null);
  const resultsId = useId();
  const matches = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    if (!normalized) return [];
    return docs
      .filter((doc) => `${doc.title} ${doc.description} ${doc.section} ${doc.slug}`.toLocaleLowerCase().includes(normalized))
      .slice(0, 8);
  }, [docs, query]);
  const placeholder = locale === "zh" ? "搜索文档…" : "Search documentation…";
  const resultsLabel = locale === "zh" ? "文档搜索结果" : "Documentation search results";
  const isOpen = Boolean(query.trim());

  useEffect(() => {
    if (!isOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setQuery("");
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [isOpen]);

  return (
    <div className="doc-search" ref={containerRef}>
      <span className="doc-search__icon" aria-hidden="true">⌕</span>
      <input
        type="search"
        aria-label={placeholder}
        aria-controls={isOpen ? resultsId : undefined}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") setQuery("");
        }}
        placeholder={placeholder}
      />
      {isOpen && (
        <div id={resultsId} className="doc-search__results" role="region" aria-label={resultsLabel} aria-live="polite">
          {matches.length ? matches.map((doc) => (
            <Link href={docHref(locale, doc.slug)} key={doc.slug} onClick={() => setQuery("")}>
              <strong>{doc.title}</strong><span>{doc.description}</span>
            </Link>
          )) : <p>{locale === "zh" ? "没有匹配的文档" : "No matching documentation"}</p>}
        </div>
      )}
    </div>
  );
}
