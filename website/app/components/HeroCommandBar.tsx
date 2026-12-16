"use client";

import { Fragment, useEffect, useState } from "react";
import Link from "next/link";
import type { Locale } from "@/lib/docs";
import { sitePath, SITE_LINKS } from "@/lib/site";
import { CopyCommand } from "./CopyCommand";

const commands = {
  unix: {
    label: "macOS · Linux",
    script: "install.sh",
    prefix: "curl -fsSL",
    suffix: "| sh -s -- setup",
  },
  windows: {
    label: "Windows",
    script: "install.ps1",
    prefix: "irm",
    suffix: "| iex; morphz setup",
  },
};
const labels = {
  zh: {
    title: "本地试跑",
    platform: "选择安装系统",
    guide: "本地试跑指南",
    source: "查看脚本",
    hint: "在终端运行，按向导连接模型。设置完成后，打开新终端输入",
    windows: "在 PowerShell 运行，按向导连接模型。设置完成后，打开新窗口输入",
    end: "开始对话。",
  },
  en: {
    title: "Run locally",
    platform: "Choose your platform",
    guide: "Local trial guide",
    source: "View script",
    hint: "Run in a terminal and connect a model in setup. In a new terminal, run",
    windows: "Run in PowerShell and connect a model in setup. In a new window, run",
    end: "to chat.",
  },
};

export function HeroCommandBar({ locale }: { locale: Locale }) {
  const [mode, setMode] = useState<keyof typeof commands>("unix");
  const t = labels[locale];
  const current = commands[mode];
  const parts = [current.prefix, `https://morphz.dev/${current.script}`, current.suffix];

  useEffect(() => {
    if (/^Win/i.test(navigator.platform) || /Windows/i.test(navigator.userAgent)) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setMode("windows");
    }
  }, []);

  return (
    <section id="install" className="dev-install" aria-labelledby="install-title" tabIndex={-1}>
      <div className="dev-install__head">
        <h2 id="install-title">{t.title}</h2>
        <div className="dev-install__platforms" role="group" aria-label={t.platform}>
          {(["unix", "windows"] as const).map((platform) => (
            <button key={platform} type="button" aria-pressed={mode === platform}
              onClick={() => setMode(platform)}>{commands[platform].label}</button>
          ))}
        </div>
      </div>
      <div className="dev-install__body">
        <div className="dev-command">
          <span aria-hidden="true">{mode === "unix" ? "$" : ">"}</span>
          <code>{parts.map((part, index) => (
            <Fragment key={part}>{index > 0 && " "}<span>{part}</span></Fragment>
          ))}</code>
          <CopyCommand command={parts.join(" ")} locale={locale} platform={current.label} />
        </div>
        <div className="dev-install__instructions">
          <p>{mode === "unix" ? t.hint : t.windows} <code>morphz</code> {t.end}</p>
          <div>
            <a className="dev-link" href={`${SITE_LINKS.source}/blob/main/website/public/${current.script}`}>{t.source}</a>
            <Link className="dev-link" href={sitePath(locale, "/docs/getting-started")}>{t.guide}</Link>
          </div>
        </div>
      </div>
    </section>
  );
}
