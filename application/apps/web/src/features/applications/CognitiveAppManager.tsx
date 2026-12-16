import { useId, useLayoutEffect, useRef, useState } from "react";
import { Blocks, ChevronRight, FileJson, Plus, Upload } from "lucide-react";
import {
  parseCognitiveAppRequest,
  type CognitiveAppCatalogDto,
  type CognitiveAppRegisteredDescriptionDto,
  type CognitiveAppRequestMap,
} from "../../../../../packages/core/src/cognitive-app-api.js";
import {
  applicationManifestSchema,
  type ApplicationManifest,
} from "../../../../../packages/core/src/applications.js";
import {
  parseCognitiveAppDefinition,
  parseCognitiveAppManifestV1,
  parseUiInstallJson,
  protocolLimits,
  type CognitiveAppDefinition,
} from "../../../../../packages/cognitive-app-sdk/src/protocol.js";
import { applicationCall } from "../../application-transport.js";
import { CollectionSearch } from "../../CollectionSearch.js";
import { ApplicationImage } from "../../ApplicationIcon.js";
import type { WorkspaceClient } from "../../client.js";
import { prepareCognitiveInstallation } from "../../data/cognitive-installation-retry.js";
import {
  findCognitiveConnectionRetry,
  prepareCognitiveConnection,
} from "../../data/cognitive-connection-retry.js";
import {
  Badge,
  Button,
  Dialog,
  DialogClose,
  DialogHeader,
  DialogTitle,
  Field,
  FieldGroup,
  Input,
} from "../../components/ui/index.js";
import { describeTrustTier, TrustTierSection } from "./TrustTierBadge.js";
import { OAuthConnectionSection } from "./OAuthConnectionSection.js";

type Metadata = CognitiveAppCatalogDto["versions"][number];
type Identity = { centerId: string; principalId: string; csrfToken: string };
export type CognitiveAppManagerProps = {
  catalog: Pick<CognitiveAppCatalogDto, "versions" | "connections">;
  management: WorkspaceClient["cognitiveManagement"];
  identity: Identity;
  onClose(): void;
};
type Notice = { kind: "error" | "saved" | "warning"; text: string };
type ConnectionAttempt = {
  key: string;
  request: CognitiveAppRequestMap["connect"];
  prepared: Awaited<ReturnType<typeof prepareCognitiveConnection>>;
  acknowledged: boolean;
  pending: boolean;
};
type Ticket = {
  controller: AbortController;
  epoch: number;
  identity: string;
  kind: "read" | "write";
  dispatchedWrite: boolean;
  selection?: string;
  deadline: number;
  timer: ReturnType<typeof setTimeout>;
};
const keyOf = (entry: Metadata) =>
  JSON.stringify([entry.appId, entry.version, entry.definitionHash]);
const installationLabel = {
  active: "已安装",
  disabled: "安装已停用",
  unavailable: "安装不可用",
} as const;
const connectionLabel = {
  active: "已启用",
  disabled: "已停用",
  unavailable: "不可用",
} as const;
const effectLabel = { read: "读取", write: "写入", execute: "执行" } as const;
const scopeLabel = { project: "当前项目", objects: "指定原件" } as const;
function accessLabel(entry: Metadata) {
  return entry.grant === null
    ? "尚未允许数据访问"
    : entry.grant.state === "active"
      ? "已允许数据访问"
      : "数据访问权限已关闭";
}

/** This is a consumer of the authenticated owner, not a second directory or
 * permission authority. Identity retirement and access refresh are distinct:
 * an empty refreshed catalogue hides private previews but does not cancel ACKs.
 */
export function CognitiveAppManager({
  catalog,
  management,
  identity,
  onClose,
}: CognitiveAppManagerProps) {
  const headingId = useId();
  const definitionInputId = useId();
  const manifestInputId = useId();
  const packageInputId = useId();
  const definitionFileInput = useRef<HTMLInputElement>(null);
  const manifestFileInput = useRef<HTMLInputElement>(null);
  const packageFileInput = useRef<HTMLInputElement>(null);
  const identityKey = JSON.stringify([
    identity.centerId,
    identity.principalId,
    identity.csrfToken,
  ]);
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const lifetime = useRef({ active: false, epoch: 0, identity: identityKey });
  const latest = useRef({ catalog, management });
  const pending = useRef<Ticket | null>(null);
  const selection = useRef<string | null>(null);
  const [mode, setMode] = useState<"registered" | "add">("registered");
  const [addMode, setAddMode] = useState<"files" | "package" | "register">("files");
  const [query, setQuery] = useState("");
  const term = query.trim().toLocaleLowerCase();
  const entries = term
    ? catalog.versions.filter((entry) =>
        [entry.title, entry.version, entry.appId].some((part) =>
          part.toLocaleLowerCase().includes(term),
        ),
      )
    : catalog.versions;
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [preview, setPreview] = useState<{
    identity: string;
    key: string;
    value: CognitiveAppRegisteredDescriptionDto;
  } | null>(null);
  const [busy, setBusy] = useState<"read" | "write" | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [definition, setDefinition] = useState<CognitiveAppDefinition | null>(
    null,
  );
  const [manifest, setManifest] = useState<ApplicationManifest | null>(null);
  const [definitionName, setDefinitionName] = useState("");
  const [manifestName, setManifestName] = useState("");
  const [packageBundle, setPackageBundle] = useState<{
    fileName: string;
    title: string;
    description: string;
    trustTier: "air-gapped" | "connected";
    totalBytes: number;
    bundle: {
      format: "morphz-cognitive-app-package/v1";
      appId: string;
      version: string;
      trustTier?: "air-gapped" | "connected";
      manifestSha256?: string;
      manifest: unknown;
      assets: {
        path: string;
        mimeType: string;
        byteLength: number;
        sha256: string;
        contentBase64: string;
      }[];
    };
  } | null>(null);
  const [registration, setRegistration] = useState({
    appId: "",
    version: "",
    definitionHash: "",
  });
  const [serviceId, setServiceId] = useState("");
  const [dataAuthorityId, setDataAuthorityId] = useState("");
  const [installed, setInstalled] = useState(false);
  const [formIdentity, setFormIdentity] = useState(identityKey);
  const attemptRef = useRef<ConnectionAttempt | null>(null);
  const [connectionAttempt, setConnectionAttempt] =
    useState<ConnectionAttempt | null>(null);
  const [forgetConfirmation, setForgetConfirmation] = useState(false);
  const [uninstallConfirming, setUninstallConfirming] = useState(false);
  useLayoutEffect(() => {
    latest.current = { catalog, management };
  });
  useLayoutEffect(() => {
    const previous = pending.current;
    if (previous && previous.identity !== identityKey) {
      previous.controller.abort();
      clearTimeout(previous.timer);
      pending.current = null;
    }
    lifetime.current = {
      active: true,
      epoch: lifetime.current.epoch + 1,
      identity: identityKey,
    };
    selection.current = null;
    setQuery("");
    setSelectedKey(null);
    setPreview(null);
    setDefinition(null);
    setManifest(null);
    setDefinitionName("");
    setManifestName("");
    setPackageBundle(null);
    setRegistration({ appId: "", version: "", definitionHash: "" });
    setServiceId("");
    setDataAuthorityId("");
    setInstalled(false);
    setNotice(null);
    setBusy(null);
    setFormIdentity(identityKey);
    attemptRef.current = null;
    setConnectionAttempt(null);
    setForgetConfirmation(false);
    setUninstallConfirming(false);
    return () => {
      lifetime.current.active = false;
      lifetime.current.epoch++;
      const ticket = pending.current;
      if (ticket) {
        clearTimeout(ticket.timer);
        // A protected catalogue refresh can unmount this visual consumer
        // after the authenticated owner has received a genuine write ACK.
        // It must not masquerade as an explicit caller cancellation.
        if (!ticket.dispatchedWrite) {
          ticket.controller.abort();
          pending.current = null;
        }
      }
    };
  }, [identityKey]);
  const selected = catalog.versions.find(
    (entry) => keyOf(entry) === selectedKey,
  );
  const description =
    selected && preview?.identity === identityKey && preview.key === selectedKey
      ? preview.value
      : null;
  const writing = busy === "write";
  useLayoutEffect(() => {
    const ticket = pending.current;
    if (
      ticket?.kind === "read" &&
      ticket.selection &&
      !catalog.versions.some((entry) => keyOf(entry) === ticket.selection)
    )
      ticket.controller.abort();
  }, [catalog]);

  function live(ticket: Ticket, allowAborted = false) {
    const current = lifetime.current;
    return (
      current.active &&
      current.epoch === ticket.epoch &&
      current.identity === ticket.identity &&
      ticket.identity === identityKey &&
      pending.current === ticket &&
      (allowAborted || !ticket.controller.signal.aborted) &&
      (!ticket.selection ||
        (selection.current === ticket.selection &&
          (ticket.kind === "write" ||
            latest.current.catalog.versions.some(
              (entry) => keyOf(entry) === ticket.selection,
            ))))
    );
  }
  function check(ticket: Ticket) {
    if (performance.now() >= ticket.deadline) ticket.controller.abort();
    if (!live(ticket)) throw new Error("操作已取消。");
  }
  function begin(kind: Ticket["kind"], exactKey?: string) {
    if (
      !lifetime.current.active ||
      lifetime.current.identity !== identityKey ||
      pending.current?.kind === "write"
    )
      return null;
    pending.current?.controller.abort();
    if (pending.current) clearTimeout(pending.current.timer);
    const controller = new AbortController();
    const ticket: Ticket = {
      controller,
      epoch: lifetime.current.epoch,
      identity: identityKey,
      kind,
      dispatchedWrite: false,
      selection: exactKey,
      deadline: performance.now() + 30000,
      timer: setTimeout(() => controller.abort(), 30000),
    };
    pending.current = ticket;
    setBusy(kind);
    setNotice(null);
    return ticket;
  }
  function finish(ticket: Ticket) {
    clearTimeout(ticket.timer);
    if (
      pending.current === ticket &&
      lifetime.current.active &&
      lifetime.current.epoch === ticket.epoch
    ) {
      pending.current = null;
      setBusy(null);
    }
  }
  function report(ticket: Ticket, error: unknown) {
    if (!live(ticket, true)) return;
    // Host errors are already public safe DTOs; parser errors need not expose
    // raw declarations or executable HTML in the interface.
    setNotice({
      kind: "error",
      text: ticket.controller.signal.aborted
        ? "等待已取消或超时；已提交的操作不会回滚，请核对原操作。"
        : error instanceof Error && "code" in error
          ? error.message
          : "操作未完成，请检查文件、标识和当前权限后再试。",
    });
  }
  async function bounded<T>(ticket: Ticket, work: () => Promise<T>) {
    check(ticket);
    return new Promise<T>((resolve, reject) => {
      const signal = ticket.controller.signal;
      let settled = false;
      const finishWait = (complete: () => void) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", abort);
        complete();
      };
      const abort = () => finishWait(() => reject(new Error("操作已取消。")));
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) return abort();
      try {
        Promise.resolve(work()).then(
          (value) => finishWait(() => resolve(value)),
          (error: unknown) => finishWait(() => reject(error)),
        );
      } catch (error) {
        finishWait(() => reject(error));
      }
    });
  }
  function manage<T>(ticket: Ticket, work: () => Promise<T>) {
    check(ticket);
    // The authenticated owner already bounds dispatch + refresh. Its deadline
    // can return a known ACK with refreshed:false; an earlier UI timer would
    // mislabel that deadline as explicit caller cancellation and lose the ACK.
    clearTimeout(ticket.timer);
    ticket.deadline = Number.POSITIVE_INFINITY;
    return bounded(ticket, () => {
      // No old closure may dispatch after a local identity change/unmount.
      check(ticket);
      if (ticket.kind === "write") ticket.dispatchedWrite = true;
      return work();
    });
  }
  function close() {
    const ticket = pending.current;
    if (ticket && !ticket.dispatchedWrite) ticket.controller.abort();
    onClose();
  }
  function cancelRead() {
    if (pending.current?.kind !== "read") return;
    pending.current.controller.abort();
    clearTimeout(pending.current.timer);
    pending.current = null;
    setBusy(null);
  }
  function switchMode(next: typeof mode) {
    if (pending.current?.kind === "write") return;
    cancelRead();
    setMode(next);
    setUninstallConfirming(false);
    setNotice(null);
  }
  const [lastInstalledApp, setLastInstalledApp] = useState<{
    appId: string;
    version: string;
  } | null>(null);
  function switchAddMode(next: typeof addMode) {
    if (pending.current?.kind === "write") return;
    cancelRead();
    setAddMode(next);
    setInstalled(false);
    setLastInstalledApp(null);
    setNotice(null);
  }
  async function select(entry: Metadata) {
    if (pending.current?.kind === "write") return;
    const key = keyOf(entry);
    if (!latest.current.catalog.versions.some((item) => keyOf(item) === key))
      return;
    selection.current = key;
    setSelectedKey(key);
    setPreview(null);
    setServiceId("");
    setDataAuthorityId("");
    setForgetConfirmation(false);
    setUninstallConfirming(false);
    const ticket = begin("read", key);
    if (!ticket) return;
    try {
      const request = parseCognitiveAppRequest("describe", {
        mode: "registered-management",
        appId: entry.appId,
        version: entry.version,
        expectedDefinitionHash: entry.definitionHash,
      });
      if (!("mode" in request)) throw new Error("定义请求无效。");
      const value = await manage(ticket, () =>
        latest.current.management.describeRegistered(
          request,
          ticket.controller.signal,
        ),
      );
      check(ticket);
      if (
        value.definition.id !== entry.appId ||
        value.definition.version !== entry.version ||
        value.definitionHash !== entry.definitionHash
      )
        throw new Error("定义已变化。");
      setPreview({ identity: identityKey, key, value });
    } catch (error) {
      report(ticket, error);
    } finally {
      finish(ticket);
    }
  }
  async function mutate<M extends "grant" | "connectionState">(
    method: M,
    input: CognitiveAppRequestMap[M],
  ) {
    const entry = latest.current.catalog.versions.find(
      (item) => keyOf(item) === selection.current,
    );
    if (!entry || !description || keyOf(entry) !== selectedKey) return;
    const ticket = begin("write", keyOf(entry));
    if (!ticket) return;
    try {
      const request = parseCognitiveAppRequest(method, input);
      const api = latest.current.management;
      // Each branch stays typed by the existing method's own request/ACK.
      const result =
        method === "grant"
          ? await manage(ticket, () =>
              api.grant(
                parseCognitiveAppRequest("grant", request),
                ticket.controller.signal,
              ),
            )
          : await manage(ticket, () =>
              api.connectionState(
                parseCognitiveAppRequest("connectionState", request),
                ticket.controller.signal,
              ),
            );
      check(ticket);
      setNotice({
        kind: result.refreshed ? "saved" : "warning",
        text: result.refreshed ? "已保存" : "已保存，目录刷新失败。",
      });
    } catch (error) {
      report(ticket, error);
    } finally {
      finish(ticket);
    }
  }
  async function uninstallSelected() {
    const entry = latest.current.catalog.versions.find(
      (item) => keyOf(item) === selection.current,
    );
    if (!entry || !description || keyOf(entry) !== selectedKey) return;
    const ticket = begin("write", keyOf(entry));
    if (!ticket) return;
    try {
      const request = parseCognitiveAppRequest("uninstall", {
        commandId: crypto.randomUUID(),
        appId: entry.appId,
        version: entry.version,
        expectedDefinitionHash: entry.definitionHash,
      });
      const api = latest.current.management;
      const result = await manage(ticket, () =>
        api.uninstall(request, ticket.controller.signal),
      );
      check(ticket);
      selection.current = null;
      setSelectedKey(null);
      setPreview(null);
      setUninstallConfirming(false);
      setNotice({
        kind: result.refreshed ? "saved" : "warning",
        text: result.refreshed ? "已卸载应用" : "已卸载应用，目录刷新失败。",
      });
    } catch (error) {
      report(ticket, error);
    } finally {
      finish(ticket);
    }
  }
  function showAttempt(
    entry: Metadata,
    prepared: Awaited<ReturnType<typeof prepareCognitiveConnection>>,
    pending: boolean,
  ) {
    const attempt: ConnectionAttempt = {
      key: keyOf(entry),
      request: parseCognitiveAppRequest("connect", prepared.request),
      prepared,
      acknowledged: false,
      pending,
    };
    attemptRef.current = attempt;
    setConnectionAttempt(attempt);
    setForgetConfirmation(false);
    return attempt;
  }
  function connectionInput(connectionId: string) {
    if (!selected) return null;
    return parseCognitiveAppRequest("connect", {
      appId: selected.appId,
      version: selected.version,
      expectedDefinitionHash: selected.definitionHash,
      ...(selected.grant
        ? { expectedGrantRevision: selected.grant.revision }
        : {}),
      connectionId,
      expectedRevision: 0,
      serviceId,
      dataAuthorityId,
    });
  }
  async function findConnection() {
    if (!selected || !description) return;
    const entry = latest.current.catalog.versions.find(
      (item) => keyOf(item) === selectedKey,
    );
    if (!entry) return;
    const ticket = begin("read", keyOf(entry));
    if (!ticket) return;
    try {
      // Pure local lookup: no candidate UUID, record creation or Host call.
      const input = connectionInput("local_lookup");
      if (!input) return;
      const prepared = await bounded(ticket, () =>
        findCognitiveConnectionRetry(
          input,
          `${identity.centerId}:${identity.principalId}`,
          ticket.controller.signal,
        ),
      );
      check(ticket);
      if (!prepared) {
        setNotice({
          kind: "warning",
          text: "本窗口没有这个目标的重试记录；这不证明原请求未提交。",
        });
        return;
      }
      showAttempt(entry, prepared, false);
      setNotice({
        kind: "warning",
        text: "已找到原连接请求；请核对原参数后按原请求重试。",
      });
    } catch (error) {
      report(ticket, error);
    } finally {
      finish(ticket);
    }
  }
  async function connect(
    input: CognitiveAppRequestMap["connect"],
    original?: ConnectionAttempt,
  ) {
    const entry = latest.current.catalog.versions.find(
      (item) => keyOf(item) === selectedKey,
    );
    if (
      !entry ||
      !description ||
      (original && (original.key !== selectedKey || original.acknowledged)) ||
      (!original &&
        (entry.installationState !== "active" ||
          entry.grant?.state !== "active"))
    )
      return;
    const ticket = begin("write", keyOf(entry));
    if (!ticket) return;
    try {
      const requested = parseCognitiveAppRequest("connect", input);
      const prepared = await bounded(ticket, () =>
        prepareCognitiveConnection(
          requested,
          `${identity.centerId}:${identity.principalId}`,
          ticket.controller.signal,
        ),
      );
      check(ticket);
      const request = parseCognitiveAppRequest("connect", prepared.request);
      const changedOriginal =
        original &&
        JSON.stringify(request) !== JSON.stringify(original.request);
      const attempt = showAttempt(entry, prepared, false);
      if ((!original && prepared.recovered) || changedOriginal) {
        setNotice({
          kind: "warning",
          text: changedOriginal
            ? "本机原请求已变化；请重新核对，尚未发送连接请求。"
            : "已找到原连接请求；请核对原参数后按原请求重试。",
        });
        return;
      }
      attempt.pending = true;
      setConnectionAttempt({ ...attempt });
      const result = await manage(ticket, () =>
        latest.current.management.connect(request, ticket.controller.signal),
      );
      // The authentic owner ACK may arrive after private refresh unmounted UI.
      // Cleanup still belongs to the original captured scope and request.
      let cleared = true;
      try {
        prepared.acknowledge();
      } catch {
        cleared = false;
      }
      if (!live(ticket)) return;
      const confirmed = { ...attempt, acknowledged: true, pending: false };
      attemptRef.current = confirmed;
      setConnectionAttempt(confirmed);
      setForgetConfirmation(false);
      setNotice({
        kind: cleared && result.refreshed ? "saved" : "warning",
        text: !cleared
          ? "连接操作已确认，本机重试记录未能清理；请勿重复创建连接。"
          : result.refreshed
            ? "连接操作已确认"
            : "连接操作已确认，目录刷新失败。",
      });
    } catch (error) {
      report(ticket, error);
    } finally {
      if (
        live(ticket, true) &&
        attemptRef.current &&
        !attemptRef.current.acknowledged
      ) {
        const attempt = { ...attemptRef.current, pending: false };
        attemptRef.current = attempt;
        setConnectionAttempt(attempt);
      }
      finish(ticket);
    }
  }
  async function readFile(kind: "definition" | "manifest", file?: File) {
    if (!file || pending.current?.kind === "write") return;
    const ticket = begin("read");
    if (!ticket) return;
    // A rejected replacement cannot leave a previously selected valid file
    // looking as though it were the newly submitted carrier.
    setInstalled(false);
    if (kind === "definition") {
      setDefinition(null);
      setDefinitionName("");
      setManifest(null);
      setManifestName("");
    } else {
      setManifest(null);
      setManifestName("");
    }
    try {
      const max =
        kind === "definition"
          ? protocolLimits.definitionBytes
          : 8 * 1024 * 1024;
      if (file.size > max) throw new Error("文件超过限制。");
      const bytes = await bounded(ticket, () => file.arrayBuffer());
      check(ticket);
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      const parsed: unknown = JSON.parse(text);
      if (kind === "definition") {
        const value = parseCognitiveAppDefinition(parsed);
        check(ticket);
        setDefinition(value);
        setDefinitionName(file.name);
      } else {
        const value = applicationManifestSchema.parse(
          parseUiInstallJson(parsed),
        );
        if (value.ui.type !== "sandbox") throw new Error("不是独立界面包。");
        check(ticket);
        setManifest(value);
        setManifestName(file.name);
      }
    } catch (error) {
      report(ticket, error);
    } finally {
      finish(ticket);
    }
  }
  async function readPackageBundle(file?: File) {
    if (!file || pending.current?.kind === "write") return;
    const ticket = begin("read");
    if (!ticket) return;
    setInstalled(false);
    setPackageBundle(null);
    try {
      if (file.size > 12 * 1024 * 1024) throw new Error("应用包超过大小限制。");
      const bytes = await bounded(ticket, () => file.arrayBuffer());
      check(ticket);
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      const parsed = JSON.parse(text) as {
        format?: unknown;
        appId?: unknown;
        version?: unknown;
        trustTier?: unknown;
        manifestSha256?: unknown;
        manifest?: unknown;
        assets?: unknown;
      };
      if (
        !parsed ||
        parsed.format !== "morphz-cognitive-app-package/v1" ||
        typeof parsed.appId !== "string" ||
        typeof parsed.version !== "string" ||
        !Array.isArray(parsed.assets)
      ) {
        throw new Error("不是有效的 Morphz 应用包文件。");
      }
      const validatedManifest = parseCognitiveAppManifestV1(parsed.manifest);
      if (
        validatedManifest.id !== parsed.appId ||
        validatedManifest.version !== parsed.version
      ) {
        throw new Error("应用包声明与标识不匹配。");
      }
      let totalBytes = 0;
      const checkedAssets: {
        path: string;
        mimeType: string;
        byteLength: number;
        sha256: string;
        contentBase64: string;
      }[] = [];
      for (const rawAsset of parsed.assets as {
        path?: unknown;
        mimeType?: unknown;
        byteLength?: unknown;
        sha256?: unknown;
        contentBase64?: unknown;
      }[]) {
        if (
          typeof rawAsset.path !== "string" ||
          typeof rawAsset.mimeType !== "string" ||
          typeof rawAsset.byteLength !== "number" ||
          typeof rawAsset.sha256 !== "string" ||
          typeof rawAsset.contentBase64 !== "string"
        ) {
          throw new Error("应用包资源描述不完整。");
        }
        const binStr = atob(rawAsset.contentBase64);
        const rawBytes = new Uint8Array(binStr.length);
        for (let i = 0; i < binStr.length; i++) rawBytes[i] = binStr.charCodeAt(i);
        const digestBuf = await crypto.subtle.digest("SHA-256", rawBytes);
        const digestHex = Array.from(new Uint8Array(digestBuf))
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("");
        if (
          rawBytes.byteLength !== rawAsset.byteLength ||
          digestHex !== rawAsset.sha256
        ) {
          throw new Error(`应用资源校验失败：${rawAsset.path}`);
        }
        totalBytes += rawBytes.byteLength;
        checkedAssets.push({
          path: rawAsset.path,
          mimeType: rawAsset.mimeType,
          byteLength: rawAsset.byteLength,
          sha256: rawAsset.sha256,
          contentBase64: rawAsset.contentBase64,
        });
      }
      check(ticket);
      setPackageBundle({
        fileName: file.name,
        title: validatedManifest.title,
        description: validatedManifest.description,
        trustTier: validatedManifest.trustTier ?? "connected",
        totalBytes,
        bundle: {
          format: "morphz-cognitive-app-package/v1",
          appId: validatedManifest.id,
          version: validatedManifest.version,
          trustTier: validatedManifest.trustTier,
          ...(typeof parsed.manifestSha256 === "string"
            ? { manifestSha256: parsed.manifestSha256 }
            : {}),
          manifest: parsed.manifest,
          assets: checkedAssets,
        },
      });
    } catch (error) {
      report(ticket, error);
    } finally {
      finish(ticket);
    }
  }
  async function install() {
    if (addMode === "package") {
      if (!packageBundle) return;
      const ticket = begin("write");
      if (!ticket) return;
      try {
        const res = (await manage(ticket, () =>
          applicationCall(
            "cognitive-app-sdk.package.install",
            packageBundle.bundle,
            {
              identityGeneration: identity.csrfToken,
              signal: ticket.controller.signal,
            },
          ),
        )) as { appId: string; version: string };
        if (!live(ticket)) return;
        setLastInstalledApp({ appId: res.appId, version: res.version });
        setInstalled(true);
        setNotice({
          kind: "saved",
          text: "已导入应用包。",
        });
      } catch (error) {
        report(ticket, error);
      } finally {
        finish(ticket);
      }
      return;
    }
    const ticket = begin("write");
    if (!ticket) return;
    let acknowledged = false;
    try {
      const input: CognitiveAppRequestMap["install"] =
        addMode === "register"
          ? parseCognitiveAppRequest("install", {
              mode: "register-installed",
              ...registration,
              commandId: crypto.randomUUID(),
            })
          : definition?.ui === null
            ? parseCognitiveAppRequest("install", { definition })
            : parseCognitiveAppRequest("install", {
                definition,
                manifest,
                commandId: crypto.randomUUID(),
              });
      check(ticket);
      const prepared = await bounded(ticket, () =>
        prepareCognitiveInstallation(
          input,
          `${identity.centerId}:${identity.principalId}`,
          ticket.controller.signal,
        ),
      );
      check(ticket);
      const request = parseCognitiveAppRequest("install", prepared.request);
      const result = await manage(ticket, () =>
        latest.current.management.install(request, ticket.controller.signal),
      );
      acknowledged = true;
      setLastInstalledApp(
        "definition" in request
          ? { appId: request.definition.id, version: request.definition.version }
          : { appId: request.appId, version: request.version },
      );
      // This cleanup belongs to the exact captured installation/scope, not to
      // the lifetime of its now possibly unmounted visual presentation.
      try {
        prepared.acknowledge();
      } catch {
        if (live(ticket)) {
          setInstalled(true);
          setNotice({
            kind: "warning",
            text: "应用已安装，本机操作标识未能清理，请勿重复安装。",
          });
        }
        return;
      }
      if (!live(ticket)) return;
      setInstalled(true);
      setNotice({
        kind: result.refreshed ? "saved" : "warning",
        text: result.refreshed
          ? "已接入，尚未新增数据访问权限。"
          : "已接入，目录刷新失败；尚未新增数据访问权限。",
      });
    } catch (error) {
      if (!acknowledged) report(ticket, error);
    } finally {
      finish(ticket);
    }
  }
  const canInstall =
    !busy &&
    !installed &&
    (addMode === "package"
      ? Boolean(packageBundle)
      : addMode === "register"
        ? Boolean(
            registration.appId &&
            registration.version &&
            registration.definitionHash,
          )
        : Boolean(definition && (definition.ui === null || manifest)));
  const selectedAttempt =
    selected && connectionAttempt?.key === selectedKey
      ? connectionAttempt
      : null;
  const unknownConnection =
    selectedAttempt && !selectedAttempt.acknowledged ? selectedAttempt : null;
  const sameFormAttempt =
    selectedAttempt?.request.serviceId === serviceId &&
    selectedAttempt.request.dataAuthorityId === dataAuthorityId;
  async function forgetConnection() {
    const attempt = attemptRef.current;
    if (
      !attempt ||
      attempt.acknowledged ||
      attempt.pending ||
      busy ||
      !forgetConfirmation ||
      attempt.key !== selectedKey ||
      !lifetime.current.active ||
      lifetime.current.identity !== identityKey ||
      !latest.current.catalog.versions.some(
        (entry) => keyOf(entry) === attempt.key,
      )
    )
      return;
    const ticket = begin("read", attempt.key);
    if (!ticket) return;
    try {
      // A timed-out original signal cannot remain a permanent local lock.
      // Re-read without creating/sending, then compare the complete original.
      const kept = await bounded(ticket, () =>
        findCognitiveConnectionRetry(
          attempt.request,
          `${identity.centerId}:${identity.principalId}`,
          ticket.controller.signal,
        ),
      );
      check(ticket);
      if (
        attemptRef.current !== attempt ||
        !kept ||
        JSON.stringify(kept.request) !== JSON.stringify(attempt.request)
      )
        throw new Error("原请求已变化。");
      // Explicit local risk confirmation, never a server ACK or rollback.
      kept.forgetRetry();
      attemptRef.current = null;
      setConnectionAttempt(null);
      setForgetConfirmation(false);
      setNotice({
        kind: "warning",
        text: "已放弃本机重试记录；未撤销任何连接。",
      });
    } catch {
      if (live(ticket, true))
        setNotice({
          kind: "error",
          text: "未能清理原本机记录；没有撤销连接，也没有创建新连接。",
        });
    } finally {
      finish(ticket);
    }
  }

  return (
    <Dialog
      ref={dialog}
      className="cognitive-app-manager"
      aria-labelledby={headingId}
      initialFocus={heading}
      onClose={close}
      size="xl"
    >
      <DialogHeader>
        <DialogTitle id={headingId} ref={heading} tabIndex={-1}>
          管理应用
        </DialogTitle>
        <DialogClose aria-label="关闭应用管理" onClick={close} />
      </DialogHeader>
      {formIdentity === identityKey && (
        <>
          <nav
            className="cognitive-app-manager-modes"
            aria-label="应用管理分类"
          >
            <Button
              unstyled
              type="button"
              aria-pressed={mode === "registered"}
              disabled={writing}
              onClick={() => switchMode("registered")}
            >
              已接入
            </Button>
            <Button
              unstyled
              type="button"
              aria-pressed={mode === "add"}
              disabled={writing}
              onClick={() => switchMode("add")}
            >
              <Plus />
              添加应用
            </Button>
          </nav>
          {notice && (
            <p
              className="cognitive-app-manager-notice"
              data-kind={notice.kind}
              role={notice.kind === "error" ? "alert" : "status"}
            >
              {notice.text}
            </p>
          )}
          <div className="cognitive-app-manager-body" aria-busy={busy !== null}>
            {mode === "registered" && unknownConnection && (
              <section
                className="cognitive-app-manager-uncertain"
                aria-label="原连接请求"
              >
                <h3>连接结果待核对</h3>
                <dl>
                  {[
                    ["应用", unknownConnection.request.appId],
                    ["版本", unknownConnection.request.version],
                    [
                      "定义摘要",
                      unknownConnection.request.expectedDefinitionHash,
                    ],
                    ["服务标识", unknownConnection.request.serviceId],
                    ["数据保存方", unknownConnection.request.dataAuthorityId],
                    ["连接标识", unknownConnection.request.connectionId],
                    [
                      "原权限修订",
                      unknownConnection.request.expectedGrantRevision ??
                        "未指定",
                    ],
                    ["原连接修订", unknownConnection.request.expectedRevision],
                  ].map(([label, value]) => (
                    <div key={label}>
                      <dt>{label}</dt>
                      <dd>{value}</dd>
                    </div>
                  ))}
                </dl>
                <p>
                  重试会提交完整原请求；如果原请求尚未提交，仍可能创建连接。
                </p>
                <div className="cognitive-app-manager-action-row">
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={Boolean(busy) || !description}
                    onClick={() =>
                      void connect(unknownConnection.request, unknownConnection)
                    }
                  >
                    按原请求重试
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={Boolean(busy)}
                    onClick={() => setForgetConfirmation(true)}
                  >
                    不再重试
                  </Button>
                </div>
                {forgetConfirmation && (
                  <div
                    className="cognitive-app-manager-forget"
                    role="group"
                    aria-label="确认放弃本机重试"
                  >
                    <p>
                      原请求可能已经提交。放弃本机重试记录不会撤销旧连接；再次创建可能产生第二条连接。
                    </p>
                    <div className="cognitive-app-manager-action-row justify-end">
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={Boolean(busy)}
                        onClick={() => setForgetConfirmation(false)}
                      >
                        保留原记录
                      </Button>
                      <Button
                        variant="destructive"
                        size="sm"
                        disabled={Boolean(busy)}
                        onClick={() => void forgetConnection()}
                      >
                        确认放弃本机重试
                      </Button>
                    </div>
                  </div>
                )}
              </section>
            )}
            {mode === "registered" && !catalog.versions.length ? (
              <section className="cognitive-app-intro" aria-label="已接入应用">
                <Blocks size={28} strokeWidth={1.6} aria-hidden="true" />
                <strong>尚未接入应用</strong>
                <p>可从文件安装或登记已有应用，在这里管理数据访问权限。</p>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={writing}
                  onClick={() => switchMode("add")}
                >
                  选择接入方式
                </Button>
              </section>
            ) : mode === "registered" ? (
              <div className="cognitive-app-manager-layout">
                <section
                  className="cognitive-app-manager-directory"
                  aria-label="已接入应用"
                >
                  {(catalog.versions.length > 1 || query) && (
                    <CollectionSearch
                      label="查找已接入应用"
                      placeholder="名称、ID 或版本"
                      value={query}
                      onChange={setQuery}
                    />
                  )}
                  {entries.length ? (
                    <ul>
                      {entries.map((entry) => (
                        <li key={keyOf(entry)}>
                          <Button
                            unstyled
                            type="button"
                            aria-pressed={selectedKey === keyOf(entry)}
                            disabled={writing}
                            onClick={() => void select(entry)}
                          >
                            <span className="cognitive-app-manager-image">
                              <ApplicationImage app={entry} />
                            </span>
                            <span>
                              <strong>{entry.title}</strong>
                              <small>
                                {entry.version} · {accessLabel(entry)}
                              </small>
                              {entry.installationState !== "active" && (
                                <small>
                                  {installationLabel[entry.installationState]}
                                </small>
                              )}
                            </span>
                            <ChevronRight />
                          </Button>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="cognitive-app-manager-empty" role="status">
                      没有匹配的应用
                    </p>
                  )}
                </section>
                <section
                  className="cognitive-app-manager-detail"
                  aria-label="应用详情"
                >
                  {selected ? (
                    <>
                      <div className="cognitive-app-manager-identity">
                        <span className="cognitive-app-manager-image">
                          <ApplicationImage app={selected} />
                        </span>
                        <div>
                          <h3>{selected.title}</h3>
                          <p>
                            {selected.version} ·{" "}
                            {installationLabel[selected.installationState]}
                          </p>
                        </div>
                      </div>
                      {description ? (
                        <>
                          <DefinitionDetails
                            definition={description.definition}
                          />
                          <section
                            className="cognitive-app-manager-section"
                            aria-label="数据访问权限"
                          >
                            <h4>数据访问权限</h4>
                            <div className="cognitive-app-manager-action-row">
                              <p>{accessLabel(selected)}</p>
                              <Button
                                variant="secondary"
                                size="sm"
                                disabled={
                                  Boolean(busy) ||
                                  selected.installationState !== "active"
                                }
                                onClick={() =>
                                  void mutate("grant", {
                                    appId: selected.appId,
                                    version: selected.version,
                                    expectedRevision:
                                      selected.grant?.revision ?? 0,
                                    state:
                                      selected.grant?.state === "active"
                                        ? "disabled"
                                        : "active",
                                  })
                                }
                              >
                                {selected.grant?.state === "active"
                                  ? "关闭数据访问"
                                  : "允许数据访问"}
                              </Button>
                            </div>
                            <p className="cognitive-app-manager-hint">
                              仅允许在本人获权范围内使用这些能力；不改变任务批准方式。
                            </p>
                          </section>
                          <TrustTierSection
                            appId={selected.appId}
                            csrfToken={identity.csrfToken}
                            disabled={
                              Boolean(busy) ||
                              selected.installationState !== "active"
                            }
                          />
                          <OAuthConnectionSection
                            appId={selected.appId}
                            csrfToken={identity.csrfToken}
                            disabled={
                              Boolean(busy) ||
                              selected.installationState !== "active"
                            }
                          />
                          <section
                            className="cognitive-app-manager-section"
                            aria-label="数据连接"
                          >
                            <h4>数据连接</h4>
                            {catalog.connections
                              .filter(
                                (connection) =>
                                  connection.appId === selected.appId,
                              )
                              .map((connection) => (
                                <article
                                  className="cognitive-app-manager-connection"
                                  key={connection.connectionId}
                                >
                                  <dl>
                                    <div>
                                      <dt>服务标识</dt>
                                      <dd>{connection.serviceId}</dd>
                                    </div>
                                    <div>
                                      <dt>数据保存方</dt>
                                      <dd>{connection.dataAuthorityId}</dd>
                                    </div>
                                    <div>
                                      <dt>连接</dt>
                                      <dd title={connection.connectionId}>
                                        {connection.connectionId}
                                      </dd>
                                    </div>
                                  </dl>
                                  <div className="cognitive-app-manager-action-row">
                                    <p>{connectionLabel[connection.state]}</p>
                                    <Button
                                      variant="secondary"
                                      size="sm"
                                      disabled={
                                        Boolean(busy) ||
                                        (connection.state !== "active" &&
                                          (selected.installationState !==
                                            "active" ||
                                            selected.grant?.state !== "active"))
                                      }
                                      onClick={() =>
                                        void mutate("connectionState", {
                                          appId: selected.appId,
                                          version: selected.version,
                                          expectedDefinitionHash:
                                            selected.definitionHash,
                                          ...(selected.grant
                                            ? {
                                                expectedGrantRevision:
                                                  selected.grant.revision,
                                              }
                                            : {}),
                                          connectionId: connection.connectionId,
                                          expectedRevision: connection.revision,
                                          state:
                                            connection.state === "active"
                                              ? "disabled"
                                              : "active",
                                        })
                                      }
                                    >
                                      {connection.state === "active"
                                        ? "停用连接"
                                        : "启用连接"}
                                    </Button>
                                  </div>
                                </article>
                              ))}
                            {!catalog.connections.some(
                              (connection) =>
                                connection.appId === selected.appId,
                            ) && (
                              <p className="cognitive-app-manager-hint">
                                尚未建立连接
                              </p>
                            )}
                            <details className="cognitive-app-manager-connect">
                              <summary>建立连接</summary>
                              <form
                                onSubmit={(event) => {
                                  event.preventDefault();
                                  if (
                                    !selected.grant ||
                                    selected.grant.state !== "active"
                                  )
                                    return;
                                  try {
                                    const input = connectionInput(
                                      crypto.randomUUID(),
                                    );
                                    if (input) void connect(input);
                                  } catch {
                                    setNotice({
                                      kind: "error",
                                      text: "连接标识无效，尚未发送连接请求。",
                                    });
                                  }
                                }}
                              >
                                <Field>
                                  服务标识
                                  <Input
                                    value={serviceId}
                                    required
                                    maxLength={200}
                                    disabled={writing}
                                    autoComplete="off"
                                    onChange={(event) => {
                                      setServiceId(event.target.value);
                                      if (attemptRef.current?.acknowledged) {
                                        attemptRef.current = null;
                                        setConnectionAttempt(null);
                                      }
                                    }}
                                  />
                                </Field>
                                <Field>
                                  数据保存方标识
                                  <Input
                                    value={dataAuthorityId}
                                    required
                                    maxLength={200}
                                    disabled={writing}
                                    autoComplete="off"
                                    onChange={(event) => {
                                      setDataAuthorityId(event.target.value);
                                      if (attemptRef.current?.acknowledged) {
                                        attemptRef.current = null;
                                        setConnectionAttempt(null);
                                      }
                                    }}
                                  />
                                </Field>
                                <p className="cognitive-app-manager-hint">
                                  {selected.grant?.state !== "active"
                                    ? "请先在上方开启「允许数据访问」，再建立连接。"
                                    : "使用服务提供方给出的公开标识；连接地址与凭据须由宿主预先配置。"}
                                </p>
                                <div className="cognitive-app-manager-action-row justify-end mt-2">
                                  <Button
                                    variant="secondary"
                                    size="sm"
                                    disabled={
                                      Boolean(busy) ||
                                      !serviceId ||
                                      !dataAuthorityId
                                    }
                                    onClick={() => void findConnection()}
                                  >
                                    查看原重试记录
                                  </Button>
                                  <Button
                                    variant="primary"
                                    size="sm"
                                    type="submit"
                                    disabled={
                                      Boolean(busy) ||
                                      sameFormAttempt ||
                                      !serviceId ||
                                      !dataAuthorityId ||
                                      selected.installationState !== "active" ||
                                      selected.grant?.state !== "active"
                                    }
                                  >
                                    建立连接
                                  </Button>
                                </div>
                              </form>
                            </details>
                          </section>
                          <section
                            className="cognitive-app-manager-section"
                            aria-label="卸载应用"
                          >
                            <h4>卸载应用</h4>
                            {uninstallConfirming ? (
                              <div
                                className="cognitive-app-manager-forget"
                                role="group"
                                aria-label="确认卸载认知应用"
                              >
                                <p>
                                  卸载后将停用数据访问权限并从已安装列表移除，已有历史记录会保留。
                                </p>
                                <div className="cognitive-app-manager-action-row justify-end">
                                  <Button
                                    variant="secondary"
                                    size="sm"
                                    disabled={Boolean(busy)}
                                    onClick={() => setUninstallConfirming(false)}
                                  >
                                    取消
                                  </Button>
                                  <Button
                                    variant="destructive"
                                    size="sm"
                                    disabled={Boolean(busy)}
                                    onClick={() => void uninstallSelected()}
                                  >
                                    确认卸载
                                  </Button>
                                </div>
                              </div>
                            ) : (
                              <div className="cognitive-app-manager-action-row">
                                <p>从此工作空间移除此应用版本。</p>
                                <Button
                                  variant="destructive"
                                  size="sm"
                                  disabled={Boolean(busy)}
                                  onClick={() => setUninstallConfirming(true)}
                                >
                                  卸载应用
                                </Button>
                              </div>
                            )}
                          </section>
                        </>
                      ) : (
                        <div className="cognitive-app-manager-empty">
                          <p>
                            {busy === "read"
                              ? "正在读取定义…"
                              : notice?.kind === "error"
                                ? "未能读取该应用的定义。"
                                : "请选择该应用以读取定义"}
                          </p>
                          {busy !== "read" && (
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => void select(selected)}
                            >
                              重试读取
                            </Button>
                          )}
                        </div>
                      )}
                    </>
                  ) : (
                    <p className="cognitive-app-manager-empty">
                      选择应用，查看能力与数据访问权限
                    </p>
                  )}
                </section>
              </div>
            ) : (
              <section
                className="cognitive-app-manager-add"
                aria-label="添加应用"
              >
                <div className="cognitive-app-manager-add-modes">
                  <Button
                    unstyled
                    type="button"
                    aria-pressed={addMode === "files"}
                    disabled={writing}
                    onClick={() => switchAddMode("files")}
                  >
                    从文件安装
                  </Button>
                  <Button
                    unstyled
                    type="button"
                    aria-pressed={addMode === "package"}
                    disabled={writing}
                    onClick={() => switchAddMode("package")}
                  >
                    导入应用包
                  </Button>
                  <Button
                    unstyled
                    type="button"
                    aria-pressed={addMode === "register"}
                    disabled={writing}
                    onClick={() => switchAddMode("register")}
                  >
                    登记已安装应用
                  </Button>
                </div>
                <form
                  key={addMode}
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (canInstall) void install();
                  }}
                >
                  {addMode === "package" ? (
                    <>
                      <FieldGroup>
                        <label htmlFor={packageInputId} className="!mb-0">
                          应用包文件
                        </label>
                        <input
                          id={packageInputId}
                          ref={packageFileInput}
                          className="hidden-file"
                          type="file"
                          accept=".json,.morphzapp.json,application/json"
                          disabled={Boolean(busy)}
                          onChange={(event) => {
                            const file = event.target.files?.[0];
                            event.target.value = "";
                            void readPackageBundle(file);
                          }}
                        />
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={Boolean(busy)}
                            onClick={() => packageFileInput.current?.click()}
                          >
                            <Upload
                              className="w-3.5 h-3.5"
                              aria-hidden="true"
                            />
                            {packageBundle ? "重新选择应用包…" : "选择应用包…"}
                          </Button>
                          {packageBundle ? (
                            <span
                              className="inline-flex items-center gap-1.5 min-w-0 max-w-full rounded-pill border border-border bg-surface-subtle px-2.5 py-1 text-xs font-mono text-foreground"
                              title={packageBundle.fileName}
                            >
                              <FileJson
                                className="w-3.5 h-3.5 shrink-0 text-muted-foreground"
                                aria-hidden="true"
                              />
                              <span className="truncate">
                                {packageBundle.fileName}
                              </span>
                            </span>
                          ) : (
                            <span className="text-xs text-muted-foreground">
                              未选择文件
                            </span>
                          )}
                        </div>
                      </FieldGroup>
                      {packageBundle && (
                        <div className="cognitive-app-manager-install-preview">
                          <div className="cognitive-app-manager-action-row">
                            <h3>
                              {packageBundle.title}{" "}
                              <small>{packageBundle.bundle.version}</small>
                            </h3>
                            <Badge
                              variant={
                                packageBundle.trustTier === "air-gapped"
                                  ? "accent"
                                  : "default"
                              }
                            >
                              {describeTrustTier(packageBundle.trustTier).label}
                            </Badge>
                          </div>
                          {packageBundle.description && (
                            <p className="cognitive-app-manager-hint">
                              {packageBundle.description}
                            </p>
                          )}
                          <p className="cognitive-app-manager-hint">
                            包含 {packageBundle.bundle.assets.length} 个资源 · 约{" "}
                            {Math.max(
                              1,
                              Math.round(packageBundle.totalBytes / 1024),
                            )}{" "}
                            KB
                          </p>
                        </div>
                      )}
                    </>
                  ) : addMode === "files" ? (
                    <>
                      <FieldGroup>
                        <label htmlFor={definitionInputId} className="!mb-0">
                          应用定义 JSON
                        </label>
                        <input
                          id={definitionInputId}
                          ref={definitionFileInput}
                          className="hidden-file"
                          type="file"
                          accept="application/json,.json"
                          disabled={Boolean(busy)}
                          onChange={(event) => {
                            const file = event.target.files?.[0];
                            event.target.value = "";
                            void readFile("definition", file);
                          }}
                        />
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={Boolean(busy)}
                            onClick={() => definitionFileInput.current?.click()}
                          >
                            <Upload
                              className="w-3.5 h-3.5"
                              aria-hidden="true"
                            />
                            {definitionName
                              ? "重新选择文件…"
                              : "选择 JSON 文件…"}
                          </Button>
                          {definitionName ? (
                            <span
                              className="inline-flex items-center gap-1.5 min-w-0 max-w-full rounded-pill border border-border bg-surface-subtle px-2.5 py-1 text-xs font-mono text-foreground"
                              title={definitionName}
                            >
                              <FileJson
                                className="w-3.5 h-3.5 shrink-0 text-muted-foreground"
                                aria-hidden="true"
                              />
                              <span className="truncate">{definitionName}</span>
                            </span>
                          ) : (
                            <span className="text-xs text-muted-foreground">
                              未选择文件
                            </span>
                          )}
                        </div>
                      </FieldGroup>
                      {definition?.ui && (
                        <FieldGroup>
                          <label htmlFor={manifestInputId} className="!mb-0">
                            界面包 JSON
                          </label>
                          <input
                            id={manifestInputId}
                            ref={manifestFileInput}
                            className="hidden-file"
                            type="file"
                            accept="application/json,.json"
                            disabled={Boolean(busy)}
                            onChange={(event) => {
                              const file = event.target.files?.[0];
                              event.target.value = "";
                              void readFile("manifest", file);
                            }}
                          />
                          <div className="flex flex-wrap items-center gap-2">
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={Boolean(busy)}
                              onClick={() => manifestFileInput.current?.click()}
                            >
                              <Upload
                                className="w-3.5 h-3.5"
                                aria-hidden="true"
                              />
                              {manifestName
                                ? "重新选择文件…"
                                : "选择 JSON 文件…"}
                            </Button>
                            {manifestName ? (
                              <span
                                className="inline-flex items-center gap-1.5 min-w-0 max-w-full rounded-pill border border-border bg-surface-subtle px-2.5 py-1 text-xs font-mono text-foreground"
                                title={manifestName}
                              >
                                <FileJson
                                  className="w-3.5 h-3.5 shrink-0 text-muted-foreground"
                                  aria-hidden="true"
                                />
                                <span className="truncate">{manifestName}</span>
                              </span>
                            ) : (
                              <span className="text-xs text-muted-foreground">
                                未选择文件
                              </span>
                            )}
                          </div>
                        </FieldGroup>
                      )}
                      {definition && (
                        <div className="cognitive-app-manager-install-preview">
                          <h3>
                            {definition.title}{" "}
                            <small>{definition.version}</small>
                          </h3>
                          <DefinitionDetails definition={definition} />
                          {definition.ui && (
                            <p className="cognitive-app-manager-hint">
                              此应用包含可执行界面代码；安装仅保存已选择的精确版本。
                            </p>
                          )}
                        </div>
                      )}
                    </>
                  ) : (
                    <>
                      <Field>
                        应用标识
                        <Input
                          value={registration.appId}
                          required
                          maxLength={81}
                          autoComplete="off"
                          disabled={writing}
                          onChange={(event) => {
                            setInstalled(false);
                            setRegistration({
                              ...registration,
                              appId: event.target.value,
                            });
                          }}
                        />
                      </Field>
                      <Field>
                        版本
                        <Input
                          value={registration.version}
                          required
                          maxLength={100}
                          autoComplete="off"
                          placeholder="1.0.0"
                          disabled={writing}
                          onChange={(event) => {
                            setInstalled(false);
                            setRegistration({
                              ...registration,
                              version: event.target.value,
                            });
                          }}
                        />
                      </Field>
                      <Field>
                        定义 SHA-256
                        <Input
                          value={registration.definitionHash}
                          required
                          minLength={64}
                          maxLength={64}
                          autoComplete="off"
                          spellCheck={false}
                          className="font-mono"
                          disabled={writing}
                          onChange={(event) => {
                            setInstalled(false);
                            setRegistration({
                              ...registration,
                              definitionHash: event.target.value,
                            });
                          }}
                        />
                      </Field>
                      <p className="cognitive-app-manager-hint">
                        使用明确交付的应用标识、版本及完整定义哈希，不读取他人界面字节。
                      </p>
                    </>
                  )}
                  <div className="cognitive-app-manager-add-actions">
                    {installed && (
                      <>
                        {lastInstalledApp &&
                          catalog.versions.some(
                            (entry) =>
                              entry.appId === lastInstalledApp.appId &&
                              entry.version === lastInstalledApp.version,
                          ) && (
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => {
                                const entry = catalog.versions.find(
                                  (item) =>
                                    item.appId === lastInstalledApp.appId &&
                                    item.version === lastInstalledApp.version,
                                );
                                switchMode("registered");
                                if (entry) void select(entry);
                              }}
                            >
                              配置权限与连接
                            </Button>
                          )}
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => {
                            setInstalled(false);
                            setLastInstalledApp(null);
                            setDefinition(null);
                            setManifest(null);
                            setDefinitionName("");
                            setManifestName("");
                            setPackageBundle(null);
                            setRegistration({
                              appId: "",
                              version: "",
                              definitionHash: "",
                            });
                            setNotice(null);
                          }}
                        >
                          继续添加其他应用
                        </Button>
                      </>
                    )}
                    <Button
                      variant="primary"
                      type="submit"
                      disabled={!canInstall}
                    >
                      {writing
                        ? "正在接入…"
                        : installed
                          ? "已接入"
                          : addMode === "register"
                            ? "登记应用"
                            : "安装应用"}
                    </Button>
                  </div>
                </form>
              </section>
            )}
          </div>
        </>
      )}
    </Dialog>
  );
}

function DefinitionDetails({
  definition,
}: {
  definition: CognitiveAppDefinition;
}) {
  return (
    <section className="cognitive-app-manager-definition" aria-label="应用能力">
      {definition.description && <p>{definition.description}</p>}
      <ul>
        {definition.operations.map((operation) => (
          <li key={operation.id}>
            <strong>{operation.title}</strong>
            <span>
              {effectLabel[operation.effect]} · {scopeLabel[operation.scope]}
            </span>
            {operation.description && <p>{operation.description}</p>}
          </li>
        ))}
      </ul>
      <p className="cognitive-app-manager-hint">
        {definition.ui ? "包含独立界面" : "无独立界面"}
        {definition.harness
          ? ` · 执行方式 ${definition.harness.id} ${definition.harness.version}`
          : " · 使用默认执行方式"}
      </p>
    </section>
  );
}
