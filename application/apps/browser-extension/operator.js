import { z } from "zod";
import { extensionOwner } from "../../packages/core/src/browser-extension.ts";
import { browserNodeId } from "../../packages/core/src/execution-files.ts";
import { computerCommand } from "../../packages/core/src/computer-use.ts";
import { operatorDisconnected, viewTab } from "./driver.js";

const secret = z
  .string()
  .min(1)
  .max(8192)
  .regex(/^[!-~]+$/);
const credential = z
  .object({
    nodeId: browserNodeId,
    token: z.string().regex(/^mzv1-[a-f0-9]{64}$/),
    csrfToken: secret,
    duplex: z.literal(true).optional(),
  })
  .strict();
const nonce = z.string().regex(/^[0-9a-f]{32}$/);
const packet = z
  .object({
    id: nonce,
    work: z
      .object({ job: z.string().min(1).max(512), owner: extensionOwner })
      .strict(),
    window: z
      .string()
      .startsWith("tab:")
      .transform((s) => s.slice(4))
      .pipe(z.uuid()),
    command: z.preprocess((c) => {
      // Rust serializes absent Control::View.key as null.
      if (c?.action === "view" && c.key === null)
        return { ...c, key: undefined };
      return c;
    }, computerCommand),
  })
  .strict();

export function tabRequest(data, target) {
  const { work, window: pageId, command } = packet.parse(data);
  if (
    work.owner.target !== target ||
    !["view", "take", "hand_back", "pause", "stop", "input"].includes(
      command.action,
    ) ||
    command.menu_offset != null ||
    ["focus", "menu_item"].includes(command.input?.action)
  ) {
    throw new Error("invalid_tab_operation");
  }
  return { ...work, viewer: { pageId, command } };
}

// Only the verified connector can deliver a tab-scoped ticket. Ask Chromium
// for an internal port to that exact document; replies never touch the page.
export function operatorChannel(target, sender, key) {
  const tabId = sender.tab.id;
  const { documentId, url } = sender;
  let generation = 0,
    connection,
    closed = false;
  function retire() {
    generation++;
    const current = connection;
    connection = undefined;
    if (current) {
      current.abort.abort();
      current.port.disconnect();
      operatorDisconnected(target);
    }
  }
  function changed(id, change) {
    if (
      id === tabId &&
      (change.pinned === false || (change.url && change.url !== url))
    )
      retire();
  }
  chrome.tabs.onUpdated.addListener(changed);

  async function start(auth, version) {
    const [tab, doc] = await Promise.all([
      chrome.tabs.get(tabId),
      chrome.webNavigation.getFrame({ tabId, frameId: 0 }),
    ]);
    if (
      closed ||
      generation !== version ||
      !tab.pinned ||
      tab.incognito ||
      doc?.documentId !== documentId ||
      doc.url !== url
    )
      return;
    const port = chrome.tabs.connect(tabId, {
      documentId,
      name: "tab-operator-" + key + ":" + target,
    });
    const state = (connection = { port, abort: new AbortController(), auth });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (state === connection) retire();
    });
    port.onMessage.addListener((message) => {
      if (state !== connection) return;
      if (message?.lost === true) {
        state.abort.abort();
        state.abort = new AbortController();
        operatorDisconnected(target);
        return;
      }
      const { signal } = state.abort;
      const id = message?.id;
      if (!nonce.safeParse(id).success) return;
      void (async () => {
        let result;
        try {
          const request = tabRequest(message, target);
          result = {
            Ok: await viewTab(
              request,
              AbortSignal.any([signal, AbortSignal.timeout(5500)]),
            ),
          };
        } catch {
          result = {
            Err: "The task tab is no longer available for this operation",
          };
        }
        if (state === connection && !signal.aborted)
          port.postMessage({ id, result });
      })().catch(() => {
        if (state === connection) retire();
      });
    });
    port.postMessage(auth);
  }
  return {
    update(value) {
      if (closed) return;
      const auth = credential.safeParse(value).data;
      if (auth?.nodeId !== target) return retire();
      if (
        connection?.auth.token === auth.token &&
        connection.auth.duplex === auth.duplex &&
        connection.auth.csrfToken === auth.csrfToken
      )
        return;
      retire();
      const version = generation;
      void start(auth, version).catch(() => {
        if (generation === version) retire();
      });
    },
    close() {
      closed = true;
      chrome.tabs.onUpdated.removeListener(changed);
      retire();
    },
  };
}
