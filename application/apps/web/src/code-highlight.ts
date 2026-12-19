import { t } from "./i18n/index.js";

export type CodeTokenKind =
  | "plain"
  | "keyword"
  | "string"
  | "number"
  | "comment"
  | "tag"
  | "attr"
  | "fn"
  | "type"
  | "punct";

export type CodeToken = {
  kind: CodeTokenKind;
  text: string;
};

const MAX_HIGHLIGHT_CHARS = 60_000;

const C_LIKE_KEYWORDS = new Set([
  "as",
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "crate",
  "debugger",
  "default",
  "defer",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "fn",
  "for",
  "from",
  "func",
  "function",
  "go",
  "if",
  "impl",
  "import",
  "in",
  "instanceof",
  "interface",
  "let",
  "loop",
  "match",
  "mod",
  "mut",
  "new",
  "null",
  "package",
  "pub",
  "range",
  "ref",
  "return",
  "select",
  "self",
  "Self",
  "static",
  "struct",
  "super",
  "switch",
  "this",
  "throw",
  "trait",
  "true",
  "try",
  "type",
  "typeof",
  "undefined",
  "unsafe",
  "use",
  "var",
  "void",
  "where",
  "while",
  "with",
  "yield",
]);

const PYTHON_KEYWORDS = new Set([
  "False",
  "None",
  "True",
  "and",
  "as",
  "assert",
  "async",
  "await",
  "break",
  "class",
  "continue",
  "def",
  "del",
  "elif",
  "else",
  "except",
  "finally",
  "for",
  "from",
  "global",
  "if",
  "import",
  "in",
  "is",
  "lambda",
  "match",
  "nonlocal",
  "not",
  "or",
  "pass",
  "raise",
  "return",
  "try",
  "while",
  "with",
  "yield",
]);

const SHELL_KEYWORDS = new Set([
  "case",
  "do",
  "done",
  "elif",
  "else",
  "esac",
  "export",
  "fi",
  "for",
  "function",
  "if",
  "in",
  "local",
  "readonly",
  "return",
  "select",
  "set",
  "then",
  "unset",
  "until",
  "while",
]);

const SQL_KEYWORDS = new Set([
  "ADD",
  "ALL",
  "ALTER",
  "AND",
  "AS",
  "ASC",
  "BETWEEN",
  "BY",
  "CASE",
  "CREATE",
  "DELETE",
  "DESC",
  "DISTINCT",
  "DROP",
  "ELSE",
  "END",
  "EXISTS",
  "FROM",
  "GROUP",
  "HAVING",
  "IN",
  "INDEX",
  "INNER",
  "INSERT",
  "INTO",
  "IS",
  "JOIN",
  "KEY",
  "LEFT",
  "LIKE",
  "LIMIT",
  "NOT",
  "NULL",
  "ON",
  "OR",
  "ORDER",
  "OUTER",
  "PRIMARY",
  "RIGHT",
  "SELECT",
  "SET",
  "TABLE",
  "THEN",
  "UNION",
  "UPDATE",
  "VALUES",
  "WHEN",
  "WHERE",
]);

const PRIMITIVE_TYPES = new Set([
  "Array",
  "Boolean",
  "Date",
  "Error",
  "Map",
  "Number",
  "Object",
  "Option",
  "Promise",
  "Record",
  "Result",
  "Set",
  "String",
  "Vec",
  "bool",
  "char",
  "f32",
  "f64",
  "i16",
  "i32",
  "i64",
  "i8",
  "int",
  "isize",
  "str",
  "string",
  "u16",
  "u32",
  "u64",
  "u8",
  "usize",
]);

function pushToken(tokens: CodeToken[], kind: CodeTokenKind, text: string) {
  if (!text) return;
  const last = tokens[tokens.length - 1];
  if (last && last.kind === kind) {
    last.text += text;
    return;
  }
  tokens.push({ kind, text });
}

function isIdentStart(ch: string): boolean {
  return (
    (ch >= "a" && ch <= "z") ||
    (ch >= "A" && ch <= "Z") ||
    ch === "_" ||
    ch === "$"
  );
}

function isIdentChar(ch: string): boolean {
  return isIdentStart(ch) || (ch >= "0" && ch <= "9");
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function readQuoted(
  code: string,
  start: number,
  quote: string,
  allowNewline: boolean,
): number {
  let i = start + 1;
  while (i < code.length) {
    const ch = code[i]!;
    if (ch === "\\" && i + 1 < code.length) {
      i += 2;
      continue;
    }
    if (!allowNewline && (ch === "\n" || ch === "\r")) {
      return i;
    }
    if (ch === quote) {
      return i + 1;
    }
    i += 1;
  }
  return code.length;
}

function readNumber(code: string, start: number): number {
  let i = start;
  if (
    code[i] === "0" &&
    (code[i + 1] === "x" ||
      code[i + 1] === "X" ||
      code[i + 1] === "b" ||
      code[i + 1] === "B" ||
      code[i + 1] === "o" ||
      code[i + 1] === "O")
  ) {
    i += 2;
    while (i < code.length && /[0-9a-fA-F_]/.test(code[i]!)) i += 1;
    return i;
  }
  while (i < code.length && /[0-9_]/.test(code[i]!)) i += 1;
  if (code[i] === "." && isDigit(code[i + 1] ?? "")) {
    i += 1;
    while (i < code.length && /[0-9_]/.test(code[i]!)) i += 1;
  }
  if (code[i] === "e" || code[i] === "E") {
    let j = i + 1;
    if (code[j] === "+" || code[j] === "-") j += 1;
    if (isDigit(code[j] ?? "")) {
      i = j + 1;
      while (i < code.length && /[0-9_]/.test(code[i]!)) i += 1;
    }
  }
  return i;
}

function tokenizeDiff(code: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  let i = 0;
  while (i < code.length) {
    const nl = code.indexOf("\n", i);
    const end = nl === -1 ? code.length : nl + 1;
    const line = code.slice(i, end);
    if (line.startsWith("+++") || line.startsWith("---")) {
      pushToken(tokens, "keyword", line);
    } else if (line.startsWith("@@")) {
      pushToken(tokens, "tag", line);
    } else if (line.startsWith("+")) {
      pushToken(tokens, "string", line);
    } else if (line.startsWith("-")) {
      pushToken(tokens, "number", line);
    } else {
      pushToken(tokens, "plain", line);
    }
    i = end;
  }
  return tokens;
}

function tokenizeJson(code: string, allowComments: boolean): CodeToken[] {
  const tokens: CodeToken[] = [];
  let i = 0;
  while (i < code.length) {
    const ch = code[i]!;
    if (allowComments && ch === "/" && code[i + 1] === "/") {
      const nl = code.indexOf("\n", i);
      const end = nl === -1 ? code.length : nl;
      pushToken(tokens, "comment", code.slice(i, end));
      i = end;
      continue;
    }
    if (allowComments && ch === "/" && code[i + 1] === "*") {
      const close = code.indexOf("*/", i + 2);
      const end = close === -1 ? code.length : close + 2;
      pushToken(tokens, "comment", code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === '"') {
      const end = readQuoted(code, i, '"', false);
      let j = end;
      while (j < code.length && (code[j] === " " || code[j] === "\t")) j += 1;
      pushToken(tokens, code[j] === ":" ? "attr" : "string", code.slice(i, end));
      i = end;
      continue;
    }
    if ((ch === "-" && isDigit(code[i + 1] ?? "")) || isDigit(ch)) {
      const start = i;
      if (ch === "-") i += 1;
      const end = readNumber(code, i);
      pushToken(tokens, "number", code.slice(start, end));
      i = end;
      continue;
    }
    if (isIdentStart(ch)) {
      let end = i + 1;
      while (end < code.length && isIdentChar(code[end]!)) end += 1;
      const word = code.slice(i, end);
      pushToken(
        tokens,
        word === "true" || word === "false" || word === "null"
          ? "keyword"
          : "plain",
        word,
      );
      i = end;
      continue;
    }
    if ("{}[]:,".includes(ch)) {
      pushToken(tokens, "punct", ch);
      i += 1;
      continue;
    }
    pushToken(tokens, "plain", ch);
    i += 1;
  }
  return tokens;
}

function tokenizeCss(code: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  let i = 0;
  while (i < code.length) {
    const ch = code[i]!;
    if (ch === "/" && code[i + 1] === "*") {
      const close = code.indexOf("*/", i + 2);
      const end = close === -1 ? code.length : close + 2;
      pushToken(tokens, "comment", code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === "/" && code[i + 1] === "/") {
      const nl = code.indexOf("\n", i);
      const end = nl === -1 ? code.length : nl;
      pushToken(tokens, "comment", code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const end = readQuoted(code, i, ch, false);
      pushToken(tokens, "string", code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === "@") {
      let end = i + 1;
      while (end < code.length && /[a-zA-Z0-9_-]/.test(code[end]!)) end += 1;
      pushToken(tokens, "keyword", code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === "#" && /[0-9a-fA-F]/.test(code[i + 1] ?? "")) {
      let end = i + 1;
      while (end < code.length && /[0-9a-fA-F]/.test(code[end]!)) end += 1;
      pushToken(tokens, "number", code.slice(i, end));
      i = end;
      continue;
    }
    if (isDigit(ch) || (ch === "." && isDigit(code[i + 1] ?? ""))) {
      const end = readNumber(code, i);
      let unitEnd = end;
      while (
        unitEnd < code.length &&
        (/[a-zA-Z%]/.test(code[unitEnd]!) || code[unitEnd] === "%")
      ) {
        unitEnd += 1;
      }
      pushToken(tokens, "number", code.slice(i, unitEnd));
      i = unitEnd;
      continue;
    }
    if (ch === "-" && code[i + 1] === "-") {
      let end = i + 2;
      while (end < code.length && /[a-zA-Z0-9_-]/.test(code[end]!)) end += 1;
      pushToken(tokens, "attr", code.slice(i, end));
      i = end;
      continue;
    }
    if (/[a-zA-Z_-]/.test(ch)) {
      let end = i + 1;
      while (end < code.length && /[a-zA-Z0-9_-]/.test(code[end]!)) end += 1;
      const word = code.slice(i, end);
      let j = end;
      while (j < code.length && (code[j] === " " || code[j] === "\t")) j += 1;
      const nextCh = code[j];
      if (nextCh === ":") {
        pushToken(tokens, "attr", word);
      } else if (nextCh === "(") {
        pushToken(tokens, "fn", word);
      } else {
        pushToken(tokens, "plain", word);
      }
      i = end;
      continue;
    }
    if ("{}():;,".includes(ch)) {
      pushToken(tokens, "punct", ch);
      i += 1;
      continue;
    }
    pushToken(tokens, "plain", ch);
    i += 1;
  }
  return tokens;
}

function tokenizeHashConfig(code: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  let i = 0;
  while (i < code.length) {
    const ch = code[i]!;
    if (ch === "#") {
      const nl = code.indexOf("\n", i);
      const end = nl === -1 ? code.length : nl;
      pushToken(tokens, "comment", code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const end = readQuoted(code, i, ch, false);
      pushToken(tokens, "string", code.slice(i, end));
      i = end;
      continue;
    }
    if (isDigit(ch)) {
      const end = readNumber(code, i);
      pushToken(tokens, "number", code.slice(i, end));
      i = end;
      continue;
    }
    if (/[a-zA-Z_-]/.test(ch)) {
      let end = i + 1;
      while (end < code.length && /[a-zA-Z0-9_.-]/.test(code[end]!)) end += 1;
      const word = code.slice(i, end);
      let j = end;
      while (j < code.length && (code[j] === " " || code[j] === "\t")) j += 1;
      if (code[j] === ":" || code[j] === "=") {
        pushToken(tokens, "attr", word);
      } else if (
        word === "true" ||
        word === "false" ||
        word === "null" ||
        word === "yes" ||
        word === "no"
      ) {
        pushToken(tokens, "keyword", word);
      } else {
        pushToken(tokens, "plain", word);
      }
      i = end;
      continue;
    }
    if (":=[]{},".includes(ch)) {
      pushToken(tokens, "punct", ch);
      i += 1;
      continue;
    }
    pushToken(tokens, "plain", ch);
    i += 1;
  }
  return tokens;
}

function tokenizeCLike(
  code: string,
  mode: "clike" | "python" | "shell" | "sql",
): CodeToken[] {
  const tokens: CodeToken[] = [];
  let i = 0;
  while (i < code.length) {
    const ch = code[i]!;
    if (
      (mode === "python" || mode === "shell") &&
      ch === "#"
    ) {
      const nl = code.indexOf("\n", i);
      const end = nl === -1 ? code.length : nl;
      pushToken(tokens, "comment", code.slice(i, end));
      i = end;
      continue;
    }
    if (mode === "sql" && ch === "-" && code[i + 1] === "-") {
      const nl = code.indexOf("\n", i);
      const end = nl === -1 ? code.length : nl;
      pushToken(tokens, "comment", code.slice(i, end));
      i = end;
      continue;
    }
    if ((mode === "clike" || mode === "sql") && ch === "/" && code[i + 1] === "/") {
      const nl = code.indexOf("\n", i);
      const end = nl === -1 ? code.length : nl;
      pushToken(tokens, "comment", code.slice(i, end));
      i = end;
      continue;
    }
    if ((mode === "clike" || mode === "sql") && ch === "/" && code[i + 1] === "*") {
      const close = code.indexOf("*/", i + 2);
      const end = close === -1 ? code.length : close + 2;
      pushToken(tokens, "comment", code.slice(i, end));
      i = end;
      continue;
    }
    if (
      mode === "python" &&
      (code.startsWith('"""', i) || code.startsWith("'''", i))
    ) {
      const delim = code.slice(i, i + 3);
      const close = code.indexOf(delim, i + 3);
      const end = close === -1 ? code.length : close + 3;
      pushToken(tokens, "string", code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === '"' || ch === "'" || (mode === "clike" && ch === "`")) {
      const end = readQuoted(code, i, ch, ch === "`");
      pushToken(tokens, "string", code.slice(i, end));
      i = end;
      continue;
    }
    if (mode === "shell" && ch === "$") {
      if (code[i + 1] === "{") {
        const close = code.indexOf("}", i + 2);
        const end = close === -1 ? code.length : close + 1;
        pushToken(tokens, "attr", code.slice(i, end));
        i = end;
        continue;
      }
      let end = i + 1;
      while (end < code.length && /[a-zA-Z0-9_?@#*]/.test(code[end]!)) end += 1;
      pushToken(tokens, end > i + 1 ? "attr" : "plain", code.slice(i, end));
      i = end;
      continue;
    }
    if (isDigit(ch)) {
      const end = readNumber(code, i);
      pushToken(tokens, "number", code.slice(i, end));
      i = end;
      continue;
    }
    if (isIdentStart(ch)) {
      let end = i + 1;
      while (end < code.length && isIdentChar(code[end]!)) end += 1;
      const word = code.slice(i, end);
      let j = end;
      while (j < code.length && (code[j] === " " || code[j] === "\t")) j += 1;
      if (mode === "python" && PYTHON_KEYWORDS.has(word)) {
        pushToken(tokens, "keyword", word);
      } else if (mode === "shell" && SHELL_KEYWORDS.has(word)) {
        pushToken(tokens, "keyword", word);
      } else if (mode === "sql" && SQL_KEYWORDS.has(word.toUpperCase())) {
        pushToken(tokens, "keyword", word);
      } else if (mode === "clike" && C_LIKE_KEYWORDS.has(word)) {
        pushToken(tokens, "keyword", word);
      } else if (code[j] === "(") {
        pushToken(tokens, "fn", word);
      } else if (
        PRIMITIVE_TYPES.has(word) ||
        (/^[A-Z][a-zA-Z0-9_]+$/.test(word) && word !== word.toUpperCase())
      ) {
        pushToken(tokens, "type", word);
      } else {
        pushToken(tokens, "plain", word);
      }
      i = end;
      continue;
    }
    if ("{}()[].,;:=+-*/<>!&|?".includes(ch)) {
      pushToken(tokens, "punct", ch);
      i += 1;
      continue;
    }
    pushToken(tokens, "plain", ch);
    i += 1;
  }
  return tokens;
}

function tokenizeMarkup(code: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  let i = 0;
  while (i < code.length) {
    if (code.startsWith("<!--", i)) {
      const close = code.indexOf("-->", i + 4);
      const end = close === -1 ? code.length : close + 3;
      pushToken(tokens, "comment", code.slice(i, end));
      i = end;
      continue;
    }
    if (code.startsWith("<!", i)) {
      const close = code.indexOf(">", i + 2);
      const end = close === -1 ? code.length : close + 1;
      pushToken(tokens, "keyword", code.slice(i, end));
      i = end;
      continue;
    }
    if (code[i] === "<") {
      const tagStart = i;
      let cursor = i + 1;
      let closing = false;
      if (code[cursor] === "/") {
        closing = true;
        cursor += 1;
      }
      let nameEnd = cursor;
      while (nameEnd < code.length && /[a-zA-Z0-9_:-]/.test(code[nameEnd]!)) {
        nameEnd += 1;
      }
      if (nameEnd === cursor) {
        pushToken(tokens, "punct", "<");
        i += 1;
        continue;
      }
      const tagName = code.slice(cursor, nameEnd).toLowerCase();
      pushToken(tokens, "punct", code.slice(tagStart, cursor));
      pushToken(tokens, "tag", code.slice(cursor, nameEnd));
      i = nameEnd;

      let selfClosing = false;
      while (i < code.length) {
        const ch = code[i]!;
        if (ch === ">") {
          pushToken(tokens, "punct", ">");
          i += 1;
          break;
        }
        if (ch === "/" && code[i + 1] === ">") {
          selfClosing = true;
          pushToken(tokens, "punct", "/>");
          i += 2;
          break;
        }
        if (ch === '"' || ch === "'") {
          const end = readQuoted(code, i, ch, false);
          pushToken(tokens, "string", code.slice(i, end));
          i = end;
          continue;
        }
        if (ch === "=") {
          pushToken(tokens, "punct", "=");
          i += 1;
          continue;
        }
        if (/[a-zA-Z_:@-]/.test(ch)) {
          let attrEnd = i + 1;
          while (
            attrEnd < code.length &&
            /[a-zA-Z0-9_.:@-]/.test(code[attrEnd]!)
          ) {
            attrEnd += 1;
          }
          pushToken(tokens, "attr", code.slice(i, attrEnd));
          i = attrEnd;
          continue;
        }
        pushToken(tokens, "plain", ch);
        i += 1;
      }

      if (!closing && !selfClosing && (tagName === "script" || tagName === "style")) {
        const closeTagRe = new RegExp(`</${tagName}\\s*>`, "i");
        const rest = code.slice(i);
        const match = closeTagRe.exec(rest);
        if (match && match.index > 0) {
          const inner = rest.slice(0, match.index);
          const embedded =
            tagName === "style"
              ? tokenizeCss(inner)
              : tokenizeCLike(inner, "clike");
          for (const tok of embedded) {
            pushToken(tokens, tok.kind, tok.text);
          }
          i += match.index;
        }
      }
      continue;
    }

    const nextTag = code.indexOf("<", i);
    const end = nextTag === -1 ? code.length : nextTag;
    pushToken(tokens, "plain", code.slice(i, end));
    i = end;
  }
  return tokens;
}

export function highlightCode(code: string, languageRaw: string): CodeToken[] {
  if (!code || code.length > MAX_HIGHLIGHT_CHARS) {
    return [{ kind: "plain", text: code }];
  }
  const lang = languageRaw.trim().toLowerCase();
  if (!lang || lang === "text" || lang === "txt" || lang === "plaintext") {
    return [{ kind: "plain", text: code }];
  }
  if (lang === "diff") return tokenizeDiff(code);
  if (lang === "json") return tokenizeJson(code, false);
  if (lang === "jsonc") return tokenizeJson(code, true);
  if (lang === "css" || lang === "scss" || lang === "less") {
    return tokenizeCss(code);
  }
  if (lang === "yaml" || lang === "yml" || lang === "toml") {
    return tokenizeHashConfig(code);
  }
  if (lang === "html" || lang === "htm" || lang === "xml" || lang === "svg") {
    return tokenizeMarkup(code);
  }
  if (lang === "py" || lang === "python") return tokenizeCLike(code, "python");
  if (lang === "sh" || lang === "bash" || lang === "zsh" || lang === "shell") {
    return tokenizeCLike(code, "shell");
  }
  if (lang === "sql") return tokenizeCLike(code, "sql");
  if (
    lang === "js" ||
    lang === "javascript" ||
    lang === "jsx" ||
    lang === "ts" ||
    lang === "typescript" ||
    lang === "tsx" ||
    lang === "rs" ||
    lang === "rust" ||
    lang === "go" ||
    lang === "java" ||
    lang === "c" ||
    lang === "cpp" ||
    lang === "mjs" ||
    lang === "cjs"
  ) {
    return tokenizeCLike(code, "clike");
  }
  return [{ kind: "plain", text: code }];
}

export function isPreviewableHtmlBlock(
  code: string,
  languageRaw: string,
): boolean {
  const trimmed = code.trim();
  if (trimmed.length < 12) return false;
  const lang = languageRaw.trim().toLowerCase();
  if (lang === "html" || lang === "htm") {
    return /<[a-zA-Z][\s\S]*>/u.test(trimmed);
  }
  if (!lang || lang === "plaintext" || lang === "text") {
    return (
      /^<!doctype\s+html/i.test(trimmed) ||
      (/^<html\b/i.test(trimmed) && /<(?:body|script|style|canvas)\b/i.test(trimmed))
    );
  }
  return false;
}

export function extractHtmlTitle(code: string): string {
  const match = /<title[^>]*>([\s\S]{1,80}?)<\/title>/i.exec(code);
  const raw = match?.[1]?.replace(/\s+/g, " ").trim();
  return raw || t("common_a.codeHighlight.htmlPreview");
}

export function deriveHtmlDownloadFilename(code: string): string {
  const match = /<title[^>]*>([\s\S]{1,80}?)<\/title>/i.exec(code);
  const cleaned = (match?.[1] ?? "")
    .replace(/[\\/:*?"<>|\r\n]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48);
  return `${cleaned || "morphz-preview"}.html`;
}
