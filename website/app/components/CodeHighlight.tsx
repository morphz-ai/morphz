import type { ReactNode } from "react";

export type HighlightLanguage = "ts" | "sh" | "rust" | "yao" | "json";

const TOKEN_PATTERNS: Record<HighlightLanguage, RegExp> = {
  ts: /(\/\/[^\n]*|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|\b(?:const|let|await|async|import|from|return|new|type|interface|true|false|null)\b|\b(?:MorphzClient|WebSocket|JSON|process|console)\b|\b\d+\b)/g,
  sh: /(#[^\n]*|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\B--?[a-zA-Z0-9-]+|\b(?:curl|morphz|sh|irm|iex)\b|\$[A-Z_][A-Z0-9_]*)/g,
  rust: /(\/\/[^\n]*|"(?:[^"\\]|\\.)*"|\b(?:use|let|mut|while|if|else|await|async|Some|None|true|false)\b|\b(?:MorphzSdk|NewCognitiveContext|NewSession|SessionMountKind)\b|\b\d+\b)/g,
  yao: /(;[^\n]*|"(?:[^"\\]|\\.)*"|\b(?:context-tx|base-version|reason|derive|revise|relate|retire|restore|protect|from|supports|supersedes|manifest|contract|purpose|output|capabilities|infer|eval|requires|seq|bind|call|read|path|captures|returns|String|id|version|title|tools)\b|@[a-zA-Z0-9_-]+|\b\d+\b)/g,
  json: /(\/\/[^\n]*|"(?:[^"\\]|\\.)*"(?=\s*:)|"(?:[^"\\]|\\.)*"|\b(?:true|false|null)\b|\b\d+\b)/g,
};

function classify(token: string, lang: HighlightLanguage): string | null {
  if (
    (lang === "sh" && token.startsWith("#")) ||
    (lang === "yao" && token.startsWith(";")) ||
    token.startsWith("//")
  ) {
    return "tok-cm";
  }
  if (lang === "json" && token.startsWith('"')) {
    return "tok-str";
  }
  if (token.startsWith('"') || token.startsWith("'") || token.startsWith("`")) {
    return "tok-str";
  }
  if (lang === "yao" && token.startsWith("@")) {
    return "tok-var";
  }
  if (lang === "sh" && (token.startsWith("-") || token.startsWith("$"))) {
    return token.startsWith("$") ? "tok-var" : "tok-flag";
  }
  if (/^\d+$/.test(token)) {
    return "tok-num";
  }
  if (lang === "ts" && /^(MorphzClient|WebSocket|JSON|process|console)$/.test(token)) {
    return "tok-type";
  }
  if (lang === "rust" && /^[A-Z]/.test(token)) {
    return "tok-type";
  }
  if (lang === "yao" && /^(from|supports|supersedes|requires|captures|returns|String)$/.test(token)) {
    return "tok-flag";
  }
  return "tok-kw";
}

export function CodeHighlight({ code, lang }: { code: string; lang: HighlightLanguage }) {
  const regex = new RegExp(TOKEN_PATTERNS[lang].source, "g");
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let key = 0;

  if (lang === "json") {
    const jsonRegex = /(\/\/[^\n]*|"(?:[^"\\]|\\.)*"(\s*:)?|\b(?:true|false|null)\b|\b\d+\b)/g;
    for (const match of code.matchAll(jsonRegex)) {
      const start = match.index ?? 0;
      const full = match[0];
      const colonSuffix = match[2];
      if (start > lastIndex) {
        nodes.push(code.slice(lastIndex, start));
      }
      if (full.startsWith("//")) {
        nodes.push(<span className="tok-cm" key={key++}>{full}</span>);
      } else if (colonSuffix) {
        const keyStr = full.slice(0, full.length - colonSuffix.length);
        nodes.push(<span className="tok-kw" key={key++}>{keyStr}</span>);
        nodes.push(colonSuffix);
      } else if (full.startsWith('"')) {
        nodes.push(<span className="tok-str" key={key++}>{full}</span>);
      } else {
        nodes.push(<span className="tok-num" key={key++}>{full}</span>);
      }
      lastIndex = start + full.length;
    }
    if (lastIndex < code.length) {
      nodes.push(code.slice(lastIndex));
    }
    return <code>{nodes}</code>;
  }

  for (const match of code.matchAll(regex)) {
    const start = match.index ?? 0;
    const text = match[0];
    if (start > lastIndex) {
      nodes.push(code.slice(lastIndex, start));
    }
    const cls = classify(text, lang);
    nodes.push(cls ? <span className={cls} key={key++}>{text}</span> : text);
    lastIndex = start + text.length;
  }

  if (lastIndex < code.length) {
    nodes.push(code.slice(lastIndex));
  }

  return <code>{nodes}</code>;
}
