"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";

export function LocaleLangSync() {
  const pathname = usePathname();

  useEffect(() => {
    const isEnglish = pathname === "/en" || pathname.startsWith("/en/");
    const target = isEnglish ? "en" : "zh-CN";
    if (document.documentElement.lang !== target) {
      document.documentElement.lang = target;
    }
  }, [pathname]);

  return null;
}
