import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import test from "node:test";

const appRoot = resolve(".");
const webSrc = resolve(appRoot, "apps/web/src");
const stylesDir = resolve(webSrc, "styles");
const uiDir = resolve(webSrc, "components/ui");

function walk(dir: string, ext: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, ext));
    else if (entry.name.endsWith(ext)) out.push(full);
  }
  return out;
}

function stripCssComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "");
}

function stripTsCommentsPreservingStrings(source: string): string {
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

function extractJsxOpeningTags(cleanSource: string, tagName: string): string[] {
  const tags: string[] = [];
  const re = new RegExp(`<${tagName}\\b`, "g");
  let match: RegExpExecArray | null;
  while ((match = re.exec(cleanSource))) {
    let idx = match.index + match[0].length;
    let q: string | null = null;
    let depth = 0;
    const start = idx;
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
    tags.push(cleanSource.slice(start, idx));
  }
  return tags;
}

test("stylesheet architecture, import order, and @layer components wrapping remain intact", () => {
  const mainTsx = readFileSync(resolve(webSrc, "main.tsx"), "utf8");
  const importedStyles = [...mainTsx.matchAll(/import\s+["']\.\/styles\/([^"']+)["'];/g)].map(
    (m) => m[1],
  );
  assert.deepEqual(importedStyles, [
    "app.css",
    "views.css",
    "markdown.css",
    "reader.css",
    "script-studio.css",
    "terminal.css",
    "code.css",
    "exchange.css",
    "dialogs.css",
    "shell.css",
  ]);

  const componentSheets = [
    "views.css",
    "markdown.css",
    "reader.css",
    "script-studio.css",
    "terminal.css",
    "code.css",
    "exchange.css",
    "dialogs.css",
    "shell.css",
  ];
  for (const sheet of componentSheets) {
    const raw = stripCssComments(readFileSync(resolve(stylesDir, sheet), "utf8")).trim();
    const withoutAllowedPreludes = raw
      .replace(/^(?:\s*@import\s+[^;]+;\s*|\s*@property\s+--[a-zA-Z0-9_-]+\s*\{[^}]*\}\s*)*/, "")
      .trim();
    assert.ok(
      withoutAllowedPreludes.startsWith("@layer components"),
      `${sheet} must wrap its rules in @layer components`,
    );
  }
});

test("CSS custom property integrity across styles/*.css, @theme inline, and Shadow DOM WritingWorkspace", () => {
  const cssFiles = walk(stylesDir, ".css").sort();
  const declaredCssVars = new Set<string>();
  const tokenDeclaredVars = new Set<string>();

  const tokensClean = stripCssComments(
    readFileSync(resolve(stylesDir, "tokens.css"), "utf8"),
  );
  for (const m of tokensClean.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) {
    tokenDeclaredVars.add(m[1]!);
  }

  for (const file of cssFiles) {
    const clean = stripCssComments(readFileSync(file, "utf8"));
    for (const m of clean.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) {
      declaredCssVars.add(m[1]!);
    }
  }

  // Runtime-injected CSS custom properties assigned in TS/TSX
  const runtimeAssignedVars = new Set<string>(["--terminal-cols"]);
  for (const file of [...walk(webSrc, ".ts"), ...walk(webSrc, ".tsx")]) {
    const clean = stripTsCommentsPreservingStrings(readFileSync(file, "utf8"));
    for (const m of clean.matchAll(/["'](--[a-zA-Z0-9_-]+)["']/g)) {
      runtimeAssignedVars.add(m[1]!);
    }
  }

  const undefinedRefs: string[] = [];
  for (const file of cssFiles) {
    const name = basename(file);
    const clean = stripCssComments(readFileSync(file, "utf8"));
    for (const m of clean.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
      const varName = m[1]!;
      if (varName.startsWith("--tw-")) continue;
      if (!declaredCssVars.has(varName) && !runtimeAssignedVars.has(varName)) {
        undefinedRefs.push(`${name}: ${varName}`);
      }
    }
  }
  assert.deepEqual(
    undefinedRefs,
    [],
    `Found undefined CSS variable references: ${undefinedRefs.join(", ")}`,
  );

  // @theme inline references in app.css must resolve against tokens.css
  const appClean = stripCssComments(
    readFileSync(resolve(stylesDir, "app.css"), "utf8"),
  );
  const themeBlock = appClean.match(/@theme\s+inline\s*\{([\s\S]*?)\n\}/);
  assert.ok(themeBlock, "app.css must contain @theme inline block");
  const missingThemeTokens: string[] = [];
  for (const m of themeBlock[1]!.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
    if (!tokenDeclaredVars.has(m[1]!)) missingThemeTokens.push(m[1]!);
  }
  assert.deepEqual(
    missingThemeTokens,
    [],
    `@theme inline references missing from tokens.css: ${missingThemeTokens.join(", ")}`,
  );

  // Shadow DOM WritingWorkspace.tsx var(--studio-*) references must exist in tokens.css
  const writingTsx = readFileSync(
    resolve(webSrc, "features/writing/WritingWorkspace.tsx"),
    "utf8",
  );
  const missingShadowVars: string[] = [];
  for (const m of writingTsx.matchAll(/var\(\s*(--studio-[a-zA-Z0-9_-]+)/g)) {
    if (!tokenDeclaredVars.has(m[1]!)) missingShadowVars.push(m[1]!);
  }
  assert.deepEqual(
    missingShadowVars,
    [],
    `WritingWorkspace.tsx references unknown --studio-* tokens: ${missingShadowVars.join(", ")}`,
  );
});

test("hex literals stay at zero in locked stylesheets/primitives and within ratchet caps elsewhere", () => {
  const hexRe = /#[0-9a-fA-F]{3,8}\b/g;

  const zeroHexCss = [
    "app.css",
    "dialogs.css",
    "exchange.css",
    "markdown.css",
    "script-studio.css",
    "shell.css",
  ];
  for (const sheet of zeroHexCss) {
    const clean = stripCssComments(readFileSync(resolve(stylesDir, sheet), "utf8"));
    const matches = clean.match(hexRe) ?? [];
    assert.equal(
      matches.length,
      0,
      `${sheet} must contain 0 hex colors, found ${matches.length}: ${matches.slice(0, 5).join(", ")}`,
    );
  }

  for (const uiFile of walk(uiDir, ".tsx")) {
    const clean = stripTsCommentsPreservingStrings(readFileSync(uiFile, "utf8"));
    const matches = clean.match(hexRe) ?? [];
    assert.equal(
      matches.length,
      0,
      `${relative(webSrc, uiFile)} must contain 0 hex colors, found ${matches.join(", ")}`,
    );
  }

  const ratchetCaps: Record<string, number> = {
    "views.css": 55,
    "reader.css": 18,
    "terminal.css": 29,
  };
  for (const [sheet, max] of Object.entries(ratchetCaps)) {
    const clean = stripCssComments(readFileSync(resolve(stylesDir, sheet), "utf8"));
    const count = (clean.match(hexRe) ?? []).length;
    assert.ok(
      count <= max,
      `${sheet} hex count regressed: ${count} > ratchet cap ${max}`,
    );
  }
});

test("all production <Dialog> call sites declare explicit size and accessible label", () => {
  const offenders: string[] = [];
  for (const file of walk(webSrc, ".tsx").sort()) {
    const rel = relative(webSrc, file);
    if (rel === "components/ui/dialog.tsx") continue;
    const clean = stripTsCommentsPreservingStrings(readFileSync(file, "utf8"));
    for (const tag of extractJsxOpeningTags(clean, "Dialog")) {
      const hasSize = /\bsize\s*=/.test(tag);
      const hasAria = /\baria-(?:label|labelledby)\s*=/.test(tag);
      if (!hasSize || !hasAria) {
        offenders.push(`${rel} (size=${hasSize}, aria=${hasAria})`);
      }
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `Found <Dialog> call sites missing size or aria-label/aria-labelledby: ${offenders.join("; ")}`,
  );
});

test("zero fractional .5px font-size and non-primitive unstyled Button count stays within ratchet", () => {
  const fractionalSheets = [
    "dialogs.css",
    "script-studio.css",
    "views.css",
    "exchange.css",
    "shell.css",
  ];
  for (const sheet of fractionalSheets) {
    const clean = stripCssComments(readFileSync(resolve(stylesDir, sheet), "utf8"));
    const bad = clean.match(/font-size\s*:\s*[0-9]+\.[0-9]+px/g) ?? [];
    assert.equal(
      bad.length,
      0,
      `${sheet} must not contain fractional px font-size declarations: ${bad.join(", ")}`,
    );
  }

  for (const uiFile of walk(uiDir, ".tsx")) {
    const source = readFileSync(uiFile, "utf8");
    const bad = source.match(/text-\[[0-9]+\.[0-9]+px\]/g) ?? [];
    assert.equal(
      bad.length,
      0,
      `${relative(webSrc, uiFile)} must not contain fractional px Tailwind text sizes: ${bad.join(", ")}`,
    );
  }

  let unstyledCount = 0;
  for (const file of walk(webSrc, ".tsx")) {
    const rel = relative(webSrc, file);
    if (rel.startsWith("components/ui/")) continue;
    const clean = stripTsCommentsPreservingStrings(readFileSync(file, "utf8"));
    for (const tag of extractJsxOpeningTags(clean, "Button")) {
      if (/\bunstyled(?:\s*=\s*\{?\s*true\s*\}?)?\b/.test(tag)) {
        unstyledCount++;
      }
    }
  }
  assert.ok(
    unstyledCount <= 341,
    `Non-UI <Button unstyled> count regressed: ${unstyledCount} > ratchet cap 341`,
  );
});

test("non-text primitives and :has(:focus-visible) outline wrappers guard against pointer focus leaks", () => {
  const nonTextPrimitives = [
    "button.tsx",
    "select.tsx",
    "checkbox.tsx",
    "radio.tsx",
    "switch.tsx",
    "slider.tsx",
  ];
  for (const mod of nonTextPrimitives) {
    const source = readFileSync(resolve(uiDir, mod), "utf8");
    assert.equal(
      /\bfocus:(?:outline|border-brand)/.test(source),
      false,
      `${mod} must use focus-visible: rather than focus:outline / focus:border-brand`,
    );
  }

  for (const file of walk(stylesDir, ".css")) {
    const name = basename(file);
    const clean = stripCssComments(readFileSync(file, "utf8"));
    for (const m of clean.matchAll(/([^{};]*:has\(:focus-visible\)[^{]*)\{([^}]*)\}/g)) {
      const selector = m[1]!.trim();
      const body = m[2]!;
      const outlineDecls = [...body.matchAll(/\boutline\s*:\s*([^;]+)/gi)];
      const drawsOutline = outlineDecls.some((decl) => {
        const val = decl[1]!.trim().toLowerCase();
        return val !== "none" && val !== "0";
      });
      if (drawsOutline) {
        assert.ok(
          selector.includes(':root:not([data-ui-focus="pointer"])'),
          `${name} outline rule for :has(:focus-visible) must scope under :root:not([data-ui-focus="pointer"]): ${selector}`,
        );
      }
    }
  }
});

test("DESIGN.md references real CSS tokens, accurate ui primitive modules, and removes DialogContent", () => {
  const designMd = readFileSync(resolve(appRoot, "DESIGN.md"), "utf8");
  assert.equal(
    /<DialogContent\b/.test(designMd),
    false,
    "DESIGN.md must not document non-existent <DialogContent> JSX tag",
  );
  assert.equal(
    /提供的[\s\S]{0,120}DialogContent/.test(designMd),
    false,
    "DESIGN.md must not claim dialog.tsx provides DialogContent",
  );

  // Backticked --* tokens documented in DESIGN.md must exist in styles/*.css or WritingWorkspace Shadow DOM
  const allCssDeclared = new Set<string>();
  for (const file of walk(stylesDir, ".css")) {
    const clean = stripCssComments(readFileSync(file, "utf8"));
    for (const m of clean.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) {
      allCssDeclared.add(m[1]!);
    }
  }
  const writingTsx = readFileSync(
    resolve(webSrc, "features/writing/WritingWorkspace.tsx"),
    "utf8",
  );
  for (const m of writingTsx.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) {
    allCssDeclared.add(m[1]!);
  }
  // Wildcard prefix examples like --studio-* are excluded by the regex requiring alphanumeric end
  const docTokens = new Set(
    [...designMd.matchAll(/`(--[a-z0-9][a-z0-9-]*)`/g)]
      .map((m) => m[1]!)
      .filter((t) => !t.endsWith("-")),
  );
  const missingDocTokens = [...docTokens].filter((t) => !allCssDeclared.has(t));
  assert.deepEqual(
    missingDocTokens,
    [],
    `DESIGN.md documents unknown CSS tokens: ${missingDocTokens.join(", ")}`,
  );

  // Every module exported by components/ui/index.ts must be listed in DESIGN.md
  const uiIndex = readFileSync(resolve(uiDir, "index.ts"), "utf8");
  const indexMods = [...uiIndex.matchAll(/from\s+"\.\/([^"]+)\.js"/g)].map((m) => m[1]!);
  assert.equal(indexMods.length, 16, "Expected 16 modules in components/ui/index.ts");
  for (const mod of indexMods) {
    assert.ok(
      designMd.includes(`${mod}.tsx`),
      `DESIGN.md must list primitive module ${mod}.tsx`,
    );
  }
});
