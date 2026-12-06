"use client";

import { useEffect } from "react";

export function MobileMenuController() {
  useEffect(() => {
    const closeOpenMenus = (restoreFocus: boolean) => {
      document.querySelectorAll<HTMLDetailsElement>("details.site-menu[open]").forEach((menu) => {
        menu.removeAttribute("open");
        if (restoreFocus) {
          menu.querySelector<HTMLElement>("summary")?.focus();
        }
      });
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        const hasOpen = document.querySelector("details.site-menu[open]");
        if (hasOpen) closeOpenMenus(true);
      }
    };

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      document.querySelectorAll<HTMLDetailsElement>("details.site-menu[open]").forEach((menu) => {
        if (target && !menu.contains(target)) {
          menu.removeAttribute("open");
        }
      });
    };

    const onClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("details.site-menu .site-menu__panel a")) {
        closeOpenMenus(false);
      }
    };

    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("click", onClick);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("click", onClick);
    };
  }, []);

  return null;
}
