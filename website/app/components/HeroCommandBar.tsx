"use client";

import { useEffect, useState } from "react";
import type { Locale } from "@/lib/docs";
import { CopyCommand } from "./CopyCommand";

type Mode = "unix" | "windows" | "serve";

const getCommands = (locale: Locale) => ({
  unix: {
    label: "macOS / Linux",
    tab: "macOS · Linux",
    prompt: "$",
    cmd: "curl -fsSL https://morphz.ai/install.sh | sh -s -- setup",
  },
  windows: {
    label: "Windows",
    tab: "Windows",
    prompt: ">",
    cmd: "irm https://morphz.ai/install.ps1 | iex; morphz setup",
  },
  serve: {
    label: locale === "zh" ? "HTTP 会话服务" : "HTTP Session Server",
    tab: locale === "zh" ? "HTTP 服务" : "HTTP Server",
    prompt: "$",
    cmd: "morphz serve  # http://127.0.0.1:18804",
  },
});

export function HeroCommandBar({ locale }: { locale: Locale }) {
  const [mode, setMode] = useState<Mode>("unix");
  const commands = getCommands(locale);
  const current = commands[mode];

  useEffect(() => {
    const platform = `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`;
    if (/win/i.test(platform)) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setMode("windows");
    }
  }, []);

  return (
    <div className="os-hero-cmd">
      <div className="os-hero-cmd__modes" role="group" aria-label={locale === "zh" ? "切换安装或服务启动命令" : "Switch install or server command"}>
        <button
          type="button"
          aria-pressed={mode === "unix"}
          data-active={mode === "unix" ? "true" : "false"}
          onClick={() => setMode("unix")}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <rect x="2" y="3" width="12" height="10" rx="1.8" />
            <path d="M5 7l2 1.5L5 10M8.5 10H11" />
          </svg>
          <span>{commands.unix.tab}</span>
        </button>
        <button
          type="button"
          aria-pressed={mode === "windows"}
          data-active={mode === "windows" ? "true" : "false"}
          onClick={() => setMode("windows")}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <rect x="2" y="2.5" width="5" height="5" rx="0.6" />
            <rect x="9" y="2.5" width="5" height="5" rx="0.6" />
            <rect x="2" y="8.5" width="5" height="5" rx="0.6" />
            <rect x="9" y="8.5" width="5" height="5" rx="0.6" />
          </svg>
          <span>{commands.windows.tab}</span>
        </button>
        <button
          type="button"
          aria-pressed={mode === "serve"}
          data-active={mode === "serve" ? "true" : "false"}
          onClick={() => setMode("serve")}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5M9 3.5L7 12.5" />
          </svg>
          <span>{commands.serve.tab}</span>
        </button>
      </div>

      <div className="os-hero-cmd__bar">
        <span className="os-hero-cmd__prompt" aria-hidden="true">{current.prompt}</span>
        <code>{current.cmd}</code>
        <CopyCommand command={mode === "serve" ? "morphz serve" : current.cmd} locale={locale} platform={current.label} />
      </div>
    </div>
  );
}
