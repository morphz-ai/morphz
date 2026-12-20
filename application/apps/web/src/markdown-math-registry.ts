import { useEffect, useSyncExternalStore } from "react";
import type { PluggableList } from "unified";

const EMPTY_PLUGINS: PluggableList = [];

let mathPlugins: PluggableList | null = null;
let loadPromise: Promise<PluggableList> | null = null;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function hasPossibleMathSyntax(source: string): boolean {
  return /\$|\\\(|\\\[/.test(source);
}

export function registerMarkdownMathPlugins(plugins: PluggableList): void {
  const changed = mathPlugins !== plugins;
  mathPlugins = plugins;
  if (changed) {
    notifyListeners();
  }
}

export function getMarkdownMathPlugins(): PluggableList | null {
  return mathPlugins;
}

export function loadMarkdownMathPlugins(): Promise<PluggableList> {
  if (mathPlugins) {
    return Promise.resolve(mathPlugins);
  }
  loadPromise ??= (async () => {
    try {
      const [mod] = await Promise.all([
        import("./markdown-math-rehype.js"),
        typeof window !== "undefined"
          ? import("./styles/katex.css")
          : Promise.resolve(),
      ]);
      registerMarkdownMathPlugins(mod.markdownMathRehypePlugins);
      return mod.markdownMathRehypePlugins;
    } catch (error) {
      loadPromise = null;
      throw error;
    }
  })();
  return loadPromise;
}

export function useMarkdownMathPlugins(source: string): PluggableList {
  const needsMath = hasPossibleMathSyntax(source);
  const plugins = useSyncExternalStore(
    subscribe,
    getMarkdownMathPlugins,
    getMarkdownMathPlugins,
  );
  useEffect(() => {
    if (needsMath && !plugins) {
      void loadMarkdownMathPlugins();
    }
  }, [needsMath, plugins]);
  return needsMath && plugins ? plugins : EMPTY_PLUGINS;
}

// Keep Node SSR tests synchronous without pulling KaTeX into the browser entry.
if (!import.meta.env && typeof window === "undefined") {
  const mod = await import("./markdown-math-rehype.js");
  registerMarkdownMathPlugins(mod.markdownMathRehypePlugins);
}
