import { Globe, Sparkles, Terminal } from "lucide-react";
import {
  DEFAULT_LOCALE,
  normalizeAppLocale,
  translate,
} from "../../i18n/index.js";

function normalizedServiceKey(id: string, label: string): string {
  const key = id.trim().toLowerCase();
  if (key.includes("codex") || key.includes("openai")) return "codex";
  if (key === "kimi-ai" || label.toLowerCase().includes("kimi.ai")) return "kimi-ai";
  if (key.includes("kimi") || key.includes("moonshot")) return "kimi";
  if (key.includes("anthropic") || key.includes("claude")) return "claude";
  if (key.includes("antigravity")) return "antigravity";
  if (key.includes("xai") || key.includes("grok")) return "grok";
  return "default";
}

export function modelServiceSubtitle(
  id: string,
  label: string,
  locale: string,
): string {
  const targetLocale = normalizeAppLocale(locale) ?? DEFAULT_LOCALE;
  switch (normalizedServiceKey(id, label)) {
    case "codex":
      return "OpenAI";
    case "kimi":
      return translate(targetLocale, "settings.provider.moonshotDomestic");
    case "kimi-ai":
      return translate(targetLocale, "settings.provider.kimiInternational");
    case "claude":
      return "Anthropic";
    case "antigravity":
      return "Google";
    case "grok":
      return "xAI";
    default:
      return "OAuth";
  }
}

export function ModelProviderGlyph({
  id,
  label,
}: {
  id: string;
  label: string;
}) {
  const key = normalizedServiceKey(id, label);
  return (
    <span className="model-service-glyph" data-provider={key} aria-hidden="true">
      {key === "codex" ? (
        <Terminal size={15} strokeWidth={1.75} />
      ) : key === "kimi" ? (
        <svg viewBox="0 0 18 18" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
          <path d="M5 3.5v11" />
          <path d="M13 3.5 7 9l6 5.5" />
        </svg>
      ) : key === "kimi-ai" ? (
        <Globe size={15} strokeWidth={1.75} />
      ) : key === "claude" ? (
        <svg viewBox="0 0 18 18" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round">
          <path d="M9 2.5v13M2.5 9h13M4.4 4.4l9.2 9.2M13.6 4.4l-9.2 9.2" />
        </svg>
      ) : key === "antigravity" ? (
        <svg viewBox="0 0 18 18" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
          <path d="M9 3 14.5 14.5 9 11.7 3.5 14.5Z" />
        </svg>
      ) : key === "grok" ? (
        <svg viewBox="0 0 18 18" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
          <circle cx="9" cy="9" r="5.5" />
          <path d="M5.2 12.8 12.8 5.2" />
        </svg>
      ) : (
        <Sparkles size={15} strokeWidth={1.75} />
      )}
    </span>
  );
}
