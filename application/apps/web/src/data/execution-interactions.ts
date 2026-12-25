import { z } from "zod";
import {
  executionSnapshotSchema,
  jobSchema,
  type ExecutionReadScope,
  type ExecutionControl,
} from "../../../../packages/core/src/execution.js";
import {
  keychainFulfillSecretRequestResponseSchema,
  type KeychainFulfillSecretRequestInput,
} from "../../../../packages/core/src/keychain.js";
import type { Boot } from "../client.js";
import type { applicationCall } from "../application-transport.js";
import { t } from "../i18n/index.js";

export type ExecutionInteractionPorts = {
  current: { readonly current: Boot | null };
  approvalSubmissions: { readonly current: Set<string> };
  updateApprovalSubmissions(
    value: number | ((version: number) => number),
  ): void;
  call: typeof applicationCall;
  refreshAfterMutation(): Promise<boolean>;
};

/** Own execution queries/controls and the original shared approval-attempt ledger.
 * Client keeps ref/state registration, identity authority and refresh scheduling.
 * Construction only borrows ports; it never reads refs or performs an operation.
 */
export function createExecutionInteractions({
  current,
  approvalSubmissions,
  updateApprovalSubmissions,
  call: applicationCall,
  refreshAfterMutation,
}: ExecutionInteractionPorts) {
  async function cancelInput(inputId: string) {
    if (!current.current)
      throw new Error(t("execution.interactions.notReady"));
    await applicationCall("input.cancel", inputId, {
      identityGeneration: current.current.csrfToken,
      signal: AbortSignal.timeout(8000),
    });
    await refreshAfterMutation();
  }
  async function executionSnapshot(
    scope: ExecutionReadScope,
    signal?: AbortSignal,
  ) {
    return executionSnapshotSchema.parse(
      await applicationCall("execution.snapshot", scope, {
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(12000)])
          : AbortSignal.timeout(12000),
      }),
    );
  }
  async function executionRequest(scope: ExecutionReadScope, jobId: string) {
    return jobSchema.parse(
      await applicationCall(
        "execution.request",
        { scope, jobId },
        { signal: AbortSignal.timeout(12000) },
      ),
    );
  }
  async function executionResult(scope: ExecutionReadScope, jobId: string) {
    return z
      .object({
        text: z.string(),
        truncated: z.boolean(),
        available: z.boolean(),
      })
      .parse(
        await applicationCall(
          "execution.result",
          { scope, jobId },
          { signal: AbortSignal.timeout(12000) },
        ),
      );
  }
  async function controlExecution(command: ExecutionControl) {
    if (!current.current)
      throw new Error(t("execution.interactions.notReady"));
    if ("approvalId" in command.action) {
      const key = JSON.stringify([
        current.current.csrfToken,
        command.action.approvalId,
        command.action.fingerprint,
      ]);
      if (approvalSubmissions.current.has(key))
        throw new Error(t("execution.interactions.duplicateApproval"));
      approvalSubmissions.current.add(key);
      updateApprovalSubmissions((version) => version + 1);
    } else if ("items" in command.action) {
      const keys = command.action.items.map((item) =>
        JSON.stringify([
          current.current!.csrfToken,
          item.approvalId,
          item.fingerprint,
        ]),
      );
      if (keys.some((key) => approvalSubmissions.current.has(key)))
        throw new Error(t("execution.interactions.duplicateApproval"));
      for (const key of keys) approvalSubmissions.current.add(key);
      updateApprovalSubmissions((version) => version + 1);
    }
    return applicationCall("execution.control", command, {
      identityGeneration: current.current.csrfToken,
      signal: AbortSignal.timeout(12000),
    });
  }
  async function fulfillSecretRequest(input: KeychainFulfillSecretRequestInput) {
    if (!current.current)
      throw new Error(t("execution.interactions.notReady"));
    const csrfToken = current.current.csrfToken;
    const key = JSON.stringify([csrfToken, input.approvalId, input.fingerprint]);
    if (approvalSubmissions.current.has(key))
      throw new Error(t("execution.interactions.duplicateApproval"));
    approvalSubmissions.current.add(key);
    updateApprovalSubmissions((version) => version + 1);
    try {
      const response = keychainFulfillSecretRequestResponseSchema.parse(
        await applicationCall("keychain.fulfill-secret-request", input, {
          identityGeneration: csrfToken,
          signal: AbortSignal.timeout(45000),
        }),
      );
      void refreshAfterMutation();
      return response;
    } catch (error) {
      // Allow retry if saving the secret failed before approval resolution.
      approvalSubmissions.current.delete(key);
      updateApprovalSubmissions((version) => version + 1);
      throw error;
    }
  }
  function approvalSubmitted(approvalId: string, fingerprint: string) {
    return approvalSubmissions.current.has(
      JSON.stringify([current.current?.csrfToken, approvalId, fingerprint]),
    );
  }
  return {
    cancelInput,
    executionSnapshot,
    executionResult,
    executionRequest,
    controlExecution,
    fulfillSecretRequest,
    approvalSubmitted,
  };
}
