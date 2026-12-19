// Main-process task pages own their WebContents. They never replace, attach
// to or borrow a reference from the Human's visible webview.
const { BrowserWindow } = require("electron");
const { randomUUID } = require("node:crypto");
const { join } = require("node:path");
const { createAccountCookieTracker } = require("./browser-cookie.cjs");
const { browserURL } = require("./browser.cjs");
const { profileFor } = require("./browser-profile.cjs");
const { pageAction } = require("./browser-page.cjs");
const {
  beginEffect,
  canObserve,
  finishEffect,
} = require("./browser-effect.cjs");
const { webPreferences } = require("./security.cjs");
const { TaskFiles } = require("./browser-files.cjs");

function sameSite(url, site, center) {
  try {
    return new URL(browserURL(url, center)).origin === site;
  } catch {
    return false;
  }
}
function deadline(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("browser command deadline")),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}
function identity(boot) {
  return JSON.stringify([boot.centerId, boot.principalId, boot.csrfToken]);
}
function taskOwner(owner, task, boot) {
  return JSON.stringify([
    identity(boot),
    owner,
    task.site,
    task.purpose,
    task.account ?? null,
  ]);
}
function rejection(reason) {
  return { rejected: true, reason };
}
class TaskPage {
  constructor(manager, settings, site, owner, parent) {
    this.manager = manager;
    this.owner = owner;
    this.settings = settings;
    this.site = site;
    this.pageId = randomUUID();
    this.epoch = randomUUID();
    this.parent = parent;
    this.dirty = false;
    this.busy = false;
    this.nav = 0;
    this.status = "agent";
    this.needsCheck = false;
    this.window = new BrowserWindow({
      show: false,
      width: 1180,
      height: 840,
      autoHideMenuBar: true,
      webPreferences: {
        ...webPreferences,
        preload: join(__dirname, "browser-task-edits.cjs"),
        partition: settings.partition,
        backgroundThrottling: false,
        disableDialogs: true,
        safeDialogs: true,
        devTools: true,
      },
    });
    const web = (this.web = this.window.webContents);
    web.ipc.on("browser:task-edited", (event) => {
      if (!this.disposed && event.senderFrame === web.mainFrame)
        this.dirty = true;
    });
    const id = web.id;
    settings.routes.set(id, this);
    const accept = (url) => sameSite(url, this.site, manager.center);
    const navigate = (e, url) => {
      const address = typeof url === "string" ? url : e.url;
      if (!accept(address)) {
        e.preventDefault();
        this.reason = "outside_site";
      }
    };
    web.on("will-navigate", navigate);
    web.on("will-redirect", (e, url, _inPage, main) => {
      if (main ?? e.isMainFrame) navigate(e, url);
    });
    web.on("did-start-navigation", (details) => {
      if (!details.isMainFrame) return;
      this.epoch = randomUUID();
      this.world = undefined;
      this.nav++;
    });
    web.on("did-navigate-in-page", (_e, url, main) => {
      if (main) {
        this.epoch = randomUUID();
        this.world = undefined;
        if (!accept(url)) this.pause("outside_site");
      }
    });
    web.on("did-navigate", (_e, url) => {
      this.dirty = false;
      if (!accept(url)) this.pause("outside_site");
    });
    web.on("render-process-gone", () => this.pause("renderer_lost"));
    web.on("before-input-event", () => {
      this.dirty = true;
      this.pause("human_input");
    });
    web.on("before-mouse-event", (_e, input) => {
      if (input.type === "mouseDown" || input.type === "mouseWheel")
        this.pause("human_input");
    });
    web.setWindowOpenHandler(({ url, postBody }) => {
      if (!postBody && this.authorized() && accept(url) && this.dispatching) {
        const child = manager.create(
          settings,
          site,
          owner,
          this.pageId,
          this.workspace,
        );
        if (child) {
          child.mode = this.mode;
          this.popup = child.pageId;
          void child.load(url).catch(() => child.pause("popup_failed"));
        } else this.reason = "page_limit";
      } else this.reason = "new_window_needs_review";
      return { action: "deny" };
    });
    this.hostname = new URL(site).hostname;
    this.account = createAccountCookieTracker((_domain, removed) => {
      if (removed || this.loaded)
        this.pause(this.awaitingLogin() ? "login_required" : "account_changed");
    });
    this.cookieChanged = (_event, cookie, cause, removed) => {
      const domain = cookie.domain?.replace(/^\./, "");
      const host = this.hostname;
      if (!domain || (domain !== host && !host.endsWith("." + domain))) return;
      this.account.observe({ cookie, cause, removed });
    };
    settings.profile.cookies.on("changed", this.cookieChanged);
    this.window.on("close", (e) => {
      if (!this.disposed && !this.stopped) {
        e.preventDefault();
        this.window.hide();
      }
    });
    const unsubscribe = settings.access.subscribe((allowed) => {
      if (!allowed && this.status === "agent") this.pause("browser_disabled");
    });
    web.once("destroyed", () => {
      unsubscribe();
      this.disposed = true;
      manager.files.revoke(this);
      settings.routes.delete(id);
      settings.profile.cookies.removeListener("changed", this.cookieChanged);
      this.account.dispose();
      manager.remove(this);
    });
    web.debugger.on("detach", () => {
      if (!this.disposed) this.pause("debugger_detached");
    });
  }
  request(details) {
    if (
      details.resourceType === "mainFrame" &&
      !sameSite(details.url, this.site, this.manager.center)
    ) {
      this.reason = "outside_site";
      return false;
    }
    if (this.status === "human") return true;
    if (this.status !== "agent") return false;
    const write = !["GET", "HEAD", "OPTIONS"].includes(details.method);
    if (write) {
      if (this.account.pending(this.hostname)) return false;
      if (
        !sameSite(details.url, this.site, this.manager.center) ||
        !["interact", "submit", "publish", "upload"].includes(this.mode) ||
        (["mainFrame", "subFrame"].includes(details.resourceType) &&
          !["submit", "publish"].includes(this.mode))
      ) {
        this.reason = "submission_blocked";
        return false;
      }
    }
    return true;
  }
  download(item) {
    return this.manager.files.accept(this, item);
  }
  async load(url) {
    if (!sameSite(url, this.site, this.manager.center))
      throw new Error("outside_site");
    await deadline(this.web.loadURL(url), 10000);
    await this.settle();
    this.loaded = true;
  }
  async settle() {
    if (!this.web.isLoadingMainFrame()) return;
    const { promise, resolve } = Promise.withResolvers();
    this.web.once("did-stop-loading", resolve);
    this.web.once("destroyed", resolve);
    try {
      await deadline(promise, 5000);
    } finally {
      this.web.removeListener("did-stop-loading", resolve);
      this.web.removeListener("destroyed", resolve);
    }
  }
  authorized() {
    return (
      !this.disposed &&
      this.status === "agent" &&
      this.manager.live &&
      this.settings.access.enabled &&
      !this.account.pending(this.hostname)
    );
  }
  pause(reason) {
    if (this.disposed) return;
    if (reason === "account_changed") this.changedAccount = true;
    if (this.status === "human" && reason === "human_input") return;
    this.status = "human";
    this.reason = reason;
    this.epoch = randomUUID();
    this.manager.files.revoke(this);
    this.world = undefined;
  }
  awaitingLogin() {
    return (
      this.status === "human" &&
      this.reason === "login_required" &&
      !this.changedAccount &&
      !this.stopped
    );
  }
  async confirmLogin(epoch, authorize = this.manager.boot.bind(this.manager)) {
    const current = () =>
      !this.disposed &&
      this.manager.live &&
      this.settings.access.enabled &&
      this.awaitingLogin() &&
      epoch === this.epoch &&
      !this.busy &&
      !this.account.pending(this.hostname) &&
      !this.web.isLoadingMainFrame() &&
      sameSite(this.web.getURL(), this.site, this.manager.center);
    if (!current()) return false;
    const code =
      "(" +
      pageAction.toString() +
      ")(" +
      JSON.stringify({ type: "checkLogin", site: this.site }) +
      ")";
    const result = await deadline(
      this.web.executeJavaScriptInIsolatedWorld(1005, [{ code }]),
      3000,
    );
    if (!result?.ready || !current()) return false;
    const boot = await authorize();
    if (!current() || JSON.parse(this.owner)[0] !== identity(boot))
      return false;
    this.reason = undefined;
    return this.human("return");
  }
  human(action) {
    if (this.disposed) return false;
    if (action === "watch" || action === "take") {
      if (action === "take") this.pause("human_input");
      this.window.show();
    } else if (action === "return") {
      if (
        !this.settings.access.enabled ||
        this.status !== "human" ||
        this.reason === "login_required" ||
        this.stopped ||
        this.changedAccount ||
        this.account.pending(this.hostname) ||
        this.busy ||
        this.web.isLoadingMainFrame() ||
        !sameSite(this.web.getURL(), this.site, this.manager.center)
      )
        return false;
      this.epoch = randomUUID();
      this.status = "agent";
      this.world = undefined;
      this.needsCheck = true;
      this.reason = undefined;
    } else if (action === "hide") this.window.hide();
    else if (action === "stop") {
      this.pause("human_stop");
      this.stopped = true;
      if (!this.dirty) this.close();
    } else return false;
    return true;
  }
  close() {
    if (this.disposed) return;
    this.disposed = true;
    this.manager.files.revoke(this);
    if (!this.window.isDestroyed()) this.window.destroy();
  }
  state() {
    const url = this.web.getURL();
    const readable = this.authorized();
    return {
      pageId: this.pageId,
      epoch: this.epoch,
      parent: this.parent,
      controller: this.status,
      url:
        readable &&
        url.length <= 4000 &&
        sameSite(url, this.site, this.manager.center)
          ? url
          : undefined,
      title: readable ? this.web.getTitle().slice(0, 300) : undefined,
      loading: this.web.isLoadingMainFrame(),
      reason: this.reason,
      popup: this.popup,
      needsCheck: this.needsCheck,
      pendingVerification: this.pendingVerification,
      dirty: this.dirty,
    };
  }
  async evaluate(code, returnByValue = true) {
    const debug = this.web.debugger,
      epoch = this.epoch;
    if (!debug.isAttached()) debug.attach("1.3");
    if (!this.world) {
      const { frameTree } = await debug.sendCommand("Page.getFrameTree");
      if (!sameSite(frameTree.frame.url, this.site, this.manager.center))
        throw new Error("page_changed");
      const { executionContextId } = await debug.sendCommand(
        "Page.createIsolatedWorld",
        { frameId: frameTree.frame.id, worldName: "MorphzTask" },
      );
      if (!this.authorized() || epoch !== this.epoch)
        throw new Error("stale_page");
      this.world = executionContextId;
    }
    if (!this.authorized() || epoch !== this.epoch)
      throw new Error("control_changed");
    const { result, exceptionDetails } = await debug.sendCommand(
      "Runtime.evaluate",
      {
        expression: code,
        contextId: this.world,
        returnByValue,
        awaitPromise: true,
      },
    );
    if (exceptionDetails) throw new Error("page_operation_failed");
    return returnByValue ? result.value : result;
  }
  async run(task, requestId) {
    const command = task.command,
      type = command.type;
    if (this.account.pending(this.hostname))
      await this.account.settled(this.hostname);
    if (this.busy) return rejection("page_busy");
    if (!this.authorized() || this.epoch !== task.epoch)
      return rejection("page_or_control_changed");
    if (
      !sameSite(this.web.getURL(), this.site, this.manager.center) ||
      this.web.isLoadingMainFrame()
    )
      return rejection("navigation_pending");
    if (!canObserve(this, command)) return rejection("reconcile_first");
    if (type === "close") {
      if (this.dirty || this.export)
        return rejection("unsaved_changes_or_download");
      this.close();
      return { closed: true, pageId: this.pageId };
    }
    this.busy = true;
    this.reason = undefined;
    this.popup = undefined;
    this.mode = task.mode;
    try {
      if (type === "file") {
        const file = this.manager.files.get(this, command.file);
        return { ...file.info, path: file.path };
      }
      if (type === "navigate") {
        if (this.dirty) return rejection("unsaved_changes");
        await this.load(command.url);
        return { navigated: true };
      }
      const op = {
        ...command,
        site: this.site,
        mode: task.mode,
        filesAllowed: true,
        type:
          type === "download"
            ? "click"
            : type === "upload"
              ? "resolveFile"
              : type,
      };
      const code =
        "(" +
        pageAction.toString() +
        ")(" +
        JSON.stringify(op) +
        "," +
        JSON.stringify(randomUUID()) +
        ")";
      this.dispatching = !["snapshot", "wait"].includes(type);
      beginEffect(this, task, requestId);
      let result;
      if (type === "download")
        result = await this.manager.files.start(this, () =>
          this.evaluate(code),
        );
      else if (type === "upload")
        result = await this.manager.files.upload(this, command.file, code);
      else result = await this.evaluate(code);
      if (this.dispatching) await this.settle();
      if (this.account.pending(this.hostname))
        await this.account.settled(this.hostname);
      if (
        !this.authorized() ||
        (task.epoch !== this.epoch && ["snapshot", "wait"].includes(type))
      )
        return { unknown: true, reason: "control_changed" };
      if (result?.reason === "login_required") this.pause(result.reason);
      if (this.authorized() && task.epoch === this.epoch)
        finishEffect(this, task, result);
      if (result?.rejected) return result;
      if (type === "snapshot" && !command.cursor) this.needsCheck = false;
      if (["fill", "upload", "drag", "key"].includes(type)) this.dirty = true;
      if (result?.unknown) this.needsCheck = true;
      return result;
    } catch (error) {
      const msg = error instanceof Error ? error.message : "";
      if (
        msg &&
        (msg.includes("快照已过期") ||
          msg.includes("不能由 Agent 填写") ||
          msg.includes("不能接受此值") ||
          msg.includes("不是输入框") ||
          msg.includes("不能更换筛选条件") ||
          msg.includes("需要文件输入框"))
      ) {
        return { rejected: true, reason: msg };
      }
      this.needsCheck = true;
      return { unknown: true, reason: "observe_before_continuing" };
    } finally {
      this.busy = false;
      this.dispatching = false;
    }
  }
}
class BrowserTasks {
  constructor(boot, center) {
    this.boot = boot;
    this.center = center;
    this.live = true;
    this.pages = new Map();
    this.groups = new Map();
    this.workspaces = new Map();
    this.files = new TaskFiles();
  }
  create(settings, site, owner, parent, workspace) {
    if (!this.live || !settings.access.enabled || this.pages.size >= 64) return;
    const page = new TaskPage(this, settings, site, owner, parent);
    this.pages.set(page.pageId, page);
    page.workspace = workspace;
    const groupByProject = this.workspaces.get(workspace) ?? {};
    page.before = groupByProject.tail;
    if (page.before) page.before.after = page;
    else groupByProject.head = page;
    groupByProject.tail = page;
    this.workspaces.set(workspace, groupByProject);
    const group = this.groups.get(owner) || {};
    page.prev = group.last;
    if (page.prev) page.prev.next = page;
    else group.first = page;
    group.last = page;
    this.groups.set(owner, group);
    return page;
  }
  remove(page) {
    if (!this.pages.delete(page.pageId)) return;
    const project = this.workspaces.get(page.workspace);
    if (page.before) page.before.after = page.after;
    else project.head = page.after;
    if (page.after) page.after.before = page.before;
    else project.tail = page.before;
    if (!project.head) this.workspaces.delete(page.workspace);
    page.before = page.after = undefined;
    const group = this.groups.get(page.owner);
    if (page.prev) page.prev.next = page.next;
    else group.first = page.next;
    if (page.next) page.next.prev = page.prev;
    else group.last = page.prev;
    if (!group.first) {
      this.groups.delete(page.owner);
      this.files.release(page.owner);
    }
    page.next = page.prev = undefined;
  }
  async perform(owner, task, requestId = randomUUID()) {
    if (!this.live) return rejection("disconnected");
    const boot = await this.boot();
    if (!this.live || boot.principalId !== owner.principalId)
      return rejection("account_changed");
    const settings = profileFor(boot, this.center);
    if (!settings.access.enabled) return rejection("browser_disabled");
    const key = taskOwner(owner, task, boot),
      cmd = task.command;
    if (cmd.type === "pages") {
      let p = cmd.cursor
        ? this.pages.get(cmd.cursor)
        : this.groups.get(key)?.first;
      if (cmd.cursor && (!p || p.owner !== key))
        return rejection("cursor_expired");
      const pages = [];
      let bytes = 0;
      while (p && pages.length < (cmd.limit ?? 8)) {
        const item = p.state();
        bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
        if (bytes > 48000 && pages.length) break;
        pages.push(item);
        p = p.next;
      }
      return { pages, nextCursor: p?.pageId ?? null };
    }
    let page = this.pages.get(task.pageId);
    let result;
    if (cmd.type === "open") {
      if (!sameSite(cmd.url, task.site, this.center))
        return rejection("outside_site");
      page = this.create(
        settings,
        task.site,
        key,
        undefined,
        this.workspace(boot, owner.projectId),
      );
      if (!page) return rejection("page_limit");
      page.mode = task.mode;
      try {
        await page.load(cmd.url);
        result = { opened: true };
      } catch {
        const why = page.reason || "load_failed";
        page.close();
        return rejection(why);
      }
    } else {
      if (!page || page.owner !== key) return rejection("page_unavailable");
      try {
        result = await deadline(page.run(task, requestId), 11000);
      } catch {
        page.pause("timeout");
        return { unknown: true, reason: "timeout" };
      }
    }
    if (page.account.pending(page.hostname))
      await page.account.settled(page.hostname);
    if (!this.live || identity(await this.boot()) !== identity(boot)) {
      page.pause("account_changed");
      return { unknown: true, reason: "account_changed" };
    }
    if (page.disposed)
      return result.closed ? result : { unknown: true, reason: "page_closed" };
    if (!page.authorized())
      return {
        ...(result?.rejected ? { rejected: true } : { unknown: true }),
        pageId: page.pageId,
        reason: page.reason || "human_control",
      };
    return { ...result, page: page.state() };
  }
  workspace(boot, projectId) {
    return JSON.stringify([identity(boot), projectId]);
  }
  async menu(projectId, authorize, window, cursor) {
    const { Menu } = require("electron");
    const key = this.workspace(await authorize(), projectId);
    if (!this.live || window.isDestroyed()) return;
    let page = cursor ? this.pages.get(cursor) : this.workspaces.get(key)?.head;
    const items = [];
    while (page && page.workspace === key && items.length < 10) {
      const entry = page,
        epoch = page.epoch;
      const command = (label, action, enabled = true) => ({
        label,
        enabled,
        click: async () => {
          try {
            const boot = await authorize();
            if (
              this.live &&
              key === this.workspace(boot, projectId) &&
              entry.epoch === epoch &&
              !entry.disposed
            ) {
              if (action === "login")
                await entry.confirmLogin(epoch, authorize);
              else entry.human(action);
            }
          } catch {
            /* The workspace changed while the native menu was open. */
          }
        },
      });
      const text = page.web
        .getTitle()
        .replace(/[\r\n\t]/g, " ")
        .slice(0, 60);
      const login = page.awaitingLogin();
      const account = JSON.parse(page.owner)[4];
      const status = login
        ? "等待登录"
        : page.changedAccount
          ? "账号已变化"
          : page.stopped
            ? "已停止"
            : page.status === "human"
              ? "已接管"
              : "协助中";
      const actions = [
        { label: new URL(page.site).host, enabled: false },
        ...(login && account
          ? [{ label: "任务账号 · " + account, enabled: false }]
          : []),
        { type: "separator" },
        command("查看网页", "watch"),
        page.status === "agent"
          ? command("我来接管", "take")
          : command(
              login ? "确认账号并交还" : "交还给 Morphz",
              login ? "login" : "return",
              page.settings.access.enabled && !page.changedAccount && !page.stopped && !page.busy,
            ),
        ...(page.window.isVisible() ? [command("收起窗口", "hide")] : []),
        { type: "separator" },
        command(
          page.dirty ? "停止协助并保留页面" : "停止并关闭页面",
          "stop",
          !page.stopped,
        ),
      ];
      items.push({
        label: (text || new URL(page.site).host) + "  ·  " + status,
        submenu: actions,
      });
      page = page.after;
    }
    if (!items.length)
      items.push({ label: "当前项目没有任务页", enabled: false });
    if (page && page.workspace === key) {
      const next = page.pageId;
      items.push({
        label: "更多任务页…",
        click: () =>
          void this.menu(projectId, authorize, window, next).catch(() => {}),
      });
    }
    Menu.buildFromTemplate(items).popup({ window });
  }
  shutdown() {
    this.live = false;
    for (const page of this.pages.values()) page.close();
  }
}
module.exports = { BrowserTasks };
