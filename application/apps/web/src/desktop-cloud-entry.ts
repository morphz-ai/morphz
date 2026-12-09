import { useCallback, useEffect, useState } from "react";

export const DESKTOP_CLOUD_ENTRY_STORAGE_KEY =
  "morphz:desktop:show-sidebar-cloud-entry";
export const DESKTOP_CLOUD_ENTRY_CHANGE_EVENT =
  "morphz:desktop-cloud-entry-pref-changed";

export function readShowDesktopCloudEntry(): boolean {
  if (typeof window === "undefined") return true;
  try {
    return window.localStorage.getItem(DESKTOP_CLOUD_ENTRY_STORAGE_KEY) !== "false";
  } catch {
    return true;
  }
}

export function writeShowDesktopCloudEntry(visible: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      DESKTOP_CLOUD_ENTRY_STORAGE_KEY,
      visible ? "true" : "false",
    );
  } catch {}
  try {
    window.dispatchEvent(
      new CustomEvent<boolean>(DESKTOP_CLOUD_ENTRY_CHANGE_EVENT, {
        detail: visible,
      }),
    );
  } catch {}
}

export function useShowDesktopCloudEntry(): [
  boolean,
  (visible: boolean) => void,
] {
  const [visible, setVisible] = useState<boolean>(() =>
    readShowDesktopCloudEntry(),
  );

  useEffect(() => {
    const sync = () => setVisible(readShowDesktopCloudEntry());
    const onCustom = (event: Event) => {
      const detail = (event as CustomEvent<boolean | undefined>).detail;
      if (typeof detail === "boolean") {
        setVisible(detail);
      } else {
        sync();
      }
    };
    const onStorage = (event: StorageEvent) => {
      if (
        event.key === DESKTOP_CLOUD_ENTRY_STORAGE_KEY ||
        event.key === null
      ) {
        sync();
      }
    };
    window.addEventListener(DESKTOP_CLOUD_ENTRY_CHANGE_EVENT, onCustom);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(DESKTOP_CLOUD_ENTRY_CHANGE_EVENT, onCustom);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const update = useCallback((next: boolean) => {
    setVisible(next);
    writeShowDesktopCloudEntry(next);
  }, []);

  return [visible, update];
}
