import { z } from "zod";
import {
  isMachineDirectory,
  type ExecutionFile,
} from "../../core/src/execution-files.js";
import { DomainError, type AccessContext } from "../../core/src/model.js";
import type { DirectoryGrant } from "../../core/src/local-files.js";

const receipt = z.object({
  id: z.string().regex(/^lease_write_[a-f0-9]{64}$/),
  revision: z.number().int().positive(),
  expires_at: z.iso.datetime({ offset: true }),
});
const paths = z.array(z.string().min(1).max(4096)).min(1).max(8);
export const directoryLeaseSchema = receipt.extend({ roots: paths });
const liveLease = receipt.extend({
  requested: z.object({ write_roots: paths }),
  status: z.enum(["active", "revoked"]),
});

type Delivery = {
  inputId: string;
  sessionId: string;
  rootId: string | null;
  request: Record<string, unknown>;
  platformSource?: {
    author: AccessContext;
    directories?: DirectoryGrant[];
  };
  taskDirectoryProofs?: string[];
  runtimePostAttempted?: boolean;
  // Undefined after an uncertain POST. Null once known not to be live.
  writeLease?: z.infer<typeof directoryLeaseSchema> | null;
};
type Call = (
  path: string,
  method: "GET" | "DELETE" | "PATCH",
  body: unknown,
  access: AccessContext,
) => Promise<unknown>;
export function selectedRoots(
  directories: DirectoryGrant[],
  taskRoots: string[] = [],
) {
  const roots = new Set(directories.map(({ path }) => path));
  for (const root of taskRoots) roots.add(root);
  if (roots.size > 8)
    throw new DomainError(
      "invalid",
      "本次读写的文件夹超过 8 个（含设置中的目录），请减少后再发送。",
    );
  return [...roots];
}

// Plain paths, including paths from history, are references only. A private
// proof accompanies each local folder in the exact order of the native drop.
export function droppedRoots(
  files: ExecutionFile[] | undefined,
  proofs: string[] | undefined,
) {
  if (!proofs) return [];
  const roots: string[] = [];
  for (const file of files ?? []) {
    if (file.kind !== "machine" || file.targetId !== "target-default")
      throw new DomainError("forbidden", "本机文件夹仅供本机执行节点读写。");
    if (isMachineDirectory(file)) roots.push(file.path.slice(0, -1));
  }
  if (roots.length !== proofs.length || new Set(roots).size !== roots.length)
    throw new DomainError("invalid", "文件夹与授权不一致，请重新拖入。");
  return roots;
}

export function requestRoots(request: Delivery["request"]) {
  const activation = request.activation as
    { write_roots?: unknown } | undefined;
  return activation?.write_roots === undefined
    ? []
    : paths.parse(activation.write_roots);
}

function fromRuntime(raw: unknown, original: string[], id?: string) {
  const row = liveLease.parse(raw);
  if (
    (id && row.id !== id) ||
    row.requested.write_roots.some((root) => !original.includes(root))
  )
    throw new DomainError("conflict", "目录权限回执与原请求不符。");
  return row.status === "active" && Date.parse(row.expires_at) > Date.now()
    ? { ...receipt.parse(row), roots: row.requested.write_roots }
    : null;
}

/** A reverse index of receipts in the existing durable outbox, never a
 * permission check. No history scan or periodic lease refresh on revoke. */
export class DirectoryLeases<T extends Delivery> {
  private readonly bySelection = new Map<string, Set<T>>();
  private readonly usedDrops = new Set<string>();
  private tail = Promise.resolve();

  // Called once per recovered or newly admitted outbox row. Claim the whole
  // batch synchronously; an idempotent retry uses the original row instead.
  claimDrops(item: T) {
    const proofs = item.taskDirectoryProofs;
    if (!proofs) return;
    if (proofs.some((proof) => this.usedDrops.has(proof)))
      throw new DomainError(
        "conflict",
        "这个文件夹已经随其他任务发送，请重新拖入。",
      );
    for (const proof of proofs) this.usedDrops.add(proof);
  }
  // Serialize only the final admission and removal, never tool execution,
  // uploads, or unrelated sends. A revoke cannot slip past an in-flight POST.
  async exclusive<R>(action: () => Promise<R>) {
    const before = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await before;
    try {
      return await action();
    } finally {
      release();
    }
  }
  index(item: T) {
    const selections = item.platformSource?.directories;
    if (!selections?.length) return;
    const active =
      item.writeLease === undefined
        ? item.runtimePostAttempted
          ? requestRoots(item.request)
          : []
        : item.writeLease && Date.parse(item.writeLease.expires_at) > Date.now()
          ? item.writeLease.roots
          : [];
    for (const { grantId, path } of selections) {
      const group = this.bySelection.get(grantId);
      if (active.includes(path)) {
        if (group) group.add(item);
        else this.bySelection.set(grantId, new Set([item]));
      } else if (group?.delete(item) && group.size === 0)
        this.bySelection.delete(grantId);
    }
  }
  accepted(item: T, raw: unknown) {
    const roots = requestRoots(item.request);
    if (!roots.length) return;
    const parsed = receipt.safeParse(raw);
    if (!parsed.success)
      throw new DomainError(
        "conflict",
        "未收到目录读写权限回执，请核对原消息。",
      );
    if (!item.writeLease || item.writeLease.revision < parsed.data.revision)
      item.writeLease = { ...parsed.data, roots };
    this.index(item);
  }
  async remove(
    id: string,
    access: AccessContext,
    call: Call,
    save: (item: T) => void,
  ) {
    for (const item of this.bySelection.get(id) ?? []) {
      const source = item.platformSource!;
      const selection = source.directories?.find((d) => d.grantId === id);
      if (
        !selection ||
        source.author.principalId !== access.principalId ||
        source.author.actantId !== access.actantId
      )
        throw new DomainError("forbidden", "无权更改此目录的读写权限。");
      const original = requestRoots(item.request);
      const refresh = async () => {
        const data = z
          .object({
            event: z.object({
              id: z.string(),
              payload: z.object({
                client_message_id: z.literal(item.inputId),
                session_id: z.literal(item.sessionId),
              }),
            }),
            write_lease: liveLease,
          })
          .parse(
            await call(
              "/api/sessions/" +
                encodeURIComponent(item.sessionId) +
                "/messages/by-client-id/" +
                encodeURIComponent(item.inputId) +
                "?include_write_lease=true",
              "GET",
              undefined,
              source.author,
            ),
          );
        if (item.rootId && item.rootId !== data.event.id)
          throw new DomainError("conflict", "原消息已变化。");
        return fromRuntime(data.write_lease, original, item.writeLease?.id);
      };
      let lease =
        item.writeLease === undefined ? await refresh() : item.writeLease;
      if (lease && Date.parse(lease.expires_at) <= Date.now()) lease = null;
      if (lease?.roots.includes(selection.path)) {
        const remaining = lease.roots.filter((p) => p !== selection.path);
        const endpoint =
          "/api/capability-leases/" + encodeURIComponent(lease.id);
        try {
          const response = await call(
            endpoint,
            remaining.length ? "PATCH" : "DELETE",
            {
              expected_revision: lease.revision,
              ...(remaining.length
                ? {
                    requested: { write_roots: remaining },
                    expires_at: lease.expires_at,
                  }
                : {}),
            },
            source.author,
          );
          const updated = fromRuntime(response, lease.roots, lease.id);
          if (
            updated?.roots.includes(selection.path) ||
            (updated && updated.revision <= lease.revision)
          )
            throw new DomainError("conflict", "目录权限未更新。");
          lease = updated;
        } catch {
          // A dropped response or concurrent restriction must not resurrect
          // an already removed directory, nor be mistaken for success.
          lease = await refresh();
        }
      }
      item.writeLease = lease;
      save(item);
      this.index(item);
      if (lease?.roots.includes(selection.path))
        throw new DomainError("conflict", "此目录仍在授权中，请重试撤销。");
    }
  }
}
