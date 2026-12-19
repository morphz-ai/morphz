import {
  browserWorkspaceScope,
  type BrowserConversation,
} from "../../../packages/browser-edge/src/client.js";
import {
  browserSessionBinding,
  supportsBrowserEdgeStorage,
} from "../../../packages/browser-edge/src/identity.js";
import {
  openBrowserWorkspace,
  workspaceParts,
  type BrowserWorkspace,
} from "../../../packages/browser-edge/src/workspace.js";
import {
  programDirectory,
  programKeyPattern,
} from "../../../packages/browser-edge/src/program-result.js";
import type { SessionTargetFileResult } from "../../../packages/core/src/session-target-files.js";
import { maxHtmlPreviewLength } from "../../../packages/core/src/resource-policy.js";
import { t } from "./i18n/index.js";

export const inlineFileTextLimit = 2 * 1024 * 1024;
const previewFileLimit = 64 * 1024 * 1024;

export type BrowserPreviewSource = {
  entry: string;
  read: (encodedPath: string) => Promise<File | undefined>;
};

function browserPreviewSource(
  workspace: BrowserWorkspace,
  path: string,
  entryFile: File,
): BrowserPreviewSource {
  const parts = workspaceParts(path);
  // One immutable run can contain several pages and subdirectories. For a
  // regular work directory, serve only siblings under the entry's directory.
  const rootDepth =
    parts[0] === programDirectory && programKeyPattern.test(parts[1]!)
      ? 2
      : parts.length - 1;
  const root = "/workspace/" + parts.slice(0, rootDepth).join("/");
  const entry = parts.slice(rootDepth).map(encodeURIComponent).join("/");
  return {
    entry,
    async read(encodedPath) {
      if (encodedPath.length > 4096) return undefined;
      if (encodedPath === entry) return entryFile;
      const components = encodedPath.split("/").map(decodeURIComponent);
      if (components.some((part) => /[/\\]/u.test(part))) return undefined;
      const ref = root + "/" + components.join("/");
      workspaceParts(ref);
      const file = await workspace.file(ref);
      return file.size <= previewFileLimit ? file : undefined;
    },
  };
}

export type BrowserFilePreview = Omit<
  SessionTargetFileResult,
  "bytes" | "sha256"
> & {
  blob: File;
  inlineBytes?: Uint8Array;
  html?: string;
  interactiveHtml?: BrowserPreviewSource;
  sha256?: undefined;
};

export async function browserFilePreview(
  conversation: BrowserConversation,
  ref: { targetId: string; path: string; name?: string; mime?: string },
): Promise<BrowserFilePreview> {
  if (!supportsBrowserEdgeStorage())
    throw new Error(t("common_a.browserPreview.openInOriginalBrowser"));
  const scope = browserWorkspaceScope(conversation);
  const binding = await browserSessionBinding(scope);
  if (binding?.target_id !== ref.targetId)
    throw new Error(t("common_a.browserPreview.openInOriginalBrowser"));
  const workspace = await openBrowserWorkspace(scope);
  let file: File;
  try {
    file = await workspace.file(ref.path);
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotFoundError")
      throw new Error(t("common_a.browserPreview.fileMissing"));
    throw error;
  }
  const name = ref.name ?? file.name;
  const mediaType = ref.mime || file.type || "application/octet-stream";
  const inlineBytes =
    file.size <= inlineFileTextLimit
      ? new Uint8Array(await file.arrayBuffer())
      : undefined;
  const isHtml =
    /\.html?$/iu.test(name) ||
    mediaType.split(";", 1)[0]?.toLowerCase() === "text/html";
  const parts = workspaceParts(ref.path);
  const workDirectory =
    parts.length > 1 && !["imports", "local"].includes(parts[0]!);
  const interactiveHtml =
    workDirectory &&
    file.size <= previewFileLimit &&
    /\.html?$/iu.test(file.name) &&
    ["http:", "https:"].includes(window.location.protocol)
      ? browserPreviewSource(workspace, ref.path, file)
      : undefined;
  let html: string | undefined;
  if (inlineBytes && inlineBytes.length <= 4 * maxHtmlPreviewLength && isHtml) {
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
    targetName: t("common_a.browserPreview.currentBrowser"),
    blob: file,
    inlineBytes,
    html,
    interactiveHtml,
  };
}
