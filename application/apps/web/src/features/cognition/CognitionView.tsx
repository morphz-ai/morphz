import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import type ForceGraph from "force-graph";
import {
  Anchor,
  ArrowDownLeft,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Compass,
  Maximize2,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  X,
} from "lucide-react";
import type {
  CognitionFrameDetail,
  CognitionGraphSnapshot,
  CognitionMutateAction,
  CognitionSearchHit,
  CognitionSearchPage,
} from "../../../../../packages/core/src/cognition.js";
import type { MonitorLiveEvent } from "../../../../../packages/core/src/monitor.js";
import type { WorkspaceClient } from "../../client.js";
import {
  applicationCall,
  subscribeMonitorEvents,
} from "../../application-transport.js";
import { Button, Input, Select, TabsList, TabsTrigger } from "../../components/ui/index.js";
import { formatNumber } from "../../i18n/format.js";
import { t, useLocale } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import {
  buildForceGraphData,
  computeNeighborhood,
  relationMeta,
  type CogForceLink,
  type CogForceNode,
} from "./cognition-graph-engine.js";

type FilterMode = "all" | "protected" | "frames" | "connected";
type SearchStatusScope = "all" | "active" | "retired";
type LimitPreset = 120 | 240 | 480;

function formatCount(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return formatNumber(value);
}

function nodeCategoryLabel(node: {
  nodeKind?: string;
  activity?: string;
  status?: string;
  protected?: boolean;
  recalled?: boolean;
}): string {
  if (node.recalled) return t("cognition.category.recalled");
  if (node.nodeKind === "message") return t("cognition.category.message");
  if (node.nodeKind === "observation") return t("cognition.category.observation");
  if (node.protected) return t("cognition.category.protected");
  if (node.status === "retiring" || node.activity === "retiring") {
    return t("cognition.category.retiring");
  }
  return t("cognition.category.active");
}

type RgbColor = { r: number; g: number; b: number };

type ThemeGraphPalette = {
  dark: boolean;
  accent: RgbColor;
  core: RgbColor;
  retiring: RgbColor;
  message: RgbColor;
  observation: RgbColor;
  glint: RgbColor;
  ink: RgbColor;
  muted: RgbColor;
  labelHalo: string;
};

let colorSamplerCtx: CanvasRenderingContext2D | null = null;
function cssColorToRgb(cssValue: string, fallback: RgbColor): RgbColor {
  if (typeof document === "undefined" || !cssValue) return fallback;
  try {
    if (!colorSamplerCtx) {
      const c = document.createElement("canvas");
      c.width = 1;
      c.height = 1;
      colorSamplerCtx = c.getContext("2d", { willReadFrequently: true });
    }
    const ctx = colorSamplerCtx;
    if (!ctx) return fallback;
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "rgba(0,0,0,0)";
    ctx.fillStyle = cssValue;
    ctx.fillRect(0, 0, 1, 1);
    const data = ctx.getImageData(0, 0, 1, 1).data;
    if (data[3] === 0) return fallback;
    return { r: data[0]!, g: data[1]!, b: data[2]! };
  } catch {
    return fallback;
  }
}

function rgbStr(c: RgbColor, alpha = 1): string {
  return `rgba(${c.r}, ${c.g}, ${c.b}, ${alpha})`;
}

function resolveCssVarRgb(
  containerEl: HTMLElement | null,
  varName: string,
  fallback: RgbColor,
): RgbColor {
  if (!containerEl || typeof document === "undefined") return fallback;
  const probe = document.createElement("span");
  probe.style.position = "absolute";
  probe.style.visibility = "hidden";
  probe.style.pointerEvents = "none";
  probe.style.color = `var(${varName})`;
  containerEl.appendChild(probe);
  const computed = getComputedStyle(probe).color;
  probe.remove();
  return cssColorToRgb(computed, fallback);
}

function isDarkAppearance(el: HTMLElement | null): boolean {
  if (typeof window === "undefined") return true;
  const appEl = el?.closest(".app") ?? el;
  const appearance =
    appEl?.getAttribute("data-appearance") ??
    document.documentElement.getAttribute("data-appearance");
  if (appearance === "dark") return true;
  if (appearance === "light") return false;
  const ambientTheme =
    appEl?.getAttribute("data-ambient-theme") ??
    document.documentElement.getAttribute("data-ambient-theme");
  if (ambientTheme === "dark") return true;
  if (ambientTheme === "light") return false;
  const bg = resolveCssVarRgb(el, "--studio-canvas", { r: 255, g: 255, b: 255 });
  const lum = (0.299 * bg.r + 0.587 * bg.g + 0.114 * bg.b) / 255;
  return lum < 0.5;
}

function resolveThemeGraphPalette(el: HTMLElement | null): ThemeGraphPalette {
  const dark = isDarkAppearance(el);
  const accent = resolveCssVarRgb(
    el,
    "--studio-accent",
    dark ? { r: 86, g: 208, b: 222 } : { r: 15, g: 123, b: 136 },
  );
  const core = resolveCssVarRgb(
    el,
    "--studio-approval-ink",
    dark ? { r: 240, g: 184, b: 109 } : { r: 184, g: 107, b: 20 },
  );
  const message = resolveCssVarRgb(
    el,
    "--studio-success-ink",
    dark ? { r: 112, g: 212, b: 140 } : { r: 24, g: 125, b: 61 },
  );
  const retiring = dark
    ? { r: 157, g: 141, b: 240 }
    : { r: 108, g: 86, b: 194 };
  const observation = dark
    ? { r: 240, g: 138, b: 126 }
    : { r: 188, g: 82, b: 70 };
  const glint = resolveCssVarRgb(
    el,
    "--studio-morpho-glint",
    dark ? { r: 210, g: 248, b: 255 } : { r: 255, g: 255, b: 255 },
  );
  const ink = resolveCssVarRgb(
    el,
    "--studio-ink",
    dark ? { r: 244, g: 244, b: 245 } : { r: 24, g: 24, b: 27 },
  );
  const muted = resolveCssVarRgb(
    el,
    "--studio-muted",
    dark ? { r: 152, g: 152, b: 164 } : { r: 98, g: 98, b: 107 },
  );
  const canvasBg = resolveCssVarRgb(
    el,
    "--studio-canvas",
    dark ? { r: 14, g: 18, b: 28 } : { r: 255, g: 255, b: 255 },
  );

  return {
    dark,
    accent,
    core,
    retiring,
    message,
    observation,
    glint,
    ink,
    muted,
    labelHalo: rgbStr(canvasBg, dark ? 0.88 : 0.92),
  };
}

function linkThemeColor(category: string, palette: ThemeGraphPalette): RgbColor {
  if (category === "evolution") return palette.core;
  if (category === "support") return palette.accent;
  if (category === "qualify") return palette.retiring;
  if (category === "observation") return palette.observation;
  if (category === "message") return palette.message;
  return palette.muted;
}

function nodeThemeColor(node: CogForceNode, palette: ThemeGraphPalette): RgbColor {
  if (node.recalled) return palette.muted;
  if (node.nodeKind === "message") return palette.message;
  if (node.nodeKind === "observation") return palette.observation;
  if (node.protected) return palette.core;
  if (node.status === "retiring" || node.activity === "retiring") {
    return palette.retiring;
  }
  return palette.accent;
}

function drawRoundedDiamond(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(Math.PI / 4);
  const side = r * 1.62;
  ctx.beginPath();
  ctx.roundRect(-side / 2, -side / 2, side, side, Math.max(1.1, r * 0.34));
  ctx.restore();
}

function drawRoundedSquare(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
) {
  const side = r * 1.78;
  ctx.beginPath();
  ctx.roundRect(
    x - side / 2,
    y - side / 2,
    side,
    side,
    Math.max(1.2, r * 0.4),
  );
}

export function CognitionView({
  client: _client,
  projectId,
  active,
  onNotice,
  toolbarTarget = null,
}: {
  client: WorkspaceClient;
  projectId: string;
  active: boolean;
  onNotice: (message: string) => void;
  toolbarTarget?: HTMLElement | null;
}) {
  useLocale();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const fgRef = useRef<ForceGraph<CogForceNode, CogForceLink> | null>(null);
  const [graphEngine, setGraphEngine] = useState<typeof import("force-graph")>();
  const [engineError, setEngineError] = useState<string | null>(null);
  const didInitialFitRef = useRef(false);

  const [limit, setLimit] = useState<LimitPreset>(240);
  const [snapshot, setSnapshot] = useState<CognitionGraphSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [themePalette, setThemePalette] = useState<ThemeGraphPalette>(() =>
    resolveThemeGraphPalette(null),
  );
  const [reducedMotion, setReducedMotion] = useState(false);

  const [filterMode, setFilterMode] = useState<FilterMode>("all");
  const [sessionFilter, setSessionFilter] = useState<string>("all");

  // 搜索与退役召回状态
  const [searchText, setSearchText] = useState("");
  const [searchScope, setSearchScope] = useState<SearchStatusScope>("all");
  const [searchOpen, setSearchOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const [loadingMoreSearch, setLoadingMoreSearch] = useState(false);
  const [searchPage, setSearchPage] = useState<CognitionSearchPage | null>(null);

  // 选中节点与右侧认知解剖抽屉状态
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedObsNode, setSelectedObsNode] = useState<CogForceNode | null>(null);
  const [hoveredNode, setHoveredNode] = useState<CogForceNode | null>(null);
  const [hoverScreenPos, setHoverScreenPos] = useState<{ x: number; y: number } | null>(null);
  const [frameDetail, setFrameDetail] = useState<CognitionFrameDetail | null>(null);
  const [frameLoading, setFrameLoading] = useState(false);
  const [mutatingAction, setMutatingAction] = useState<CognitionMutateAction | null>(null);
  const [rawExpanded, setRawExpanded] = useState(false);

  const loadAbortRef = useRef<AbortController | null>(null);
  const frameAbortRef = useRef<AbortController | null>(null);
  const searchAbortRef = useRef<AbortController | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const dismissSearch = useCallback(() => {
    searchAbortRef.current?.abort();
    setSearchOpen(false);
    setSearching(false);
    setLoadingMoreSearch(false);
    setSearchPage(null);
    setSearchError("");
  }, []);
  const [searchError, setSearchError] = useState("");
  const dismissInspector = () => {
    frameAbortRef.current?.abort();
    setFrameLoading(false);
    setSelectedId(null);
    setSelectedObsNode(null);
    setFrameDetail(null);
  };
  const txDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hasMissedCommitRef = useRef(false);
  const hasLoadedRef = useRef(false);
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;

  const loadGraph = useCallback(
    async (opts?: { silent?: boolean; nextLimit?: LimitPreset }) => {
      loadAbortRef.current?.abort();
      const ac = new AbortController();
      loadAbortRef.current = ac;
      const targetLimit = opts?.nextLimit ?? limit;
      if (opts?.silent) setRefreshing(true);
      else setLoading(true);
      setErrorText(null);
      try {
        const next = (await applicationCall(
          "cognition.read",
          { projectId, limit: targetLimit },
          { signal: ac.signal },
        )) as CognitionGraphSnapshot;
        if (ac.signal.aborted) return;
        hasLoadedRef.current = true;
        setSnapshot(next);
      } catch (error) {
        if (ac.signal.aborted) return;
        const message =
          error instanceof Error && error.message
            ? error.message
            : t("cognition.error.loadGraph");
        setErrorText(message);
      } finally {
        if (!ac.signal.aborted) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [limit, projectId],
  );

  const loadFrameDetail = useCallback(
    async (frameId: string) => {
      frameAbortRef.current?.abort();
      const ac = new AbortController();
      frameAbortRef.current = ac;
      setSelectedObsNode(null);
      setSelectedId(frameId);
      setFrameLoading(true);
      setRawExpanded(false);
      try {
        const detail = (await applicationCall(
          "cognition.frame",
          { projectId, frameId, depth: 2, maxNodes: 48 },
          { signal: ac.signal },
        )) as CognitionFrameDetail;
        if (ac.signal.aborted) return;
        setFrameDetail(detail);
      } catch (error) {
        if (ac.signal.aborted) return;
        const message =
          error instanceof Error && error.message
            ? error.message
            : t("cognition.error.loadFrame");
        onNotice(message);
      } finally {
        if (!ac.signal.aborted) setFrameLoading(false);
      }
    },
    [onNotice, projectId],
  );

  const loadGraphRef = useRef(loadGraph);
  loadGraphRef.current = loadGraph;
  const loadFrameDetailRef = useRef(loadFrameDetail);
  loadFrameDetailRef.current = loadFrameDetail;

  useEffect(() => {
    hasLoadedRef.current = false;
    didInitialFitRef.current = false;
    setSnapshot(null);
    setSelectedId(null);
    setSelectedObsNode(null);
    setFrameDetail(null);
    dismissSearch();
    setSearchText("");
    setSearchScope("all");
    setFilterMode("all");
    setSessionFilter("all");
  }, [projectId]);

  // 严格按需：仅在打开且可见时读取数据并监听提交事件；隐藏/卸载立即取消并释放订阅
  useEffect(() => {
    if (!active) {
      fgRef.current?.pauseAnimation();
      loadAbortRef.current?.abort();
      frameAbortRef.current?.abort();
      dismissSearch();
      setFrameLoading(false);
      if (txDebounceRef.current) {
        clearTimeout(txDebounceRef.current);
        txDebounceRef.current = null;
      }
      return;
    }

    fgRef.current?.resumeAnimation();

    if (!hasLoadedRef.current || hasMissedCommitRef.current) {
      hasMissedCommitRef.current = false;
      void loadGraphRef.current({ silent: hasLoadedRef.current });
    }

    const dispose = subscribeMonitorEvents(
      { kind: "monitor", projectId },
      (event: MonitorLiveEvent) => {
        if (
          event.type === "lifecycle" &&
          event.topic === "chat/context_tx_committed"
        ) {
          if (txDebounceRef.current) clearTimeout(txDebounceRef.current);
          txDebounceRef.current = setTimeout(() => {
            txDebounceRef.current = null;
            void loadGraphRef.current({ silent: true });
            const currentSelected = selectedIdRef.current;
            if (currentSelected) void loadFrameDetailRef.current(currentSelected);
          }, 600);
        }
      },
      {},
    );

    return () => {
      dispose();
      frameAbortRef.current?.abort();
      searchAbortRef.current?.abort();
      loadAbortRef.current?.abort();
      if (txDebounceRef.current) {
        clearTimeout(txDebounceRef.current);
        txDebounceRef.current = null;
      }
    };
  }, [active, projectId]);

  // 实时监测 Morphz 外观、主题色（teal/iris/coral/mono）与减少动态偏好
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const syncTheme = () => setThemePalette(resolveThemeGraphPalette(el));
    syncTheme();

    const targets: Element[] = [document.documentElement];
    const appHost = el.closest(".app");
    if (appHost && appHost !== document.documentElement) targets.push(appHost);

    const observers = targets.map((target) => {
      const mo = new MutationObserver(() => {
        requestAnimationFrame(syncTheme);
      });
      mo.observe(target, {
        attributes: true,
        attributeFilter: [
          "data-appearance",
          "data-accent",
          "data-ambient-backdrop",
          "data-ambient-theme",
          "data-theme",
          "class",
          "style",
        ],
      });
      return mo;
    });

    const darkMq = window.matchMedia?.("(prefers-color-scheme: dark)");
    darkMq?.addEventListener?.("change", syncTheme);

    const motionMq = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const syncMotion = () => setReducedMotion(Boolean(motionMq?.matches));
    syncMotion();
    motionMq?.addEventListener?.("change", syncMotion);

    return () => {
      observers.forEach((mo) => mo.disconnect());
      darkMq?.removeEventListener?.("change", syncTheme);
      motionMq?.removeEventListener?.("change", syncMotion);
    };
  }, []);

  // 按过滤条件筛选图数据
  const filteredGraph = useMemo(() => {
    if (!snapshot) return { nodes: [], edges: [] };
    let nodes = snapshot.nodes;
    if (sessionFilter !== "all") {
      nodes = nodes.filter((n) => n.formedSessionId === sessionFilter);
    }
    if (filterMode === "protected") {
      nodes = nodes.filter((n) => n.protected);
    } else if (filterMode === "frames") {
      nodes = nodes.filter((n) => n.nodeKind === "frame");
    } else if (filterMode === "connected") {
      nodes = nodes.filter((n) => n.degree > 0);
    }
    const idSet = new Set(nodes.map((n) => n.id));
    const edges = snapshot.edges.filter(
      (e) => idSet.has(e.subject) && idSet.has(e.object),
    );
    return { nodes, edges };
  }, [filterMode, sessionFilter, snapshot]);

  // 选中已退役节点时在星图挂接虚星
  const recalledGhost = useMemo(() => {
    if (!frameDetail || frameDetail.frame.status !== "retired") return null;
    if (filteredGraph.nodes.some((n) => n.id === frameDetail.frame.id)) return null;
    return {
      id: frameDetail.frame.id,
      title: frameDetail.frame.title,
      preview: frameDetail.frame.preview,
      neighborIds: frameDetail.neighbors.map((n) => n.id),
    };
  }, [filteredGraph.nodes, frameDetail]);

  const activeFocusId = hoveredNode?.id ?? selectedId;

  const neighborhood = useMemo(
    () => computeNeighborhood(activeFocusId, filteredGraph.edges),
    [activeFocusId, filteredGraph.edges],
  );

  const localMatchIds = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    if (!q) return new Set<string>();
    const matches = new Set<string>();
    for (const node of filteredGraph.nodes) {
      if (
        node.title.toLowerCase().includes(q) ||
        node.preview.toLowerCase().includes(q) ||
        node.id.toLowerCase().includes(q)
      ) {
        matches.add(node.id);
      }
    }
    return matches;
  }, [filteredGraph.nodes, searchText]);

  // 供 force-graph 实时绘制回调使用的最新视觉状态快照，避免重建实例
  const visualStateRef = useRef({
    palette: themePalette,
    reducedMotion,
    selectedId,
    hoveredId: hoveredNode?.id ?? null,
    activeFocusId,
    neighborhood,
    localMatchIds,
    labelBoxes: [] as Array<{ x1: number; y1: number; x2: number; y2: number }>,
  });
  visualStateRef.current = {
    palette: themePalette,
    reducedMotion,
    selectedId,
    hoveredId: hoveredNode?.id ?? null,
    activeFocusId,
    neighborhood,
    localMatchIds,
    labelBoxes: visualStateRef.current.labelBoxes,
  };

  // force-graph reads window at module evaluation. Keep the shared builtin
  // registry usable on the server and load the renderer only for a visible view.
  useEffect(() => {
    if (!active || graphEngine || engineError) return;
    let current = true;
    void import("force-graph").then(
      (engine) => {
        if (current) setGraphEngine(engine);
      },
      (error: unknown) => {
        if (current)
          setEngineError(
            error instanceof Error && error.message
              ? error.message
              : t("cognition.error.loadGraph"),
          );
      },
    );
    return () => {
      current = false;
    };
  }, [active, graphEngine, engineError]);

  // 初始化 force-graph 真实物理星图引擎
  useEffect(() => {
    const stageEl = stageRef.current;
    if (!stageEl || !graphEngine) return;

    const fg = new graphEngine.default<CogForceNode, CogForceLink>(stageEl);
    fgRef.current = fg;

    const initRect = stageEl.getBoundingClientRect();
    fg.width(Math.max(320, Math.round(initRect.width || 960)))
      .height(Math.max(320, Math.round(initRect.height || 620)))
      .backgroundColor("rgba(0, 0, 0, 0)")
      .nodeId("id")
      .linkSource("source")
      .linkTarget("target")
      .minZoom(0.18)
      .maxZoom(5.5)
      .enableNodeDrag(true)
      .d3AlphaDecay(0.015)
      .d3VelocityDecay(0.26)
      .cooldownTime(25000)
      .autoPauseRedraw(false);

    // 调校真实物理排斥、弹性连线距离与中心星云引力
    const chargeForce = fg.d3Force("charge") as
      | { strength?: (fn: (n: CogForceNode) => number) => void; distanceMax?: (d: number) => void }
      | undefined;
    chargeForce?.strength?.((n) => (n.protected ? -280 : n.degree > 0 ? -155 : -82));
    chargeForce?.distanceMax?.(460);

    const linkForce = fg.d3Force("link") as
      | { distance?: (fn: (l: CogForceLink) => number) => void; strength?: (s: number) => void }
      | undefined;
    linkForce?.distance?.((l) => (l.dashed ? 105 : 86));
    linkForce?.strength?.(0.32);

    fg.onRenderFramePre(() => {
      visualStateRef.current.labelBoxes.length = 0;
    });

    let gravityNodes: CogForceNode[] = [];
    const coreGravity = (alpha: number) => {
      for (const node of gravityNodes) {
        if (node.x === undefined || node.y === undefined) continue;
        // 核心锚定星往中央内环牵引，连线网络中等聚拢，孤立星温和环绕外圈避免飘散
        const k = node.protected
          ? 0.095
          : node.degree > 0
            ? 0.045
            : 0.032;
        node.vx = (node.vx ?? 0) - node.x * k * alpha;
        node.vy = (node.vy ?? 0) - node.y * k * alpha;
      }
    };
    coreGravity.initialize = (nodes: CogForceNode[]) => {
      gravityNodes = nodes;
    };
    fg.d3Force("coreGravity", coreGravity);

    // 关系光丝样式与微弧度：全部取材 Morphz 实时主题色系
    fg.linkCurvature(0.14)
      .linkLineDash((link) => (link.dashed ? [4, 4] : null))
      .linkWidth((link) => {
        const vs = visualStateRef.current;
        if (vs.activeFocusId && vs.neighborhood.edgeIds.has(link.id)) return 1.75;
        return 0.78;
      })
      .linkColor((link) => {
        const vs = visualStateRef.current;
        const p = vs.palette;
        if (link.dashed) return rgbStr(p.muted, 0.72);
        const meta = relationMeta(link.relation);
        const rgb = linkThemeColor(meta.category, p);
        const hasFocus = Boolean(vs.activeFocusId);
        if (hasFocus) {
          return vs.neighborhood.edgeIds.has(link.id)
            ? rgbStr(rgb, 0.9)
            : rgbStr(rgb, 0.05);
        }
        if (vs.localMatchIds.size > 0) {
          return vs.localMatchIds.has(link.subject) ||
            vs.localMatchIds.has(link.object)
            ? rgbStr(rgb, 0.72)
            : rgbStr(rgb, 0.08);
        }
        return rgbStr(rgb, p.dark ? 0.34 : 0.28);
      })
      .linkDirectionalArrowLength((link) => {
        const vs = visualStateRef.current;
        return vs.activeFocusId && vs.neighborhood.edgeIds.has(link.id) ? 4.8 : 0;
      })
      .linkDirectionalArrowRelPos(0.86)
      .linkDirectionalParticles((link) => {
        const vs = visualStateRef.current;
        if (vs.reducedMotion) return 0;
        if (vs.activeFocusId) {
          return vs.neighborhood.edgeIds.has(link.id) ? 3 : 0;
        }
        const meta = relationMeta(link.relation);
        return meta.category === "evolution" ? 1 : 0;
      })
      .linkDirectionalParticleSpeed((link) => {
        const vs = visualStateRef.current;
        return vs.activeFocusId && vs.neighborhood.edgeIds.has(link.id)
          ? 0.0075
          : 0.0024;
      })
      .linkDirectionalParticleWidth((link) => {
        const vs = visualStateRef.current;
        return vs.activeFocusId && vs.neighborhood.edgeIds.has(link.id) ? 2.2 : 1.3;
      })
      .linkDirectionalParticleColor((link) => {
        const p = visualStateRef.current.palette;
        return rgbStr(linkThemeColor(relationMeta(link.relation).category, p), 0.92);
      });

    // 柔光星辰节点与无边框澄净标签渲染
    fg.nodeCanvasObjectMode(() => "replace")
      .nodeCanvasObject((node, ctx, globalScale) => {
        if (node.x === undefined || node.y === undefined) return;
        const vs = visualStateRef.current;
        const p = vs.palette;
        const hasFocus = Boolean(vs.activeFocusId);
        const isSelected = vs.selectedId === node.id;
        const isHovered = vs.hoveredId === node.id;
        const isNeighbor = hasFocus && vs.neighborhood.neighborIds.has(node.id);
        const isLocalMatch =
          vs.localMatchIds.size > 0 && vs.localMatchIds.has(node.id);

        let alpha =
          node.status === "retiring" && !node.protected && !node.recalled
            ? 0.72
            : 0.95;
        if (hasFocus && !isSelected && !isHovered && !isNeighbor) alpha = 0.14;
        else if (vs.localMatchIds.size > 0 && !isLocalMatch && !isSelected) alpha = 0.18;

        const baseRgb = nodeThemeColor(node, p);
        const r = node.radius;

        ctx.save();
        ctx.globalAlpha = alpha;

        // 主题同色系星芒弥散光晕（无黑圈外沿）
        if (
          node.protected ||
          isSelected ||
          isHovered ||
          isLocalMatch ||
          node.degree >= 3
        ) {
          const glowR = r * (isSelected || isHovered ? 3.3 : 2.4);
          const grad = ctx.createRadialGradient(
            node.x,
            node.y,
            r * 0.1,
            node.x,
            node.y,
            glowR,
          );
          grad.addColorStop(
            0,
            rgbStr(baseRgb, isSelected || isHovered ? 0.38 : 0.22),
          );
          grad.addColorStop(1, rgbStr(baseRgb, 0));
          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.arc(node.x, node.y, glowR, 0, Math.PI * 2);
          ctx.fill();
        }

        // 外环指示（保护锚定 / 待退役虚环 / 选中高光细环）
        if (node.protected) {
          ctx.strokeStyle = rgbStr(p.core, 0.78);
          ctx.lineWidth = 1.05 / Math.max(0.7, Math.sqrt(globalScale));
          if (node.nodeKind === "message") {
            drawRoundedDiamond(ctx, node.x, node.y, r + 1.8);
          } else if (node.nodeKind === "observation") {
            drawRoundedSquare(ctx, node.x, node.y, r + 1.8);
          } else {
            ctx.beginPath();
            ctx.arc(node.x, node.y, r + 2.4, 0, Math.PI * 2);
          }
          ctx.stroke();
        } else if (node.status === "retiring" || node.recalled) {
          ctx.save();
          ctx.setLineDash([2.2, 2.2]);
          ctx.strokeStyle = rgbStr(baseRgb, 0.78);
          ctx.lineWidth = 0.95 / Math.max(0.7, Math.sqrt(globalScale));
          ctx.beginPath();
          ctx.arc(node.x, node.y, r + 2.4, 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
        }

        if (isSelected || isHovered) {
          ctx.strokeStyle = rgbStr(p.ink, 0.85);
          ctx.lineWidth = 1.25 / Math.max(0.7, Math.sqrt(globalScale));
          ctx.beginPath();
          ctx.arc(node.x, node.y, r + 4.0, 0, Math.PI * 2);
          ctx.stroke();
        }

        // 五类几何区分绘制：消息菱形 ◆ / 观测小方 ■ / 认知圆星 ●
        ctx.fillStyle = rgbStr(baseRgb, 1);
        if (node.nodeKind === "message") {
          drawRoundedDiamond(ctx, node.x, node.y, r);
          ctx.fill();
        } else if (node.nodeKind === "observation") {
          drawRoundedSquare(ctx, node.x, node.y, r);
          ctx.fill();
        } else {
          ctx.beginPath();
          ctx.arc(node.x, node.y, r, 0, Math.PI * 2);
          ctx.fill();
          if (node.protected || node.degree >= 2 || isSelected) {
            ctx.fillStyle = rgbStr(p.glint, 0.9);
            ctx.beginPath();
            ctx.arc(
              node.x - r * 0.22,
              node.y - r * 0.22,
              Math.max(0.8, r * 0.28),
              0,
              Math.PI * 2,
            );
            ctx.fill();
          }
        }

        // 轻盈无框文字排版 + 碰撞框检测避免文字互叠
        const showLabel =
          isSelected ||
          isHovered ||
          isLocalMatch ||
          isNeighbor ||
          node.recalled ||
          (node.protected && globalScale >= 0.78) ||
          (node.degree >= 3 && globalScale >= 1.2) ||
          globalScale >= 2.1;

        if (showLabel) {
          const fontSize = Math.max(3.6, Math.min(12.5, 11.2 / globalScale));
          const text =
            node.title.length > 18
              ? `${node.title.slice(0, 17)}…`
              : node.title;
          ctx.font = `${isSelected || isHovered || node.protected ? "560" : "450"} ${fontSize}px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;
          ctx.textAlign = "center";
          ctx.textBaseline = "top";
          const ty = node.y + r + 3.6 / Math.max(0.7, globalScale);
          const textW = ctx.measureText(text).width;
          const box = {
            x1: node.x - textW / 2 - 4 / globalScale,
            y1: ty - 1 / globalScale,
            x2: node.x + textW / 2 + 4 / globalScale,
            y2: ty + fontSize * 1.2,
          };
          const mustDraw = isSelected || isHovered || node.recalled || isLocalMatch;
          const collides = vs.labelBoxes.some(
            (b) => !(box.x2 < b.x1 || box.x1 > b.x2 || box.y2 < b.y1 || box.y1 > b.y2),
          );
          if (!collides || mustDraw) {
            vs.labelBoxes.push(box);
            ctx.lineJoin = "round";
            ctx.lineWidth = Math.max(2, fontSize * 0.28);
            ctx.strokeStyle = p.labelHalo;
            ctx.strokeText(text, node.x, ty);
            ctx.fillStyle = rgbStr(p.ink, 0.92);
            ctx.fillText(text, node.x, ty);
          }
        }

        ctx.restore();
      })
      .nodePointerAreaPaint((node, color, ctx) => {
        if (node.x === undefined || node.y === undefined) return;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(node.x, node.y, node.radius + 7, 0, Math.PI * 2);
        ctx.fill();
      });

    // 交互事件：点击解剖、悬停浮标与高亮、拖拽联动回弹、双击聚焦
    let lastClickId: string | null = null;
    let lastClickAt = 0;

    fg.onNodeClick((node) => {
      const now = Date.now();
      const isDbl = lastClickId === node.id && now - lastClickAt < 340;
      lastClickId = node.id;
      lastClickAt = now;

      if (node.nodeKind === "message" || node.nodeKind === "observation") {
        frameAbortRef.current?.abort();
        setFrameLoading(false);
        setFrameDetail(null);
        setSelectedId(node.id);
        setSelectedObsNode(node);
      } else {
        void loadFrameDetailRef.current(node.id);
      }
      if (isDbl && node.x !== undefined && node.y !== undefined) {
        fg.centerAt(node.x, node.y, 480);
        fg.zoom(Math.max(2.2, fg.zoom()), 480);
      }
    });

    fg.onNodeHover((node) => {
      setHoveredNode(node);
      if (node && node.x !== undefined && node.y !== undefined) {
        const coords = fg.graph2ScreenCoords(node.x, node.y);
        setHoverScreenPos(coords);
      } else {
        setHoverScreenPos(null);
      }
    });

    fg.onNodeDrag((node) => {
      node.fx = node.x;
      node.fy = node.y;
      fg.d3ReheatSimulation();
    });

    fg.onNodeDragEnd((node) => {
      // 松手释放锁定，节点在弹性力场下自然回弹归位
      node.fx = undefined;
      node.fy = undefined;
      fg.d3ReheatSimulation();
    });

    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      fg.width(Math.round(rect.width)).height(Math.round(rect.height));
    });
    ro.observe(stageEl);

    return () => {
      ro.disconnect();
      fg._destructor();
      fgRef.current = null;
    };
  }, [graphEngine]);

  // 数据或筛选更新时喂给 force-graph（保留现有节点物理坐标与速度避免突变跳闪）
  useEffect(() => {
    const fg = fgRef.current;
    if (!fg) return;

    const currentData = fg.graphData();
    const prevPositions = new Map<
      string,
      { x?: number; y?: number; vx?: number; vy?: number }
    >();
    for (const n of currentData.nodes) {
      if (n.id !== undefined) {
        prevPositions.set(String(n.id), {
          x: n.x,
          y: n.y,
          vx: n.vx,
          vy: n.vy,
        });
      }
    }

    const nextData = buildForceGraphData(filteredGraph.nodes, filteredGraph.edges, {
      previousPositions: prevPositions,
      recalledGhost,
    });
    fg.graphData(nextData);

    if (!didInitialFitRef.current && nextData.nodes.length > 0) {
      didInitialFitRef.current = true;
      setTimeout(() => {
        fgRef.current?.zoomToFit(460, 88);
      }, 280);
    }
  }, [graphEngine, filteredGraph.edges, filteredGraph.nodes, recalledGhost]);

  const zoomAt = useCallback((factor: number) => {
    const fg = fgRef.current;
    if (!fg) return;
    const current = fg.zoom();
    const next = Math.max(0.22, Math.min(4.8, current * factor));
    fg.zoom(next, 240);
  }, []);

  const handleFitView = useCallback(() => {
    fgRef.current?.zoomToFit(420, 84);
  }, []);

  const runRecallSearch = useCallback(
    async (opts?: { cursor?: string; append?: boolean; scope?: SearchStatusScope }) => {
      const query = searchText.trim();
      if (!query) return;
      searchAbortRef.current?.abort();
      const ac = new AbortController();
      searchAbortRef.current = ac;
      const targetScope = opts?.scope ?? searchScope;
      setSearchOpen(true);
      setSearchError("");
      if (!opts?.append) setSearchPage(null);
      setLoadingMoreSearch(Boolean(opts?.append));
      setSearching(!opts?.append);
      try {
        const page = (await applicationCall(
          "cognition.search",
          {
            projectId,
            query,
            limit: 20,
            status: targetScope,
            ...(opts?.cursor ? { cursor: opts.cursor } : {}),
          },
          { signal: ac.signal },
        )) as CognitionSearchPage;
        if (ac.signal.aborted) return;
        setSearchPage((prev) =>
          opts?.append && prev
            ? {
                ...page,
                hits: [
                  ...prev.hits,
                  ...page.hits.filter(
                    (h) => !prev.hits.some((existing) => existing.frameId === h.frameId),
                  ),
                ],
              }
            : page,
        );
      } catch (error) {
        if (ac.signal.aborted) return;
        const msg =
          error instanceof Error && error.message
            ? error.message
            : t("cognition.error.search");
        setSearchError(msg);
      } finally {
        if (!ac.signal.aborted) {
          setSearching(false);
          setLoadingMoreSearch(false);
        }
      }
    },
    [projectId, searchScope, searchText],
  );

  const handleSelectSearchHit = (hit: CognitionSearchHit) => {
    dismissSearch();
    const fg = fgRef.current;
    if (fg) {
      const match = fg
        .graphData()
        .nodes.find((n) => n.id === hit.frameId);
      if (match && match.x !== undefined && match.y !== undefined) {
        fg.centerAt(match.x, match.y, 480);
        fg.zoom(Math.max(2.0, fg.zoom()), 480);
      }
    }
    void loadFrameDetail(hit.frameId);
  };

  const handleMutate = async (action: CognitionMutateAction) => {
    if (!frameDetail || mutatingAction) return;
    setMutatingAction(action);
    try {
      await applicationCall("cognition.mutate", {
        projectId,
        frameId: frameDetail.frame.id,
        action,
        expectedVersion: frameDetail.mindVersion,
        ...(frameDetail.activeSessionId
          ? { sessionId: frameDetail.activeSessionId }
          : {}),
      });
      const label =
        action === "protect"
          ? t("cognition.notice.protected")
          : action === "unprotect"
            ? t("cognition.notice.unprotected")
            : t("cognition.notice.restored");
      onNotice(label);
      await Promise.all([
        loadGraph({ silent: true }),
        loadFrameDetail(frameDetail.frame.id),
      ]);
    } catch (error) {
      const msg =
        error instanceof Error && error.message
          ? error.message
          : t("cognition.error.mutate");
      onNotice(msg);
      await loadGraph({ silent: true });
      await loadFrameDetail(frameDetail.frame.id);
    } finally {
      setMutatingAction(null);
    }
  };

  const groupedNeighbors = useMemo(() => {
    if (!frameDetail) return { incoming: [], outgoing: [] };
    return {
      incoming: frameDetail.neighbors.filter((n) => n.direction === "incoming"),
      outgoing: frameDetail.neighbors.filter((n) => n.direction === "outgoing"),
    };
  }, [frameDetail]);

  const obsNeighbors = useMemo(() => {
    if (!selectedObsNode || !snapshot) return [];
    const byId = new Map(snapshot.nodes.map((n) => [n.id, n]));
    const items: Array<{
      node: (typeof snapshot.nodes)[number];
      relation: string;
      direction: "incoming" | "outgoing";
    }> = [];
    for (const e of snapshot.edges) {
      if (e.subject === selectedObsNode.id) {
        const target = byId.get(e.object);
        if (target) items.push({ node: target, relation: e.relation, direction: "outgoing" });
      } else if (e.object === selectedObsNode.id) {
        const src = byId.get(e.subject);
        if (src) items.push({ node: src, relation: e.relation, direction: "incoming" });
      }
    }
    return items;
  }, [selectedObsNode, snapshot]);

  const hudTop = (
    <header className={cn("cognition-hud-top", toolbarTarget && "is-merged")}>
      {!toolbarTarget ? (
        <div className="cognition-hud-brand">
          <div className="cognition-title-group">
            <h1 className="cognition-title">{t("cognition.title")}</h1>
          </div>
        </div>
      ) : null}

      <div className="cognition-hud-controls">
        <div className="cognition-search-wrap">
          <Search size={13} className="cognition-search-icon" aria-hidden="true" />
          <Input unstyled
            ref={searchInput}
            maxLength={200}
            type="search"
            className="cognition-search-input"
            placeholder={t("cognition.search.placeholder")}
            aria-label={t("cognition.search.ariaLabel")}
            value={searchText}
            onChange={(e) => {
              dismissSearch();
              setSearchText(e.target.value);
            }}
            onKeyDown={(e) => {
              if (!e.nativeEvent.isComposing && e.key === "Enter" && searchText.trim()) {
                e.preventDefault();
                void runRecallSearch();
              } else if (!e.nativeEvent.isComposing && e.key === "Escape") {
                if (searchOpen) {
                  e.preventDefault();
                  e.stopPropagation();
                  dismissSearch();
                } else if (searchText) {
                  e.preventDefault();
                  e.stopPropagation();
                  setSearchText("");
                }
              }
            }}
          />
          {searchText.trim() ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="cognition-recall-trigger"
              disabled={searching}
              onClick={() => void runRecallSearch()}
            >
              {searching ? t("cognition.search.searching") : t("cognition.search.trigger")}
            </Button>
          ) : null}
        </div>

        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          className="cognition-refresh-btn"
          aria-label={t("cognition.refresh")}
          title={t("cognition.refresh")}
          disabled={loading || refreshing}
          onClick={() => void loadGraph({ silent: true })}
        >
          <RefreshCw
            size={14}
            className={loading || refreshing ? "is-spinning" : undefined}
          />
        </Button>
      </div>
    </header>
  );

  return (
    <div
      className="cognition-app"
      ref={containerRef}
      data-testid="cognition-view"
      data-merged={toolbarTarget ? "true" : undefined}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing || event.defaultPrevented) return;
        if (searchOpen) {
          dismissSearch();
          searchInput.current?.focus();
        } else if (event.target === searchInput.current && searchText) {
          setSearchText("");
        } else if (selectedId) {
          dismissInspector();
          searchInput.current?.focus();
        } else return;
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      {/* force-graph 活体物理星图舞台 */}
      <div
        ref={stageRef}
        className={`cognition-stage${hoveredNode ? " is-hovering" : ""}`}
        aria-label={t("cognition.canvas.ariaLabel")}
      />

      {toolbarTarget ? createPortal(hudTop, toolbarTarget) : hudTop}

      {/* 退役召回检索浮层 */}
      {searchOpen ? (
        <section className="cognition-search-popover" aria-label={t("cognition.search.resultsAriaLabel")}>
          <div className="cognition-search-popover-head">
            <div className="cognition-search-scopes" role="group" aria-label={t("cognition.search.scopeAriaLabel")}>
              {(
                [
                  { id: "all", label: t("cognition.search.scope.all") },
                  { id: "active", label: t("cognition.search.scope.active") },
                  { id: "retired", label: t("cognition.search.scope.retired") },
                ] as const
              ).map((scopeItem) => (
                <Button size="xs"
                  variant="ghost"
                  key={scopeItem.id}
                  type="button"
                  aria-pressed={searchScope === scopeItem.id}
                  className={cn(
                    searchScope === scopeItem.id &&
                      "is-active bg-brand-soft text-brand-strong font-semibold hover:bg-brand-soft",
                  )}
                  onClick={() => {
                    setSearchScope(scopeItem.id);
                    void runRecallSearch({ scope: scopeItem.id });
                  }}
                >
                  {scopeItem.label}
                </Button>
              ))}
            </div>
            <Button size="xs"
              type="button"
              className="cognition-close-icon"
              aria-label={t("cognition.search.close")}
              onClick={() => {
                dismissSearch();
                searchInput.current?.focus();
              }}
            >
              <X size={14} />
            </Button>
          </div>
          <div className="cognition-search-results" aria-busy={searching || loadingMoreSearch}>
            {searchError && <p role="alert" className="cognition-search-empty">{searchError}</p>}
            {searching ? (
              <div className="cognition-search-empty">{t("cognition.search.loading")}</div>
            ) : searchError && !searchPage ? null : !searchPage || searchPage.hits.length === 0 ? (
              <div className="cognition-search-empty">{t("cognition.search.empty")}</div>
            ) : (
              <>
                {searchPage.hits.map((hit) => (
                  <Button
                    key={hit.frameId}
                    type="button"
                    className="cognition-search-hit h-auto whitespace-normal"
                    onClick={() => handleSelectSearchHit(hit)}
                  >
                    <div className="cognition-search-hit-top">
                      <span className="cognition-search-hit-title">{hit.title}</span>
                      <span
                        className={`cognition-state-badge ${hit.retired ? "is-retired" : "is-active"}`}
                      >
                        {hit.retired
                          ? t("cognition.search.scope.retired")
                          : t("cognition.search.scope.active")}
                      </span>
                    </div>
                    {hit.snippet ? (
                      <p className="cognition-search-hit-snippet">{hit.snippet}</p>
                    ) : null}
                  </Button>
                ))}
                {searchPage.hasMore && searchPage.nextCursor ? (
                  <div className="cognition-search-more">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={loadingMoreSearch}
                      onClick={() =>
                        void runRecallSearch({
                          cursor: searchPage.nextCursor ?? undefined,
                          append: true,
                        })
                      }
                    >
                      {loadingMoreSearch
                        ? t("cognition.search.loadingMore")
                        : t("cognition.search.loadMore")}
                    </Button>
                  </div>
                ) : null}
              </>
            )}
          </div>
        </section>
      ) : null}

      {/* 悬停节点浮标提示 */}
      {hoveredNode && hoverScreenPos && !selectedId ? (
        <div
          className="cognition-hover-card"
          style={{
            left: Math.max(16, hoverScreenPos.x + 14),
            top: Math.max(66, hoverScreenPos.y + 14),
          }}
        >
          <div className="cognition-hover-title">{hoveredNode.title}</div>
          <div className="cognition-hover-meta">
            <span>{nodeCategoryLabel(hoveredNode)}</span>
            <span>·</span>
            <span>{t("cognition.hover.connections", { count: hoveredNode.degree })}</span>
            {hoveredNode.formedSessionTitle ? (
              <>
                <span>·</span>
                <span>{hoveredNode.formedSessionTitle}</span>
              </>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* 加载与空状态覆盖 */}
      {loading && !snapshot ? (
        <div className="cognition-overlay-center">
          <div className="cognition-empty-card">
            <RefreshCw size={18} className="animate-spin" aria-hidden="true" />
            <p>{t("cognition.loading")}</p>
          </div>
        </div>
      ) : engineError || (errorText && !snapshot) ? (
        <div className="cognition-overlay-center">
          <div className="cognition-empty-card">
            <p>{engineError ?? errorText}</p>
            <Button
              type="button"
              size="sm"
              onClick={() => engineError ? setEngineError(null) : void loadGraph()}
            >
              {t("cognition.retry")}
            </Button>
          </div>
        </div>
      ) : snapshot && filteredGraph.nodes.length === 0 && !recalledGhost ? (
        <div className="cognition-overlay-center">
          <div className="cognition-empty-card">
            <Compass size={22} />
            <p>
              {snapshot.stats.activeFrames === 0
                ? t("cognition.empty.noActive")
                : t("cognition.empty.noFiltered")}
            </p>
            {filterMode !== "all" || sessionFilter !== "all" ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  setFilterMode("all");
                  setSessionFilter("all");
                }}
              >
                {t("cognition.empty.showAll")}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* 画布顶部毛玻璃 HUD（左上筛选 + 右上视图/缩放；画布底部留给全局悬浮输入框） */}
      <div className="cognition-hud-canvas-top">
        <div className="cognition-hud-bar">
          <div className="cognition-hud-filter" role="region" aria-label={t("cognition.filter.regionAriaLabel")}>
            <TabsList unstyled className="cognition-segmented" aria-label={t("cognition.filter.tabsAriaLabel")}>
              {([
                { id: "all", label: t("cognition.filter.all") },
                { id: "protected", label: t("cognition.filter.protected") },
                { id: "frames", label: t("cognition.filter.frames") },
                { id: "connected", label: t("cognition.filter.connected") },
              ] as const).map((item) => (
                <TabsTrigger
                  key={item.id}
                  unstyled
                  active={filterMode === item.id}
                  tabIndex={filterMode === item.id ? 0 : -1}
                  className={filterMode === item.id ? "is-active" : undefined}
                  onClick={() => setFilterMode(item.id)}
                >
                  {item.label}
                </TabsTrigger>
              ))}
            </TabsList>

            {snapshot && snapshot.sessions.length > 1 ? (
              <>
                <span className="cognition-hud-divider" aria-hidden="true" />
                <div className="cognition-select-wrap">
                  <Select
                    unstyled
                    className="cognition-session-select"
                    aria-label={t("cognition.filter.sessionAriaLabel")}
                    value={sessionFilter}
                    onChange={(e) => setSessionFilter(e.target.value)}
                  >
                    <option value="all">{t("cognition.filter.sessionAll")}</option>
                    {snapshot.sessions.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.title} ({s.nodeCount})
                      </option>
                    ))}
                  </Select>
                  <ChevronDown
                    size={12}
                    className="cognition-select-caret"
                    aria-hidden="true"
                  />
                </div>
              </>
            ) : null}
          </div>

          <div className="cognition-hud-view">
            {snapshot?.stats.truncated ? (
              <>
                <div className="cognition-limit-switcher" role="group" aria-label={t("cognition.limit.ariaLabel")}>
                  <span className="cognition-truncated-note" title={t("cognition.limit.title")}>
                    {snapshot.stats.displayedNodes}/{snapshot.stats.activeFrames}
                  </span>
                  {([120, 240, 480] as const).map((preset) => (
                    <Button
                      size="xs"
                      variant="ghost"
                      key={preset}
                      type="button"
                      aria-pressed={limit === preset}
                      className={cn(
                        "cognition-limit-btn",
                        limit === preset &&
                          "is-active bg-brand-soft text-brand-strong font-semibold hover:bg-brand-soft",
                      )}
                      onClick={() => {
                        setLimit(preset);
                        didInitialFitRef.current = false;
                        void loadGraph({ silent: true, nextLimit: preset });
                      }}
                    >
                      {preset}
                    </Button>
                  ))}
                </div>
                <span className="cognition-hud-divider" aria-hidden="true" />
              </>
            ) : null}

            <div className="cognition-zoom-controls" role="group" aria-label={t("cognition.zoom.ariaLabel")}>
              <Button
                size="icon-xs"
                variant="ghost"
                type="button"
                aria-label={t("cognition.zoom.out")}
                title={t("cognition.zoom.out")}
                onClick={() => zoomAt(0.78)}
              >
                <Minus size={12} />
              </Button>
              <Button
                size="icon-xs"
                variant="ghost"
                type="button"
                aria-label={t("cognition.zoom.fit")}
                title={t("cognition.zoom.fit")}
                onClick={handleFitView}
              >
                <Maximize2 size={11} />
              </Button>
              <Button
                size="icon-xs"
                variant="ghost"
                type="button"
                aria-label={t("cognition.zoom.in")}
                title={t("cognition.zoom.in")}
                onClick={() => zoomAt(1.28)}
              >
                <Plus size={12} />
              </Button>
            </div>
          </div>
        </div>
        <div className="cognition-hud-meta-row">
          <div className="cognition-legend" aria-label={t("cognition.legend.ariaLabel")}>
            <span className="cognition-legend-item">
              <i className="is-protected" /> {t("cognition.legend.protected")}
            </span>
            <span className="cognition-legend-item">
              <i className="is-active" /> {t("cognition.legend.active")}
            </span>
            <span className="cognition-legend-item">
              <i className="is-retiring" /> {t("cognition.legend.retiring")}
            </span>
            <span className="cognition-legend-item">
              <i className="is-message" /> {t("cognition.legend.message")}
            </span>
            <span className="cognition-legend-item">
              <i className="is-observation" /> {t("cognition.legend.observation")}
            </span>
          </div>
          {snapshot ? (
            <div className="cognition-stats-inline" aria-label={t("cognition.stats.ariaLabel")}>
              <span className="cognition-version-tag">v{snapshot.mindVersion}</span>
              <span className="cognition-stat-item">
                {t("cognition.stats.active")} <strong>{formatCount(snapshot.stats.activeFrames)}</strong>
              </span>
              <span className="cognition-stat-item is-gold">
                {t("cognition.stats.protected")} <strong>{formatCount(snapshot.stats.protectedFrames)}</strong>
              </span>
              {snapshot.stats.messageObservations + snapshot.stats.otherObservations > 0 ? (
                <span className="cognition-stat-item is-wide-only">
                  {t("cognition.stats.observations")}{" "}
                  <strong>
                    {formatCount(
                      snapshot.stats.messageObservations + snapshot.stats.otherObservations,
                    )}
                  </strong>
                </span>
              ) : (
                <span className="cognition-stat-item is-wide-only">
                  {t("cognition.stats.relations")} <strong>{formatCount(snapshot.stats.totalRelations)}</strong>
                </span>
              )}
              <span className="cognition-stat-item">
                {t("cognition.stats.retired")} <strong>{formatCount(snapshot.stats.retiredFrames)}</strong>
              </span>
            </div>
          ) : null}
        </div>
      </div>

      {/* 右侧滑出：认知解剖抽屉 */}
      {selectedId ? (
        <aside className="cognition-inspector" aria-label={t("cognition.inspector.ariaLabel")}>
          <div className="cognition-inspector-header">
            <div className="cognition-inspector-badges">
              {selectedObsNode ? (
                <>
                  <span
                    className={`cognition-state-badge ${
                      selectedObsNode.nodeKind === "message"
                        ? "is-message"
                        : "is-observation"
                    }`}
                  >
                    {selectedObsNode.nodeKind === "message"
                      ? t("cognition.category.message")
                      : t("cognition.category.observation")}
                  </span>
                  {selectedObsNode.reference ? (
                    <span className="cognition-rev-meta">
                      {selectedObsNode.reference}
                    </span>
                  ) : null}
                </>
              ) : frameDetail ? (
                <>
                  <span
                    className={`cognition-state-badge ${
                      frameDetail.frame.protected
                        ? "is-protected"
                        : frameDetail.frame.status === "retired"
                          ? "is-retired"
                          : frameDetail.frame.status === "retiring"
                            ? "is-retiring"
                            : "is-active"
                    }`}
                  >
                    {frameDetail.frame.protected
                      ? t("cognition.inspector.badge.protected")
                      : frameDetail.frame.status === "retired"
                        ? t("cognition.inspector.badge.retired")
                        : frameDetail.frame.status === "retiring"
                          ? t("cognition.inspector.badge.retiring")
                          : t("cognition.inspector.badge.active")}
                  </span>
                  <span className="cognition-rev-meta">
                    v{frameDetail.mindVersion}
                    {frameDetail.frame.revision !== null
                      ? ` · rev ${frameDetail.frame.revision}`
                      : ""}
                  </span>
                </>
              ) : (
                <span className="cognition-rev-meta">{t("cognition.inspector.defaultBadge")}</span>
              )}
            </div>
            <Button size="xs"
              type="button"
              className="cognition-close-icon"
              aria-label={t("cognition.inspector.close")}
              onClick={dismissInspector}
            >
              <X size={15} />
            </Button>
          </div>

          {selectedObsNode ? (
            <div className="cognition-inspector-body">
              <h2 className="cognition-inspector-title">
                {selectedObsNode.title}
              </h2>

              <div className="cognition-section">
                <div className="cognition-section-label">{t("cognition.inspector.obsSection")}</div>
                <dl className="cognition-fields">
                  {selectedObsNode.topic ? (
                    <div className="cognition-field-row">
                      <dt>{t("cognition.inspector.obsTopic")}</dt>
                      <dd>{selectedObsNode.topic}</dd>
                    </div>
                  ) : null}
                  {selectedObsNode.actor ? (
                    <div className="cognition-field-row">
                      <dt>{t("cognition.inspector.obsActor")}</dt>
                      <dd>{selectedObsNode.actor}</dd>
                    </div>
                  ) : null}
                  {selectedObsNode.toolName ? (
                    <div className="cognition-field-row">
                      <dt>{t("cognition.inspector.obsTool")}</dt>
                      <dd>{selectedObsNode.toolName}</dd>
                    </div>
                  ) : null}
                  {selectedObsNode.formedSessionTitle ? (
                    <div className="cognition-field-row">
                      <dt>{t("cognition.inspector.obsSession")}</dt>
                      <dd>{selectedObsNode.formedSessionTitle}</dd>
                    </div>
                  ) : null}
                </dl>
                {selectedObsNode.preview ? (
                  <p className="cognition-plain-preview">
                    {selectedObsNode.preview}
                  </p>
                ) : null}
              </div>

              <div className="cognition-section">
                <div className="cognition-section-label">
                  {t("cognition.inspector.obsNeighbors", { count: obsNeighbors.length })}
                </div>
                {obsNeighbors.length === 0 ? (
                  <p className="cognition-empty-neighbors">
                    {t("cognition.inspector.obsNeighborsEmpty")}
                  </p>
                ) : (
                  <div className="cognition-neighbor-group">
                    {obsNeighbors.map((item) => {
                      const rmeta = relationMeta(item.relation);
                      return (
                        <Button
                          key={`${item.direction}-${item.relation}-${item.node.id}`}
                          type="button"
                          className="cognition-neighbor-item h-auto whitespace-normal"
                          onClick={() => {
                            if (item.node.nodeKind === "frame") {
                              void loadFrameDetail(item.node.id);
                            } else {
                              setSelectedId(item.node.id);
                              setSelectedObsNode(item.node as CogForceNode);
                            }
                          }}
                        >
                          <span className={`cognition-rel-chip is-${rmeta.category}`}>
                            {rmeta.label}
                          </span>
                          <span className="cognition-neighbor-title">
                            {item.node.title}
                          </span>
                          <span
                            className={`cognition-state-badge ${
                              item.node.nodeKind === "message"
                                ? "is-message"
                                : item.node.nodeKind === "observation"
                                  ? "is-observation"
                                  : item.node.protected
                                    ? "is-protected"
                                    : item.node.status === "retiring"
                                      ? "is-retiring"
                                      : "is-active"
                            }`}
                          >
                            {nodeCategoryLabel(item.node)}
                          </span>
                        </Button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          ) : frameLoading && (!frameDetail || frameDetail.frame.id !== selectedId) ? (
            <div className="cognition-inspector-loading">{t("cognition.inspector.loading")}</div>
          ) : frameDetail ? (
            <div className="cognition-inspector-body">
              <h2 className="cognition-inspector-title">
                {frameDetail.frame.title}
              </h2>

              {frameDetail.frame.retiringReason ? (
                <p className="cognition-retiring-note">
                  {t("cognition.inspector.retiringReason", { reason: frameDetail.frame.retiringReason })}
                </p>
              ) : null}

              <div className="cognition-inspector-actions">
                {frameDetail.frame.status === "retired" ? (
                  <Button
                    type="button"
                    size="sm"
                    disabled={mutatingAction !== null}
                    onClick={() => void handleMutate("restore")}
                  >
                    <RotateCcw size={13} />
                    <span>
                      {mutatingAction === "restore"
                        ? t("cognition.inspector.action.restoring")
                        : t("cognition.inspector.action.restore")}
                    </span>
                  </Button>
                ) : frameDetail.frame.protected ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={mutatingAction !== null}
                    onClick={() => void handleMutate("unprotect")}
                  >
                    <Anchor size={13} />
                    <span>
                      {mutatingAction === "unprotect"
                        ? t("cognition.inspector.action.unprotecting")
                        : t("cognition.inspector.action.unprotect")}
                    </span>
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    disabled={mutatingAction !== null}
                    onClick={() => void handleMutate("protect")}
                  >
                    <Anchor size={13} />
                    <span>
                      {mutatingAction === "protect"
                        ? t("cognition.inspector.action.protecting")
                        : t("cognition.inspector.action.protect")}
                    </span>
                  </Button>
                )}
              </div>

              <div className="cognition-section">
                <div className="cognition-section-label">{t("cognition.inspector.contentSection")}</div>
                {frameDetail.frame.fields.length > 0 ? (
                  <dl className="cognition-fields">
                    {frameDetail.frame.fields.map((field, idx) => (
                      <div key={`${field.key}-${idx}`} className="cognition-field-row">
                        <dt>{field.label}</dt>
                        <dd>{field.value}</dd>
                      </div>
                    ))}
                  </dl>
                ) : (
                  <p className="cognition-plain-preview">
                    {frameDetail.frame.preview || frameDetail.frame.body}
                  </p>
                )}

                <Button
                  type="button"
                  className="cognition-raw-toggle h-auto whitespace-normal"
                  onClick={() => setRawExpanded((v) => !v)}
                >
                  {rawExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  <span>{t("cognition.inspector.rawToggle")}</span>
                </Button>
                {rawExpanded ? (
                  <pre className="cognition-raw-sexpr">{frameDetail.frame.body}</pre>
                ) : null}
              </div>

              {frameDetail.frame.formedSessionTitle ||
              frameDetail.frame.sourceSessionTitles.length > 0 ? (
                <div className="cognition-section">
                  <div className="cognition-section-label">{t("cognition.inspector.provenanceSection")}</div>
                  <div className="cognition-provenance-list">
                    {frameDetail.frame.formedSessionTitle ? (
                      <span className="cognition-provenance-tag">
                        {t("cognition.inspector.formedIn", { title: frameDetail.frame.formedSessionTitle })}
                      </span>
                    ) : null}
                    {frameDetail.frame.sourceSessionTitles
                      .filter((s) => s !== frameDetail.frame.formedSessionTitle)
                      .map((s) => (
                        <span key={s} className="cognition-provenance-tag">
                          {t("cognition.inspector.relatedChat", { title: s })}
                        </span>
                      ))}
                  </div>
                </div>
              ) : null}

              <div className="cognition-section">
                <div className="cognition-section-label">
                  {t("cognition.inspector.neighborsSection", { count: frameDetail.neighbors.length })}
                </div>

                {frameDetail.neighbors.length === 0 ? (
                  <p className="cognition-empty-neighbors">
                    {t("cognition.inspector.neighborsEmpty")}
                  </p>
                ) : (
                  <div className="cognition-neighbor-groups">
                    {groupedNeighbors.incoming.length > 0 ? (
                      <div className="cognition-neighbor-group">
                        <div className="cognition-neighbor-group-title">
                          <ArrowDownLeft size={12} />
                          <span>{t("cognition.inspector.incoming")}</span>
                        </div>
                        {groupedNeighbors.incoming.map((nb) => {
                          const rmeta = relationMeta(nb.relation);
                          return (
                            <Button
                              key={`in-${nb.relation}-${nb.id}`}
                              type="button"
                              className="cognition-neighbor-item h-auto whitespace-normal"
                              onClick={() => void loadFrameDetail(nb.id)}
                            >
                              <span className={`cognition-rel-chip is-${rmeta.category}`}>
                                {rmeta.label}
                              </span>
                              <span className="cognition-neighbor-title">
                                {nb.title}
                              </span>
                              {nb.status === "retired" ? (
                                <span className="cognition-state-badge is-retired">
                                  {t("cognition.inspector.badge.retired")}
                                </span>
                              ) : nb.protected ? (
                                <span className="cognition-state-badge is-protected">
                                  {t("cognition.inspector.badge.coreShort")}
                                </span>
                              ) : null}
                            </Button>
                          );
                        })}
                      </div>
                    ) : null}

                    {groupedNeighbors.outgoing.length > 0 ? (
                      <div className="cognition-neighbor-group">
                        <div className="cognition-neighbor-group-title">
                          <ArrowUpRight size={12} />
                          <span>{t("cognition.inspector.outgoing")}</span>
                        </div>
                        {groupedNeighbors.outgoing.map((nb) => {
                          const rmeta = relationMeta(nb.relation);
                          return (
                            <Button
                              key={`out-${nb.relation}-${nb.id}`}
                              type="button"
                              className="cognition-neighbor-item h-auto whitespace-normal"
                              onClick={() => void loadFrameDetail(nb.id)}
                            >
                              <span className={`cognition-rel-chip is-${rmeta.category}`}>
                                {rmeta.label}
                              </span>
                              <span className="cognition-neighbor-title">
                                {nb.title}
                              </span>
                              {nb.status === "retired" ? (
                                <span className="cognition-state-badge is-retired">
                                  {t("cognition.inspector.badge.retired")}
                                </span>
                              ) : nb.protected ? (
                                <span className="cognition-state-badge is-protected">
                                  {t("cognition.inspector.badge.coreShort")}
                                </span>
                              ) : null}
                            </Button>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                )}
              </div>
            </div>
          ) : null}
        </aside>
      ) : null}
    </div>
  );
}
