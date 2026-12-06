"use client";

import { useRef, useState, type KeyboardEvent } from "react";
import type { Locale } from "@/lib/docs";
import homepageMedia from "@/lib/homepage-media.json";

interface VideoClip {
  id: "explainer" | "promo";
  tabLabel: string;
  kicker: string;
  title: string;
  videoLabel: string;
  src: string;
  poster: string;
  captions: string;
}

const zhClips: readonly VideoClip[] = [
  {
    id: "explainer",
    tabLabel: "原理解析 · 3:04",
    kicker: "技术原理解析 · 3:04",
    title: "从对话补全，到结构化上下文求值",
    videoLabel: "Morphz 中文技术原理片：从对话补全到结构化上下文求值",
    src: homepageMedia.explainers.zh.src,
    poster: homepageMedia.explainers.zh.poster,
    captions: homepageMedia.explainers.zh.captions,
  },
  {
    id: "promo",
    tabLabel: "运行实录 · 1:17",
    kicker: "真实运行实录 · 1:17",
    title: "一个智能体，多条线程并行推进",
    videoLabel: "Morphz 中文宣传片：并发工作、上下文维护与受控执行",
    src: homepageMedia.videos.zh.src,
    poster: homepageMedia.videos.zh.poster,
    captions: homepageMedia.videos.zh.captions,
  },
];

const enClips: readonly VideoClip[] = [
  {
    id: "explainer",
    tabLabel: "Explainer · 3:04",
    kicker: "TECHNICAL EXPLAINER · 3:04",
    title: "From Chat Completion to Structured Context Evaluation",
    videoLabel: "Morphz English technical explainer: From Chat Completion to Structured Context Evaluation",
    src: homepageMedia.explainers.en.src,
    poster: homepageMedia.explainers.en.poster,
    captions: homepageMedia.explainers.en.captions,
  },
  {
    id: "promo",
    tabLabel: "Runtime film · 1:17",
    kicker: "RUNTIME RECORDING · 1:17",
    title: "One agent, many threads advancing in parallel",
    videoLabel: "Morphz promotional film: concurrent work, Context maintenance, and governed execution",
    src: homepageMedia.videos.en.src,
    poster: homepageMedia.videos.en.poster,
    captions: homepageMedia.videos.en.captions,
  },
];

const metaCopy = {
  zh: {
    switcherLabel: "切换演示视频",
    captionLabel: "中文声音字幕",
    fallback: "你的浏览器暂不支持视频播放。",
  },
  en: {
    switcherLabel: "Switch showcase video",
    captionLabel: "English sound captions",
    fallback: "Your browser does not support video playback.",
  },
} as const;

export function DemoShowcase({ locale }: { locale: Locale }) {
  const clips = locale === "zh" ? zhClips : enClips;
  const meta = metaCopy[locale];
  const [activeId, setActiveId] = useState<VideoClip["id"]>(clips[0].id);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const active = clips.find((clip) => clip.id === activeId) ?? clips[0];

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex = -1;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % clips.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + clips.length) % clips.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = clips.length - 1;
    if (nextIndex < 0) return;

    event.preventDefault();
    setActiveId(clips[nextIndex].id);
    tabRefs.current[nextIndex]?.focus();
  };

  return (
    <div className="ms-cinema">
      <div className="ms-cinema__bar">
        <div className="ms-cinema__title">
          <span className="ms-cinema__dot" aria-hidden="true" />
          <strong id="ms-demo-title">{active.title}</strong>
          <span className="ms-cinema__kicker">{active.kicker}</span>
        </div>

        <div className="ms-cinema__controls">
          {clips.length > 1 && (
            <div className="ms-demo-tabs" role="tablist" aria-label={meta.switcherLabel}>
              {clips.map((clip, index) => {
                const isSelected = clip.id === active.id;
                return (
                  <button
                    key={clip.id}
                    ref={(el) => { tabRefs.current[index] = el; }}
                    id={`demo-tab-${clip.id}`}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    aria-controls="demo-tabpanel"
                    tabIndex={isSelected ? 0 : -1}
                    data-active={isSelected ? "true" : "false"}
                    onClick={() => setActiveId(clip.id)}
                    onKeyDown={(event) => handleTabKeyDown(event, index)}
                  >
                    {clip.tabLabel}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <figure
        id="demo-tabpanel"
        className="ms-cinema__frame"
        role="tabpanel"
        aria-labelledby={`demo-tab-${active.id}`}
      >
        <video
          key={active.src}
          aria-label={active.videoLabel}
          controls
          playsInline
          preload="none"
          poster={active.poster}
        >
          <source src={active.src} type="video/mp4" />
          <track
            kind="captions"
            src={active.captions}
            srcLang={locale}
            label={meta.captionLabel}
          />
          {meta.fallback}
        </video>
      </figure>
    </div>
  );
}
