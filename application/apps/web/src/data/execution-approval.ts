import {
  executionApprovalStatusSchema,
  type ExecutionApprovalStatus,
  type ExecutionAttention,
  type ExecutionScope,
  type ExecutionSnapshot,
} from "../../../../packages/core/src/execution.js";
import type { Boot } from "../client.js";
import type { applicationCall } from "../application-transport.js";

export type ApprovalReconciliationEntry = {
  identity: string;
  accessGeneration: number;
  version: number;
  startedSeq: number;
  approval: ExecutionSnapshot["approvals"][number] | null;
};

export type ApprovalReconciliationState = {
  version: number;
  readSeq: number;
  entries: Map<string, ApprovalReconciliationEntry>;
  inFlight: Map<string, number>;
};

export function createApprovalReconciliationState(): ApprovalReconciliationState {
  return {
    version: 0,
    readSeq: 0,
    entries: new Map(),
    inFlight: new Map(),
  };
}

export type ExecutionApprovalReaderPorts = {
  current: { current: Boot | null };
  protectedReadGeneration: { readonly current: number };
  snapshotText: { current: string };
  setBoot(boot: Boot): void;
  reconciliations: { readonly current: ApprovalReconciliationState };
  call: typeof applicationCall;
};

/** Exact single-approval point read and local attention cache reconciliation.
 * Runs cleanly alongside frozen `execution-interactions.ts` without modifying
 * its AST boundary.
 */
export function createExecutionApprovalReader({
  current,
  protectedReadGeneration,
  snapshotText,
  setBoot,
  reconciliations,
  call: applicationCall,
}: ExecutionApprovalReaderPorts) {
  function version() {
    return reconciliations.current.version;
  }

  function applyToAttention(
    attention: ExecutionAttention,
    minVersionExclusive: number,
    identity: string,
    accessGeneration: number,
  ): ExecutionAttention {
    const active = new Map<string, ExecutionSnapshot["approvals"][number] | null>();
    for (const [approvalId, entry] of reconciliations.current.entries) {
      if (
        entry.identity === identity &&
        entry.accessGeneration === accessGeneration &&
        entry.version > minVersionExclusive
      ) {
        active.set(approvalId, entry.approval);
      }
    }
    if (!active.size || !attention.approvals.length) return attention;
    let changed = false;
    const nextApprovals: ExecutionAttention["approvals"] = [];
    for (const item of attention.approvals) {
      const approvalId = item.approval.request.approval_id;
      if (!active.has(approvalId)) {
        nextApprovals.push(item);
        continue;
      }
      const nextApproval = active.get(approvalId) ?? null;
      if (nextApproval === null) {
        changed = true;
        continue;
      }
      if (nextApproval.fingerprint !== item.approval.fingerprint) {
        changed = true;
        nextApprovals.push({ ...item, approval: nextApproval });
      } else {
        nextApprovals.push(item);
      }
    }
    return changed ? { ...attention, approvals: nextApprovals } : attention;
  }

  function pruneCommitted(
    committedVersion: number,
    identity: string,
    accessGeneration: number,
  ) {
    for (const [approvalId, entry] of reconciliations.current.entries) {
      if (
        entry.identity === identity &&
        entry.accessGeneration === accessGeneration &&
        (reconciliations.current.inFlight.get(approvalId) ?? 0) > 0
      ) {
        continue;
      }
      if (
        entry.identity !== identity ||
        entry.accessGeneration !== accessGeneration ||
        entry.version <= committedVersion
      ) {
        reconciliations.current.entries.delete(approvalId);
      }
    }
  }

  async function executionApproval(
    scope: ExecutionScope,
    approvalId: string,
    signal?: AbortSignal,
  ): Promise<ExecutionApprovalStatus> {
    const boot = current.current;
    const identity = boot?.csrfToken;
    const accessGeneration = protectedReadGeneration.current;
    const startedSeq = ++reconciliations.current.readSeq;
    reconciliations.current.inFlight.set(
      approvalId,
      (reconciliations.current.inFlight.get(approvalId) ?? 0) + 1,
    );
    try {
      const result = executionApprovalStatusSchema.parse(
        await applicationCall(
          "execution.approval",
          { scope, approvalId },
          {
            signal: signal
              ? AbortSignal.any([signal, AbortSignal.timeout(12000)])
              : AbortSignal.timeout(12000),
          },
        ),
      );
      const latest = current.current;
      if (
        identity &&
        latest &&
        latest.csrfToken === identity &&
        protectedReadGeneration.current === accessGeneration
      ) {
        const existing = reconciliations.current.entries.get(approvalId);
        const sameOwner =
          existing &&
          existing.identity === identity &&
          existing.accessGeneration === accessGeneration;
        const incomingApproval =
          result.status === "pending" ? result.approval : null;
        if (sameOwner && existing.approval === null && incomingApproval !== null) {
          const attention = latest.runtime.attention;
          if (
            attention?.approvals.some(
              (entry) => entry.approval.request.approval_id === approvalId,
            )
          ) {
            const reconciled = applyToAttention(
              attention,
              existing.version - 1,
              identity,
              accessGeneration,
            );
            if (reconciled !== attention) {
              const updated: Boot = {
                ...latest,
                runtime: {
                  ...latest.runtime,
                  attention: reconciled,
                },
              };
              current.current = updated;
              snapshotText.current = "";
              setBoot(updated);
            }
          }
          return { status: "resolved", approval: null };
        }
        if (
          sameOwner &&
          existing.approval !== null &&
          incomingApproval !== null &&
          startedSeq < existing.startedSeq
        ) {
          return { status: "pending", approval: existing.approval };
        }
        const nextVersion = ++reconciliations.current.version;
        const effectiveStartedSeq =
          incomingApproval === null && sameOwner
            ? Math.max(startedSeq, existing.startedSeq)
            : startedSeq;
        reconciliations.current.entries.set(approvalId, {
          identity,
          accessGeneration,
          version: nextVersion,
          startedSeq: effectiveStartedSeq,
          approval: incomingApproval,
        });
        const attention = latest.runtime.attention;
        if (attention) {
          const reconciled = applyToAttention(
            attention,
            nextVersion - 1,
            identity,
            accessGeneration,
          );
          if (reconciled !== attention) {
            const updated: Boot = {
              ...latest,
              runtime: {
                ...latest.runtime,
                attention: reconciled,
              },
            };
            current.current = updated;
            snapshotText.current = "";
            setBoot(updated);
          }
        }
      }
      return result;
    } finally {
      const remaining = (reconciliations.current.inFlight.get(approvalId) ?? 0) - 1;
      if (remaining > 0) reconciliations.current.inFlight.set(approvalId, remaining);
      else reconciliations.current.inFlight.delete(approvalId);
    }
  }

  return {
    version,
    applyToAttention,
    pruneCommitted,
    executionApproval,
  };
}
