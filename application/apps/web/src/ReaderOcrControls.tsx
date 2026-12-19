import { useEffect, useRef, useState } from "react";
import { ScanText, Square, Pencil } from "lucide-react";
import { useObservedRead } from "./useObservedRead.js";
import type { WorkspaceClient } from "./client.js";
import type { ReadingSection } from "../../../packages/core/src/reader.js";
import {
  readingPage,
  type OcrLayout,
  type ReaderOcrStatus,
} from "../../../packages/core/src/reader-ocr.js";
import { Button, Select, Textarea } from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";

export function ReaderOcrControls({
  client,
  artifactId,
  revision,
  section,
  active,
  onOpen,
  onFocusLine,
}: {
  client: WorkspaceClient;
  artifactId: string;
  revision: number;
  section: ReadingSection;
  active: boolean;
  onOpen: (id: string) => void;
  onFocusLine: (line: number) => void;
}) {
  useLocale();
  const binding = { artifactId, revision, page: readingPage(section.id) };
  const scope = JSON.stringify([
    client.boot?.centerId,
    client.boot?.principalId,
    client.boot?.csrfToken,
    artifactId,
    revision,
    binding.page,
  ]);
  const [expanded, setExpanded] = useState(!section.text.trim()),
    [storedStatus, storeStatus] = useState<{
      scope: string;
      value: ReaderOcrStatus;
    } | null>(null);
  const status = storedStatus?.scope === scope ? storedStatus.value : null;
  const setStatus = (value: ReaderOcrStatus) => storeStatus({ scope, value });
  const identityGeneration = client.boot?.csrfToken;
  const readOcr = (
    request: Parameters<WorkspaceClient["readingOcr"]>[0],
    signal?: AbortSignal,
  ) => client.readingOcr(request, signal, identityGeneration);
  const [layout, setLayout] = useState<OcrLayout>(
      section.ocr?.layout ?? "horizontal",
    ),
    [storedError, storeError] = useState({ scope, value: "" });
  const error = storedError.scope === scope ? storedError.value : "";
  const setError = (value: string) => storeError({ scope, value });
  const [storedBusy, storeBusy] = useState({ scope, value: false }),
    [line, setLine] = useState(0),
    [correction, setCorrection] = useState("");
  const busy = storedBusy.scope === scope && storedBusy.value;
  const setBusy = (value: boolean) => storeBusy({ scope, value });
  const job = useRef<{ id: string; scope: string } | null>(null),
    mounted = useRef(true);
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const currentIdentity = useRef(identityGeneration);
  currentIdentity.current = identityGeneration;
  const running = !!status && ["loading", "recognizing"].includes(status.state);
  useObservedRead({
    scope: JSON.stringify([scope, status?.jobId ?? null]),
    enabled: expanded && active && client.online,
    revision: client.domainChangeRevisions?.ocr ?? client.workspaceChangeRevision,
    read: (signal) =>
      readOcr(
        {
          operation: "status",
          ...binding,
          ...(status?.jobId ? { jobId: status.jobId } : {}),
        },
        signal,
      ),
    publish: (next) => {
      setStatus(next);
      setError(next.message ?? "");
      if (["complete", "cancelled", "failed"].includes(next.state)) {
        const owned =
          job.current?.scope === scope && job.current.id === next.jobId;
        if (job.current?.scope === scope) job.current = null;
        if (owned && next.state === "complete" && next.sectionId)
          onOpen(next.sectionId);
      }
    },
    failed: (cause) =>
      setError(
        cause instanceof Error ? cause.message : t("reader.ocr.statusReadFailed"),
      ),
  });
  useEffect(() => {
    mounted.current = true;
    setBusy(false);
    setError("");
    setLayout(section.ocr?.layout ?? "horizontal");
    setLine(0);
    setCorrection(
      section.ocr?.items[0]?.correction ?? section.ocr?.items[0]?.text ?? "",
    );
    return () => {
      mounted.current = false;
    };
  }, [scope]);
  async function start() {
    setBusy(true);
    setError("");
    const jobId = crypto.randomUUID();
    const startIdentity = identityGeneration;
    job.current = { id: jobId, scope };
    try {
      const next = await readOcr({
        operation: "start",
        ...binding,
        jobId,
        layout,
        download: !status?.installed,
        force: !!section.ocr,
      });
      if (startIdentity !== currentIdentity.current) {
        void readOcr({ operation: "cancel", ...binding, jobId }).catch(
          () => {},
        );
        return;
      }
      if (!mounted.current || currentScope.current !== scope) {
        return;
      }
      setStatus(next);
      if (next.state === "complete" && next.sectionId) {
        job.current = null;
        onOpen(next.sectionId);
      }
    } catch (e) {
      if (mounted.current && currentScope.current === scope)
        setError((e as Error).message);
      if (job.current?.scope === scope) job.current = null;
    } finally {
      if (mounted.current && currentScope.current === scope) setBusy(false);
    }
  }
  async function saveCorrection() {
    setBusy(true);
    setError("");
    try {
      const next = await readOcr({
        operation: "correct",
        ...binding,
        sectionId: section.id,
        line,
        text: correction,
      });
      if (mounted.current && currentScope.current === scope && next.sectionId)
        onOpen(next.sectionId);
    } catch (e) {
      if (mounted.current && currentScope.current === scope)
        setError((e as Error).message);
    } finally {
      if (mounted.current && currentScope.current === scope) setBusy(false);
    }
  }
  useEffect(() => {
    const item = section.ocr?.items[line];
    setCorrection(item?.correction ?? item?.text ?? "");
  }, [section.id, line]);
  return (
    <details
      className="reader-ocr-controls"
      open={expanded}
      onToggle={(e) => setExpanded(e.currentTarget.open)}
    >
      <summary>
        <ScanText />
        {section.ocr
          ? t("reader.ocr.summaryDone")
          : !section.text.trim()
            ? t("reader.ocr.summaryScanNoText")
            : t("reader.ocr.summaryDefault")}
      </summary>
      <div className="reader-ocr-actions">
        <label>
          {t("reader.ocr.layoutLabel")}{" "}
          <Select
            aria-label={t("reader.ocr.layoutAria")}
            className="w-auto"
            value={layout}
            disabled={running || busy}
            onChange={(e) => setLayout(e.target.value as OcrLayout)}
          >
            <option value="horizontal">{t("reader.ocr.layoutHorizontal")}</option>
            <option value="columns">{t("reader.ocr.layoutColumns")}</option>
            <option value="vertical">{t("reader.ocr.layoutVertical")}</option>
          </Select>
        </label>
        {running ? (
          <>
            <span role="status">
              {status?.state === "loading"
                ? t("reader.ocr.preparingModel")
                : t("reader.ocr.recognizingPage")}
            </span>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                const targetJobId = job.current?.id ?? status?.jobId;
                if (!targetJobId) return;
                job.current = null;
                void readOcr({
                  operation: "cancel",
                  ...binding,
                  jobId: targetJobId,
                })
                  .then(setStatus)
                  .catch((e) => setError(e.message));
              }}
            >
              <Square />
              {t("reader.ocr.cancel")}
            </Button>
          </>
        ) : (
          <Button
            variant="primary"
            size="sm"
            disabled={busy || !status?.available}
            onClick={() => void start()}
          >
            {status?.installed
              ? section.ocr
                ? t("reader.ocr.rerun")
                : t("reader.ocr.run")
              : t("reader.ocr.downloadAndRun")}
          </Button>
        )}
        {status?.sectionId && status.sectionId !== section.id && (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => onOpen(status.sectionId!)}
          >
            {t("reader.ocr.viewSaved")}
          </Button>
        )}
        {section.ocr && (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => onOpen(`page-${binding.page}`)}
          >
            {t("reader.ocr.viewOriginal")}
          </Button>
        )}
      </div>
      <p>{t("reader.ocr.disclaimer")}</p>
      {status?.state === "cancelled" && (
        <p role="status">{t("reader.ocr.cancelled")}</p>
      )}
      {error && <p role="alert">{error}</p>}
      {status && !status.available && <p>{t("reader.ocr.unavailable")}</p>}
      {section.ocr && section.ocr.items.length > 0 && (
        <details className="reader-ocr-correction">
          <summary>
            <Pencil />
            {t("reader.ocr.proofreadSummary")}
          </summary>
          <label>
            {t("reader.ocr.proofreadLineLabel")}{" "}
            <Select
              aria-label={t("reader.ocr.proofreadLineAria")}
              value={line}
              onChange={(e) => {
                setLine(Number(e.target.value));
                onFocusLine(Number(e.target.value));
              }}
            >
              {section.ocr.items.map((item, i) => (
                <option key={i} value={i}>
                  {i + 1} · {(item.correction ?? item.text).slice(0, 38)}
                  {item.score < 0.9 ? t("reader.ocr.reviewSuggested") : ""}
                </option>
              ))}
            </Select>
          </label>
          <Textarea
            aria-label={t("reader.ocr.proofreadInputAria")}
            value={correction}
            rows={2}
            maxLength={4000}
            onChange={(e) => setCorrection(e.target.value)}
          />
          <Button
            variant="primary"
            size="sm"
            disabled={busy}
            onClick={() => void saveCorrection()}
          >
            {t("reader.ocr.saveCorrection")}
          </Button>
          <small>{t("reader.ocr.correctionHint")}</small>
        </details>
      )}
    </details>
  );
}
