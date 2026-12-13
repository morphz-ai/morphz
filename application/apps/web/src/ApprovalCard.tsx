import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, MessagesSquare, Shield, Target } from "lucide-react";
import {
  emptyApprovalDelta,
  reusableApprovalScopes,
  computerApproval,
  type ExecutionApprovalControl,
  type ExecutionAttention,
  type ExecutionSnapshot,
} from "../../../packages/core/src/execution.js";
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

const TOOL_LABELS: Record<string, string> = {
  read: "读取文件",
  read_file: "读取文件",
  write: "写入文件",
  write_file: "写入文件",
  edit: "编辑文件",
  edit_file: "编辑文件",
  list_files: "查看目录",
  search: "搜索文件内容",
  list_skills: "查看技能列表",
  exec: "执行命令",
  transfer_artifact: "跨节点传输文件",
};

function approvalToolLabel(tool: string): string {
  return TOOL_LABELS[tool] ?? tool;
}

export function formatApprovalOperation(
  action: ExecutionSnapshot["approvals"][number]["request"]["action"],
): { label: string; text: string } {
  if (action.kind === "shell" && typeof action.command === "string") {
    return { label: "执行命令", text: action.command };
  }
  if (action.kind === "tool_operation" && typeof action.tool === "string") {
    const operation = String(action.operation ?? "");
    const target = action.target ? String(action.target) : "";
    const mapped =
      operation === "execute_on_remote_target" ||
      operation === "read_file" ||
      operation === "write_file" ||
      operation === "edit_file"
        ? approvalToolLabel(action.tool)
        : `${approvalToolLabel(action.tool)} · ${operation}`;
    return {
      label: "操作",
      text: target ? `${mapped} · ${target}` : mapped,
    };
  }
  return { label: "操作", text: JSON.stringify(action) };
}

export function formatApprovalJustification(justification: string): string {
  const trimmed = justification.trim();
  const localPathMatch =
    /^tool\s+([a-zA-Z0-9_.-]+)\s+requires\s+(read|write)\s+access\s+to\s+'([^']+)'/iu.exec(
      trimmed,
    );
  if (localPathMatch) {
    const [, tool, access, targetPath] = localPathMatch;
    return `工具 ${approvalToolLabel(tool!)} 需要${access!.toLowerCase() === "write" ? "写入" : "读取"}工作区外路径：${targetPath}`;
  }
  const legacyRemoteMatch =
    /^the current Thread is using physical capability '([^']+)' on non-local Execution Target '[^']+' \(([^)]+)\)/iu.exec(
      trimmed,
    );
  if (legacyRemoteMatch) {
    const [, tool, targetName] = legacyRemoteMatch;
    return `在执行节点「${targetName}」使用「${approvalToolLabel(tool!)}」能力，需要你的批准。`;
  }
  const conciseRemoteMatch =
    /^(?:Runtime|Provider Node)\s+'([^']+)'(?:\s+command\s+`([^`]*)`|\s+on\s+'([^']+)')?\s+on Execution Target\s+'[^']+'\s+\(([^)]+)\)\s+requires approval$/iu.exec(
      trimmed,
    );
  if (conciseRemoteMatch) {
    const [, tool, cmd, path, targetName] = conciseRemoteMatch;
    const detail = cmd ? `（${cmd}）` : path ? `（${path}）` : "";
    return `在执行节点「${targetName}」请求${approvalToolLabel(tool!)}${detail}，需要你的批准。`;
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
          需要你的批准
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
          <span>工作目录</span>
          <code>{String(action.cwd)}</code>
        </div>
      )}
      {(!interaction || !emptyApprovalDelta(requested)) && (
        <div className="approval-operation">
          <span>新增权限</span>
          {knownScope ? (
            <div className="approval-capabilities">
              <span>
                {requested.network === true ? "允许联网" : "不额外授权联网"}
              </span>
              {(
                [
                  ["read_roots", "读取："],
                  ["write_roots", "写入："],
                  ["secret_env", "传入凭据变量："],
                ] as const
              ).map(
                ([key, label]) =>
                  Array.isArray(requested[key]) &&
                  requested[key].length > 0 && (
                    <div className="approval-capability" key={key}>
                      <span>{label}</span>
                      {(requested[key] as string[]).map((value, index) => (
                        <span key={index}>
                          {index > 0 && "、"}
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
        <summary>查看完整请求</summary>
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
            ? "授权仅覆盖本次确认的范围和执行节点。"
            : "仅授权本次操作。"}
        </small>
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
  const [notice, setNotice] = useState("");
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
        const message = "此请求当前无需你处理。";
        setRechecked({ kind: "resolved" });
        setNotice(message);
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
        setNotice("审批仍在等待处理，状态未变更。");
        onRecheckNotice?.("");
        return;
      }
      const message = "审批状态已更新，请核对最新请求。";
      setRechecked({ kind: "updated", approval: result.approval });
      setLocked(false);
      submitted.current = false;
      setNotice(message);
      onRecheckNotice?.(message);
    } catch (error) {
      if (controller.signal.aborted) return;
      setNotice(
        error instanceof Error
          ? error.message
          : "核对最新状态失败，请稍后重试。",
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
    setNotice("正在确认…");
    try {
      await client.controlExecution({
        scope,
        action,
      });
      setNotice(action.type === "deny" ? "已拒绝本次请求" : "已提交授权决定");
    } catch (error) {
      setNotice(
        error instanceof Error
          ? error.message
          : "结果未确认，请查看最新执行状态；不要重复批准。",
      );
    }
    // Remain locked even if the cached poll still contains this approval. A new
    // fingerprint is a new explicit decision, not an automatic resubmission.
    void client.refresh();
  }
  return (
    <section
      className="execution-approval inline-approval"
      aria-label="待审批操作"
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
              查看执行
            </Button>
          )}
        </div>
      )}
      {!reconciled && <ApprovalDetails approval={approval} />}
      {!reconciled && !available && (
        <p role="status">审批状态待确认，暂不能操作。</p>
      )}
      {notice && <p role="status">{notice}</p>}
      {!reconciled &&
        previouslySubmitted &&
        notice === "审批仍在等待处理，状态未变更。" && (
          <small className="muted">
            当前页面不会重复提交同一授权；如需重新处理，请点击「查看执行」核对最新记录或刷新后操作。
          </small>
        )}
      {!reconciled && !notice && previouslySubmitted && (
        <p role="status">已提交本次决定，等待最新状态确认。</p>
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
              {checking ? "正在核对…" : "核对最新状态"}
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
  const [confirmation, setConfirmation] = useState<{
    scope: "objective" | "session";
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
    return (
      <div className="approval-computer" role="group" aria-label="电脑操作权限">
        <p>
          本任务内有效，最长{" "}
          <span>
            {approvalLifetime(approval.request.lease_offer!.duration_secs)}。
          </span>
        </p>
        <p>
          {interaction
            ? "可查看和聚焦此应用的所有窗口，单击、双击、右键、悬停、滚动、按下控件或显示菜单。输入文字、剪贴板和快捷键需另行授权。其他应用及重启后的应用不在范围内。"
            : "只能查看这个窗口，不能操作窗口或查看其他窗口。"}
        </p>
        <div className="execution-actions approval-actions">
          <Button
            size="sm"
            variant="secondary"
            disabled={disabled}
            onClick={() => void onDecide(action("deny"))}
          >
            拒绝
          </Button>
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
            本任务内允许
          </Button>
          <Button
            size="sm"
            variant="primary"
            aria-label="仅允许这一次"
            disabled={disabled}
            onClick={() => void onDecide(action("allow-once"))}
          >
            允许一次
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
        拒绝
      </Button>
      <div className="approval-allow" role="group" aria-label="允许操作">
        <Button
          variant="primary"
          size="sm"
          aria-label="仅允许这一次"
          disabled={disabled}
          onClick={() => void onDecide(action("allow-once"))}
        >
          允许一次
        </Button>
        {scopes.length > 0 && (
          <ComposerOptions
            label="更多授权范围"
            menuLabel="授权范围"
            triggerDisabled={disabled}
            triggerIcon={<ChevronDown />}
            triggerClassName="icon-button approval-scope-trigger"
            menuClassName="approval-scope-menu"
            options={scopes
              .filter((scope) => scope !== "thread")
              .map((scope) => ({
                label:
                  scope === "objective" ? "在此目标内允许…" : "在此会话内允许…",
                text: scope === "objective" ? "此目标内允许" : "此会话内允许",
                icon: scope === "objective" ? <Target /> : <MessagesSquare />,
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
    ? `${duration / 3600} 小时`
    : duration % 60 === 0
      ? `${duration / 60} 分钟`
      : `${duration} 秒`;
}

function ScopedApprovalConfirmation({
  approval,
  scope,
  disabled,
  onClose,
  onConfirm,
}: {
  approval: ExecutionSnapshot["approvals"][number];
  scope: "objective" | "session";
  disabled: boolean;
  onClose(): void;
  onConfirm(): Promise<void>;
}) {
  const offer = approval.request.lease_offer!;
  const duration = offer.duration_secs;
  const lifetime = approvalLifetime(duration);
  return (
    <Dialog
      className="execution-control-dialog"
      aria-label="确认授权范围"
      onClose={onClose}
      size="md"
    >
      <DialogHeader>
        <DialogTitle>
          {scope === "objective" ? "在此目标内允许" : "在此会话内允许"}
        </DialogTitle>
        <DialogClose aria-label="关闭" onClick={onClose} />
      </DialogHeader>
      <DialogBody>
        <DialogDescription>
          仅允许下列范围内的同类操作，批准后 {lifetime}内有效。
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
              <span>执行节点</span>
              {["computer_use", "browser_use"].includes(
                String(approval.request.action.tool),
              ) ? (
                <span>仅当前请求所在的节点</span>
              ) : (
                <code>{offer.target_id}</code>
              )}
            </div>
          }
        />
      </DialogBody>
      <DialogFooter>
        <Button variant="secondary" onClick={onClose}>
          取消
        </Button>
        <Button
          variant="primary"
          disabled={disabled || !(duration > 0)}
          onClick={() => void onConfirm()}
        >
          确认允许
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
