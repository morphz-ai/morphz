import { createContext, useContext } from "react";
import type { z } from "zod";
import {
  inProcessSdkLimits,
  measurePrivateStoreJsonBytes,
  type AppInvalidationBus,
  type AppPrivateStore,
  type InProcessAppHostContext,
} from "../../../../packages/cognitive-app-sdk/src/in-process.js";
import { createAppInvalidationBus } from "./code-sdk-host.js";

/** Create a namespaced browser private store bound to app, tenant center and principal. */
export function createBuiltinAppPrivateStore(
  appId: string,
  centerId: string,
  principalId: string,
): AppPrivateStore {
  const prefix = `morphz:builtin-app:${appId}:${centerId}:${principalId}:`;

  function fullKey(key: string) {
    return `${prefix}${key}`;
  }

  return {
    get<T>(key: string, schema: z.ZodType<T>): T | null {
      if (typeof window === "undefined") return null;
      try {
        const raw = window.localStorage.getItem(fullKey(key));
        if (!raw) return null;
        const result = schema.safeParse(JSON.parse(raw));
        return result.success ? result.data : null;
      } catch {
        return null;
      }
    },
    set<T>(key: string, value: T, schema: z.ZodType<T>): void {
      if (typeof window === "undefined") return;
      const checked = schema.parse(value);
      const bytes = measurePrivateStoreJsonBytes(checked);
      if (bytes > inProcessSdkLimits.maxPrivateStoreBytes) {
        throw new Error(
          `Builtin app private store entry exceeds ${inProcessSdkLimits.maxPrivateStoreBytes} bytes.`,
        );
      }
      try {
        window.localStorage.setItem(fullKey(key), JSON.stringify(checked));
      } catch {
        // Quota errors must never disrupt active views.
      }
    },
    remove(key: string): void {
      if (typeof window === "undefined") return;
      try {
        window.localStorage.removeItem(fullKey(key));
      } catch {
        // Ignore storage errors.
      }
    },
    clear(): void {
      if (typeof window === "undefined") return;
      try {
        const toDelete: string[] = [];
        for (let i = 0; i < window.localStorage.length; i++) {
          const item = window.localStorage.key(i);
          if (item && item.startsWith(prefix)) toDelete.push(item);
        }
        for (const item of toDelete) window.localStorage.removeItem(item);
      } catch {
        // Ignore storage errors.
      }
    },
  };
}

/** Construct an InProcessAppHostContext for built-in applications (Writer/Reader/ScriptStudio/Code). */
export function createBuiltinAppHostContext(options: {
  readonly appId: string;
  readonly version: string;
  readonly centerId: string;
  readonly principalId: string;
  readonly invalidation?: AppInvalidationBus;
}): InProcessAppHostContext {
  return {
    appId: options.appId,
    version: options.version,
    privateStore: createBuiltinAppPrivateStore(
      options.appId,
      options.centerId,
      options.principalId,
    ),
    invalidation: options.invalidation ?? createAppInvalidationBus(),
  };
}

const BuiltinAppHostReactContext = createContext<InProcessAppHostContext | null>(
  null,
);

export const BuiltinAppHostProvider = BuiltinAppHostReactContext.Provider;

export function useBuiltinAppHostContext(): InProcessAppHostContext | null {
  return useContext(BuiltinAppHostReactContext);
}
