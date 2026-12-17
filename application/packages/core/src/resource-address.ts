/** Center-relative identifiers. An address conveys no credentials or grants.
 * Only existing Platform point reads can dereference one. */
export type ResourceAddress =
  | { kind: "content"; id: string; revision?: number }
  | { kind: "task"; id: string }
  | { kind: "project"; id: string }
  | { kind: "conversation"; projectId: string; id: string };

const idPattern = /^[A-Za-z0-9_-]{1,100}$/;
const prefix = "morphz://";

// Parse the literal string. URL normalization must not collapse dot segments,
// reinterpret a host, or silently discard an empty fragment or duplicate query.
export function parseResourceAddress(value: string): ResourceAddress | null {
  if (value.length > 256 || !value.startsWith(prefix)) return null;
  const [kind, key, child, ...extra] = value.slice(prefix.length).split("/");
  if (!key || extra.length) return null;
  if (kind === "conversation")
    return child && idPattern.test(key) && idPattern.test(child)
      ? { kind, projectId: key, id: child }
      : null;
  if (child !== undefined) return null;
  if (kind === "task" || kind === "project")
    return idPattern.test(key) ? { kind, id: key } : null;
  if (kind !== "content") return null;
  const [id, query, ...rest] = key.split("?");
  if (!id || !idPattern.test(id) || rest.length) return null;
  if (query === undefined) return { kind, id };
  if (!/^revision=[1-9]\d*$/.test(query)) return null;
  const revision = Number(query.slice("revision=".length));
  return Number.isSafeInteger(revision) ? { kind, id, revision } : null;
}

export function resourceAddress(ref: ResourceAddress): string {
  if (
    !idPattern.test(ref.id) ||
    (ref.kind === "conversation" && !idPattern.test(ref.projectId))
  )
    throw new Error("资源标识无效。");
  const path =
    ref.kind === "conversation" ? ref.projectId + "/" + ref.id : ref.id;
  const address = prefix + ref.kind + "/" + path;
  if (ref.kind !== "content" || ref.revision === undefined) return address;
  if (!Number.isSafeInteger(ref.revision) || ref.revision < 1)
    throw new Error("资源版本无效。");
  return address + "?revision=" + ref.revision;
}

/** Typed read operations also accept their ordinary bare IDs. Never discard a
 * requested version or reinterpret a link for one resource as a different one. */
export function readReference(
  kind: "content" | "task" | "project",
  value: string,
  revision?: number,
): { id: string; revision?: number } {
  const ref = idPattern.test(value)
    ? { kind, id: value }
    : parseResourceAddress(value);
  if (!ref || ref.kind !== kind)
    throw new Error("资源链接与要读取的类型不符或格式无效。");
  if (
    revision !== undefined &&
    (kind !== "content" || !Number.isSafeInteger(revision) || revision < 1)
  )
    throw new Error("资源版本无效。");
  const pinned = "revision" in ref ? ref.revision : undefined;
  if (pinned !== undefined && revision !== undefined && pinned !== revision)
    throw new Error("指定版本与链接中的版本不同。");
  return { id: ref.id, revision: pinned ?? revision };
}
