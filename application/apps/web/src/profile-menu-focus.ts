/** A hidden Human menu entry has a visible equivalent after sidebar reflow.
 * Only restore that exact entry; unrelated modal origins keep their own rules. */
export function visibleProfileMenuTrigger(origin: HTMLElement) {
  const selector =
    ".sidebar button.profile-trigger, .sidebar button.profile-compact, .sidebar button.profile-settings";
  const profileOrigin = origin.matches(selector);
  if (!profileOrigin && !origin.matches(".sidebar .appearance-trigger"))
    return null;
  const visible = (button: HTMLElement) =>
    button.getClientRects().length > 0 &&
    getComputedStyle(button).visibility !== "hidden" &&
    !button.matches(":disabled");
  const app = origin.closest(".app");
  if (!app) return null;
  return (
    (profileOrigin
      ? [...app.querySelectorAll<HTMLElement>(selector)].find(visible)
      : undefined) ??
    // Settings and notifications close the narrow drawer when opened. The
    // menu entry is hidden at dismissal; return to the button that opens it.
    [
      ...app.querySelectorAll<HTMLElement>(
        '.topbar button.mobile-nav-trigger[aria-controls="workspace-sidebar"]',
      ),
    ].find(visible) ??
    null
  );
}
