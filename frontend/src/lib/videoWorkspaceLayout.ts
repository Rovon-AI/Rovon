import {
  type CameraDimensions,
  DEFAULT_CAMERA_ASPECT_RATIO,
  resolveCameraAspectRatio,
  TILE_HEADER_HEIGHT_PX,
} from "@/lib/cameraLayout";

export type SplitDirection = "horizontal" | "vertical";
export type DropZone = "left" | "right" | "top" | "bottom" | "center";
export type PipCorner = "bottom-right" | "bottom-left" | "top-right" | "top-left";
export type CameraTileRole = "split" | "main" | "pip" | "solo";

export type SplitTreeNode =
  | { type: "leaf"; id: string; cameraKey: string }
  | {
      type: "split";
      id: string;
      direction: SplitDirection;
      ratio: number;
      first: SplitTreeNode;
      second: SplitTreeNode;
    };

export interface PipWindowState {
  corner: PipCorner;
  widthPct: number;
}

export interface FocusWorkspaceState {
  mainCameraKey: string;
  pips: Record<string, PipWindowState>;
  hiddenCameraKeys: string[];
}

export interface VideoWorkspaceLayout {
  version: 1;
  mode: "split" | "focus";
  splitRoot: SplitTreeNode;
  focus: FocusWorkspaceState;
}

export interface ComputedCameraRect {
  left: number;
  top: number;
  width: number;
  height: number;
  zIndex: number;
  role: CameraTileRole;
  visible: boolean;
  corner?: PipCorner;
}

export interface SplitDividerRect {
  splitId: string;
  direction: SplitDirection;
  x: number;
  y: number;
  width: number;
  height: number;
  containerOrigin: number;
  containerSpan: number;
  ratio: number;
}

export interface WorkspaceGeometry {
  rects: Record<string, ComputedCameraRect>;
  dividers: SplitDividerRect[];
}

export const WORKSPACE_LAYOUT_STORAGE_PREFIX = "rovon.video_workspace.v1.";
export const MIN_SPLIT_RATIO = 0.15;
export const MAX_SPLIT_RATIO = 0.85;
export const SPLIT_SNAP_TARGETS = [0.3, 0.5, 0.7] as const;
export const SPLIT_SNAP_THRESHOLD = 0.02;

export const PIP_CORNER_ORDER: readonly PipCorner[] = [
  "bottom-right",
  "bottom-left",
  "top-right",
  "top-left",
] as const;
export const INITIAL_PIP_MAX_COUNT = 3;
export const DEFAULT_PIP_WIDTH_PCT = 0.24;
export const MIN_PIP_WIDTH_PCT = 0.14;
export const MAX_PIP_WIDTH_PCT = 0.45;
export const PIP_MAX_HEIGHT_RATIO = 0.45;
export const PIP_EDGE_MARGIN_PX = 12;
export const SPLIT_DIVIDER_HIT_PX = 6;

const VALID_CORNERS = new Set<string>(PIP_CORNER_ORDER);

// In-memory cache of resolved camera aspect ratios keyed by `${datasetId}:${cameraKey}`
// so episode switches and metadata loading transients do not cause a 16:9 layout jump.
const aspectRatioCache = new Map<string, number>();

function isValidPositiveDimension(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

export function buildAspectCacheKey(datasetId: string, cameraKey: string): string {
  return `${datasetId}:${cameraKey}`;
}

export function cacheCameraAspectRatio(
  datasetId: string,
  cameraKey: string,
  aspectRatio: number,
): void {
  if (!datasetId || !cameraKey || !Number.isFinite(aspectRatio) || aspectRatio <= 0) {
    return;
  }
  aspectRatioCache.set(buildAspectCacheKey(datasetId, cameraKey), aspectRatio);
}

export function resolveCachedCameraAspectRatio(
  datasetId: string,
  cameraKey: string,
  dimensions?: CameraDimensions | null,
): number {
  if (
    dimensions &&
    isValidPositiveDimension(dimensions.width) &&
    isValidPositiveDimension(dimensions.height)
  ) {
    const resolved = resolveCameraAspectRatio(dimensions.width, dimensions.height);
    cacheCameraAspectRatio(datasetId, cameraKey, resolved);
    return resolved;
  }
  const cached = aspectRatioCache.get(buildAspectCacheKey(datasetId, cameraKey));
  if (cached !== undefined) {
    return cached;
  }
  return DEFAULT_CAMERA_ASPECT_RATIO;
}

export function clearAspectRatioCache(): void {
  aspectRatioCache.clear();
}

export function buildWorkspaceStorageKey(cameraKeys: readonly string[]): string {
  const sorted = [...cameraKeys].sort();
  return `${WORKSPACE_LAYOUT_STORAGE_PREFIX}${sorted.join("+")}`;
}

export function snapSplitRatio(rawRatio: number): number {
  const clamped = clamp(rawRatio, MIN_SPLIT_RATIO, MAX_SPLIT_RATIO);
  for (const target of SPLIT_SNAP_TARGETS) {
    if (Math.abs(clamped - target) <= SPLIT_SNAP_THRESHOLD + 1e-9) {
      return target;
    }
  }
  return clamped;
}

export function clampPipWidthPct(rawPct: number): number {
  if (!Number.isFinite(rawPct)) {
    return DEFAULT_PIP_WIDTH_PCT;
  }
  return clamp(rawPct, MIN_PIP_WIDTH_PCT, MAX_PIP_WIDTH_PCT);
}

function computeFittedVideoArea(
  panelWidth: number,
  panelHeight: number,
  aspectRatio: number,
): number {
  const mediaWidth = Math.max(1, panelWidth);
  const mediaHeight = Math.max(1, panelHeight - TILE_HEADER_HEIGHT_PX);
  const fittedW = Math.min(mediaWidth, mediaHeight * aspectRatio);
  const fittedH = Math.min(mediaHeight, mediaWidth / aspectRatio);
  return fittedW * fittedH;
}

function buildSplitNodeRecursive(
  cameras: ReadonlyArray<{ key: string; aspectRatio: number }>,
  width: number,
  height: number,
  idPrefix: string,
): { node: SplitTreeNode; area: number } {
  if (cameras.length === 1) {
    const cam = cameras[0];
    return {
      node: { type: "leaf", id: `${idPrefix}-leaf-${cam.key}`, cameraKey: cam.key },
      area: computeFittedVideoArea(width, height, cam.aspectRatio),
    };
  }

  const mid = Math.ceil(cameras.length / 2);
  const firstList = cameras.slice(0, mid);
  const secondList = cameras.slice(mid);

  const avgFirstAspect =
    firstList.reduce((sum, cam) => sum + cam.aspectRatio, 0) / firstList.length;
  const avgSecondAspect =
    secondList.reduce((sum, cam) => sum + cam.aspectRatio, 0) / secondList.length;

  // Candidate 1: horizontal split (left | right). Ratio weights width by aspect ratio.
  const horizRatio = clamp(
    avgFirstAspect / (avgFirstAspect + avgSecondAspect),
    0.25,
    0.75,
  );
  const horizFirst = buildSplitNodeRecursive(
    firstList,
    width * horizRatio,
    height,
    `${idPrefix}h0`,
  );
  const horizSecond = buildSplitNodeRecursive(
    secondList,
    width * (1 - horizRatio),
    height,
    `${idPrefix}h1`,
  );
  const horizArea = horizFirst.area + horizSecond.area;

  // Candidate 2: vertical split (top / bottom). Ratio weights height by inverse aspect ratio.
  const invFirst = 1 / Math.max(0.1, avgFirstAspect);
  const invSecond = 1 / Math.max(0.1, avgSecondAspect);
  const vertRatio = clamp(invFirst / (invFirst + invSecond), 0.25, 0.75);
  const vertFirst = buildSplitNodeRecursive(
    firstList,
    width,
    height * vertRatio,
    `${idPrefix}v0`,
  );
  const vertSecond = buildSplitNodeRecursive(
    secondList,
    width,
    height * (1 - vertRatio),
    `${idPrefix}v1`,
  );
  const vertArea = vertFirst.area + vertSecond.area;

  if (horizArea >= vertArea) {
    return {
      node: {
        type: "split",
        id: `${idPrefix}-split`,
        direction: "horizontal",
        ratio: Math.round(horizRatio * 1000) / 1000,
        first: horizFirst.node,
        second: horizSecond.node,
      },
      area: horizArea,
    };
  }

  return {
    node: {
      type: "split",
      id: `${idPrefix}-split`,
      direction: "vertical",
      ratio: Math.round(vertRatio * 1000) / 1000,
      first: vertFirst.node,
      second: vertSecond.node,
    },
    area: vertArea,
  };
}

export function buildInitialFocusState(
  mainCameraKey: string,
  orderedCameraKeys: readonly string[],
): FocusWorkspaceState {
  const others = orderedCameraKeys.filter((key) => key !== mainCameraKey);
  const pips: Record<string, PipWindowState> = {};
  const hiddenCameraKeys: string[] = [];

  others.forEach((key, index) => {
    if (index < INITIAL_PIP_MAX_COUNT) {
      pips[key] = {
        corner: PIP_CORNER_ORDER[index],
        widthPct: DEFAULT_PIP_WIDTH_PCT,
      };
    } else {
      hiddenCameraKeys.push(key);
    }
  });

  return { mainCameraKey, pips, hiddenCameraKeys };
}

export function createInitialWorkspaceLayout(
  cameraKeys: readonly string[],
  containerWidth: number,
  containerHeight: number,
  aspectRatios: Readonly<Record<string, number>> = {},
): VideoWorkspaceLayout {
  if (cameraKeys.length === 0) {
    return {
      version: 1,
      mode: "split",
      splitRoot: { type: "leaf", id: "empty", cameraKey: "" },
      focus: { mainCameraKey: "", pips: {}, hiddenCameraKeys: [] },
    };
  }

  const safeWidth = containerWidth > 0 ? containerWidth : 1280;
  const safeHeight = containerHeight > 0 ? containerHeight : 720;
  const cameras = cameraKeys.map((key) => ({
    key,
    aspectRatio: aspectRatios[key] ?? DEFAULT_CAMERA_ASPECT_RATIO,
  }));

  const { node } = buildSplitNodeRecursive(cameras, safeWidth, safeHeight, "r");
  return {
    version: 1,
    mode: "split",
    splitRoot: node,
    focus: buildInitialFocusState(cameraKeys[0], cameraKeys),
  };
}

export function updateSplitRatio(
  root: SplitTreeNode,
  splitId: string,
  rawRatio: number,
  snap = true,
): SplitTreeNode {
  const nextRatio = snap ? snapSplitRatio(rawRatio) : clamp(rawRatio, MIN_SPLIT_RATIO, MAX_SPLIT_RATIO);

  const visit = (node: SplitTreeNode): SplitTreeNode => {
    if (node.type === "leaf") {
      return node;
    }
    if (node.id === splitId) {
      return node.ratio === nextRatio ? node : { ...node, ratio: nextRatio };
    }
    const nextFirst = visit(node.first);
    const nextSecond = visit(node.second);
    if (nextFirst === node.first && nextSecond === node.second) {
      return node;
    }
    return { ...node, first: nextFirst, second: nextSecond };
  };

  return visit(root);
}

export function collectSplitLeafKeys(node: SplitTreeNode): string[] {
  if (node.type === "leaf") {
    return [node.cameraKey];
  }
  return [...collectSplitLeafKeys(node.first), ...collectSplitLeafKeys(node.second)];
}

function swapLeafKeys(
  node: SplitTreeNode,
  keyA: string,
  keyB: string,
): SplitTreeNode {
  if (node.type === "leaf") {
    if (node.cameraKey === keyA) {
      return { ...node, cameraKey: keyB };
    }
    if (node.cameraKey === keyB) {
      return { ...node, cameraKey: keyA };
    }
    return node;
  }
  return {
    ...node,
    first: swapLeafKeys(node.first, keyA, keyB),
    second: swapLeafKeys(node.second, keyA, keyB),
  };
}

function removeLeafAndCollapse(
  node: SplitTreeNode,
  cameraKey: string,
): { remaining: SplitTreeNode | null; removed: SplitTreeNode | null } {
  if (node.type === "leaf") {
    if (node.cameraKey === cameraKey) {
      return { remaining: null, removed: node };
    }
    return { remaining: node, removed: null };
  }

  const leftRes = removeLeafAndCollapse(node.first, cameraKey);
  if (leftRes.removed) {
    if (leftRes.remaining === null) {
      return { remaining: node.second, removed: leftRes.removed };
    }
    return {
      remaining: { ...node, first: leftRes.remaining },
      removed: leftRes.removed,
    };
  }

  const rightRes = removeLeafAndCollapse(node.second, cameraKey);
  if (rightRes.removed) {
    if (rightRes.remaining === null) {
      return { remaining: node.first, removed: rightRes.removed };
    }
    return {
      remaining: { ...node, second: rightRes.remaining },
      removed: rightRes.removed,
    };
  }

  return { remaining: node, removed: null };
}

function splitLeafWithNode(
  node: SplitTreeNode,
  targetCameraKey: string,
  insertedLeaf: Extract<SplitTreeNode, { type: "leaf" }>,
  zone: Exclude<DropZone, "center">,
): SplitTreeNode {
  if (node.type === "leaf") {
    if (node.cameraKey !== targetCameraKey) {
      return node;
    }
    const direction: SplitDirection =
      zone === "left" || zone === "right" ? "horizontal" : "vertical";
    const insertFirst = zone === "left" || zone === "top";
    return {
      type: "split",
      id: `split-${insertedLeaf.cameraKey}-${targetCameraKey}`,
      direction,
      ratio: 0.5,
      first: insertFirst ? insertedLeaf : node,
      second: insertFirst ? node : insertedLeaf,
    };
  }

  return {
    ...node,
    first: splitLeafWithNode(node.first, targetCameraKey, insertedLeaf, zone),
    second: splitLeafWithNode(node.second, targetCameraKey, insertedLeaf, zone),
  };
}

export function applySplitDrop(
  root: SplitTreeNode,
  sourceCameraKey: string,
  targetCameraKey: string,
  zone: DropZone,
): SplitTreeNode {
  if (!sourceCameraKey || !targetCameraKey || sourceCameraKey === targetCameraKey) {
    return root;
  }
  const leafKeys = collectSplitLeafKeys(root);
  if (!leafKeys.includes(sourceCameraKey) || !leafKeys.includes(targetCameraKey)) {
    return root;
  }

  if (zone === "center") {
    return swapLeafKeys(root, sourceCameraKey, targetCameraKey);
  }

  // Special case for 2-camera tree: reorient the single split directly so left/right/top/bottom
  // transitions cleanly between horizontal and vertical splits.
  if (leafKeys.length === 2 && root.type === "split") {
    const direction: SplitDirection =
      zone === "left" || zone === "right" ? "horizontal" : "vertical";
    const sourceFirst = zone === "left" || zone === "top";
    const sourceLeaf: SplitTreeNode = {
      type: "leaf",
      id: `leaf-${sourceCameraKey}`,
      cameraKey: sourceCameraKey,
    };
    const targetLeaf: SplitTreeNode = {
      type: "leaf",
      id: `leaf-${targetCameraKey}`,
      cameraKey: targetCameraKey,
    };
    return {
      ...root,
      direction,
      first: sourceFirst ? sourceLeaf : targetLeaf,
      second: sourceFirst ? targetLeaf : sourceLeaf,
    };
  }

  const { remaining, removed } = removeLeafAndCollapse(root, sourceCameraKey);
  if (!remaining || !removed || removed.type !== "leaf") {
    return root;
  }
  return splitLeafWithNode(remaining, targetCameraKey, removed, zone);
}

export function enterFocusMode(
  layout: VideoWorkspaceLayout,
  mainCameraKey: string,
  orderedCameraKeys: readonly string[],
): VideoWorkspaceLayout {
  if (!orderedCameraKeys.includes(mainCameraKey)) {
    return layout;
  }
  return {
    ...layout,
    mode: "focus",
    focus: buildInitialFocusState(mainCameraKey, orderedCameraKeys),
  };
}

export function exitFocusMode(layout: VideoWorkspaceLayout): VideoWorkspaceLayout {
  if (layout.mode === "split") {
    return layout;
  }
  return {
    ...layout,
    mode: "split",
  };
}

export function movePipToCorner(
  layout: VideoWorkspaceLayout,
  cameraKey: string,
  targetCorner: PipCorner,
): VideoWorkspaceLayout {
  const movingPip = layout.focus.pips[cameraKey];
  if (!movingPip || movingPip.corner === targetCorner) {
    return layout;
  }

  const nextPips: Record<string, PipWindowState> = { ...layout.focus.pips };
  const occupantEntry = Object.entries(nextPips).find(
    ([otherKey, state]) => otherKey !== cameraKey && state.corner === targetCorner,
  );

  if (occupantEntry) {
    const [occupantKey, occupantState] = occupantEntry;
    nextPips[occupantKey] = {
      ...occupantState,
      corner: movingPip.corner,
    };
  }
  nextPips[cameraKey] = {
    ...movingPip,
    corner: targetCorner,
  };

  return {
    ...layout,
    focus: {
      ...layout.focus,
      pips: nextPips,
    },
  };
}

export function resizePipWidth(
  layout: VideoWorkspaceLayout,
  cameraKey: string,
  widthPct: number,
): VideoWorkspaceLayout {
  const existing = layout.focus.pips[cameraKey];
  if (!existing) {
    return layout;
  }
  const clamped = clampPipWidthPct(widthPct);
  if (clamped === existing.widthPct) {
    return layout;
  }
  return {
    ...layout,
    focus: {
      ...layout.focus,
      pips: {
        ...layout.focus.pips,
        [cameraKey]: { ...existing, widthPct: clamped },
      },
    },
  };
}

export function swapPipWithMain(
  layout: VideoWorkspaceLayout,
  pipCameraKey: string,
): VideoWorkspaceLayout {
  const pipState = layout.focus.pips[pipCameraKey];
  if (!pipState) {
    return layout;
  }
  const oldMain = layout.focus.mainCameraKey;
  const nextPips: Record<string, PipWindowState> = { ...layout.focus.pips };
  delete nextPips[pipCameraKey];
  nextPips[oldMain] = { ...pipState };

  return {
    ...layout,
    focus: {
      ...layout.focus,
      mainCameraKey: pipCameraKey,
      pips: nextPips,
    },
  };
}

export function hidePipCamera(
  layout: VideoWorkspaceLayout,
  cameraKey: string,
): VideoWorkspaceLayout {
  if (!layout.focus.pips[cameraKey]) {
    return layout;
  }
  const nextPips: Record<string, PipWindowState> = { ...layout.focus.pips };
  delete nextPips[cameraKey];
  const hiddenCameraKeys = layout.focus.hiddenCameraKeys.includes(cameraKey)
    ? layout.focus.hiddenCameraKeys
    : [...layout.focus.hiddenCameraKeys, cameraKey];

  return {
    ...layout,
    focus: {
      ...layout.focus,
      pips: nextPips,
      hiddenCameraKeys,
    },
  };
}

export function restoreHiddenCamera(
  layout: VideoWorkspaceLayout,
  cameraKey: string,
): VideoWorkspaceLayout {
  if (!layout.focus.hiddenCameraKeys.includes(cameraKey)) {
    return layout;
  }

  const nextPips: Record<string, PipWindowState> = { ...layout.focus.pips };
  let nextHidden = layout.focus.hiddenCameraKeys.filter((k) => k !== cameraKey);

  const usedCorners = new Set(Object.values(nextPips).map((p) => p.corner));
  const freeCorner = PIP_CORNER_ORDER.find((corner) => !usedCorners.has(corner));

  if (freeCorner) {
    nextPips[cameraKey] = {
      corner: freeCorner,
      widthPct: DEFAULT_PIP_WIDTH_PCT,
    };
  } else {
    // All 4 corners occupied: swap with the last corner (top-left) occupant.
    const fallbackCorner: PipCorner = "top-left";
    const displaced = Object.entries(nextPips).find(
      ([, state]) => state.corner === fallbackCorner,
    );
    if (displaced) {
      delete nextPips[displaced[0]];
      nextHidden = [...nextHidden, displaced[0]];
    }
    nextPips[cameraKey] = {
      corner: fallbackCorner,
      widthPct: DEFAULT_PIP_WIDTH_PCT,
    };
  }

  return {
    ...layout,
    focus: {
      ...layout.focus,
      pips: nextPips,
      hiddenCameraKeys: nextHidden,
    },
  };
}

function validateSplitTreeNode(
  raw: unknown,
  seenKeys: Set<string>,
  allowedKeys: ReadonlySet<string>,
): raw is SplitTreeNode {
  if (!raw || typeof raw !== "object") {
    return false;
  }
  const obj = raw as Record<string, unknown>;
  if (obj.type === "leaf") {
    if (
      typeof obj.id !== "string" ||
      !obj.id ||
      typeof obj.cameraKey !== "string" ||
      !allowedKeys.has(obj.cameraKey) ||
      seenKeys.has(obj.cameraKey)
    ) {
      return false;
    }
    seenKeys.add(obj.cameraKey);
    return true;
  }
  if (obj.type === "split") {
    if (
      typeof obj.id !== "string" ||
      !obj.id ||
      (obj.direction !== "horizontal" && obj.direction !== "vertical") ||
      typeof obj.ratio !== "number" ||
      !Number.isFinite(obj.ratio) ||
      obj.ratio < MIN_SPLIT_RATIO ||
      obj.ratio > MAX_SPLIT_RATIO
    ) {
      return false;
    }
    return (
      validateSplitTreeNode(obj.first, seenKeys, allowedKeys) &&
      validateSplitTreeNode(obj.second, seenKeys, allowedKeys)
    );
  }
  return false;
}

export function validateWorkspaceLayout(
  raw: unknown,
  cameraKeys: readonly string[],
): VideoWorkspaceLayout | null {
  if (!raw || typeof raw !== "object" || cameraKeys.length === 0) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1 || (obj.mode !== "split" && obj.mode !== "focus")) {
    return null;
  }

  const allowedKeys = new Set(cameraKeys);
  const seenSplitKeys = new Set<string>();
  if (
    !validateSplitTreeNode(obj.splitRoot, seenSplitKeys, allowedKeys) ||
    seenSplitKeys.size !== allowedKeys.size
  ) {
    return null;
  }

  if (!obj.focus || typeof obj.focus !== "object") {
    return null;
  }
  const focus = obj.focus as Record<string, unknown>;
  if (typeof focus.mainCameraKey !== "string" || !allowedKeys.has(focus.mainCameraKey)) {
    return null;
  }
  if (!focus.pips || typeof focus.pips !== "object" || Array.isArray(focus.pips)) {
    return null;
  }
  if (!Array.isArray(focus.hiddenCameraKeys)) {
    return null;
  }

  const seenFocusKeys = new Set<string>([focus.mainCameraKey]);
  const usedCorners = new Set<string>();
  const pipsObj = focus.pips as Record<string, unknown>;

  for (const [key, pipVal] of Object.entries(pipsObj)) {
    if (!allowedKeys.has(key) || seenFocusKeys.has(key)) {
      return null;
    }
    if (!pipVal || typeof pipVal !== "object") {
      return null;
    }
    const pip = pipVal as Record<string, unknown>;
    if (
      typeof pip.corner !== "string" ||
      !VALID_CORNERS.has(pip.corner) ||
      usedCorners.has(pip.corner) ||
      typeof pip.widthPct !== "number" ||
      !Number.isFinite(pip.widthPct) ||
      pip.widthPct < MIN_PIP_WIDTH_PCT ||
      pip.widthPct > MAX_PIP_WIDTH_PCT
    ) {
      return null;
    }
    usedCorners.add(pip.corner);
    seenFocusKeys.add(key);
  }

  for (const hiddenKey of focus.hiddenCameraKeys) {
    if (
      typeof hiddenKey !== "string" ||
      !allowedKeys.has(hiddenKey) ||
      seenFocusKeys.has(hiddenKey)
    ) {
      return null;
    }
    seenFocusKeys.add(hiddenKey);
  }

  if (seenFocusKeys.size !== allowedKeys.size) {
    return null;
  }

  return obj as unknown as VideoWorkspaceLayout;
}

export function loadSavedWorkspaceLayout(
  cameraKeys: readonly string[],
): VideoWorkspaceLayout | null {
  if (typeof window === "undefined" || cameraKeys.length <= 1) {
    return null;
  }
  const key = buildWorkspaceStorageKey(cameraKeys);
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) {
      return null;
    }
    const parsed: unknown = JSON.parse(raw);
    const validated = validateWorkspaceLayout(parsed, cameraKeys);
    if (!validated) {
      window.localStorage.removeItem(key);
      return null;
    }
    return validated;
  } catch {
    try {
      window.localStorage.removeItem(key);
    } catch {
      // Ignore storage errors in restricted environments.
    }
    return null;
  }
}

export function saveWorkspaceLayout(
  cameraKeys: readonly string[],
  layout: VideoWorkspaceLayout,
): void {
  if (typeof window === "undefined" || cameraKeys.length <= 1) {
    return;
  }
  try {
    window.localStorage.setItem(buildWorkspaceStorageKey(cameraKeys), JSON.stringify(layout));
  } catch {
    // Ignore storage quota or private-mode exceptions.
  }
}

export function clearSavedWorkspaceLayout(cameraKeys: readonly string[]): void {
  if (typeof window === "undefined" || cameraKeys.length === 0) {
    return;
  }
  try {
    window.localStorage.removeItem(buildWorkspaceStorageKey(cameraKeys));
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

export function computeWorkspaceGeometry(params: {
  containerWidth: number;
  containerHeight: number;
  topOffset?: number;
  layout: VideoWorkspaceLayout;
  soloCameraKey: string | null;
  cameraKeys: readonly string[];
  aspectRatios?: Readonly<Record<string, number>>;
}): WorkspaceGeometry {
  const {
    containerWidth,
    containerHeight,
    topOffset = 0,
    layout,
    soloCameraKey,
    cameraKeys,
    aspectRatios = {},
  } = params;

  const rects: Record<string, ComputedCameraRect> = {};
  const dividers: SplitDividerRect[] = [];
  const availHeight = Math.max(0, containerHeight - topOffset);

  const hiddenRect = (): ComputedCameraRect => ({
    left: 0,
    top: topOffset,
    width: 0,
    height: 0,
    zIndex: 0,
    role: "split",
    visible: false,
  });

  if (containerWidth <= 0 || availHeight <= 0 || cameraKeys.length === 0) {
    for (const key of cameraKeys) {
      rects[key] = hiddenRect();
    }
    return { rects, dividers };
  }

  if (soloCameraKey && cameraKeys.includes(soloCameraKey)) {
    for (const key of cameraKeys) {
      if (key === soloCameraKey) {
        rects[key] = {
          left: 0,
          top: topOffset,
          width: containerWidth,
          height: availHeight,
          zIndex: 30,
          role: "solo",
          visible: true,
        };
      } else {
        rects[key] = hiddenRect();
      }
    }
    return { rects, dividers };
  }

  if (layout.mode === "focus" && cameraKeys.length > 1) {
    const mainKey = cameraKeys.includes(layout.focus.mainCameraKey)
      ? layout.focus.mainCameraKey
      : cameraKeys[0];

    rects[mainKey] = {
      left: 0,
      top: topOffset,
      width: containerWidth,
      height: availHeight,
      zIndex: 1,
      role: "main",
      visible: true,
    };

    for (const key of cameraKeys) {
      if (key === mainKey) {
        continue;
      }
      const pip = layout.focus.pips[key];
      if (!pip) {
        rects[key] = hiddenRect();
        continue;
      }

      const ratio = aspectRatios[key] ?? DEFAULT_CAMERA_ASPECT_RATIO;
      let pipWidth = Math.max(80, Math.round(containerWidth * pip.widthPct));
      let pipHeight = Math.round(pipWidth / ratio);
      const maxPipHeight = Math.max(60, Math.round(availHeight * PIP_MAX_HEIGHT_RATIO));
      if (pipHeight > maxPipHeight) {
        pipHeight = maxPipHeight;
        pipWidth = Math.max(80, Math.round(pipHeight * ratio));
      }
      const maxPipWidth = Math.max(80, containerWidth - PIP_EDGE_MARGIN_PX * 2);
      if (pipWidth > maxPipWidth) {
        pipWidth = maxPipWidth;
        pipHeight = Math.round(pipWidth / ratio);
      }

      const isRight = pip.corner === "bottom-right" || pip.corner === "top-right";
      const isBottom = pip.corner === "bottom-right" || pip.corner === "bottom-left";
      const left = isRight
        ? Math.max(PIP_EDGE_MARGIN_PX, containerWidth - pipWidth - PIP_EDGE_MARGIN_PX)
        : PIP_EDGE_MARGIN_PX;
      const top = isBottom
        ? Math.max(topOffset + PIP_EDGE_MARGIN_PX, topOffset + availHeight - pipHeight - PIP_EDGE_MARGIN_PX)
        : topOffset + PIP_EDGE_MARGIN_PX;

      rects[key] = {
        left,
        top,
        width: pipWidth,
        height: pipHeight,
        zIndex: 20,
        role: "pip",
        visible: true,
        corner: pip.corner,
      };
    }

    return { rects, dividers };
  }

  // Split mode
  const layoutSplitNode = (
    node: SplitTreeNode,
    x: number,
    y: number,
    w: number,
    h: number,
  ) => {
    if (node.type === "leaf") {
      if (node.cameraKey) {
        rects[node.cameraKey] = {
          left: Math.round(x),
          top: Math.round(y),
          width: Math.max(0, Math.round(x + w) - Math.round(x)),
          height: Math.max(0, Math.round(y + h) - Math.round(y)),
          zIndex: 1,
          role: "split",
          visible: true,
        };
      }
      return;
    }

    if (node.direction === "horizontal") {
      const firstW = w * node.ratio;
      const splitX = Math.round(x + firstW);
      dividers.push({
        splitId: node.id,
        direction: "horizontal",
        x: splitX - Math.floor(SPLIT_DIVIDER_HIT_PX / 2),
        y: Math.round(y),
        width: SPLIT_DIVIDER_HIT_PX,
        height: Math.max(0, Math.round(h)),
        containerOrigin: x,
        containerSpan: w,
        ratio: node.ratio,
      });
      layoutSplitNode(node.first, x, y, firstW, h);
      layoutSplitNode(node.second, x + firstW, y, w - firstW, h);
    } else {
      const firstH = h * node.ratio;
      const splitY = Math.round(y + firstH);
      dividers.push({
        splitId: node.id,
        direction: "vertical",
        x: Math.round(x),
        y: splitY - Math.floor(SPLIT_DIVIDER_HIT_PX / 2),
        width: Math.max(0, Math.round(w)),
        height: SPLIT_DIVIDER_HIT_PX,
        containerOrigin: y,
        containerSpan: h,
        ratio: node.ratio,
      });
      layoutSplitNode(node.first, x, y, w, firstH);
      layoutSplitNode(node.second, x, y + firstH, w, h - firstH);
    }
  };

  layoutSplitNode(layout.splitRoot, 0, topOffset, containerWidth, availHeight);
  for (const key of cameraKeys) {
    if (!rects[key]) {
      rects[key] = hiddenRect();
    }
  }

  return { rects, dividers };
}
