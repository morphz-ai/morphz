import { posix } from "node:path";

export type VerifiedPackageAsset = {
  readonly path: string;
  readonly mimeType: string;
  readonly byteLength: number;
  readonly sha256: string;
  readonly buffer: Buffer;
};

function normalizeRelativeRef(entryPath: string, ref: string): string | null {
  const clean = ref.split("?")[0]?.split("#")[0]?.trim() ?? "";
  if (
    !clean ||
    clean.startsWith("data:") ||
    clean.startsWith("blob:") ||
    clean.startsWith("http:") ||
    clean.startsWith("https:") ||
    clean.startsWith("//") ||
    clean.startsWith("/") ||
    clean.split(/[\\/]/).includes("..")
  ) {
    return null;
  }
  const baseDir = posix.dirname(entryPath.replaceAll("\\", "/"));
  const resolved = posix.normalize(
    baseDir === "." ? clean : posix.join(baseDir, clean),
  );
  if (resolved.startsWith("..") || resolved.startsWith("/")) {
    return null;
  }
  return resolved;
}

/**
 * Safely inline local relative CSS/JS/image references declared inside a
 * verified `.morphzapp.json` bundle so the sandboxed `srcdoc` iframe remains
 * 100% self-contained under `default-src 'none'; connect-src 'none'`.
 * External URLs and path traversal refs are never fetched or rewritten.
 */
export function inlinePackageHtmlAssets(
  entryPath: string,
  entryHtml: string,
  assets: readonly VerifiedPackageAsset[],
): string {
  const byPath = new Map<string, VerifiedPackageAsset>();
  for (const asset of assets) {
    byPath.set(posix.normalize(asset.path.replaceAll("\\", "/")), asset);
  }

  let html = entryHtml;

  // Inline <link rel="stylesheet" href="...">
  html = html.replace(
    /<link\b[^>]*\bhref=["']([^"']+)["'][^>]*\/?>/gi,
    (tag, href: string) => {
      if (!/\brel=["']stylesheet["']/i.test(tag)) return tag;
      const target = normalizeRelativeRef(entryPath, href);
      const asset = target ? byPath.get(target) : undefined;
      if (!asset) return tag;
      const css = asset.buffer.toString("utf8").replace(/<\/style/gi, "<\\/style");
      return `<style data-inlined-from="${target}">\n${css}\n</style>`;
    },
  );

  // Inline <script src="..."></script>
  html = html.replace(
    /<script\b([^>]*)\bsrc=["']([^"']+)["']([^>]*)>\s*<\/script>/gi,
    (tag, before: string, src: string, after: string) => {
      const target = normalizeRelativeRef(entryPath, src);
      const asset = target ? byPath.get(target) : undefined;
      if (!asset) return tag;
      const js = asset.buffer.toString("utf8").replace(/<\/script/gi, "<\\/script");
      const attrs = `${before} ${after}`.replace(/\s+/g, " ").trim();
      return `<script${attrs ? ` ${attrs}` : ""} data-inlined-from="${target}">\n${js}\n</script>`;
    },
  );

  // Inline <img src="...">
  html = html.replace(
    /(<img\b[^>]*\bsrc=["'])([^"']+)(["'][^>]*>)/gi,
    (match, prefix: string, src: string, suffix: string) => {
      const target = normalizeRelativeRef(entryPath, src);
      const asset = target ? byPath.get(target) : undefined;
      if (!asset) return match;
      const mime = asset.mimeType.split(";")[0]?.trim() || "application/octet-stream";
      return `${prefix}data:${mime};base64,${asset.buffer.toString("base64")}${suffix}`;
    },
  );

  return html;
}
