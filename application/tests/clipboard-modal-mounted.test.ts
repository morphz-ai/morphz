import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Browser } from "@playwright/test";
import { createServer, transformWithOxc, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";

test("copyText copies pairing code inside a modal <dialog> when async clipboard rejects or is unavailable", async (context) => {
  const cacheDir = await mkdtemp(join(tmpdir(), "morphz-clipboard-modal-"));
  let server: ViteDevServer | undefined, browser: Browser | undefined;
  context.after(async () => {
    try {
      await browser?.close();
    } finally {
      try {
        await server?.close();
      } finally {
        await rm(cacheDir, { recursive: true, force: true });
      }
    }
  });

  const source = `
import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { copyText } from '/src/clipboard-text.ts';

const events = [];
let mode = 'reject';
const originalClipboard = Object.getOwnPropertyDescriptor(Navigator.prototype, 'clipboard');
function installClipboard(nextMode) {
  mode = nextMode;
  if (mode === 'unavailable') {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
  } else {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async () => {
          throw new Error('Desktop clipboard denied');
        },
      },
    });
  }
}
installClipboard('reject');

document.execCommand = (command) => {
  const active = document.activeElement;
  events.push({
    command,
    activeTag: active ? active.tagName : null,
    insideOpenDialog: Boolean(active && active.closest('dialog[open]')),
    value: active && 'value' in active ? active.value : null,
    selectionStart: active && 'selectionStart' in active ? active.selectionStart : null,
    selectionEnd: active && 'selectionEnd' in active ? active.selectionEnd : null,
  });
  return Boolean(active && active.tagName === 'TEXTAREA' && active.value === 'ABCD-1234');
};

function App() {
  const dialogRef = useRef(null);
  const [copied, setCopied] = useState(false);
  const [err, setErr] = useState('');
  useEffect(() => {
    dialogRef.current?.showModal();
  }, []);
  return (
    <dialog ref={dialogRef}>
      <button
        id="copy-pairing-code"
        type="button"
        onClick={() => {
          setErr('');
          void copyText('ABCD-1234')
            .then(() => setCopied(true))
            .catch((cause) => setErr(cause instanceof Error ? cause.message : String(cause)));
        }}
      >
        {copied ? '已复制' : '复制配对码'}
      </button>
      <span id="copy-error">{err}</span>
    </dialog>
  );
}

createRoot(document.getElementById('root')).render(<App />);
Reflect.set(window, 'clipboardModalFixture', {
  events,
  setMode: (nextMode) => {
    events.length = 0;
    installClipboard(nextMode);
  },
  bodyInertSanityCheck: () => {
    const bodyInput = document.createElement('textarea');
    bodyInput.value = 'ABCD-1234';
    document.body.append(bodyInput);
    bodyInput.focus({ preventScroll: true });
    const focused = document.activeElement === bodyInput;
    bodyInput.remove();
    return focused;
  },
  remainingTextareas: () => document.querySelectorAll('textarea').length,
  activeId: () => document.activeElement?.id ?? null,
});
`;

  server = await createServer({
    configFile: false,
    root: resolve("apps/web"),
    cacheDir,
    optimizeDeps: {
      entries: [resolve("apps/web/src/clipboard-text.ts")],
      include: ["react", "react-dom/client", "react/jsx-runtime"],
    },
    plugins: [
      react(),
      {
        name: "clipboard-modal-fixture",
        resolveId(id) {
          if (id === "/__clipboard_modal.tsx") return "\0" + id;
        },
        async load(id) {
          if (id === "\0/__clipboard_modal.tsx")
            return transformWithOxc(source, "clipboard-modal.tsx");
        },
        configureServer(vite) {
          vite.middlewares.use(async (request, response, next) => {
            if (request.url !== "/__clipboard_modal") return next();
            response.setHeader("Content-Type", "text/html");
            response.end(
              await vite.transformIndexHtml(
                request.url,
                '<!doctype html><html><head><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="/__clipboard_modal.tsx"></script></body></html>',
              ),
            );
          });
        },
      },
    ],
    server: { host: "127.0.0.1", port: 0, fs: { allow: [resolve(".")] } },
  });
  await server.listen();
  const address = server.httpServer!.address();
  assert.ok(address && typeof address !== "string");

  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.MORPHZ_TEST_BROWSER_EXECUTABLE || undefined,
  });
  const page = await browser.newPage({ viewport: { width: 640, height: 480 } });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto(`http://127.0.0.1:${address.port}/__clipboard_modal`);
  const copyButton = page.locator("#copy-pairing-code");
  await copyButton.waitFor();

  // 1. Sanity proof: while <dialog>.showModal() is open, document.body is inert so a textarea appended to body cannot focus.
  const bodyFocused = await page.evaluate(() =>
    Reflect.get(window, "clipboardModalFixture").bodyInertSanityCheck(),
  );
  assert.equal(
    bodyFocused,
    false,
    "document.body must be inert while native showModal() dialog is open",
  );

  // 2. When navigator.clipboard.writeText rejects (Desktop permission model), copyText falls back inside dialog[open].
  await copyButton.click();
  await page.waitForFunction(
    () =>
      document.querySelector("#copy-pairing-code")?.textContent === "已复制",
  );
  const rejectResult = await page.evaluate(() => {
    const f = Reflect.get(window, "clipboardModalFixture");
    return {
      events: f.events.slice(),
      remainingTextareas: f.remainingTextareas(),
      activeId: f.activeId(),
      error: document.querySelector("#copy-error")?.textContent ?? "",
    };
  });
  assert.deepEqual(rejectResult.events, [
    {
      command: "copy",
      activeTag: "TEXTAREA",
      insideOpenDialog: true,
      value: "ABCD-1234",
      selectionStart: 0,
      selectionEnd: 9,
    },
  ]);
  assert.equal(rejectResult.remainingTextareas, 0);
  assert.equal(rejectResult.activeId, "copy-pairing-code");
  assert.equal(rejectResult.error, "");

  // 3. When navigator.clipboard is undefined (e.g. non-HTTPS origin), copyText still succeeds via modal-safe fallback.
  await page.evaluate(() =>
    Reflect.get(window, "clipboardModalFixture").setMode("unavailable"),
  );
  await copyButton.click();
  const unavailableEvents = await page.evaluate(
    () => Reflect.get(window, "clipboardModalFixture").events,
  );
  assert.deepEqual(unavailableEvents, [
    {
      command: "copy",
      activeTag: "TEXTAREA",
      insideOpenDialog: true,
      value: "ABCD-1234",
      selectionStart: 0,
      selectionEnd: 9,
    },
  ]);
  assert.deepEqual(errors, []);
});
