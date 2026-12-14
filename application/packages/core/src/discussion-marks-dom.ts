import type {
  DiscussionDirectoryCursor,
  DiscussionSummary,
} from "./comment-discussion-controller.js";

export type DiscussionMark = DiscussionSummary & { text?: string };
export type PassageSource<Q> = { key: string; quote: Q };
export type PassageMark = {
  key: string;
  id: string;
  quote: unknown;
  count: number;
  more: boolean;
  unread?: boolean;
  x: number;
  y: number;
  height?: number;
  preview: string;
};
type Owner<Q> = {
  selector: string;
  describe(root: HTMLElement): PassageSource<Q> | null;
  read(
    quote: Q,
    signal: AbortSignal,
  ): Promise<{
    items: DiscussionSummary[];
    nextCursor: DiscussionDirectoryCursor | null;
  }>;
  range(root: HTMLElement, mark: DiscussionMark): Range | null;
  open(id: string, quote: Q, point: { x: number; y: number }): void;
};
type SourcePage<Q> = {
  source: PassageSource<Q>;
  items: DiscussionMark[];
  loaded: boolean;
  more: boolean;
  revision: number;
  read?: AbortController;
};
type MeasuredLine = {
  onLine: boolean;
  right: number;
  minTop: number;
  maxBottom: number;
};

const OVERLAY_VISIBILITY_SELECTOR =
  ".exchange-surface, .application-dock-slot, .exchange-controls-slot, .workspace-inspector, dialog, [popover]";

/** Visible, already-loaded sources own their independent first metadata page.
 * Scrolling does layout work only; it never drains a directory or transcript.
 * The owner retires all requests on scope/permission change. */
export class DiscussionMarks<Q> {
  private roots = new Map<HTMLElement, PassageSource<Q>>();
  private ids = new WeakMap<HTMLElement, number>();
  private serial = 0;
  private visible = new Set<HTMLElement>();
  private pages = new Map<string, SourcePage<Q>>();
  private listeners = new Set<() => void>();
  private intersections?: IntersectionObserver;
  private mutations?: MutationObserver;
  private rootMutations?: MutationObserver;
  private resize?: ResizeObserver;
  private frame = 0;
  private transitionFollowUp = 0;
  private running = false;
  private online = true;
  private inFlight = 0;
  private clickRanges: {
    range: Range;
    root: HTMLElement;
    source: PassageSource<Q>;
    id: string;
  }[] = [];
  private highlightName = `morphz-discussions-${Math.random().toString(36).slice(2)}`;
  private unread = new Set<string>();
  private observedOverlays = new Set<Element>();
  private geometryEpoch = 0;
  private rootContentEpoch = new WeakMap<HTMLElement, number>();
  private rootGeometryEpoch = new WeakMap<HTMLElement, number>();
  private unreadVersion = 0;
  private lastHighlightSignature = "";
  private nodeIds = new WeakMap<Node, number>();
  private nodeSerial = 0;
  private rangeCache = new WeakMap<
    HTMLElement,
    {
      epoch: number;
      sourceKey: string;
      pageRevision: number;
      items: Map<string, Range | null>;
    }
  >();
  private lineRightCache = new WeakMap<
    HTMLElement,
    {
      contentEpoch: number;
      geometryEpoch: number;
      rootGeometryEpoch: number;
      width: number;
      zoom: number;
      hitSize: number;
      entries: Map<string, number>;
    }
  >();
  version = 0;
  marks: PassageMark[] = [];
  private owner: Owner<Q>;
  constructor(owner: Owner<Q>) {
    this.owner = owner;
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  snapshot = () => this.version;
  start() {
    this.running = true;
    this.intersections = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const root = entry.target as HTMLElement;
        if (entry.isIntersecting) this.visible.add(root);
        else this.visible.delete(root);
      }
      const visibleKeys = new Set(
        [...this.visible].map((root) => this.roots.get(root)?.key),
      );
      for (const [key, page] of this.pages)
        if (!visibleKeys.has(key)) page.read?.abort();
      this.pump();
      this.layout();
    });
    this.resize = new ResizeObserver(this.onResizeObserver);
    this.mutations = new MutationObserver((records) => {
      let relevant = false;
      const dirtyRoots = new Set<HTMLElement>();
      const markOwningRootDirty = (el: Element | null) => {
        for (let cur = el; cur instanceof HTMLElement; cur = cur.parentElement) {
          if (this.roots.has(cur)) dirtyRoots.add(cur);
        }
      };
      for (const record of records) {
        const recordEl =
          record.target instanceof Element
            ? record.target
            : record.target.parentElement;
        if (recordEl?.closest("[data-discussion-ui], [data-quote-ui]")) continue;
        relevant = true;
        if (record.type === "attributes") {
          const target = record.target as HTMLElement;
          if (
            record.attributeName === "data-text-source" ||
            record.attributeName === "data-text-offset" ||
            record.attributeName === "data-event-id"
          ) {
            if (target.matches(this.owner.selector)) this.discover(target);
            else if (this.roots.has(target)) this.unregister(target);
            dirtyRoots.add(target);
          } else {
            markOwningRootDirty(recordEl);
          }
          continue;
        }
        for (const node of record.addedNodes)
          if (node instanceof HTMLElement) this.discover(node);
        markOwningRootDirty(recordEl);
      }
      if (!relevant) return;
      for (const root of dirtyRoots) this.bumpRootContent(root);
      for (const root of this.roots.keys())
        if (!root.isConnected) this.unregister(root);
      this.observeOverlays();
      this.pump();
      this.layout();
    });
    this.mutations.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: [
        "data-text-source",
        "data-text-offset",
        "data-event-id",
        "data-interaction",
        "data-open",
        "data-expanded",
        "data-inspector-mode",
        "hidden",
        "open",
        "inert",
      ],
    });
    this.rootMutations = new MutationObserver(() => {
      this.geometryEpoch++;
      this.layout();
    });
    this.rootMutations.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-text-size", "data-appearance", "data-accent", "style"],
    });
    this.discover(document.body);
    this.observeOverlays();
    document.addEventListener("scroll", this.layout, true);
    document.addEventListener("toggle", this.layout, true);
    document.addEventListener("pointerover", this.onOverlayBoundary);
    document.addEventListener("pointerout", this.onOverlayBoundary);
    document.addEventListener("focusin", this.onOverlayBoundary);
    document.addEventListener("focusout", this.onOverlayBoundary);
    document.addEventListener("transitionrun", this.onOverlayTransition, true);
    document.addEventListener("transitionstart", this.onOverlayTransition, true);
    document.addEventListener("transitionend", this.onOverlayTransition, true);
    document.addEventListener("transitioncancel", this.onOverlayTransition, true);
    window.addEventListener("blur", this.onWindowBlur);
    window.addEventListener("resize", this.onWindowResize);
    document.addEventListener("click", this.click);
  }
  private contentEpoch(root: HTMLElement) {
    return this.rootContentEpoch.get(root) ?? 0;
  }
  private bumpRootContent(root: HTMLElement) {
    this.rootContentEpoch.set(root, this.contentEpoch(root) + 1);
  }
  private rootGeomEpoch(root: HTMLElement) {
    return this.rootGeometryEpoch.get(root) ?? 0;
  }
  private bumpRootGeometry(root: HTMLElement) {
    this.rootGeometryEpoch.set(root, this.rootGeomEpoch(root) + 1);
  }
  private unregister(root: HTMLElement) {
    root.removeAttribute("data-discussion-marked");
    this.intersections?.unobserve(root);
    this.resize?.unobserve(root);
    this.roots.delete(root);
    this.visible.delete(root);
    this.rootContentEpoch.delete(root);
    this.rootGeometryEpoch.delete(root);
    this.rangeCache.delete(root);
    this.lineRightCache.delete(root);
  }
  private discover(node: HTMLElement) {
    if (node.closest("[data-quote-ui], [data-discussion-ui]")) return;
    if (node.matches(this.owner.selector)) this.register(node);
    for (const root of node.querySelectorAll<HTMLElement>(this.owner.selector))
      this.register(root);
  }
  private register(root: HTMLElement) {
    if (!root.matches(this.owner.selector)) {
      if (this.roots.has(root)) this.unregister(root);
      return;
    }
    if (root.closest("[data-quote-ui], [data-discussion-ui]")) return;
    const source = this.owner.describe(root);
    if (!source) {
      if (this.roots.has(root)) this.unregister(root);
      return;
    }
    const previous = this.roots.get(root);
    if (previous?.key === source.key) return;
    root.removeAttribute("data-discussion-marked");
    this.roots.set(root, source);
    if (!this.ids.has(root)) this.ids.set(root, ++this.serial);
    this.intersections?.observe(root);
    this.resize?.observe(root);
  }
  private pump() {
    if (!this.running || !this.online) return;
    for (const root of this.visible) {
      if (this.inFlight >= 2) break;
      const source = this.roots.get(root);
      if (!source) continue;
      let page = this.pages.get(source.key);
      if (!page) {
        if (this.pages.size >= 64) {
          const visibleKeys = new Set(
            [...this.visible].map((root) => this.roots.get(root)?.key),
          );
          const evict = [...this.pages].find(
            ([key, page]) => !visibleKeys.has(key) && !page.read,
          );
          if (!evict) continue;
          this.pages.delete(evict[0]);
        }
        page = { source, items: [], loaded: false, more: false, revision: 0 };
        this.pages.set(source.key, page);
      }
      if (page.loaded || page.read) continue;
      const owned = page,
        read = new AbortController();
      owned.read = read;
      this.inFlight++;
      void this.owner
        .read(source.quote, read.signal)
        .then((result) => {
          if (
            !this.running ||
            read.signal.aborted ||
            this.pages.get(source.key) !== owned
          )
            return;
          if (
            result.items.length > 10 ||
            new TextEncoder().encode(JSON.stringify(result.items)).byteLength >
              2 * 1024 * 1024
          )
            throw Error("Discussion marker page exceeds its budget");
          // Keep accepted local additions that arrived while this page was held.
          const merged = new Map(owned.items.map((item) => [item.id, item]));
          for (const item of result.items)
            if (!merged.has(item.id)) merged.set(item.id, item);
          owned.items = [...merged.values()].slice(0, 10);
          owned.more = result.nextCursor !== null || merged.size > 10;
          owned.revision++;
        })
        .catch(() => {
          // A failed metadata read never erases known marks or claims absence.
        })
        .finally(() => {
          owned.loaded = !read.signal.aborted;
          owned.read = undefined;
          this.inFlight--;
          if (this.running) {
            this.pump();
            this.layout();
          }
        });
    }
  }
  accepted(source: PassageSource<Q>, mark: DiscussionMark) {
    if (!this.running) return;
    let page = this.pages.get(source.key);
    if (!page) {
      if (
        ![...this.visible].some(
          (root) => this.roots.get(root)?.key === source.key,
        )
      )
        return;
      if (this.pages.size >= 64) return;
      page = { source, items: [], loaded: false, more: false, revision: 0 };
      this.pages.set(source.key, page);
    }
    const existing = page.items.findIndex((item) => item.id === mark.id);
    if (existing >= 0) {
      page.items[existing] = mark;
      for (const [root, rootSource] of this.roots)
        if (rootSource.key === source.key) this.bumpRootContent(root);
    } else page.items.unshift(mark);
    if (page.items.length > 10) {
      page.items.length = 10;
      page.more = true;
    }
    page.revision++;
    this.layout();
  }
  connection(online: boolean) {
    if (this.online === online) return;
    this.online = online;
    if (!online) {
      for (const page of this.pages.values()) page.read?.abort();
      return;
    }
    for (const root of this.visible) {
      const key = this.roots.get(root)?.key,
        page = key && this.pages.get(key);
      if (page) page.loaded = false;
    }
    this.pump();
  }
  setUnread(ids: Iterable<string>) {
    this.unread = new Set(ids);
    this.unreadVersion++;
    this.layout();
  }
  private observeOverlays() {
    if (!this.resize) return;
    for (const el of this.observedOverlays) {
      if (!el.isConnected) {
        this.resize.unobserve(el);
        this.observedOverlays.delete(el);
      }
    }
    for (const el of document.querySelectorAll(
      ".exchange-surface, .exchange-panel, .workspace-inspector",
    )) {
      if (!this.observedOverlays.has(el)) {
        this.observedOverlays.add(el);
        this.resize.observe(el);
      }
    }
  }
  private collectActiveDockRects() {
    const rects: { slot: Element; panel: Element | null; rect: DOMRect }[] = [];
    for (const slot of document.querySelectorAll(".application-dock-slot")) {
      const style = getComputedStyle(slot);
      if (style.display === "none" || style.pointerEvents === "none") continue;
      const rect = slot.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        rects.push({ slot, panel: slot.closest(".primary-panel"), rect });
      }
    }
    return rects;
  }
  private isMarkOccluded(
    root: HTMLElement,
    x: number,
    y: number,
    hitSize: number,
    zoom = 1,
    activeDockRects?: { slot: Element; panel: Element | null; rect: DOMRect }[],
  ) {
    if (typeof document.elementsFromPoint !== "function") return false;
    const inExchange = !!root.closest(".exchange-surface");
    const inInspector = !!root.closest(".workspace-inspector");
    const inChrome = !!root.closest(".topbar, .sidebar");
    const inset = Math.min(hitSize / 4, Math.max(1, 2 * zoom));
    const midX = x + hitSize / 2;
    const midY = y + hitSize / 2;
    const points: [number, number][] = [
      [midX, midY],
      [x + inset, y + inset],
      [x + hitSize - inset, y + inset],
      [x + inset, y + hitSize - inset],
      [x + hitSize - inset, y + hitSize - inset],
      [midX, y + inset],
      [midX, y + hitSize - inset],
      [x + inset, midY],
      [x + hitSize - inset, midY],
    ];
    for (const [px, py] of points) {
      if (px < 0 || py < 0 || px > innerWidth || py > innerHeight) continue;
      const top = document
        .elementsFromPoint(px, py)
        .find((el) => !el.closest("[data-discussion-ui], .discussion-mark-layer"));
      if (!top) continue;
      if (
        !inExchange &&
        top.closest(".exchange-surface, .application-dock-slot")
      )
        return true;
      if (
        inExchange &&
        top.closest(
          ".exchange-controls-slot, .exchange-panel-header, .composer-dock, .application-dock-slot, .exchange-resizer",
        )
      )
        return true;
      if (
        (!inInspector && top.closest(".workspace-inspector")) ||
        top.closest(".workspace-inspector-controls")
      )
        return true;
      if (!inChrome && top.closest(".topbar, .sidebar")) return true;
      const modal = top.closest(
        "dialog[open], [popover]:popover-open, .theme-menu, .composer-options, .workspace-options-menu, .selection-actions, .reader-selection, .text-quote-editor, .text-quote-select",
      );
      if (modal && !modal.contains(root)) return true;
    }
    if (
      activeDockRects?.length &&
      !inInspector &&
      !inChrome &&
      !root.closest("dialog[open], [popover]:popover-open")
    ) {
      const rootPanel = root.closest(".primary-panel");
      for (const { slot, panel, rect } of activeDockRects) {
        if (slot.contains(root)) continue;
        if (panel && rootPanel && panel !== rootPanel) continue;
        if (
          x < rect.right &&
          x + hitSize > rect.left &&
          y < rect.bottom &&
          y + hitSize > rect.top
        ) {
          return true;
        }
      }
    }
    return false;
  }
  private overlayHost(node: EventTarget | null) {
    return node instanceof Element
      ? node.closest(OVERLAY_VISIBILITY_SELECTOR)
      : null;
  }
  private paintNow() {
    if (!this.running) return;
    if (this.frame) {
      cancelAnimationFrame(this.frame);
      this.frame = 0;
    }
    this.paint();
  }
  private scheduleFollowUpPaint() {
    if (!this.running) return;
    if (this.transitionFollowUp) cancelAnimationFrame(this.transitionFollowUp);
    this.transitionFollowUp = requestAnimationFrame(() => {
      if (!this.running) return;
      this.transitionFollowUp = requestAnimationFrame(() => {
        this.transitionFollowUp = 0;
        if (this.running) this.paint();
      });
    });
  }
  private onOverlayBoundary = (event: Event) => {
    if (!this.running) return;
    const from = this.overlayHost(event.target);
    const related =
      "relatedTarget" in event
        ? this.overlayHost((event as MouseEvent | FocusEvent).relatedTarget)
        : null;
    if (!from && !related) return;
    if (from === related) return;
    this.paintNow();
    this.layout();
    this.scheduleFollowUpPaint();
  };
  private onOverlayTransition = (event: Event) => {
    if (!this.running) return;
    if (!this.overlayHost(event.target)) return;
    if (event.type === "transitionrun" || event.type === "transitionstart") {
      this.paintNow();
      this.scheduleFollowUpPaint();
    }
    this.layout();
  };
  private onWindowBlur = () => {
    if (!this.running) return;
    this.layout();
  };
  private onResizeObserver = (entries: ResizeObserverEntry[]) => {
    for (const entry of entries) {
      if (
        entry.target instanceof HTMLElement &&
        this.roots.has(entry.target)
      ) {
        this.bumpRootGeometry(entry.target);
      }
    }
    this.layout();
  };
  private onWindowResize = () => {
    this.geometryEpoch++;
    this.layout();
  };
  private layout = () => {
    if (!this.running || this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.paint();
    });
  };
  private isContainingBlockForFixed(el: Element) {
    const s = getComputedStyle(el);
    return (
      s.transform !== "none" ||
      s.filter !== "none" ||
      s.backdropFilter !== "none" ||
      /\b(layout|paint|strict|content)\b/.test(s.contain)
    );
  }
  private clipBounds(root: HTMLElement) {
    let top = 0,
      bottom = innerHeight,
      left = 0,
      right = innerWidth;
    let stopAtContaining = getComputedStyle(root).position === "fixed";
    for (
      let parent = root.parentElement;
      parent && parent !== document.body;
      parent = parent.parentElement
    ) {
      const style = getComputedStyle(parent);
      if (stopAtContaining && !this.isContainingBlockForFixed(parent)) {
        if (style.position === "fixed") stopAtContaining = true;
        continue;
      }
      stopAtContaining = style.position === "fixed";
      const rect = parent.getBoundingClientRect();
      const zoom =
        (parent as HTMLElement & { currentCSSZoom?: number }).currentCSSZoom ??
        1;
      const clipTop = Math.max(rect.top, rect.top + parent.clientTop * zoom);
      const clipBottom =
        parent.clientHeight > 0
          ? Math.min(rect.bottom, clipTop + parent.clientHeight * zoom)
          : rect.bottom;
      const clipLeft = Math.max(rect.left, rect.left + parent.clientLeft * zoom);
      const clipRight =
        parent.clientWidth > 0
          ? Math.min(rect.right, clipLeft + parent.clientWidth * zoom)
          : rect.right;
      if (/^(auto|scroll|hidden|clip)$/.test(style.overflowY)) {
        top = Math.max(top, clipTop);
        bottom = Math.min(bottom, clipBottom);
      }
      if (/^(auto|scroll|hidden|clip)$/.test(style.overflowX)) {
        left = Math.max(left, clipLeft);
        right = Math.min(right, clipRight);
      }
    }
    return { top, bottom, left, right };
  }
  private static readonly LONG_TEXT_THRESHOLD = 256;
  private static readonly BLOCK_SELECTOR =
    "p, li, blockquote, h1, h2, h3, h4, h5, h6, pre, td, th, dd, dt, figcaption, div";
  private static readonly NESTED_BLOCK_SELECTOR =
    `${DiscussionMarks.BLOCK_SELECTOR}, ul, ol, table`;
  private nodeId(node: Node) {
    let id = this.nodeIds.get(node);
    if (id === undefined) {
      id = ++this.nodeSerial;
      this.nodeIds.set(node, id);
    }
    return id;
  }
  private isBlockElement(el: Element) {
    return (
      el.matches(DiscussionMarks.BLOCK_SELECTOR) &&
      !/^(inline|contents)/.test(getComputedStyle(el).display)
    );
  }
  private isNestedBlock(el: Element, container: Element) {
    return (
      el !== container &&
      el.matches(DiscussionMarks.NESTED_BLOCK_SELECTOR) &&
      !/^(inline|contents)/.test(getComputedStyle(el).display)
    );
  }
  private findHostBlock(root: HTMLElement, node: Node): Element {
    for (
      let el: Element | null =
        node instanceof Element ? node : node.parentElement;
      el && el !== root && root.contains(el);
      el = el.parentElement
    ) {
      if (this.isBlockElement(el)) return el;
    }
    return root;
  }
  private stepForward(text: string, index: number) {
    const code = text.charCodeAt(index);
    return code >= 0xd800 && code <= 0xdbff && index + 1 < text.length
      ? index + 2
      : index + 1;
  }
  private charStartBefore(text: string, endIndex: number) {
    const prev = endIndex - 1;
    if (prev > 0) {
      const lo = text.charCodeAt(prev);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        const hi = text.charCodeAt(prev - 1);
        if (hi >= 0xd800 && hi <= 0xdbff) return prev - 1;
      }
    }
    return prev;
  }
  private charRectAtOrAfter(
    node: Text,
    text: string,
    from: number,
    limitEnd: number,
    measure: Range,
  ) {
    let p = Math.max(0, from);
    if (p > 0 && p < text.length) {
      const lo = text.charCodeAt(p);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        const hi = text.charCodeAt(p - 1);
        if (hi >= 0xd800 && hi <= 0xdbff) p--;
      }
    }
    while (p < limitEnd) {
      if (/\s/.test(text[p]!)) {
        p = this.stepForward(text, p);
        continue;
      }
      const next = Math.min(limitEnd, this.stepForward(text, p));
      measure.setStart(node, p);
      measure.setEnd(node, next);
      const rect = measure.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) return { start: p, end: next, rect };
      p = next;
    }
    return null;
  }
  private charRectAtOrBefore(
    node: Text,
    text: string,
    from: number,
    limitStart: number,
    measure: Range,
  ) {
    let end = Math.min(text.length, from);
    while (end > limitStart) {
      const start = Math.max(limitStart, this.charStartBefore(text, end));
      if (/\s/.test(text[start]!)) {
        end = start;
        continue;
      }
      measure.setStart(node, start);
      measure.setEnd(node, end);
      const rect = measure.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) return { start, end, rect };
      end = start;
    }
    return null;
  }
  private findLineSliceInLongText(
    node: Text,
    text: string,
    boundStart: number,
    boundEnd: number,
    lineTop: number,
    lineBottom: number,
    seedIndex: number,
    seedNext: number,
    measure: Range,
  ) {
    let leftLo = boundStart;
    let leftHi = seedIndex;
    let probeEnd = seedIndex;
    let step = 64;
    while (probeEnd > boundStart) {
      const testPos = Math.max(boundStart, probeEnd - step);
      const probe = this.charRectAtOrAfter(
        node,
        text,
        testPos,
        probeEnd + 1,
        measure,
      );
      if (!probe || probe.rect.bottom <= lineTop) {
        leftLo = testPos;
        leftHi = probeEnd;
        break;
      }
      probeEnd = testPos;
      if (probeEnd === boundStart) {
        leftLo = boundStart;
        leftHi = seedIndex;
        break;
      }
      step *= 2;
    }
    let lineStart = seedIndex;
    while (leftLo <= leftHi) {
      const mid = (leftLo + leftHi) >> 1;
      const fwd = this.charRectAtOrAfter(node, text, mid, leftHi + 1, measure);
      if (!fwd) {
        leftHi = mid - 1;
      } else if (fwd.rect.bottom <= lineTop) {
        leftLo = fwd.end;
      } else {
        lineStart = Math.min(lineStart, fwd.start);
        leftHi = mid - 1;
      }
    }

    let rightLo = seedNext;
    let rightHi = boundEnd - 1;
    let probeStart = seedNext;
    step = 64;
    while (probeStart < boundEnd) {
      const testEnd = Math.min(boundEnd, probeStart + step);
      const probe = this.charRectAtOrBefore(
        node,
        text,
        testEnd,
        probeStart,
        measure,
      );
      if (!probe || probe.rect.top >= lineBottom) {
        rightLo = probeStart;
        rightHi = testEnd - 1;
        break;
      }
      probeStart = testEnd;
      if (probeStart === boundEnd) {
        rightLo = seedNext;
        rightHi = boundEnd - 1;
        break;
      }
      step *= 2;
    }
    let lineEnd = seedNext;
    while (rightLo <= rightHi) {
      const mid = (rightLo + rightHi) >> 1;
      const fwd = this.charRectAtOrAfter(
        node,
        text,
        mid,
        rightHi + 1,
        measure,
      );
      if (!fwd || fwd.rect.top >= lineBottom) {
        rightHi = mid - 1;
      } else {
        lineEnd = Math.max(lineEnd, fwd.end);
        rightLo = fwd.end;
      }
    }

    measure.setStart(node, lineStart);
    measure.setEnd(node, lineEnd);
    let lineRect: DOMRect | null = null;
    let right = -Infinity;
    for (const r of measure.getClientRects()) {
      if (r.width <= 0 || r.height <= 0) continue;
      if (r.bottom > lineTop && r.top < lineBottom) {
        lineRect ??= r;
        if (r.right > right) right = r.right;
      }
    }
    return { lineStart, lineEnd, lineRect, right };
  }
  private findFirstVisibleRectInLongText(
    node: Text,
    startOff: number,
    endOff: number,
    clip: { top: number; bottom: number; left: number; right: number },
    measure: Range,
  ): {
    node: Text;
    rect: DOMRect;
    inClip: true;
    lineKey: string;
    fullNodeMeasured?: MeasuredLine;
  } | null {
    measure.setStart(node, startOff);
    measure.setEnd(node, endOff);
    const bound = measure.getBoundingClientRect();
    if (
      bound.width <= 0 ||
      bound.height <= 0 ||
      bound.bottom <= clip.top ||
      bound.top >= clip.bottom
    )
      return null;

    const text = node.data;
    let lo = startOff;
    let hi = endOff - 1;
    let hit: { start: number; end: number; rect: DOMRect } | null = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const fwd = this.charRectAtOrAfter(node, text, mid, hi + 1, measure);
      if (!fwd) {
        hi = mid - 1;
      } else if (fwd.rect.bottom <= clip.top) {
        lo = fwd.end;
      } else {
        hit = fwd;
        hi = mid - 1;
      }
    }
    if (!hit || hit.rect.top >= clip.bottom) return null;

    const inset = Math.min(1, hit.rect.height / 4);
    const lineTop = hit.rect.top + inset;
    const lineBottom = hit.rect.bottom - inset;
    const slice = this.findLineSliceInLongText(
      node,
      text,
      startOff,
      endOff,
      lineTop,
      lineBottom,
      hit.start,
      hit.end,
      measure,
    );
    const rect = slice.lineRect ?? hit.rect;
    const right = slice.right > -Infinity ? slice.right : hit.rect.right;
    const fullNodeMeasured =
      startOff === 0 && endOff === text.length
        ? {
            onLine: true,
            right,
            minTop: bound.top,
            maxBottom: bound.bottom,
          }
        : undefined;
    return {
      node,
      rect,
      inClip: true,
      lineKey: String(slice.lineStart),
      fullNodeMeasured,
    };
  }
  private measureNodeOnLine(
    node: Text,
    lineTop: number,
    lineBottom: number,
    measure: Range,
  ): MeasuredLine {
    const text = node.data;
    if (text.length <= DiscussionMarks.LONG_TEXT_THRESHOLD) {
      measure.selectNodeContents(node);
      let onLine = false;
      let right = -Infinity;
      let minTop = Infinity;
      let maxBottom = -Infinity;
      for (const r of measure.getClientRects()) {
        if (r.width <= 0 || r.height <= 0) continue;
        if (r.top < minTop) minTop = r.top;
        if (r.bottom > maxBottom) maxBottom = r.bottom;
        if (r.bottom > lineTop && r.top < lineBottom) {
          onLine = true;
          if (r.right > right) right = r.right;
        }
      }
      return { onLine, right, minTop, maxBottom };
    }

    measure.selectNodeContents(node);
    const bound = measure.getBoundingClientRect();
    if (bound.width <= 0 || bound.height <= 0)
      return {
        onLine: false,
        right: -Infinity,
        minTop: Infinity,
        maxBottom: -Infinity,
      };
    if (bound.bottom <= lineTop || bound.top >= lineBottom)
      return {
        onLine: false,
        right: -Infinity,
        minTop: bound.top,
        maxBottom: bound.bottom,
      };

    let lo = 0;
    let hi = text.length - 1;
    let hit: { start: number; end: number; rect: DOMRect } | null = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const fwd = this.charRectAtOrAfter(node, text, mid, hi + 1, measure);
      if (!fwd) {
        hi = mid - 1;
      } else if (fwd.rect.bottom <= lineTop) {
        lo = fwd.end;
      } else {
        hit = fwd;
        hi = mid - 1;
      }
    }
    if (!hit || hit.rect.top >= lineBottom)
      return {
        onLine: false,
        right: -Infinity,
        minTop: bound.top,
        maxBottom: bound.bottom,
      };

    const slice = this.findLineSliceInLongText(
      node,
      text,
      0,
      text.length,
      lineTop,
      lineBottom,
      hit.start,
      hit.end,
      measure,
    );
    const right = slice.right > -Infinity ? slice.right : hit.rect.right;
    return {
      onLine: true,
      right,
      minTop: bound.top,
      maxBottom: bound.bottom,
    };
  }
  private nodeRect(node: Node, measure: Range): DOMRect | null {
    let rect: DOMRect;
    if (node instanceof Element) rect = node.getBoundingClientRect();
    else if (node.nodeType === Node.TEXT_NODE) {
      measure.selectNodeContents(node);
      rect = measure.getBoundingClientRect();
    } else return null;
    return rect.width > 0 && rect.height > 0 ? rect : null;
  }
  private childIndexForDescendant(parent: Node, target: Node, fallback: number) {
    if (target === parent) return fallback;
    let cur: Node | null = target;
    while (cur && cur.parentNode !== parent) cur = cur.parentNode;
    if (!cur) return fallback;
    if (cur === parent.firstChild) return 0;
    if (cur === parent.lastChild) return parent.childNodes.length - 1;
    const children = parent.childNodes;
    for (let i = 0; i < children.length; i++) if (children[i] === cur) return i;
    return fallback;
  }
  private findVisibleAnchorLine(
    root: HTMLElement,
    anchorRange: Range,
    clip: { top: number; bottom: number; left: number; right: number },
  ): {
    node: Text | null;
    rect: DOMRect;
    inClip: boolean;
    lineKey: string;
    fullNodeMeasured?: MeasuredLine;
  } | null {
    const bound = anchorRange.getBoundingClientRect();
    if (bound.width <= 0 || bound.height <= 0) return null;
    if (bound.bottom <= clip.top || bound.top >= clip.bottom)
      return { rect: bound, inClip: false, node: null, lineKey: "out" };

    const measure = document.createRange();
    const descend = (
      parent: Node,
    ): {
      node: Text;
      rect: DOMRect;
      inClip: true;
      lineKey: string;
      fullNodeMeasured?: MeasuredLine;
    } | null => {
      if (parent.nodeType === Node.TEXT_NODE) {
        if (!anchorRange.intersectsNode(parent)) return null;
        const text = parent as Text;
        const startOff =
          anchorRange.startContainer === text ? anchorRange.startOffset : 0;
        const endOff =
          anchorRange.endContainer === text
            ? anchorRange.endOffset
            : text.length;
        if (startOff >= endOff) return null;
        if (endOff - startOff > DiscussionMarks.LONG_TEXT_THRESHOLD)
          return this.findFirstVisibleRectInLongText(
            text,
            startOff,
            endOff,
            clip,
            measure,
          );

        measure.setStart(text, startOff);
        measure.setEnd(text, endOff);
        const rects = [...measure.getClientRects()].filter(
          (r) => r.width > 0 && r.height > 0,
        );
        const idx = rects.findIndex(
          (r) => r.bottom > clip.top && r.top < clip.bottom,
        );
        if (idx < 0) return null;
        const rect = rects[idx]!;
        let fullNodeMeasured: MeasuredLine | undefined;
        if (startOff === 0 && endOff === text.length) {
          const inset = Math.min(1, rect.height / 4);
          const lineTop = rect.top + inset;
          const lineBottom = rect.bottom - inset;
          let onLine = false;
          let right = -Infinity;
          let minTop = Infinity;
          let maxBottom = -Infinity;
          for (const r of rects) {
            if (r.top < minTop) minTop = r.top;
            if (r.bottom > maxBottom) maxBottom = r.bottom;
            if (r.bottom > lineTop && r.top < lineBottom) {
              onLine = true;
              if (r.right > right) right = r.right;
            }
          }
          fullNodeMeasured = { onLine, right, minTop, maxBottom };
        }
        return {
          node: text,
          rect,
          inClip: true,
          lineKey: String(idx),
          fullNodeMeasured,
        };
      }

      const children = parent.childNodes;
      if (!children.length) return null;
      const firstIdx =
        anchorRange.startContainer === parent
          ? Math.max(0, Math.min(children.length - 1, anchorRange.startOffset))
          : this.childIndexForDescendant(
              parent,
              anchorRange.startContainer,
              0,
            );
      const lastIdx =
        anchorRange.endContainer === parent
          ? Math.max(
              firstIdx,
              Math.min(children.length - 1, anchorRange.endOffset - 1),
            )
          : this.childIndexForDescendant(
              parent,
              anchorRange.endContainer,
              children.length - 1,
            );
      if (firstIdx === lastIdx) {
        const only = children[firstIdx];
        if (!only || !anchorRange.intersectsNode(only)) return null;
        return descend(only);
      }

      const display =
        parent instanceof Element ? getComputedStyle(parent).display : "";
      if (
        lastIdx - firstIdx <= 64 &&
        /^(flex|inline-flex|grid|inline-grid|table-row)$/.test(display)
      ) {
        for (let i = firstIdx; i <= lastIdx; i++) {
          const child = children[i]!;
          if (!anchorRange.intersectsNode(child)) continue;
          const rect = this.nodeRect(child, measure);
          if (rect && (rect.bottom <= clip.top || rect.top >= clip.bottom))
            continue;
          const found = descend(child);
          if (found) return found;
        }
        return null;
      }

      let lo = firstIdx;
      let hi = lastIdx;
      let candidate = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        let probe = mid;
        let rect: DOMRect | null = null;
        while (probe <= hi && !(rect = this.nodeRect(children[probe]!, measure)))
          probe++;
        if (!rect) {
          hi = mid - 1;
          continue;
        }
        if (rect.bottom <= clip.top) {
          lo = probe + 1;
        } else {
          candidate = probe;
          hi = mid - 1;
        }
      }
      if (candidate < 0) return null;

      for (let i = candidate; i <= lastIdx; i++) {
        const child = children[i]!;
        const rect = this.nodeRect(child, measure);
        if (rect && rect.top >= clip.bottom) break;
        if (!anchorRange.intersectsNode(child)) continue;
        const found = descend(child);
        if (found) return found;
      }
      return null;
    };

    const scope = root.contains(anchorRange.commonAncestorContainer)
      ? anchorRange.commonAncestorContainer
      : root;
    return (
      descend(scope) ?? { rect: bound, inClip: false, node: null, lineKey: "out" }
    );
  }
  private blockLineRight(
    root: HTMLElement,
    startNode: Text,
    anchorRect: DOMRect,
    fallbackRight: number,
    initialMeasured?: MeasuredLine,
  ) {
    const inset = Math.min(1, anchorRect.height / 4);
    const padBand = anchorRect.height < 14 ? 4 : 0;
    const lineTop = anchorRect.top + inset - padBand;
    const lineBottom = anchorRect.bottom - inset + padBand;
    const container = this.findHostBlock(root, startNode);
    if (!container.contains(startNode)) return fallbackRight;

    const measure = document.createRange();
    const initial =
      initialMeasured ??
      this.measureNodeOnLine(startNode, lineTop, lineBottom, measure);
    let lineRight = Math.max(fallbackRight, initial.right);

    const scanDirection = (forward: boolean) => {
      const walker = document.createTreeWalker(
        container,
        NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
        {
          acceptNode: (node) => {
            if (node.nodeType === Node.TEXT_NODE)
              return NodeFilter.FILTER_ACCEPT;
            if (node instanceof Element) {
              if (this.isNestedBlock(node, container))
                return NodeFilter.FILTER_REJECT;
              if (
                node.matches("img, svg, code, kbd") &&
                !/^(block|flex|grid|table)/.test(getComputedStyle(node).display)
              )
                return NodeFilter.FILTER_ACCEPT;
            }
            return NodeFilter.FILTER_SKIP;
          },
        },
      );
      walker.currentNode = startNode;
      let node: Node | null;
      while ((node = forward ? walker.nextNode() : walker.previousNode())) {
        if (node instanceof Element) {
          const r = node.getBoundingClientRect();
          if (r.width > 0 && r.height > 0 && r.bottom > lineTop && r.top < lineBottom) {
            if (r.right > lineRight) lineRight = r.right;
          }
          if (forward && r.height > 0 && r.top >= lineBottom) break;
          if (!forward && r.height > 0 && r.bottom <= lineTop) break;
          continue;
        }
        const stats = this.measureNodeOnLine(
          node as Text,
          lineTop,
          lineBottom,
          measure,
        );
        if (stats.onLine && stats.right > lineRight) lineRight = stats.right;
        if (forward && stats.minTop !== Infinity && stats.minTop >= lineBottom)
          break;
        if (
          !forward &&
          stats.maxBottom !== -Infinity &&
          stats.maxBottom <= lineTop
        )
          break;
      }
    };
    scanDirection(true);
    scanDirection(false);
    return lineRight;
  }
  private cachedLineRight(
    root: HTMLElement,
    box: DOMRect,
    key: string,
    startNode: Text,
    anchorRect: DOMRect,
    zoom: number,
    hitSize: number,
    initialMeasured?: MeasuredLine,
  ) {
    const widthKey = Math.round(box.width * 10);
    const cEpoch = this.contentEpoch(root);
    const gEpoch = this.geometryEpoch;
    const rgEpoch = this.rootGeomEpoch(root);
    let entry = this.lineRightCache.get(root);
    if (
      !entry ||
      entry.contentEpoch !== cEpoch ||
      entry.geometryEpoch !== gEpoch ||
      entry.rootGeometryEpoch !== rgEpoch ||
      entry.width !== widthKey ||
      entry.zoom !== zoom ||
      entry.hitSize !== hitSize
    ) {
      entry = {
        contentEpoch: cEpoch,
        geometryEpoch: gEpoch,
        rootGeometryEpoch: rgEpoch,
        width: widthKey,
        zoom,
        hitSize,
        entries: new Map(),
      };
      this.lineRightCache.set(root, entry);
    }
    const cachedOffset = entry.entries.get(key);
    if (cachedOffset !== undefined) return anchorRect.left + cachedOffset;
    const right = this.blockLineRight(
      root,
      startNode,
      anchorRect,
      anchorRect.right,
      initialMeasured,
    );
    if (entry.entries.size >= 64) {
      const oldest = entry.entries.keys().next().value;
      if (oldest !== undefined) entry.entries.delete(oldest);
    }
    entry.entries.set(key, right - anchorRect.left);
    return right;
  }
  private sameMarks(prev: PassageMark[], next: PassageMark[]) {
    if (prev.length !== next.length) return false;
    for (let i = 0; i < prev.length; i++) {
      const a = prev[i]!,
        b = next[i]!;
      if (
        a.key !== b.key ||
        a.id !== b.id ||
        a.count !== b.count ||
        a.more !== b.more ||
        !!a.unread !== !!b.unread ||
        a.preview !== b.preview ||
        Math.abs(a.x - b.x) > 0.01 ||
        Math.abs(a.y - b.y) > 0.01 ||
        a.height !== b.height
      )
        return false;
    }
    return true;
  }
  private paint() {
    const previousMarks = this.marks;
    this.marks = [];
    this.clickRanges = [];
    const ranges: Range[] = [];
    const unreadRanges: Range[] = [];
    const signatureParts: string[] = [];
    const layerEl = document.querySelector(".discussion-mark-layer") as
      | (HTMLElement & { currentCSSZoom?: number })
      | null;
    const baseHit = matchMedia("(pointer: coarse)").matches ? 44 : 24;
    let dockRects:
      | { slot: Element; panel: Element | null; rect: DOMRect }[]
      | null = null;
    for (const root of this.visible) {
      const source = this.roots.get(root),
        page = source && this.pages.get(source.key);
      if (!source || !page?.items.length || !root.isConnected) {
        if (root.hasAttribute("data-discussion-marked"))
          root.removeAttribute("data-discussion-marked");
        continue;
      }
      if (root.getAttribute("data-discussion-marked") !== "true")
        root.setAttribute("data-discussion-marked", "true");
      const box = root.getBoundingClientRect();
      const clip = this.clipBounds(root);
      if (
        !box.width ||
        box.bottom <= clip.top ||
        box.top >= clip.bottom ||
        box.right <= clip.left ||
        box.left >= clip.right
      )
        continue;
      const cEpoch = this.contentEpoch(root);
      let cachedRanges = this.rangeCache.get(root);
      if (
        !cachedRanges ||
        cachedRanges.epoch !== cEpoch ||
        cachedRanges.sourceKey !== source.key ||
        cachedRanges.pageRevision !== page.revision
      ) {
        cachedRanges = {
          epoch: cEpoch,
          sourceKey: source.key,
          pageRevision: page.revision,
          items: new Map(),
        };
        this.rangeCache.set(root, cachedRanges);
      }
      const rangeStart = ranges.length;
      const unreadStart = unreadRanges.length;
      let unread: DiscussionMark | undefined;
      type AnchorCandidate = {
        item: DiscussionMark;
        range: Range;
        anchor: ReturnType<DiscussionMarks<Q>["findVisibleAnchorLine"]>;
      };
      let hasAnyRange = false;
      let unreadInClip: AnchorCandidate | undefined;
      let anyInClip: AnchorCandidate | undefined;
      for (const item of page.items) {
        let range = cachedRanges.items.get(item.id);
        if (
          range === undefined ||
          (range &&
            (!range.startContainer.isConnected ||
              !range.endContainer.isConnected))
        ) {
          range = this.owner.range(root, item);
          cachedRanges.items.set(item.id, range);
        }
        if (range) {
          hasAnyRange = true;
          ranges.push(range);
          const isUnread = this.unread.has(item.id);
          const hit = { range, root, source, id: item.id };
          if (isUnread) {
            unread ??= item;
            unreadRanges.push(range);
            this.clickRanges.unshift(hit);
          } else this.clickRanges.push(hit);

          if ((isUnread && !unreadInClip) || !anyInClip) {
            const anchor = this.findVisibleAnchorLine(root, range, clip);
            if (anchor?.inClip) {
              if (isUnread && !unreadInClip) {
                unreadInClip = { item, range, anchor };
              }
              if (!anyInClip) {
                anyInClip = { item, range, anchor };
              }
            }
          }
        }
      }
      signatureParts.push(
        `${this.ids.get(root) ?? 0}:${source.key}:${page.revision}:${cEpoch}:${ranges.length - rangeStart}:${unreadRanges.length - unreadStart}`,
      );
      if (hasAnyRange && !unreadInClip && !anyInClip) continue;
      const chosen = unreadInClip ?? anyInClip;
      const first = chosen ? chosen.item : (unread ?? page.items[0]!);
      const anchorRange = chosen?.range;
      const anchor = chosen?.anchor ?? null;
      const zoom = Math.max(
        0.1,
        layerEl?.currentCSSZoom ??
          (root as HTMLElement & { currentCSSZoom?: number }).currentCSSZoom ??
          1,
      );
      const hitSize = baseHit * zoom;
      const pad = 4 * zoom;
      const gap = 8 * zoom;
      const rawY = anchor
        ? anchor.rect.top + (anchor.rect.height - hitSize) / 2
        : box.top;
      const inBoxY = Math.min(
        Math.max(box.top, box.bottom - hitSize),
        Math.max(box.top, rawY),
      );
      const minY = clip.top + pad;
      const maxY = Math.max(minY, clip.bottom - hitSize - pad);
      const y = Math.min(maxY, Math.max(minY, inBoxY));
      const maxX = Math.min(clip.right, box.right) - hitSize - pad;
      const x =
        anchorRange && anchor?.inClip && anchor.node
          ? Math.min(
              maxX,
              Math.max(
                clip.left,
                this.cachedLineRight(
                  root,
                  box,
                  `${first.id}:${this.nodeId(anchor.node)}:${anchor.lineKey}`,
                  anchor.node,
                  anchor.rect,
                  zoom,
                  hitSize,
                  anchor.fullNodeMeasured,
                ) + gap,
              ),
            )
          : maxX;
      if (
        x < clip.left ||
        clip.bottom - clip.top < hitSize ||
        y + hitSize > clip.bottom + 1
      )
        continue;
      if (
        this.isMarkOccluded(
          root,
          x,
          y,
          hitSize,
          zoom,
          (dockRects ??= this.collectActiveDockRects()),
        )
      )
        continue;
      this.marks.push({
        key: `${source.key}:${this.ids.get(root)}`,
        id: first.id,
        quote: source.quote,
        count: page.items.length,
        more: page.more,
        ...(unread ? { unread: true } : {}),
        x,
        y,
        height: hitSize,
        preview: first.preview,
      });
    }
    const highlightSignature = `${this.unreadVersion}|${signatureParts.join(";")}`;
    const highlight = Reflect.get(window, "Highlight") as
      (new (...ranges: Range[]) => unknown) | undefined;
    const registry = CSS.highlights;
    if (highlight && registry && highlightSignature !== this.lastHighlightSignature) {
      this.lastHighlightSignature = highlightSignature;
      const value = new highlight(...ranges) as Highlight;
      registry.set(this.highlightName, value);
      registry.set(
        `${this.highlightName}-unread`,
        new highlight(...unreadRanges) as Highlight,
      );
      // Use one static semantic pseudo-element rule for all owned ranges.
      let style = document.getElementById(this.highlightName);
      if (!style) {
        style = document.createElement("style");
        style.id = this.highlightName;
        style.textContent = `::highlight(${this.highlightName}) { background-color: var(--discussion-highlight, #9bdce14d); text-decoration: underline; text-decoration-color: var(--discussion-ink, #168492); text-decoration-thickness: 1px; text-underline-offset: 3px; }
::highlight(${this.highlightName}-unread) { background-color: var(--discussion-unread-highlight, #9bdce180); }`;
        document.head.appendChild(style);
      }
    }
    if (this.version === 0 || !this.sameMarks(previousMarks, this.marks)) {
      this.version++;
      for (const listener of this.listeners) listener();
    }
  }
  open(mark: PassageMark) {
    this.owner.open(mark.id, mark.quote as Q, {
      x: mark.x,
      y: mark.y + (mark.height ?? 24),
    });
  }
  private click = (event: MouseEvent) => {
    if (
      event.button ||
      window.getSelection()?.toString() ||
      (event.target as Element)?.closest(
        "button,a,input,textarea,dialog,[popover],[data-discussion-ui],[data-quote-ui],.selection-actions,.reader-selection",
      )
    )
      return;
    for (const item of this.clickRanges) {
      if (!(event.target instanceof Node) || !item.root.contains(event.target))
        continue;
      const clip = this.clipBounds(item.root);
      if (
        event.clientX < clip.left ||
        event.clientX > clip.right ||
        event.clientY < clip.top ||
        event.clientY > clip.bottom
      )
        continue;
      const bound = item.range.getBoundingClientRect();
      if (
        event.clientX < bound.left ||
        event.clientX > bound.right ||
        event.clientY < bound.top ||
        event.clientY > bound.bottom
      )
        continue;
      if (
        [...item.range.getClientRects()].some(
          (rect) =>
            event.clientX >= rect.left &&
            event.clientX <= rect.right &&
            event.clientY >= rect.top &&
            event.clientY <= rect.bottom,
        )
      ) {
        this.owner.open(item.id, item.source.quote, {
          x: event.clientX,
          y: event.clientY,
        });
        break;
      }
    }
  };
  dispose() {
    this.running = false;
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    cancelAnimationFrame(this.transitionFollowUp);
    this.transitionFollowUp = 0;
    this.intersections?.disconnect();
    this.mutations?.disconnect();
    this.rootMutations?.disconnect();
    this.resize?.disconnect();
    document.removeEventListener("scroll", this.layout, true);
    document.removeEventListener("toggle", this.layout, true);
    document.removeEventListener("pointerover", this.onOverlayBoundary);
    document.removeEventListener("pointerout", this.onOverlayBoundary);
    document.removeEventListener("focusin", this.onOverlayBoundary);
    document.removeEventListener("focusout", this.onOverlayBoundary);
    document.removeEventListener(
      "transitionrun",
      this.onOverlayTransition,
      true,
    );
    document.removeEventListener(
      "transitionstart",
      this.onOverlayTransition,
      true,
    );
    document.removeEventListener(
      "transitionend",
      this.onOverlayTransition,
      true,
    );
    document.removeEventListener(
      "transitioncancel",
      this.onOverlayTransition,
      true,
    );
    window.removeEventListener("blur", this.onWindowBlur);
    window.removeEventListener("resize", this.onWindowResize);
    document.removeEventListener("click", this.click);
    for (const page of this.pages.values()) page.read?.abort();
    for (const root of this.roots.keys())
      root.removeAttribute("data-discussion-marked");
    CSS.highlights?.delete(this.highlightName);
    CSS.highlights?.delete(`${this.highlightName}-unread`);
    document.getElementById(this.highlightName)?.remove();
    this.roots.clear();
    this.visible.clear();
    this.observedOverlays.clear();
    this.clickRanges = [];
    this.geometryEpoch = 0;
    this.rootContentEpoch = new WeakMap();
    this.rootGeometryEpoch = new WeakMap();
    this.rangeCache = new WeakMap();
    this.lineRightCache = new WeakMap();
    this.lastHighlightSignature = "";
    this.marks = [];
  }
}

/** Offsets belong to the immutable source, never the layout or nearby message.
 * Old short snapshots may be located only when unique; ambiguous text stays a
 * source-level marker rather than a highlight on the wrong passage. */
export function discussionRange(
  root: HTMLElement,
  mark: DiscussionMark,
): Range | null {
  const locator = mark.locator ?? {},
    anchor = locator.anchor as
      | { start?: number; end?: number; prefix?: string; suffix?: string }
      | undefined;
  const text = root.textContent ?? "",
    offset = Number(root.dataset.textOffset ?? 0);
  let start = -1,
    end = -1;
  if (
    anchor &&
    Number.isSafeInteger(anchor.start) &&
    Number.isSafeInteger(anchor.end)
  ) {
    start = anchor.start! - offset;
    end = anchor.end! - offset;
    const value = text.slice(start, end);
    if (
      start < 0 ||
      end > text.length ||
      !value.startsWith(mark.preview) ||
      (anchor.prefix && !text.slice(0, start).endsWith(anchor.prefix)) ||
      (anchor.suffix && !text.slice(end).startsWith(anchor.suffix))
    )
      return null;
  } else {
    const exact =
      mark.text ?? (Array.from(mark.preview).length < 160 ? mark.preview : "");
    if (!exact) return null;
    start = text.indexOf(exact);
    end = start + exact.length;
    if (start < 0 || text.indexOf(exact, start + 1) >= 0) return null;
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT),
    range = document.createRange();
  let seen = 0,
    began = false,
    node: Node | null;
  while ((node = walker.nextNode())) {
    const length = node.textContent?.length ?? 0;
    if (!began && start < seen + length) {
      range.setStart(node, start - seen);
      began = true;
    }
    if (began && end <= seen + length) {
      range.setEnd(node, end - seen);
      return range;
    }
    seen += length;
  }
  return null;
}
