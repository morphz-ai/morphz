import { useEffect, useRef, useState } from "react";
import { Check, CheckCheck, X } from "lucide-react";
import { quoteSource } from "./text-quote-dom.js";
import { type ScriptDraft } from "../../../packages/core/src/script-studio.js";
import type { ScriptLocation } from "../../../packages/core/src/script-delivery.js";
import type { ScriptRun } from "./ScriptStudio.js";
import type { ScriptDirectoryItem } from "../../../packages/core/src/script-editor.js";
import type { ScriptEditorProduction } from "./script-editor-reader.js";
import type { WorkspaceClient } from "./client.js";
import { useScriptEditorRead } from "./useScriptEditorRead.js";
import { Button } from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";
import { formatDateTime } from "./i18n/format.js";

const SCRIPT_TIME_FORMAT: Intl.DateTimeFormatOptions = {
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
};

function getCandidateStatusLabels() {
  return {
    pending: t("script.candidates.statusPending"),
    accepted: t("script.candidates.statusAccepted"),
    rejected: t("script.candidates.statusRejected"),
  };
}

function getFieldLabels(): Record<keyof ScriptDraft, string> {
  return {
    title: t("script.field.title"),
    text: t("script.field.text"),
    order: t("script.field.order"),
    basis: t("script.field.basis"),
    parentId: t("script.field.parentId"),
    dependencies: t("script.field.dependencies"),
    sources: t("script.field.sources"),
    location: t("script.field.location"),
    storyTime: t("script.field.storyTime"),
    characters: t("script.field.characters"),
    audienceKnowledge: t("script.field.audienceKnowledge"),
    characterKnowledge: t("script.field.characterKnowledge"),
    setupPayoff: t("script.field.setupPayoff"),
    productionNotes: t("script.field.productionNotes"),
  };
}

function formatFieldValue(
  resolveTitle: (id: string, revision?: number) => string | undefined,
  draft: ScriptDraft,
  key: keyof ScriptDraft,
): string {
  const title = (id: string) => {
    const ref = draft.dependencies.find((r) => r.itemId === id);
    return resolveTitle(id, ref?.revision) || t("script.fieldValue.unavailableDoc");
  };
  if (key === "basis")
    return {
      original: t("script.fieldValue.basisOriginal"),
      source: t("script.fieldValue.basisSource"),
      adaptation: t("script.fieldValue.basisAdaptation"),
    }[draft.basis];
  if (key === "parentId")
    return draft.parentId
      ? title(draft.parentId)
      : t("script.fieldValue.unassigned");
  if (key === "characters")
    return (
      draft.characters.map(title).join(t("script.fieldValue.listSep")) ||
      t("script.fieldValue.none")
    );
  if (key === "dependencies")
    return (
      draft.dependencies
        .map((r) => `${title(r.itemId)} · v${r.revision}`)
        .join("\n") || t("script.fieldValue.none")
    );
  if (key === "sources")
    return (
      draft.sources
        .map(
          (r, i) =>
            `${t("script.fieldValue.sourceRefTitle", { index: i + 1, revision: r.revision })}\n${r.quote || t("script.fieldValue.wholeVersionRef")}`,
        )
        .join("\n") || t("script.fieldValue.none")
    );
  return String(draft[key] ?? "");
}

export function ScriptCandidates({
  client,
  activeView,
  production,
  item,
  canWrite,
  dirty,
  deliveryTarget,
  run,
  onShowBody,
}: {
  client: WorkspaceClient;
  activeView: boolean;
  production: ScriptEditorProduction;
  item: ScriptDirectoryItem;
  canWrite: boolean;
  dirty: boolean;
  deliveryTarget?: ScriptLocation & { requestId: string };
  run: ScriptRun;
  onShowBody: () => void;
}) {
  useLocale();
  const statusLabels = getCandidateStatusLabels();
  const fieldLabels = getFieldLabels();
  const page = useScriptEditorRead(
    `candidates:${client.boot!.csrfToken}:${production.id}:${item.id}`,
    production.activityRevision,
    () => client.readScriptEditorPage(production, "candidates", item.id),
    activeView,
  );
  const candidates = page.value?.candidates ?? [];
  const [selected, setSelected] = useState(deliveryTarget?.candidateId ?? "");
  const [decision, setDecision] = useState<"accept" | "reject" | null>(null);
  const busy = decision !== null;
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const candidateList = useRef<HTMLElement>(null);
  useEffect(() => {
    if (deliveryTarget?.candidateId) setSelected(deliveryTarget.candidateId);
  }, [deliveryTarget?.requestId]);
  const summary =
    candidates.find((c) => c.id === selected) ??
    candidates.find((c) => c.id === page.value?.defaultCandidateId) ??
    candidates[0];
  const detail = useScriptEditorRead(
    `candidate:${client.boot!.csrfToken}:${production.id}:${summary?.id ?? ""}`,
    production.activityRevision,
    async () => {
      const candidate = await client.readScriptCandidate(
        production,
        summary!.id,
      );
      const before = await client.readScriptVersion(
        production,
        item.id,
        candidate.baseRevision,
      );
      const titles = new Map<string, string>();
      const refs: Array<{ key: string; itemId: string; revision: number }> = [];
      for (const draft of [candidate.draft, before.draft])
        for (const ref of draft.dependencies) {
          const key = `${ref.itemId}:${ref.revision}`;
          if (!refs.some((item) => item.key === key)) {
            refs.push({ key, itemId: ref.itemId, revision: ref.revision });
          }
        }
      for (let i = 0; i < refs.length; i += 4) {
        const batch = await Promise.all(
          refs.slice(i, i + 4).map(async (ref) => {
            const ver = await client.readScriptVersion(
              production,
              ref.itemId,
              ref.revision,
            );
            return [ref.key, ver.draft.title] as const;
          }),
        );
        for (const [key, title] of batch) titles.set(key, title);
      }
      return { candidate, before: before.draft, titles };
    },
    activeView && !!summary,
  );
  const candidate = detail.value?.candidate;
  useEffect(() => {
    const list = candidateList.current;
    const selected = list?.querySelector<HTMLElement>('[aria-current="true"]');
    if (!list || !selected) return;
    // Scroll the switcher only; never move the user's reading viewport.
    const bounds = list.getBoundingClientRect(),
      target = selected.getBoundingClientRect();
    if (target.left < bounds.left) list.scrollLeft -= bounds.left - target.left;
    else if (target.right > bounds.right)
      list.scrollLeft += target.right - bounds.right;
  }, [candidate?.id]);
  if (!candidate)
    return (
      <p
        className="script-hint"
        role={page.error || detail.error ? "alert" : undefined}
      >
        {page.error ||
          detail.error ||
          (page.pending || detail.pending
            ? t("script.candidates.reading")
            : t("script.candidates.empty"))}
      </p>
    );
  const c = candidate;
  const ordinal = c.ordinal;
  const adoptedVersion = c.acceptedRevision
    ? { revision: c.acceptedRevision }
    : null;
  const before = detail.value?.before;
  const obsolete = c.stale;
  const displayStatus = (entry: {
    status: keyof typeof statusLabels;
    stale: boolean;
  }) =>
    entry.status === "pending" && entry.stale
      ? t("script.candidates.statusStale")
      : statusLabels[entry.status];
  const blocked =
    !detail.fresh || !page.fresh
      ? t("script.candidates.blockedVerifying")
      : !canWrite
        ? t("script.candidates.blockedNoWrite")
        : item.status === "locked"
          ? t("script.candidates.blockedLocked")
          : dirty
            ? t("script.candidates.blockedDirty")
            : obsolete
              ? t("script.candidates.blockedStale")
              : "";
  const fields = before
    ? (Object.keys(c.draft) as (keyof ScriptDraft)[]).filter(
        (k) =>
          k !== "text" &&
          JSON.stringify(before[k]) !== JSON.stringify(c.draft[k]),
      )
    : [];
  async function decide(decision: "accept" | "reject") {
    if (submitting.current) return;
    submitting.current = true;
    setSelected(c.id);
    setDecision(decision);
    setError("");
    try {
      await run({
        action: "decide-candidate",
        productionId: production.id,
        candidateId: c.id,
        expectedRevision: c.revision,
        decision,
      });
      heading.current?.focus({ preventScroll: true });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      submitting.current = false;
      setDecision(null);
    }
  }
  return (
    <div className="script-candidate-browser">
      {candidates.length > 1 && (
        <nav
          ref={candidateList}
          className="script-candidate-list"
          aria-label={t("script.candidates.chooseLabel")}
        >
          {candidates.map((entry) => {
            const number = entry.ordinal;
            return (
              <Button
                unstyled
                key={entry.id}
                type="button"
                disabled={busy}
                aria-current={entry.id === c.id ? "true" : undefined}
                aria-label={t("script.candidates.itemAria", {
                  number,
                  status: displayStatus(entry),
                })}
                title={t("script.candidates.itemTitle", {
                  latest:
                    number === page.value?.total
                      ? t("script.candidates.latestPrefix")
                      : "",
                  time: formatDateTime(entry.createdAt, SCRIPT_TIME_FORMAT),
                  count: entry.textCharacters,
                })}
                onClick={() => {
                  setSelected(entry.id);
                  setError("");
                }}
              >
                <strong>
                  {t("script.candidates.itemLabel", { number })}
                </strong>
                <span className="script-candidate-state">
                  {displayStatus(entry)}
                </span>
                {number === page.value?.total && (
                  <small className="script-candidate-latest">
                    {t("script.candidates.latest")}
                  </small>
                )}
              </Button>
            );
          })}
        </nav>
      )}
      <article
        className="script-candidate-detail"
        {...quoteSource({
          kind: "script",
          projectId: production.projectId,
          title: t("script.candidates.quoteTitle", {
            production: production.title,
            title: c.draft.title,
            ordinal,
          }),
          productionId: production.id,
          entryId: item.id,
          revision: c.baseRevision,
          candidateId: c.id,
        })}
        key={c.id}
        data-script-result-id={c.id}
        data-delivery-target={deliveryTarget?.candidateId === c.id || undefined}
        aria-busy={busy}
      >
        <header className="script-candidate-heading">
          <div>
            <h3 ref={heading} tabIndex={-1}>
              {t("script.candidates.itemLabel", { number: ordinal })}
              <span className="script-candidate-state">{displayStatus(c)}</span>
            </h3>
            <p className="script-hint">
              {t("script.candidates.meta", {
                time: formatDateTime(c.createdAt, SCRIPT_TIME_FORMAT),
                count: Array.from(c.draft.text).length,
                revision: c.baseRevision,
              })}
            </p>
          </div>
          <div className="script-edit-actions">
            {c.status === "pending" ? (
              <>
                <Button
                  variant="secondary"
                  size="sm"
                  className="secondary-action"
                  type="button"
                  disabled={!canWrite || busy || !detail.fresh || !page.fresh}
                  onClick={() => void decide("reject")}
                >
                  <X />
                  {decision === "reject"
                    ? t("script.candidates.rejecting")
                    : t("script.candidates.reject")}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  type="button"
                  disabled={!!blocked || busy}
                  title={blocked || undefined}
                  onClick={() => void decide("accept")}
                >
                  <Check />
                  {decision === "accept"
                    ? t("script.candidates.accepting")
                    : t("script.candidates.accept")}
                </Button>
              </>
            ) : (
              <Button
                variant="secondary"
                size="sm"
                className="secondary-action"
                type="button"
                onClick={onShowBody}
              >
                <CheckCheck />
                {t("script.candidates.viewBody")}
              </Button>
            )}
          </div>
        </header>
        {error && <p role="alert">{error}</p>}
        {c.status === "accepted" && adoptedVersion && (
          <p className="script-candidate-notice" role="status">
            {adoptedVersion.revision === item.revision
              ? t("script.candidates.acceptedCurrent", {
                  revision: adoptedVersion.revision,
                })
              : t("script.candidates.acceptedPrevious", {
                  acceptedRevision: adoptedVersion.revision,
                  currentRevision: item.revision,
                })}
          </p>
        )}
        {c.status === "pending" && blocked && (
          <p className="script-candidate-warning">{blocked}</p>
        )}
        <section
          className="script-candidate-body"
          aria-label={t("script.candidates.bodyAria")}
        >
          {c.draft.title !== item.title && <h4>{c.draft.title}</h4>}
          <pre>{c.draft.text || t("script.candidates.emptyBody")}</pre>
        </section>
        <div className="script-candidate-inspection">
          <details>
            <summary>{t("script.candidates.diffSummary")}</summary>
            {before ? (
              <ScriptDiff before={before.text} after={c.draft.text} />
            ) : (
              <p>{t("script.candidates.diffUnavailable")}</p>
            )}
          </details>
          {fields.length > 0 && before && (
            <details>
              <summary>
                {t("script.candidates.otherFieldsSummary", {
                  count: fields.length,
                })}
              </summary>
              {fields.map((field) => (
                <section key={field}>
                  <h4>{fieldLabels[field]}</h4>
                  <div className="script-diff">
                    <section>
                      <strong>{t("script.candidates.originalVersion")}</strong>
                      <pre>
                        {formatFieldValue(
                          (id, revision) =>
                            detail.value?.titles.get(`${id}:${revision}`),
                          before,
                          field,
                        )}
                      </pre>
                    </section>
                    <section>
                      <strong>{t("script.candidates.candidateDraft")}</strong>
                      <pre>
                        {formatFieldValue(
                          (id, revision) =>
                            detail.value?.titles.get(`${id}:${revision}`),
                          c.draft,
                          field,
                        )}
                      </pre>
                    </section>
                  </div>
                  {(
                    [
                      "sources",
                      "dependencies",
                      "characters",
                      "parentId",
                    ] as string[]
                  ).includes(field) && (
                    <details>
                      <summary>{t("script.common.traceInfo")}</summary>
                      <pre>{JSON.stringify(before[field], null, 2)}</pre>
                      <pre>{JSON.stringify(c.draft[field], null, 2)}</pre>
                    </details>
                  )}
                </section>
              ))}
            </details>
          )}
          {c.explanation && (
            <details>
              <summary>{t("script.candidates.explanationSummary")}</summary>
              <p className="script-candidate-explanation">{c.explanation}</p>
            </details>
          )}
        </div>
      </article>
    </div>
  );
}

function ScriptDiff({ before, after }: { before: string; after: string }) {
  useLocale();
  const left = before.split("\n"),
    right = after.split("\n");
  let prefix = 0,
    suffix = 0;
  while (
    prefix < left.length &&
    prefix < right.length &&
    left[prefix] === right[prefix]
  )
    prefix++;
  while (
    suffix < left.length - prefix &&
    suffix < right.length - prefix &&
    left[left.length - 1 - suffix] === right[right.length - 1 - suffix]
  )
    suffix++;
  const show = (lines: string[], side: "before" | "after") => (
    <pre>
      {lines.map((line, n) => (
        <span
          key={n}
          className={
            n >= prefix && n < lines.length - suffix
              ? `script-diff-${side}`
              : ""
          }
        >
          {line || " "}
          {"\n"}
        </span>
      ))}
    </pre>
  );
  return (
    <div className="script-diff">
      <section aria-label={t("script.candidates.diffBeforeAria")}>
        <strong>{t("script.candidates.originalVersion")}</strong>
        {before ? (
          show(left, "before")
        ) : (
          <p className="script-hint">
            {t("script.candidates.diffBeforeEmpty")}
          </p>
        )}
      </section>
      <section aria-label={t("script.candidates.diffAfterAria")}>
        <strong>{t("script.candidates.candidateDraft")}</strong>
        {show(right, "after")}
      </section>
    </div>
  );
}
