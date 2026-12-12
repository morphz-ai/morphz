import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { setImmediate as flush } from "node:timers/promises";
import test from "node:test";
import {
  ComputerViewer,
  activeWindowJob,
  nextSurface,
  observedSurface,
  showSources,
  siblingTabs,
  windowPoint,
  type ComputerSource,
  type ViewerState,
} from "../apps/web/src/features/execution/computer-viewer.js";
import {
  computerRequest,
  type ComputerReceipt,
  type ComputerRequest,
} from "../packages/core/src/computer-use.js";
import { jobSchema } from "../packages/core/src/execution.js";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";
import { localAccess } from "../packages/core/src/model.js";
import { platformRuntimeHostFixture } from "./platform-runtime-host-fixture.js";

const source: ComputerSource = {
  jobId: "job-1",
  scope: { projectId: "p", artifactId: null, threadId: "t" },
  thread: "t",
  target: "Mac",
};
const viewer = "a".repeat(32),
  epoch = "b".repeat(32),
  key = "c".repeat(32),
  frame = "d".repeat(32);
const open = {
  action: "open",
  jobId: source.jobId,
  scope: source.scope,
} as const;
const view = { action: "view", thumbnail: false } as const;
const agent = { epoch, controller: "agent", jpeg: "abc" } as const;
const human = { epoch, controller: "human", jpeg: "abc", frame } as const;

test("Web and remote Desktop send computer commands as authenticated, non-retryable POSTs", async () => {
  const seen: Request[] = [];
  const transport = new HttpApplicationClient(
    "https://workspace.invalid",
    async (input, init) => {
      seen.push(new Request(input, init));
      return new Response(JSON.stringify({ message: "lost acknowledgement" }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      });
    },
  );
  const data = {
    action: "send",
    viewer,
    command: { action: "hand_back", key },
  };
  await assert.rejects(
    transport.call("execution.computer", data, {
      identityGeneration: "owner-csrf",
    }),
  );
  assert.equal(seen.length, 1);
  const req = seen[0]!;
  assert.equal(req.url, "https://workspace.invalid/api/executions/computer");
  assert.equal(req.method, "POST");
  assert.equal(req.cache, "no-store");
  assert.equal(req.redirect, "error");
  assert.equal(req.credentials, "include");
  assert.ok(Array.from(req.headers.values()).includes("owner-csrf"));
  assert.deepEqual(await req.json(), data);
});

test("a viewer is bound to an existing execution, without self-declared targets or identity", () => {
  assert.deepEqual(computerRequest.parse(open), open);
  for (const obj of [
    { ...open, target: "other" },
    { ...open, principal: "owner" },
    { ...open, scope: { ...source.scope, jobId: "j" } },
    { action: "close", viewer: "old" },
    { action: "send", viewer, command: { action: "take", epoch, force: true } },
  ]) {
    assert.equal(computerRequest.safeParse(obj).success, false);
  }
  const send = (sequence: number, x: number) =>
    computerRequest.safeParse({
      action: "send",
      viewer,
      command: {
        action: "input",
        key,
        frame,
        sequence,
        input: { action: "click", x, y: 0.3 },
      },
    }).success;
  assert.equal(send(1, 0), true);
  for (const x of [-1, 1, NaN, Infinity]) assert.equal(send(1, x), false);
  assert.equal(send(0, 0.2), false);
});

test("only a successful observation after the last release enables viewing", () => {
  const job = (action: string, n: number, status = "succeeded") =>
    jobSchema.parse({
      id: "j" + n,
      revision: 1,
      session_id: "s",
      context_id: "c",
      thread_id: "t",
      target_id: "mac",
      status,
      tool_name: "computer_use",
      computer_action: action,
      created_at: String(n),
      updated_at: String(n),
    });
  const first = job("observe", 1),
    release = job("release", 2),
    latest = job("observe", 3);
  assert.equal(activeWindowJob([first, release]), undefined);
  assert.equal(activeWindowJob([release, first]), undefined);
  assert.equal(activeWindowJob([latest, first, release]), latest);
  assert.equal(
    activeWindowJob([job("observe", 4, "waiting_approval")]),
    undefined,
  );
  assert.equal(
    activeWindowJob([{ ...latest, cancel_requested_at: "now" }]),
    undefined,
  );
  assert.equal(activeWindowJob([{ ...latest, tool_name: "read" }]), undefined);
});

test("tab and window previews follow a single authenticated task without changing node or route", () => {
  const window = jobSchema.parse({
    id: "win",
    session_id: "s",
    context_id: "c",
    thread_id: "t",
    target_id: "mac",
    revision: 1,
    tool_name: "computer_use",
    computer_action: "observe",
    computer_surface: "a".repeat(64),
    status: "succeeded",
    created_at: "2026-12-13T00:00:00Z",
    updated_at: "2026-12-13T00:00:00Z",
  });
  const tab = jobSchema.parse({
    ...window,
    id: "tab",
    tool_name: "browser_use",
    computer_action: "tab",
    computer_surface: "b".repeat(64),
    created_at: "2026-12-13T00:00:01Z",
  });
  const initial = {
    ...source,
    jobId: "win",
    observed: observedSurface(window),
  };
  const first = { ...tab, computer_tab: "d".repeat(64) };
  const second = {
    ...first,
    id: "two",
    computer_tab: "e".repeat(64),
    computer_surface: "f".repeat(64),
  };
  const old = { ...first, id: "prior", created_at: "2026-12-13T00:00:00Z" };
  const visible = [
    first,
    second,
    old,
    { ...second, id: "x", computer_tab: "0".repeat(64), target_id: "another" },
  ];
  assert.deepEqual(
    new Set(siblingTabs(first, visible).map((j) => j.id)),
    new Set(["tab", "two"]),
  );
  for (const interaction_action of ["navigate", "close"]) {
    const retired = {
      ...first,
      id: "closed",
      interaction_action,
      computer_action: undefined,
      computer_surface: undefined,
      created_at: "2026-12-13T00:00:04Z",
    };
    assert.equal(activeWindowJob([old, first, retired]), undefined);
    assert.deepEqual(siblingTabs(second, [...visible, retired]), [second]);
  }
  const sources = [first, second].map((j) => ({
    ...initial,
    jobId: j.id,
    observed: observedSurface(j),
  }));
  assert.ok(sources[0] && sources[1]);
  const tiles = showSources([sources[1]], sources);
  assert.equal(tiles.length, 2);
  assert.equal(tiles[0], sources[1]);
  assert.equal(showSources(tiles, [sources[0]]).length, 2);
  assert.equal(
    nextSurface(
      sources[0],
      [{ ...second, created_at: "2026-12-13T00:00:03Z" }],
      true,
      true,
    ),
    undefined,
  );
  assert.equal(activeWindowJob([window, tab]), tab);
  assert.equal(nextSurface(initial, [tab])?.jobId, "tab");
  const submillisecond = {
    ...tab,
    created_at: "2026-12-13T08:00:00.000000001+08:00",
  };
  const moved = nextSurface(initial, [submillisecond]);
  assert.equal(moved?.jobId, "tab");
  assert.equal(nextSurface(moved!, [window]), undefined);
  for (const created_at of [window.created_at, "invalid"])
    assert.equal(nextSurface(initial, [{ ...tab, created_at }]), undefined);
  const watching = nextSurface(initial, [tab])!;
  const fresh = { ...tab, id: "fresh", created_at: "2026-12-13T00:00:02Z" };
  assert.equal(nextSurface(watching, [fresh]), undefined);
  assert.equal(nextSurface(watching, [fresh], true)?.jobId, "fresh");
  assert.equal(
    nextSurface(watching, [{ ...fresh, target_id: "other" }], true),
    undefined,
  );
  assert.equal(nextSurface(nextSurface(initial, [tab])!, [window]), undefined);
  assert.equal(
    activeWindowJob([{ ...tab, target_id: "browser-edge-123" }]),
    undefined,
  );
  const standalone = { ...first, target_id: "browser-edge-" + "f".repeat(64) };
  assert.equal(activeWindowJob([standalone]), standalone);
  assert.equal(
    activeWindowJob([{ ...standalone, computer_tab: undefined }]),
    undefined,
  );
  assert.equal(
    activeWindowJob([{ ...standalone, computer_surface: undefined }]),
    undefined,
  );
  assert.equal(
    activeWindowJob([{ ...window, target_id: standalone.target_id }]),
    undefined,
  );
  assert.equal(nextSurface(initial, [standalone]), undefined);
  for (const attr of [
    "session_id",
    "context_id",
    "thread_id",
    "target_id",
    "tool_name",
  ]) {
    assert.equal(
      nextSurface(initial, [{ ...tab, [attr]: "other" }]),
      undefined,
    );
  }
  assert.equal(
    nextSurface(initial, [
      { ...tab, computer_surface: window.computer_surface },
    ]),
    undefined,
  );
});

test("click mapping removes letterboxing and rejects both margins", () => {
  const rect = { left: 50, top: 20, width: 200, height: 200 };
  const image = { width: 800, height: 400 };
  assert.deepEqual(windowPoint(rect, image, 150, 120), { x: 0.5, y: 0.5 });
  assert.equal(windowPoint(rect, image, 150, 21), undefined);
  assert.equal(windowPoint(rect, image, 150, 171), undefined);
  assert.equal(
    windowPoint(rect, { width: 400, height: 800 }, 60, 120),
    undefined,
  );
  assert.equal(windowPoint(rect, image, 250, 120), undefined);
});

function client(
  send: (
    request: Extract<ComputerRequest, { action: "send" }>["command"],
  ) => Promise<ComputerReceipt>,
) {
  const requests: ComputerRequest[] = [];
  let latest: ViewerState = { mine: false, busy: false };
  const stream = new ComputerViewer(
    source,
    async (request) => {
      requests.push(request);
      if (request.action === "open") return { viewer };
      if (request.action === "close") return {};
      return send(request.command);
    },
    (state) => (latest = state),
  );
  return { stream, requests, state: () => latest };
}
const names = (requests: ComputerRequest[]) =>
  requests.map((r) => (r.action === "send" ? r.command.action : r.action));

test("one visible frame at a time, stop on hide and discard late pixels", async () => {
  let finish!: (receipt: ComputerReceipt) => void;
  const deferred = new Promise<ComputerReceipt>((resolve) => {
    finish = resolve;
  });
  const { stream, requests, state } = client(async (command) => {
    assert.deepEqual(command, {
      action: "view",
      thumbnail: true,
      key: undefined,
    });
    return deferred;
  });
  stream.thumbnail = true;
  try {
    assert.deepEqual(requests, []);
    stream.setVisible(true);
    stream.setVisible(true);
    await flush();
    assert.deepEqual(names(requests), ["open", "view"]);
    stream.setVisible(false);
    finish(agent);
    await flush();
    assert.equal(state().receipt, undefined);
    assert.deepEqual(names(requests), ["open", "view", "close"]);
  } finally {
    stream.close();
  }
});

test("only reuse unchanged pixels from this window, quality and control epoch", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const image = {
    epoch,
    controller: "agent",
    preview_id: frame,
    width: 256,
    height: 180,
    source: { window: "window", app: "test", title: "A" },
  } as const;
  for (const other of [
    { preview_id: key },
    { epoch: key },
    { source: { ...image.source, window: "B" } },
    { width: 480 },
  ]) {
    let i = 0;
    const { stream, requests, state } = client(async (command) => {
      assert.equal(command.action, "view");
      assert.equal(command.previous, i === 0 ? undefined : frame);
      i++;
      if (i === 1) return { ...image, jpeg: "initial" };
      return { ...image, unchanged: true, ...(i === 3 ? other : {}) };
    });
    try {
      stream.setVisible(true);
      await flush();
      t.mock.timers.tick(150);
      await flush();
      assert.equal(state().receipt?.jpeg, "initial");
      assert.equal(state().receipt?.unchanged, true);
      t.mock.timers.tick(150);
      await flush();
      assert.equal(state().receipt, undefined);
      assert.match(state().error ?? "", /已过期/);
      assert.deepEqual(names(requests), [
        "open",
        "view",
        "view",
        "view",
        "close",
      ]);
    } finally {
      stream.close();
    }
  }
});

test("closing in control pauses the window, never silently hands it back", async () => {
  const { stream, requests, state } = client(async (command) => {
    if (command.action === "take") return { controller: "human", epoch, key };
    if (command.action === "pause") return { controller: "paused", epoch };
    assert.equal(command.action, "view");
    return command.key ? human : agent;
  });
  try {
    stream.setVisible(true);
    await flush();
    assert.equal(await stream.control({ action: "key", key: "save" }), false);
    assert.equal(await stream.control("take"), true);
    await flush();
    assert.equal(state().mine, true);
    stream.close();
    await flush();
    assert.deepEqual(names(requests), [
      "open",
      "view",
      "take",
      "view",
      "pause",
      "close",
    ]);
  } finally {
    stream.close();
  }
});

test("an ambiguous write is issued once only, against the displayed frame", async () => {
  const { stream, requests, state } = client(async (command) => {
    if (command.action === "take") return { controller: "human", epoch, key };
    if (command.action === "view") return command.key ? human : agent;
    if (command.action === "input") throw new Error("delivery unknown");
    return {};
  });
  try {
    stream.setVisible(true);
    await flush();
    await stream.control("take");
    await flush();
    const shown = "4".repeat(32);
    assert.equal(
      await stream.control({ action: "click", x: 0.5, y: 0.5 }, shown),
      false,
    );
    await flush();
    assert.equal(state().mine, false);
    assert.equal(state().error, "delivery unknown");
    assert.deepEqual(requests[4], {
      action: "send",
      viewer,
      command: {
        action: "input",
        key,
        frame: shown,
        sequence: 1,
        input: { action: "click", x: 0.5, y: 0.5 },
      },
    });
    assert.deepEqual(names(requests).slice(4), ["input", "pause", "close"]);
  } finally {
    stream.close();
  }
});

test("explicit handback requires an acknowledgement and immediately disables input", async () => {
  const { stream, requests, state } = client(async (command) => {
    if (command.action === "take") return { controller: "human", epoch, key };
    if (command.action === "view") return command.key ? human : agent;
    if (command.action === "hand_back") return { controller: "agent", epoch };
    if (command.action === "stop") return { controller: "stopped", epoch };
    throw new Error("unexpected command");
  });
  try {
    stream.setVisible(true);
    await flush();
    await stream.control("take");
    await flush();
    assert.equal(await stream.control("hand_back"), true);
    assert.equal(state().mine, false);
    await flush();
    assert.equal(await stream.control({ action: "key", key: "save" }), false);
    assert.equal(await stream.control("stop"), true);
    await flush();
    assert.equal(state().receipt?.controller, "stopped");
    assert.deepEqual(names(requests), [
      "open",
      "view",
      "take",
      "view",
      "hand_back",
      "view",
      "stop",
      "close",
    ]);
  } finally {
    stream.close();
  }
});

test("application viewers cannot cross human identities or outlive their close", async () => {
  const f = await platformRuntimeHostFixture();
  try {
    const other = { ...localAccess, principalId: "other-owner" };
    const result = await f.runtime.computerOperation(open, localAccess);
    assert.ok(result.viewer);
    const close = { action: "close", viewer: result.viewer } as const;
    await assert.rejects(
      f.runtime.computerOperation(close, other),
      /连接已结束/,
    );
    await assert.rejects(
      f.runtime.computerOperation(close, {
        ...localAccess,
        actantId: "other-human",
      }),
      /连接已结束/,
    );
    await f.runtime.computerOperation(close, localAccess);
    await assert.rejects(
      f.runtime.computerOperation(
        { action: "send", viewer: result.viewer, command: view },
        localAccess,
      ),
      /连接已结束/,
    );
    await assert.rejects(
      f.session().executionComputer({
        ...open,
        scope: {
          artifactId: null,
          threadId: "child",
          runtime: {
            sessionId: "s",
            contextId: "c",
            delegation: {
              id: "d",
              requestEventId: "event",
              parentSessionId: "parent",
              parentContextId: "pc",
              parentThreadId: "pt",
            },
          },
        },
      }),
      /委派/,
    );
  } finally {
    await f.close();
  }
});

test("the native floating picture accepts exactly one armed, blank child from its owner", () => {
  const { computerPictureOptions, armPicture } = createRequire(import.meta.url)(
    "../apps/desktop/computer-picture.cjs",
  );
  const origin = "morphz://app";
  const owner = { getURL: () => origin + "/index.html" };
  const request = {
    url: "about:blank",
    frameName: armPicture(owner),
    features: "popup",
    disposition: "new-window",
  };
  const options = (overrides: Record<string, unknown> = {}, contents = owner) =>
    computerPictureOptions({ ...request, ...overrides }, contents, origin);
  for (const override of [
    { features: "popup,foo" },
    { disposition: "foreground-tab" },
    { postBody: {} },
    { frameName: "not-armed" },
    { url: origin + "/" },
  ])
    assert.equal(options(override).action, "deny");
  assert.equal(options({}, { ...owner }).action, "deny");
  const allowed = options();
  assert.equal(allowed.action, "allow");
  assert.equal(allowed.overrideBrowserWindowOptions.alwaysOnTop, true);
  assert.equal(
    allowed.overrideBrowserWindowOptions.webPreferences.nodeIntegration,
    false,
  );
  assert.equal(
    allowed.overrideBrowserWindowOptions.webPreferences.sandbox,
    true,
  );
  assert.equal(options().action, "deny");
});

test("takeover gestures stay inside the displayed image, and cannot read the OS clipboard", () => {
  const valid = (input: unknown) =>
    computerRequest.safeParse({
      action: "send",
      viewer,
      command: { action: "input", frame, key, sequence: 1, input },
    }).success;
  for (const action of ["double_click", "right_click", "hover", "long_press"]) {
    assert.equal(valid({ action, x: 0.4, y: 0.5 }), true);
    assert.equal(valid({ action, x: 0.4, y: 1 }), false);
  }
  const drag = { action: "drag", x: 0, y: 0, end_x: 0.2, end_y: 0.3 };
  assert.equal(valid(drag), true);
  assert.equal(valid({ ...drag, end_x: -0.1 }), false);
  assert.equal(valid({ ...drag, end_x: 0, end_y: 0 }), false);
  assert.equal(valid({ action: "menu_item", index: 0 }), true);
  assert.equal(valid({ action: "menu_item", index: -1 }), false);
  assert.equal(
    valid({ action: "shortcut", key: "z", modifiers: ["command", "shift"] }),
    true,
  );
  for (const input of [
    { action: "horizontal_scroll", x: 0.4, y: 0.3, delta: 0 },
    { action: "shortcut", key: "z", modifiers: ["command", "command"] },
    { action: "shortcut", key: "z", modifiers: ["unknown"] },
    { action: "shortcut", key: "delete_all", modifiers: ["command"] },
    { action: "clipboard_read" },
    { action: "clipboard_write", text: "s" },
    { action: "launch", bundle_id: "com.apple.TextEdit" },
    { action: "focus", window: "other" },
  ])
    assert.equal(valid(input), false, JSON.stringify(input));
});
