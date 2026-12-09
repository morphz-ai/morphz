import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import test from "node:test";

const root = resolve("apps/web/src");

test("shadcn/ui primitives barrel exports all required desktop UI components", () => {
  const indexPath = resolve(root, "components/ui/index.ts");
  assert.ok(existsSync(indexPath), "components/ui/index.ts must exist");
  const indexSource = readFileSync(indexPath, "utf8");
  for (const mod of [
    "badge",
    "button",
    "card",
    "checkbox",
    "dialog",
    "empty-state",
    "field",
    "input",
    "popover",
    "radio",
    "select",
    "separator",
    "slider",
    "switch",
    "tabs",
    "textarea",
  ]) {
    assert.ok(
      existsSync(resolve(root, `components/ui/${mod}.tsx`)),
      `components/ui/${mod}.tsx must exist`,
    );
    assert.ok(
      indexSource.includes(`./${mod}.js`),
      `components/ui/index.ts must re-export ./${mod}.js`,
    );
  }
  for (const sym of ["Field", "FieldGroup", "FieldError"]) {
    assert.ok(
      indexSource.includes(sym),
      `components/ui/index.ts must re-export ${sym}`,
    );
  }
});

test("IconButton remains a native button passthrough without wrapping attributes", () => {
  const iconButton = readFileSync(resolve(root, "ui/IconButton.tsx"), "utf8");
  assert.ok(iconButton.includes("<button"));
  assert.ok(!iconButton.includes('type="button"'));
});

test("legacy ui/controls CSS fragments are removed in favor of layered Tailwind primitives", () => {
  for (const legacy of [
    "ui/controls/base.css",
    "ui/controls/adaptive.css",
    "ui/controls/metrics.css",
    "ui/controls/surfaces.css",
  ]) {
    assert.equal(existsSync(resolve(root, legacy)), false, `${legacy} must remain deleted`);
  }
  const appCss = readFileSync(resolve(root, "styles/app.css"), "utf8");
  assert.ok(appCss.includes('@import "tailwindcss";'));
  assert.ok(appCss.includes("@theme inline"));
  assert.ok(appCss.includes("@layer base"));
});

function walkTsx(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsx(full));
    else if (entry.name.endsWith(".tsx")) out.push(full);
  }
  return out;
}

function stripCommentsPreservingStrings(source: string): string {
  let out = "";
  let i = 0;
  let quote: string | null = null;
  let braceDepth = 0;
  const tplBraceStack: number[] = [];
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < source.length) {
        out += source[i + 1];
        i += 2;
        continue;
      }
      if (quote === "`" && ch === "$" && next === "{") {
        out += "{";
        tplBraceStack.push(braceDepth);
        braceDepth++;
        quote = null;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/"))
        i++;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === "{") braceDepth++;
    else if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      if (
        tplBraceStack.length &&
        tplBraceStack[tplBraceStack.length - 1] === braceDepth
      ) {
        tplBraceStack.pop();
        quote = "`";
      }
    }
    out += ch;
    i++;
  }
  return out;
}

function scanRawInputs(cleanSource: string): {
  total: number;
  file: number;
  unhiddenFile: number;
} {
  let total = 0;
  let file = 0;
  let unhiddenFile = 0;
  let idx = 0;
  const re = /<input\b/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(cleanSource))) {
    total++;
    idx = match.index + match[0].length;
    let q: string | null = null;
    let depth = 0;
    const endStart = idx;
    while (idx < cleanSource.length) {
      const ch = cleanSource[idx]!;
      if (q) {
        if (ch === "\\") {
          idx += 2;
          continue;
        }
        if (ch === q) q = null;
      } else if (ch === "'" || ch === '"' || ch === "`") {
        q = ch;
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth = Math.max(0, depth - 1);
      } else if (ch === ">" && depth === 0) {
        break;
      }
      idx++;
    }
    const tag = cleanSource.slice(endStart, idx);
    if (/\btype\s*=\s*["']file["']/.test(tag)) {
      file++;
      const hasHiddenProp = /\bhidden\b/.test(tag);
      const hasHiddenClass =
        /\bclassName\s*=\s*["'][^"']*\b(?:hidden-file|visually-hidden|sr-only)\b[^"']*["']/.test(
          tag,
        );
      if (!hasHiddenProp && !hasHiddenClass) unhiddenFile++;
    }
  }
  return { total, file, unhiddenFile };
}

test("only components/ui/ and IconButton may render visual raw button, input, select or textarea controls", () => {
  const offenders: string[] = [];
  for (const file of walkTsx(root).sort()) {
    const rel = relative(root, file);
    if (rel.startsWith("components/ui/") || rel === "ui/IconButton.tsx") continue;
    const source = stripCommentsPreservingStrings(readFileSync(file, "utf8"));
    const buttons = (source.match(/<button\b/g) || []).length;
    const { total: totalInputs, file: fileInputs, unhiddenFile } = scanRawInputs(source);
    const visualInputs = totalInputs - fileInputs + unhiddenFile;
    const selects = (source.match(/<select\b/g) || []).length;
    const textareas = (source.match(/<textarea\b/g) || []).length;
    if (buttons + visualInputs + selects + textareas > 0) {
      offenders.push(
        `${rel} (button=${buttons}, input=${visualInputs}, unhiddenFile=${unhiddenFile}, select=${selects}, textarea=${textareas})`,
      );
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `Found visual raw controls outside components/ui/: ${offenders.join("; ")}`,
  );
});

test("every desktop UI primitive module in components/ui/ is actively used by production views", () => {
  const sources = walkTsx(root)
    .filter((file) => !relative(root, file).startsWith("components/ui/"))
    .map((file) => stripCommentsPreservingStrings(readFileSync(file, "utf8")));
  const required = [
    "Badge",
    "Button",
    "Card",
    "Checkbox",
    "Dialog",
    "EmptyState",
    "Field",
    "FieldGroup",
    "FieldError",
    "Input",
    "PopoverSurface",
    "Radio",
    "Select",
    "Separator",
    "Slider",
    "Switch",
    "TabsList",
    "Textarea",
  ];
  const unused = required.filter(
    (name) =>
      !sources.some(
        (s) =>
          s.includes("components/ui") && new RegExp(`<${name}\\b`).test(s),
      ),
  );
  assert.deepEqual(
    unused,
    [],
    `Unused components/ui/ primitives in production TSX: ${unused.join(", ")}`,
  );
});
