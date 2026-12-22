import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fitToolPreviewCameraToAabb } from '@forgeax/engine-app';
import { workspaceMeshDisplayPlugin } from '@forgeax/engine-app/workspace';
import { assetsPlugin } from '@forgeax/engine-assets-runtime';
import { createWorldContext, World } from '@forgeax/engine-ecs';
import { encodePng } from '@forgeax/engine-image/png';
import {
  type ColoredTriangles,
  coloredMesh,
  ORTHO_VIEW_NAMES,
  ORTHO_VIEWS,
  type OrthoView,
  type OverlayKind,
} from '@forgeax/engine-modeling/recipes';
import {
  curvatureComb,
  curvatureShading,
  surfaceField,
  zebraStripes,
} from '@forgeax/engine-modeling/surface';
import {
  type CaptureReport,
  type CaptureRequest,
  captureRequest,
  confineToRoot,
  HIGHLIGHT_SLOT,
  type RenderPayload,
  relativeSources,
  runCapture,
  XRAY_SLOT,
} from '@forgeax/engine-modeling/tools';
import {
  CAMERA_PROJECTION_ORTHOGRAPHIC,
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  Skylight,
} from '@forgeax/engine-render';
import { createKernelCompatRenderer } from '@forgeax/engine-runtime';
import { Transform } from '@forgeax/engine-scene';
import type { ArtifactRef, JsonValue, ToolExecutionContext } from '@forgeax/engine-tool-runtime';
import {
  type AssetHandle,
  isValidAssetGuidString,
  type MaterialAsset,
  type MeshAsset,
  type TextureAsset,
} from '@forgeax/engine-types';
import { nodeGpu, withNavigatorGpu } from '../node-gpu.js';
import { completeCommand, rejectCommand } from '../types.js';
import { publishPng, toolRunDirectory } from './evidence-image.js';
import type { AnalysisMode, MaterialsMode } from './model-image-commands.js';
import { offscreenTarget } from './model-render-target.js';
import {
  drawGrid,
  drawScaleBar,
  drawViewPolyline,
  formatMeters,
  freeMask,
  niceStep,
  type OrthoMapping,
  SHEET_COLORS,
  SheetCanvas,
  viewToPixel,
  worldToPixel,
} from './model-sheet.js';

type Triple = readonly [number, number, number];
type Bounds = readonly [number, number, number, number, number, number];

/**
 * Closed camera set: unit directions from the subject center to the eye (Y-up,
 * `front` looks along -Z at the +Z face). The six axis views use the modeling
 * kernel's drawing frames, so contours and design drawings line up with them.
 */
export const MODEL_RENDER_VIEWS = {
  ...(Object.fromEntries(
    ORTHO_VIEW_NAMES.map((view) => [view, ORTHO_VIEWS[view].toward]),
  ) as unknown as Record<OrthoView, Triple>),
  iso: [0.56, 0.42, 0.71],
} as const satisfies Record<string, Triple>;
/**
 * A free camera direction: `yaw` (degrees about +Y from the front view; 90 is `right`)
 * with `pitch` (degrees of the eye above the horizon; 90 is `top`), or an explicit
 * `direction` from the subject center to the eye. `name` labels the view and its file.
 */
export interface ModelRenderCamera {
  readonly name?: string;
  readonly yaw?: number;
  readonly pitch?: number;
  readonly direction?: Triple;
}
export type ModelRenderView = OrthoView | 'iso' | ModelRenderCamera;
const DEFAULT_VIEWS: readonly ModelRenderView[] = ['front', 'right', 'top', 'iso'];

const VIEW_NAME = /^[a-z0-9][a-z0-9_.-]*$/;
const fixed = (n: number) => `${Math.round(n * 100) / 100}`;

/** Label and file stem of a view. */
export function viewName(view: ModelRenderView): string {
  if (typeof view === 'string') return view;
  if (view.name !== undefined) return view.name;
  if (view.direction !== undefined) return `dir-${view.direction.map(fixed).join('_')}`;
  return `yaw${fixed(view.yaw ?? 0)}-pitch${fixed(view.pitch ?? 0)}`;
}

/** Why a view is malformed, or undefined when it is a named view or a well-formed camera. */
export function viewProblem(view: unknown): string | undefined {
  if (typeof view === 'string')
    return Object.hasOwn(MODEL_RENDER_VIEWS, view)
      ? undefined
      : `a named view is one of ${Object.keys(MODEL_RENDER_VIEWS).join(', ')}`;
  if (view === null || typeof view !== 'object' || Array.isArray(view))
    return 'a view is a name or a { yaw, pitch } / { direction } camera';
  const v = view as Record<string, unknown>;
  for (const key of Object.keys(v)) {
    if (!['name', 'yaw', 'pitch', 'direction'].includes(key))
      return `a camera has only name, yaw, pitch or direction (not ${key})`;
  }
  if (v.name !== undefined && (typeof v.name !== 'string' || !VIEW_NAME.test(v.name)))
    return 'a camera name is a lowercase file-name segment';
  const angles = v.yaw !== undefined || v.pitch !== undefined;
  if (angles === (v.direction !== undefined))
    return 'a camera gives either yaw and pitch or a direction';
  if (v.direction !== undefined) {
    const d = v.direction;
    if (
      !Array.isArray(d) ||
      d.length !== 3 ||
      !d.every((n) => typeof n === 'number' && Number.isFinite(n))
    )
      return 'direction is three finite numbers';
    if (Math.hypot(...(d as number[])) < 1e-9) return 'direction is not zero';
    return undefined;
  }
  for (const key of ['yaw', 'pitch'] as const) {
    const n = v[key] ?? 0;
    if (typeof n !== 'number' || !Number.isFinite(n)) return `${key} is a finite number of degrees`;
  }
  if (Math.abs((v.pitch as number | undefined) ?? 0) > 90)
    return 'pitch is within [-90, 90] degrees';
  return undefined;
}

/** A failure for the first malformed or duplicated view, if any. */
function checkViews(views: readonly unknown[]): Failure | undefined {
  const names = new Set<string>();
  for (const [index, view] of views.entries()) {
    const problem = viewProblem(view);
    if (problem !== undefined)
      return fail(
        'tool-invalid-args',
        problem,
        'pass named views or { name?, yaw, pitch } / { name?, direction } cameras',
        { index, view: view as JsonValue },
      );
    const name = viewName(view as ModelRenderView);
    if (names.has(name))
      return fail('tool-invalid-args', 'view names are unique', 'give each camera its own name', {
        index,
        name,
      });
    names.add(name);
  }
  return undefined;
}

const FOV = Math.PI / 5;
/** Share of each side an orthographic sheet keeps free for dimension lines. */
const ORTHO_MARGIN = 0.14;
const CLEAR: readonly [number, number, number, number] = [0.11, 0.12, 0.14, 1];
/** Second clear color of a subject-mask draw, far from CLEAR in every channel. */
const MASK_CLEAR: readonly [number, number, number, number] = [0.9, 0.1, 0.9, 1];
/** Summed 8-bit channel change above which a pixel counts as uncovered. */
const MASK_DELTA = 160;
const SLOT_PALETTE: readonly (readonly [number, number, number])[] = [
  [0.62, 0.64, 0.66],
  [0.3, 0.45, 0.62],
  [0.78, 0.52, 0.22],
  [0.32, 0.55, 0.36],
  [0.55, 0.38, 0.62],
  [0.7, 0.66, 0.4],
];
const HIGHLIGHT_COLOR: readonly [number, number, number] = [0.95, 0.2, 0.55];
const XRAY_COLOR: readonly [number, number, number, number] = [0.45, 0.7, 1, 0.16];
const SECTION_CAP: readonly [number, number, number, number] = [0.8, 0.06, 0.04, 1];
const SECTION_LINE: readonly [number, number, number, number] = [0.02, 0.005, 0.005, 1];
const ALPHA_BLEND = {
  color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
} as const;

interface MeasureSpan {
  readonly from: Triple;
  readonly to: Triple;
  readonly label?: string;
}

interface CommonArgs {
  readonly projection?: 'orthographic' | 'perspective';
  readonly scale?: number;
  readonly width?: number;
  readonly height?: number;
  readonly output?: string;
  readonly frame?: Bounds;
}

interface RenderArgs extends CommonArgs {
  readonly views?: readonly ModelRenderView[];
  readonly materials?: MaterialsMode;
  readonly mode?: 'material' | 'wireframe' | AnalysisMode;
  readonly zebra?: {
    readonly width?: number;
    readonly orientation?: number;
    readonly refine?: number;
  };
  readonly curvature?: { readonly range?: number };
  readonly combs?: boolean | { readonly scale?: number; readonly samples?: number };
  readonly overlays?: readonly OverlayKind[];
  readonly annotate?: boolean;
  readonly alpha?: boolean;
  readonly measure?: readonly MeasureSpan[];
  readonly xray?: string;
  readonly explode?: CaptureRequest['explode'];
  readonly section?: CaptureRequest['section'];
}

interface ReplayArgs extends CommonArgs {
  readonly steps?: readonly number[];
  readonly view?: ModelRenderView;
}

type Failure = {
  readonly ok: false;
  readonly error: { code: string; expected: string; hint: string; detail?: JsonValue };
};

function fail(code: string, expected: string, hint: string, detail?: unknown): Failure {
  return rejectCommand({
    code,
    expected,
    hint,
    ...(detail === undefined ? {} : { detail: detail as JsonValue }),
  });
}

const sub3 = (a: Triple, b: Triple): Triple => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot3 = (a: Triple, b: Triple) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross3 = (a: Triple, b: Triple): Triple => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const normalize3 = (a: Triple): Triple => {
  const l = Math.hypot(...a);
  return [a[0] / l, a[1] / l, a[2] / l];
};

/** Unit direction from the subject center to the eye. */
export function viewDirection(view: ModelRenderView): Triple {
  if (typeof view === 'string') return normalize3(MODEL_RENDER_VIEWS[view]);
  if (view.direction !== undefined) return normalize3(view.direction);
  const yaw = ((view.yaw ?? 0) * Math.PI) / 180;
  const pitch = ((view.pitch ?? 0) * Math.PI) / 180;
  return [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch)];
}

/**
 * Drawing frame of a view: the kernel frame for axis views, otherwise a level camera
 * (screen right horizontal, up toward +Y); straight down or up keeps the top/bottom
 * frame turned by the yaw.
 */
export function viewFrame(view: ModelRenderView): { right: Triple; up: Triple; toward: Triple } {
  if (typeof view === 'string' && view !== 'iso') return ORTHO_VIEWS[view];
  const toward = viewDirection(view);
  const level = cross3([0, 1, 0], toward);
  if (Math.hypot(...level) < 1e-9) {
    const yaw = typeof view === 'object' ? ((view.yaw ?? 0) * Math.PI) / 180 : 0;
    const right: Triple = [Math.cos(yaw), 0, -Math.sin(yaw)];
    return { right, up: cross3(toward, right), toward };
  }
  const right = normalize3(level);
  return { right, up: cross3(toward, right), toward };
}

/** Rotation taking camera +X/+Y/+Z to right/up/toward, as an `[x, y, z, w]` quaternion. */
export function frameQuaternion(frame: {
  right: Triple;
  up: Triple;
  toward: Triple;
}): [number, number, number, number] {
  const [m00, m10, m20] = frame.right;
  const [m01, m11, m21] = frame.up;
  const [m02, m12, m22] = frame.toward;
  const trace = m00 + m11 + m22;
  if (trace > 0) {
    const s = Math.sqrt(trace + 1) * 2;
    return [(m21 - m12) / s, (m02 - m20) / s, (m10 - m01) / s, s / 4];
  }
  if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
    return [s / 4, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s];
  }
  if (m11 > m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
    return [(m01 + m10) / s, s / 4, (m12 + m21) / s, (m02 - m20) / s];
  }
  const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
  return [(m02 + m20) / s, (m12 + m21) / s, s / 4, (m10 - m01) / s];
}

const corners = (b: Bounds): Triple[] =>
  [0, 1, 2, 3, 4, 5, 6, 7].map((i) => [
    i & 1 ? b[3] : b[0],
    i & 2 ? b[4] : b[1],
    i & 4 ? b[5] : b[2],
  ]);

/** One pixels-per-meter for every view: the largest scale that fits the bounds into all of them. */
export function orthoScale(
  bounds: Bounds,
  views: readonly ModelRenderView[],
  width: number,
  height: number,
): number {
  let scale = Infinity;
  for (const view of views) {
    const f = viewFrame(view);
    const us = corners(bounds).map((p) => dot3(p, f.right));
    const vs = corners(bounds).map((p) => dot3(p, f.up));
    const du = Math.max(Math.max(...us) - Math.min(...us), 1e-6);
    const dv = Math.max(Math.max(...vs) - Math.min(...vs), 1e-6);
    scale = Math.min(
      scale,
      (width * (1 - 2 * ORTHO_MARGIN)) / du,
      (height * (1 - 2 * ORTHO_MARGIN)) / dv,
    );
  }
  return scale;
}

/** A copy of a view whose background pixels are transparent, so image tools key the subject exactly. */
function withSubjectAlpha(rgba: Uint8Array, free: Uint8Array): Uint8Array {
  const out = rgba.slice();
  for (let p = 0; p < free.length; p++) if (free[p] === 1) out[p * 4 + 3] = 0;
  return out;
}

/** Share of pixels that differ from the clear color: the per-view falsifier. */
/** 1 where two draws of one view over different clear colors differ: the uncovered pixels. */
export function changedMask(a: Uint8Array, b: Uint8Array): Uint8Array {
  const free = new Uint8Array(a.length / 4);
  for (let i = 0; i < free.length; i++) {
    const p = i * 4;
    const delta =
      Math.abs((a[p] as number) - (b[p] as number)) +
      Math.abs((a[p + 1] as number) - (b[p + 1] as number)) +
      Math.abs((a[p + 2] as number) - (b[p + 2] as number));
    // An opaque surface is identical in both draws; an antialiased edge counts as subject
    // while the surface holds at least half of the pixel.
    free[i] = delta > MASK_DELTA ? 1 : 0;
  }
  return free;
}

function coverage(rgba: Uint8Array, background: Uint8Array): number {
  const free = freeMask(rgba, background);
  let covered = 0;
  for (const p of free) if (p === 0) covered++;
  return Math.round((covered / free.length) * 10_000) / 10_000;
}

function sheetLayout(
  count: number,
  width: number,
  height: number,
  columns = Math.ceil(Math.sqrt(count)),
) {
  const rows = Math.ceil(count / columns);
  const gutter = 4;
  return {
    width: columns * width + (columns - 1) * gutter,
    height: rows * height + (rows - 1) * gutter,
    tiles: Array.from({ length: count }, (_, i) => ({
      x: (i % columns) * (width + gutter),
      y: Math.floor(i / columns) * (height + gutter),
      width,
      height,
    })),
  };
}

type Renderer = Extract<
  Awaited<ReturnType<typeof createKernelCompatRenderer>>,
  { ok: true }
>['value']['renderer'];

/** Submit until the scene picture is ready (pipelines compile asynchronously). */
async function drawReady(
  renderer: Renderer,
  request: Parameters<Renderer['draw']>[0],
  signal: AbortSignal | undefined,
): Promise<void> {
  const deadline = Date.now() + 30_000;
  do {
    signal?.throwIfAborted();
    const submitted = renderer.draw(request);
    if (!submitted.ok) throw submitted.error;
    const completed = await submitted.value.completed;
    if (!completed.ok) throw completed.error;
    if (submitted.value.presentation === 'ready') return;
    await new Promise((done) => setTimeout(done, 0));
  } while (Date.now() < deadline);
  throw new Error('model render: the scene picture did not become ready within 30 s');
}

interface Overlay {
  readonly topology: 'triangle-list' | 'line-list';
  readonly positions: readonly number[];
  readonly colors: readonly number[];
}

/**
 * A surface-quality view replacing the subject's materials: vertex-colored triangles
 * drawn unlit, built once (curvature) or for each camera (zebra reflects the view ray).
 */
interface Analysis {
  readonly colored: (camera: PlacedCamera) => ColoredTriangles | Failure;
  readonly perCamera: boolean;
}

/** One subject drawn from every camera: a session state with its display overlays. */
interface RenderState {
  readonly mesh: MeshAsset;
  readonly mode: 'material' | 'wireframe';
  readonly overlays: Readonly<Record<string, Overlay>>;
  readonly analysis?: Analysis;
}

interface CameraSet {
  readonly views: readonly ModelRenderView[];
  readonly width: number;
  readonly height: number;
  readonly projection: 'orthographic' | 'perspective';
  readonly bounds: Bounds;
  readonly scale?: number;
}

interface PlacedCamera {
  readonly view: ModelRenderView;
  readonly eye: number[];
  readonly target: readonly number[];
  readonly mapping?: OrthoMapping;
}

function placeCameras(set: CameraSet) {
  const b = set.bounds;
  const center: Triple = [(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2];
  const radius = Math.max(Math.hypot(b[3] - b[0], b[4] - b[1], b[5] - b[2]) / 2, 1e-3);
  if (set.projection === 'perspective') {
    const fit = fitToolPreviewCameraToAabb(b, { aspect: set.width / set.height, fov: FOV });
    const cameras: PlacedCamera[] = set.views.map((view) => {
      const t = viewFrame(view).toward;
      return {
        view,
        eye: fit.center.map((c, k) => c + (t[k] as number) * fit.distance),
        target: fit.center,
      };
    });
    return {
      cameras,
      camera: { fov: FOV, aspect: set.width / set.height, near: fit.near, far: fit.far },
      frame: {
        projection: 'perspective',
        fov: FOV,
        distance: fit.distance,
        radius: fit.radius,
        bounds: b,
      },
    } as const;
  }
  const pixelsPerMeter = set.scale ?? orthoScale(b, set.views, set.width, set.height);
  const distance = radius * 2 + 1;
  const halfW = set.width / 2 / pixelsPerMeter;
  const halfH = set.height / 2 / pixelsPerMeter;
  const cameras: PlacedCamera[] = set.views.map((view) => {
    const f = viewFrame(view);
    return {
      view,
      eye: center.map((c, k) => c + (f.toward[k] as number) * distance),
      target: center,
      mapping: {
        width: set.width,
        height: set.height,
        pixelsPerMeter,
        center,
        right: f.right,
        up: f.up,
      },
    };
  });
  return {
    cameras,
    camera: {
      projection: CAMERA_PROJECTION_ORTHOGRAPHIC,
      left: -halfW,
      right: halfW,
      bottom: -halfH,
      top: halfH,
      aspect: set.width / set.height,
      near: Math.max(distance - radius * 1.5, 1e-3),
      far: distance + radius * 1.5,
    },
    frame: { projection: 'orthographic', pixelsPerMeter, radius, bounds: b },
  } as const;
}

type PackMaterials = NonNullable<CaptureReport['materials']>;

/** Where a slot's material comes from: the Pack, the renderer palette, or the renderer itself. */
export type MaterialSource = 'pack' | 'palette' | 'reserved';

export interface MaterialBinding {
  readonly slot: string;
  readonly source: MaterialSource;
}

/** The Pack materials bound by `--materials auto`, and the textures their GUIDs resolve to. */
export interface MaterialPlan {
  readonly packed: ReadonlyMap<string, MaterialAsset>;
  readonly textures: PackMaterials['textures'];
}

const isReservedSlot = (slot: string) => slot === HIGHLIGHT_SLOT || slot === XRAY_SLOT;

function slotSource(slot: string, plan: MaterialPlan | undefined): MaterialSource {
  if (isReservedSlot(slot)) return 'reserved';
  return plan?.packed.has(slot) === true ? 'pack' : 'palette';
}

/**
 * Copy `value` with every GUID string replaced by `resolve(guid)`; the first GUID with
 * no resolution is returned instead. Typed arrays and other non-plain values pass through.
 */
function mapGuids(
  value: unknown,
  resolve: (guid: string) => unknown,
): { readonly value: unknown } | { readonly unresolved: string } {
  if (typeof value === 'string' && isValidAssetGuidString(value)) {
    const resolved = resolve(value);
    return resolved === undefined ? { unresolved: value } : { value: resolved };
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const mapped = mapGuids(item, resolve);
      if ('unresolved' in mapped) return mapped;
      out.push(mapped.value);
    }
    return { value: out };
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    Object.getPrototypeOf(value) === Object.prototype
  ) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const mapped = mapGuids(item, resolve);
      if ('unresolved' in mapped) return mapped;
      out[key] = mapped.value;
    }
    return { value: out };
  }
  return { value };
}

/**
 * The Pack material with its texture GUIDs rewritten by `texture`. GUIDs outside `values`
 * (a parent material, a custom shader module) are not same-Pack textures and never resolve.
 */
function bindMaterial(
  material: MaterialAsset,
  texture: (guid: string) => unknown,
): { readonly value: MaterialAsset } | { readonly unresolved: string } {
  const { values, ...rest } = material as MaterialAsset & { readonly values?: unknown };
  const stray = mapGuids(rest, () => undefined);
  if ('unresolved' in stray) return stray;
  if (values === undefined) return { value: material };
  const mapped = mapGuids(values, texture);
  if ('unresolved' in mapped) return mapped;
  return { value: { ...material, values: mapped.value } as MaterialAsset };
}

/** The source of each distinct slot name, in first-use order. */
export function materialBindingOf(
  slots: readonly string[],
  plan: MaterialPlan | undefined,
): MaterialBinding[] {
  return [...new Set(slots)].map((slot) => ({ slot, source: slotSource(slot, plan) }));
}

function packedMaterial(material: MaterialAsset, texture: (guid: string) => unknown) {
  const bound = bindMaterial(material, texture);
  if ('unresolved' in bound) throw new Error(`unplanned GUID ${bound.unresolved}`);
  return bound.value;
}

/**
 * Select the Pack materials the model slots bind. Every GUID a bound material holds must be
 * a same-Pack texture of the capture; any other fails the render with the slot and GUID.
 */
export function planMaterials(slots: readonly string[], pack: PackMaterials | undefined) {
  const packed = new Map<string, MaterialAsset>();
  const textures = pack?.textures ?? {};
  for (const slot of slots) {
    if (pack === undefined || isReservedSlot(slot) || !Object.hasOwn(pack.materials, slot))
      continue;
    const material = pack.materials[slot] as MaterialAsset;
    const checked = bindMaterial(material, (guid) =>
      Object.hasOwn(textures, guid) ? guid : undefined,
    );
    if ('unresolved' in checked)
      return fail(
        'model-render-material-load-failed',
        'every GUID of a bound Pack material is a texture output of the same Pack',
        `emit texture/<key> from the Pack and reference it by its derived GUID, or drop the cross-Pack reference from material/${slot}; use --materials palette to ignore Pack materials`,
        { slot, guid: checked.unresolved },
      );
    packed.set(slot, material);
  }
  return { packed, textures } satisfies MaterialPlan;
}

/** The adapter strings WebGPU exposes (`GPUAdapterInfo`), as reported by the selected backend. */
export interface RendererAdapter {
  readonly vendor: string;
  readonly architecture: string;
  readonly device: string;
  readonly description: string;
}

/** Which RHI backend drew the images, on which adapter, and whether that adapter is a CPU rasterizer. */
export interface RendererFacts {
  readonly backend: string;
  readonly adapter: RendererAdapter;
  readonly software: boolean;
}

const SOFTWARE_ADAPTER_MARKERS = ['llvmpipe', 'lavapipe', 'swiftshader'] as const;

/** True for the CPU rasterizers (Lavapipe, SwiftShader) whose pixels differ from a GPU's (F-23). */
export function isSoftwareAdapter(info: RendererAdapter): boolean {
  const text =
    `${info.vendor} ${info.architecture} ${info.device} ${info.description}`.toLowerCase();
  return SOFTWARE_ADAPTER_MARKERS.some((marker) => text.includes(marker));
}

async function modelRenderGpu(projectRoot: string) {
  const gpu = await nodeGpu(projectRoot);
  return gpu.ok
    ? gpu
    : fail('model-render-backend-unavailable', gpu.error.expected, gpu.error.hint, {
        cause: gpu.error.cause,
      });
}

/** When wanted, draws the current view again over MASK_CLEAR and appends its uncovered pixels. */
async function pushSubjectMask(
  row: Uint8Array[],
  wanted: boolean,
  image: Uint8Array,
  draw: () => Promise<Uint8Array>,
  clear: (color: readonly [number, number, number, number]) => void,
): Promise<void> {
  if (!wanted) return;
  // A pixel no surface covers follows the clear color; a covered one does not.
  clear(MASK_CLEAR);
  row.push(changedMask(image, await draw()));
  clear(CLEAR);
}

async function renderStates(
  gpu: GPU,
  states: readonly RenderState[],
  set: CameraSet,
  signal: AbortSignal | undefined,
  plan?: MaterialPlan,
  subjectMasks = false,
): Promise<
  | {
      readonly ok: true;
      readonly value: {
        readonly materialBinding: readonly MaterialBinding[];
        readonly images: Uint8Array[][];
        /** Per state and view, 1 where no surface covers the pixel; empty unless requested. */
        readonly free: Uint8Array[][];
        readonly background: Uint8Array;
        readonly coverage: number[][];
        readonly cameras: PlacedCamera[];
        readonly frame: ReturnType<typeof placeCameras>['frame'];
        readonly renderer: RendererFacts;
      };
    }
  | Failure
> {
  signal?.throwIfAborted();
  const { width, height } = set;
  const { buildEngineShaderTemplateManifest } = await import('@forgeax/engine-vite-plugin-shader');
  signal?.throwIfAborted();
  const target = offscreenTarget(width, height);
  // The Renderer's kernel asks the explicit GPU for its adapter; keep the info of that request.
  let adapterInfo: Partial<GPUAdapterInfo> | undefined;
  const host = await withNavigatorGpu(
    gpu,
    () =>
      createKernelCompatRenderer(target.canvas as never, {
        width,
        height,
        bundler: {
          shaderManifestUrl: 'forgeax-model-render:/shaders/manifest.json',
          readShaderManifest: async () => JSON.stringify(await buildEngineShaderTemplateManifest()),
        },
      }),
    (adapter) => {
      adapterInfo = adapter?.info;
    },
  );
  if (!host.ok) {
    await target.destroy();
    return fail(
      'model-render-backend-unavailable',
      'the Engine Renderer starts on the Node GPU',
      'inspect detail',
      { cause: String(host.error) },
    );
  }
  const initialized = await host.value.initialization;
  if (!initialized.ok) {
    try {
      await host.value.renderer.dispose();
    } finally {
      await target.destroy();
    }
    return fail(
      'model-render-backend-unavailable',
      'the Engine Renderer initializes',
      'inspect detail',
      { cause: String(initialized.error) },
    );
  }
  const { renderer, assets } = host.value;
  const adapter: RendererAdapter = {
    vendor: adapterInfo?.vendor ?? '',
    architecture: adapterInfo?.architecture ?? '',
    device: adapterInfo?.device ?? '',
    description: adapterInfo?.description ?? '',
  };
  const facts: RendererFacts = {
    backend: renderer.inspect({ fields: ['capabilities'] }).capabilities.backendKind,
    adapter,
    software: isSoftwareAdapter(adapter),
  };
  // Renderer errors and uncaptured device (validation) errors fail the render
  // instead of only reaching the console.
  const gpuErrors = target.errors;
  const stopErrors = renderer.subscribe((event) => {
    if (event.kind === 'error' && gpuErrors.length < 8)
      gpuErrors.push(`${event.error.code}: ${event.error.message}`);
  });
  try {
    signal?.throwIfAborted();
    const world = new World({ assets });
    const attached = renderer.attach(world);
    if (!attached.ok) throw attached.error;
    const lease = attached.value;
    world
      .spawn({
        component: DirectionalLight,
        data: { direction: [-0.45, -0.75, -0.5], color: [1, 0.98, 0.95], intensity: 2.6 },
      })
      .unwrap();
    world
      .spawn({
        component: DirectionalLight,
        data: { direction: [0.6, -0.3, 0.55], color: [0.75, 0.82, 1], intensity: 0.9 },
      })
      .unwrap();
    world.spawn({ component: Skylight, data: { color: [1, 1, 1], intensity: 0.2 } }).unwrap();
    const context = await createWorldContext(world, [assetsPlugin(assets)]);
    try {
      const placed = placeCameras(set);
      const camera = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 1] } },
          { component: Camera, data: { ...placed.camera, clearColor: [...CLEAR] } as never },
        )
        .unwrap();
      const draw = async () => {
        world.update(1 / 60).unwrap();
        for (let i = 0; i < 2; i++) await drawReady(renderer, { source: lease } as never, signal);
        signal?.throwIfAborted();
        return target.read();
      };
      const background = await draw();
      // Colors follow slot names in first-use order across all states, so a replay
      // keeps each slot's color while slots appear.
      const palette = new Map<string, number>();
      for (const state of states)
        for (const slot of state.mesh.materialSlots)
          if (
            slot.slotName !== HIGHLIGHT_SLOT &&
            slot.slotName !== XRAY_SLOT &&
            !palette.has(slot.slotName)
          )
            palette.set(slot.slotName, palette.size);
      const materialBinding = materialBindingOf(
        states.flatMap((state) => state.mesh.materialSlots.map((slot) => slot.slotName)),
        plan,
      );
      // Same-Pack textures load once for every state; materials hold them until released.
      const textureHandles = new Map<string, AssetHandle<'texture'>>();
      const textureOf = (guid: string) => {
        let handle = textureHandles.get(guid);
        if (handle === undefined) {
          handle = assets
            .create(plan?.textures[guid] as TextureAsset)
            .unwrap() as AssetHandle<'texture'>;
          textureHandles.set(guid, handle);
        }
        return handle;
      };
      const images: Uint8Array[][] = [];
      const free: Uint8Array[][] = [];
      for (const state of states) {
        const slots = state.mesh.materialSlots.map(
          (slot) =>
            assets
              .create(
                slotSource(slot.slotName, plan) === 'pack'
                  ? packedMaterial(plan?.packed.get(slot.slotName) as MaterialAsset, textureOf)
                  : slot.slotName === XRAY_SLOT
                    ? Materials.standard({
                        baseColor: [...XRAY_COLOR],
                        metallic: 0,
                        roughness: 0.4,
                        renderState: {
                          blend: ALPHA_BLEND,
                          depthWriteEnabled: false,
                          cullMode: 'none',
                        },
                        queue: 3000,
                      })
                    : Materials.standard({
                        baseColor: [
                          ...(slot.slotName === HIGHLIGHT_SLOT
                            ? HIGHLIGHT_COLOR
                            : (SLOT_PALETTE[
                                (palette.get(slot.slotName) ?? 0) % SLOT_PALETTE.length
                              ] as Triple)),
                          1,
                        ] as [number, number, number, number],
                        metallic: 0,
                        roughness: 0.55,
                      }),
              )
              .unwrap() as AssetHandle<'material'>,
        );
        const meshHandle = assets.create(state.mesh).unwrap();
        const subject = world
          .spawn(
            { component: Transform, data: { pos: [0, 0, 0] } },
            { component: MeshFilter, data: { assetHandle: meshHandle } },
            { component: MeshRenderer, data: { materials: slots } },
          )
          .unwrap();
        const unlit =
          state.analysis === undefined
            ? undefined
            : (assets.create(Materials.unlit([1, 1, 1, 1])).unwrap() as AssetHandle<'material'>);
        let analysisMesh: AssetHandle<'mesh'> | undefined;
        // The analysis triangles replace the subject's geometry; the preview display keeps
        // the subject for wireframe and overlays.
        const showAnalysis = (placement: PlacedCamera) => {
          if (state.analysis === undefined || unlit === undefined) return;
          if (analysisMesh !== undefined && !state.analysis.perCamera) return;
          const colored = state.analysis.colored(placement);
          if ('ok' in colored) throw new AnalysisFailure(colored);
          const asset = coloredMesh(colored);
          if (!asset.ok) throw asset.error;
          const previous = analysisMesh;
          analysisMesh = assets.create(asset.value).unwrap() as AssetHandle<'mesh'>;
          world.set(subject, MeshFilter, { assetHandle: analysisMesh } as never);
          world.set(subject, MeshRenderer, { materials: [unlit] } as never);
          if (previous !== undefined) assets.release(previous).unwrap();
        };
        const decorated = state.mode === 'wireframe' || Object.keys(state.overlays).length > 0;
        const fiber = decorated
          ? context.plugin(workspaceMeshDisplayPlugin, { mesh: state.mesh, entity: subject })
          : undefined;
        try {
          if (fiber !== undefined) {
            await fiber.await();
            const display = fiber.ctx.get('engineWorkspacePreviewDisplay');
            if (display === undefined) throw new Error('preview display service is unavailable');
            await display.set({ mode: state.mode, overlays: state.overlays as never });
          }
          const row: Uint8Array[] = [];
          const freeRow: Uint8Array[] = [];
          for (const placement of placed.cameras) {
            signal?.throwIfAborted();
            world.set(camera, Transform, {
              pos: placement.eye,
              quat: frameQuaternion(viewFrame(placement.view)),
            } as never);
            showAnalysis(placement);
            const image = await draw();
            row.push(image);
            await pushSubjectMask(freeRow, subjectMasks, image, draw, (color) =>
              world.set(camera, Camera, { ...placed.camera, clearColor: [...color] } as never),
            );
          }
          images.push(row);
          free.push(freeRow);
        } finally {
          await fiber?.dispose();
          world.despawn(subject).unwrap();
          for (const handle of [meshHandle, ...slots, unlit, analysisMesh])
            if (handle !== undefined) assets.release(handle).unwrap();
        }
      }
      for (const handle of textureHandles.values()) assets.release(handle).unwrap();
      if (gpuErrors.length > 0)
        return fail(
          'model-render-gpu-error',
          'the Renderer draws every view without device or validation errors',
          'inspect detail.errors; a validation error names the owning pipeline or resource',
          { errors: gpuErrors },
        );
      const covered = images.map((row) => row.map((image) => coverage(image, background)));
      if (covered.some((row) => row.every((c) => c === 0)))
        return fail(
          'model-render-empty',
          'every state shows the subject in some view',
          'inspect the mesh bounds and material slots',
          { coverage: covered },
        );
      return completeCommand({
        materialBinding,
        images,
        free,
        background,
        coverage: covered,
        cameras: placed.cameras,
        frame: placed.frame,
        renderer: facts,
      });
    } finally {
      await context.fiber.dispose();
    }
  } catch (cause) {
    if (cause instanceof AnalysisFailure) return cause.failure;
    throw cause;
  } finally {
    stopErrors();
    try {
      await renderer.dispose();
    } finally {
      await target.destroy();
    }
  }
}

/** A surface view that cannot be built for one camera ends the render with its failure. */
class AnalysisFailure extends Error {
  constructor(readonly failure: Failure) {
    super(failure.error.expected);
  }
}

/** Annotation facts of one orthographic view, as drawn. */
interface ViewAnnotation {
  readonly grid: number;
  /**
   * Axis views: the subject's horizontal and vertical extents on the sheet. Iso views
   * have no in-plane extent that is a real size, so they report `size` instead.
   */
  readonly extents?: { readonly horizontal: number; readonly vertical: number };
  /** Iso views: true 3D bounding-box size, drawn along the box edges. */
  readonly size?: { readonly x: number; readonly y: number; readonly z: number };
  /** Labels moved off their preferred spot to avoid others, and labels still overlapping. */
  readonly labels: { readonly displaced: number; readonly overlapping: readonly string[] };
  /** Drawing curves drawn on this view, as `<drawing>/<item id>`. */
  readonly drawn: readonly string[];
  readonly contours: readonly string[];
  readonly dimensions: readonly {
    readonly name: string;
    readonly value: number;
    readonly basis: string;
  }[];
  readonly measures: readonly {
    readonly label: string;
    readonly projected: number;
    readonly length: number;
  }[];
}

/** Draw the orthographic sheet layer of one view in place. */
export function annotateView(
  image: Uint8Array,
  background: Uint8Array,
  mapping: OrthoMapping,
  view: ModelRenderView,
  subject: Bounds,
  drawing: Pick<RenderPayload['drawing'], 'drawings' | 'contours'>,
  measures: readonly MeasureSpan[],
): ViewAnnotation {
  const canvas = new SheetCanvas(mapping.width, mapping.height, image, freeMask(image, background));
  const text = mapping.width >= 480 ? 2 : 1;
  const grid = niceStep(24 / mapping.pixelsPerMeter);
  drawGrid(canvas, mapping, grid);
  const drawn: string[] = [];
  // Drawing items in this ortho view (section stations have their own planes, not a sheet view).
  const onView = (d: RenderPayload['drawing']['drawings'][number], id: string) => {
    const v = d.views.find((w) => w.id === id);
    return v !== undefined && 'ortho' in v && v.ortho === view;
  };
  for (const d of drawing.drawings)
    for (const curve of d.curves)
      if (onView(d, curve.view)) {
        drawViewPolyline(canvas, mapping, curve.points, curve.closed, SHEET_COLORS.reference, {
          width: 2,
        });
        drawn.push(`${d.name}/${curve.id}`);
      }
  const contours: string[] = [];
  for (const contour of drawing.contours)
    if (contour.view === view) {
      drawViewPolyline(canvas, mapping, contour.points, true, SHEET_COLORS.contour, { dash: 6 });
      contours.push(contour.id);
    }
  const f = { right: mapping.right, up: mapping.up };
  const offset = 14 * text;
  // The title and scale bar claim their boxes first, so dimension labels avoid them.
  canvas.text(
    `${viewName(view)} ortho`,
    8 * text,
    8 * text,
    SHEET_COLORS.text,
    text,
    [0.08, 0.09, 0.11, 0.8],
  );
  drawScaleBar(canvas, mapping, niceStep(60 / mapping.pixelsPerMeter), text);
  // Free cameras are oblique like iso: projected lengths are not sizes.
  const iso = typeof view === 'object' || view === 'iso';
  let extents: ViewAnnotation['extents'];
  let size: ViewAnnotation['size'];
  if (iso) {
    // Projected lengths are not sizes in an oblique view: label the three box edges
    // from the lowest corner with their true 3D lengths.
    const box = corners(subject);
    const origin = box.reduce((low, c) =>
      worldToPixel(mapping, c)[1] > worldToPixel(mapping, low)[1] ? c : low,
    );
    const lo: Triple = [subject[0], subject[1], subject[2]];
    const hi: Triple = [subject[3], subject[4], subject[5]];
    size = { x: hi[0] - lo[0], y: hi[1] - lo[1], z: hi[2] - lo[2] };
    for (const [axis, name] of [
      [0, 'X'],
      [1, 'Y'],
      [2, 'Z'],
    ] as const) {
      const length = hi[axis] - lo[axis];
      if (length <= 0) continue;
      const end = [...origin] as [number, number, number];
      end[axis] = origin[axis] === lo[axis] ? hi[axis] : lo[axis];
      canvas.dimension(
        worldToPixel(mapping, origin),
        worldToPixel(mapping, end),
        `${name} ${formatMeters(length)}`,
        SHEET_COLORS.dimension,
        offset,
        text,
      );
    }
  } else {
    const us = corners(subject).map((p) => dot3(p, f.right));
    const vs = corners(subject).map((p) => dot3(p, f.up));
    const [u0, u1, v0, v1] = [Math.min(...us), Math.max(...us), Math.min(...vs), Math.max(...vs)];
    extents = { horizontal: u1 - u0, vertical: v1 - v0 };
    canvas.dimension(
      viewToPixel(mapping, u0, v0),
      viewToPixel(mapping, u1, v0),
      formatMeters(u1 - u0),
      SHEET_COLORS.dimension,
      offset,
      text,
    );
    canvas.dimension(
      viewToPixel(mapping, u1, v0),
      viewToPixel(mapping, u1, v1),
      formatMeters(v1 - v0),
      SHEET_COLORS.dimension,
      offset,
      text,
    );
  }
  const dimensions: ViewAnnotation['dimensions'][number][] = [];
  for (const d of drawing.drawings)
    for (const dim of d.dimensions)
      if (onView(d, dim.view) && dim.from !== undefined && dim.to !== undefined) {
        const basis = dim.basis ?? 'estimate';
        canvas.dimension(
          viewToPixel(mapping, dim.from[0], dim.from[1]),
          viewToPixel(mapping, dim.to[0], dim.to[1]),
          `${dim.id} ${formatMeters(dim.value)}${basis === 'estimate' ? ' (est)' : ''}`,
          SHEET_COLORS.reference,
          -offset * 2,
          text,
        );
        dimensions.push({ name: dim.id, value: dim.value, basis });
      }
  const measured: ViewAnnotation['measures'][number][] = [];
  for (const [i, span] of measures.entries()) {
    const d = sub3(span.to, span.from);
    const projected = Math.hypot(dot3(d, f.right), dot3(d, f.up));
    if (projected * mapping.pixelsPerMeter < 4) continue;
    const label = span.label ?? `m${i + 1}`;
    const length = Math.hypot(...d);
    // An axis view shows a span's real length only when it lies parallel to the sheet
    // (to the printed precision); otherwise both lengths are printed.
    const parallel = !iso && formatMeters(length) === formatMeters(projected);
    canvas.dimension(
      worldToPixel(mapping, span.from),
      worldToPixel(mapping, span.to),
      iso || parallel
        ? `${label} ${formatMeters(length)}`
        : `${label} ${formatMeters(projected)} (3D ${formatMeters(length)})`,
      SHEET_COLORS.measure,
      -offset,
      text,
    );
    measured.push({ label, projected, length: Math.hypot(...d) });
  }
  return {
    grid,
    ...(extents === undefined ? {} : { extents }),
    ...(size === undefined ? {} : { size }),
    labels: { displaced: canvas.displaced, overlapping: [...canvas.overlapping] },
    drawn,
    contours,
    dimensions,
    measures: measured,
  };
}

function isSurfaceView(mode: RenderArgs['mode']): mode is AnalysisMode {
  return mode === 'zebra' || mode === 'curvature-gaussian' || mode === 'curvature-mean';
}

/**
 * The surface view of a render: one surface field over the exported state (exact on the
 * session's NURBS patches), shaded once for curvature or per camera for zebra stripes.
 */
function analysisOf(
  args: RenderArgs,
  payload: RenderPayload,
): { readonly state: Analysis; readonly facts: Record<string, unknown> } | Failure | undefined {
  const mode = args.mode;
  if (!isSurfaceView(mode)) return undefined;
  const surfaces = payload.drawing.surfaces.map((s) => s.surface);
  const field = surfaceField(
    payload.mesh,
    surfaces,
    payload.vertexDomain === undefined ? {} : { domain: payload.vertexDomain },
  );
  if (!field.ok)
    return fail(field.error.code, field.error.expected, field.error.hint, field.error.detail);
  const source = {
    vertices: field.value.positions.length / 3,
    exactVertices: field.value.exactVertices,
    surfaces: payload.drawing.surfaces.map((s) => s.name),
  };
  if (mode === 'zebra') {
    const zebra = args.zebra ?? {};
    const colored = (camera: PlacedCamera): ColoredTriangles | Failure => {
      const frame = viewFrame(camera.view);
      const stripes = zebraStripes(field.value, surfaces, {
        ...(camera.mapping === undefined
          ? { eye: camera.eye as [number, number, number] }
          : { direction: [...frame.toward] as [number, number, number] }),
        right: [...frame.right] as [number, number, number],
        up: [...frame.up] as [number, number, number],
        ...zebra,
      });
      return stripes.ok
        ? stripes.value
        : fail(
            stripes.error.code,
            stripes.error.expected,
            stripes.error.hint,
            stripes.error.detail,
          );
    };
    const probe = zebraStripes(field.value, surfaces, {
      direction: [0, 0, 1],
      right: [1, 0, 0],
      up: [0, 1, 0],
      ...zebra,
      refine: 0,
    });
    if (!probe.ok)
      return fail(probe.error.code, probe.error.expected, probe.error.hint, probe.error.detail);
    return {
      state: { colored, perCamera: true },
      facts: {
        kind: mode,
        ...source,
        width: zebra.width ?? 4,
        orientation: zebra.orientation ?? 0,
        refine: zebra.refine ?? 3,
      },
    };
  }
  const kind = mode === 'curvature-gaussian' ? 'gaussian' : 'mean';
  const shaded = curvatureShading(field.value, {
    kind,
    ...(args.curvature?.range === undefined ? {} : { range: args.curvature.range }),
  });
  if (!shaded.ok)
    return fail(shaded.error.code, shaded.error.expected, shaded.error.hint, shaded.error.detail);
  const values = kind === 'gaussian' ? field.value.gaussian : field.value.mean;
  let min = Infinity;
  let max = -Infinity;
  for (const v of values) {
    min = Math.min(min, v);
    max = Math.max(max, v);
  }
  return {
    state: { colored: () => shaded.value, perCamera: false },
    facts: {
      kind: mode,
      ...source,
      range: shaded.value.range,
      unit: kind === 'gaussian' ? '1/m^2' : '1/m',
      min,
      max,
      colors: { negative: 'blue', zero: 'white', positive: 'red' },
    },
  };
}

/** Curvature combs of every feature line of the session as one line overlay. */
function combsOf(
  args: RenderArgs,
  payload: RenderPayload,
):
  | { readonly overlay: Overlay; readonly facts: readonly Record<string, unknown>[] }
  | Failure
  | undefined {
  if (args.combs === undefined || args.combs === false) return undefined;
  const options = args.combs === true ? {} : args.combs;
  if (payload.drawing.featureLines.length === 0)
    return fail(
      'model-selection-empty',
      'the session declares feature lines (m.featureLine) to comb',
      'declare the styling lines with m.featureLine({ name, curve })',
    );
  const positions: number[] = [];
  const colors: number[] = [];
  const facts: Record<string, unknown>[] = [];
  for (const line of payload.drawing.featureLines) {
    const comb = curvatureComb(line.curve, options);
    if (!comb.ok)
      return fail(comb.error.code, comb.error.expected, comb.error.hint, {
        ...comb.error.detail,
        line: line.name,
      });
    positions.push(...comb.value.positions);
    colors.push(...comb.value.colors);
    facts.push({ name: line.name, maxCurvature: comb.value.maxCurvature, scale: comb.value.scale });
  }
  return { overlay: { topology: 'line-list', positions, colors }, facts };
}

function overlaysOf(report: CaptureReport, payload: RenderPayload): Record<string, Overlay> {
  const overlays: Record<string, Overlay> = Object.fromEntries(
    (report.overlays ?? []).map((overlay) => [
      overlay.kind.toLowerCase(),
      { topology: overlay.topology, positions: overlay.positions, colors: overlay.colors },
    ]),
  );
  const section = payload.section;
  if (section !== undefined) {
    const paint = (positions: readonly number[], color: readonly number[]) =>
      Array.from({ length: positions.length / 3 }, () => color).flat();
    overlays['section-cap'] = {
      topology: 'triangle-list',
      positions: section.cap,
      colors: paint(section.cap, SECTION_CAP),
    };
    const lines = [...section.hatch, ...section.outline];
    overlays['section-lines'] = {
      topology: 'line-list',
      positions: lines,
      colors: paint(lines, SECTION_LINE),
    };
  }
  return overlays;
}

async function publisher(projectRoot: string, prefix: string) {
  const runId = `${prefix}-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomUUID().slice(0, 8)}`;
  const runDir = toolRunDirectory(projectRoot, runId);
  await mkdir(runDir, { recursive: true });
  const artifacts: ArtifactRef[] = [];
  async function publish(name: string, png: Uint8Array) {
    const artifact = await publishPng(projectRoot, join(runDir, name), png);
    artifacts.push(artifact);
    return artifact.uri;
  }
  return {
    publish,
    result(value: Record<string, unknown>) {
      return {
        ok: true as const,
        value: relativeSources(value, projectRoot) as JsonValue,
        artifacts,
      };
    },
    async sheet(
      name: string,
      images: readonly Uint8Array[],
      width: number,
      height: number,
      output?: string,
      columns?: number,
    ) {
      const { layout, png } = compose(images, width, height, columns);
      const image = await publish(name, png);
      await copyOutput(projectRoot, output, png);
      return { info: { image, width: layout.width, height: layout.height }, tiles: layout.tiles };
    },
  };
}

function compose(images: readonly Uint8Array[], width: number, height: number, columns?: number) {
  const layout = sheetLayout(images.length, width, height, columns);
  const sheet = new Uint8Array(layout.width * layout.height * 4);
  for (let i = 0; i < sheet.length; i += 4) sheet.set([18, 19, 22, 255], i);
  for (const [index, image] of images.entries()) {
    const tile = layout.tiles[index] as (typeof layout.tiles)[number];
    for (let y = 0; y < height; y++)
      sheet.set(
        image.subarray(y * width * 4, (y + 1) * width * 4),
        ((tile.y + y) * layout.width + tile.x) * 4,
      );
  }
  return { layout, png: encodePng(layout.width, layout.height, sheet) };
}

async function copyOutput(projectRoot: string, output: string | undefined, png: Uint8Array) {
  if (output === undefined) return;
  const target = confineToRoot(projectRoot, output);
  if (target === undefined) return;
  await mkdir(resolve(target, '..'), { recursive: true });
  await writeFile(target, png);
}

async function capture(
  projectRoot: string,
  args: Record<string, unknown>,
  extra: Partial<CaptureRequest>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const request = captureRequest(projectRoot, args);
  if ('ok' in request) return request as Failure;
  if (
    args.output !== undefined &&
    (typeof args.output !== 'string' || confineToRoot(projectRoot, args.output) === undefined)
  )
    return fail(
      'tool-invalid-args',
      'output stays inside the project root',
      'pass a project-relative PNG path',
      { output: args.output as JsonValue },
    );
  const captured = await runCapture({ ...request, ...extra });
  signal?.throwIfAborted();
  if (!captured.ok)
    return fail(
      captured.error.code,
      captured.error.expected,
      captured.error.hint,
      captured.error.detail ?? null,
    );
  return { ok: true as const, value: captured.value, capturedAt: performance.now() };
}

/** Capture phases from the Worker plus the Renderer and publication time that followed. */
function renderTiming(captured: { value: CaptureReport; capturedAt: number }) {
  return {
    ...captured.value.timing,
    renderMs: Math.round((performance.now() - captured.capturedAt) * 10) / 10,
  };
}

function modelCameras(
  args: CommonArgs,
  views: readonly ModelRenderView[],
  bounds: Bounds,
  size: number,
): CameraSet {
  return {
    views,
    width: args.width ?? size,
    height: args.height ?? size,
    projection: args.projection ?? 'orthographic',
    bounds: args.frame ?? bounds,
    ...(args.scale === undefined ? {} : { scale: args.scale }),
  };
}

async function publishModelViews(
  out: Awaited<ReturnType<typeof publisher>>,
  args: RenderArgs,
  payload: RenderPayload,
  cameras: CameraSet,
  rendered: Extract<Awaited<ReturnType<typeof renderStates>>, { ok: true }>['value'],
) {
  const { views, width, height, projection } = cameras;
  const annotate = projection === 'orthographic' && args.annotate !== false;
  const images = rendered.images[0] as Uint8Array[];
  const facts = [];
  for (const [index, view] of views.entries()) {
    const image = images[index] as Uint8Array;
    const placement = rendered.cameras[index] as PlacedCamera;
    // The subject mask is taken before the sheet layer draws over the background.
    const free = rendered.free[0]?.[index];
    const annotation =
      annotate && placement.mapping !== undefined
        ? annotateView(
            image,
            rendered.background,
            placement.mapping,
            view,
            payload.bounds,
            payload.drawing,
            args.measure ?? [],
          )
        : undefined;
    facts.push({
      view: viewName(view),
      ...(typeof view === 'object' ? { direction: viewDirection(view) } : {}),
      image: await out.publish(
        `view-${viewName(view)}.png`,
        encodePng(width, height, free === undefined ? image : withSubjectAlpha(image, free)),
      ),
      coverage: rendered.coverage[0]?.[index],
      camera: {
        eye: placement.eye.map((n) => Math.round(n * 1e4) / 1e4),
        target: placement.target,
        // Pixel (px, py) of an orthographic view lies on the world line through
        // center + right * (px - width / 2) / pixelsPerMeter
        //        + up * (height / 2 - py) / pixelsPerMeter, along target - eye.
        ...(placement.mapping === undefined ? {} : { mapping: placement.mapping }),
      },
      ...(annotation === undefined ? {} : { annotation }),
    });
  }
  const sheet = await out.sheet('sheet.png', images, width, height, args.output);
  return { sheet, facts };
}

function captureModel(
  projectRoot: string,
  args: Record<string, unknown> & RenderArgs,
  signal: AbortSignal,
) {
  const overlays = args.overlays ?? [];
  return capture(
    projectRoot,
    args,
    {
      overlays,
      ...(overlays.includes('edges') && args.frame !== undefined
        ? { overlayBounds: args.frame }
        : {}),
      render: isSurfaceView(args.mode) ? 'surface' : true,
      ...(args.xray === undefined ? {} : { xray: args.xray }),
      ...(args.explode === undefined ? {} : { explode: args.explode }),
      ...(args.section === undefined ? {} : { section: args.section }),
    },
    signal,
  );
}

function modelDisplay(args: RenderArgs, report: CaptureReport, payload: RenderPayload) {
  const mode = args.mode ?? 'material';
  const analysis = analysisOf(args, payload);
  if (analysis !== undefined && 'ok' in analysis) return analysis;
  const combs = combsOf(args, payload);
  if (combs !== undefined && 'ok' in combs) return combs;
  const state: RenderState = {
    mesh: payload.mesh,
    mode: mode === 'wireframe' ? 'wireframe' : 'material',
    overlays: {
      ...overlaysOf(report, payload),
      ...(combs === undefined ? {} : { combs: combs.overlay }),
    },
    ...(analysis === undefined ? {} : { analysis: analysis.state }),
  };
  return { mode, state, analysis, combs };
}

function capturedModelFacts(
  report: CaptureReport,
  payload: RenderPayload,
  slots: readonly string[],
) {
  const session = report.sessions[payload.session];
  return {
    ...(report.selected === undefined ? {} : { selected: report.selected }),
    overlays: (report.overlays ?? []).map((overlay) => ({
      kind: overlay.kind,
      legend: overlay.legend,
    })),
    mesh: {
      faces: payload.faces,
      triangles: payload.triangles,
      gpuVertices: payload.gpuVertices,
      bounds: payload.bounds,
      materialSlots: slots,
      uvProjected: payload.uvProjected,
    },
    drawing: {
      drawings: payload.drawing.drawings.map((d) => ({
        name: d.name,
        sources: d.sources,
        views: d.views,
        dimensions: d.dimensions,
        curves: d.curves.map((c) => ({
          id: c.id,
          view: c.view,
          role: c.role,
          points: c.points.length,
        })),
      })),
      contours: payload.drawing.contours.map((c) => ({
        id: c.id,
        view: c.view,
        kind: c.kind,
        points: c.points.length,
        deviation: c.deviation,
        tolerance: c.tolerance,
        bounds: c.bounds,
      })),
    },
    ...(payload.explode === undefined ? {} : { explode: payload.explode }),
    ...(payload.section === undefined
      ? {}
      : {
          section: {
            point: payload.section.point,
            normal: payload.section.normal,
            area: payload.section.area,
            spacing: payload.section.spacing,
            capTriangles: payload.section.cap.length / 9,
            hatchLines: payload.section.hatch.length / 6,
          },
        }),
    ...(payload.xray === undefined ? {} : { xray: payload.xray }),
    ...(session === undefined
      ? {}
      : { output: session.output ?? null, checkpoints: session.checkpoints }),
    ...(report.pose === undefined ? {} : { pose: report.pose }),
  };
}

export async function renderModel(
  projectRoot: string,
  rawArgs: unknown,
  context: ToolExecutionContext,
) {
  const args = rawArgs as Record<string, unknown> & RenderArgs;
  const views = args.views ?? DEFAULT_VIEWS;
  const malformed = checkViews(views);
  if (malformed !== undefined) return malformed;
  const captured = await captureModel(projectRoot, args, context.signal);
  if (!captured.ok) return captured;
  const report = captured.value;
  const payload = report.render;
  if (payload === undefined)
    return fail(
      'model-capture-failed',
      'the capture returns a render payload',
      'inspect the capture',
    );
  const slots = payload.mesh.materialSlots.map((slot) => slot.slotName);
  const plan = planMaterials(slots, args.materials === 'auto' ? report.materials : undefined);
  if ('ok' in plan) return plan;
  const gpu = await modelRenderGpu(projectRoot);
  if (!gpu.ok) return gpu;
  const display = modelDisplay(args, report, payload);
  if ('ok' in display) return display;
  const { mode, state, analysis, combs } = display;
  const cameras = modelCameras(args, views, payload.bounds, 512);
  const rendered = await renderStates(
    gpu.value,
    [state],
    cameras,
    context.signal,
    plan,
    args.alpha === true,
  );
  if (!rendered.ok) return rendered;
  const out = await publisher(projectRoot, 'model-render');
  const { sheet, facts } = await publishModelViews(out, args, payload, cameras, rendered.value);
  return out.result({
    source: args.source,
    values: args.values ?? {},
    session: payload.session,
    ...(payload.checkpoint === undefined ? {} : { checkpoint: payload.checkpoint }),
    ...(args.step === undefined ? {} : { step: args.step }),
    mode,
    projection: cameras.projection,
    materialBinding: rendered.value.materialBinding,
    renderer: rendered.value.renderer,
    ...(analysis === undefined ? {} : { analysis: analysis.facts }),
    ...(combs === undefined ? {} : { combs: combs.facts }),
    ...capturedModelFacts(report, payload, slots),
    frame: rendered.value.frame,
    timing: renderTiming(captured),
    sheet: sheet.info,
    views: facts.map((fact, index) => ({ ...fact, tile: sheet.tiles[index] })),
  });
}

export async function replayModel(
  projectRoot: string,
  rawArgs: unknown,
  context: ToolExecutionContext,
) {
  const args = rawArgs as Record<string, unknown> & ReplayArgs;
  const view = args.view ?? 'iso';
  const malformed = checkViews([view]);
  if (malformed !== undefined) return malformed;
  const captured = await capture(
    projectRoot,
    args,
    { replay: args.steps ?? 'all' },
    context.signal,
  );
  if (!captured.ok) return captured;
  const replay = captured.value.replay;
  if (replay === undefined || replay.frames.length === 0)
    return fail(
      'model-selection-empty',
      'the session has steps with geometry',
      'inspect model.history',
    );
  const union = replay.frames.reduce<number[]>(
    (acc, frame) =>
      [0, 1, 2, 3, 4, 5].map((k) =>
        (k < 3 ? Math.min : Math.max)(acc[k] as number, frame.bounds[k] as number),
      ),
    [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity],
  ) as unknown as Bounds;
  const gpu = await modelRenderGpu(projectRoot);
  if (!gpu.ok) return gpu;
  const cameras = modelCameras(args, [view], union, 320);
  const { width, height, projection } = cameras;
  const rendered = await renderStates(
    gpu.value,
    replay.frames.map((frame) => ({ mesh: frame.mesh, mode: 'material', overlays: {} })),
    cameras,
    context.signal,
  );
  if (!rendered.ok) return rendered;
  const out = await publisher(projectRoot, 'model-replay');
  const text = width >= 480 ? 2 : 1;
  const frames = [];
  const images: Uint8Array[] = [];
  for (const [index, frame] of replay.frames.entries()) {
    const image = rendered.value.images[index]?.[0] as Uint8Array;
    const canvas = new SheetCanvas(width, height, image);
    const caption = `${index + 1}/${replay.frames.length} #${frame.opIndex} ${frame.op}${frame.label === undefined ? '' : ` ${frame.label}`}`;
    canvas.text(
      caption.slice(0, Math.floor((width - 12) / (6 * text))),
      6 * text,
      6 * text,
      SHEET_COLORS.text,
      text,
      [0.08, 0.09, 0.11, 0.8],
    );
    images.push(image);
    frames.push({
      opIndex: frame.opIndex,
      op: frame.op,
      ...(frame.label === undefined ? {} : { label: frame.label }),
      ...(frame.source === undefined ? {} : { source: frame.source }),
      faces: frame.faces,
      triangles: frame.triangles,
      bounds: frame.bounds,
      coverage: rendered.value.coverage[index]?.[0],
      image: await out.publish(
        `step-${String(frame.opIndex).padStart(3, '0')}.png`,
        encodePng(width, height, image),
      ),
    });
  }
  const sheet = await out.sheet(
    'strip.png',
    images,
    width,
    height,
    args.output,
    Math.min(images.length, Math.max(1, Math.round(Math.sqrt(images.length * 1.6)))),
  );
  return out.result({
    source: args.source,
    values: args.values ?? {},
    session: replay.session,
    operations: replay.operations,
    stepsTruncated: replay.stepsTruncated,
    view,
    projection,
    frame: rendered.value.frame,
    timing: renderTiming(captured),
    sheet: sheet.info,
    frames: frames.map((frame, index) => ({ ...frame, tile: sheet.tiles[index] })),
  });
}
