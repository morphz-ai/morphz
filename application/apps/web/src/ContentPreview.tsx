import { lazy, Suspense, useEffect, useRef, useState } from "react";
import type { Artifact } from "../../../packages/core/src/model.js";
import { catalogExcerpt, publicationLabels } from "./content-catalog.js";
import { scopeCloudApiUrl } from "./cloud-workspace-agent.js";
import { t, useLocale } from "./i18n/index.js";
const PdfPreview = lazy(() => import("./PdfPreview.js"));
export function ContentPreview({ artifact: a }: { artifact: Artifact }) {
  useLocale();
  const root = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "100px" },
    );
    if (root.current) observer.observe(root.current);
    return () => observer.disconnect();
  }, []);
  const c = a.content;
  return (
    <div className="artifact-preview" data-kind={c.kind} ref={root}>
      {c.kind === "image" ? (
        <img
          loading="lazy"
          src={scopeCloudApiUrl(`/api/assets/${c.assetId}`)}
          alt={c.alt || a.title}
        />
      ) : c.kind === "pdf" ||
        (c.kind === "publication" && c.format === "pdf") ? (
        <>
          {visible && (
            <Suspense
              fallback={<span>{t("common.contentPreview.loading")}</span>}
            >
              <PdfPreview
                assetId={c.assetId}
                url={
                  c.kind === "publication"
                    ? scopeCloudApiUrl(
                        `/api/reader/original?artifactId=${encodeURIComponent(a.id)}&revision=${a.revision}`,
                      )
                    : undefined
                }
              />
            </Suspense>
          )}
          <small>
            {t("common.contentPreview.pageCount", {
              count: c.kind === "pdf" ? c.pages.length : c.sections.length,
            })}
          </small>
        </>
      ) : c.kind === "publication" ? (
        <div className="publication-preview">
          <strong>
            {publicationLabels[c.format]} ·{" "}
            {t("common.contentPreview.sectionCount", {
              count: c.sections.length,
            })}
          </strong>
          {c.author && <span>{c.author}</span>}
          <p>
            {c.sections
              .slice(0, 3)
              .map((section) => section.title)
              .filter((title) => title && title !== a.title)
              .join("　")}
          </p>
        </div>
      ) : c.kind === "interactive" ? (
        <div className="content-table-preview">
          {c.description && <p>{c.description}</p>}
          <table
            aria-label={t("common.contentPreview.tableAriaLabel", {
              title: a.title,
            })}
          >
            <thead>
              <tr>
                {c.columns.slice(0, 3).map((col) => (
                  <th key={col.id}>{col.title}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {c.rows.slice(0, 3).map((row) => (
                <tr key={row.id}>
                  {c.columns.slice(0, 3).map((col) => (
                    <td key={col.id}>
                      {typeof row.cells[col.id] === "boolean"
                        ? row.cells[col.id]
                          ? t("common.contentPreview.yes")
                          : t("common.contentPreview.no")
                        : String(row.cells[col.id] ?? "—")}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          <small>
            {t("common.contentPreview.recordCount", { count: c.rows.length })}
            {c.columns.length > 3
              ? t("common.contentPreview.fieldCountSuffix", {
                  count: c.columns.length,
                })
              : ""}
          </small>
        </div>
      ) : c.kind === "website" ? (
        <>
          <strong className="content-domain">{new URL(c.url).hostname}</strong>
          <p>{catalogExcerpt(a)}</p>
        </>
      ) : (
        <p>
          {catalogExcerpt(a) ||
            (c.kind === "document" && !c.markdown.trim()
              ? t("common.contentPreview.emptyDocument")
              : t("common.contentPreview.noTextPreview"))}
        </p>
      )}
    </div>
  );
}
