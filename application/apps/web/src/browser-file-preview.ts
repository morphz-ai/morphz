import {
  browserWorkspaceScope,
  type BrowserConversation,
} from "../../../packages/browser-edge/src/client.js";
import {
  browserSessionBinding,
  supportsBrowserEdgeStorage,
} from "../../../packages/browser-edge/src/identity.js";
import { openBrowserWorkspace } from "../../../packages/browser-edge/src/workspace.js";
import type { SessionTargetFileResult } from "../../../packages/core/src/session-target-files.js";
import { maxHtmlPreviewLength } from "../../../packages/core/src/resource-policy.js";

export const inlineFileTextLimit = 2 * 1024 * 1024;

export type BrowserFilePreview = Omit<
  SessionTargetFileResult,
  "bytes" | "sha256"
> & {
  blob: File;
  inlineBytes?: Uint8Array;
  html?: string;
  sha256?: undefined;
};

export async function browserFilePreview(
  conversation: BrowserConversation,
  ref: { targetId: string; path: string; name?: string; mime?: string },
): Promise<BrowserFilePreview> {
  if (!supportsBrowserEdgeStorage())
    throw new Error("请在保存文件的原浏览器打开。");
  const scope = browserWorkspaceScope(conversation);
  const binding = await browserSessionBinding(scope);
  if (binding?.target_id !== ref.targetId)
    throw new Error("请在保存文件的原浏览器打开。");
  const workspace = await openBrowserWorkspace(scope);
  let file: File;
  try {
    file = await workspace.file(ref.path);
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotFoundError")
      throw new Error("文件已不在当前浏览器的工作区。");
    throw error;
  }
  const name = ref.name ?? file.name;
  const mediaType = ref.mime || file.type || "application/octet-stream";
  const inlineBytes =
    file.size <= inlineFileTextLimit
      ? new Uint8Array(await file.arrayBuffer())
      : undefined;
  let html: string | undefined;
  if (
    inlineBytes &&
    inlineBytes.length <= 4 * maxHtmlPreviewLength &&
    (/\.html?$/iu.test(name) ||
      mediaType.split(";", 1)[0]?.toLowerCase() === "text/html")
  ) {
    const source = new TextDecoder().decode(inlineBytes);
    if (source.length <= maxHtmlPreviewLength) {
      const { default: sanitize } = await import("sanitize-html");
      const clean = sanitize(source, {
        allowedTags: [...sanitize.defaults.allowedTags, "img"],
        allowedAttributes: {
          img: ["src", "alt", "width", "height"],
          "*": ["style", "title"],
        },
        allowedSchemes: ["data"],
        allowProtocolRelative: false,
      });
      if (clean.length <= maxHtmlPreviewLength) html = clean;
    }
  }
  return {
    name,
    resolvedPath: ref.name ?? ref.path,
    mediaType,
    sizeBytes: file.size,
    targetId: binding.target_id,
    targetName: "当前浏览器",
    blob: file,
    inlineBytes,
    html,
  };
}
