import type { ApplicationCatalogEntry } from "../../../packages/core/src/applications.js";

/** Application identity is independent of the host's selected accent palette.
 * An installed author's own image always takes precedence over bundled art. */
export const applicationIdentities = {
  dialogue: {
    id: "morphz.dialogue",
    view: "objects",
    field: ["#54d2ff", "#1458e0"],
    foreground: ["#ffffff", "#ceffff"],
    symbol: ["#1653dc", "#2a9aff"],
  },
  inbox: {
    id: "morphz.inbox",
    view: "objects",
    field: ["#ff9060", "#d72352"],
    foreground: ["#ffffff", "#ffd4c3"],
    symbol: ["#d72352", "#ff9060"],
  },
  objects: {
    id: "morphz.objects",
    view: "objects",
    field: ["#998aff", "#3f28b5"],
    foreground: ["#ffffff", "#c7faff"],
    symbol: ["#6353ee", "#56dfff"],
  },
  projects: {
    id: "morphz.projects",
    view: "objects",
    field: ["#62e4af", "#007561"],
    foreground: ["#ffffff", "#b3f6d7"],
    symbol: ["#099377", "#62e2be"],
  },
  terminal: {
    id: "morphz.terminal",
    view: "terminal",
    field: ["#566883", "#10172a"],
    foreground: ["#f7fbff", "#63ffcd"],
    symbol: ["#27354a", "#63ffcd"],
  },
  monitor: {
    id: "morphz.monitor",
    view: "monitor",
    field: ["#127b98", "#072439"],
    foreground: ["#ffffff", "#bfffff"],
    symbol: ["#095066", "#53ffc0"],
  },
  cognition: {
    id: "morphz.cognition",
    view: "cognition",
    field: ["#667dff", "#251665"],
    foreground: ["#ffffff", "#cfffff"],
    symbol: ["#32cbe8", "#84faff"],
  },
  browser: {
    id: "morphz.browser",
    view: "browser",
    field: ["#38bdf8", "#122f8a"],
    foreground: ["#ffffff", "#c4fcff"],
    symbol: ["#1d6ce0", "#ff5268"],
  },
  reader: {
    id: "morphz.reader",
    view: "reader",
    field: ["#ffca50", "#eb5018"],
    foreground: ["#ffffff", "#ffd38c"],
    symbol: ["#eb5018", "#ff6745"],
  },
  studio: {
    id: "morphz.script-studio",
    view: "script-studio",
    field: ["#d899ff", "#5a21bc"],
    foreground: ["#ffffff", "#eeeaff"],
    symbol: ["#7740dc", "#9951fa"],
  },
  writing: {
    id: "morphz.writing",
    view: "writing",
    field: ["#56ead2", "#006c79"],
    foreground: ["#ffffff", "#8fede4"],
    symbol: ["#08797a", "#ffa525"],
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
