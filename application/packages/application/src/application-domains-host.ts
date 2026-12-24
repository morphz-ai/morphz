import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Pool, type PoolClient } from "pg";
import { z } from "zod";
import {
  localAccess,
  morphzAgentAccess,
  quotedText,
  type AccessContext,
} from "../../core/src/model.js";
import { collaboratorsApplication } from "../../core/src/applications.js";
import {
  defaultSharedComposerPreferences,
  sharedComposerPreferencesSchema,
} from "../../core/src/composer-preferences.js";
import { BrowserStore } from "../../browser/src/store.js";
import { ObjectsStore } from "../../objects/src/store.js";
import { ReaderStore } from "../../reader/src/store.js";
import {
  ManagedArtifactStore,
  type StoreAuthorizationRequest,
} from "../../managed-artifact-store/src/store.js";
import type { S3ByteLocation } from "../../managed-artifact-store/src/s3-bytes.js";
import type { S3Client } from "@aws-sdk/client-s3";
import { ScriptStudioStore } from "../../script-studio/src/store.js";
import {
  PlatformStore,
  PlatformStorageError,
  type ApplicationProviderRoute,
  type PlatformAuthorityVerifier,
} from "../../platform/src/store.js";
import {
  BrowserBookmarkService,
  platformBrowserBookmarkAuthority,
} from "./browser-bookmark-service.js";
import { HumanPlatformAuthority } from "./human-platform-authority.js";
import { WebSearchCredentials } from "../../platform/src/web-search-credentials.js";
import { WebSearch } from "./web-search.js";
import { platformObjectsAuthority } from "./document-service.js";
import { platformScriptStudioAuthority } from "./script-production-service.js";
import { recoverEmbeddedDirectory } from "./directory-recovery.js";
import { backfillHistoricalContentMetadata } from "./content-metadata-backfill.js";
import type { IdentityCenter } from "./identity.js";
import type { RuntimeBridge } from "./runtime.js";
import type { LocalFiles } from "./local-files.js";
import { RuntimePlatformAuthority } from "./runtime-platform-authority.js";
import { PlatformTaskRunDispatcher } from "./platform-task-run-dispatcher.js";
import {
  updateOwnerComposerApprovalPreference,
  type WorkspaceStore,
} from "./store.js";
import { Notifications } from "./notifications.js";
import { PlatformWorkService } from "./platform-work-service.js";
import { ReaderService, platformReaderAuthority } from "./reader-service.js";
import { MessageAttachmentService } from "./message-attachment-service.js";
import { ImageService } from "./image-service.js";
import { ProfileAvatarService } from "./profile-avatar-service.js";
import { ProfileService } from "./profile-service.js";
import { UiPackageService } from "./ui-package-service.js";
import { CognitiveAppBlobService } from "./cognitive-app-blob-service.js";
import {
  createCognitiveAppHost,
  type CognitiveAppHostOptions,
} from "./cognitive-app-host.js";
import {
  createBundledCognitiveAppProvisioner,
  loadBundledCognitiveAppPackages,
  type BundledCognitiveAppsOption,
} from "./bundled-cognitive-apps.js";
import { createReaderSdkAppServer } from "../../../apps/reader-sdk-app/server/index.js";
import { sourceContainsSelection } from "./platform-message-source.js";
import type { WorkspaceChangeDomain } from "../../core/src/workspace-changes.js";
import {
  authorizeCognitiveAppInputObject,
  authorizeCognitiveAppInputTarget,
} from "./cognitive-app-input-source.js";
import { coherentCognitiveAppInput } from "../../core/src/cognitive-app-object-locator.js";
import { coherentCognitiveAppApplicationInput } from "../../core/src/cognitive-app-application-target.js";
import { ApplicationUnavailable } from "../../core/src/application-api.js";
import {
  STATIC_CHANNEL_CATALOG,
  channelAccountsListRequestSchema,
  channelAccountGetRequestSchema,
  channelDeliveriesListRequestSchema,
} from "../../core/src/channels.js";
import {
  ChannelGatewaySupervisor,
  type ChannelGatewayEndpoint,
} from "./channel-gateway-supervisor.js";
import { ChannelRouter } from "./channel-router.js";
import {
  embeddedApplicationInstanceIds,
  sealEmbeddedApplicationInstances,
} from "./embedded-application-identity.js";

export { embeddedApplicationInstanceIds } from "./embedded-application-identity.js";

export type PostgresApplicationDomains = {
  connectionStrings: {
    objects: string;
    scriptStudio: string;
    reader: string;
    browser: string;
  };
  deploymentId: string;
  schemas: {
    objects: string;
    scriptStudio: string;
    reader: string;
    browser: string;
  };
};

/** A cloud deployment has one explicit, stable app-instance identity across
 * Hosts. Database/schema names are locations, not identities: moving a schema
 * must not silently create another original in the Platform catalog.
 */
export function postgresApplicationInstanceIds(
  tenantId: string,
  options: PostgresApplicationDomains,
) {
  z.uuid().parse(tenantId);
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(options.deploymentId))
    throw new Error("认知应用部署标识无效。");
  if (
    Object.values(options.connectionStrings).length !== 4 ||
    Object.values(options.connectionStrings).some((connection) => !connection)
  )
    throw new Error("四个认知应用的 PostgreSQL 连接必须分别配置。");
  const schemas = Object.entries(options.schemas) as Array<
    [keyof PostgresApplicationDomains["schemas"], string]
  >;
  if (
    schemas.length !== 4 ||
    schemas.some(([, schema]) => !/^[a-z][a-z0-9_]{0,62}$/.test(schema))
  )
    throw new Error("四个认知应用必须分别配置有效的 PostgreSQL schema。");
  if (
    new Set(
      schemas.map(
        ([kind, schema]) => `${options.connectionStrings[kind]}\0${schema}`,
      ),
    ).size !== 4
  )
    throw new Error("同一 PostgreSQL 数据库内不能复用认知应用 schema。");
  const identity = (kind: string, prefix: string) =>
    `${prefix}_${createHash("sha256")
      .update(
        JSON.stringify([
          "morphz-app-instance-v1",
          tenantId,
          options.deploymentId,
          kind,
        ]),
      )
      .digest("hex")
      .slice(0, 32)}`;
  return {
    objects: identity("objects", "objects"),
    scriptStudio: identity("script-studio", "script"),
    reader: identity("reader", "reader"),
    browser: identity("browser", "browser"),
    terminal: identity("terminal", "terminal"),
    writing: identity("writing", "writing"),
  };
}

/** The binding lives with each private schema, not in Host-local config.
 * Platform records it in the instance route, so a Host pointed at an empty or
 * different database cannot present the same catalog identity as its originals.
 */
async function postgresApplicationBindings(
  options: PostgresApplicationDomains,
  tenantId: string,
) {
  const bindings: Partial<Record<keyof typeof options.schemas, string>> = {};
  for (const [kind, schema, appId] of [
    ["objects", options.schemas.objects, "morphz.objects"],
    ["scriptStudio", options.schemas.scriptStudio, "morphz.script-studio"],
    ["reader", options.schemas.reader, "morphz.reader"],
    ["browser", options.schemas.browser, "morphz.browser"],
  ] as const) {
    const pool = new Pool({
      connectionString: options.connectionStrings[kind],
      max: 1,
    });
    let client: PoolClient | undefined;
    let rollbackFailed = false;
    try {
      client = await pool.connect();
      await client.query("BEGIN");
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended(current_database() || ':' || $1, 0))",
        [schema],
      );
      await client.query(
        `CREATE TABLE IF NOT EXISTS "${schema}".morphz_app_binding (
          tenant_id TEXT PRIMARY KEY,
          deployment_id TEXT NOT NULL,
          app_id TEXT NOT NULL,
          binding_id UUID NOT NULL
        )`,
      );
      await client.query(
        `INSERT INTO "${schema}".morphz_app_binding
          (tenant_id,deployment_id,app_id,binding_id)
          VALUES($1,$2,$3,$4) ON CONFLICT(tenant_id) DO NOTHING`,
        [tenantId, options.deploymentId, appId, randomUUID()],
      );
      const { rows } = await client.query<{
        deployment_id: string;
        app_id: string;
        binding_id: string;
      }>(
        `SELECT deployment_id,app_id,binding_id
           FROM "${schema}".morphz_app_binding WHERE tenant_id=$1`,
        [tenantId],
      );
      const binding = rows[0];
      if (
        !binding ||
        binding.deployment_id !== options.deploymentId ||
        binding.app_id !== appId
      )
        throw new Error("PostgreSQL 认知应用私库已绑定另一部署或应用。");
      bindings[kind] = binding.binding_id;
      await client.query("COMMIT");
    } catch (error) {
      if (client) {
        try {
          await client.query("ROLLBACK");
        } catch {
          rollbackFailed = true;
        }
      }
      throw error;
    } finally {
      client?.release(rollbackFailed);
      await pool.end();
    }
  }
  return bindings as Record<keyof typeof options.schemas, string>;
}

async function postgresReaderHasBooks(
  options: PostgresApplicationDomains,
  tenantId: string,
) {
  const pool = new Pool({
    connectionString: options.connectionStrings.reader,
    max: 1,
  });
  try {
    const schema = options.schemas.reader;
    const relation = await pool.query<{ relation: string | null }>(
      "SELECT to_regclass($1) AS relation",
      [`${schema}.books`],
    );
    if (!relation.rows[0]?.relation) return false;
    const books = await pool.query(
      `SELECT 1 FROM "${schema}".books WHERE tenant_id=$1 LIMIT 1`,
      [tenantId],
    );
    return books.rowCount !== 0;
  } finally {
    await pool.end();
  }
}

async function settleAll<T extends readonly unknown[] | []>(
  promises: T,
): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  const settled = await Promise.allSettled(promises);
  for (const item of settled) {
    if (item.status === "rejected") throw item.reason;
  }
  return settled.map((item) =>
    item.status === "fulfilled" ? item.value : undefined,
  ) as { -readonly [K in keyof T]: Awaited<T[K]> };
}

/** Opens Platform and application-domain storage behind the trusted Host.
 * Neither a renderer nor an Agent receives a database handle or credential.
 */
export async function openApplicationDomainsHost(
  directory: string,
  workspace: WorkspaceStore,
  identity?: IdentityCenter,
  options: {
    /** The caller must assert that this Host is the only delivery owner before
     * a Host-local input check may authorize project retirement. */
    retirementInputCoverage?: "single-host" | "cross-host-unverified";
    /** Only a hosted container must reconstruct registrations from Runtime
     * when its disposable Host-local bridge database has been replaced. */
    recoverHostedRuntimeSessions?: boolean;
    platform?:
      | { kind: "sqlite" }
      | { kind: "postgres"; connectionString: string; schema: string };
    applications?: PostgresApplicationDomains;
    uiPackages?: {
      root: string;
      postgres: { connectionString: string; schema: string };
    };
    cloudStore?: {
      stagingRoot: string;
      bytes: S3ByteLocation;
      connectionString: string;
      schemas: { ui: string; reader: string; images: string; avatars?: string };
      s3Client?: S3Client;
    };
    cognitiveApps?: CognitiveAppHostOptions;
    bundledCognitiveApps?: BundledCognitiveAppsOption;
    searchCredentialsKey?: string;
    channels?: {
      binaryPath?: string;
      resourcesPath?: string;
      externalEndpoint?: ChannelGatewayEndpoint;
      receiptTimeoutMs?: number;
      retryDelaysMs?: readonly number[];
      inboundMediaCoalesceMs?: number;
      inboundMediaMaxWaitMs?: number;
      readOwnerApproval?: (centerId: string, principalId: string) => Promise<unknown>;
    };
  } = {},
) {
  const tenantId = workspace.identity();
  const readOwnerApproval = options.channels?.readOwnerApproval;
  const privatePostgres = options.applications;
  const cloudStore = options.cloudStore;
  if (
    cloudStore &&
    (!privatePostgres ||
      options.platform?.kind !== "postgres" ||
      options.uiPackages)
  )
    throw new Error(
      "云对象 Store 需要 PostgreSQL Platform／应用私库，且不能同时配置本机界面包 Store。",
    );
  const cloudBytes = (
    kind: "ui" | "reader" | "images" | "avatars" | "app-blobs",
  ) => ({
    ...cloudStore!.bytes,
    prefix: `${cloudStore!.bytes.prefix}/${tenantId}/${kind}`,
  });
  if (
    privatePostgres &&
    [
      "application-instances.json",
      "objects.sqlite",
      "script-studio.sqlite",
      "reader.sqlite",
      "browser.sqlite",
    ].some((name) => existsSync(join(directory, name)))
  )
    throw new Error(
      "本机已有认知应用数据；拒绝直接切到 PostgreSQL 隐藏原件。请先执行独立迁移。",
    );
  const instanceIds = privatePostgres
    ? postgresApplicationInstanceIds(tenantId, privatePostgres)
    : embeddedApplicationInstanceIds(directory, tenantId);
  const humanIsCurrent = async (access: AccessContext) => {
    if (access.principalId.startsWith("collab_")) {
      const grant = await platform.getActiveCollaboratorByPrincipal(
        tenantId,
        access.principalId,
      );
      return Boolean(grant && grant.actantId === access.actantId);
    }
    if (access.principalId.startsWith("shmem_")) {
      const member = await platform.findSharedMemberByPrincipalInternal(
        tenantId,
        access.principalId,
      );
      return Boolean(
        member &&
          member.status === "active" &&
          member.memberPrincipalId === access.actantId,
      );
    }
    return identity
      ? identity.allowsShared(access)
      : access.principalId === localAccess.principalId &&
        access.actantId === localAccess.actantId;
  };
  const human = new HumanPlatformAuthority(tenantId, humanIsCurrent);
  const agentFor = (runtime: RuntimeBridge) =>
    new RuntimePlatformAuthority(
      runtime.inputEvidenceReader(),
      async (
        runtimePrincipalId,
        runtimeAgentId,
        projectId,
        _inputId,
        claimedHumanActantId,
      ) => {
        if (!runtimeAgentId) return null;
        if (runtimePrincipalId.startsWith("morphz:collab:")) {
          let collab = claimedHumanActantId.startsWith("act_collab_")
            ? await platform.getActiveCollaboratorByActant(
                tenantId,
                claimedHumanActantId,
              )
            : null;
          if (!collab || runtime.principalId(collab.principalId) !== runtimePrincipalId) {
            const all = await platform.listActiveCollaboratorsForTenant(tenantId);
            collab =
              all.find((c) => runtime.principalId(c.principalId) === runtimePrincipalId) ??
              null;
          }
          if (!collab || collab.actantId !== claimedHumanActantId) return null;
          const access = {
            principalId: collab.principalId,
            actantId: collab.actantId,
          };
          const allowed = await human.withSession(
            access,
            () => {},
            (actor) =>
              platform.allowsRuntimeProject(
                actor,
                projectId,
                morphzAgentAccess.principalId,
              ),
            collab,
          );
          if (!allowed) return null;
          return {
            tenantId,
            principalId: access.principalId,
            humanActantId: access.actantId,
            agentActantId: morphzAgentAccess.actantId,
            collaborator: collab,
          };
        }
        if (
          runtimePrincipalId.startsWith("morphz:shared:") ||
          claimedHumanActantId.startsWith("shmem_")
        ) {
          const lookupId = claimedHumanActantId.startsWith("shmem_")
            ? claimedHumanActantId
            : runtimePrincipalId;
          const member = await platform.findSharedMemberByPrincipalInternal(
            tenantId,
            lookupId,
          );
          if (
            !member ||
            member.status !== "active" ||
            member.memberPrincipalId !== claimedHumanActantId ||
            projectId !== member.dialogueProjectId
          )
            return null;
          if (
            (runtime.usesTrustedGateway ?? runtime.teamIdentity) &&
            runtime.principalId(member.memberPrincipalId) !== runtimePrincipalId
          )
            return null;
          const ownerAccess = identity
            ? identity.resolveHumanPrincipal(member.ownerPrincipalId)
            : member.ownerPrincipalId === localAccess.principalId
              ? localAccess
              : null;
          if (!ownerAccess || !(await humanIsCurrent(ownerAccess))) return null;
          const memberAccess: AccessContext = {
            principalId: member.memberPrincipalId,
            actantId: member.memberPrincipalId,
          };
          const allowed = await human.withSession(
            memberAccess,
            () => {},
            (actor) =>
              platform.allowsRuntimeProject(
                actor,
                projectId,
                morphzAgentAccess.principalId,
              ),
          );
          if (!allowed) return null;
          return {
            tenantId,
            principalId: memberAccess.principalId,
            humanActantId: memberAccess.actantId,
            agentActantId: morphzAgentAccess.actantId,
            channelPrincipalId: runtime.usesTrustedGateway
              ? runtimePrincipalId
              : memberAccess.principalId,
            sharedMember: {
              memberId: member.memberId,
              ownerPrincipalId: member.ownerPrincipalId,
              dialogueProjectId: member.dialogueProjectId,
              dialogueConversationId: member.dialogueConversationId,
              permissions: member.permissions,
            },
          };
        }
        const humanIdentity = identity
          ? identity.resolveHumanActant(claimedHumanActantId)
          : claimedHumanActantId === localAccess.actantId
            ? { principalId: localAccess.principalId }
            : null;
        if (!humanIdentity) return null;
        const access = {
          principalId: humanIdentity.principalId,
          actantId: claimedHumanActantId,
        };
        if (!(await humanIsCurrent(access))) return null;
        if (
          (runtime.usesTrustedGateway ?? runtime.teamIdentity) &&
          runtime.principalId(access.principalId) !== runtimePrincipalId
        )
          return null;
        const allowed = await human.withSession(
          access,
          () => {},
          (actor) =>
            platform.allowsRuntimeProject(
              actor,
              projectId,
              morphzAgentAccess.principalId,
            ),
        );
        if (!allowed) return null;
        return {
          tenantId,
          principalId: access.principalId,
          humanActantId: access.actantId,
          agentActantId: morphzAgentAccess.actantId,
          // Match the identity stored by ChannelRouter, including single-user
          // Runtime deployments that use the Runtime's default principal.
          channelPrincipalId: runtime.usesTrustedGateway
            ? runtimePrincipalId
            : access.principalId,
        };
      },
      {
        // Only the host can bind an input to a fixed workflow. An ordinary
        // conversation can acquire that binding mid-turn, including before a
        // restart. Checking it must never authorize or hydrate an app original.
        async authorizeInputAction(actor, inputId, projectId, action) {
          if (action === "script" || !studio ||
              !(await studio.hasPreparedInput(tenantId, inputId))) return;
          if (action !== "read-input")
            throw new PlatformStorageError("forbidden", "固定剧本生成只能使用本次剧本工具。");
          const preparation = await studio.findPreparation({
            credential: actor.credential, projectId, inputId,
          });
          if (!preparation)
            throw new PlatformStorageError("forbidden", "本次输入的固定生成记录不可用。");
          await studio.assertPreparedInputReadable({
            credential: actor.credential,
            productionId: preparation.generation.productionId,
            inputId,
          });
        },
        taskRuns: {
          sourceEventForRuntime: (sessionId, clientMessageId) =>
            platform.taskRunSourceEventForRuntime(
              tenantId,
              sessionId,
              clientMessageId,
            ),
          admissionForRuntime: (sessionId, scheduleId) =>
            platform.taskRunAdmissionForRuntime(
              tenantId,
              sessionId,
              scheduleId,
            ),
          async identityForTaskRun(
            runtimePrincipalId,
            runtimeAgentId,
            admission,
          ) {
            if (
              !runtimeAgentId ||
              admission.tenantId !== tenantId ||
              ((runtime.usesTrustedGateway ?? runtime.teamIdentity) &&
                runtime.principalId(admission.principalId) !==
                  runtimePrincipalId)
            )
              return null;
            if (
              !(await humanIsCurrent({
                principalId: admission.principalId,
                actantId: admission.humanActantId,
              }))
            )
              return null;
            const allowed = await human.withSession(
              {
                principalId: admission.principalId,
                actantId: admission.humanActantId,
              },
              () => {},
              (actor) =>
                platform.allowsRuntimeProject(
                  actor,
                  admission.projectId,
                  morphzAgentAccess.principalId,
                ),
            );
            if (!allowed) return null;
            return {
              tenantId,
              principalId: admission.principalId,
              humanActantId: admission.humanActantId,
              agentActantId: morphzAgentAccess.actantId,
            };
          },
        },
      },
    );
  let objects: ObjectsStore | undefined;
  let studio: ScriptStudioStore | undefined;
  let reader: ReaderStore | undefined;
  let messageAttachments: MessageAttachmentService | undefined;
  let images: ImageService | undefined;
  let avatars: ProfileAvatarService | undefined;
  const remaining: Omit<PlatformAuthorityVerifier, "resolveActor"> = {
    async resolveProfileAgent({ tenantId: scopeTenant, principalId }) {
      if (scopeTenant !== tenantId || !activeAgent) return null;
      const resolved = await activeAgent.runtime.profiles.identity({
        principalId,
      });
      return { agentId: resolved.agentId, editable: resolved.agentEditable };
    },
    async verifyProfileAvatar({ actor, subject, subjectId, media }) {
      return !!avatars && avatars.verifyMedia(actor, subject, subjectId, media);
    },
    async resolveActant({ tenantId: scopeTenant, actantId }) {
      if (scopeTenant !== tenantId) return null;
      if (actantId === morphzAgentAccess.actantId)
        return { principalId: morphzAgentAccess.principalId, kind: "agent" };
      if (actantId.startsWith("act_collab_")) {
        const collab = await platform.getActiveCollaboratorByActant(
          tenantId,
          actantId,
        );
        return collab
          ? { principalId: collab.principalId, kind: collab.kind }
          : null;
      }
      if (actantId.startsWith("shmem_")) {
        const member = await platform.findSharedMemberByPrincipalInternal(
          tenantId,
          actantId,
        );
        return member && member.status === "active"
          ? { principalId: member.memberPrincipalId, kind: "human" }
          : null;
      }
      if (identity) return identity.resolveHumanActant(actantId);
      return actantId === localAccess.actantId
        ? { principalId: localAccess.principalId, kind: "human" }
        : null;
    },
    async resolveProjectAgent({ tenantId: scopeTenant }) {
      if (scopeTenant !== tenantId) return null;
      return morphzAgentAccess;
    },
    async verifyApplicationObject(request) {
      if (request.tenantId !== tenantId || request.proof !== request.receiptId)
        return false;
      if (request.instanceId === instanceIds.objects && objects)
        return objects.verifyCommittedAny({
          tenantId: request.tenantId,
          principalId: request.principalId,
          actantId: request.actantId,
          runtimeInputId: request.runtimeInputId,
          runtimeTaskRunEventId: request.runtimeTaskRunEventId,
          objectId: request.objectId,
          projectId: request.projectId,
          kind: request.kind,
          title: request.title,
          versionRef: request.versionRef,
          receiptId: request.receiptId,
        });
      if (
        request.instanceId === instanceIds.scriptStudio &&
        request.kind === "script" &&
        studio
      ) {
        return studio.verifyCommittedCatalogEvent({
          tenantId: request.tenantId,
          principalId: request.principalId,
          actantId: request.actantId,
          runtimeInputId: request.runtimeInputId,
          runtimeTaskRunEventId: request.runtimeTaskRunEventId,
          productionId: request.objectId,
          projectId: request.projectId,
          title: request.title,
          versionRef: request.versionRef,
          receiptId: request.receiptId,
        });
      }
      if (
        request.instanceId === instanceIds.reader &&
        request.kind === "publication" &&
        reader
      )
        return reader.verifyCommittedBook({
          tenantId: request.tenantId,
          principalId: request.principalId,
          actantId: request.actantId,
          runtimeInputId: request.runtimeInputId,
          runtimeTaskRunEventId: request.runtimeTaskRunEventId ?? null,
          instanceId: request.instanceId,
          objectId: request.objectId,
          projectId: request.projectId,
          kind: request.kind,
          title: request.title,
          versionRef: request.versionRef,
          receiptId: request.receiptId,
        });
      return false;
    },
  };
  let notifyComposerPreferences: ((principalId: string) => void) | undefined;
  let activeAgent:
    | {
        runtime: RuntimeBridge;
        authority: RuntimePlatformAuthority;
        resolveActor: PlatformAuthorityVerifier["resolveActor"];
        dispatcher: PlatformTaskRunDispatcher;
        channels: ChannelRouter;
      }
    | undefined;
  const verifier = human.verifier({
    ...remaining,
    resolveActor: (actor) =>
      activeAgent?.resolveActor(actor) ?? Promise.resolve(null),
  });
  const platform =
    options.platform?.kind === "postgres"
      ? await PlatformStore.postgres(options.platform, verifier)
      : await PlatformStore.sqlite(
          join(directory, "platform.sqlite"),
          verifier,
        );
  let browser: BrowserStore | undefined;
  let readerOriginals: ManagedArtifactStore | undefined;
  let uiPackages: UiPackageService | undefined;
  let appBlobs: CognitiveAppBlobService | undefined;
  let cognitiveHost: ReturnType<typeof createCognitiveAppHost> | undefined;
  let readerSdkApp:
    | Awaited<ReturnType<typeof createReaderSdkAppServer>>
    | undefined;
  try {
    await platform.provisionTenant(tenantId);
    if (identity) await identity.bindPlatform(platform, tenantId);
    else if (await platform.teamIdentityConfigured(tenantId))
      throw new Error("团队身份配置缺失；拒绝以单用户模式打开 Platform。");
    if (options.platform?.kind === "postgres") {
      if (cloudStore) {
        uiPackages = await UiPackageService.open({
          tenantId,
          platform,
          verifier,
          root: join(cloudStore.stagingRoot, tenantId, "ui"),
          cloud: {
            connectionString: cloudStore.connectionString,
            schema: cloudStore.schemas.ui,
            bytes: cloudBytes("ui"),
            ...(cloudStore.s3Client ? { s3Client: cloudStore.s3Client } : {}),
          },
        });
        if (
          (await platform.hasUiPackages(tenantId)) &&
          !(await uiPackages.hasCommittedVersions())
        )
          throw new Error("Platform 已安装界面包，但云 Store 缺少已登记原件。");
      } else if (options.uiPackages) {
        uiPackages = await UiPackageService.open({
          tenantId,
          platform,
          verifier,
          ...options.uiPackages,
        });
      } else if (await platform.hasUiPackages(tenantId)) {
        throw new Error(
          "Platform 已安装界面包，但本 Host 未配置共享包 Store；拒绝隐藏已安装应用。",
        );
      }
    } else {
      if (options.uiPackages)
        throw new Error(
          "SQLite 中心的应用包 Store 由本中心管理，不接受外部配置。",
        );
      uiPackages = await UiPackageService.open({
        tenantId,
        platform,
        verifier,
        root: join(directory, "ui-packages"),
      });
    }
    appBlobs =
      options.platform?.kind === "postgres"
        ? cloudStore
          ? await CognitiveAppBlobService.open({
              tenantId,
              platform,
              verifier,
              root: join(cloudStore.stagingRoot, tenantId, "app-blobs"),
              cloud: {
                connectionString: cloudStore.connectionString,
                schema: cloudStore.schemas.ui,
                bytes: cloudBytes("app-blobs"),
                ...(cloudStore.s3Client ? { s3Client: cloudStore.s3Client } : {}),
              },
            })
          : await CognitiveAppBlobService.open({
              tenantId,
              platform,
              verifier,
              root: join(directory, "app-blobs"),
            })
        : await CognitiveAppBlobService.open({
            tenantId,
            platform,
            verifier,
            root: join(directory, "app-blobs"),
          });
    if (privatePostgres)
      await platform.assertEmbeddedInstanceCoverage(tenantId, instanceIds);
    let registeredRoutes: Record<keyof typeof instanceIds, string> | null =
      null;
    const serviceProvider =
      (kind: keyof typeof instanceIds): (() => ApplicationProviderRoute) =>
      () => {
        const routeRef = registeredRoutes?.[kind];
        if (!routeRef) throw new Error("认知应用保存方尚未登记。");
        return { routeKind: "service", routeRef };
      };
    const imageRoot = cloudStore
      ? join(cloudStore.stagingRoot, tenantId, "images")
      : join(directory, "objects-images");
    if (
      cloudStore &&
      existsSync(join(directory, "objects-images", "manifest.sqlite"))
    )
      throw new Error("本机已有图片 Store；请先显式迁移原件，再切到云 Store。");
    const avatarRoot = cloudStore
      ? join(cloudStore.stagingRoot, tenantId, "avatars")
      : join(directory, "profile-avatars");
    if (
      cloudStore &&
      existsSync(join(directory, "profile-avatars", "manifest.sqlite"))
    )
      throw new Error("已有本机头像 Store；请显式迁移原件后再切到云 Store。");
    const readerOriginalStoreId = `store_${instanceIds.reader}`;
    const readerRoot = cloudStore
      ? join(cloudStore.stagingRoot, tenantId, "reader")
      : join(directory, "reader-originals");
    if (
      cloudStore &&
      existsSync(join(directory, "reader-originals", "manifest.sqlite"))
    )
      throw new Error(
        "本机已有阅读原件 Store；请先显式迁移原件，再切到云 Store。",
      );
    const objectsAuthority = platformObjectsAuthority(
      platform,
      instanceIds.objects,
      serviceProvider("objects"),
    );
    const browserAuthority = platformBrowserBookmarkAuthority(
      platform,
      instanceIds.browser,
      serviceProvider("browser"),
    );
    const [
      openedObjects,
      openedBrowser,
      openedMessageAttachments,
      avatarReferences,
      readerHasBooks,
      privateBindings,
    ] = await settleAll([
      (privatePostgres
        ? ObjectsStore.postgres({
            connectionString: privatePostgres.connectionStrings.objects,
            schema: privatePostgres.schemas.objects,
            authority: objectsAuthority,
          })
        : ObjectsStore.sqlite(
            join(directory, "objects.sqlite"),
            objectsAuthority,
          )
      ).then((store) => {
        objects = store;
        return store;
      }),
      (privatePostgres
        ? BrowserStore.postgres({
            connectionString: privatePostgres.connectionStrings.browser,
            schema: privatePostgres.schemas.browser,
            authority: browserAuthority,
          })
        : BrowserStore.sqlite(
            join(directory, "browser.sqlite"),
            browserAuthority,
          )
      ).then((store) => {
        browser = store;
        return store;
      }),
      MessageAttachmentService.open({
        root: join(directory, "message-attachments"),
        tenantId,
        verifier,
        human,
      }).then((service) => {
        messageAttachments = service;
        return service;
      }),
      platform.hasProfileAvatarReferences(tenantId),
      privatePostgres
        ? postgresReaderHasBooks(privatePostgres, tenantId)
        : Promise.resolve(false),
      privatePostgres
        ? postgresApplicationBindings(privatePostgres, tenantId)
        : Promise.resolve(null),
    ]);
    objects = openedObjects;
    browser = openedBrowser;
    messageAttachments = openedMessageAttachments;
    const objectsHasImages = await objects.hasImageVersions(tenantId);
    if (
      !cloudStore &&
      objectsHasImages &&
      !existsSync(join(imageRoot, "manifest.sqlite"))
    )
      throw new Error(
        "Objects 图片原件 Store 缺失，拒绝创建空 Store 覆盖已登记图片。",
      );
    if (
      !cloudStore &&
      avatarReferences &&
      !existsSync(join(avatarRoot, "manifest.sqlite"))
    )
      throw new Error("头像原件 Store 缺失，拒绝创建空 Store 覆盖已保存头像。");
    if (cloudStore && !cloudStore.schemas.avatars && avatarReferences)
      throw new Error("已有头像引用但云头像 Store 未配置，拒绝不完整启动。");
    if (
      privatePostgres &&
      !cloudStore &&
      !existsSync(join(readerRoot, "manifest.sqlite")) &&
      readerHasBooks
    )
      throw new Error(
        "阅读器 PostgreSQL 私库已有书籍，但本节点缺少原件 Store；拒绝创建空 Store 遮盖书籍。",
      );
    const studioAuthority = platformScriptStudioAuthority(
      platform,
      instanceIds.scriptStudio,
      serviceProvider("scriptStudio"),
      { objects, instanceId: instanceIds.objects },
      {
        async assertInputActive(inputId) {
          if (!activeAgent)
            throw new Error("剧本执行未连接 Runtime，不能继续读取或提交结果。");
          await activeAgent.runtime.assertPlatformInputActive(inputId);
        },
      },
    );
    const readerStoreOptions = {
      root: readerRoot,
      storeId: readerOriginalStoreId,
      authorizer: {
        async authorize(
          credential: string,
          operation: StoreAuthorizationRequest,
        ) {
          const actor = await verifier.resolveActor({ credential });
          if (
            !actor ||
            actor.tenantId !== tenantId ||
            !/^book_[a-f0-9]{40}$/.test(operation.artifactId) ||
            operation.storeId !== readerOriginalStoreId
          )
            throw new Error("阅读器原件 Store 未获授权。");
          await platform.authorizePersonalApplicationAtRoute(
            { credential },
            instanceIds.reader,
            "morphz.reader",
            serviceProvider("reader")(),
          );
          return { tenantId: actor.tenantId, principalId: actor.principalId };
        },
      },
      maxBytes: 32 * 1024 * 1024,
    };
    const [
      openedStudio,
      openedImages,
      openedAvatars,
      openedReaderOriginals,
    ] = await settleAll([
      (privatePostgres
        ? ScriptStudioStore.postgres({
            connectionString: privatePostgres.connectionStrings.scriptStudio,
            schema: privatePostgres.schemas.scriptStudio,
            authority: studioAuthority,
          })
        : ScriptStudioStore.sqlite(
            join(directory, "script-studio.sqlite"),
            studioAuthority,
          )
      ).then((store) => {
        studio = store;
        return store;
      }),
      ImageService.open({
        root: imageRoot,
        tenantId,
        verifier,
        objects,
        authorizeProvider: async (actor) => {
          await platform.authorizePersonalApplicationAtRoute(
            actor,
            instanceIds.objects,
            "morphz.objects",
            serviceProvider("objects")(),
          );
        },
        ...(cloudStore
          ? {
              cloud: {
                connectionString: cloudStore.connectionString,
                schema: cloudStore.schemas.images,
                bytes: cloudBytes("images"),
                ...(cloudStore.s3Client ? { s3Client: cloudStore.s3Client } : {}),
              },
            }
          : {}),
      }).then((service) => {
        images = service;
        return service;
      }),
      (!cloudStore || cloudStore.schemas.avatars
        ? ProfileAvatarService.open({
            root: avatarRoot,
            tenantId,
            platform,
            verifier,
            ...(cloudStore
              ? {
                  cloud: {
                    connectionString: cloudStore.connectionString,
                    schema: cloudStore.schemas.avatars!,
                    bytes: cloudBytes("avatars"),
                    ...(cloudStore.s3Client
                      ? { s3Client: cloudStore.s3Client }
                      : {}),
                  },
                }
              : {}),
          })
        : Promise.resolve(undefined)
      ).then((service) => {
        avatars = service;
        return service;
      }),
      (cloudStore
        ? ManagedArtifactStore.cloud({
            ...readerStoreOptions,
            connectionString: cloudStore.connectionString,
            schema: cloudStore.schemas.reader,
            bytes: cloudBytes("reader"),
            ...(cloudStore.s3Client ? { s3Client: cloudStore.s3Client } : {}),
          })
        : ManagedArtifactStore.sqlite(readerStoreOptions)
      ).then((store) => {
        readerOriginals = store;
        return store;
      }),
    ]);
    studio = openedStudio;
    images = openedImages;
    avatars = openedAvatars;
    readerOriginals = openedReaderOriginals;
    const [avatarsCommitted, imagesCommitted, readerCommitted] = await Promise.all([
      avatarReferences && avatars ? avatars.hasCommittedVersions() : Promise.resolve(true),
      cloudStore && objectsHasImages ? images.hasCommittedVersions() : Promise.resolve(true),
      cloudStore && readerHasBooks ? readerOriginals.hasCommittedVersions() : Promise.resolve(true),
    ]);
    if (!avatarsCommitted)
      throw new Error(
        "已保存头像引用但头像 Store 缺少已提交原件，拒绝不完整启动。",
      );
    if (!imagesCommitted)
      throw new Error("Objects 已有图片版本，但云 Store 缺少图片原件。");
    if (!readerCommitted)
      throw new Error("Reader 已有书籍，但云 Store 缺少阅读原件。");
    const readerAuthority = platformReaderAuthority({
      platform,
      objects,
      objectsInstanceId: instanceIds.objects,
      readerInstanceId: instanceIds.reader,
      objectsProvider: serviceProvider("objects"),
      readerProvider: serviceProvider("reader"),
      originalStore: readerOriginals,
      originalStoreId: readerOriginalStoreId,
      verifier,
    });
    reader = privatePostgres
      ? await ReaderStore.postgres(
          {
            connectionString: privatePostgres.connectionStrings.reader,
            schema: privatePostgres.schemas.reader,
          },
          readerAuthority,
        )
      : await ReaderStore.sqlite(
          join(directory, "reader.sqlite"),
          readerAuthority,
        );
    if (!privatePostgres)
      sealEmbeddedApplicationInstances(directory, tenantId, instanceIds);
    registeredRoutes = {
      terminal: `runtime:${instanceIds.terminal}`,
      writing: `objects:${instanceIds.writing}`,
      objects: privateBindings
        ? `postgres:${instanceIds.objects}:${privateBindings.objects}`
        : `embedded:${instanceIds.objects}`,
      scriptStudio: privateBindings
        ? `postgres:${instanceIds.scriptStudio}:${privateBindings.scriptStudio}`
        : `embedded:${instanceIds.scriptStudio}`,
      reader: privateBindings
        ? `postgres:${instanceIds.reader}:${privateBindings.reader}`
        : `embedded:${instanceIds.reader}`,
      browser: privateBindings
        ? `postgres:${instanceIds.browser}:${privateBindings.browser}`
        : `embedded:${instanceIds.browser}`,
    };
    // Installation identifies the app type within a tenant; an instance
    // identifies one private data authority. A tenant may have more than one
    // instance of the same app, so installation IDs must not derive from the
    // private database's instance ID.
    await platform.registerApplications(tenantId, [
      {
        appId: "morphz.objects",
        installationId: "install_morphz_objects",
        instanceId: instanceIds.objects,
        routeKind: "service",
        routeRef: registeredRoutes.objects,
      },
      {
        appId: "morphz.script-studio",
        installationId: "install_morphz_script_studio",
        instanceId: instanceIds.scriptStudio,
        routeKind: "service",
        routeRef: registeredRoutes.scriptStudio,
      },
      {
        appId: "morphz.reader",
        installationId: "install_morphz_reader",
        instanceId: instanceIds.reader,
        routeKind: "service",
        routeRef: registeredRoutes.reader,
      },
      {
        appId: "morphz.browser",
        installationId: "install_morphz_browser",
        instanceId: instanceIds.browser,
        routeKind: "service",
        routeRef: registeredRoutes.browser,
      },
      // Terminal originals are Runtime resources, not another private content
      // database. This stable instance supplies only the builtin view route.
      {
        appId: "morphz.terminal",
        installationId: "install_morphz_terminal",
        instanceId: instanceIds.terminal,
        routeKind: "service",
        routeRef: `runtime:${instanceIds.terminal}`,
      },
      // Writing originals live in morphz.objects as documents, not another private
      // database. This stable instance supplies the builtin view and project link route.
      {
        appId: "morphz.writing",
        installationId: "install_morphz_writing",
        instanceId: instanceIds.writing,
        routeKind: "service",
        routeRef: `objects:${instanceIds.writing}`,
      },
    ]);
    await recoverEmbeddedDirectory({
      tenantId,
      platform,
      objects,
      objectsInstanceId: instanceIds.objects,
      studio,
      studioInstanceId: instanceIds.scriptStudio,
      reader,
      readerInstanceId: instanceIds.reader,
    });
    await identity?.reconcileCurrentMemberships();
    const metadataBackfillAbort = new AbortController();
    const metadataBackfillTask = new Promise<void>((resolve) => {
      if (metadataBackfillAbort.signal.aborted) {
        resolve();
        return;
      }
      const onAbort = () => {
        clearTimeout(delayTimer);
        resolve();
      };
      const delayTimer = setTimeout(() => {
        metadataBackfillAbort.signal.removeEventListener("abort", onAbort);
        if (!objects || !reader) {
          resolve();
          return;
        }
        void backfillHistoricalContentMetadata({
          tenantId,
          platform,
          objects,
          reader,
          signal: metadataBackfillAbort.signal,
        })
          .catch(() => undefined)
          .finally(resolve);
      }, 15_000);
      delayTimer.unref?.();
      metadataBackfillAbort.signal.addEventListener("abort", onAbort, {
        once: true,
      });
    });
    const contentObjects = objects;
    const contentStudio = studio;
    const contentBrowser = browser;
    const contentReader = reader;
    const contentReaderOriginals = readerOriginals;
    const contentMessageAttachments = messageAttachments;
    const contentImages = images;
    const contentAvatars = avatars;
    const profiles = new ProfileService(
      () => activeAgent?.runtime,
      platform,
      contentAvatars,
      identity ? (access) => identity.displayName(access) : undefined,
    );
    const service = new BrowserBookmarkService(platform, contentBrowser);
    const work = new PlatformWorkService(
      platform,
      options.retirementInputCoverage ??
        (options.platform?.kind === "postgres"
          ? "cross-host-unverified"
          : "single-host"),
      async (actor, source) => {
        if (
          source.appId === "morphz.objects" &&
          source.instanceId === instanceIds.objects
        )
          return (
            await contentObjects.readObjectHead({
              credential: actor.credential,
              objectId: source.objectId,
            })
          ).versionRef;
        if (
          source.appId === "morphz.script-studio" &&
          source.instanceId === instanceIds.scriptStudio
        )
          return (
            await contentStudio.readProductionHead({
              credential: actor.credential,
              productionId: source.objectId,
            })
          ).versionRef;
        if (
          source.appId === "morphz.reader" &&
          source.instanceId === instanceIds.reader
        )
          return (
            await contentReader.readBookHead({
              credential: actor.credential,
              bookId: source.objectId,
            })
          ).versionRef;
        throw new PlatformStorageError(
          "invalid",
          "关注来源的应用尚未提供受权版本读取。",
        );
      },
    );
    const reading = new ReaderService(
      platform,
      contentObjects,
      contentReader,
      instanceIds.objects,
      instanceIds.reader,
      serviceProvider("objects"),
      serviceProvider("reader"),
      contentReaderOriginals,
      readerOriginalStoreId,
    );
    const notifications = new Notifications(platform, human);
    const webSearch = new WebSearch(
      platform,
      new WebSearchCredentials(
        options.platform?.kind === "postgres" ? undefined : directory,
        options.searchCredentialsKey,
      ),
    );
    cognitiveHost = createCognitiveAppHost({
      tenantId,
      platform,
      viewPlatform: platform,
      ...(uiPackages ? { uiPackages } : {}),
      ...(options.cognitiveApps ? { config: options.cognitiveApps } : {}),
    });
    cognitiveHost.start();
    const bundledPackages = loadBundledCognitiveAppPackages(
      options.bundledCognitiveApps,
    );
    const readerBundle = bundledPackages.find(
      (pkg) => pkg.parsedManifest.id === "io.morphz.reader",
    );
    if (
      readerBundle?.nativeV11Definition &&
      appBlobs &&
      cognitiveHost.managedBindings
    ) {
      readerSdkApp = await createReaderSdkAppServer({
        manifest: readerBundle.nativeV11Definition,
        tenantId,
        dbPath: join(directory, "reader-sdk-app.sqlite"),
        legacyReaderDbPath: join(directory, "reader.sqlite"),
        readOwnedBlobBytes: async ({ principalId, actantId, blobId }) =>
          human.withSession(
            { principalId, actantId },
            () => {},
            (actor) =>
              appBlobs!.readOwnedBlobBytes(actor, {
                appId: "io.morphz.reader",
                blobId,
              }),
          ),
        deleteOwnedBlob: async ({ principalId, actantId, blobId }) => {
          await human.withSession(
            { principalId, actantId },
            () => {},
            (actor) =>
              appBlobs!.deleteBlob(actor, {
                appId: "io.morphz.reader",
                blobId,
              }),
          );
        },
      });
      cognitiveHost.managedBindings.registerInProcess({
        tenantId,
        appId: "io.morphz.reader",
        serviceId: "io.morphz.reader",
        dataAuthorityId: "io.morphz.reader",
        handler: readerSdkApp,
      });
    }
    const bundledProvisioner = bundledPackages.length
      ? createBundledCognitiveAppProvisioner({
          tenantId,
          platform,
          cognitiveAppsService: cognitiveHost.service,
          ...(uiPackages ? { uiPackages } : {}),
          ...(cognitiveHost.managedBindings
            ? { managedBindings: cognitiveHost.managedBindings }
            : {}),
          packages: bundledPackages,
        })
      : undefined;
    if (bundledProvisioner && !identity) {
      await human.withSession(
        localAccess,
        () => {},
        (actor) =>
          bundledProvisioner.ensureForActor(actor, localAccess.principalId),
      );
    }
    const channelSupervisor = new ChannelGatewaySupervisor({
      dataDir: join(directory, "morphlink"),
      binaryPath: options.channels?.binaryPath,
      resourcesPath: options.channels?.resourcesPath,
      externalEndpoint: options.channels?.externalEndpoint,
      shouldStayRunning: () =>
        activeAgent?.channels.shouldStayRunning() ?? false,
      onReady: () => {
        void activeAgent?.channels.handleSupervisorReady();
      },
    });
    return {
      cognitiveApps: {
        authority: human,
        service: cognitiveHost.service,
        views: cognitiveHost.views,
        managedBindings: cognitiveHost.managedBindings,
        ...(appBlobs ? { blobs: appBlobs } : {}),
        ...(bundledProvisioner
          ? { ensureBundledForActor: bundledProvisioner.ensureForActor }
          : {}),
      },
      workspaceChanges: (() => {
        const platformSource = platform.changeSource();
        const objectsSource = contentObjects.changeSource();
        const browserSource = contentBrowser.changeSource();
        const readerSource = contentReader.changeSource();
        const studioSource = contentStudio.changeSource();
        const sourceDomains = new Map<string, WorkspaceChangeDomain>([
          [platformSource.identity, "platform"],
          [objectsSource.identity, "objects"],
          [browserSource.identity, "bookmarks"],
          [readerSource.identity, "reader"],
          [studioSource.identity, "script-studio"],
        ]);
        type CachedObserverDomains = {
          agentId: string | null;
          platformResult: Awaited<ReturnType<typeof platform.workspaceChangeVersion>>;
          refsKey: string;
          objectsVersion: string;
          scriptStudioVersion: string;
          readerVersion: string;
          bookmarksVersion: string;
          profileRuntimeVersion: string;
        };
        const observerCache = new WeakMap<AccessContext, CachedObserverDomains>();
        return {
          sources: [
            platformSource,
            objectsSource,
            browserSource,
            readerSource,
            studioSource,
          ],
          sourceDomains,
          async readVersion(
            access: AccessContext,
            assertActive: () => void,
            dirtySources?: ReadonlySet<WorkspaceChangeDomain>,
          ) {
            return human.withSession(access, assertActive, async (actor) => {
              const previous = observerCache.get(access);
              const full = !dirtySources || !previous;
              const platformDirty = full || dirtySources.has("platform");
              const before = platformDirty
                ? await platform.workspaceChangeVersion(actor, {
                    cachedAgentId: full ? undefined : previous?.agentId,
                  })
                : previous.platformResult;
              const readable = async <T>(read: () => Promise<T>): Promise<T | "unavailable"> => {
                try {
                  return await read();
                } catch {
                  assertActive();
                  return "unavailable";
                }
              };
              const refsKey = createHash("sha256")
                .update(JSON.stringify(before.contentRefs))
                .digest("hex");
              const accessUnchanged =
                Boolean(previous) &&
                previous!.platformResult.accessVersion === before.accessVersion;
              const refsUnchanged =
                accessUnchanged && previous!.refsKey === refsKey;
              const objectIds = before.contentRefs
                .filter((r) => r.appId === "morphz.objects")
                .map((r) => r.objectId);
              const scriptIds = before.contentRefs
                .filter((r) => r.appId === "morphz.script-studio")
                .map((r) => r.objectId);
              const readerRefs = before.contentRefs;
              const readObjects =
                full || !refsUnchanged || dirtySources.has("objects");
              const readStudio =
                full || !refsUnchanged || dirtySources.has("script-studio");
              const readReader =
                full || !refsUnchanged || dirtySources.has("reader");
              const readBookmarks =
                full || !accessUnchanged || dirtySources.has("bookmarks");
              const readProfileRuntime = full || dirtySources.has("runtime");
              const [
                objectsVersion,
                scriptStudioVersion,
                readerVersion,
                bookmarksVersion,
                profileRuntimeVersion,
              ] = await Promise.all([
                readObjects
                  ? readable(() =>
                      contentObjects.workspaceChangeBatchVersion({
                        tenantId: before.tenantId,
                        objectIds,
                      }),
                    )
                  : Promise.resolve(previous!.objectsVersion),
                readStudio
                  ? readable(() =>
                      contentStudio.workspaceChangeBatchVersion({
                        tenantId: before.tenantId,
                        productionIds: scriptIds,
                      }),
                    )
                  : Promise.resolve(previous!.scriptStudioVersion),
                readReader
                  ? readable(() =>
                      contentReader.workspaceChangeBatchVersion({
                        tenantId: before.tenantId,
                        principalId: before.principalId,
                        refs: readerRefs,
                      }),
                    )
                  : Promise.resolve(previous!.readerVersion),
                readBookmarks
                  ? readable(() =>
                      contentBrowser.workspaceChangeSummary({
                        tenantId: before.tenantId,
                        ownerPrincipalId: before.principalId,
                      }),
                    )
                  : Promise.resolve(previous!.bookmarksVersion),
                readProfileRuntime
                  ? readable(async () => {
                      const snapshot = await profiles.readChangeMetadata(
                        actor,
                        assertActive,
                      );
                      return JSON.stringify([
                        snapshot.human.revision,
                        snapshot.human.available,
                        snapshot.agent.id,
                        snapshot.agent.revision,
                        snapshot.agent.available,
                      ]);
                    })
                  : Promise.resolve(previous!.profileRuntimeVersion),
              ]);
              assertActive();
              // In Team mode, verify platform access revision once at end so
              // an in-flight revoke cannot publish stale metadata.
              const after = identity
                ? await platform.workspaceChangeVersion(actor, {
                    cachedAgentId: before.agentId,
                  })
                : before;
              assertActive();
              const intact = before.accessVersion === after.accessVersion;
              const finalObjects = intact ? String(objectsVersion) : "revoked";
              const finalStudio = intact ? String(scriptStudioVersion) : "revoked";
              const finalReader = intact ? String(readerVersion) : "revoked";
              const finalBookmarks = intact ? String(bookmarksVersion) : "revoked";
              const finalProfileRuntime = intact
                ? String(profileRuntimeVersion)
                : "revoked";
              const domainVersions: Record<WorkspaceChangeDomain, string> = {
                platform: after.domainVersions.platform,
                notifications: after.domainVersions.notifications,
                profile: createHash("sha256")
                  .update(
                    JSON.stringify([
                      after.domainVersions.profile,
                      finalProfileRuntime,
                    ]),
                  )
                  .digest("hex"),
                objects: finalObjects,
                "script-studio": finalStudio,
                reader: finalReader,
                bookmarks: finalBookmarks,
                channels: after.domainVersions.channels ?? "",
                runtime: "",
                ocr: "",
                "composer-preferences": "",
                "local-documents": "",
              };
              if (intact) {
                observerCache.set(access, {
                  agentId: after.agentId ?? null,
                  platformResult: after,
                  refsKey,
                  objectsVersion: finalObjects,
                  scriptStudioVersion: finalStudio,
                  readerVersion: finalReader,
                  bookmarksVersion: finalBookmarks,
                  profileRuntimeVersion: finalProfileRuntime,
                });
              } else {
                observerCache.delete(access);
              }
              return {
                version: createHash("sha256")
                  .update(
                    JSON.stringify({
                      platform: after.version,
                      ...(intact
                        ? {
                            objects: finalObjects,
                            scriptStudio: finalStudio,
                            reader: finalReader,
                            bookmarks: finalBookmarks,
                            profileRuntime: finalProfileRuntime,
                          }
                        : {}),
                    }),
                  )
                  .digest("hex"),
                accessVersion: after.accessVersion,
                projectIds: after.projectIds,
                domainVersions,
              };
            });
          },
          async readAccessVersion(
            access: AccessContext,
            assertActive: () => void,
          ) {
            return human.withSession(access, assertActive, async (actor) => {
              const current = await platform.runtimeStatusAccessRevision(actor);
              assertActive();
              return current;
            });
          },
        };
      })(),
      work: {
        authority: human,
        service: work,
        authenticateApiToken: (plaintext: string) =>
          platform.authenticateApiToken(tenantId, plaintext),
        getActiveCollaboratorByPrincipal: (principalId: string) =>
          platform.getActiveCollaboratorByPrincipal(tenantId, principalId),
      },
      content: {
        authority: human,
        platform,
        objects: contentObjects,
        studio: contentStudio,
        images: contentImages,
        provider: serviceProvider("objects"),
        instanceIds,
      },
      browser: { authority: human, service },
      reader: { authority: human, service: reading },
      messageAttachments: {
        authority: human,
        service: contentMessageAttachments,
      },
      images: { authority: human, service: contentImages },
      profiles: { authority: human, service: profiles },
      uiPackages: uiPackages
        ? { authority: human, service: uiPackages }
        : undefined,
      notifications,
      webSearch: { authority: human, service: webSearch },
      channels: {
        catalog: async () => {
          if (activeAgent?.channels) return activeAgent.channels.catalog();
          const availability = channelSupervisor.availability();
          return {
            available: availability.available,
            ...(availability.available
              ? {}
              : { unavailableReason: availability.reason }),
            channels: [...STATIC_CHANNEL_CATALOG],
          };
        },
        listAccounts: (
          access: AccessContext,
          raw: unknown,
          assertActive: () => void,
        ) => {
          if (activeAgent?.channels)
            return activeAgent.channels.listAccounts(access, raw, assertActive);
          const req = channelAccountsListRequestSchema.parse(raw ?? {});
          return human.withSession(access, assertActive, (actor) =>
            platform.listChannelAccounts(actor, {
              limit: req.limit,
              ...(req.afterUpdatedAt && req.afterAccountId
                ? {
                    after: {
                      updatedAt: req.afterUpdatedAt,
                      accountId: req.afterAccountId,
                    },
                  }
                : {}),
            }),
          );
        },
        getAccount: (
          access: AccessContext,
          raw: unknown,
          assertActive: () => void,
        ) => {
          if (activeAgent?.channels)
            return activeAgent.channels.getAccount(access, raw, assertActive);
          const req = channelAccountGetRequestSchema.parse(raw);
          return human.withSession(access, assertActive, (actor) =>
            platform.getChannelAccount(actor, req),
          );
        },
        listDeliveries: (
          access: AccessContext,
          raw: unknown,
          assertActive: () => void,
        ) => {
          if (activeAgent?.channels)
            return activeAgent.channels.listDeliveries(access, raw, assertActive);
          const req = channelDeliveriesListRequestSchema.parse(raw);
          return human.withSession(access, assertActive, (actor) =>
            platform.listChannelDeliveries(actor, {
              accountId: req.accountId,
              runtimeInputId: req.runtimeInputId,
              limit: req.limit,
              ...(req.afterCreatedAt && req.afterDeliveryId
                ? {
                    after: {
                      createdAt: req.afterCreatedAt,
                      deliveryId: req.afterDeliveryId,
                    },
                  }
                : {}),
            }),
          );
        },
        updateAccount: (
          access: AccessContext,
          raw: unknown,
          assertActive: () => void,
        ) => {
          if (!activeAgent?.channels)
            throw new ApplicationUnavailable(
              "智能体运行服务尚未连接，无法修改消息通道。",
            );
          return activeAgent.channels.updateAccount(access, raw, assertActive);
        },
        deleteAccount: (
          access: AccessContext,
          raw: unknown,
          assertActive: () => void,
        ) => {
          if (!activeAgent?.channels)
            throw new ApplicationUnavailable(
              "智能体运行服务尚未连接，无法删除消息通道。",
            );
          return activeAgent.channels.deleteAccount(access, raw, assertActive);
        },
        claimManual: (
          access: AccessContext,
          raw: unknown,
          assertActive: () => void,
        ) => {
          if (!activeAgent?.channels)
            throw new ApplicationUnavailable(
              "智能体运行服务尚未连接，无法绑定通道。",
            );
          return activeAgent.channels.claimManual(access, raw, assertActive);
        },
        regenerateClaimCode: (
          access: AccessContext,
          raw: unknown,
          assertActive: () => void,
        ) => {
          if (!activeAgent?.channels)
            throw new ApplicationUnavailable(
              "智能体运行服务尚未连接，无法刷新认领码。",
            );
          return activeAgent.channels.regenerateClaimCode(
            access,
            raw,
            assertActive,
          );
        },
        startSharedInviteeWechatLogin: (
          access: AccessContext,
          memberId: string,
          assertActive: () => void,
        ) => {
          if (!activeAgent?.channels)
            throw new ApplicationUnavailable(
              "智能体运行服务尚未连接，无法启动微信扫码绑定。",
            );
          return activeAgent.channels.startSharedInviteeWechatLogin(
            access,
            memberId,
            assertActive,
          );
        },
        getSharedInviteeWechatLogin: (
          access: AccessContext,
          loginId: string,
          assertActive: () => void,
        ) => {
          if (!activeAgent?.channels)
            throw new ApplicationUnavailable(
              "智能体运行服务尚未连接，无法查询微信扫码状态。",
            );
          return activeAgent.channels.getSharedInviteeWechatLogin(
            access,
            loginId,
            assertActive,
          );
        },
        getSharedInviteeLoginSnapshot: (
          ownerPrincipalId: string,
          loginId: string,
        ) => {
          return (
            activeAgent?.channels?.getSharedInviteeLoginSnapshot(
              ownerPrincipalId,
              loginId,
            ) ?? null
          );
        },
        submitSharedInviteeWechatVerifyCode: (
          access: AccessContext,
          loginId: string,
          code: string,
          assertActive: () => void,
        ) => {
          if (!activeAgent?.channels)
            throw new ApplicationUnavailable(
              "智能体运行服务尚未连接，无法提交微信验证码。",
            );
          return activeAgent.channels.submitSharedInviteeWechatVerifyCode(
            access,
            loginId,
            code,
            assertActive,
          );
        },
        cancelSharedInviteeWechatLogin: (
          access: AccessContext,
          loginId: string,
          assertActive: () => void,
        ) => {
          if (!activeAgent?.channels)
            throw new ApplicationUnavailable(
              "智能体运行服务尚未连接，无法取消微信扫码。",
            );
          return activeAgent.channels.cancelSharedInviteeWechatLogin(
            access,
            loginId,
            assertActive,
          );
        },
        stopSharedAccounts: async (
          accounts: ReadonlyArray<{
            accountId: string;
            channel: import("../../core/src/channels.js").ChannelKind;
            externalAccountId: string;
          }>,
        ) => {
          if (activeAgent?.channels) {
            await activeAgent.channels.stopSharedAccounts(accounts);
          }
        },
        startLogin: (
          access: AccessContext,
          raw: unknown,
          assertActive: () => void,
        ) => {
          if (!activeAgent?.channels)
            throw new ApplicationUnavailable(
              "智能体运行服务尚未连接，无法登录消息通道。",
            );
          return activeAgent.channels.startLogin(access, raw, assertActive);
        },
        getLogin: (
          access: AccessContext,
          raw: unknown,
          assertActive: () => void,
        ) => {
          if (!activeAgent?.channels)
            throw new ApplicationUnavailable(
              "智能体运行服务尚未连接，无法查询通道登录状态。",
            );
          return activeAgent.channels.getLogin(access, raw, assertActive);
        },
        submitVerifyCode: (
          access: AccessContext,
          raw: unknown,
          assertActive: () => void,
        ) => {
          if (!activeAgent?.channels)
            throw new ApplicationUnavailable(
              "智能体运行服务尚未连接，无法提交验证码。",
            );
          return activeAgent.channels.submitVerifyCode(
            access,
            raw,
            assertActive,
          );
        },
        cancelLogin: (
          access: AccessContext,
          raw: unknown,
          assertActive: () => void,
        ) => {
          if (!activeAgent?.channels)
            throw new ApplicationUnavailable(
              "智能体运行服务尚未连接，无法取消登录。",
            );
          return activeAgent.channels.cancelLogin(access, raw, assertActive);
        },
        retryDelivery: (
          access: AccessContext,
          raw: unknown,
          assertActive: () => void,
        ) => {
          if (!activeAgent?.channels)
            throw new ApplicationUnavailable(
              "智能体运行服务尚未连接，无法重推消息。",
            );
          return activeAgent.channels.retryDelivery(access, raw, assertActive);
        },
        observeEvents: (
          access: AccessContext,
          scope: { loginId?: string },
          emit: (
            event: import("../../core/src/channels.js").ChannelLiveEvent,
          ) => void,
          onClose: () => void,
          signal?: AbortSignal,
        ) => {
          if (activeAgent?.channels)
            return activeAgent.channels.observeEvents(
              access,
              scope,
              emit,
              onClose,
              signal,
            );
          emit({ type: "connected" });
          const close = () => onClose();
          signal?.addEventListener("abort", close, { once: true });
          return () => signal?.removeEventListener("abort", close);
        },
        activeChannelCount: () => activeAgent?.channels?.activeChannelCount() ?? 0,
      },
      taskRuns(runtime?: RuntimeBridge) {
        return {
          authority: human,
          store: platform,
          runtimeStatus: runtime?.taskRunStatusReader(),
        };
      },
      setComposerPreferencesNotifier(
        notifier: ((principalId: string) => void) | undefined,
      ) {
        notifyComposerPreferences = notifier;
      },
      bindRuntime(runtime: RuntimeBridge, localFiles?: LocalFiles) {
        work.bindRetirementRuntime(runtime);
        runtime.bindMessageAttachments(contentMessageAttachments);
        void platform
          .listIsolatedProjectIds(tenantId)
          .then((ids) => {
            if (ids.length)
              runtime.syncProjectContextModes(
                ids.map((id) => [id, "isolated"] as const),
              );
          })
          .catch(() => {});
        runtime.bindSessionTitleResolver((targets) =>
          platform.resolveSessionDisplayTitles(tenantId, targets),
        );
        runtime.setSharedMemberResolver?.({
          byPrincipal: (principalId) =>
            platform.findSharedMemberByPrincipalInternal(tenantId, principalId),
          byConversation: (conversationId) =>
            platform.findSharedMemberByConversationInternal(
              tenantId,
              conversationId,
            ),
          byRuntimePrincipal: (runtimePrincipalId) =>
            platform.findSharedMemberByPrincipalInternal(
              tenantId,
              runtimePrincipalId,
            ),
          ownerSharedContextProjectId: async (ownerPrincipalId) => {
            const ownerAccess = identity
              ? identity.resolveHumanPrincipal(ownerPrincipalId)
              : ownerPrincipalId === localAccess.principalId
                ? localAccess
                : null;
            if (!ownerAccess) return null;
            try {
              const spaces = await human.withSession(
                ownerAccess,
                () => {},
                (actor) => platform.ensurePersonalSpaces(actor),
              );
              return spaces.deskId;
            } catch {
              return null;
            }
          },
        });
        runtime.setCollaboratorResolver?.({
          byPrincipal: (principalId) =>
            platform.getActiveCollaboratorByPrincipal(tenantId, principalId),
          byConversation: (conversationId) =>
            platform.getActiveCollaboratorByConversation(tenantId, conversationId),
          byRuntimePrincipal: async (runtimePrincipalId) => {
            const all = await platform.listActiveCollaboratorsForTenant(tenantId);
            return (
              all.find((c) => runtime.principalId(c.principalId) === runtimePrincipalId) ??
              null
            );
          },
        });
        runtime.bindPlatformInputAuthority(async (source) => {
          const isSharedMember = source.author.principalId.startsWith("shmem_");
          if (isSharedMember) {
            const member = await platform.findSharedMemberByPrincipalInternal(
              tenantId,
              source.author.principalId,
            );
            if (!member || member.status !== "active") {
              throw new PlatformStorageError(
                "forbidden",
                "共享成员访问已暂停或已撤销。",
              );
            }
          } else if (!(await humanIsCurrent(source.author)))
            throw new PlatformStorageError(
              "forbidden",
              "消息发起者身份已失效，未发送。",
            );
          const authorGrant = source.author.principalId.startsWith("collab_")
            ? await platform.getActiveCollaboratorByPrincipal(
                tenantId,
                source.author.principalId,
              )
            : null;
          if (source.author.principalId.startsWith("collab_") && !authorGrant)
            throw new PlatformStorageError(
              "forbidden",
              "协作者身份已失效，未发送。",
            );
          const route = await human.withSession(
            source.author,
            () => {},
            async (actor) => {
              const route =
                source.firstInputId && source.phase === "prepare"
                  ? platform.authorizeConversationStart(actor, {
                      projectId: source.projectId,
                      conversationId: source.conversationId,
                      targetActantId: source.targetActantId,
                      firstInputId: source.firstInputId,
                    })
                  : platform.authorizeMessageRoute(actor, {
                      projectId: source.projectId,
                      conversationId: source.conversationId,
                      targetActantId: source.targetActantId,
                      ...(source.firstInputId
                        ? { firstInputId: source.firstInputId }
                        : {}),
                    });
              const authorized = await route;
              if (
                !coherentCognitiveAppInput(source) ||
                !coherentCognitiveAppApplicationInput(source)
              )
                throw new PlatformStorageError(
                  "invalid",
                  "认知应用原件范围不完整，未发送。",
                );
              if (source.cognitiveApplication) {
                const target = await authorizeCognitiveAppInputTarget(
                  platform,
                  actor,
                  source.projectId,
                  source.cognitiveApplication,
                );
                if (
                  !source.application ||
                  source.application.id !== target.appId ||
                  source.application.version !== target.version ||
                  source.application.instanceId !== target.instanceId ||
                  JSON.stringify(source.application.harness) !==
                    JSON.stringify(target.definition.harness)
                )
                  throw new PlatformStorageError(
                    "conflict",
                    "消息应用与显式认知目标不一致。",
                  );
              }
              if (source.cognitiveObject) {
                const target = await authorizeCognitiveAppInputObject(
                  platform,
                  actor,
                  source.cognitiveObject,
                );
                if (
                  source.application &&
                  (source.application.id !== target.appId ||
                    source.application.version !== target.version ||
                    source.application.instanceId !== target.instanceId ||
                    JSON.stringify(source.application.harness) !==
                      JSON.stringify(target.definition.harness))
                )
                  throw new PlatformStorageError(
                    "conflict",
                    "消息应用与认知原件保存方不一致。",
                  );
              }
              if (source.application) {
                if (source.application.id === collaboratorsApplication.id) {
                  if (!source.application.collaborator?.id)
                    throw new PlatformStorageError(
                      "invalid",
                      "消息关联的协作者范围不完整。",
                    );
                  const collab = await platform.getCollaborator(
                    actor,
                    source.application.collaborator.id,
                  );
                  if (source.phase !== "receipt" && collab.status !== "active")
                    throw new PlatformStorageError(
                      "forbidden",
                      "关联的协作者已停用，未发送。",
                    );
                } else {
                  await platform.authorizeApplicationProject(
                    actor,
                    source.application.instanceId,
                    source.application.id,
                    source.projectId,
                  );
                }
              }
              if (
                !!source.artifactId !== !!source.artifactRevision ||
                (!source.artifactId && (source.selection || source.reading)) ||
                (source.artifactId && source.localFile)
              )
                throw new PlatformStorageError(
                  "invalid",
                  "消息关联的内容版本不完整。",
                );
              if (source.artifactId && source.artifactRevision) {
                let entry: Awaited<ReturnType<typeof platform.content>> | null =
                  null;
                try {
                  entry = await platform.content(actor, source.artifactId);
                } catch (error) {
                  if (
                    !(error instanceof PlatformStorageError) ||
                    error.code !== "not_found"
                  )
                    throw error;
                }
                if (!entry) {
                  if (source.reading)
                    throw new PlatformStorageError(
                      "invalid",
                      "事项不能作为阅读原件。",
                    );
                  const task = await platform.taskVersion(
                    actor,
                    source.artifactId,
                    source.artifactRevision,
                  );
                  if (
                    task.project_id !== source.projectId ||
                    (source.selection &&
                      !sourceContainsSelection(
                        `${task.title}\n${task.description}`,
                        source.selection,
                      ))
                  )
                    throw new PlatformStorageError(
                      "forbidden",
                      "事项版本不属于本次对话。",
                    );
                  return authorized;
                }
                if (
                  entry.project_id !== source.projectId ||
                  entry.availability !== "available"
                )
                  throw new PlatformStorageError(
                    "forbidden",
                    "内容不属于本次对话或已不可用。",
                  );
                if (
                  entry.app_id === "morphz.objects" &&
                  entry.instance_id === instanceIds.objects
                ) {
                  const version = await contentObjects.readObject({
                    credential: actor.credential,
                    objectId: entry.app_object_id,
                    revision: source.artifactRevision,
                  });
                  if (
                    version.contentId !== source.artifactId ||
                    version.revision !== source.artifactRevision
                  )
                    throw new PlatformStorageError(
                      "conflict",
                      "内容版本已变化，未发送。",
                    );
                  if (
                    source.selection &&
                    !source.reading &&
                    !sourceContainsSelection(
                      quotedText(version.content),
                      source.selection,
                    )
                  )
                    throw new PlatformStorageError(
                      "invalid",
                      "选中文字不属于这个内容版本。",
                    );
                } else if (
                  entry.app_id === "morphz.reader" &&
                  entry.instance_id === instanceIds.reader
                ) {
                  const book = await reading.bookOverview(
                    actor,
                    source.artifactId,
                    source.artifactRevision,
                  );
                  if (
                    book.bookId !== entry.app_object_id ||
                    book.revision !== source.artifactRevision
                  )
                    throw new PlatformStorageError(
                      "conflict",
                      "书籍版本已变化，未发送。",
                    );
                  if (source.selection && !source.reading)
                    throw new PlatformStorageError(
                      "invalid",
                      "请从阅读器重新选择原文。",
                    );
                } else
                  throw new PlatformStorageError(
                    "invalid",
                    "此应用内容尚未接入消息来源。",
                  );
                if (source.reading)
                  await reading.validateInputReference(
                    actor,
                    source.artifactId,
                    source.artifactRevision,
                    source.reading,
                    source.selection ?? "",
                  );
              }
              return authorized;
            },
            authorGrant ?? undefined,
          );
          if (
            source.phase !== "receipt" &&
            (source.localFile || source.directories?.length)
          ) {
            if (!localFiles)
              throw new PlatformStorageError(
                "invalid",
                "本机文件授权仅在持有原文件的桌面节点可用。",
              );
            if (source.localFile)
              localFiles.validate(
                source.localFile,
                source.projectId,
                source.author,
              );
            for (const directory of source.directories ?? [])
              localFiles.validateDirectory(
                directory,
                source.projectId,
                source.conversationId,
                source.author,
              );
          }
          if (route.contextMode)
            runtime.setProjectContextMode(source.projectId, route.contextMode);
          return route;
        }, localFiles);
        runtime.bindPlatformReadAuthority(async (scope, access) => {
          const readGrant = access.principalId.startsWith("collab_")
            ? await platform.getActiveCollaboratorByPrincipal(
                tenantId,
                access.principalId,
              )
            : null;
          if (access.principalId.startsWith("collab_") && !readGrant)
            throw new PlatformStorageError(
              "forbidden",
              "协作者身份已失效，不能读取对话。",
            );
          const grant = await human.withSession(
            access,
            () => {},
            (actor) => platform.authorizeConversationRead(actor, scope),
            readGrant ?? undefined,
          );
          if (grant.contextMode)
            runtime.setProjectContextMode(scope.projectId, grant.contextMode);
          // A linked channel can receive its first input without this composer.
          // Resolve the account only for a missing Session, never on ordinary reads.
          return {
            ...grant,
            channelAccount: async () => {
              const account = await platform.findActiveChannelAccountByConversationInternal(
                tenantId, scope.conversationId,
              );
              return account?.ownerPrincipalId === access.principalId &&
                account.projectId === scope.projectId ? account.accountId : undefined;
            },
          };
        });
        if (options.recoverHostedRuntimeSessions)
          runtime.bindPlatformSessionCandidates?.(async (access, projectIds) => {
            const rows = await human.withSession(
              access,
              () => {},
              (actor) =>
                platform.listRuntimeSessionCandidates(actor, {
                  projectIds,
                  limit: 40,
                }),
            );
            runtime.syncProjectContextModes(
              rows.map((row) => [row.projectId, row.contextMode] as const),
            );
            return rows;
          });
        const authority = agentFor(runtime);
        let channelOutboundBridge:
          | ReturnType<ChannelRouter["outboundAttachmentBridge"]>
          | undefined;
        runtime.bindPlatformAgentScope((route, allowDelegatedReader) =>
          authority.withInvocation(
            route,
            async (_actor, source, identity) => ({
              projectId: source.projectId,
              platform: true,
              platformSource: source.kind,
              ...(identity.collaborator ? { collaborator: true } : {}),
              ...(identity.sharedMember
                ? { sharedMember: identity.sharedMember }
                : {}),
              ...(source.inputId ? { inputId: source.inputId } : {}),
              ...(source.conversationId
                ? { conversationId: source.conversationId }
                : {}),
              ...(source.kind === "input" &&
              !identity.collaborator &&
              source.inputId
                ? {
                    checkChannelOutbound: () =>
                      source.conversationId && channelOutboundBridge
                        ? channelOutboundBridge
                            .resolveTarget({
                              tenantId: identity.tenantId,
                              principalId: identity.principalId,
                              actorActantId: identity.humanActantId,
                              projectId: source.projectId,
                              conversationId: source.conversationId,
                              inputId: source.inputId!,
                              ...(source.channelOrigin
                                ? { channelOrigin: source.channelOrigin }
                                : {}),
                            })
                            .then(
                              () => true,
                              () => false,
                            )
                        : Promise.resolve(false),
                  }
                : {}),
              ...(source.delegatedOriginContextId
                ? { delegatedReaderContextId: source.delegatedOriginContextId }
                : {}),
              access: {
                principalId: identity.principalId,
                actantId: identity.humanActantId,
              },
            }),
            allowDelegatedReader ? "reader" : undefined,
          ),
        );
        const dispatcher = new PlatformTaskRunDispatcher(
          platform,
          tenantId,
          runtime,
          async (admission) => {
            const access = {
              principalId: admission.principalId,
              actantId: admission.humanActantId,
            };
            if (!(await humanIsCurrent(access)))
              throw new PlatformStorageError(
                "forbidden",
                "事项发起者身份已失效，未投递执行。",
              );
            const project = await human.withSession(
              access,
              () => {},
              (actor) => platform.getProject(actor, admission.projectId),
            );
            runtime.setProjectContextMode(
              admission.projectId,
              project.context_mode === "isolated" ? "isolated" : "shared",
            );
            const agent = await remaining.resolveProjectAgent({ tenantId });
            if (
              project.archived_at ||
              project.deleted_at ||
              !agent ||
              !project.member_principal_ids.includes(agent.principalId)
            )
              throw new PlatformStorageError(
                "forbidden",
                "事项所属项目或 Agent 授权已变化，未投递执行。",
              );
            return access;
          },
          (admission, access) =>
            human.withSession(
              access,
              () => {},
              (actor) =>
                platform.prepareTaskRun(actor, admission.eventId, (ref) =>
                  runtime.taskRunStatusReader().inspect(ref, access),
                ),
            ),
          (error, eventId) => {
            console.warn(
              `Platform 事项执行 ${eventId ?? "队列"} 暂未确认：${error instanceof Error ? error.message : "未知错误"}`,
            );
          },
          Date.now,
          {
            inspectTaskSourceDestination: (admission, ref, access) =>
              runtime.inspectTaskSourceDestination(admission, ref, access),
            reconcileTaskSourceEvent: (event, access) =>
              runtime.reconcileTaskSourceEvent(event, access),
            deliverTaskSource: (event, admission, access) =>
              runtime.deliverTaskSource(event, admission, access),
            stopTaskSource: (event, access) =>
              runtime.stopTaskSource(event, access),
            prepare: (run, destination, access) =>
              human.withSession(
                access,
                () => {},
                (actor) =>
                  platform.prepareTaskSourceEvent(
                    actor,
                    run,
                    destination,
                    work.readWatchSource!,
                  ),
              ),
            check: (run, access) =>
              human.withSession(
                access,
                () => {},
                (actor) => platform.assertTaskSourceDelivery(actor, run),
              ),
            attempt: (run, event, access) =>
              human.withSession(
                access,
                () => {},
                (actor) =>
                  platform.markTaskSourceDeliveryAttempt(actor, run, event),
              ),
          },
          {
            sources: [
              contentObjects.changeSource(),
              contentBrowser.changeSource(),
              contentReader.changeSource(),
              contentStudio.changeSource(),
            ],
            observeRuntime: (listener) =>
              runtime.observeWorkspaceChanges(listener),
          },
        );
        const channels = new ChannelRouter({
          platform,
          tenantId,
          human,
          messageAttachments: contentMessageAttachments,
          runtime,
          supervisor: channelSupervisor,
          approvalChallenges: workspace,
          receiptTimeoutMs: options.channels?.receiptTimeoutMs,
          retryDelaysMs: options.channels?.retryDelaysMs,
          inboundMediaCoalesceMs: options.channels?.inboundMediaCoalesceMs,
          inboundMediaMaxWaitMs: options.channels?.inboundMediaMaxWaitMs,
          ownerApproval: !identity
            ? async (principalId) => {
                const settings = sharedComposerPreferencesSchema.safeParse(
                  workspace.serviceState(`composer-preferences:${principalId}`)
                    ?? defaultSharedComposerPreferences,
                );
                if (!settings.success) return;
                const { sync, values } = settings.data;
                if (sync.approval && values.approval !== undefined)
                  return values.approval;
                return readOwnerApproval
                  ? readOwnerApproval(tenantId, principalId)
                  : undefined;
              }
            : undefined,
          ownerDirectories:
            !identity && localFiles
              ? (access) => localFiles.principalDirectories(access)
              : undefined,
          updateOwnerApproval: !identity
            ? async (access, preset) => {
                const updated = await updateOwnerComposerApprovalPreference({
                  store: workspace,
                  principalId: access.principalId,
                  approval: preset,
                  notify: (principalId) =>
                    notifyComposerPreferences?.(principalId),
                  syncRuntime: async (approval) => {
                    await runtime
                      .syncPrincipalPolicy(access, approval)
                      .catch(() => {});
                  },
                });
                return {
                  revision: updated.revision,
                  approval: updated.approval,
                };
              }
            : undefined,
          resolveOwnerAccess: (principalId) =>
            identity
              ? identity.resolveHumanPrincipal(principalId)
              : principalId === localAccess.principalId
                ? localAccess
                : null,
          humanIsCurrent,
          onSharingChanged: () => {
            void platform.bumpChannelsNavigationInternal(tenantId).catch(() => {});
          },
          onError: (error, context) => {
            console.warn(
              `ChannelRouter ${context ?? "事件"} 异常：${error instanceof Error ? error.message : "未知错误"}`,
            );
          },
        });
        channelOutboundBridge = channels.outboundAttachmentBridge();
        activeAgent = {
          runtime,
          authority,
          resolveActor: authority.verifier(remaining).resolveActor,
          dispatcher,
          channels,
        };
        return { authority, service, dispatcher, channels };
      },
      async unbindRuntime(authority: RuntimePlatformAuthority) {
        if (activeAgent?.authority === authority) {
          await activeAgent.channels.stop();
          await activeAgent.dispatcher.stop();
          work.bindRetirementRuntime(undefined);
          activeAgent.runtime.bindPlatformInputAuthority(undefined);
          activeAgent.runtime.bindPlatformReadAuthority(undefined);
          activeAgent.runtime.bindPlatformSessionCandidates?.(undefined);
          activeAgent.runtime.bindPlatformAgentScope(undefined);
          activeAgent.runtime.bindMessageAttachments(undefined);
          activeAgent.runtime.bindSessionTitleResolver(undefined);
          activeAgent.runtime.setSharedMemberResolver?.(undefined);
          activeAgent.runtime.setCollaboratorResolver?.(undefined);
          activeAgent = undefined;
        }
      },
      async close() {
        metadataBackfillAbort.abort();
        await metadataBackfillTask;
        await cognitiveHost?.close();
        readerSdkApp?.close();
        await activeAgent?.channels.stop();
        await activeAgent?.dispatcher.stop();
        await channelSupervisor.stop();
        activeAgent = undefined;
        await contentBrowser.close();
        await contentReader.close();
        await contentReaderOriginals.close();
        await contentMessageAttachments.close();
        await contentImages.close();
        await contentAvatars?.close();
        await appBlobs?.close();
        await uiPackages?.close();
        await contentStudio.close();
        await contentObjects.close();
        await platform.close();
      },
    };
  } catch (error) {
    await cognitiveHost?.close();
    readerSdkApp?.close();
    await browser?.close();
    await reader?.close();
    await readerOriginals?.close();
    await messageAttachments?.close();
    await images?.close();
    await avatars?.close();
    await appBlobs?.close();
    await uiPackages?.close();
    await studio?.close();
    await objects?.close();
    await platform.close();
    throw error;
  }
}
