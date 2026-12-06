"use client";

import { useEffect } from "react";

const revealSelector = [
  ".blog-index__header > *",
  ".blog-card",
  ".blog-article__header > *",
  ".project-page__header > *",
  ".project-page__statement > *",
  ".project-page__section > .project-page__label",
  ".project-page__rows > article",
  ".platform-grid > article",
  ".project-page__closing > *",
  ".docs-index > .eyebrow",
  ".docs-index > h1",
  ".docs-index > .docs-index__lead",
  ".docs-index__start",
  ".docs-index__section > h2",
  ".docs-index__grid > a",
  ".doc-article > .doc-article__meta",
  ".doc-article > h1",
  ".doc-article > .doc-article__description",
  ".doc-article__footer",
  ".standards-hero__copy > *",
  ".standards-stack > article",
  ".standards-thesis > *",
  ".standards-families > header > *",
  ".standards-family-grid > article",
  ".standards-directions > header > *",
  ".standards-direction-grid > article",
  ".standards-maturity > div",
  ".site-footer > *",
].join(",");

function siblingOrder(element: HTMLElement): number {
  const parent = element.parentElement;
  if (!parent) return 0;
  return Math.min(Array.from(parent.children).indexOf(element), 7);
}

export function SiteMotion() {
  useEffect(() => {
    const root = document.documentElement;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

    if (reducedMotion.matches) {
      root.classList.add("motion-reduced");
      return () => root.classList.remove("motion-reduced");
    }

    // Keep the server-rendered page visible when observer APIs are unavailable.
    if (typeof IntersectionObserver === "undefined" || typeof MutationObserver === "undefined") return;

    const observed = new WeakSet<Element>();
    let frame = 0;
    let registerFrame = 0;
    let cachedScrollable = 1;

    const measureViewport = () => {
      const viewportHeight = window.innerHeight || 1;
      cachedScrollable = Math.max((document.documentElement.scrollHeight || viewportHeight) - viewportHeight, 1);
    };

    const intersection = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add("is-visible");
        intersection.unobserve(entry.target);
      }
    // A tall section may never fit 8% of its area inside a mobile viewport.
    // Reveal on entry, independently of the element's total height.
    }, { rootMargin: "0px 0px -7%", threshold: 0 });

    const updateMotion = () => {
      frame = 0;
      const scrollY = window.scrollY || 0;
      root.style.setProperty("--page-scroll-progress", String(Math.min(scrollY / cachedScrollable, 1)));
      root.classList.toggle("site-has-scrolled", scrollY > 12);
    };

    const requestUpdate = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(updateMotion);
    };

    const onResize = () => {
      measureViewport();
      requestUpdate();
    };

    const register = () => {
      registerFrame = 0;
      measureViewport();
      document.querySelectorAll<HTMLElement>(revealSelector).forEach((element) => {
        // Reading content must remain available without any animation callback.
        if (element.closest(".blog-article__layout, .doc-prose")) return;
        if (observed.has(element)) return;
        observed.add(element);
        element.classList.add("motion-reveal");
        element.style.setProperty("--reveal-order", String(siblingOrder(element)));
        intersection.observe(element);
      });

      root.classList.add("motion-ready");
      requestUpdate();
    };

    const mutations = new MutationObserver(() => {
      if (registerFrame) return;
      registerFrame = window.requestAnimationFrame(register);
    });
    mutations.observe(document.body, { childList: true, subtree: true });
    register();
    window.addEventListener("scroll", requestUpdate, { passive: true });
    window.addEventListener("resize", onResize);

    return () => {
      intersection.disconnect();
      mutations.disconnect();
      window.removeEventListener("scroll", requestUpdate);
      window.removeEventListener("resize", onResize);
      if (frame) window.cancelAnimationFrame(frame);
      if (registerFrame) window.cancelAnimationFrame(registerFrame);
      root.classList.remove("motion-ready", "site-has-scrolled");
      root.style.removeProperty("--page-scroll-progress");
    };
  }, []);

  return null;
}
