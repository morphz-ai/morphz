import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, MessagesSquare, Shield, ShieldCheck, Target } from "lucide-react";
import {
  batchableFileApprovalPaths,
  emptyApprovalDelta,
  groupBatchableApprovals,
  isSecretInputApproval,
  reusableApprovalScopes,
  computerApproval,
  type ExecutionApprovalControl,
  type ExecutionAttention,
  type ExecutionScope,
  type ExecutionSnapshot,
} from "../../../packages/core/src/execution.js";
import { SecretInputApprovalCard } from "./features/keychain/SecretInputApprovalCard.js";
import { ComposerOptions } from "./ComposerOptions.js";
import { ApprovalInteraction } from "./ApprovalInteraction.js";
import type { WorkspaceClient } from "./client.js";
import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./components/ui/index.js";
import { t, useLocale, type MessageKey } from "./i18n/index.js";

function getToolLabels(): Record<string, string> {
  return {
    read: t("common.approval.tool.read"),
    read_file: t("common.approval.tool.read"),
    write: t("common.approval.tool.write"),
    write_file: t("common.approval.tool.write"),
    edit: t("common.approval.tool.edit"),
    edit_file: t("common.approval.tool.edit"),
    list_files: t("common.approval.tool.listFiles"),
    search: t("common.approval.tool.search"),
    list_skills: t("common.approval.tool.listSkills"),
    exec: t("common.approval.tool.exec"),
    transfer_artifact: t("common.approval.tool.transferArtifact"),
    request_secret: t("common.approval.tool.requestSecret"),
  };
}

function approvalToolLabel(tool: string): string {
  return getToolLabels()[tool] ?? tool;
}

export function formatApprovalOperation(
  action: ExecutionSnapshot["approvals"][number]["request"]["action"],
): { label: string; text: string } {
  if (action.kind === "shell" && typeof action.command === "string") {
    return { label: t("common.approval.execCommand"), text: action.command };
  }
  if (action.kind === "tool_operation" && typeof action.tool === "string") {
    const operation = String(action.operation ?? "");
    const target = action.target ? String(action.target) : "";
    if (action.tool === "request_secret" && operation === "provide_secret") {
      return {
        label: t("common.approval.requestSecretLabel"),
        text: target
          ? t("common.approval.requestSecretTarget", { target })
          : t("common.approval.tool.requestSecret"),
      };
    }
    const mapped =
      operation === "execute_on_remote_target" ||
      operation === "read_file" ||
      operation === "write_file" ||
      operation === "edit_file"
        ? approvalToolLabel(action.tool)
        : `${approvalToolLabel(action.tool)} · ${operation}`;
    return {
      label: t("common.approval.operation"),
      text: target ? `${mapped} · ${target}` : mapped,
    };
  }
  return { label: t("common.approval.operation"), text: JSON.stringify(action) };
}

export function formatApprovalJustification(justification: string): string {
  const trimmed = justification.trim();
  const localPathMatch =
    /^tool\s+([a-zA-Z0-9_.-]+)\s+requires\s+(read|write)\s+access\s+to\s+'([^']+)'/iu.exec(
      trimmed,
    );
  if (localPathMatch) {
    const [, tool, access, targetPath] = localPathMatch;
    return t("common.approval.justificationLocalPath", {
      tool: approvalToolLabel(tool!),
      access:
        access!.toLowerCase() === "write"
          ? t("common.approval.accessWrite")
          : t("common.approval.accessRead"),
      path: targetPath!,
    });
  }
  const legacyRemoteMatch =
    /^the current Thread is using physical capability '([^']+)' on non-local Execution Target '[^']+' \(([^)]+)\)/iu.exec(
      trimmed,
    );
  if (legacyRemoteMatch) {
    const [, tool, targetName] = legacyRemoteMatch;
    return t("common.approval.justificationLegacyRemote", {
      targetName: targetName!,
      tool: approvalToolLabel(tool!),
    });
  }
  const conciseRemoteMatch =
    /^(?:Runtime|Provider Node)\s+'([^']+)'(?:\s+command\s+`([^`]*)`|\s+on\s+'([^']+)')?\s+on Execution Target\s+'[^']+'\s+\(([^)]+)\)\s+requires approval$/iu.exec(
      trimmed,
    );
  if (conciseRemoteMatch) {
    const [, tool, cmd, path, targetName] = conciseRemoteMatch;
    const detail = cmd
      ? t("common.approval.detailWrap", { detail: cmd })
      : path
        ? t("common.approval.detailWrap", { detail: path })
        : "";
    return t("common.approval.justificationConciseRemote", {
      targetName: targetName!,
      tool: approvalToolLabel(tool!),
      detail,
    });
  }
  return justification;
}

export function ApprovalDetails({
  approval,
  reusable = false,
  heading = true,
  extraRows,
}: {
  reusable?: boolean;
  heading?: boolean;
  approval: ExecutionSnapshot["approvals"][number];
  extraRows?: ReactNode;
}) {
  useLocale();
  const action = approval.request.action;
  const requested = approval.request.requested;
  const interaction =
    action.kind === "tool_operation" &&
    (action.tool === "computer_use" || action.tool === "browser_use");
  const operationSummary = interaction ? null : formatApprovalOperation(action);
  const knownScope = Object.entries(requested).every(([key, value]) =>
    key === "network"
      ? typeof value === "boolean"
      : ["read_roots", "write_roots", "secret_env"].includes(key) &&
        Array.isArray(value) &&
        value.every((entry) => typeof entry === "string"),
  );
  return (
    <>
      {heading && (
        <h3>
          <Shield size={15} />
          {t("common.approval.needsApproval")}
        </h3>
      )}
      {operationSummary ? (
        <>
          <p>{formatApprovalJustification(approval.request.justification)}</p>
          <div className="approval-operation">
            <span>{operationSummary.label}</span>
            <code>{operationSummary.text}</code>
          </div>
        </>
      ) : (
        <ApprovalInteraction request={approval.request} />
      )}
      {action.cwd != null && (
        <div className="approval-operation">
          <span>{t("common.approval.cwd")}</span>
          <code>{String(action.cwd)}</code>
        </div>
      )}
      {(!interaction || !emptyApprovalDelta(requested)) && (
        <div className="approval-operation">
          <span>{t("common.approval.newPermissions")}</span>
          {knownScope ? (
            <div className="approval-capabilities">
              <span>
                {requested.network === true
                  ? t("common.approval.allowNetwork")
                  : t("common.approval.noExtraNetwork")}
              </span>
              {(
                [
                  ["read_roots", t("common.approval.readPrefix")],
                  ["write_roots", t("common.approval.writePrefix")],
                  ["secret_env", t("common.approval.secretEnvPrefix")],
                ] as const
              ).map(
                ([key, label]) =>
                  Array.isArray(requested[key]) &&
                  requested[key].length > 0 && (
                    <div className="approval-capability" key={key}>
                      <span>{label}</span>
                      {(requested[key] as string[]).map((value, index) => (
                        <span key={index}>
                          {index > 0 && t("common.approval.listSeparator")}
                          <code>{value}</code>
                        </span>
                      ))}
                    </div>
                  ),
              )}
            </div>
          ) : (
            <code>{JSON.stringify(requested)}</code>
          )}
        </div>
      )}
      {extraRows}
      <details className="approval-raw">
        <summary>{t("common.approval.viewFullRequest")}</summary>
        <pre>
          {JSON.stringify(
            {
              action,
              requested,
              justification: approval.request.justification,
              thread_id: approval.request.thread_id,
              lease_offer: approval.request.lease_offer,
            },
            null,
            2,
          )}
        </pre>
      </details>
      {(!interaction || reusable) && (
        <small className="muted">
          {reusable
            ? t("common.approval.scopeReusableHint")
            : t("common.approval.scopeOnceHint")}
        </small>
      )}
    </>
  );
}

function batchAccessBadge(tool: string): {
  label: string;
  access: "read" | "write";
} {
  if (tool === "write" || tool === "write_file") {
    return { label: t("common.approval.batchBadgeWrite"), access: "write" };
  }
  if (tool === "edit" || tool === "edit_file" || tool === "apply_patch") {
    return { label: t("common.approval.batchBadgeEdit"), access: "write" };
  }
  if (tool === "list_files") {
    return { label: t("common.approval.batchBadgeList"), access: "read" };
  }
  if (tool === "search") {
    return { label: t("common.approval.batchBadgeSearch"), access: "read" };
  }
  return { label: t("common.approval.batchBadgeRead"), access: "read" };
}

export function ApprovalBatchCard({
  entries,
  scope,
  client,
  available,
  origin,
  onInspect,
  onRecheckNotice,
}: {
  entries: ExecutionAttention["approvals"];
  scope: ExecutionScope;
  client: WorkspaceClient;
  available: boolean;
  origin?: string;
  onInspect?: () => void;
  onRecheckNotice?: (message: string) => void;
}) {
  useLocale();
  const [expanded, setExpanded] = useState(false);
  const [locked, setLocked] = useState(false);
  const [notice, setNotice] = useState("");
  const submitted = useRef(false);
  const previouslySubmitted = entries.some((entry) =>
    client.approvalSubmitted(
      entry.approval.request.approval_id,
      entry.approval.fingerprint,
    ),
  );
  async function decideBatch(type: "batch-allow-once" | "batch-deny") {
    if (submitted.current || !available || previouslySubmitted) return;
    submitted.current = true;
    setLocked(true);
    setNotice(t("common.approval.confirming"));
    try {
      const receipt = (await client.controlExecution({
        scope,
        action: {
          type,
          items: entries.map((entry) => ({
            approvalId: entry.approval.request.approval_id,
            fingerprint: entry.approval.fingerprint,
          })),
        },
      })) as {
        accepted?: boolean;
        decidedCount?: number;
        failedCount?: number;
      };
      if (receipt?.accepted === false) {
        setNotice(
          t("common.approval.batchPartialNotice", {
            decided: receipt.decidedCount ?? 0,
            failed: receipt.failedCount ?? 0,
          }),
        );
      } else {
        setNotice(
          type === "batch-deny"
            ? t("common.approval.batchDeniedNotice", { count: entries.length })
            : t("common.approval.batchSubmittedNotice"),
        );
      }
    } catch (error) {
      setNotice(
        error instanceof Error
          ? error.message
          : t("common.approval.decideFailed"),
      );
    }
    void client.refresh();
  }
  if (expanded) {
    return (
      <div className="approval-batch-expanded">
        <div className="approval-batch-expanded-header">
          <span>
            {t("common.approval.batchTitle", { count: entries.length })}
          </span>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setExpanded(false)}
          >
            {t("common.approval.batchCollapse")}
          </Button>
        </div>
        {entries.map((entry) => (
          <ApprovalCard
            key={entry.approval.request.approval_id + entry.approval.fingerprint}
            entry={entry}
            client={client}
            available={available}
            origin={origin}
            onInspect={onInspect}
            onRecheckNotice={onRecheckNotice}
          />
        ))}
      </div>
    );
  }
  return (
    <section
      className="execution-approval inline-approval"
      aria-label={t("common.approval.batchTitle", { count: entries.length })}
      data-approval-batch-count={entries.length}
    >
      {(origin || onInspect) && (
        <div className="approval-source">
          {origin && (
            <small className="approval-origin" title={origin}>
              {origin}
            </small>
          )}
          {onInspect && (
            <Button variant="secondary" size="sm" onClick={onInspect}>
              {t("common.approval.inspectExecution")}
            </Button>
          )}
        </div>
      )}
      <h3>
        <Shield size={15} />
        {t("common.approval.batchTitle", { count: entries.length })}
      </h3>
      <div className="approval-batch-list">
        {entries.map((entry) => {
          const info = batchableFileApprovalPaths(entry.approval);
          const badge = batchAccessBadge(info.tool);
          const paths = [...info.writePaths, ...info.readPaths];
          return (
            <div
              className="approval-batch-row"
              key={
                entry.approval.request.approval_id + entry.approval.fingerprint
              }
            >
              <span
                className="approval-batch-badge"
                data-access={badge.access}
              >
                {badge.label}
              </span>
              <code>{paths.join("、")}</code>
            </div>
          );
        })}
      </div>
      <small className="muted">{t("common.approval.batchHint")}</small>
      {!available && (
        <p role="status">{t("common.approval.unavailableHint")}</p>
      )}
      {notice && <p role="status">{notice}</p>}
      {!notice && previouslySubmitted && (
        <p role="status">{t("common.approval.awaitingLatestHint")}</p>
      )}
      <div className="execution-actions approval-actions">
        <Button
          variant="secondary"
          size="sm"
          disabled={!available || locked || previouslySubmitted}
          onClick={() => void decideBatch("batch-deny")}
        >
          {t("common.approval.batchDenyAll")}
        </Button>
        <Button
          variant="primary"
          size="sm"
          disabled={!available || locked || previouslySubmitted}
          onClick={() => void decideBatch("batch-allow-once")}
        >
          {t("common.approval.batchAllowOnce")}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setExpanded(true)}
        >
          {t("common.approval.batchReviewIndividually")}
        </Button>
      </div>
    </section>
  );
}

export function ApprovalList({
  entries,
  client,
  available,
  getOrigin,
  getOnInspect,
  onRecheckNotice,
}: {
  entries: ExecutionAttention["approvals"];
  client: WorkspaceClient;
  available: boolean;
  getOrigin?: (entry: ExecutionAttention["approvals"][number]) => string | undefined;
  getOnInspect?: (
    entry: ExecutionAttention["approvals"][number],
  ) => (() => void) | undefined;
  onRecheckNotice?: (message: string) => void;
}) {
  const groups = groupBatchableApprovals(entries);
  return (
    <>
      {groups.map((group) =>
        group.kind === "batch" ? (
          <ApprovalBatchCard
            key={group.key}
            entries={group.entries}
            scope={group.scope}
            client={client}
            available={available}
            origin={getOrigin?.(group.entries[0]!)}
            onInspect={getOnInspect?.(group.entries[0]!)}
            onRecheckNotice={onRecheckNotice}
          />
        ) : (
          <ApprovalCard
            key={
              group.entry.approval.request.approval_id +
              group.entry.approval.fingerprint
            }
            entry={group.entry}
            client={client}
            available={available}
            origin={getOrigin?.(group.entry)}
            onInspect={getOnInspect?.(group.entry)}
            onRecheckNotice={onRecheckNotice}
          />
        ),
      )}
    </>
  );
}

/** The receipt and exact scope travel together. No optimistic approval or retry. */
export function ApprovalCard({
  entry,
  client,
  available,
  origin,
  onInspect,
  onRecheckNotice,
}: {
  entry: ExecutionAttention["approvals"][number];
  client: WorkspaceClient;
  available: boolean;
  origin?: string;
  onInspect?: () => void;
  onRecheckNotice?: (message: string) => void;
}) {
  useLocale();
  const [noticeState, setNoticeState] = useState<
    | { kind: "key"; key: MessageKey }
    | { kind: "text"; text: string }
    | null
  >(null);
  const notice = noticeState
    ? noticeState.kind === "key"
      ? t(noticeState.key)
      : noticeState.text
    : "";
  const [locked, setLocked] = useState(false);
  const [checking, setChecking] = useState(false);
  const [rechecked, setRechecked] = useState<
    | { kind: "resolved" }
    | { kind: "updated"; approval: ExecutionSnapshot["approvals"][number] }
    | null
  >(null);
  const submitted = useRef(false);
  const recheckAbort = useRef<AbortController | null>(null);
  const { approval: initialApproval, scope } = entry;
  const approval =
    rechecked?.kind === "updated" ? rechecked.approval : initialApproval;
  const reconciled = rechecked?.kind === "resolved";
  const identity = `${scope.projectId}:${scope.artifactId ?? ""}:${scope.conversationId ?? ""}:${scope.inputId ?? ""}:${scope.threadId ?? ""}:${initialApproval.request.approval_id}:${initialApproval.fingerprint}`;
  useEffect(() => {
    setRechecked(null);
    setChecking(false);
    return () => {
      recheckAbort.current?.abort();
      recheckAbort.current = null;
    };
  }, [identity]);
  if (approval.status !== "pending_human") return null;
  if (isSecretInputApproval(approval)) {
    return (
      <SecretInputApprovalCard
        entry={{ scope, approval }}
        client={client}
        available={available}
        origin={origin}
        onInspect={onInspect}
        onRecheckNotice={onRecheckNotice}
      />
    );
  }
  const previouslySubmitted = client.approvalSubmitted(
    approval.request.approval_id,
    approval.fingerprint,
  );
  async function recheck() {
    if (checking) return;
    recheckAbort.current?.abort();
    const controller = new AbortController();
    recheckAbort.current = controller;
    setChecking(true);
    try {
      const {
        jobCursor: _jobCursor,
        approvalCursor: _approvalCursor,
        ...checkScope
      } = scope;
      const result = await client.executionApproval(
        checkScope,
        approval.request.approval_id,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      if (result.status === "resolved") {
        const message = t("common.approval.resolvedNotice");
        setRechecked({ kind: "resolved" });
        setNoticeState({ kind: "key", key: "common.approval.resolvedNotice" });
        onRecheckNotice?.(message);
        return;
      }
      if (result.approval.fingerprint === approval.fingerprint) {
        if (!previouslySubmitted) {
          setLocked(false);
          submitted.current = false;
        }
        setRechecked(
          approval === initialApproval
            ? null
            : { kind: "updated", approval: result.approval },
        );
        setNoticeState({
          kind: "key",
          key: "common.approval.stillPendingNotice",
        });
        onRecheckNotice?.("");
        return;
      }
      const message = t("common.approval.updatedNotice");
      setRechecked({ kind: "updated", approval: result.approval });
      setLocked(false);
      submitted.current = false;
      setNoticeState({ kind: "key", key: "common.approval.updatedNotice" });
      onRecheckNotice?.(message);
    } catch (error) {
      if (controller.signal.aborted) return;
      setNoticeState(
        error instanceof Error
          ? { kind: "text", text: error.message }
          : { kind: "key", key: "common.approval.recheckFailed" },
      );
    } finally {
      if (recheckAbort.current === controller) {
        recheckAbort.current = null;
        setChecking(false);
      }
    }
  }
  async function decide(action: ExecutionApprovalControl) {
    if (submitted.current || !available) return;
    submitted.current = true;
    setLocked(true);
    setNoticeState({ kind: "key", key: "common.approval.confirming" });
    try {
      await client.controlExecution({
        scope,
        action,
      });
      setNoticeState({
        kind: "key",
        key:
          action.type === "deny"
            ? "common.approval.deniedNotice"
            : "common.approval.submittedNotice",
      });
    } catch (error) {
      setNoticeState(
        error instanceof Error
          ? { kind: "text", text: error.message }
          : { kind: "key", key: "common.approval.decideFailed" },
      );
    }
    // Remain locked even if the cached poll still contains this approval. A new
    // fingerprint is a new explicit decision, not an automatic resubmission.
    void client.refresh();
  }
  return (
    <section
      className="execution-approval inline-approval"
      aria-label={t("common.approval.pendingOperationLabel")}
      data-approval-id={approval.request.approval_id}
      data-approval-fingerprint={onInspect ? approval.fingerprint : undefined}
      tabIndex={onInspect ? -1 : undefined}
    >
      {(origin || onInspect) && (
        <div className="approval-source">
          {origin && (
            <small className="approval-origin" title={origin}>
              {origin}
            </small>
          )}
          {onInspect && (
            <Button variant="secondary" size="sm" onClick={onInspect}>
              {t("common.approval.inspectExecution")}
            </Button>
          )}
        </div>
      )}
      {!reconciled && <ApprovalDetails approval={approval} />}
      {!reconciled && !available && (
        <p role="status">{t("common.approval.unavailableHint")}</p>
      )}
      {notice && <p role="status">{notice}</p>}
      {!reconciled &&
        previouslySubmitted &&
        noticeState?.kind === "key" &&
        noticeState.key === "common.approval.stillPendingNotice" && (
          <small className="muted">
            {t("common.approval.duplicateHint")}
          </small>
        )}
      {!reconciled && !notice && previouslySubmitted && (
        <p role="status">{t("common.approval.awaitingLatestHint")}</p>
      )}
      {!reconciled && (
        <div className="execution-actions approval-actions">
          <ApprovalActions
            approval={approval}
            disabled={!available || locked || previouslySubmitted}
            onDecide={decide}
          />
          {(locked || previouslySubmitted) && (
            <Button
              variant="secondary"
              size="sm"
              disabled={checking}
              onClick={() => void recheck()}
            >
              {checking
                ? t("common.approval.checking")
                : t("common.approval.recheckStatus")}
            </Button>
          )}
        </div>
      )}
    </section>
  );
}

export function ApprovalActions({
  approval,
  jobs = [],
  disabled,
  onDecide,
}: {
  approval: ExecutionSnapshot["approvals"][number];
  jobs?: ExecutionSnapshot["jobs"];
  disabled: boolean;
  onDecide(action: ExecutionApprovalControl): Promise<unknown>;
}) {
  useLocale();
  const [confirmation, setConfirmation] = useState<{
    scope: "objective" | "session" | "principal";
    approval: typeof approval;
  } | null>(null);
  const scopes = reusableApprovalScopes(approval, jobs);
  const access = computerApproval(approval);
  const action = (type: "allow-once" | "deny"): ExecutionApprovalControl => ({
    type,
    approvalId: approval.request.approval_id,
    fingerprint: approval.fingerprint,
  });
  if (approval.status !== "pending_human") return null;
  if (access) {
    const interaction = access === "app_interaction";
    const allowPrincipal = scopes.includes("principal");
    return (
      <div
        className="approval-computer"
        role="group"
        aria-label={t("common.approval.computerPermissionGroup")}
      >
        <p>
          {t("common.approval.validInTaskPrefix")}
          <span>
            {approvalLifetime(approval.request.lease_offer!.duration_secs)}
            {t("common.approval.sentenceEnd")}
          </span>
        </p>
        <p>
          {interaction
            ? t("common.approval.computerInteractionDesc")
            : t("common.approval.computerObserveDesc")}
        </p>
        <div className="execution-actions approval-actions">
          <Button
            size="sm"
            variant="secondary"
            disabled={disabled}
            onClick={() => void onDecide(action("deny"))}
          >
            {t("common.approval.deny")}
          </Button>
          {allowPrincipal && (
            <Button
              size="sm"
              variant="secondary"
              disabled={disabled}
              onClick={() => {
                void onDecide({
                  type: "allow-principal",
                  approvalId: approval.request.approval_id,
                  fingerprint: approval.fingerprint,
                  appInteraction: interaction,
                });
              }}
            >
              {t("common.approval.allowPrincipal")}
            </Button>
          )}
          <Button
            size="sm"
            variant="secondary"
            disabled={disabled}
            onClick={() => {
              void onDecide({
                type: "allow-thread",
                approvalId: approval.request.approval_id,
                fingerprint: approval.fingerprint,
                appInteraction: interaction,
              });
            }}
          >
            {t("common.approval.allowInTask")}
          </Button>
          <Button
            size="sm"
            variant="primary"
            aria-label={t("common.approval.allowOnceAriaLabel")}
            disabled={disabled}
            onClick={() => void onDecide(action("allow-once"))}
          >
            {t("common.approval.allowOnce")}
          </Button>
        </div>
      </div>
    );
  }
  return (
    <>
      <Button
        variant="secondary"
        size="sm"
        disabled={disabled}
        onClick={() => void onDecide(action("deny"))}
      >
        {t("common.approval.deny")}
      </Button>
      <div
        className="approval-allow"
        role="group"
        aria-label={t("common.approval.allowActionGroup")}
      >
        <Button
          variant="primary"
          size="sm"
          aria-label={t("common.approval.allowOnceAriaLabel")}
          disabled={disabled}
          onClick={() => void onDecide(action("allow-once"))}
        >
          {t("common.approval.allowOnce")}
        </Button>
        {scopes.length > 0 && (
          <ComposerOptions
            label={t("common.approval.moreScopes")}
            menuLabel={t("common.approval.scopesMenu")}
            triggerDisabled={disabled}
            triggerIcon={<ChevronDown />}
            triggerClassName="icon-button approval-scope-trigger"
            menuClassName="approval-scope-menu"
            options={scopes
              .filter((scope) => scope !== "thread")
              .map((scope) => ({
                label:
                  scope === "objective"
                    ? t("common.approval.allowInObjectiveEllipsis")
                    : scope === "principal"
                      ? t("common.approval.allowInPrincipalEllipsis")
                      : t("common.approval.allowInSessionEllipsis"),
                text:
                  scope === "objective"
                    ? t("common.approval.allowInObjectiveShort")
                    : scope === "principal"
                      ? t("common.approval.allowInPrincipalShort")
                      : t("common.approval.allowInSessionShort"),
                icon:
                  scope === "objective" ? (
                    <Target />
                  ) : scope === "principal" ? (
                    <ShieldCheck />
                  ) : (
                    <MessagesSquare />
                  ),
                onSelect: () => setConfirmation({ scope, approval }),
              }))}
          />
        )}
      </div>
      {confirmation && (
        <ScopedApprovalConfirmation
          approval={confirmation.approval}
          scope={confirmation.scope}
          disabled={
            disabled ||
            !scopes.includes(confirmation.scope) ||
            confirmation.approval.fingerprint !== approval.fingerprint
          }
          onClose={() => setConfirmation(null)}
          onConfirm={async () => {
            const captured = confirmation;
            setConfirmation(null);
            await onDecide({
              type:
                captured.scope === "objective"
                  ? "allow-objective"
                  : captured.scope === "principal"
                    ? "allow-principal"
                    : "allow-session",
              approvalId: captured.approval.request.approval_id,
              fingerprint: captured.approval.fingerprint,
            });
          }}
        />
      )}
    </>
  );
}

function approvalLifetime(duration: number) {
  return duration % 3600 === 0
    ? t("common.approval.durationHours", { count: duration / 3600 })
    : duration % 60 === 0
      ? t("common.approval.durationMinutes", { count: duration / 60 })
      : t("common.approval.durationSeconds", { count: duration });
}

function ScopedApprovalConfirmation({
  approval,
  scope,
  disabled,
  onClose,
  onConfirm,
}: {
  approval: ExecutionSnapshot["approvals"][number];
  scope: "objective" | "session" | "principal";
  disabled: boolean;
  onClose(): void;
  onConfirm(): Promise<void>;
}) {
  useLocale();
  const offer = approval.request.lease_offer!;
  const duration = offer.duration_secs;
  const lifetime = approvalLifetime(duration);
  return (
    <Dialog
      className="execution-control-dialog"
      aria-label={t("common.approval.confirmScopeAriaLabel")}
      onClose={onClose}
      size="md"
    >
      <DialogHeader>
        <DialogTitle>
          {scope === "objective"
            ? t("common.approval.allowInObjective")
            : scope === "principal"
              ? t("common.approval.allowInPrincipal")
              : t("common.approval.allowInSession")}
        </DialogTitle>
        <DialogClose
          aria-label={t("common.approval.close")}
          onClick={onClose}
        />
      </DialogHeader>
      <DialogBody>
        <DialogDescription>
          {scope === "principal"
            ? t("common.approval.principalConfirmDesc", { lifetime })
            : t("common.approval.scopedConfirmDesc", { lifetime })}
        </DialogDescription>
        <ApprovalDetails
          reusable
          heading={false}
          approval={{
            ...approval,
            request: { ...approval.request, requested: offer.requested },
          }}
          extraRows={
            <div className="approval-operation">
              <span>{t("common.approval.executionNode")}</span>
              {["computer_use", "browser_use"].includes(
                String(approval.request.action.tool),
              ) ? (
                <span>{t("common.approval.currentRequestNodeOnly")}</span>
              ) : (
                <code>{offer.target_id}</code>
              )}
            </div>
          }
        />
      </DialogBody>
      <DialogFooter>
        <Button variant="secondary" onClick={onClose}>
          {t("common.approval.cancel")}
        </Button>
        <Button
          variant="primary"
          disabled={disabled || !(duration > 0)}
          onClick={() => void onConfirm()}
        >
          {t("common.approval.confirmAllow")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
