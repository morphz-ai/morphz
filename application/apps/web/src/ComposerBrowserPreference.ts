import {
  browserNodeId,
  browserProfileId,
} from "../../../packages/core/src/execution-files.js";
import type { SessionExecutionTarget } from "../../../packages/core/src/session-permissions.js";
import { scopedStorage } from "./local-preferences.js";

// Remember just the selected browser's public identity on this device.
// Only the current Session's authorized target list can provide a new route.
export function browserRoutePreference(center: string, principal: string) {
  const storage = scopedStorage(JSON.stringify([center, principal]));
  const key = "composer-browser-route";
  const saved = storage.readLocal<{ id?: string; profile?: string } | null>(
    key,
    null,
  );
  let id = browserNodeId.safeParse(saved?.id).data;
  let profile = browserProfileId.safeParse(saved?.profile).data;
  return {
    remember(target: SessionExecutionTarget) {
      if (
        !target.browserProfileId ||
        !browserNodeId.safeParse(target.id).success
      )
        return;
      if (id === target.id && profile === target.browserProfileId) return;
      id = target.id;
      profile = target.browserProfileId;
      try {
        storage.writeLocal(key, { id, profile });
      } catch {
        // Browser storage may be blocked. Keep the hint in this window only.
      }
    },
    resolve(preferred: string, targets: SessionExecutionTarget[]) {
      if (
        !profile ||
        preferred !== id ||
        targets.some((t) => t.id === preferred)
      )
        return preferred;
      const matches = targets.filter(
        (target) =>
          target.browserProfileId === profile &&
          browserNodeId.safeParse(target.id).success &&
          (target.status === "online" || target.status === "ready"),
      );
      return matches.length === 1 ? matches[0]!.id : preferred;
    },
  };
}
