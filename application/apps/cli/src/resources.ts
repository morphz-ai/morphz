import {
  parseResourceAddress,
  readReference,
  type ResourceAddress,
} from "../../../packages/core/src/resource-address.js";
import type { MorphzApiClient } from "./client.js";

export const resourceTemplates = [
  {
    name: "资料",
    uriTemplate: "morphz://content/{contentId}{?revision}",
    scope: "docs:read",
  },
  { name: "事项", uriTemplate: "morphz://task/{taskId}", scope: "tasks:read" },
  {
    name: "项目",
    uriTemplate: "morphz://project/{projectId}",
    scope: "projects:read",
  },
  {
    name: "对话",
    uriTemplate: "morphz://conversation/{projectId}/{conversationId}",
    scope: "chat:read",
  },
] as const;

export async function readTask(client: MorphzApiClient, value: string) {
  const { id } = readReference("task", value);
  const [task, responses] = await Promise.all([
    client.getTask(id),
    client.listTaskResponses(id, { limit: 50 }),
  ]);
  if (task.id !== id) throw new Error("找不到对应事项。");
  return { task, responses };
}

export function readDoc(
  client: MorphzApiClient,
  value: string,
  revision?: number,
) {
  const ref = readReference("content", value, revision);
  return client.readDocument(ref.id, ref.revision);
}

/** No discovery or untrusted network destination. All point reads pass through
 * the connected center and use the caller's current token and object ACLs. */
async function resolve(client: MorphzApiClient, ref: ResourceAddress) {
  switch (ref.kind) {
    case "task":
      return readTask(client, ref.id);
    case "project":
      return client.getProject(ref.id);
    case "conversation":
      return client.readConversationHistory(ref.projectId, ref.id, {
        limit: 20,
      });
    case "content": {
      const item = await client.getContent(ref.id);
      if (item.id !== ref.id || item.availability !== "available")
        throw new Error("资料不存在、已不可用或没有读取权限。");
      if (item.appId === "morphz.objects") {
        return item.kind === "document"
          ? client.readDocument(ref.id, ref.revision)
          : client.readObject(ref.id, ref.revision);
      }
      if (ref.revision !== undefined)
        throw new Error("该应用不支持按此链接读取指定版本。");
      // Non-Objects apps have their own original readers and capability model.
      return { metadataOnly: true, item };
    }
  }
}

export async function readResource(client: MorphzApiClient, uri: string) {
  const ref = parseResourceAddress(uri);
  if (!ref) throw new Error("无效的 Morphz 资源链接。");
  return resolve(client, ref);
}
