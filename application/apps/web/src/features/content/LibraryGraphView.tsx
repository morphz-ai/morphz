import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type ForceGraph from "force-graph";
import {
  ArrowLeftRight,
  ChevronDown,
  Compass,
  ExternalLink,
  Focus,
  LayoutGrid,
  List,
  Maximize2,
  Minus,
  Network,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import type { Workspace } from "../../../../../packages/core/src/model.js";
import { localizedOwnershipTitle } from "../../project-option-labels.js";
import {
  WORK_RELATION_PAIR_MAX_REASONS,
  type WorkRelationKind,
} from "../../../../../packages/core/src/work-relations.js";
import type { WorkspaceClient } from "../../client.js";
import type {
  PlatformContent,
  PlatformContentGraph,
  PlatformContentGraphEdge,
} from "../../platform-client.js";
import {
  Button,
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Input,
  PopoverSurface,
  Select,
  TabsList,
  TabsTrigger,
} from "../../components/ui/index.js";
import { cn } from "../../lib/utils.js";
import {
  contentGraphCache,
  syncWorkspaceCacheScope,
  workRelationsCache,
  workspaceCacheScope,
} from "../../cache/workspace-caches.js";
import {
  buildLibraryGraphData,
  computeLibraryNeighborhood,
  matchLibraryGraphQuery,
  unorderedPairKey,
  type LibraryForceLink,
  type LibraryForceNode,
} from "./library-graph-engine.js";
import {
  ALL_RELATION_KINDS,
  KNOWLEDGE_RELATION_KINDS,
  relationMeta,
} from "./relation-meta.js";
import { t, useLocale } from "../../i18n/index.js";
import { intlLocale } from "../../i18n/format.js";

type GraphKindFilter = "all" | WorkRelationKind;
type GraphLimitPreset = 120 | 240 | 300;
type RgbColor = { r: number; g: number; b: number };

type LibraryGraphPalette = {
  dark: boolean;
  accent: RgbColor;
  ink: RgbColor;
  muted: RgbColor;
  popoverBg: RgbColor;
  border: RgbColor;
  labelHalo: string;
  byKind: Record<WorkRelationKind, RgbColor>;
  clusterPalette: RgbColor[];
};

function getFilterKinds(): ReadonlyArray<{ id: GraphKindFilter; label: string }> {
  return [
    { id: "all", label: t("library.common.all") },
    { id: "references", label: t("library.relation.references.label") },
    { id: "supports", label: t("library.relation.supports.label") },
    { id: "contradicts", label: t("library.relation.contradicts.label") },
    { id: "extends", label: t("library.relation.extends.label") },
    { id: "derives_from", label: t("library.relation.derives_from.label") },
  ];
}

const LIMIT_PRESETS: readonly GraphLimitPreset[] = [120, 240, 300];
const CURVATURE = 0.12;

let samplerCtx: CanvasRenderingContext2D | null = null;
function cssColorToRgb(cssValue: string, fallback: RgbColor): RgbColor {
  if (typeof document === "undefined" || !cssValue) return fallback;
  try {
    if (!samplerCtx) {
      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      samplerCtx = canvas.getContext("2d", { willReadFrequently: true });
    }
    const ctx = samplerCtx;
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

function rgbStr(color: RgbColor, alpha = 1): string {
  return `rgba(${color.r}, ${color.g}, ${color.b}, ${alpha})`;
}

function resolveCssVarRgb(
  el: HTMLElement | null,
  varName: string,
  fallback: RgbColor,
): RgbColor {
  if (!el || typeof document === "undefined") return fallback;
  const probe = document.createElement("span");
  probe.style.position = "absolute";
  probe.style.visibility = "hidden";
  probe.style.pointerEvents = "none";
  probe.style.color = `var(${varName})`;
  el.appendChild(probe);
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

function resolveLibraryPalette(el: HTMLElement | null): LibraryGraphPalette {
  const dark = isDarkAppearance(el);
  const accent = resolveCssVarRgb(
    el,
    "--studio-accent",
    dark ? { r: 86, g: 208, b: 222 } : { r: 15, g: 123, b: 136 },
  );
  const cyan = resolveCssVarRgb(
    el,
    "--monitor-cyan",
    { r: 20, g: 184, b: 166 },
  );
  const emerald = resolveCssVarRgb(
    el,
    "--monitor-emerald",
    { r: 16, g: 185, b: 129 },
  );
  const amber = resolveCssVarRgb(
    el,
    "--monitor-amber",
    { r: 245, g: 158, b: 11 },
  );
  const sky = resolveCssVarRgb(
    el,
    "--monitor-sky",
    { r: 56, g: 189, b: 248 },
  );
  const rose = resolveCssVarRgb(
    el,
    "--monitor-rose",
    { r: 244, g: 63, b: 94 },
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
  const popoverBg = resolveCssVarRgb(
    el,
    "--studio-surface-popover",
    dark ? { r: 22, g: 26, b: 36 } : { r: 248, g: 250, b: 252 },
  );
  const border = resolveCssVarRgb(
    el,
    "--studio-border",
    dark ? { r: 64, g: 72, b: 88 } : { r: 210, g: 216, b: 226 },
  );

  return {
    dark,
    accent,
    ink,
    muted,
    popoverBg,
    border,
    labelHalo: rgbStr(canvasBg, dark ? 0.9 : 0.94),
    byKind: {
      references: accent,
      supports: emerald,
      contradicts: rose,
      extends: cyan,
      derives_from: amber,
      produces: sky,
      uses: muted,
    },
    clusterPalette: [accent, sky, emerald, amber, cyan, rose],
  };
}

function quadraticBezierMidpoint(
  sx: number,
  sy: number,
  tx: number,
  ty: number,
  curvature: number,
): { cx: number; cy: number; mx: number; my: number } {
  const dx = tx - sx;
  const dy = ty - sy;
  // Matches force-graph quadratic Bezier control point offset
  const cx = (sx + tx) / 2 - curvature * dy;
  const cy = (sy + ty) / 2 + curvature * dx;
  const mx = 0.25 * sx + 0.5 * cx + 0.25 * tx;
  const my = 0.25 * sy + 0.5 * cy + 0.25 * ty;
  return { cx, cy, mx, my };
}

function resolveLinkEndpoints(link: LibraryForceLink): {
  sx: number;
  sy: number;
  tx: number;
  ty: number;
} | null {
  const s =
    typeof link.source === "object" && link.source ? link.source : undefined;
  const t =
    typeof link.target === "object" && link.target ? link.target : undefined;
  if (
    !s ||
    !t ||
    s.x === undefined ||
    s.y === undefined ||
    t.x === undefined ||
    t.y === undefined
  ) {
    return null;
  }
  return { sx: s.x, sy: s.y, tx: t.x, ty: t.y };
}

function formatEdgeTimestamp(iso: string): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return "";
  return new Date(parsed).toLocaleDateString(intlLocale(), {
    month: "numeric",
    day: "numeric",
  });
}

function contentKindBadge(kind: string): string {
  switch (kind) {
    case "document":
      return t("library.common.document");
    case "script":
      return t("library.common.script");
    case "publication":
    case "book":
      return t("library.common.publication");
    case "pdf":
      return "PDF";
    case "table":
      return t("library.common.table");
    case "website":
      return t("library.common.website");
    case "image":
      return t("library.common.image");
    case "interactive":
      return t("library.common.interactive");
    default:
      return t("library.common.libraryItem");
  }
}

function formatGraphLoadError(err: unknown): string {
  if (err instanceof Error) {
    const trimmed = err.message.trim();
    if (
      err.name === "ZodError" ||
      trimmed.startsWith("[") ||
      trimmed.length > 220
    ) {
      return t("library.graph.dataMalformed");
    }
    if (trimmed) return trimmed;
  }
  return t("library.graph.loadFailed");
}

export function LibraryGraphView({
  client,
  projects,
  catalog,
  scope,
  onScopeChange,
  onOpen,
  onSwitchLayout,
}: {
  client: WorkspaceClient;
  projects: Workspace["projects"];
  catalog: boolean;
  scope: string;
  onScopeChange?: (scope: string) => void;
  onOpen: (id: string) => void;
  onSwitchLayout?: (layout: "list" | "grid") => void;
}) {
  useLocale();
  const filterKinds = getFilterKinds();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const fgRef = useRef<ForceGraph<LibraryForceNode, LibraryForceLink> | null>(
    null,
  );
  const [graphEngine, setGraphEngine] = useState<typeof import("force-graph")>();
  const [engineError, setEngineError] = useState<string | null>(null);
  const didInitialFitRef = useRef(false);

  const [graph, setGraph] = useState<PlatformContentGraph | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [palette, setPalette] = useState<LibraryGraphPalette>(() =>
    resolveLibraryPalette(null),
  );
  const [reducedMotion, setReducedMotion] = useState(false);

  const [kindFilter, setKindFilter] = useState<GraphKindFilter>("all");
  const [includeIsolated, setIncludeIsolated] = useState(true);
  const [focusContentId, setFocusContentId] = useState<string | null>(null);
  const [limit, setLimit] = useState<GraphLimitPreset>(120);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);

  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedPairKey, setSelectedPairKey] = useState<string | null>(null);
  const [hoveredNode, setHoveredNode] = useState<LibraryForceNode | null>(null);
  const [hoveredLink, setHoveredLink] = useState<LibraryForceLink | null>(null);
  const [hoverScreenPos, setHoverScreenPos] = useState<{
    x: number;
    y: number;
  } | null>(null);

  // Inspector inline mutations
  const [actionError, setActionError] = useState("");
  const [editingRelationId, setEditingRelationId] = useState<string | null>(
    null,
  );
  const [editKind, setEditKind] = useState<WorkRelationKind>("references");
  const [editReason, setEditReason] = useState("");
  const [mutatingId, setMutatingId] = useState<string | null>(null);

  // Append reason form in Link Inspector
  const [appendReversed, setAppendReversed] = useState(false);
  const [appendKind, setAppendKind] = useState<WorkRelationKind>("supports");
  const [appendReason, setAppendReason] = useState("");
  const [appending, setAppending] = useState(false);

  // Create relation dialog
  const [createOpen, setCreateOpen] = useState(false);
  const [createFromId, setCreateFromId] = useState("");
  const [createToId, setCreateToId] = useState("");
  const [createKind, setCreateKind] = useState<WorkRelationKind>("references");
  const [createReason, setCreateReason] = useState("");
  const [createCandidates, setCreateCandidates] = useState<PlatformContent[]>(
    [],
  );
  const [createLoading, setCreateLoading] = useState(false);
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState("");

  const loadAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const hasLoadedRef = useRef(false);
  const clientRef = useRef(client);
  clientRef.current = client;
  const lastCatalogVersionRef = useRef(client.contentCatalogVersion);
  const authScope = `${client.boot?.centerId ?? ""}:${client.boot?.principalId ?? ""}:${client.boot?.csrfToken ?? ""}:${client.contentAccessGeneration}`;

  const effectiveProjectId = !catalog
    ? scope
    : scope === "all"
      ? undefined
      : scope;

  const projectTitleMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) {
      map.set(p.id, localizedOwnershipTitle(p));
    }
    return map;
  }, [projects]);

  const scopedProjects = useMemo(
    () =>
      projects.filter(
        (p) =>
          !p.deletedAt &&
          !p.archivedAt &&
          (!p.kind || ["project", "desk"].includes(p.kind)),
      ),
    [projects],
  );

  const loadGraph = useCallback(
    async (opts?: {
      silent?: boolean;
      force?: boolean;
      nextLimit?: GraphLimitPreset;
      selectPairKey?: string;
    }) => {
      const currentClient = clientRef.current;
      if (typeof currentClient.readContentGraph !== "function") {
        setLoading(false);
        setRefreshing(false);
        setErrorText(t("library.graph.envUnsupported"));
        return;
      }
      const targetLimit = opts?.nextLimit ?? limit;
      const cacheScope = workspaceCacheScope(currentClient);
      if (cacheScope) syncWorkspaceCacheScope(cacheScope);
      const graphCacheKey = `${authScope}:${effectiveProjectId ?? "all"}:${kindFilter}:${includeIsolated ? "1" : "0"}:${focusContentId ?? ""}:${targetLimit}`;
      const cached =
        !opts?.force && cacheScope
          ? contentGraphCache.get(graphCacheKey)
          : undefined;
      if (cached) {
        hasLoadedRef.current = true;
        setGraph(cached.snapshot);
        setErrorText(null);
        if (cached.catalogVersion === currentClient.contentCatalogVersion) {
          setLoading(false);
          setRefreshing(false);
          if (opts?.selectPairKey) {
            setSelectedNodeId(null);
            setSelectedPairKey(opts.selectPairKey);
          }
          return;
        }
      }
      loadAbortRef.current?.abort();
      const ac = new AbortController();
      loadAbortRef.current = ac;
      if (opts?.silent || cached) setRefreshing(true);
      else setLoading(true);
      setErrorText(null);
      try {
        const next = await currentClient.readContentGraph(
          {
            ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
            ...(kindFilter !== "all" ? { kinds: [kindFilter] } : {}),
            includeIsolated,
            ...(focusContentId ? { focusContentId } : {}),
            limit: targetLimit,
          },
          ac.signal,
        );
        if (ac.signal.aborted || !mountedRef.current) return;
        hasLoadedRef.current = true;
        if (cacheScope) {
          contentGraphCache.set(graphCacheKey, {
            catalogVersion: currentClient.contentCatalogVersion,
            snapshot: next,
          });
        }
        setGraph(next);
        if (opts?.selectPairKey) {
          setSelectedNodeId(null);
          setSelectedPairKey(opts.selectPairKey);
        }
      } catch (err) {
        if (ac.signal.aborted || !mountedRef.current) return;
        setErrorText(formatGraphLoadError(err));
      } finally {
        if (!ac.signal.aborted && mountedRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [
      authScope,
      effectiveProjectId,
      focusContentId,
      includeIsolated,
      kindFilter,
      limit,
    ],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    void loadGraph({ silent: hasLoadedRef.current });
  }, [loadGraph]);

  // Debounced silent refresh when catalog changes while Graph view is active
  useEffect(() => {
    if (client.contentCatalogVersion === lastCatalogVersionRef.current) return;
    lastCatalogVersionRef.current = client.contentCatalogVersion;
    const timer = window.setTimeout(() => {
      void loadGraph({ silent: true });
    }, 400);
    return () => window.clearTimeout(timer);
  }, [client.contentCatalogVersion, loadGraph]);

  // Live theme observer + reduced-motion listener
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const syncPalette = () => setPalette(resolveLibraryPalette(el));
    syncPalette();

    const targets: Element[] = [document.documentElement];
    const appHost = el.closest(".app");
    if (appHost && appHost !== document.documentElement) targets.push(appHost);

    const observers = targets.map((target) => {
      const mo = new MutationObserver(() => {
        requestAnimationFrame(syncPalette);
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
    darkMq?.addEventListener?.("change", syncPalette);

    const motionMq = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const syncMotion = () => setReducedMotion(Boolean(motionMq?.matches));
    syncMotion();
    motionMq?.addEventListener?.("change", syncMotion);

    return () => {
      observers.forEach((mo) => mo.disconnect());
      darkMq?.removeEventListener?.("change", syncPalette);
      motionMq?.removeEventListener?.("change", syncMotion);
    };
  }, []);

  // Build force-graph dataset while preserving existing positions
  const graphData = useMemo(() => {
    if (!graph) return { nodes: [] as LibraryForceNode[], links: [] as LibraryForceLink[] };
    const prevPositions = new Map<
      string,
      { x: number; y: number; vx?: number; vy?: number }
    >();
    const current = fgRef.current?.graphData();
    if (current) {
      for (const n of current.nodes) {
        if (n.id !== undefined && n.x !== undefined && n.y !== undefined) {
          prevPositions.set(String(n.id), {
            x: n.x,
            y: n.y,
            vx: n.vx,
            vy: n.vy,
          });
        }
      }
    }
    return buildLibraryGraphData(graph, { previousPositions: prevPositions });
  }, [graph]);

  const nodesById = useMemo(
    () => new Map(graphData.nodes.map((node) => [node.id, node])),
    [graphData.nodes],
  );
  const linksByPairKey = useMemo(
    () => new Map(graphData.links.map((link) => [link.pairKey, link])),
    [graphData.links],
  );

  // Sync selection validity if graph reloads after deletion
  useEffect(() => {
    if (!graph) return;
    if (selectedNodeId && !nodesById.has(selectedNodeId)) {
      setSelectedNodeId(null);
    }
    if (selectedPairKey && !linksByPairKey.has(selectedPairKey)) {
      setSelectedPairKey(null);
      setEditingRelationId(null);
    }
  }, [graph, linksByPairKey, nodesById, selectedNodeId, selectedPairKey]);

  const selectedNode = selectedNodeId
    ? (nodesById.get(selectedNodeId) ?? null)
    : null;
  const selectedLink = selectedPairKey
    ? (linksByPairKey.get(selectedPairKey) ?? null)
    : null;

  const activeNodeFocusId = hoveredNode?.id ?? selectedNodeId;
  const activeLinkPairKey = hoveredLink?.pairKey ?? selectedPairKey;

  const neighborhood = useMemo(
    () => computeLibraryNeighborhood(activeNodeFocusId, graphData.links),
    [activeNodeFocusId, graphData.links],
  );

  const searchMatches = useMemo(
    () =>
      matchLibraryGraphQuery(
        graphData.nodes,
        graphData.links,
        searchQuery,
        projectTitleMap,
      ),
    [graphData.links, graphData.nodes, projectTitleMap, searchQuery],
  );

  const searchResultItems = useMemo(() => {
    const q = searchQuery.trim().toLocaleLowerCase();
    if (!q) return { nodes: [] as LibraryForceNode[], links: [] as LibraryForceLink[] };
    const matchedNodes = graphData.nodes
      .filter((n) => searchMatches.nodeIds.has(n.id))
      .slice(0, 6);
    const matchedLinks = graphData.links
      .filter((link) =>
        link.relations.some(
          (r) =>
            (r.reason ?? "").toLocaleLowerCase().includes(q) ||
            relationMeta(r.type).label.toLocaleLowerCase().includes(q) ||
            (nodesById.get(link.fromId)?.title ?? "")
              .toLocaleLowerCase()
              .includes(q) ||
            (nodesById.get(link.toId)?.title ?? "")
              .toLocaleLowerCase()
              .includes(q),
        ),
      )
      .slice(0, 8);
    return { nodes: matchedNodes, links: matchedLinks };
  }, [graphData.links, graphData.nodes, nodesById, searchMatches.nodeIds, searchQuery]);

  const visualStateRef = useRef({
    palette,
    reducedMotion,
    selectedNodeId,
    hoveredNodeId: hoveredNode?.id ?? null,
    activeNodeFocusId,
    selectedPairKey,
    hoveredPairKey: hoveredLink?.pairKey ?? null,
    activeLinkPairKey,
    neighborhood,
    searchNodeIds: searchMatches.nodeIds,
    searchPairKeys: searchMatches.pairKeys,
    hasSearch: Boolean(searchQuery.trim()),
    labelBoxes: [] as Array<{ x1: number; y1: number; x2: number; y2: number }>,
  });
  visualStateRef.current = {
    palette,
    reducedMotion,
    selectedNodeId,
    hoveredNodeId: hoveredNode?.id ?? null,
    activeNodeFocusId,
    selectedPairKey,
    hoveredPairKey: hoveredLink?.pairKey ?? null,
    activeLinkPairKey,
    neighborhood,
    searchNodeIds: searchMatches.nodeIds,
    searchPairKeys: searchMatches.pairKeys,
    hasSearch: Boolean(searchQuery.trim()),
    labelBoxes: visualStateRef.current.labelBoxes,
  };

  // Lazy load force-graph
  useEffect(() => {
    if (graphEngine || engineError) return;
    let active = true;
    void import("force-graph").then(
      (engine) => {
        if (active) setGraphEngine(engine);
      },
      (err: unknown) => {
        if (active) {
          setEngineError(
            err instanceof Error && err.message
              ? err.message
              : t("library.graph.engineLoadFailed"),
          );
        }
      },
    );
    return () => {
      active = false;
    };
  }, [graphEngine, engineError]);

  // Initialize force-graph instance
  useEffect(() => {
    const stageEl = stageRef.current;
    if (!stageEl || !graphEngine) return;

    const fg = new graphEngine.default<LibraryForceNode, LibraryForceLink>(
      stageEl,
    );
    fgRef.current = fg;

    const initRect = stageEl.getBoundingClientRect();
    fg.width(Math.max(320, Math.round(initRect.width || 900)))
      .height(Math.max(320, Math.round(initRect.height || 580)))
      .backgroundColor("rgba(0, 0, 0, 0)")
      .nodeId("id")
      .linkSource("source")
      .linkTarget("target")
      .minZoom(0.2)
      .maxZoom(5.5)
      .enableNodeDrag(true)
      .linkHoverPrecision(6)
      .d3AlphaDecay(0.018)
      .d3VelocityDecay(0.28)
      .cooldownTime(18000)
      .autoPauseRedraw(false);

    const chargeForce = fg.d3Force("charge") as
      | {
          strength?: (fn: (n: LibraryForceNode) => number) => void;
          distanceMax?: (d: number) => void;
        }
      | undefined;
    chargeForce?.strength?.((n) => (n.degree > 0 ? -170 : -90));
    chargeForce?.distanceMax?.(420);

    const linkForce = fg.d3Force("link") as
      | {
          distance?: (fn: (l: LibraryForceLink) => number) => void;
          strength?: (s: number) => void;
        }
      | undefined;
    linkForce?.distance?.((l) => (l.isCrossProject ? 115 : 85));
    linkForce?.strength?.(0.32);

    let clusterNodes: LibraryForceNode[] = [];
    const projectClusterGravity = (alpha: number) => {
      for (const node of clusterNodes) {
        if (node.x === undefined || node.y === undefined) continue;
        node.vx = (node.vx ?? 0) + (node.baseX - node.x) * 0.032 * alpha;
        node.vy = (node.vy ?? 0) + (node.baseY - node.y) * 0.032 * alpha;
      }
    };
    projectClusterGravity.initialize = (nodes: LibraryForceNode[]) => {
      clusterNodes = nodes;
    };
    fg.d3Force("projectCluster", projectClusterGravity);

    fg.onRenderFramePre(() => {
      visualStateRef.current.labelBoxes.length = 0;
    });

    fg.linkCurvature(CURVATURE)
      .linkLineDash((link) => (link.isCrossProject ? [4, 3] : null))
      .linkWidth((link) => {
        const vs = visualStateRef.current;
        const isPicked = vs.activeLinkPairKey === link.pairKey;
        const inNodeNeighborhood =
          Boolean(vs.activeNodeFocusId) &&
          vs.neighborhood.pairKeys.has(link.pairKey);
        const base = Math.min(2.6, 1.0 + (link.count - 1) * 0.35);
        if (isPicked) return Math.max(2.6, base + 1.1);
        if (inNodeNeighborhood) return Math.max(2.0, base + 0.5);
        return base;
      })
      .linkColor((link) => {
        const vs = visualStateRef.current;
        const p = vs.palette;
        const rgb = p.byKind[link.dominantKind] ?? p.accent;
        const isPicked = vs.activeLinkPairKey === link.pairKey;
        if (isPicked) return rgbStr(rgb, 0.96);
        if (vs.activeLinkPairKey) return rgbStr(rgb, 0.1);
        if (vs.activeNodeFocusId) {
          return vs.neighborhood.pairKeys.has(link.pairKey)
            ? rgbStr(rgb, 0.92)
            : rgbStr(rgb, 0.08);
        }
        if (vs.hasSearch) {
          return vs.searchPairKeys.has(link.pairKey)
            ? rgbStr(rgb, 0.85)
            : rgbStr(rgb, 0.09);
        }
        return rgbStr(rgb, p.dark ? 0.52 : 0.45);
      })
      .linkDirectionalArrowLength((link) => {
        const vs = visualStateRef.current;
        if (link.isBidirectional) return 0;
        const isFocus =
          vs.activeLinkPairKey === link.pairKey ||
          (Boolean(vs.activeNodeFocusId) &&
            vs.neighborhood.pairKeys.has(link.pairKey));
        return isFocus ? 4.6 : 0;
      })
      .linkDirectionalArrowRelPos(0.84)
      .linkPointerAreaPaint((link, color, ctx, globalScale) => {
        const pts = resolveLinkEndpoints(link);
        if (!pts) return;
        const { cx, cy } = quadraticBezierMidpoint(
          pts.sx,
          pts.sy,
          pts.tx,
          pts.ty,
          CURVATURE,
        );
        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = Math.max(12, 14 / Math.max(0.5, globalScale));
        ctx.beginPath();
        ctx.moveTo(pts.sx, pts.sy);
        ctx.quadraticCurveTo(cx, cy, pts.tx, pts.ty);
        ctx.stroke();
        ctx.restore();
      })
      .linkCanvasObjectMode(() => "after")
      .linkCanvasObject((link, ctx, globalScale) => {
        const vs = visualStateRef.current;
        const isPicked = vs.activeLinkPairKey === link.pairKey;
        const inNeighborhood =
          Boolean(vs.activeNodeFocusId) &&
          vs.neighborhood.pairKeys.has(link.pairKey);
        const showBadge = link.count > 1 || isPicked || inNeighborhood;
        if (!showBadge) return;
        if (vs.activeLinkPairKey && !isPicked && link.count <= 1) return;

        const pts = resolveLinkEndpoints(link);
        if (!pts) return;
        const { mx, my } = quadraticBezierMidpoint(
          pts.sx,
          pts.sy,
          pts.tx,
          pts.ty,
          CURVATURE,
        );
        const p = vs.palette;
        const rgb = p.byKind[link.dominantKind] ?? p.accent;
        const label =
          link.count > 1
            ? String(link.count)
            : relationMeta(link.dominantKind).label;

        const fontSize = Math.max(4, Math.min(10.5, 9.5 / globalScale));
        const padX = Math.max(2.5, 5 / globalScale);
        const padY = Math.max(1.2, 2.2 / globalScale);
        ctx.save();
        ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;
        const textW = ctx.measureText(label).width;
        const boxW = textW + padX * 2;
        const boxH = fontSize + padY * 2;
        const radius = boxH / 2;

        ctx.globalAlpha =
          vs.activeLinkPairKey && !isPicked
            ? 0.25
            : vs.activeNodeFocusId && !inNeighborhood
              ? 0.2
              : 0.96;

        ctx.fillStyle = rgbStr(p.popoverBg, 0.94);
        ctx.beginPath();
        ctx.roundRect(mx - boxW / 2, my - boxH / 2, boxW, boxH, radius);
        ctx.fill();

        ctx.lineWidth = Math.max(0.6, 1 / Math.max(0.7, globalScale));
        ctx.strokeStyle = rgbStr(rgb, isPicked ? 0.95 : 0.72);
        ctx.stroke();

        ctx.fillStyle = rgbStr(isPicked ? p.ink : rgb, 0.98);
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(label, mx, my);
        ctx.restore();
      });

    fg.nodeCanvasObjectMode(() => "replace")
      .nodeCanvasObject((node, ctx, globalScale) => {
        if (node.x === undefined || node.y === undefined) return;
        const vs = visualStateRef.current;
        const p = vs.palette;
        const isSelected = vs.selectedNodeId === node.id;
        const isHovered = vs.hoveredNodeId === node.id;
        const isNeighbor =
          Boolean(vs.activeNodeFocusId) &&
          vs.neighborhood.neighborIds.has(node.id);
        const isLinkEndpoint = Boolean(
          vs.activeLinkPairKey &&
            vs.activeLinkPairKey
              .split("|")
              .some((part) => part === node.id),
        );
        const isSearchHit =
          vs.hasSearch && vs.searchNodeIds.has(node.id);

        let alpha = node.inScope ? 0.95 : 0.78;
        if (vs.activeLinkPairKey && !isLinkEndpoint) alpha = 0.14;
        else if (
          vs.activeNodeFocusId &&
          !isSelected &&
          !isHovered &&
          !isNeighbor
        ) {
          alpha = 0.14;
        } else if (vs.hasSearch && !isSearchHit && !isSelected) {
          alpha = 0.18;
        }

        const baseRgb =
          p.clusterPalette[node.projectColorIndex % p.clusterPalette.length] ??
          p.accent;
        const r = node.radius;

        ctx.save();
        ctx.globalAlpha = alpha;

        if (
          isSelected ||
          isHovered ||
          isLinkEndpoint ||
          isSearchHit ||
          node.degree >= 2
        ) {
          const glowR = r * (isSelected || isHovered || isLinkEndpoint ? 3.2 : 2.3);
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
            rgbStr(baseRgb, isSelected || isHovered ? 0.42 : 0.22),
          );
          grad.addColorStop(1, rgbStr(baseRgb, 0));
          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.arc(node.x, node.y, glowR, 0, Math.PI * 2);
          ctx.fill();
        }

        if (!node.inScope) {
          ctx.save();
          ctx.setLineDash([2.2, 2.0]);
          ctx.strokeStyle = rgbStr(baseRgb, 0.85);
          ctx.lineWidth = 1.05 / Math.max(0.7, Math.sqrt(globalScale));
          ctx.beginPath();
          ctx.arc(node.x, node.y, r + 2.6, 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
        }

        if (isSelected || isHovered || isLinkEndpoint) {
          ctx.strokeStyle = rgbStr(p.ink, 0.88);
          ctx.lineWidth = 1.3 / Math.max(0.7, Math.sqrt(globalScale));
          ctx.beginPath();
          ctx.arc(node.x, node.y, r + 4.1, 0, Math.PI * 2);
          ctx.stroke();
        }

        ctx.fillStyle = rgbStr(baseRgb, 1);
        ctx.beginPath();
        ctx.arc(node.x, node.y, r, 0, Math.PI * 2);
        ctx.fill();

        if (node.starred || node.pinned || isSelected) {
          ctx.fillStyle = rgbStr(p.ink, 0.85);
          ctx.beginPath();
          ctx.arc(
            node.x - r * 0.25,
            node.y - r * 0.25,
            Math.max(0.9, r * 0.26),
            0,
            Math.PI * 2,
          );
          ctx.fill();
        }

        const showLabel =
          isSelected ||
          isHovered ||
          isNeighbor ||
          isLinkEndpoint ||
          isSearchHit ||
          (node.degree >= 2 && globalScale >= 0.85) ||
          (node.degree >= 1 && globalScale >= 0.95) ||
          globalScale >= 1.65;

        if (showLabel) {
          const isPrimaryLabel =
            isSelected || isHovered || isLinkEndpoint || isSearchHit || node.degree >= 2;
          const fontSize = Math.max(
            3.8,
            Math.min(
              isPrimaryLabel ? 12.2 : 10.6,
              (isPrimaryLabel ? 11 : 9.6) / globalScale,
            ),
          );
          const text =
            node.title.length > 18
              ? `${node.title.slice(0, 17)}…`
              : node.title;
          ctx.font = `${isSelected || isHovered || isLinkEndpoint ? "580" : isPrimaryLabel ? "520" : "440"} ${fontSize}px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;
          ctx.textAlign = "center";
          ctx.textBaseline = "top";
          const ty = node.y + r + 3.6 / Math.max(0.7, globalScale);
          const textW = ctx.measureText(text).width;
          const box = {
            x1: node.x - textW / 2 - 4 / globalScale,
            y1: ty - 1 / globalScale,
            x2: node.x + textW / 2 + 4 / globalScale,
            y2: ty + fontSize * 1.25,
          };
          const mustDraw =
            isSelected || isHovered || isLinkEndpoint || isSearchHit;
          const collides = vs.labelBoxes.some(
            (b) =>
              !(
                box.x2 < b.x1 ||
                box.x1 > b.x2 ||
                box.y2 < b.y1 ||
                box.y1 > b.y2
              ),
          );
          if (!collides || mustDraw) {
            vs.labelBoxes.push(box);
            ctx.lineJoin = "round";
            ctx.lineWidth = Math.max(2, fontSize * 0.28);
            ctx.strokeStyle = p.labelHalo;
            ctx.strokeText(text, node.x, ty);
            ctx.fillStyle = rgbStr(p.ink, isPrimaryLabel ? 0.94 : 0.74);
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

    let lastClickId: string | null = null;
    let lastClickAt = 0;

    fg.onNodeClick((node) => {
      const now = Date.now();
      const isDbl = lastClickId === node.id && now - lastClickAt < 340;
      lastClickId = node.id;
      lastClickAt = now;

      setActionError("");
      setEditingRelationId(null);
      setSelectedPairKey(null);
      setSelectedNodeId(node.id);
      if (isDbl && node.x !== undefined && node.y !== undefined) {
        fg.centerAt(node.x, node.y, 440);
        fg.zoom(Math.max(2.1, fg.zoom()), 440);
      }
    });

    fg.onLinkClick((link) => {
      setActionError("");
      setEditingRelationId(null);
      setSelectedNodeId(null);
      setSelectedPairKey(link.pairKey);
      setAppendReversed(false);
    });

    fg.onBackgroundClick(() => {
      setActionError("");
      setEditingRelationId(null);
      setSelectedNodeId(null);
      setSelectedPairKey(null);
    });

    fg.onNodeHover((node) => {
      setHoveredNode(node);
      if (node && node.x !== undefined && node.y !== undefined) {
        setHoveredLink(null);
        setHoverScreenPos(fg.graph2ScreenCoords(node.x, node.y));
      } else {
        setHoverScreenPos(null);
      }
    });

    fg.onLinkHover((link) => {
      setHoveredLink(link);
      if (link) {
        const pts = resolveLinkEndpoints(link);
        if (pts) {
          const { mx, my } = quadraticBezierMidpoint(
            pts.sx,
            pts.sy,
            pts.tx,
            pts.ty,
            CURVATURE,
          );
          setHoverScreenPos(fg.graph2ScreenCoords(mx, my));
          return;
        }
      }
      setHoverScreenPos(null);
    });

    fg.onNodeDrag((node) => {
      node.fx = node.x;
      node.fy = node.y;
      fg.d3ReheatSimulation();
    });

    fg.onNodeDragEnd((node) => {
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

  // Feed graph data to force-graph
  useEffect(() => {
    const fg = fgRef.current;
    if (!fg) return;
    fg.graphData(graphData);
    if (!didInitialFitRef.current && graphData.nodes.length > 0) {
      didInitialFitRef.current = true;
      const timer = window.setTimeout(() => {
        fgRef.current?.zoomToFit(420, 84);
      }, 260);
      return () => window.clearTimeout(timer);
    }
  }, [graphEngine, graphData]);

  const zoomAt = useCallback((factor: number) => {
    const fg = fgRef.current;
    if (!fg) return;
    const current = fg.zoom();
    const next = Math.max(0.22, Math.min(4.8, current * factor));
    fg.zoom(next, 240);
  }, []);

  const handleFitView = useCallback(() => {
    fgRef.current?.zoomToFit(400, 84);
  }, []);

  const focusNodeOnCanvas = useCallback((nodeId: string) => {
    setActionError("");
    setEditingRelationId(null);
    setSelectedPairKey(null);
    setSelectedNodeId(nodeId);
    const fg = fgRef.current;
    const node = fg?.graphData().nodes.find((n) => n.id === nodeId);
    if (fg && node && node.x !== undefined && node.y !== undefined) {
      fg.centerAt(node.x, node.y, 420);
      fg.zoom(Math.max(1.8, fg.zoom()), 420);
    }
  }, []);

  const focusLinkOnCanvas = useCallback((link: LibraryForceLink) => {
    setActionError("");
    setEditingRelationId(null);
    setSelectedNodeId(null);
    setSelectedPairKey(link.pairKey);
    setAppendReversed(false);
    const fg = fgRef.current;
    const pts = resolveLinkEndpoints(link);
    if (fg && pts) {
      const { mx, my } = quadraticBezierMidpoint(
        pts.sx,
        pts.sy,
        pts.tx,
        pts.ty,
        CURVATURE,
      );
      fg.centerAt(mx, my, 420);
      fg.zoom(Math.max(1.6, fg.zoom()), 420);
    }
  }, []);

  const connectedLinksForSelectedNode = useMemo(() => {
    if (!selectedNode) return [] as Array<{ link: LibraryForceLink; peer: LibraryForceNode | undefined }>;
    const list: Array<{ link: LibraryForceLink; peer: LibraryForceNode | undefined }> = [];
    for (const link of graphData.links) {
      if (link.fromId === selectedNode.id) {
        list.push({ link, peer: nodesById.get(link.toId) });
      } else if (link.toId === selectedNode.id) {
        list.push({ link, peer: nodesById.get(link.fromId) });
      }
    }
    return list;
  }, [graphData.links, nodesById, selectedNode]);

  async function handleSaveEdgeEdit(edge: PlatformContentGraphEdge) {
    if (mutatingId) return;
    setMutatingId(edge.id);
    setActionError("");
    try {
      await client.updateWorkRelation({
        relationId: edge.id,
        kind: editKind,
        reason: editReason.trim() || null,
      });
      setEditingRelationId(null);
      contentGraphCache.clear();
      workRelationsCache.clear();
      await loadGraph({ silent: true, force: true });
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : t("library.relations.updateFailed"),
      );
    } finally {
      setMutatingId(null);
    }
  }

  async function handleDeleteEdge(edge: PlatformContentGraphEdge) {
    if (mutatingId) return;
    setMutatingId(edge.id);
    setActionError("");
    try {
      await client.unlinkWorkRelation(edge.id);
      if (editingRelationId === edge.id) setEditingRelationId(null);
      contentGraphCache.clear();
      workRelationsCache.clear();
      await loadGraph({ silent: true, force: true });
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : t("library.relations.removeFailed"),
      );
    } finally {
      setMutatingId(null);
    }
  }

  async function handleAppendReason(event: React.FormEvent) {
    event.preventDefault();
    if (!selectedLink || appending || selectedLink.count >= WORK_RELATION_PAIR_MAX_REASONS) {
      return;
    }
    const fromId = appendReversed ? selectedLink.toId : selectedLink.fromId;
    const toId = appendReversed ? selectedLink.fromId : selectedLink.toId;
    const reason = appendReason.trim();
    setAppending(true);
    setActionError("");
    try {
      await client.linkWorkRelation({
        fromId,
        toId,
        kind: appendKind,
        ...(reason ? { reason } : {}),
      });
      setAppendReason("");
      contentGraphCache.clear();
      workRelationsCache.clear();
      await loadGraph({ silent: true, force: true });
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : t("library.graph.addReasonFailed"),
      );
    } finally {
      setAppending(false);
    }
  }

  async function openCreateDialog(presetFromId?: string) {
    setCreateError("");
    setCreateKind("references");
    setCreateReason("");
    setCreateFromId(presetFromId ?? selectedNodeId ?? graphData.nodes[0]?.id ?? "");
    setCreateToId("");
    setCreateOpen(true);
    setCreateLoading(true);
    try {
      const page = await client.listContentPage({
        availability: "available",
        limit: 100,
        ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
      });
      if (!mountedRef.current) return;
      const seen = new Set<string>();
      const merged: PlatformContent[] = [];
      for (const item of page.items) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          merged.push(item);
        }
      }
      setCreateCandidates(merged);
      if (!presetFromId && !selectedNodeId && merged.length > 0) {
        setCreateFromId(merged[0]!.id);
      }
      const initialFrom = presetFromId ?? selectedNodeId ?? merged[0]?.id ?? "";
      const fallbackTo = merged.find((item) => item.id !== initialFrom)?.id ?? "";
      setCreateToId(fallbackTo);
    } catch (err) {
      if (!mountedRef.current) return;
      setCreateError(
        err instanceof Error
          ? err.message
          : t("library.graph.loadCandidatesFailed"),
      );
    } finally {
      if (mountedRef.current) setCreateLoading(false);
    }
  }

  async function handleCreateSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!createFromId || !createToId || createFromId === createToId || createBusy) {
      return;
    }
    setCreateBusy(true);
    setCreateError("");
    const cleanReason = createReason.trim();
    try {
      await client.linkWorkRelation({
        fromId: createFromId,
        toId: createToId,
        kind: createKind,
        ...(cleanReason ? { reason: cleanReason } : {}),
      });
      const pairKey = unorderedPairKey(createFromId, createToId);
      setCreateOpen(false);
      contentGraphCache.clear();
      workRelationsCache.clear();
      await loadGraph({ silent: true, force: true, selectPairKey: pairKey });
    } catch (err) {
      setCreateError(
        err instanceof Error ? err.message : t("library.graph.createLinkFailed"),
      );
    } finally {
      setCreateBusy(false);
    }
  }

  const allDialogCandidates = useMemo(() => {
    const byId = new Map<string, { id: string; title: string; projectId: string }>();
    for (const item of createCandidates) {
      byId.set(item.id, {
        id: item.id,
        title: item.title,
        projectId: item.projectId,
      });
    }
    for (const node of graphData.nodes) {
      if (!byId.has(node.id)) {
        byId.set(node.id, {
          id: node.id,
          title: node.title,
          projectId: node.projectId,
        });
      }
    }
    return [...byId.values()];
  }, [createCandidates, graphData.nodes]);

  const focusedNodeTitle = focusContentId
    ? (nodesById.get(focusContentId)?.title ??
      t("library.common.specifiedLibraryItem"))
    : null;

  const isEmpty = !loading && !errorText && !engineError && graphData.nodes.length === 0;

  return (
    <div
      ref={containerRef}
      className="library-graph-shell"
      data-testid="library-graph-view"
    >
      <div
        ref={stageRef}
        className={`library-graph-stage${hoveredNode || hoveredLink ? " is-hovering" : ""}`}
        aria-label={t("library.graph.canvasAria")}
      />

      {/* 顶部双行轻盈 HUD */}
      <div className="library-graph-hud-top">
        <div className="library-graph-hud-bar">
          <div
            className="library-graph-hud-filter"
            role="region"
            aria-label={t("library.graph.filtersAria")}
          >
            {catalog && (
              <>
                <div className="library-graph-select-wrap">
                  <Select
                    unstyled
                    className="library-graph-scope-select"
                    aria-label={t("library.graph.scopeAria")}
                    value={scope}
                    onChange={(e) => {
                      didInitialFitRef.current = false;
                      setSelectedNodeId(null);
                      setSelectedPairKey(null);
                      onScopeChange?.(e.target.value);
                    }}
                  >
                    <option value="all">{t("library.common.allProjects")}</option>
                    {scopedProjects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {localizedOwnershipTitle(p)}
                      </option>
                    ))}
                  </Select>
                  <ChevronDown
                    size={12}
                    className="library-graph-select-caret"
                    aria-hidden="true"
                  />
                </div>
                <span className="library-graph-hud-divider" aria-hidden="true" />
              </>
            )}

            <TabsList
              unstyled
              className="library-graph-segmented"
              aria-label={t("library.graph.filterTypeAria")}
            >
              {filterKinds.map((item) => (
                <TabsTrigger
                  key={item.id}
                  unstyled
                  active={kindFilter === item.id}
                  className={kindFilter === item.id ? "is-active" : undefined}
                  onClick={() => setKindFilter(item.id)}
                >
                  {item.label}
                </TabsTrigger>
              ))}
            </TabsList>

            <span className="library-graph-hud-divider" aria-hidden="true" />

            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-pressed={includeIsolated}
              title={t("library.graph.unlinkedTitle")}
              className={cn(
                "library-graph-toggle-btn",
                includeIsolated && "is-active",
              )}
              onClick={() => setIncludeIsolated((v) => !v)}
            >
              {t("library.graph.unlinked")}
            </Button>

            <span className="library-graph-hud-divider" aria-hidden="true" />

            <div
              className="library-graph-search-wrap"
              onFocus={() => setSearchFocused(true)}
              onBlur={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  setSearchFocused(false);
                }
              }}
            >
              <Search
                size={12}
                className="library-graph-search-icon"
                aria-hidden="true"
              />
              <Input
                unstyled
                type="search"
                maxLength={120}
                className="library-graph-search-input"
                aria-label={t("library.graph.searchAria")}
                placeholder={t("library.common.searchPlaceholder")}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape" && searchQuery) {
                    e.preventDefault();
                    e.stopPropagation();
                    setSearchQuery("");
                  }
                }}
              />
              {searchQuery && (
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={t("library.graph.clearSearchAria")}
                  onClick={() => setSearchQuery("")}
                >
                  <X size={11} aria-hidden="true" />
                </Button>
              )}

              {searchFocused && searchQuery.trim() && (
                <PopoverSurface
                  className="library-graph-search-popover"
                  role="region"
                  aria-label={t("library.graph.searchResultsAria")}
                >
                  {searchResultItems.nodes.length === 0 &&
                  searchResultItems.links.length === 0 ? (
                    <div className="library-graph-search-empty">
                      {t("library.graph.noMatches")}
                    </div>
                  ) : (
                    <>
                      {searchResultItems.links.length > 0 && (
                        <div className="library-graph-search-group">
                          <div className="library-graph-search-group-title">
                            {t("library.graph.linkTag")}
                          </div>
                          {searchResultItems.links.map((link) => {
                            const fromTitle =
                              nodesById.get(link.fromId)?.title ??
                              t("library.common.unknownLibraryItem");
                            const toTitle =
                              nodesById.get(link.toId)?.title ??
                              t("library.common.unknownLibraryItem");
                            const meta = relationMeta(link.dominantKind);
                            return (
                              <Button
                                key={link.pairKey}
                                type="button"
                                variant="ghost"
                                size="xs"
                                className="library-graph-search-hit"
                                onMouseDown={(e) => e.preventDefault()}
                                onClick={() => {
                                  setSearchFocused(false);
                                  focusLinkOnCanvas(link);
                                }}
                              >
                                <div className="library-graph-search-hit-top">
                                  <span className="truncate font-medium">
                                    {fromTitle} ↔ {toTitle}
                                  </span>
                                  <span
                                    className="relation-kind-pill"
                                    data-kind={link.dominantKind}
                                  >
                                    {link.count > 1
                                      ? String(link.count)
                                      : meta.label}
                                  </span>
                                </div>
                                {link.primaryReason && (
                                  <p className="library-graph-search-hit-sub">
                                    {link.primaryReason}
                                  </p>
                                )}
                              </Button>
                            );
                          })}
                        </div>
                      )}
                      {searchResultItems.nodes.length > 0 && (
                        <div className="library-graph-search-group">
                          <div className="library-graph-search-group-title">
                            {t("library.common.libraryItem")}
                          </div>
                          {searchResultItems.nodes.map((node) => (
                            <Button
                              key={node.id}
                              type="button"
                              variant="ghost"
                              size="xs"
                              className="library-graph-search-hit"
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => {
                                setSearchFocused(false);
                                focusNodeOnCanvas(node.id);
                              }}
                            >
                              <div className="library-graph-search-hit-top">
                                <span className="truncate font-medium">
                                  {node.title}
                                </span>
                                <span className="library-graph-search-hit-badge">
                                  {projectTitleMap.get(node.projectId) ??
                                    t("library.common.noProject")}
                                </span>
                              </div>
                            </Button>
                          ))}
                        </div>
                      )}
                    </>
                  )}
                </PopoverSurface>
              )}
            </div>
          </div>

          <div className="library-graph-hud-right">
            <div className="library-graph-hud-view">
              {focusContentId && (
                <>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className="library-graph-focus-chip"
                    title={t("library.graph.exitFocusTitle")}
                    onClick={() => {
                      didInitialFitRef.current = false;
                      setFocusContentId(null);
                    }}
                  >
                    <Focus size={11} aria-hidden="true" />
                    <span className="truncate max-w-[110px]">
                      {focusedNodeTitle}
                    </span>
                    <X size={11} aria-hidden="true" />
                  </Button>
                  <span className="library-graph-hud-divider" aria-hidden="true" />
                </>
              )}

              {graph?.stats.truncated && (
                <>
                  <div
                    className="library-graph-limit-switcher"
                    role="group"
                    aria-label={t("library.graph.nodeLimitAria")}
                  >
                    {LIMIT_PRESETS.map((preset) => (
                      <Button
                        key={preset}
                        type="button"
                        size="xs"
                        variant="ghost"
                        aria-pressed={limit === preset}
                        className={cn(
                          "library-graph-limit-btn",
                          limit === preset && "is-active",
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
                  <span className="library-graph-hud-divider" aria-hidden="true" />
                </>
              )}

              <div
                className="library-graph-zoom-controls"
                role="group"
                aria-label={t("library.graph.zoomControlsAria")}
              >
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={t("library.graph.zoomOutAria")}
                  title={t("library.graph.zoomOutTitle")}
                  onClick={() => zoomAt(0.78)}
                >
                  <Minus size={12} aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={t("library.graph.fitAria")}
                  title={t("library.graph.fitAria")}
                  onClick={handleFitView}
                >
                  <Maximize2 size={11} aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={t("library.graph.zoomInAria")}
                  title={t("library.graph.zoomInTitle")}
                  onClick={() => zoomAt(1.28)}
                >
                  <Plus size={12} aria-hidden="true" />
                </Button>
              </div>

              <span className="library-graph-hud-divider" aria-hidden="true" />

              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={t("library.graph.refreshAria")}
                title={t("library.graph.refreshAria")}
                disabled={loading || refreshing}
                onClick={() => void loadGraph({ silent: true, force: true })}
              >
                <RefreshCw
                  size={12}
                  className={loading || refreshing ? "is-spinning" : undefined}
                  aria-hidden="true"
                />
              </Button>

              <Button
                type="button"
                size="xs"
                variant="ghost"
                className="library-graph-add-btn"
                disabled={!client.online}
                aria-label={t("library.graph.newLinkAria")}
                onClick={() => void openCreateDialog()}
              >
                <Plus size={12} aria-hidden="true" />
                <span>{t("library.graph.newLink")}</span>
              </Button>
            </div>

            {onSwitchLayout && (
              <div
                className="layout-switch library-graph-layout-switch"
                role="group"
                aria-label={t("library.common.contentLayout")}
              >
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="library-layout-switch-btn"
                  aria-label={t("library.common.listView")}
                  title={t("library.common.listView")}
                  aria-pressed={false}
                  onClick={() => onSwitchLayout("list")}
                >
                  <List aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="library-layout-switch-btn"
                  aria-label={t("library.common.cardView")}
                  title={t("library.common.cardView")}
                  aria-pressed={false}
                  onClick={() => onSwitchLayout("grid")}
                >
                  <LayoutGrid aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="library-layout-switch-btn"
                  aria-label={t("library.common.graphView")}
                  title={t("library.common.graphView")}
                  aria-pressed={true}
                  onClick={handleFitView}
                >
                  <Network aria-hidden="true" />
                </Button>
              </div>
            )}
          </div>
        </div>

        {/* 透明单行元信息：左侧语义图例，右侧精确统计 */}
        <div className="library-graph-hud-meta-row">
          <div
            className="library-graph-legend"
            aria-label={t("library.graph.legendAria")}
          >
            {KNOWLEDGE_RELATION_KINDS.map((kind) => {
              const meta = relationMeta(kind);
              const isSelected = kindFilter === kind;
              return (
                <Button
                  key={kind}
                  type="button"
                  variant="ghost"
                  size="xs"
                  aria-pressed={isSelected}
                  className={cn(
                    "library-graph-legend-item",
                    isSelected && "is-active",
                  )}
                  onClick={() =>
                    setKindFilter((prev) => (prev === kind ? "all" : kind))
                  }
                >
                  <i className="library-graph-legend-dot" data-kind={kind} />
                  <span>{meta.label}</span>
                </Button>
              );
            })}
          </div>
          {graph && (
            <div
              className="library-graph-stats"
              aria-label={t("library.graph.statsAria")}
            >
              <span>
                <strong>{graph.stats.displayedNodes}</strong>{" "}
                {graph.stats.displayedNodes === 1
                  ? t("library.graph.statNodesSingular")
                  : t("library.graph.statNodes")}
              </span>
              <span aria-hidden="true">·</span>
              <span>
                <strong>{graph.stats.displayedEdges}</strong>{" "}
                {graph.stats.displayedEdges === 1
                  ? t("library.graph.statLinksSingular")
                  : t("library.graph.statLinks")}
              </span>
              {graph.stats.truncated && (
                <span className="library-graph-truncated-badge">
                  {t("library.graph.partialDisplay")}
                </span>
              )}
            </div>
          )}
        </div>
      </div>

      {/* 悬停浮标提示 */}
      {hoverScreenPos && !selectedNodeId && !selectedPairKey && (hoveredNode || hoveredLink) && (() => {
        const maxLeft = Math.max(
          16,
          (containerRef.current?.clientWidth ?? 960) - 316,
        );
        const maxTop = Math.max(
          92,
          (containerRef.current?.clientHeight ?? 600) - 136,
        );
        return (
          <div
            className="library-graph-hover-card"
            style={{
              left: Math.min(maxLeft, Math.max(16, hoverScreenPos.x + 14)),
              top: Math.min(maxTop, Math.max(92, hoverScreenPos.y + 14)),
            }}
          >
            {hoveredLink ? (
              <>
                <div className="library-graph-hover-head">
                  <span
                    className="relation-kind-pill"
                    data-kind={hoveredLink.dominantKind}
                  >
                    {relationMeta(hoveredLink.dominantKind).label}
                  </span>
                  {hoveredLink.count > 1 && (
                    <span className="library-graph-count-badge">
                      {hoveredLink.count}
                    </span>
                  )}
                </div>
                <div className="library-graph-hover-pair">
                  <span className="library-graph-hover-endpoint">
                    {nodesById.get(hoveredLink.fromId)?.title ??
                      t("library.common.unknownLibraryItem")}
                  </span>
                  <span className="library-graph-hover-arrow" aria-hidden="true">
                    ↔
                  </span>
                  <span className="library-graph-hover-endpoint">
                    {nodesById.get(hoveredLink.toId)?.title ??
                      t("library.common.unknownLibraryItem")}
                  </span>
                </div>
                {hoveredLink.primaryReason && (
                  <p className="library-graph-hover-reason">
                    {hoveredLink.primaryReason}
                  </p>
                )}
              </>
            ) : hoveredNode ? (
              <>
                <div className="library-graph-hover-title">{hoveredNode.title}</div>
                <div className="library-graph-hover-meta">
                  <span className="library-graph-hover-project">
                    {projectTitleMap.get(hoveredNode.projectId) ??
                      t("library.common.noProject")}
                  </span>
                  <span className="library-graph-hover-sep" aria-hidden="true">·</span>
                  <span className="library-graph-hover-tag">
                    {contentKindBadge(hoveredNode.kind)}
                  </span>
                  {hoveredNode.degree > 0 && (
                    <>
                      <span className="library-graph-hover-sep" aria-hidden="true">·</span>
                      <span className="library-graph-hover-degree">
                        <Network size={10} aria-hidden="true" />
                        <span>{hoveredNode.degree}</span>
                      </span>
                    </>
                  )}
                </div>
              </>
            ) : null}
          </div>
        );
      })()}

      {/* 加载、错误与空状态 */}
      {loading && !graph ? (
        <div className="library-graph-overlay-center">
          <div className="library-graph-empty-card">
            <RefreshCw size={18} className="animate-spin" aria-hidden="true" />
            <p>{t("library.graph.loading")}</p>
          </div>
        </div>
      ) : engineError || (errorText && !graph) ? (
        <div className="library-graph-overlay-center">
          <div className="library-graph-empty-card">
            <p>{engineError ?? errorText}</p>
            <Button
              type="button"
              size="sm"
              onClick={() =>
                engineError ? setEngineError(null) : void loadGraph({ force: true })
              }
            >
              {t("library.graph.retryLoad")}
            </Button>
          </div>
        </div>
      ) : isEmpty ? (
        <div className="library-graph-overlay-center">
          <EmptyState
            className="library-graph-empty-state"
            icon={<Compass className="w-5 h-5" aria-hidden="true" />}
            title={
              kindFilter !== "all" || !includeIsolated || focusContentId
                ? t("library.graph.emptyFiltered")
                : t("library.graph.emptyAll")
            }
            description={
              kindFilter !== "all" || !includeIsolated || focusContentId
                ? t("library.graph.emptyFilteredDesc")
                : t("library.graph.emptyAllDesc")
            }
            action={
              <div className="flex flex-wrap items-center justify-center gap-2">
                {(kindFilter !== "all" || !includeIsolated || focusContentId) && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setKindFilter("all");
                      setIncludeIsolated(true);
                      setFocusContentId(null);
                    }}
                  >
                    {t("library.common.showAllLibrary")}
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  disabled={!client.online}
                  onClick={() => void openCreateDialog()}
                >
                  {t("library.graph.newLink")}
                </Button>
              </div>
            }
          />
        </div>
      ) : null}

      {/* 右侧详情抽屉：聚合连线模式 & 资料节点模式 */}
      {(selectedLink || selectedNode) && (
        <aside
          className="library-graph-inspector"
          aria-label={t("library.graph.inspectorAria")}
        >
          <div className="library-graph-inspector-header">
            <div className="library-graph-inspector-badges">
              {selectedLink ? (
                <>
                  <span
                    className="relation-kind-pill"
                    data-kind={selectedLink.dominantKind}
                  >
                    {relationMeta(selectedLink.dominantKind).label}
                  </span>
                  {selectedLink.count > 1 && (
                    <span className="library-graph-count-badge">
                      {selectedLink.count}
                    </span>
                  )}
                  {selectedLink.isCrossProject && (
                    <span className="library-graph-bridge-badge">
                      {t("library.graph.crossProject")}
                    </span>
                  )}
                </>
              ) : selectedNode ? (
                <>
                  <span className="library-graph-kind-chip">
                    {contentKindBadge(selectedNode.kind)}
                  </span>
                  <span className="library-graph-bridge-badge">
                    {projectTitleMap.get(selectedNode.projectId) ??
                      t("library.common.noProject")}
                  </span>
                </>
              ) : null}
            </div>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={t("library.graph.closeInspectorAria")}
              title={t("library.common.close")}
              onClick={() => {
                setSelectedLinkIdSafe();
              }}
            >
              <X size={14} aria-hidden="true" />
            </Button>
          </div>

          <div className="library-graph-inspector-body">
            {actionError && (
              <p role="alert" className="library-graph-inline-error">
                {actionError}
              </p>
            )}

            {selectedLink ? (
              <LinkInspectorBody
                link={selectedLink}
                nodesById={nodesById}
                projectTitleMap={projectTitleMap}
                online={client.online}
                onOpen={onOpen}
                onFocusNode={focusNodeOnCanvas}
                editingRelationId={editingRelationId}
                editKind={editKind}
                editReason={editReason}
                mutatingId={mutatingId}
                onBeginEdit={(edge) => {
                  setActionError("");
                  setEditingRelationId(edge.id);
                  setEditKind(edge.type);
                  setEditReason(edge.reason ?? "");
                }}
                onCancelEdit={() => setEditingRelationId(null)}
                onChangeEditKind={setEditKind}
                onChangeEditReason={setEditReason}
                onSaveEdit={(edge) => void handleSaveEdgeEdit(edge)}
                onDeleteEdge={(edge) => void handleDeleteEdge(edge)}
                appendReversed={appendReversed}
                appendKind={appendKind}
                appendReason={appendReason}
                appending={appending}
                onToggleAppendDirection={() => setAppendReversed((v) => !v)}
                onChangeAppendKind={setAppendKind}
                onChangeAppendReason={setAppendReason}
                onSubmitAppend={(e) => void handleAppendReason(e)}
              />
            ) : selectedNode ? (
              <NodeInspectorBody
                node={selectedNode}
                connectedLinks={connectedLinksForSelectedNode}
                projectTitleMap={projectTitleMap}
                online={client.online}
                isFocused={focusContentId === selectedNode.id}
                onOpen={() => onOpen(selectedNode.id)}
                onFocusNeighborhood={() => {
                  didInitialFitRef.current = false;
                  setFocusContentId((prev) =>
                    prev === selectedNode.id ? null : selectedNode.id,
                  );
                }}
                onAddRelation={() => void openCreateDialog(selectedNode.id)}
                onSelectLink={focusLinkOnCanvas}
              />
            ) : null}
          </div>
        </aside>
      )}

      {/* 新建资料关联弹窗 */}
      <Dialog
        open={createOpen}
        onClose={() => {
          if (!createBusy) setCreateOpen(false);
        }}
        size="sm"
        aria-label={t("library.graph.newLinkAria")}
        busy={createBusy}
      >
        <DialogHeader>
          <DialogTitle>{t("library.graph.newLinkAria")}</DialogTitle>
          <DialogDescription>
            {t("library.graph.createDialogDesc")}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={(e) => void handleCreateSubmit(e)}>
          <DialogBody className="library-graph-create-form">
            {createError && (
              <p role="alert" className="library-graph-inline-error">
                {createError}
              </p>
            )}
            <label className="library-graph-form-field">
              <span>{t("library.graph.sourceLabel")}</span>
              <Select
                aria-label={t("library.graph.sourceAria")}
                value={createFromId}
                disabled={createLoading || createBusy}
                onChange={(e) => setCreateFromId(e.target.value)}
              >
                <option value="">{t("library.graph.sourcePlaceholder")}</option>
                {allDialogCandidates.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.title}
                    {projectTitleMap.get(item.projectId)
                      ? t("library.common.projectParens", {
                          project: projectTitleMap.get(item.projectId)!,
                        })
                      : ""}
                  </option>
                ))}
              </Select>
            </label>
            <label className="library-graph-form-field">
              <span>{t("library.graph.targetLabel")}</span>
              <Select
                aria-label={t("library.graph.targetAria")}
                value={createToId}
                disabled={createLoading || createBusy}
                onChange={(e) => setCreateToId(e.target.value)}
              >
                <option value="">{t("library.graph.targetPlaceholder")}</option>
                {allDialogCandidates
                  .filter((item) => item.id !== createFromId)
                  .map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.title}
                      {projectTitleMap.get(item.projectId)
                        ? t("library.common.projectParens", {
                            project: projectTitleMap.get(item.projectId)!,
                          })
                        : ""}
                    </option>
                  ))}
              </Select>
            </label>
            <label className="library-graph-form-field">
              <span>{t("library.graph.typeLabel")}</span>
              <Select
                aria-label={t("library.graph.typeAria")}
                value={createKind}
                disabled={createBusy}
                onChange={(e) =>
                  setCreateKind(e.target.value as WorkRelationKind)
                }
              >
                {ALL_RELATION_KINDS.map((kind) => (
                  <option key={kind} value={kind}>
                    {relationMeta(kind).label}
                  </option>
                ))}
              </Select>
            </label>
            <label className="library-graph-form-field">
              <span>{t("library.artifact.descriptionLabel")}</span>
              <Input
                aria-label={t("library.graph.reasonAria")}
                placeholder={t("library.graph.reasonPlaceholder")}
                maxLength={500}
                value={createReason}
                disabled={createBusy}
                onChange={(e) => setCreateReason(e.target.value)}
              />
            </label>
          </DialogBody>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={createBusy}
              onClick={() => setCreateOpen(false)}
            >
              {t("library.common.cancel")}
            </Button>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              disabled={
                !createFromId ||
                !createToId ||
                createFromId === createToId ||
                createBusy
              }
            >
              {createBusy
                ? t("library.graph.creating")
                : t("library.graph.createConfirm")}
            </Button>
          </DialogFooter>
        </form>
      </Dialog>
    </div>
  );

  function setSelectedLinkIdSafe() {
    setActionError("");
    setEditingRelationId(null);
    setSelectedNodeId(null);
    setSelectedPairKey(null);
  }
}

function LinkInspectorBody({
  link,
  nodesById,
  projectTitleMap,
  online,
  onOpen,
  onFocusNode,
  editingRelationId,
  editKind,
  editReason,
  mutatingId,
  onBeginEdit,
  onCancelEdit,
  onChangeEditKind,
  onChangeEditReason,
  onSaveEdit,
  onDeleteEdge,
  appendReversed,
  appendKind,
  appendReason,
  appending,
  onToggleAppendDirection,
  onChangeAppendKind,
  onChangeAppendReason,
  onSubmitAppend,
}: {
  link: LibraryForceLink;
  nodesById: ReadonlyMap<string, LibraryForceNode>;
  projectTitleMap: ReadonlyMap<string, string>;
  online: boolean;
  onOpen: (id: string) => void;
  onFocusNode: (nodeId: string) => void;
  editingRelationId: string | null;
  editKind: WorkRelationKind;
  editReason: string;
  mutatingId: string | null;
  onBeginEdit: (edge: PlatformContentGraphEdge) => void;
  onCancelEdit: () => void;
  onChangeEditKind: (kind: WorkRelationKind) => void;
  onChangeEditReason: (reason: string) => void;
  onSaveEdit: (edge: PlatformContentGraphEdge) => void;
  onDeleteEdge: (edge: PlatformContentGraphEdge) => void;
  appendReversed: boolean;
  appendKind: WorkRelationKind;
  appendReason: string;
  appending: boolean;
  onToggleAppendDirection: () => void;
  onChangeAppendKind: (kind: WorkRelationKind) => void;
  onChangeAppendReason: (reason: string) => void;
  onSubmitAppend: (e: React.FormEvent) => void;
}) {
  useLocale();
  const nodeA = nodesById.get(link.fromId);
  const nodeB = nodesById.get(link.toId);
  const titleA = nodeA?.title ?? link.fromId;
  const titleB = nodeB?.title ?? link.toId;
  const atLimit = link.count >= WORK_RELATION_PAIR_MAX_REASONS;

  return (
    <>
      <div className="library-graph-endpoints">
        {[
          { id: link.fromId, node: nodeA, title: titleA },
          { id: link.toId, node: nodeB, title: titleB },
        ].map((item) => (
          <div key={item.id} className="library-graph-endpoint-card">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="library-graph-endpoint-open"
              onClick={() => onOpen(item.id)}
            >
              <span className="truncate">{item.title}</span>
              <ExternalLink size={11} aria-hidden="true" />
            </Button>
            <div className="library-graph-endpoint-meta">
              <span>
                {item.node
                  ? (projectTitleMap.get(item.node.projectId) ??
                    t("library.common.noProject"))
                  : t("library.common.unknownProject")}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t("library.graph.viewNodeAria", {
                  title: item.title,
                })}
                title={t("library.graph.viewNeighborhoodTitle")}
                onClick={() => onFocusNode(item.id)}
              >
                <Focus size={11} aria-hidden="true" />
              </Button>
            </div>
          </div>
        ))}
      </div>

      <div
        className="library-graph-reason-list"
        aria-label={t("library.graph.reasonListAria")}
      >
        {link.relations.map((edge) => {
          const fromTitle = nodesById.get(edge.fromId)?.title ?? edge.fromId;
          const toTitle = nodesById.get(edge.toId)?.title ?? edge.toId;
          const meta = relationMeta(edge.type);
          const isEditing = editingRelationId === edge.id;
          const busyThis = mutatingId === edge.id;
          return (
            <div key={edge.id} className="library-graph-reason-card">
              <div className="library-graph-reason-head">
                <span className="relation-kind-pill" data-kind={edge.type}>
                  {meta.label}
                </span>
                <span className="library-graph-reason-dir" title={`${fromTitle} → ${toTitle}`}>
                  {fromTitle} → {toTitle}
                </span>
                {formatEdgeTimestamp(edge.updatedAt) && (
                  <time className="library-graph-reason-time">
                    {formatEdgeTimestamp(edge.updatedAt)}
                  </time>
                )}
                {!isEditing && !edge.reason && online && (
                  <div className="library-graph-reason-actions">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      disabled={Boolean(mutatingId)}
                      aria-label={t("library.graph.editReasonAria", {
                        label: edge.reason || meta.label,
                      })}
                      title={t("library.common.edit")}
                      onClick={() => onBeginEdit(edge)}
                    >
                      <Pencil size={12} aria-hidden="true" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      disabled={Boolean(mutatingId)}
                      aria-label={t("library.graph.removeReasonAria", {
                        label: edge.reason || meta.label,
                      })}
                      title={t("library.common.remove")}
                      onClick={() => onDeleteEdge(edge)}
                    >
                      <Trash2 size={12} aria-hidden="true" />
                    </Button>
                  </div>
                )}
              </div>

              {isEditing ? (
                <div className="relation-inline-editor">
                  <Select
                    aria-label={t("library.graph.editTypeAria")}
                    value={editKind}
                    disabled={busyThis}
                    onChange={(e) =>
                      onChangeEditKind(e.target.value as WorkRelationKind)
                    }
                  >
                    {ALL_RELATION_KINDS.map((kind) => (
                      <option key={kind} value={kind}>
                        {relationMeta(kind).label}
                      </option>
                    ))}
                  </Select>
                  <Input
                    aria-label={t("library.graph.editReasonInputAria")}
                    placeholder={t("library.common.optionalNotePlaceholder")}
                    maxLength={500}
                    value={editReason}
                    disabled={busyThis}
                    onChange={(e) => onChangeEditReason(e.target.value)}
                  />
                  <Button
                    type="button"
                    variant="primary"
                    size="xs"
                    disabled={busyThis}
                    onClick={() => onSaveEdit(edge)}
                  >
                    {busyThis
                      ? t("library.common.saving")
                      : t("library.common.save")}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={busyThis}
                    onClick={onCancelEdit}
                  >
                    {t("library.common.cancel")}
                  </Button>
                </div>
              ) : edge.reason ? (
                <div className="library-graph-reason-body">
                  <p className="library-graph-reason-text">{edge.reason}</p>
                  {online && (
                    <div className="library-graph-reason-actions">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        disabled={Boolean(mutatingId)}
                        aria-label={t("library.graph.editReasonAria", {
                          label: edge.reason || meta.label,
                        })}
                        title={t("library.common.edit")}
                        onClick={() => onBeginEdit(edge)}
                      >
                        <Pencil size={12} aria-hidden="true" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        disabled={Boolean(mutatingId)}
                        aria-label={t("library.graph.removeReasonAria", {
                          label: edge.reason || meta.label,
                        })}
                        title={t("library.common.remove")}
                        onClick={() => onDeleteEdge(edge)}
                      >
                        <Trash2 size={12} aria-hidden="true" />
                      </Button>
                    </div>
                  )}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>

      {online && (
        <form
          className="library-graph-append-form"
          onSubmit={onSubmitAppend}
          aria-label={t("library.graph.appendFormAria")}
        >
          <div className="library-graph-append-head">
            <span className="font-medium">
              {t("library.graph.appendTitle")}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={appending || atLimit}
              aria-label={t("library.graph.flipDirectionAria")}
              onClick={onToggleAppendDirection}
            >
              <ArrowLeftRight size={11} aria-hidden="true" />
              <span className="truncate max-w-[170px]">
                {appendReversed ? `${titleB} → ${titleA}` : `${titleA} → ${titleB}`}
              </span>
            </Button>
          </div>
          <div className="library-graph-append-fields">
            <Select
              aria-label={t("library.graph.appendTypeAria")}
              value={appendKind}
              disabled={appending || atLimit}
              onChange={(e) =>
                onChangeAppendKind(e.target.value as WorkRelationKind)
              }
            >
              {ALL_RELATION_KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {relationMeta(kind).label}
                </option>
              ))}
            </Select>
            <Input
              aria-label={t("library.graph.appendReasonAria")}
              placeholder={
                atLimit
                  ? t("library.graph.limitReached", {
                      max: WORK_RELATION_PAIR_MAX_REASONS,
                    })
                  : t("library.common.optionalNotePlaceholder")
              }
              maxLength={500}
              value={appendReason}
              disabled={appending || atLimit}
              onChange={(e) => onChangeAppendReason(e.target.value)}
            />
          </div>
          <Button
            type="submit"
            variant="primary"
            size="xs"
            disabled={appending || atLimit}
          >
            {appending ? t("library.graph.adding") : t("library.graph.add")}
          </Button>
        </form>
      )}
    </>
  );
}

function NodeInspectorBody({
  node,
  connectedLinks,
  projectTitleMap,
  online,
  isFocused,
  onOpen,
  onFocusNeighborhood,
  onAddRelation,
  onSelectLink,
}: {
  node: LibraryForceNode;
  connectedLinks: Array<{ link: LibraryForceLink; peer: LibraryForceNode | undefined }>;
  projectTitleMap: ReadonlyMap<string, string>;
  online: boolean;
  isFocused: boolean;
  onOpen: () => void;
  onFocusNeighborhood: () => void;
  onAddRelation: () => void;
  onSelectLink: (link: LibraryForceLink) => void;
}) {
  useLocale();
  return (
    <>
      <h2 className="library-graph-node-title">{node.title}</h2>
      {node.previewExcerpt && (
        <p className="library-graph-node-excerpt">{node.previewExcerpt}</p>
      )}
      <div className="library-graph-node-actions">
        <Button type="button" size="xs" variant="primary" onClick={onOpen}>
          <ExternalLink size={12} aria-hidden="true" />
          <span>{t("library.graph.openItem")}</span>
        </Button>
        <Button
          type="button"
          size="xs"
          variant="outline"
          aria-pressed={isFocused}
          onClick={onFocusNeighborhood}
        >
          <Focus size={12} aria-hidden="true" />
          <span>
            {isFocused
              ? t("library.graph.showAll")
              : t("library.graph.focusRelated")}
          </span>
        </Button>
        {online && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={onAddRelation}
          >
            <Plus size={12} aria-hidden="true" />
            <span>{t("library.relations.addLink")}</span>
          </Button>
        )}
      </div>

      <div className="library-graph-neighbors">
        <div className="library-graph-neighbors-title">
          <Network size={12} aria-hidden="true" />
          <span>
            {t("library.graph.linksCount", { count: connectedLinks.length })}
          </span>
        </div>
        {connectedLinks.length === 0 ? (
          <p className="library-graph-neighbors-empty">
            {t("library.graph.noLinkedItems")}
          </p>
        ) : (
          <div className="library-graph-neighbors-list">
            {connectedLinks.map(({ link, peer }) => {
              const meta = relationMeta(link.dominantKind);
              const peerTitle =
                peer?.title ?? t("library.common.unknownLibraryItem");
              const peerProject = peer
                ? (projectTitleMap.get(peer.projectId) ??
                  t("library.common.noProject"))
                : "";
              return (
                <Button
                  key={link.pairKey}
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="library-graph-neighbor-row"
                  onClick={() => onSelectLink(link)}
                >
                  <div className="library-graph-neighbor-top">
                    <span className="truncate font-medium">{peerTitle}</span>
                    <span
                      className="relation-kind-pill"
                      data-kind={link.dominantKind}
                    >
                      {link.count > 1
                        ? `${meta.label} ${link.count}`
                        : meta.label}
                    </span>
                  </div>
                  {(link.primaryReason || peerProject) && (
                    <div className="library-graph-neighbor-sub">
                      {link.primaryReason ? (
                        <span className="truncate">{link.primaryReason}</span>
                      ) : (
                        <span />
                      )}
                      {peerProject && (
                        <span className="shrink-0 opacity-70">{peerProject}</span>
                      )}
                    </div>
                  )}
                </Button>
              );
            })}
          </div>
        )}
      </div>
    </>
  );
}
