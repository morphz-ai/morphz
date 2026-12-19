import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import test from "node:test";
import {
  formatElapsedDuration,
  formatNumber,
  intlLocale,
} from "../apps/web/src/i18n/format.js";
import {
  getLocale,
  setLocale,
  t,
  translate,
} from "../apps/web/src/i18n/index.js";
import { enMessages, zhMessages } from "../apps/web/src/i18n/messages/index.js";

function placeholders(template: string): string[] {
  return [...template.matchAll(/\{([a-zA-Z0-9_]+)\}/g)]
    .map((m) => m[1]!)
    .sort();
}

test("zhMessages and enMessages have exact key and placeholder parity and clean English", () => {
  const zhKeys = Object.keys(zhMessages).sort();
  const enKeys = Object.keys(enMessages).sort();
  assert.deepEqual(enKeys, zhKeys);
  assert.ok(zhKeys.length > 2000, `Expected >2000 i18n keys, got ${zhKeys.length}`);

  const badCjk: string[] = [];
  const badPlaceholders: string[] = [];
  for (const key of zhKeys as Array<keyof typeof zhMessages>) {
    const zh = zhMessages[key];
    const en = enMessages[key];
    assert.ok(zh.length > 0, `Empty zh message for ${key}`);
    assert.ok(en.length > 0, `Empty en message for ${key}`);
    if (/[\u4e00-\u9fff]/.test(en) && !en.includes("简体中文")) {
      badCjk.push(`${key}: ${en}`);
    }
    const zP = placeholders(zh);
    const eP = placeholders(en);
    if (zP.join(",") !== eP.join(",")) {
      badPlaceholders.push(`${key}: zh=[${zP}] en=[${eP}]`);
    }
  }
  assert.deepEqual(badCjk, [], `Unexpected CJK characters in enMessages:\n${badCjk.join("\n")}`);
  assert.deepEqual(
    badPlaceholders,
    [],
    `Mismatched interpolation placeholders:\n${badPlaceholders.join("\n")}`,
  );
});

test("setLocale switches translations and formatters cleanly and defaults to zh-CN", () => {
  const prev = getLocale();
  try {
    assert.equal(prev, "zh-CN");
    setLocale("en", { persist: false });
    assert.equal(getLocale(), "en");
    assert.equal(intlLocale(), "en-US");
    assert.equal(t("appearance.language"), "Language");
    assert.equal(formatElapsedDuration(125), "2m 05s");
    assert.equal(formatNumber(12345), "12,345");

    setLocale("zh-CN", { persist: false });
    assert.equal(getLocale(), "zh-CN");
    assert.equal(intlLocale(), "zh-CN");
    assert.equal(t("appearance.language"), "语言");
    assert.equal(formatElapsedDuration(125), "2 分 05 秒");
    assert.equal(translate("en", "common.default"), "Default");
  } finally {
    setLocale(prev, { persist: false });
  }
});

test("apps/web/src contains zero residual hardcoded Chinese UI strings or zh-CN formatter literals", () => {
  const webRoot = resolve("apps/web/src");
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (full.includes("/i18n/messages")) continue;
        walk(full);
      } else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
        files.push(full);
      }
    }
  };
  walk(webRoot);

  // Explicit allowlist of non-UI syntax (language autonym, regexes, canonical keys/matchers).
  const allowedLinePatterns: RegExp[] = [
    /["']简体中文["']/,
    /["']zh-CN["']/,
    /^\s*(\/\/|\*|\/\*|\{\/\*)/,
    /\/.*[\u4e00-\u9fff].*\//, // regex literals matching legacy Chinese prefixes / punctuation
    /data-op|operation\(|data-task-group=/,
    /["'](?:写入|查阅|命令|其他)["']/, // internal canonical CSS data-op values
    /["']智能体["']/, // @智能体 mention alias matching
    /locale\s*===\s*["']en["']/, // language-specific separator branch (e.g. ", " vs "、")
    /^(?:return|if|case|\?|:\s)/, // canonical backend/presentation translation mappers
    /(?:label|title|projectTitle|returnLabel)\s*===\s*["']/,
    /\.includes\(["']/, // backend error/tag matchers
    /["'](?:草稿|暂存草稿)["']\.includes\(/, // bilingual search keyword matchers
    /outboundCapabilityLabel:/, // TypeScript union type matching host IPC literal
    /\["宋体", "等线"/, // font-family names in ScriptStudio export menu
  ];
  const allowedFiles = new Set([
    "i18n/format.ts",
    "task-list.ts",
    "runtime-error-presentation.ts",
    "features/content/library-reference-format.ts", // canonical prompt protocol tokens parsed by agent
  ]);

  const leaks: string[] = [];
  const localeLiterals: string[] = [];
  for (const file of files) {
    const rel = relative(webRoot, file);
    if (allowedFiles.has(rel)) continue;
    const lines = readFileSync(file, "utf8").split("\n");
    let inBlockComment = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (inBlockComment) {
        if (trimmed.includes("*/")) inBlockComment = false;
        continue;
      }
      if (trimmed.startsWith("/*") && !trimmed.includes("*/")) {
        inBlockComment = true;
        continue;
      }
      if (
        !rel.startsWith("i18n/") &&
        /["']zh-CN["']/.test(line) &&
        !/["']简体中文["']/.test(line) &&
        !/translate\(\s*["']zh-CN["']/.test(line) &&
        !/getLocale\(\)\s*===\s*["']zh-CN["']/.test(line)
      ) {
        if (!rel.endsWith("interface-preferences.ts") && !rel.endsWith("AppearanceControls.tsx")) {
          localeLiterals.push(`${rel}:${i + 1}: ${trimmed}`);
        }
      }
      if (/[\u4e00-\u9fff]/.test(line)) {
        const codePart = line.replace(/\/\/.*$/, "").replace(/\/\*.*?\*\//g, "").replace(/\{\/\*.*?\*\/\}/g, "");
        if (!/[\u4e00-\u9fff]/.test(codePart)) continue;
        if (allowedLinePatterns.some((re) => re.test(codePart))) continue;
        leaks.push(`${rel}:${i + 1}: ${trimmed}`);
      }
    }
  }

  assert.deepEqual(
    localeLiterals,
    [],
    `Found unmigrated "zh-CN" literals outside i18n/:\n${localeLiterals.join("\n")}`,
  );
  assert.deepEqual(
    leaks,
    [],
    `Found ${leaks.length} residual hardcoded Chinese line(s) in apps/web/src:\n${leaks.slice(0, 60).join("\n")}`,
  );
});
