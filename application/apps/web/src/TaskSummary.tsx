import { useEffect, useRef, useState } from "react";
import { TaskMarkdown } from "./TaskMarkdown.js";
import {
  CircleCheck,
  CircleDashed,
  Clock3,
  UserRound,
  Cpu,
  CalendarDays,
  MessageCircle,
} from "lucide-react";
import type {
  Artifact,
  TaskContent,
  Workspace,
} from "../../../packages/core/src/model.js";
import { actorName } from "./client.js";
import type { WorkspaceClient } from "./client.js";
import type { PlatformContent } from "./platform-client.js";
import { TaskArrangement } from "./TaskArrangement.js";
import { reasoningLabels } from "../../../packages/core/src/inference.js";
import { Button } from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";
import { intlLocale } from "./i18n/format.js";

function getExecutionLabels() {
  return {
    planned: t("tasks.status.planned"),
    active: t("tasks.status.active"),
    waiting: t("tasks.status.waiting"),
    completed: t("tasks.status.completed"),
    cancelled: t("tasks.status.cancelled"),
  };
}
function getAssignmentLabels() {
  return {
    proposed: t("tasks.assignment.proposed"),
    accepted: t("tasks.assignment.accepted"),
    declined: t("tasks.assignment.declined"),
  };
}

/** Reading a task is not editing its database fields. */
export function TaskSummary({
  value,
  artifact,
  state,
  revision,
  onCompose,
  onOpen,
  client,
}: {
  value: TaskContent;
  artifact: Artifact;
  state: Workspace;
  revision: number;
  onCompose?: () => void;
  onOpen: (id: string) => void;
  client?: WorkspaceClient;
}) {
  useLocale();
  const executionLabel = getExecutionLabels();
  const assignmentLabel = getAssignmentLabels();
  const assignee = state.actants.find((a) => a.id === value.assigneeId);
  const StatusIcon =
    value.execution === "completed"
      ? CircleCheck
      : value.execution === "waiting"
        ? Clock3
        : CircleDashed;
  const missingResultIds = value.resultIds.filter(
    (id) =>
      !state.artifacts.some((a) => a.id === id) &&
      !client?.contentCatalog.some((entry) => entry.id === id),
  );
  const clientRef = useRef(client);
  clientRef.current = client;
  const missingScope = JSON.stringify([
    client?.boot?.centerId ?? "",
    client?.boot?.principalId ?? "",
    client?.boot?.csrfToken ?? "",
    client?.contentCatalogVersion ?? 0,
    client?.online ? 1 : 0,
    missingResultIds,
  ]);
  const [resolvedResults, setResolvedResults] = useState<{
    scope: string;
    entries: Map<string, PlatformContent>;
  }>({ scope: "", entries: new Map() });
  const [resolvingResults, setResolvingResults] = useState(false);
  useEffect(() => {
    const currentClient = clientRef.current;
    const uniqueMissingIds = Array.from(new Set(missingResultIds));
    if (!currentClient || uniqueMissingIds.length === 0) {
      setResolvingResults(false);
      return;
    }
    const controller = new AbortController();
    setResolvingResults(true);
    void (async () => {
      const entries = new Map<string, PlatformContent>();
      try {
        if (typeof currentClient.listContentPage === "function") {
          const chunks: string[][] = [];
          for (let i = 0; i < uniqueMissingIds.length; i += 50) {
            chunks.push(uniqueMissingIds.slice(i, i + 50));
          }
          const pages = await Promise.all(
            chunks.map((chunk) =>
              currentClient
                .listContentPage(
                  {
                    contentIds: chunk,
                    archived: "all",
                    includeDeleted: true,
                    limit: chunk.length,
                  },
                  controller.signal,
                )
                .catch(() => null),
            ),
          );
          if (controller.signal.aborted) return;
          for (const page of pages) {
            for (const entry of page?.items ?? []) entries.set(entry.id, entry);
          }
        } else {
          for (let i = 0; i < uniqueMissingIds.length; i += 8) {
            const batch = await Promise.all(
              uniqueMissingIds
                .slice(i, i + 8)
                .map((id) =>
                  currentClient
                    .resolveCatalogContent(id, { includeDeleted: true })
                    .catch(() => null),
                ),
            );
            if (controller.signal.aborted) return;
            for (const entry of batch) if (entry) entries.set(entry.id, entry);
          }
        }
        if (!controller.signal.aborted) {
          setResolvedResults({ scope: missingScope, entries });
        }
      } finally {
        if (!controller.signal.aborted) setResolvingResults(false);
      }
    })();
    return () => {
      controller.abort();
    };
  }, [missingScope]);
  const results = value.resultIds.map((id) => {
    const entry =
      state.artifacts.find((a) => a.id === id) ??
      client?.contentCatalog.find((item) => item.id === id) ??
      (resolvedResults.scope === missingScope
        ? resolvedResults.entries.get(id)
        : undefined);
    return { id, entry };
  });
  const relatedNames = (ids: string[]) =>
    ids
      .map(
        (id) =>
          state.artifacts.find((a) => a.id === id)?.title ??
          client?.contentCatalog.find((entry) => entry.id === id)?.title ??
          t("tasks.common.unavailableObject"),
      )
      .join(t("tasks.common.listSeparator"));
  return (
    <div className="task-summary">
      {client && artifact.content.kind === "task" ? (
        <TaskArrangement
          artifact={{ ...artifact, content: artifact.content }}
          state={state}
          client={client}
        />
      ) : (
        <dl
          className="task-properties"
          aria-label={t("tasks.summary.propertiesAria")}
        >
          <div className="task-state" data-state={value.execution}>
            <dt className="sr-only">{t("tasks.summary.progress")}</dt>
            <dd>
              <StatusIcon size={15} />
              {value.assignment === "declined" &&
              !["completed", "cancelled"].includes(value.execution)
                ? t("tasks.status.needsReschedule")
                : value.execution === "planned" && assignee?.kind === "human"
                  ? t("tasks.status.planned")
                  : executionLabel[value.execution]}
            </dd>
          </div>
          <div>
            <dt>
              <UserRound size={14} />
              <span className="sr-only">{t("tasks.summary.assignee")}</span>
            </dt>
            <dd>
              {!value.assigneeId
                ? t("tasks.common.unassigned")
                : actorName(state, value.assigneeId)}
            </dd>
          </div>
          {value.dueDate && (
            <div>
              <dt>
                <CalendarDays size={14} />
                <span className="sr-only">{t("tasks.summary.dueDate")}</span>
              </dt>
              <dd>{value.dueDate}</dd>
            </div>
          )}
          {assignee?.kind === "agent" && (
            <div>
              <dt>
                <Cpu size={14} />
                <span className="sr-only">
                  {t("tasks.summary.executionModel")}
                </span>
              </dt>
              <dd>
                {value.model || t("tasks.summary.autoModel")}
                {value.reasoningEffort
                  ? ` · ${t("tasks.summary.reasoningEffort", {
                      value: reasoningLabels[value.reasoningEffort],
                    })}`
                  : ""}
              </dd>
            </div>
          )}
        </dl>
      )}
      <div
        className="task-description"
        aria-label={t("tasks.summary.descriptionAria")}
      >
        {value.description ? (
          <TaskMarkdown source={value.description} />
        ) : (
          <p className="muted">{t("tasks.summary.noDescription")}</p>
        )}
      </div>
      {onCompose && (
        <Button
          variant="secondary"
          size="sm"
          className="task-compose-action secondary-action"
          aria-label={t("tasks.summary.composeAria")}
          title={t("tasks.summary.composeTitle")}
          onClick={onCompose}
        >
          <MessageCircle aria-hidden="true" />
          {t("tasks.summary.compose")}
        </Button>
      )}
      {results.length > 0 && (
        <section
          className="task-results"
          aria-label={t("tasks.summary.resultsAria")}
        >
          <h2>{t("tasks.summary.resultsHeading")}</h2>
          {results.map(({ id, entry }) => {
            const isDeleted =
              !!entry &&
              "availability" in entry &&
              entry.availability === "deleted";
            if (!entry) {
              return (
                <Button unstyled key={id} disabled>
                  {resolvingResults
                    ? t("tasks.summary.resultsLoading")
                    : t("tasks.summary.resultUnavailable")}
                </Button>
              );
            }
            if (isDeleted) {
              const deletedLabel = t("tasks.common.deletedLibrarySuffix", {
                title: entry.title,
              });
              return (
                <Button unstyled key={id} disabled title={deletedLabel}>
                  {deletedLabel}
                </Button>
              );
            }
            return (
              <Button unstyled key={id} onClick={() => onOpen(id)}>
                {entry.title}
              </Button>
            );
          })}
        </section>
      )}
      <details className="task-metadata">
        <summary>{t("tasks.summary.detailsSummary")}</summary>
        <dl>
          <div>
            <dt>{t("tasks.summary.progress")}</dt>
            <dd>{executionLabel[value.execution]}</dd>
          </div>
          <div>
            <dt>{t("tasks.summary.assignmentStatus")}</dt>
            <dd>
              {!value.assigneeId
                ? t("tasks.common.unassigned")
                : assignmentLabel[value.assignment]}
            </dd>
          </div>
          <div>
            <dt>{t("tasks.summary.deliveryReview")}</dt>
            <dd>
              {
                {
                  none: t("tasks.delivery.none"),
                  ready: t("tasks.delivery.ready"),
                  accepted: t("tasks.delivery.accepted"),
                }[value.delivery]
              }
            </dd>
          </div>
          {value.notBefore && (
            <div>
              <dt>{t("tasks.summary.startTime")}</dt>
              <dd>{new Date(value.notBefore).toLocaleString(intlLocale())}</dd>
            </div>
          )}
          {value.everySeconds !== null && (
            <div>
              <dt>{t("tasks.summary.recurrence")}</dt>
              <dd>
                {t("tasks.summary.everyMinutes", {
                  count: value.everySeconds / 60,
                })}
              </dd>
            </div>
          )}
          {value.dependsOnIds.length > 0 && (
            <div>
              <dt>{t("tasks.summary.dependencies")}</dt>
              <dd>{relatedNames(value.dependsOnIds)}</dd>
            </div>
          )}
          {value.watchSourceIds.length > 0 && (
            <div>
              <dt>{t("tasks.summary.watchSources")}</dt>
              <dd>{relatedNames(value.watchSourceIds)}</dd>
            </div>
          )}
          <div>
            <dt>{t("tasks.summary.creator")}</dt>
            <dd>{actorName(state, artifact.createdBy.actantId)}</dd>
          </div>
          <div>
            <dt>{t("tasks.summary.createdAt")}</dt>
            <dd>{new Date(artifact.createdAt).toLocaleString(intlLocale())}</dd>
          </div>
          <div>
            <dt>{t("tasks.summary.currentVersion")}</dt>
            <dd>v{revision}</dd>
          </div>
        </dl>
      </details>
    </div>
  );
}
