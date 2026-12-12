import type { ApplicationCatalogEntry } from "../../../packages/core/src/applications.js";

/** Application identity is independent of the host's selected accent palette.
 * An installed author's own image always takes precedence over bundled art. */
export const applicationIdentities = {
  dialogue: {
    id: "morphz.dialogue",
    view: "objects",
    field: ["#2ea9df", "#1a6fc4"],
    foreground: ["#ffffff", "#d2f0ff"],
    symbol: ["#1b7fd0", "#7cd4fb"],
  },
  inbox: {
    id: "morphz.inbox",
    view: "objects",
    field: ["#e55f7c", "#c2355a"],
    foreground: ["#ffffff", "#ffd9e2"],
    symbol: ["#cf3f64", "#ff9bb1"],
  },
  objects: {
    id: "morphz.objects",
    view: "objects",
    field: ["#4f6df5", "#3549c7"],
    foreground: ["#ffffff", "#dde4ff"],
    symbol: ["#3f58dc", "#98abff"],
  },
  projects: {
    id: "morphz.projects",
    view: "objects",
    field: ["#28a86b", "#177c4e"],
    foreground: ["#ffffff", "#cff5e1"],
    symbol: ["#1b8a57", "#7fe0b0"],
  },
  terminal: {
    id: "morphz.terminal",
    view: "terminal",
    field: ["#4b596b", "#273342"],
    foreground: ["#ffffff", "#cbd9e8"],
    symbol: ["#4b596b", "#a4b8cf"],
  },
  monitor: {
    id: "morphz.monitor",
    view: "monitor",
    field: ["#0ea5a4", "#0d5d6b"],
    foreground: ["#ffffff", "#c4f4f1"],
    symbol: ["#0d7c86", "#67e8de"],
  },
  browser: {
    id: "morphz.browser",
    view: "browser",
    field: ["#268bff", "#1655dd"],
    foreground: ["#ffffff", "#bfe3ff"],
    symbol: ["#246eea", "#78bdff"],
  },
  reader: {
    id: "morphz.reader",
    view: "reader",
    field: ["#ffab45", "#f9792d"],
    foreground: ["#ffffff", "#ffe3c5"],
    symbol: ["#ed842b", "#ffbc70"],
  },
  studio: {
    id: "morphz.script-studio",
    view: "script-studio",
    field: ["#a06cff", "#7050e8"],
    foreground: ["#ffffff", "#e7dcff"],
    symbol: ["#8659ec", "#c4a5ff"],
  },
  writing: {
    id: "morphz.writing",
    view: "writing",
    field: ["#249e91", "#147374"],
    foreground: ["#ffffff", "#c7ece3"],
    symbol: ["#147374", "#a3e3d8"],
  },
} as const;

export type ApplicationIdentity = keyof typeof applicationIdentities;

export function applicationIdentity(
  app: ApplicationCatalogEntry,
): ApplicationIdentity | undefined {
  if (app.iconImage || app.ui.type !== "builtin") return undefined;
  const view = app.ui.view;
  return (Object.keys(applicationIdentities) as ApplicationIdentity[]).find(
    (name) => {
      const identity = applicationIdentities[name];
      return identity.id === app.id && identity.view === view;
    },
  );
}
