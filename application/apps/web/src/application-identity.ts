import type { ApplicationCatalogEntry } from "../../../packages/core/src/applications.js";

/** Application identity is independent of the host's selected accent palette.
 * An installed author's own image always takes precedence over bundled art. */
export const applicationIdentities = {
  dialogue: {
    id: "morphz.dialogue",
    view: "objects",
    field: ["#3c9be8", "#2768cf"],
    foreground: ["#ffffff", "#eef5ff"],
    symbol: ["#226ed4", "#7ee4ff"],
  },
  inbox: {
    id: "morphz.inbox",
    view: "objects",
    field: ["#ee7572", "#cc4862"],
    foreground: ["#ffffff", "#eef5ff"],
    symbol: ["#cf495d", "#ffb78e"],
  },
  objects: {
    id: "morphz.objects",
    view: "objects",
    field: ["#7c6ee6", "#5848cc"],
    foreground: ["#ffffff", "#eef5ff"],
    symbol: ["#5c4cd4", "#bfa6ff"],
  },
  projects: {
    id: "morphz.projects",
    view: "objects",
    field: ["#3ec28c", "#218e6b"],
    foreground: ["#ffffff", "#eef5ff"],
    symbol: ["#208c68", "#8ef0be"],
  },
  terminal: {
    id: "morphz.terminal",
    view: "terminal",
    field: ["#5a6e87", "#35455c"],
    foreground: ["#ffffff", "#6ce8c4"],
    symbol: ["#35455c", "#6ce8c4"],
  },
  monitor: {
    id: "morphz.monitor",
    view: "monitor",
    field: ["#29adb8", "#1c7b96"],
    foreground: ["#ffffff", "#eef5ff"],
    symbol: ["#1b8096", "#7af0f2"],
  },
  code: {
    id: "morphz.code",
    view: "code",
    field: ["#237c99", "#244a87"],
    foreground: ["#ffffff", "#eef5ff"],
    symbol: ["#176485", "#89ffdb"],
  },
  routines: {
    id:"morphz.routines",
    view:"routines",
    field:["#ff9966","#c33a62"],
    foreground:["#ffffff","#ffedd9"],
    symbol:["#c34737","#ffb888"],
  },
  cognition: {
    id: "morphz.cognition",
    view: "cognition",
    field: ["#5c6ee0", "#4348bf"],
    foreground: ["#ffffff", "#eef5ff"],
    symbol: ["#436be0", "#6ee8ff"],
  },
  collaborators: {
    id: "morphz.collaborators",
    view: "collaborators",
    field: ["#df6b9e", "#ad3d78"],
    foreground: ["#ffffff", "#eef5ff"],
    symbol: ["#b84380", "#ffc2df"],
  },
  keychain: {
    id: "morphz.keychain",
    view: "keychain",
    field: ["#d9a441", "#9b6b1f"],
    foreground: ["#ffffff", "#fff8e8"],
    symbol: ["#8c5b14", "#ffe49e"],
  },
  browser: {
    id: "morphz.browser",
    view: "browser",
    field: ["#4790e8", "#2b5cb8"],
    foreground: ["#ffffff", "#eef5ff"],
    symbol: ["#2b5cb8", "#ea5c6c"],
  },
  reader: {
    id: "morphz.reader",
    view: "reader",
    field: ["#eba049", "#cf7234"],
    foreground: ["#ffffff", "#eef5ff"],
    symbol: ["#cf7234", "#e35e4f"],
  },
  studio: {
    id: "morphz.script-studio",
    view: "script-studio",
    field: ["#ac75e8", "#7948bf"],
    foreground: ["#ffffff", "#eef5ff"],
    symbol: ["#7c52cc", "#e4baff"],
  },
  writing: {
    id: "morphz.writing",
    view: "writing",
    field: ["#2bb8a8", "#1a8488"],
    foreground: ["#ffffff", "#eef5ff"],
    symbol: ["#178886", "#82f5d8"],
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
