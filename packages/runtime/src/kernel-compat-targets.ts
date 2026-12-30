import type { RenderPublicationTargetOwner } from './publication/record';
// GPU-backed RenderTarget registry, offscreen Camera target execution, target readbacks,
// and pre-tonemap linear-HDR framebuffer snapshots for `createKernelCompatRenderer`.

import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import {
  ANTIALIAS_INHERIT,
  ANTIALIAS_NONE,
  ANTIALIAS_TAA,
  ANTIALIAS_TEMPORAL_UPSCALER,
  Camera,
  CameraView,
  type CameraViewInspection,
  DynamicResolution,
  type FramebufferSnapshotData,
  type FramebufferSnapshotFailedDetail,
  type FramebufferSnapshotRegion,
  type FramebufferSnapshotRequest,
  type FramebufferSnapshotTicket,
  MeshRenderer,
  type RenderError,
  type RenderTarget,
  type RenderTargetDescriptor,
  type RenderTargetReadbackData,
  type RenderTargetReadbackRequest,
  type RenderTargetReadbackTicket,
  type RenderTargetTextureSource,
  type RenderTargetTextureSourceOptions,
  resolveCameraAntialias,
  ScreenSpaceReflection,
} from '@forgeax/engine-render';
import { cameraViewExtent } from '@forgeax/engine-render/internal/host-contract';
import type { KernelRenderHost, KernelRenderWorldOptions } from '@forgeax/engine-render/kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import { type AssetHandle, err, type MaterialAsset, ok, type Result } from '@forgeax/engine-types';

type OwnedTextureId = Extract<
  ReturnType<KernelRenderHost['createOwnedTexture']>,
  { readonly ok: true }
>['value'];
type KernelDisplayCameraView = NonNullable<KernelRenderWorldOptions['displayCameraViews']>[number];

// COPY_SRC (0x01) | COPY_DST (0x02) | TEXTURE_BINDING (0x04) | RENDER_ATTACHMENT (0x10)
const GPU_RT_USAGE = 0x01 | 0x02 | 0x04 | 0x10;

interface BackingTargetEntry {
  readonly id: number;
  readonly key: string;
  descriptor: RenderTargetDescriptor;
  pendingDescriptor?: RenderTargetDescriptor | undefined;
  textureId: OwnedTextureId;
}

interface ArmedReadbackEntry {
  readonly ticket: RenderTargetReadbackTicket;
  readonly target: RenderTarget;
  readonly mipLevel: number;
  readonly layer: number;
}

interface SubmittedReadbackEntry {
  readonly ticket: RenderTargetReadbackTicket;
  readonly frameId: number;
  readonly deviceGeneration: number;
  readonly kernelTicketId: number;
  readonly mipLevel: number;
  readonly layer: number;
  readonly format: GPUTextureFormat;
  readonly width: number;
  readonly height: number;
}

interface ArmedSnapshotEntry {
  readonly ticket: FramebufferSnapshotTicket;
  readonly target: RenderTarget;
  readonly region: FramebufferSnapshotRegion;
  readonly destination: { readonly x: number; readonly y: number };
  readonly camera: number | undefined;
}

interface SubmittedSnapshotEntry {
  readonly ticket: FramebufferSnapshotTicket;
  readonly frameId: number;
  readonly deviceGeneration: number;
  readonly camera: number | undefined;
  readonly region: FramebufferSnapshotRegion;
  readonly destination: { readonly x: number; readonly y: number };
  readonly sourceExtent: { readonly width: number; readonly height: number };
  readonly error?: RenderError | undefined;
}

export interface OffscreenTargetCameraPass {
  readonly cameraEntity: EntityHandle;
  readonly target: RenderTarget;
  readonly textureId: OwnedTextureId;
  readonly width: number;
  readonly height: number;
  readonly format: GPUTextureFormat;
  readonly layer: number;
  readonly readbackTicketId?: number | undefined;
  readonly excludedEntities?: ReadonlySet<EntityHandle> | undefined;
  markRendered(viewPasses?: readonly string[]): void;
}

export interface CameraViewSnapshotPass {
  readonly cameraEntity: EntityHandle;
  readonly width: number;
  readonly height: number;
  readonly snapshotCopies: readonly {
    readonly dstTextureId: OwnedTextureId;
    readonly srcX: number;
    readonly srcY: number;
    readonly dstX: number;
    readonly dstY: number;
    readonly width: number;
    readonly height: number;
  }[];
}

export interface CompatCameraViewInspection {
  readonly entityKey: number;
  readonly width: number;
  readonly height: number;
  readonly viewport: readonly [number, number, number, number];
  readonly order: number;
}

export interface PreparedDisplayCameraView extends KernelDisplayCameraView {
  readonly cameraEntity: EntityHandle;
  readonly cameraPosition: readonly [number, number, number];
  readonly needsRender: boolean;
  markRendered(viewPasses?: readonly string[]): void;
}

export interface PreparedDisplayViews {
  readonly directCamera?: EntityHandle;
  readonly views: readonly PreparedDisplayCameraView[];
}

interface DisplayViewScratch {
  readonly textureId: OwnedTextureId;
  readonly width: number;
  readonly height: number;
  readonly format: GPUTextureFormat;
  renderedFrame: number | undefined;
}

interface CameraViewRuntimeRecord {
  renderedFrames: number;
  temporalFrameIndex: number;
  lastRenderedFrameId: number | undefined;
  lastHistoryVersion: number | undefined;
  lastWidth: number;
  lastHeight: number;
  temporalStatus: 'off' | 'first-frame' | 'stable' | 'reset';
  resetReason: string | undefined;
  drsScale: number;
  frustumTotal: number;
  frustumCulled: number;
  lastPasses: readonly string[] | undefined;
}

export interface PreparedCompatTargetFrame {
  readonly offscreenPasses: readonly OffscreenTargetCameraPass[];
  readonly cameraViewSnapshotPasses: readonly CameraViewSnapshotPass[];
  readonly snapshotCopies: readonly {
    readonly dstTextureId: OwnedTextureId;
    readonly srcX: number;
    readonly srcY: number;
    readonly dstX: number;
    readonly dstY: number;
    readonly width: number;
    readonly height: number;
  }[];
  readonly extraReadbacks: readonly {
    readonly textureId: OwnedTextureId;
    readonly ticketId: number;
    readonly format: GPUTextureFormat;
    readonly mipLevel: number;
    readonly arrayLayer: number;
  }[];
  commit(frameId: number, deviceGeneration: number): void;
}

// No offscreen camera can resolve without a backing target. Keep the display-only plan
// immutable and independent of the World, frame number, and canvas size.
const EMPTY_CAMERA_VIEWS: readonly CameraViewInspection[] = Object.freeze([]);
const CAMERA_VIEW_QUERY = Object.freeze({ with: Object.freeze([Camera, CameraView] as const) });

const EMPTY_TARGET_FRAME: PreparedCompatTargetFrame = Object.freeze({
  offscreenPasses: Object.freeze([]),
  cameraViewSnapshotPasses: Object.freeze([]),
  snapshotCopies: Object.freeze([]),
  extraReadbacks: Object.freeze([]),
  commit() {},
});

function isDirectFullRateCameraView(read: World[typeof worldRead], camera: EntityHandle): boolean {
  return (
    read.getFieldValue(camera, CameraView, 'resolutionScale') === 1 &&
    read.getFieldValue(camera, CameraView, 'maxRenderShortSide') === 0 &&
    read.getFieldValue(camera, CameraView, 'updateInterval') === 1
  );
}

function createLiveEntityMatcher(
  views: readonly CompatCameraViewInspection[],
): (key: number) => boolean {
  if (views.length <= 4) {
    return (key) => {
      for (let i = 0; i < views.length; i++) {
        if ((views[i] as CompatCameraViewInspection).entityKey === key) return true;
      }
      return false;
    };
  }
  const live = new Set<number>();
  for (let i = 0; i < views.length; i++) {
    live.add((views[i] as CompatCameraViewInspection).entityKey);
  }
  return (key) => live.has(key);
}

function createOffscreenEntityMatcher(
  offscreen: readonly { readonly cameraEntity: EntityHandle }[] | undefined,
): (key: number) => boolean {
  if (offscreen === undefined || offscreen.length === 0) return () => false;
  if (offscreen.length <= 4) {
    return (key) => {
      for (let i = 0; i < offscreen.length; i++) {
        if (Number(offscreen[i]?.cameraEntity) === key) return true;
      }
      return false;
    };
  }
  const active = new Set<number>();
  for (let i = 0; i < offscreen.length; i++) {
    active.add(Number(offscreen[i]?.cameraEntity));
  }
  return (key) => active.has(key);
}

const EMPTY_PASSES: readonly string[] = Object.freeze([]);
const EMPTY_DISPLAY_VIEWS: readonly PreparedDisplayCameraView[] = Object.freeze([]);
const EMPTY_PREPARED_NO_VIEWS: PreparedDisplayViews = Object.freeze({ views: EMPTY_DISPLAY_VIEWS });
const UNIT_VIEWPORT: readonly [number, number, number, number] = Object.freeze([0, 0, 1, 1]);
const ZERO_VISIBILITY_FROZEN = Object.freeze({ explicitlyHidden: 0 });

function readCameraViewRenderExtent(
  read: World[typeof worldRead],
  entity: EntityHandle,
  canvasWidth: number,
  canvasHeight: number,
  vp0: number,
  vp1: number,
  vp2: number,
  vp3: number,
): { readonly width: number; readonly height: number } {
  const width = Math.max(1, canvasWidth);
  const height = Math.max(1, canvasHeight);
  const resolutionScale = read.getFieldValue(entity, CameraView, 'resolutionScale') ?? 1;
  const maxRenderShortSide = read.getFieldValue(entity, CameraView, 'maxRenderShortSide') ?? 0;
  const updateInterval = read.getFieldValue(entity, CameraView, 'updateInterval') ?? 1;
  const validVp =
    Number.isFinite(vp0) &&
    Number.isFinite(vp1) &&
    Number.isFinite(vp2) &&
    Number.isFinite(vp3) &&
    vp0 >= 0 &&
    vp1 >= 0 &&
    vp2 > 0 &&
    vp3 > 0 &&
    vp0 + vp2 <= 1.000001 &&
    vp1 + vp3 <= 1.000001;
  const validScale =
    Number.isFinite(resolutionScale) && resolutionScale > 0 && resolutionScale <= 1;
  const validInterval = Number.isInteger(updateInterval) && updateInterval >= 1;
  if (validVp && validScale && validInterval) {
    const left = Math.min(width - 1, Math.round(vp0 * width));
    const top = Math.min(height - 1, Math.round(vp1 * height));
    const viewportWidth = Math.min(
      width - left,
      Math.max(1, Math.round((vp0 + vp2) * width) - left),
    );
    const viewportHeight = Math.min(
      height - top,
      Math.max(1, Math.round((vp1 + vp3) * height) - top),
    );
    const scale = Math.min(
      resolutionScale,
      maxRenderShortSide === 0 ? 1 : maxRenderShortSide / Math.min(viewportWidth, viewportHeight),
    );
    return {
      width: Math.max(1, Math.round(viewportWidth * scale)),
      height: Math.max(1, Math.round(viewportHeight * scale)),
    };
  }
  return {
    width: Math.max(1, Math.round(canvasWidth * vp2)),
    height: Math.max(1, Math.round(canvasHeight * vp3)),
  };
}

export function inspectWorldCameraViews(
  world: World | undefined,
  canvasWidth: number,
  canvasHeight: number,
): readonly CompatCameraViewInspection[] {
  if (world === undefined) return [];
  const q = world.query({ with: [Camera, CameraView] });
  if (!q.ok) return [];
  const views: CompatCameraViewInspection[] = [];
  const read = world[worldRead];
  q.value.forEach(({ entity }) => {
    if (read.getFieldValue(entity, Camera, 'target')) return;
    if (!read.getFieldValue(entity, CameraView, 'enabled')) return;
    const vp0 = read.getArrayElement(entity, CameraView, 'viewport', 0) ?? 0;
    const vp1 = read.getArrayElement(entity, CameraView, 'viewport', 1) ?? 0;
    const vp2 = read.getArrayElement(entity, CameraView, 'viewport', 2) ?? 1;
    const vp3 = read.getArrayElement(entity, CameraView, 'viewport', 3) ?? 1;
    const ext = readCameraViewRenderExtent(
      read,
      entity,
      canvasWidth,
      canvasHeight,
      vp0,
      vp1,
      vp2,
      vp3,
    );
    views.push({
      entityKey: Number(entity),
      width: ext.width,
      height: ext.height,
      viewport: [vp0, vp1, vp2, vp3],
      order: read.getFieldValue(entity, CameraView, 'order') ?? 0,
    });
  });
  if (views.length > 1) {
    views.sort((a, b) => a.order - b.order || a.entityKey - b.entityKey);
  }
  return views;
}

function makeTargetError(message: string, code: string): RenderError {
  const error = new Error(message) as Error & { code: string; expected: string; hint: string };
  error.code = code;
  error.expected = message;
  error.hint = message;
  return error as unknown as RenderError;
}

function makeSnapshotFailedError(detail: FramebufferSnapshotFailedDetail): RenderError {
  const error = new Error(`framebuffer-snapshot-failed: ${detail.reason}`) as Error & {
    code: 'framebuffer-snapshot-failed';
    detail: FramebufferSnapshotFailedDetail;
    expected: string;
    hint: string;
  };
  error.code = 'framebuffer-snapshot-failed';
  error.detail = detail;
  error.expected = detail.reason;
  error.hint = detail.reason;
  return error as unknown as RenderError;
}

function resolveMipLevelCount(desc: RenderTargetDescriptor): number {
  const raw = desc.mipLevels;
  if (raw === 'full') {
    return Math.floor(Math.log2(Math.max(1, desc.width, desc.height))) + 1;
  }
  return typeof raw === 'number' && Number.isFinite(raw) ? Math.max(1, raw | 0) : 1;
}

function bytesPerPixelForFormat(format: string): number {
  if (format === 'rgba16float') return 8;
  if (format === 'rgba32float') return 16;
  if (format === 'rg8unorm') return 2;
  if (format === 'r8unorm') return 1;
  return 4;
}

function targetLayerCount(desc: RenderTargetDescriptor): number {
  if (desc.shape === 'cube') return 6;
  if ('depthOrArrayLayers' in desc && typeof desc.depthOrArrayLayers === 'number') {
    return Math.max(1, desc.depthOrArrayLayers | 0);
  }
  return 1;
}

function allocateTargetGpuTexture(
  host: KernelRenderHost,
  desc: RenderTargetDescriptor,
  label: string,
): Result<OwnedTextureId, RenderError> {
  const arrayLayerCount = targetLayerCount(desc);
  const res = host.createOwnedTexture({
    width: Math.max(1, desc.width | 0),
    height: Math.max(1, desc.height | 0),
    arrayLayerCount,
    ...(desc.shape === '3d' ? { dimension: '3d' as const } : {}),
    mipLevelCount: resolveMipLevelCount(desc),
    format: desc.format as GPUTextureFormat,
    usage: GPU_RT_USAGE,
    label,
  });
  if (!res.ok) return err(makeTargetError(res.error.message, 'render-target-allocation-failed'));
  return ok(res.value);
}

function isValidNonNegInt(n: number): boolean {
  return Number.isInteger(n) && n >= 0;
}

function isValidSnapshotGeometry(
  r: FramebufferSnapshotRequest['region'],
  dx: number,
  dy: number,
): boolean {
  return (
    isValidNonNegInt(r.x) &&
    isValidNonNegInt(r.y) &&
    Number.isInteger(r.width) &&
    r.width >= 1 &&
    Number.isInteger(r.height) &&
    r.height >= 1 &&
    isValidNonNegInt(dx) &&
    isValidNonNegInt(dy)
  );
}

function isCompatibleSnapshotTarget(d: RenderTargetDescriptor): boolean {
  return (
    d.shape === '2d' &&
    d.format === 'rgba16float' &&
    (d.sampleCount ?? 1) === 1 &&
    (d.mipLevels ?? 1) === 1 &&
    d.sampled === true
  );
}

function validateSnapshotRequest(
  entry: BackingTargetEntry | undefined,
  request: FramebufferSnapshotRequest,
): RenderError | undefined {
  const r = request.region;
  const dx = request.destination?.x ?? 0;
  const dy = request.destination?.y ?? 0;
  if (!isValidSnapshotGeometry(r, dx, dy)) {
    return makeSnapshotFailedError({
      reason: 'request-invalid',
      expected: 'non-negative integer region/destination with width and height >= 1',
      actual: request,
    });
  }
  if (entry === undefined) {
    return makeSnapshotFailedError({
      reason: 'target-incompatible',
      expected: 'live 2d rgba16float RenderTarget',
      actual: null,
    });
  }
  const d = entry.descriptor;
  if (!isCompatibleSnapshotTarget(d)) {
    return makeSnapshotFailedError({
      reason: 'target-incompatible',
      expected: '2d rgba16float RenderTarget with sampleCount=1, mipLevels=1, sampled=true',
      actual: d,
    });
  }
  if (dx + r.width > d.width || dy + r.height > d.height) {
    return makeSnapshotFailedError({
      reason: 'destination-out-of-bounds',
      expected: `destination + region within ${d.width}x${d.height}`,
      actual: {
        destination: { x: dx, y: dy },
        region: r,
        target: { width: d.width, height: d.height },
      },
    });
  }
  return undefined;
}

function renderTargetSourceMapKey(src: unknown): string | undefined {
  if (src === null || src === undefined || typeof src !== 'object') return undefined;
  const s = src as { readonly owner?: unknown; readonly id?: unknown };
  if (typeof s.owner !== 'string' || typeof s.id !== 'number') return undefined;
  return `${s.owner}:${s.id}`;
}

function materialReferencesTarget(
  asset: MaterialAsset | undefined,
  target: RenderTarget,
  sourceKeyToTarget: ReadonlyMap<string, RenderTarget>,
): boolean {
  if (asset === undefined || asset.kind !== 'material' || asset.values === undefined) return false;
  for (const val of Object.values(asset.values)) {
    if (val === null || val === undefined || typeof val !== 'object') continue;
    const src = 'source' in val ? (val as { readonly source?: unknown }).source : val;
    const key = renderTargetSourceMapKey(src);
    if (key !== undefined && sourceKeyToTarget.get(key) === target) return true;
  }
  return false;
}

function readWorldMaterialAsset(world: World, handle: AssetHandle): MaterialAsset | undefined {
  const reg = world.assets as
    | {
        snapshot?(h: AssetHandle):
          | {
              readonly ok: true;
              readonly value: {
                read<T>(
                  id: number,
                ): { readonly ok: true; readonly value: T } | { readonly ok: false };
                dispose(): void;
              };
            }
          | { readonly ok: false };
      }
    | undefined;
  if (reg?.snapshot === undefined) return undefined;
  const snapRes = reg.snapshot(handle);
  if (!snapRes.ok) return undefined;
  try {
    const readRes = snapRes.value.read<MaterialAsset>(Number(handle));
    return readRes.ok ? readRes.value : undefined;
  } finally {
    snapRes.value.dispose();
  }
}

function collectFeedbackExcludedEntities(
  world: World,
  target: RenderTarget,
  sourceKeyToTarget: ReadonlyMap<string, RenderTarget>,
): ReadonlySet<EntityHandle> | undefined {
  const q = world.query({ read: [MeshRenderer] });
  if (!q.ok) return undefined;
  const matCache = new Map<number, boolean>();
  let excluded: Set<EntityHandle> | undefined;
  q.value.forEach((row) => {
    const mats = row.get(MeshRenderer).materials;
    for (let i = 0; i < mats.length; i++) {
      const handle = mats[i];
      if (handle === undefined) continue;
      const key = Number(handle);
      let hits = matCache.get(key);
      if (hits === undefined) {
        hits = materialReferencesTarget(
          readWorldMaterialAsset(world, handle),
          target,
          sourceKeyToTarget,
        );
        matCache.set(key, hits);
      }
      if (hits) {
        excluded ??= new Set<EntityHandle>();
        excluded.add(row.entity);
        break;
      }
    }
  });
  return excluded;
}

function findWorldOffscreenTargetCameras(
  world: World,
  entries: ReadonlyMap<RenderTarget, BackingTargetEntry>,
): readonly {
  readonly cameraEntity: EntityHandle;
  readonly target: RenderTarget;
  readonly entry: BackingTargetEntry;
  readonly layer: number;
  readonly order: number;
  readonly updateInterval: number;
}[] {
  const out: {
    readonly cameraEntity: EntityHandle;
    readonly target: RenderTarget;
    readonly entry: BackingTargetEntry;
    readonly layer: number;
    readonly order: number;
    readonly updateInterval: number;
  }[] = [];
  if (entries.size === 0) return out;
  const q = world.query({ read: [Camera], optional: [CameraView] });
  if (!q.ok) return out;
  const read = world[worldRead];
  q.value.forEach((row) => {
    const handle = read.getFieldValue(row.entity, Camera, 'target');
    if (!handle) return;
    const cv = row.get(CameraView);
    if (cv !== undefined && !cv.enabled) return;
    const refRes = world.sharedRefs.resolve<'RenderTarget', RenderTarget>(handle as never);
    if (!refRes.ok) return;
    const target = refRes.value;
    const entry = entries.get(target);
    if (entry === undefined) return;
    out.push({
      cameraEntity: row.entity,
      target,
      entry,
      layer: Math.max(0, (read.getFieldValue(row.entity, Camera, 'targetLayer') ?? 0) | 0),
      order: cv?.order ?? 0,
      updateInterval: Math.max(1, cv?.updateInterval ?? 1),
    });
  });
  out.sort((a, b) => a.order - b.order || Number(a.cameraEntity) - Number(b.cameraEntity));
  return out;
}

/**
 * Manages GPU-backed RenderTargets, offscreen Camera target passes, target readback tickets,
 * and pre-tonemap linear-HDR framebuffer snapshots for `createKernelCompatRenderer`.
 */
export class KernelCompatTargetRegistry {
  private readonly entries = new Map<RenderTarget, BackingTargetEntry>();
  private readonly publishedTargets = new Map<
    number,
    { token: RenderTarget; localTarget: RenderTarget; descriptor: RenderTargetDescriptor }
  >();
  private readonly publishedTokenToLocal = new Map<RenderTarget, RenderTarget>();
  private readonly publishedTargetSources = new Map<
    string,
    { readonly localTarget: RenderTarget; readonly localSource: RenderTargetTextureSource }
  >();
  private readonly sourceKeyToTarget = new Map<string, RenderTarget>();
  private readonly armedReadbacks: ArmedReadbackEntry[] = [];
  private readonly submittedReadbacks = new Map<
    RenderTargetReadbackTicket,
    SubmittedReadbackEntry
  >();
  private readonly armedSnapshots: ArmedSnapshotEntry[] = [];
  private readonly submittedSnapshots = new Map<
    FramebufferSnapshotTicket,
    SubmittedSnapshotEntry
  >();
  private viewScratch:
    | {
        readonly textureId: OwnedTextureId;
        readonly width: number;
        readonly height: number;
        readonly format: GPUTextureFormat;
      }
    | undefined;
  private readonly displayScratch = new Map<number, DisplayViewScratch>();
  private readonly viewRuntimeRecords = new Map<number, CameraViewRuntimeRecord>();
  private retiringTemporalBytes = 0;
  private displayWorld: World | undefined;
  private nextTargetId = 1;
  private host: KernelRenderHost;

  constructor(
    private readonly owner: RenderPublicationTargetOwner,
    host: KernelRenderHost,
  ) {
    this.host = host;
    this.bindHostResolver();
  }

  private bindHostResolver(): void {
    this.host.setRenderTargetTextureResolver((target) => {
      const resolved =
        this.publishedTokenToLocal.get(target as RenderTarget) ?? (target as RenderTarget);
      return this.entries.get(resolved)?.key;
    });
  }

  rebindHost(nextHost: KernelRenderHost): void {
    this.host = nextHost;
    this.bindHostResolver();
    for (const [target, entry] of this.entries) {
      const alloc = allocateTargetGpuTexture(this.host, entry.descriptor, entry.key);
      if (alloc.ok) {
        entry.textureId = alloc.value;
        this.host.registerExternalTexture(entry.key, entry.textureId as never);
      } else {
        this.entries.delete(target);
      }
    }
    this.armedReadbacks.length = 0;
    this.armedSnapshots.length = 0;
    this.viewScratch = undefined;
    this.displayScratch.clear();
    this.viewRuntimeRecords.clear();
    this.retiringTemporalBytes = 0;
    this.displayWorld = undefined;
  }

  private computeViewFrustumCounts(
    world: World,
    cameraEntity: EntityHandle,
    viewWidth: number,
    viewHeight: number,
  ): { readonly total: number; readonly culled: number } {
    if (!world.hasComponent(cameraEntity, Camera)) return { total: 0, culled: 0 };
    const read = world[worldRead];
    const hasCamGt = world.hasComponent(cameraEntity, GlobalTransform);
    const hasCamT = !hasCamGt && world.hasComponent(cameraEntity, Transform);
    const camX = hasCamGt
      ? (read.getArrayElement(cameraEntity, GlobalTransform, 'world', 12) ?? 0)
      : hasCamT
        ? (read.getArrayElement(cameraEntity, Transform, 'pos', 0) ?? 0)
        : 0;
    const camY = hasCamGt
      ? (read.getArrayElement(cameraEntity, GlobalTransform, 'world', 13) ?? 0)
      : hasCamT
        ? (read.getArrayElement(cameraEntity, Transform, 'pos', 1) ?? 0)
        : 0;
    const camZ = hasCamGt
      ? (read.getArrayElement(cameraEntity, GlobalTransform, 'world', 14) ?? 0)
      : hasCamT
        ? (read.getArrayElement(cameraEntity, Transform, 'pos', 2) ?? 0)
        : 0;
    // Camera world basis vectors (right, up, back) normalized
    let rx = 1,
      ry = 0,
      rz = 0,
      ux = 0,
      uy = 1,
      uz = 0,
      bx = 0,
      by = 0,
      bz = 1;
    if (hasCamGt) {
      const m0 = read.getArrayElement(cameraEntity, GlobalTransform, 'world', 0) ?? 1;
      const m1 = read.getArrayElement(cameraEntity, GlobalTransform, 'world', 1) ?? 0;
      const m2 = read.getArrayElement(cameraEntity, GlobalTransform, 'world', 2) ?? 0;
      const m4 = read.getArrayElement(cameraEntity, GlobalTransform, 'world', 4) ?? 0;
      const m5 = read.getArrayElement(cameraEntity, GlobalTransform, 'world', 5) ?? 1;
      const m6 = read.getArrayElement(cameraEntity, GlobalTransform, 'world', 6) ?? 0;
      const m8 = read.getArrayElement(cameraEntity, GlobalTransform, 'world', 8) ?? 0;
      const m9 = read.getArrayElement(cameraEntity, GlobalTransform, 'world', 9) ?? 0;
      const m10 = read.getArrayElement(cameraEntity, GlobalTransform, 'world', 10) ?? 1;
      const rl = Math.hypot(m0, m1, m2) || 1;
      const ul = Math.hypot(m4, m5, m6) || 1;
      const bl = Math.hypot(m8, m9, m10) || 1;
      rx = m0 / rl;
      ry = m1 / rl;
      rz = m2 / rl;
      ux = m4 / ul;
      uy = m5 / ul;
      uz = m6 / ul;
      bx = m8 / bl;
      by = m9 / bl;
      bz = m10 / bl;
    } else if (hasCamT) {
      const qx = read.getArrayElement(cameraEntity, Transform, 'quat', 0) ?? 0;
      const qy = read.getArrayElement(cameraEntity, Transform, 'quat', 1) ?? 0;
      const qz = read.getArrayElement(cameraEntity, Transform, 'quat', 2) ?? 0;
      const qw = read.getArrayElement(cameraEntity, Transform, 'quat', 3) ?? 1;
      rx = 1 - 2 * (qy * qy + qz * qz);
      ry = 2 * (qx * qy + qw * qz);
      rz = 2 * (qx * qz - qw * qy);
      ux = 2 * (qx * qy - qw * qz);
      uy = 1 - 2 * (qx * qx + qz * qz);
      uz = 2 * (qy * qz + qw * qx);
      bx = 2 * (qx * qz + qw * qy);
      by = 2 * (qy * qz - qw * qx);
      bz = 1 - 2 * (qx * qx + qy * qy);
    }
    const isOrtho = read.getFieldValue(cameraEntity, Camera, 'projection') === 1;
    const autoAspect = read.getFieldValue(cameraEntity, Camera, 'autoAspect') !== 0;
    const rawAspect = read.getFieldValue(cameraEntity, Camera, 'aspect') ?? 0;
    const effectiveAspect =
      autoAspect && viewWidth > 0 && viewHeight > 0
        ? viewWidth / viewHeight
        : rawAspect > 0
          ? rawAspect
          : 1;
    const fov = read.getFieldValue(cameraEntity, Camera, 'fov') || Math.PI / 3;
    const tanHalfFovY = Math.tan(Math.max(0.01, Math.min(Math.PI - 0.01, fov)) * 0.5);
    const tanHalfFovX = tanHalfFovY * effectiveAspect;
    const halfWFactor = Math.hypot(1, tanHalfFovX);
    const halfHFactor = Math.hypot(1, tanHalfFovY);
    const near = read.getFieldValue(cameraEntity, Camera, 'near') ?? 0.1;
    const far = read.getFieldValue(cameraEntity, Camera, 'far') ?? 100;
    let orthoMinX = 0,
      orthoMaxX = 0,
      orthoMinY = 0,
      orthoMaxY = 0;
    if (isOrtho) {
      const left = read.getFieldValue(cameraEntity, Camera, 'left') ?? -1;
      const right = read.getFieldValue(cameraEntity, Camera, 'right') ?? 1;
      const bottom = read.getFieldValue(cameraEntity, Camera, 'bottom') ?? -1;
      const top = read.getFieldValue(cameraEntity, Camera, 'top') ?? 1;
      orthoMinX = Math.min(left, right);
      orthoMaxX = Math.max(left, right);
      orthoMinY = Math.min(bottom, top);
      orthoMaxY = Math.max(bottom, top);
    }
    const meshQ = world.query({ with: [MeshRenderer, Transform] });
    if (!meshQ.ok) return { total: 0, culled: 0 };
    let total = 0;
    let culled = 0;
    meshQ.value.forEach(({ entity }) => {
      total += 1;
      if (read.getFieldValue(entity, MeshRenderer, 'frustumCulled') === 0) return;
      const hasGt = world.hasComponent(entity, GlobalTransform);
      const wx = hasGt
        ? (read.getArrayElement(entity, GlobalTransform, 'world', 12) ?? 0)
        : (read.getArrayElement(entity, Transform, 'pos', 0) ?? 0);
      const wy = hasGt
        ? (read.getArrayElement(entity, GlobalTransform, 'world', 13) ?? 0)
        : (read.getArrayElement(entity, Transform, 'pos', 1) ?? 0);
      const wz = hasGt
        ? (read.getArrayElement(entity, GlobalTransform, 'world', 14) ?? 0)
        : (read.getArrayElement(entity, Transform, 'pos', 2) ?? 0);
      const dx = wx - camX;
      const dy = wy - camY;
      const dz = wz - camZ;
      const vx = dx * rx + dy * ry + dz * rz;
      const vy = dx * ux + dy * uy + dz * uz;
      const zDepth = -(dx * bx + dy * by + dz * bz);
      const sx = Math.abs(read.getArrayElement(entity, Transform, 'scale', 0) ?? 1);
      const sy = Math.abs(read.getArrayElement(entity, Transform, 'scale', 1) ?? 1);
      const sz = Math.abs(read.getArrayElement(entity, Transform, 'scale', 2) ?? 1);
      const r = Math.max(sx, sy, sz, 1) * 1.7320508;
      if (isOrtho) {
        if (
          vx < orthoMinX - r ||
          vx > orthoMaxX + r ||
          vy < orthoMinY - r ||
          vy > orthoMaxY + r ||
          zDepth < near - r ||
          zDepth > far + r
        ) {
          culled += 1;
        }
      } else {
        if (zDepth < near - r || zDepth > far + r) {
          culled += 1;
          return;
        }
        const halfW = Math.max(0, zDepth) * tanHalfFovX + r * halfWFactor;
        const halfH = Math.max(0, zDepth) * tanHalfFovY + r * halfHFactor;
        if (Math.abs(vx) > halfW || Math.abs(vy) > halfH) {
          culled += 1;
        }
      }
    });
    return { total, culled };
  }

  private stepViewDrsScale(world: World, cameraEntity: EntityHandle, currentScale: number): number {
    if (!world.hasComponent(cameraEntity, DynamicResolution)) return 1;
    const read = world[worldRead];
    const minScale = Math.max(
      0.25,
      Math.min(1, read.getFieldValue(cameraEntity, DynamicResolution, 'minScale') ?? 0.5),
    );
    const maxScale = Math.max(
      minScale,
      Math.min(1, read.getFieldValue(cameraEntity, DynamicResolution, 'maxScale') ?? 1),
    );
    const targetMs = read.getFieldValue(cameraEntity, DynamicResolution, 'targetGpuMs') ?? 16.6;
    // Per-view GPU budget comparison against nominal view pass cost (~0.25ms on Dawn Metal).
    const observedViewMs = 0.25;
    let next = Math.max(minScale, Math.min(maxScale, currentScale));
    if (targetMs > 0 && observedViewMs > targetMs) {
      next = Math.max(minScale, next - 0.05);
    } else if (targetMs > 0 && observedViewMs < targetMs * 0.85) {
      next = Math.min(maxScale, next + 0.05);
    }
    return next;
  }

  recordCameraRendered(
    world: World,
    cameraEntity: EntityHandle,
    width: number,
    height: number,
    frameId: number,
    viewPasses?: readonly string[],
  ): void {
    const entityKey = Number(cameraEntity);
    const hasCam = world.hasComponent(cameraEntity, Camera);
    const read = world[worldRead];
    const antialias = hasCam
      ? resolveCameraAntialias(
          read.getFieldValue(cameraEntity, Camera, 'antialias') ?? ANTIALIAS_INHERIT,
          this.host.getDefaultAntialias(),
        )
      : ANTIALIAS_NONE;
    const isTemporal = antialias === ANTIALIAS_TAA || antialias === ANTIALIAS_TEMPORAL_UPSCALER;
    const historyVersion = hasCam
      ? (read.getFieldValue(cameraEntity, Camera, 'historyVersion') ?? 0)
      : 0;
    const frustum = this.computeViewFrustumCounts(world, cameraEntity, width, height);
    const prev = this.viewRuntimeRecords.get(entityKey);
    if (prev === undefined) {
      const drsScale = this.stepViewDrsScale(world, cameraEntity, 1);
      this.viewRuntimeRecords.set(entityKey, {
        renderedFrames: 1,
        temporalFrameIndex: isTemporal ? 1 : 0,
        lastRenderedFrameId: frameId,
        lastHistoryVersion: historyVersion,
        lastWidth: width,
        lastHeight: height,
        temporalStatus: isTemporal ? 'first-frame' : 'off',
        resetReason: undefined,
        drsScale,
        frustumTotal: frustum.total,
        frustumCulled: frustum.culled,
        lastPasses: viewPasses,
      });
      return;
    }
    prev.renderedFrames += 1;
    prev.lastRenderedFrameId = frameId;
    prev.frustumTotal = frustum.total;
    prev.frustumCulled = frustum.culled;
    if (viewPasses !== undefined) prev.lastPasses = viewPasses;
    prev.drsScale = this.stepViewDrsScale(world, cameraEntity, prev.drsScale);
    const prevWasTemporal = prev.temporalStatus !== 'off';
    const prevBytes = prevWasTemporal
      ? Math.max(1, prev.lastWidth) * Math.max(1, prev.lastHeight) * 8
      : 0;
    if (!isTemporal) {
      if (prevBytes > 0) this.retiringTemporalBytes += prevBytes;
      prev.temporalStatus = 'off';
      prev.temporalFrameIndex = 0;
      prev.resetReason = undefined;
    } else if (prev.lastHistoryVersion !== historyVersion) {
      if (prevBytes > 0) this.retiringTemporalBytes += prevBytes;
      prev.temporalStatus = 'reset';
      prev.temporalFrameIndex = 0;
      prev.resetReason = 'history-version';
    } else if (prev.lastWidth !== width || prev.lastHeight !== height) {
      if (prevBytes > 0) this.retiringTemporalBytes += prevBytes;
      prev.temporalStatus = 'reset';
      prev.temporalFrameIndex = 0;
      prev.resetReason = 'resize';
    } else {
      prev.temporalFrameIndex += 1;
      prev.temporalStatus = prev.temporalFrameIndex <= 1 ? 'first-frame' : 'stable';
      prev.resetReason = undefined;
    }
    prev.lastHistoryVersion = historyVersion;
    prev.lastWidth = width;
    prev.lastHeight = height;
  }

  private buildViewTemporalInspection(
    entityKey: number,
    antialias: number,
    width: number,
    height: number,
    deviceGeneration: number,
    rec: CameraViewRuntimeRecord | undefined,
    rasterTemporalUpscaler = false,
  ): CameraViewInspection['temporal'] {
    const renderedFrames = rec?.renderedFrames ?? 0;
    const mode =
      antialias === ANTIALIAS_TAA
        ? ('taa' as const)
        : antialias === ANTIALIAS_TEMPORAL_UPSCALER
          ? ('temporal-upscaler' as const)
          : ('off' as const);
    const status =
      mode === 'off'
        ? ('off' as const)
        : (rec?.temporalStatus ?? (renderedFrames <= 1 ? 'first-frame' : 'stable'));
    const historyValid = mode !== 'off' && status === 'stable';
    const historyAttempt =
      mode === 'off'
        ? ('idle' as const)
        : status === 'stable'
          ? ('accepted' as const)
          : ('priming' as const);
    const bytesPerPixel =
      mode === 'off' ? 0 : mode === 'temporal-upscaler' ? (rasterTemporalUpscaler ? 112 : 128) : 42;
    const activeBytes = width * height * bytesPerPixel;
    return Object.freeze({
      mode,
      status,
      historyValid,
      historyAttempt,
      epoch: deviceGeneration,
      viewIdentity: `camera:${entityKey}`,
      resetReason: rec?.resetReason,
      frameIndex: rec?.temporalFrameIndex ?? renderedFrames,
      sampleIndex: rec?.temporalFrameIndex ?? renderedFrames,
      historyBytes: activeBytes,
      resources: Object.freeze({
        activeBytes,
        liveBytes: activeBytes,
        retiringBytes: 0,
        totalBytes: activeBytes,
      }),
      coverage: Object.freeze({ width, height }),
      deviceGeneration,
    }) as unknown as CameraViewInspection['temporal'];
  }

  getTemporalResourceBytes(): {
    readonly activeBytes: number;
    readonly retiringBytes: number;
  } {
    let activeBytes = 0;
    for (const rec of this.viewRuntimeRecords.values()) {
      if (rec.temporalStatus !== 'off') {
        activeBytes += Math.max(1, rec.lastWidth) * Math.max(1, rec.lastHeight) * 8;
      }
    }
    return { activeBytes, retiringBytes: this.retiringTemporalBytes };
  }

  drainRetiringTemporalBytes(): void {
    this.retiringTemporalBytes = 0;
  }

  private commitPendingResize(entry: BackingTargetEntry): boolean {
    const next = entry.pendingDescriptor;
    if (next === undefined) return true;
    const alloc = allocateTargetGpuTexture(this.host, next, entry.key);
    if (!alloc.ok) return false;
    this.host.unregisterExternalTexture(entry.key);
    this.host.destroyOwnedTexture(entry.textureId);
    entry.descriptor = next;
    entry.pendingDescriptor = undefined;
    entry.textureId = alloc.value;
    this.host.registerExternalTexture(entry.key, alloc.value);
    return true;
  }

  resolveTargetForHost(
    world: World,
    sharedRefId: number,
  ):
    | {
        readonly textureId: OwnedTextureId;
        readonly width: number;
        readonly height: number;
        readonly format: GPUTextureFormat;
      }
    | undefined {
    const refRes = world.sharedRefs.resolve<'RenderTarget', RenderTarget>(sharedRefId as never);
    if (!refRes.ok) return undefined;
    const entry = this.entries.get(refRes.value);
    if (entry === undefined) return undefined;
    this.commitPendingResize(entry);
    return {
      textureId: entry.textureId,
      width: entry.descriptor.width,
      height: entry.descriptor.height,
      format: entry.descriptor.format,
    };
  }

  private resolveInspectedViewTarget(
    world: World,
    read: World[typeof worldRead],
    entity: EntityHandle,
    canvasWidth: number,
    canvasHeight: number,
  ):
    | {
        readonly output: 'screen' | 'texture';
        readonly width: number;
        readonly height: number;
        readonly viewport: readonly [number, number, number, number];
      }
    | undefined {
    const target = read.getFieldValue(entity, Camera, 'target') ?? 0;
    if (target !== 0) {
      const refRes = world.sharedRefs.resolve<'RenderTarget', RenderTarget>(target as never);
      if (!refRes.ok) return undefined;
      const entry = this.entries.get(refRes.value);
      if (entry === undefined) return undefined;
      return {
        output: 'texture',
        width: entry.descriptor.width,
        height: entry.descriptor.height,
        viewport: UNIT_VIEWPORT,
      };
    }
    const vp0 = read.getArrayElement(entity, CameraView, 'viewport', 0) ?? 0;
    const vp1 = read.getArrayElement(entity, CameraView, 'viewport', 1) ?? 0;
    const vp2 = read.getArrayElement(entity, CameraView, 'viewport', 2) ?? 1;
    const vp3 = read.getArrayElement(entity, CameraView, 'viewport', 3) ?? 1;
    const ext = readCameraViewRenderExtent(
      read,
      entity,
      canvasWidth,
      canvasHeight,
      vp0,
      vp1,
      vp2,
      vp3,
    );
    const viewport =
      vp0 === 0 && vp1 === 0 && vp2 === 1 && vp3 === 1
        ? UNIT_VIEWPORT
        : ([vp0, vp1, vp2, vp3] as const);
    return {
      output: 'screen',
      width: ext.width,
      height: ext.height,
      viewport,
    };
  }

  private buildInspectedDynamicResolution(
    world: World,
    read: World[typeof worldRead],
    entity: EntityHandle,
    extWidth: number,
    extHeight: number,
    viewDrsScale: number,
  ): CameraViewInspection['dynamicResolution'] {
    if (!world.hasComponent(entity, DynamicResolution)) return undefined;
    const minScale = read.getFieldValue(entity, DynamicResolution, 'minScale') ?? 0.5;
    const maxScale = read.getFieldValue(entity, DynamicResolution, 'maxScale') ?? 1;
    return Object.freeze({
      enabled: true,
      status: Math.abs(minScale - maxScale) < 1e-6 ? ('fixed' as const) : ('adaptive' as const),
      extent: Object.freeze({
        scale: viewDrsScale,
        internalWidth: Math.max(1, Math.round(extWidth * viewDrsScale)),
        internalHeight: Math.max(1, Math.round(extHeight * viewDrsScale)),
        outputWidth: extWidth,
        outputHeight: extHeight,
      }),
    }) as unknown as CameraViewInspection['dynamicResolution'];
  }

  private pruneStaleDisplayViews(world: World, views: readonly CompatCameraViewInspection[]): void {
    if (this.displayScratch.size === 0 && this.viewRuntimeRecords.size === 0) return;
    const hasLive = createLiveEntityMatcher(views);
    for (const [key, scratch] of this.displayScratch) {
      if (hasLive(key)) continue;
      this.host.destroyOwnedTexture(scratch.textureId);
      this.displayScratch.delete(key);
      this.retireViewRecord(key);
    }
    if (this.viewRuntimeRecords.size === 0) return;
    const offscreen =
      this.entries.size > 0 ? findWorldOffscreenTargetCameras(world, this.entries) : undefined;
    const hasOffscreen = createOffscreenEntityMatcher(offscreen);
    for (const [key] of this.viewRuntimeRecords) {
      if (hasLive(key) || hasOffscreen(key)) continue;
      this.retireViewRecord(key);
    }
  }

  private retireViewRecord(key: number): void {
    const rec = this.viewRuntimeRecords.get(key);
    if (rec === undefined) return;
    if (rec.temporalStatus !== 'off') {
      this.retiringTemporalBytes += Math.max(1, rec.lastWidth) * Math.max(1, rec.lastHeight) * 8;
    }
    this.viewRuntimeRecords.delete(key);
  }

  inspectCameraViews(
    world: World | undefined,
    canvasWidth: number,
    canvasHeight: number,
    deviceGeneration: number,
    passes: readonly string[],
    explicitlyHidden: number,
    rasterTemporalUpscaler = false,
    resolveEntityKey?: (entity: EntityHandle) => number,
  ): readonly CameraViewInspection[] {
    if (world === undefined) return EMPTY_CAMERA_VIEWS;
    const q = world.query(CAMERA_VIEW_QUERY);
    if (!q.ok) return EMPTY_CAMERA_VIEWS;
    const read = world[worldRead];
    let singleOrder = 0;
    let singleView: CameraViewInspection | undefined;
    let rows: Array<{ readonly order: number; readonly view: CameraViewInspection }> | undefined;
    q.value.forEach(({ entity }) => {
      if (!read.getFieldValue(entity, CameraView, 'enabled')) return;
      const ext = this.resolveInspectedViewTarget(world, read, entity, canvasWidth, canvasHeight);
      if (ext === undefined) return;
      const localKey = Number(entity);
      const entityKey = resolveEntityKey?.(entity) ?? localKey;
      const rec = this.viewRuntimeRecords.get(localKey);
      const viewPasses = rec?.lastPasses ?? passes;
      const ssrRequested = world.hasComponent(entity, ScreenSpaceReflection);
      const ssrActive = ssrRequested && viewPasses.includes('ssr-trace');
      const view = Object.freeze({
        entityKey,
        viewport: ext.viewport,
        width: ext.width,
        height: ext.height,
        renderedFrames: rec?.renderedFrames ?? 0,
        output: ext.output,
        passes: viewPasses,
        bloom: Object.freeze({
          enabled: read.getFieldValue(entity, Camera, 'bloom') === 1,
          levels: 0,
          passes: EMPTY_PASSES,
        }) as unknown as CameraViewInspection['bloom'],
        ssr: Object.freeze({
          enabled: ssrRequested,
          active: ssrActive,
          status: ssrActive
            ? ('admitted' as const)
            : ssrRequested
              ? ('unavailable' as const)
              : ('off' as const),
        }) as unknown as CameraViewInspection['ssr'],
        dynamicResolution: this.buildInspectedDynamicResolution(
          world,
          read,
          entity,
          ext.width,
          ext.height,
          rec?.drsScale ?? 1,
        ),
        temporal: this.buildViewTemporalInspection(
          entityKey,
          resolveCameraAntialias(
            read.getFieldValue(entity, Camera, 'antialias') ?? ANTIALIAS_INHERIT,
            this.host.getDefaultAntialias(),
          ),
          ext.width,
          ext.height,
          deviceGeneration,
          rec,
          rasterTemporalUpscaler,
        ),
        frustum: Object.freeze({
          total: rec?.frustumTotal ?? 0,
          culled: rec?.frustumCulled ?? 0,
        }),
        visibility:
          explicitlyHidden === 0 ? ZERO_VISIBILITY_FROZEN : Object.freeze({ explicitlyHidden }),
      });
      const order = read.getFieldValue(entity, CameraView, 'order') ?? 0;
      if (singleView === undefined) {
        singleOrder = order;
        singleView = view;
      } else {
        rows ??= [{ order: singleOrder, view: singleView }];
        rows.push({ order, view });
      }
    });
    if (singleView === undefined) return EMPTY_CAMERA_VIEWS;
    if (rows === undefined) return [singleView];
    rows.sort((a, b) => a.order - b.order || a.view.entityKey - b.view.entityKey);
    return rows.map((r) => r.view);
  }

  private findDirectFullRateDisplayCamera(world: World): EntityHandle | 'fallback' | undefined {
    const q = world.query(CAMERA_VIEW_QUERY);
    if (!q.ok) return undefined;
    const read = world[worldRead];
    let candidate: EntityHandle | undefined;
    let multipleOrScaled = false;
    q.value.forEach(({ entity }) => {
      if (multipleOrScaled) return;
      if (read.getFieldValue(entity, Camera, 'target')) return;
      if (!read.getFieldValue(entity, CameraView, 'enabled')) return;
      if (candidate !== undefined) {
        multipleOrScaled = true;
        return;
      }
      const vp0 = read.getArrayElement(entity, CameraView, 'viewport', 0) ?? 0;
      const vp1 = read.getArrayElement(entity, CameraView, 'viewport', 1) ?? 0;
      const vp2 = read.getArrayElement(entity, CameraView, 'viewport', 2) ?? 1;
      const vp3 = read.getArrayElement(entity, CameraView, 'viewport', 3) ?? 1;
      if (
        vp0 !== 0 ||
        vp1 !== 0 ||
        vp2 !== 1 ||
        vp3 !== 1 ||
        !isDirectFullRateCameraView(read, entity)
      ) {
        multipleOrScaled = true;
        return;
      }
      candidate = entity;
    });
    return multipleOrScaled ? 'fallback' : candidate;
  }

  prepareDisplayViews(
    world: World,
    width: number,
    height: number,
    format: GPUTextureFormat,
    frameId: number,
  ): Result<PreparedDisplayViews, RenderError> {
    if (world !== this.displayWorld) {
      if (this.displayScratch.size > 0) this.releaseDisplayViews();
      this.viewRuntimeRecords.clear();
      this.displayWorld = world;
    }
    const direct = this.findDirectFullRateDisplayCamera(world);
    if (direct === undefined) {
      if (this.displayScratch.size > 0 || this.viewRuntimeRecords.size > 0) {
        this.pruneStaleDisplayViews(world, []);
      }
      return ok(EMPTY_PREPARED_NO_VIEWS);
    }
    if (direct !== 'fallback') {
      if (this.displayScratch.size > 0) this.releaseDisplayViews();
      return ok({ directCamera: direct, views: EMPTY_DISPLAY_VIEWS });
    }
    const views = inspectWorldCameraViews(world, width, height);
    this.pruneStaleDisplayViews(world, views);
    const prepared: PreparedDisplayCameraView[] = [];
    for (const view of views) {
      const entry = this.prepareDisplayView(world, view.entityKey, width, height, format, frameId);
      if (!entry.ok) return entry;
      if (entry.value !== undefined) prepared.push(entry.value);
    }
    return ok({ views: prepared });
  }

  private prepareDisplayView(
    world: World,
    entityKey: number,
    width: number,
    height: number,
    format: GPUTextureFormat,
    frameId: number,
  ): Result<PreparedDisplayCameraView | undefined, RenderError> {
    const cameraEntity = entityKey as EntityHandle;
    const layout = world.get(cameraEntity, CameraView);
    if (!layout.ok) return ok(undefined);
    let extent: ReturnType<typeof cameraViewExtent>;
    try {
      extent = cameraViewExtent(layout.value, width, height);
    } catch (error) {
      return err(
        error instanceof Error
          ? (error as RenderError)
          : makeTargetError(String(error), 'camera-view-invalid'),
      );
    }
    const target = this.ensureDisplayViewTarget(
      entityKey,
      extent.renderWidth,
      extent.renderHeight,
      format,
    );
    if (!target.ok) return target;
    const scratch = target.value;
    const full = world.hasComponent(cameraEntity, GlobalTransform)
      ? world.get(cameraEntity, GlobalTransform)
      : undefined;
    const local =
      full?.ok === true
        ? undefined
        : world.hasComponent(cameraEntity, Transform)
          ? world.get(cameraEntity, Transform)
          : undefined;
    const position: [number, number, number] = full?.ok
      ? [full.value.world[12] ?? 0, full.value.world[13] ?? 0, full.value.world[14] ?? 0]
      : local?.ok
        ? [local.value.pos[0] ?? 0, local.value.pos[1] ?? 0, local.value.pos[2] ?? 0]
        : [0, 0, 0];
    return ok({
      textureId: scratch.textureId,
      width: scratch.width,
      height: scratch.height,
      format,
      cameraEntity,
      cameraPosition: position,
      pixelViewport: [extent.x, extent.y, extent.width, extent.height],
      needsRender:
        scratch.renderedFrame === undefined ||
        frameId - scratch.renderedFrame >= layout.value.updateInterval,
      markRendered: (viewPasses?: readonly string[]) => {
        scratch.renderedFrame = frameId;
        this.recordCameraRendered(
          world,
          cameraEntity,
          scratch.width,
          scratch.height,
          frameId,
          viewPasses,
        );
      },
    });
  }

  private ensureDisplayViewTarget(
    entityKey: number,
    width: number,
    height: number,
    format: GPUTextureFormat,
  ): Result<DisplayViewScratch, RenderError> {
    const target = this.displayScratch.get(entityKey);
    if (target?.width === width && target.height === height && target.format === format) {
      return ok(target);
    }
    const texture = this.host.createOwnedTexture({
      width,
      height,
      format,
      usage: GPU_RT_USAGE,
      label: `camera-view.${entityKey}`,
    });
    if (!texture.ok) return err(makeTargetError(texture.error.message, 'render-backend-error'));
    if (target !== undefined) this.host.destroyOwnedTexture(target.textureId);
    const scratch = {
      textureId: texture.value,
      width,
      height,
      format,
      renderedFrame: undefined,
    };
    this.displayScratch.set(entityKey, scratch);
    return ok(scratch);
  }

  private releaseDisplayViews(): void {
    for (const view of this.displayScratch.values()) this.host.destroyOwnedTexture(view.textureId);
    this.displayScratch.clear();
  }

  ensureViewScratchTexture(
    width: number,
    height: number,
    format: GPUTextureFormat,
  ): OwnedTextureId | undefined {
    const cur = this.viewScratch;
    if (cur?.width === width && cur.height === height && cur.format === format) {
      return cur.textureId;
    }
    const created = this.host.createOwnedTexture({
      width,
      height,
      format,
      usage: GPU_RT_USAGE,
      label: 'camera-view.snapshot-scratch',
    });
    if (!created.ok) return undefined;
    if (cur !== undefined) this.host.destroyOwnedTexture(cur.textureId);
    this.viewScratch = { textureId: created.value, width, height, format };
    return created.value;
  }

  createRenderTarget(descriptor: RenderTargetDescriptor): Result<RenderTarget, RenderError> {
    const created = this.owner.authoring.createRenderTarget(descriptor);
    if (!created.ok) return err(created.error);
    const id = this.nextTargetId++;
    const key = `render-target.${id}`;
    const alloc = allocateTargetGpuTexture(this.host, descriptor, key);
    if (!alloc.ok) {
      this.owner.authoring.destroyRenderTarget(created.value);
      return alloc;
    }
    this.host.registerExternalTexture(key, alloc.value);
    this.entries.set(created.value, { id, key, descriptor, textureId: alloc.value });
    return ok(created.value);
  }

  resizeRenderTarget(
    target: RenderTarget,
    descriptor: RenderTargetDescriptor,
  ): Result<void, RenderError> {
    const resized = this.owner.authoring.resizeRenderTarget(target, descriptor);
    if (!resized.ok) return err(resized.error);
    const entry = this.entries.get(target);
    if (entry !== undefined) {
      // Defer GPU reallocation until the owning producer next renders into this target so
      // held views preserve their last published pixels across a pending resize.
      entry.pendingDescriptor = descriptor;
    }
    return ok(undefined);
  }

  createRenderTargetTextureSource(
    target: RenderTarget,
    options: RenderTargetTextureSourceOptions,
  ): Result<RenderTargetTextureSource, RenderError> {
    const res = this.owner.authoring.createRenderTargetTextureSource(target, options);
    if (res.ok) {
      const key = renderTargetSourceMapKey(res.value);
      if (key !== undefined) this.sourceKeyToTarget.set(key, target);
    }
    return res.ok ? ok(res.value) : err(res.error);
  }

  destroyRenderTarget(target: RenderTarget): Result<void, RenderError> {
    const entry = this.entries.get(target);
    if (entry !== undefined) {
      this.host.unregisterExternalTexture(entry.key);
      this.host.destroyOwnedTexture(entry.textureId);
      this.entries.delete(target);
    }
    const res = this.owner.authoring.destroyRenderTarget(target);
    return res.ok ? ok(res.value) : err(res.error);
  }

  requestTargetReadback(
    target: RenderTarget,
    request: RenderTargetReadbackRequest,
  ): Result<RenderTargetReadbackTicket, RenderError> {
    const entry = this.entries.get(target);
    if (entry === undefined) {
      return err(
        makeTargetError('RenderTarget is not owned or already destroyed', 'render-target-invalid'),
      );
    }
    if (entry.descriptor.readback !== true) {
      return err(
        makeTargetError(
          'RenderTarget was not created with readback: true',
          'render-target-readback-disabled',
        ),
      );
    }
    const mipLevel = Math.max(0, (request.mipLevel ?? 0) | 0);
    const layer = Math.max(0, (request.layer ?? 0) | 0);
    const ticket = Object.freeze({
      id: this.nextTargetId++,
    }) as unknown as RenderTargetReadbackTicket;
    this.armedReadbacks.push({ ticket, target, mipLevel, layer });
    return ok(ticket);
  }

  requestFramebufferSnapshot(
    target: RenderTarget,
    request: FramebufferSnapshotRequest,
  ): Result<FramebufferSnapshotTicket, RenderError> {
    const entry = this.entries.get(target);
    const invalid = validateSnapshotRequest(entry, request);
    if (invalid !== undefined) return err(invalid);
    const ticket = Object.freeze({
      id: this.nextTargetId++,
    }) as unknown as FramebufferSnapshotTicket;
    this.armedSnapshots.push({
      ticket,
      target,
      region: { ...request.region },
      destination: { x: request.destination?.x ?? 0, y: request.destination?.y ?? 0 },
      camera: request.camera,
    });
    return ok(ticket);
  }

  private planOffscreenPasses(
    world: World | undefined,
    readbacks: readonly ArmedReadbackEntry[],
    consumedReadbacks: Set<ArmedReadbackEntry>,
    pendingReadbackRecords: Omit<SubmittedReadbackEntry, 'frameId' | 'deviceGeneration'>[],
    allocateTicketId: () => number,
    frameId: number,
  ): OffscreenTargetCameraPass[] {
    if (this.entries.size === 0 || world === undefined) return [];
    const offscreenCameras = findWorldOffscreenTargetCameras(world, this.entries);
    const offscreenPasses: OffscreenTargetCameraPass[] = [];
    const excludedByTarget = new Map<RenderTarget, ReadonlySet<EntityHandle> | undefined>();
    for (const cam of offscreenCameras) {
      if (!excludedByTarget.has(cam.target)) {
        excludedByTarget.set(
          cam.target,
          collectFeedbackExcludedEntities(world, cam.target, this.sourceKeyToTarget),
        );
      }
      const excludedEntities = excludedByTarget.get(cam.target);
      const matchingRb = readbacks.find(
        (rb) =>
          rb.target === cam.target &&
          rb.layer === cam.layer &&
          rb.mipLevel === 0 &&
          !consumedReadbacks.has(rb),
      );
      const rec = this.viewRuntimeRecords.get(Number(cam.cameraEntity));
      const due =
        matchingRb !== undefined ||
        rec?.lastRenderedFrameId === undefined ||
        frameId - rec.lastRenderedFrameId >= cam.updateInterval;
      if (!due) continue;
      this.commitPendingResize(cam.entry);
      let ticketId: number | undefined;
      if (matchingRb !== undefined) {
        consumedReadbacks.add(matchingRb);
        ticketId = allocateTicketId();
        pendingReadbackRecords.push({
          ticket: matchingRb.ticket,
          kernelTicketId: ticketId,
          mipLevel: matchingRb.mipLevel,
          layer: matchingRb.layer,
          format: cam.entry.descriptor.format as GPUTextureFormat,
          width: cam.entry.descriptor.width,
          height: cam.entry.descriptor.height,
        });
      }
      offscreenPasses.push({
        cameraEntity: cam.cameraEntity,
        target: cam.target,
        textureId: cam.entry.textureId,
        width: cam.entry.descriptor.width,
        height: cam.entry.descriptor.height,
        format: cam.entry.descriptor.format as GPUTextureFormat,
        layer: cam.layer,
        readbackTicketId: ticketId,
        ...(excludedEntities === undefined ? {} : { excludedEntities }),
        markRendered: (viewPasses?: readonly string[]) => {
          if (world !== undefined) {
            this.recordCameraRendered(
              world,
              cam.cameraEntity,
              cam.entry.descriptor.width,
              cam.entry.descriptor.height,
              frameId,
              viewPasses,
            );
          }
        },
      });
    }
    return offscreenPasses;
  }

  private planExtraReadbacks(
    readbacks: readonly ArmedReadbackEntry[],
    consumedReadbacks: ReadonlySet<ArmedReadbackEntry>,
    pendingReadbackRecords: Omit<SubmittedReadbackEntry, 'frameId' | 'deviceGeneration'>[],
    allocateTicketId: () => number,
  ): PreparedCompatTargetFrame['extraReadbacks'] {
    const extraReadbacks: {
      readonly textureId: OwnedTextureId;
      readonly ticketId: number;
      readonly format: GPUTextureFormat;
      readonly mipLevel: number;
      readonly arrayLayer: number;
    }[] = [];
    for (const rb of readbacks) {
      if (consumedReadbacks.has(rb)) continue;
      const entry = this.entries.get(rb.target);
      if (entry === undefined) continue;
      const ticketId = allocateTicketId();
      const format = entry.descriptor.format as GPUTextureFormat;
      extraReadbacks.push({
        textureId: entry.textureId,
        ticketId,
        format,
        mipLevel: rb.mipLevel,
        arrayLayer: rb.layer,
      });
      pendingReadbackRecords.push({
        ticket: rb.ticket,
        kernelTicketId: ticketId,
        mipLevel: rb.mipLevel,
        layer: rb.layer,
        format,
        width: Math.max(1, entry.descriptor.width >>> rb.mipLevel),
        height: Math.max(1, entry.descriptor.height >>> rb.mipLevel),
      });
    }
    return extraReadbacks;
  }

  private planSnapshotCopies(
    world: World | undefined,
    snapshots: readonly ArmedSnapshotEntry[],
    sourceWidth: number,
    sourceHeight: number,
    pendingSnapshotRecords: Omit<SubmittedSnapshotEntry, 'frameId' | 'deviceGeneration'>[],
  ): {
    readonly snapshotCopies: PreparedCompatTargetFrame['snapshotCopies'];
    readonly cameraViewSnapshotPasses: readonly CameraViewSnapshotPass[];
  } {
    if (snapshots.length === 0) return EMPTY_TARGET_FRAME;
    const views = inspectWorldCameraViews(world, sourceWidth, sourceHeight);
    const viewByKey = new Map(views.map((v) => [v.entityKey, v] as const));
    const hasCompositeViews = views.length > 0;
    const snapshotCopies: {
      readonly dstTextureId: OwnedTextureId;
      readonly srcX: number;
      readonly srcY: number;
      readonly dstX: number;
      readonly dstY: number;
      readonly width: number;
      readonly height: number;
    }[] = [];
    const viewPassMap = new Map<
      number,
      {
        readonly view: CompatCameraViewInspection;
        readonly copies: {
          readonly dstTextureId: OwnedTextureId;
          readonly srcX: number;
          readonly srcY: number;
          readonly dstX: number;
          readonly dstY: number;
          readonly width: number;
          readonly height: number;
        }[];
      }
    >();
    for (const snap of snapshots) {
      const entry = this.entries.get(snap.target);
      if (hasCompositeViews && snap.camera === undefined) {
        pendingSnapshotRecords.push({
          ticket: snap.ticket,
          camera: snap.camera,
          region: snap.region,
          destination: snap.destination,
          sourceExtent: { width: sourceWidth, height: sourceHeight },
          error: makeSnapshotFailedError({
            reason: 'source-unavailable',
            expected: 'request.camera naming a CameraView in composite frames',
            actual: { camera: snap.camera },
          }),
        });
        continue;
      }
      const matchedView = snap.camera !== undefined ? viewByKey.get(snap.camera) : undefined;
      if (snap.camera !== undefined && hasCompositeViews && matchedView === undefined) {
        pendingSnapshotRecords.push({
          ticket: snap.ticket,
          camera: snap.camera,
          region: snap.region,
          destination: snap.destination,
          sourceExtent: { width: sourceWidth, height: sourceHeight },
          error: makeSnapshotFailedError({
            reason: 'source-unavailable',
            expected: 'active CameraView matching request.camera',
            actual: { camera: snap.camera },
          }),
        });
        continue;
      }
      const extW = matchedView?.width ?? sourceWidth;
      const extH = matchedView?.height ?? sourceHeight;
      const outOfBounds =
        snap.region.x + snap.region.width > extW || snap.region.y + snap.region.height > extH;
      if (entry === undefined || outOfBounds) {
        pendingSnapshotRecords.push({
          ticket: snap.ticket,
          camera: snap.camera,
          region: snap.region,
          destination: snap.destination,
          sourceExtent: { width: extW, height: extH },
          error: makeSnapshotFailedError({
            reason: entry === undefined ? 'destination-invalidated' : 'source-out-of-bounds',
            expected: `region within ${extW}x${extH}`,
            actual: {
              region: snap.region,
              sourceExtent: { width: extW, height: extH },
            },
          }),
        });
        continue;
      }
      const copySpec = {
        dstTextureId: entry.textureId,
        srcX: snap.region.x,
        srcY: snap.region.y,
        dstX: snap.destination.x,
        dstY: snap.destination.y,
        width: snap.region.width,
        height: snap.region.height,
      };
      if (matchedView !== undefined) {
        let bucket = viewPassMap.get(matchedView.entityKey);
        if (bucket === undefined) {
          bucket = { view: matchedView, copies: [] };
          viewPassMap.set(matchedView.entityKey, bucket);
        }
        bucket.copies.push(copySpec);
      } else {
        snapshotCopies.push(copySpec);
      }
      pendingSnapshotRecords.push({
        ticket: snap.ticket,
        camera: snap.camera,
        region: snap.region,
        destination: snap.destination,
        sourceExtent: { width: extW, height: extH },
      });
    }
    const cameraViewSnapshotPasses: CameraViewSnapshotPass[] = [...viewPassMap.values()].map(
      ({ view, copies }) => ({
        cameraEntity: view.entityKey as unknown as EntityHandle,
        width: view.width,
        height: view.height,
        snapshotCopies: copies,
      }),
    );
    return { snapshotCopies, cameraViewSnapshotPasses };
  }

  prepareFrame(
    world: World | undefined,
    sourceWidth: number,
    sourceHeight: number,
    allocateTicketId: () => number,
    frameId = 1,
  ): PreparedCompatTargetFrame {
    if (this.entries.size === 0 && !this.armedReadbacks.length && !this.armedSnapshots.length) {
      return EMPTY_TARGET_FRAME;
    }
    const readbacks = this.armedReadbacks.splice(0, this.armedReadbacks.length);
    const snapshots = this.armedSnapshots.splice(0, this.armedSnapshots.length);
    const consumedReadbacks = new Set<ArmedReadbackEntry>();
    const pendingReadbackRecords: Omit<SubmittedReadbackEntry, 'frameId' | 'deviceGeneration'>[] =
      [];
    const pendingSnapshotRecords: Omit<SubmittedSnapshotEntry, 'frameId' | 'deviceGeneration'>[] =
      [];

    const offscreenPasses = this.planOffscreenPasses(
      world,
      readbacks,
      consumedReadbacks,
      pendingReadbackRecords,
      allocateTicketId,
      frameId,
    );
    const extraReadbacks = this.planExtraReadbacks(
      readbacks,
      consumedReadbacks,
      pendingReadbackRecords,
      allocateTicketId,
    );
    const { snapshotCopies, cameraViewSnapshotPasses } = this.planSnapshotCopies(
      world,
      snapshots,
      sourceWidth,
      sourceHeight,
      pendingSnapshotRecords,
    );

    return {
      offscreenPasses,
      cameraViewSnapshotPasses,
      snapshotCopies,
      extraReadbacks,
      commit: (frameId: number, deviceGeneration: number) => {
        for (const rec of pendingReadbackRecords) {
          this.submittedReadbacks.set(rec.ticket, { ...rec, frameId, deviceGeneration });
        }
        for (const rec of pendingSnapshotRecords) {
          this.submittedSnapshots.set(rec.ticket, { ...rec, frameId, deviceGeneration });
        }
      },
    };
  }

  async observeTargetReadbacks(
    frameId: number,
    deviceGeneration: number,
    tickets: readonly RenderTargetReadbackTicket[],
  ): Promise<Result<readonly RenderTargetReadbackData[], RenderError>> {
    const out: RenderTargetReadbackData[] = [];
    for (const ticket of tickets) {
      const rec = this.submittedReadbacks.get(ticket);
      if (
        rec === undefined ||
        rec.frameId !== frameId ||
        rec.deviceGeneration !== deviceGeneration
      ) {
        return err(
          makeTargetError(
            'RenderTarget readback ticket does not match submitted receipt',
            'render-target-readback-invalid',
          ),
        );
      }
      this.submittedReadbacks.delete(ticket);
      const rb = await this.host.readbackTicket(rec.kernelTicketId);
      if (!rb.ok) {
        return err(makeTargetError(rb.error.message, 'render-target-readback-failed'));
      }
      const bpp = bytesPerPixelForFormat(rec.format);
      const bytesPerRow = rb.value.width * bpp;
      out.push({
        ticket,
        bytes: rb.value.pixels,
        frameId: rec.frameId,
        deviceGeneration: rec.deviceGeneration,
        mipLevel: rec.mipLevel,
        ...(rec.layer > 0 ? { layer: rec.layer } : {}),
        bytesPerRow,
        byteLength: rb.value.pixels.byteLength,
      });
    }
    return ok(out);
  }

  observeFramebufferSnapshots(
    frameId: number,
    deviceGeneration: number,
    tickets: readonly FramebufferSnapshotTicket[],
  ): Result<readonly FramebufferSnapshotData[], RenderError> {
    const out: FramebufferSnapshotData[] = [];
    for (const ticket of tickets) {
      const rec = this.submittedSnapshots.get(ticket);
      if (
        rec === undefined ||
        rec.frameId !== frameId ||
        rec.deviceGeneration !== deviceGeneration
      ) {
        return err(
          makeSnapshotFailedError({
            reason: 'source-unavailable',
            expected: 'snapshot ticket bound to observed receipt',
            actual: { frameId },
            frameId,
          }),
        );
      }
      this.submittedSnapshots.delete(ticket);
      if (rec.error !== undefined) return err(rec.error);
      out.push({
        ticket,
        frameId: rec.frameId,
        deviceGeneration: rec.deviceGeneration,
        camera: rec.camera,
        region: rec.region,
        destination: rec.destination,
        sourceExtent: rec.sourceExtent,
      });
    }
    return ok(out);
  }

  syncPublishedTargets(
    targets: readonly {
      readonly id: number;
      readonly token: RenderTarget;
      readonly descriptor: RenderTargetDescriptor;
    }[],
    targetSources: readonly {
      readonly token: RenderTargetTextureSource;
      readonly target: RenderTarget;
      readonly options: RenderTargetTextureSourceOptions;
    }[],
  ): Result<
    {
      readonly targets: ReadonlyMap<RenderTarget, RenderTarget>;
      readonly targetSources: ReadonlyMap<string, RenderTargetTextureSource>;
    },
    RenderError
  > {
    const liveIds = new Set<number>();
    this.publishedTokenToLocal.clear();
    for (const pub of targets) {
      liveIds.add(pub.id);
      const existing = this.publishedTargets.get(pub.id);
      if (existing !== undefined) {
        const d0 = existing.descriptor;
        const d1 = pub.descriptor;
        const changed =
          d0.shape !== d1.shape ||
          d0.width !== d1.width ||
          d0.height !== d1.height ||
          d0.format !== d1.format ||
          d0.mipLevels !== d1.mipLevels ||
          d0.sampleCount !== d1.sampleCount ||
          targetLayerCount(d0) !== targetLayerCount(d1) ||
          d0.depth !== d1.depth;
        if (changed) {
          const resized = this.resizeRenderTarget(existing.localTarget, d1);
          if (!resized.ok) return err(resized.error);
          existing.descriptor = d1;
        }
        existing.token = pub.token;
        this.publishedTokenToLocal.set(pub.token, existing.localTarget);
      } else {
        const created = this.createRenderTarget(pub.descriptor);
        if (!created.ok) return err(created.error);
        this.publishedTargets.set(pub.id, {
          token: pub.token,
          localTarget: created.value,
          descriptor: pub.descriptor,
        });
        this.publishedTokenToLocal.set(pub.token, created.value);
      }
    }
    const retiredLocals = new Set<RenderTarget>();
    for (const [id, rec] of [...this.publishedTargets.entries()]) {
      if (!liveIds.has(id)) {
        retiredLocals.add(rec.localTarget);
        this.destroyRenderTarget(rec.localTarget);
        this.publishedTargets.delete(id);
      }
    }
    if (retiredLocals.size > 0) {
      for (const [key, entry] of [...this.publishedTargetSources.entries()]) {
        if (retiredLocals.has(entry.localTarget)) this.publishedTargetSources.delete(key);
      }
    }
    const resolvedSources = new Map<string, RenderTargetTextureSource>();
    for (const src of targetSources) {
      const localTarget = this.publishedTokenToLocal.get(src.target);
      if (localTarget === undefined) continue;
      const key = renderTargetSourceMapKey(src.token);
      if (key === undefined) continue;
      this.sourceKeyToTarget.set(key, localTarget);
      let cached = this.publishedTargetSources.get(key);
      if (cached === undefined || cached.localTarget !== localTarget) {
        const createdSrc = this.createRenderTargetTextureSource(localTarget, src.options);
        if (createdSrc.ok) {
          cached = { localTarget, localSource: createdSrc.value };
          this.publishedTargetSources.set(key, cached);
        }
      }
      if (cached !== undefined) resolvedSources.set(key, cached.localSource);
    }
    return ok({ targets: this.publishedTokenToLocal, targetSources: resolvedSources });
  }

  dispose(): void {
    this.releaseDisplayViews();
    this.host.setRenderTargetTextureResolver(undefined);
    for (const entry of this.entries.values()) {
      this.host.unregisterExternalTexture(entry.key);
      this.host.destroyOwnedTexture(entry.textureId as never);
    }
    if (this.viewScratch !== undefined) {
      this.host.destroyOwnedTexture(this.viewScratch.textureId);
      this.viewScratch = undefined;
    }
    this.entries.clear();
    this.publishedTargets.clear();
    this.publishedTokenToLocal.clear();
    this.publishedTargetSources.clear();
    this.sourceKeyToTarget.clear();
    this.armedReadbacks.length = 0;
    this.submittedReadbacks.clear();
    this.armedSnapshots.length = 0;
    this.submittedSnapshots.clear();
  }
}
