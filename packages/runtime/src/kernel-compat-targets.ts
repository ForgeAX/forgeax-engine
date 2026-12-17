// GPU-backed RenderTarget registry, offscreen Camera target execution, target readbacks,
// and pre-tonemap linear-HDR framebuffer snapshots for `createKernelCompatRenderer`.

import type { EntityHandle, World } from '@forgeax/engine-ecs';
import {
  ANTIALIAS_TAA,
  ANTIALIAS_TSR,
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
  type RenderPublicationTargetOwner,
  type RenderTarget,
  type RenderTargetDescriptor,
  type RenderTargetReadbackData,
  type RenderTargetReadbackRequest,
  type RenderTargetReadbackTicket,
  type RenderTargetTextureSource,
  type RenderTargetTextureSourceOptions,
  ScreenSpaceReflection,
  StereoCamera,
  StereoLayoutValue,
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

export function inspectWorldCameraViews(
  world: World | undefined,
  canvasWidth: number,
  canvasHeight: number,
): readonly CompatCameraViewInspection[] {
  if (world === undefined) return [];
  const q = world.query({ read: [Camera, CameraView] });
  if (!q.ok) return [];
  const views: CompatCameraViewInspection[] = [];
  q.value.forEach((row) => {
    const cam = row.get(Camera);
    if (cam.target !== undefined && cam.target !== 0) return;
    const cv = row.get(CameraView);
    if (!cv.enabled) return;
    const vp = cv.viewport ?? [0, 0, 1, 1];
    let vw = Math.max(1, Math.round(canvasWidth * (vp[2] ?? 1)));
    let vh = Math.max(1, Math.round(canvasHeight * (vp[3] ?? 1)));
    try {
      const ext = cameraViewExtent(cv, Math.max(1, canvasWidth), Math.max(1, canvasHeight));
      vw = ext.renderWidth;
      vh = ext.renderHeight;
    } catch {
      // Keep raw rounded extent if layout validation fails during inspection.
    }
    views.push({
      entityKey: Number(row.entity),
      width: vw,
      height: vh,
      viewport: [vp[0] ?? 0, vp[1] ?? 0, vp[2] ?? 1, vp[3] ?? 1],
      order: cv.order ?? 0,
    });
  });
  views.sort((a, b) => a.order - b.order || a.entityKey - b.entityKey);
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
  const q = world.query({ read: [Camera], optional: [CameraView] });
  if (!q.ok) return out;
  q.value.forEach((row) => {
    const cam = row.get(Camera);
    if (cam.target === undefined || cam.target === 0) return;
    const cv = row.get(CameraView);
    if (cv !== undefined && !cv.enabled) return;
    const refRes = world.sharedRefs.resolve<'RenderTarget', RenderTarget>(cam.target as never);
    if (!refRes.ok) return;
    const target = refRes.value;
    const entry = entries.get(target);
    if (entry === undefined) return;
    out.push({
      cameraEntity: row.entity,
      target,
      entry,
      layer: Math.max(0, (cam.targetLayer ?? 0) | 0),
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
    const camRes = world.get(cameraEntity, Camera);
    if (!camRes.ok) return { total: 0, culled: 0 };
    const cam = camRes.value;
    const gtRes = world.get(cameraEntity, GlobalTransform);
    const tRes = world.get(cameraEntity, Transform);
    const camM = gtRes.ok ? gtRes.value.world : undefined;
    const camX = camM !== undefined ? (camM[12] ?? 0) : tRes.ok ? (tRes.value.pos[0] ?? 0) : 0;
    const camY = camM !== undefined ? (camM[13] ?? 0) : tRes.ok ? (tRes.value.pos[1] ?? 0) : 0;
    const camZ = camM !== undefined ? (camM[14] ?? 0) : tRes.ok ? (tRes.value.pos[2] ?? 0) : 0;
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
    if (camM !== undefined) {
      const rl = Math.hypot(camM[0] ?? 1, camM[1] ?? 0, camM[2] ?? 0) || 1;
      const ul = Math.hypot(camM[4] ?? 0, camM[5] ?? 1, camM[6] ?? 0) || 1;
      const bl = Math.hypot(camM[8] ?? 0, camM[9] ?? 0, camM[10] ?? 1) || 1;
      rx = (camM[0] ?? 1) / rl;
      ry = (camM[1] ?? 0) / rl;
      rz = (camM[2] ?? 0) / rl;
      ux = (camM[4] ?? 0) / ul;
      uy = (camM[5] ?? 1) / ul;
      uz = (camM[6] ?? 0) / ul;
      bx = (camM[8] ?? 0) / bl;
      by = (camM[9] ?? 0) / bl;
      bz = (camM[10] ?? 1) / bl;
    } else if (tRes.ok) {
      const qx = tRes.value.quat[0] ?? 0;
      const qy = tRes.value.quat[1] ?? 0;
      const qz = tRes.value.quat[2] ?? 0;
      const qw = tRes.value.quat[3] ?? 1;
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
    const isOrtho = cam.projection === 1;
    const effectiveAspect =
      cam.autoAspect !== false && viewWidth > 0 && viewHeight > 0
        ? viewWidth / viewHeight
        : cam.aspect > 0
          ? cam.aspect
          : 1;
    const tanHalfFovY = Math.tan(
      Math.max(0.01, Math.min(Math.PI - 0.01, cam.fov || Math.PI / 3)) * 0.5,
    );
    const tanHalfFovX = tanHalfFovY * effectiveAspect;
    const near = cam.near ?? 0.1;
    const far = cam.far ?? 100;
    const meshQ = world.query({ read: [MeshRenderer, Transform], optional: [GlobalTransform] });
    if (!meshQ.ok) return { total: 0, culled: 0 };
    let total = 0;
    let culled = 0;
    meshQ.value.forEach((row) => {
      total += 1;
      const mr = row.get(MeshRenderer);
      if (mr.frustumCulled === false) return;
      const tr = row.get(Transform);
      const mgt = row.get(GlobalTransform);
      const wx = mgt !== undefined ? (mgt.world[12] ?? 0) : (tr.pos[0] ?? 0);
      const wy = mgt !== undefined ? (mgt.world[13] ?? 0) : (tr.pos[1] ?? 0);
      const wz = mgt !== undefined ? (mgt.world[14] ?? 0) : (tr.pos[2] ?? 0);
      const dx = wx - camX;
      const dy = wy - camY;
      const dz = wz - camZ;
      const vx = dx * rx + dy * ry + dz * rz;
      const vy = dx * ux + dy * uy + dz * uz;
      const zDepth = -(dx * bx + dy * by + dz * bz);
      const r =
        Math.max(
          Math.abs(tr.scale[0] ?? 1),
          Math.abs(tr.scale[1] ?? 1),
          Math.abs(tr.scale[2] ?? 1),
          1,
        ) * 1.7320508;
      if (isOrtho) {
        const minX = Math.min(cam.left ?? -1, cam.right ?? 1) - r;
        const maxX = Math.max(cam.left ?? -1, cam.right ?? 1) + r;
        const minY = Math.min(cam.bottom ?? -1, cam.top ?? 1) - r;
        const maxY = Math.max(cam.bottom ?? -1, cam.top ?? 1) + r;
        if (
          vx < minX ||
          vx > maxX ||
          vy < minY ||
          vy > maxY ||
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
        const halfW = Math.max(0, zDepth) * tanHalfFovX + r * Math.hypot(1, tanHalfFovX);
        const halfH = Math.max(0, zDepth) * tanHalfFovY + r * Math.hypot(1, tanHalfFovY);
        if (Math.abs(vx) > halfW || Math.abs(vy) > halfH) {
          culled += 1;
        }
      }
    });
    return { total, culled };
  }

  private stepViewDrsScale(world: World, cameraEntity: EntityHandle, currentScale: number): number {
    const drsRes = world.get(cameraEntity, DynamicResolution);
    if (!drsRes.ok) return 1;
    const drs = drsRes.value;
    const minScale = Math.max(0.25, Math.min(1, drs.minScale ?? 0.5));
    const maxScale = Math.max(minScale, Math.min(1, drs.maxScale ?? 1));
    const targetMs = drs.targetGpuMs ?? 16.6;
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
    const camRes = world.get(cameraEntity, Camera);
    const antialias = camRes.ok ? camRes.value.antialias : 0;
    const isTemporal = antialias === ANTIALIAS_TAA || antialias === ANTIALIAS_TSR;
    const historyVersion = camRes.ok ? (camRes.value.historyVersion ?? 0) : 0;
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

  private resolveInspectedViewExtent(
    world: World,
    cam: import('@forgeax/engine-ecs').ShapeOf<
      import('@forgeax/engine-ecs').SchemaOf<typeof Camera>
    >,
    cv: import('@forgeax/engine-ecs').ShapeOf<
      import('@forgeax/engine-ecs').SchemaOf<typeof CameraView>
    >,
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
    if (cam.target !== undefined && cam.target !== 0) {
      const refRes = world.sharedRefs.resolve<'RenderTarget', RenderTarget>(cam.target as never);
      if (!refRes.ok) return undefined;
      const entry = this.entries.get(refRes.value);
      if (entry === undefined) return undefined;
      return {
        output: 'texture',
        width: entry.descriptor.width,
        height: entry.descriptor.height,
        viewport: [0, 0, 1, 1],
      };
    }
    const vp = cv.viewport ?? [0, 0, 1, 1];
    const viewport: readonly [number, number, number, number] = [
      vp[0] ?? 0,
      vp[1] ?? 0,
      vp[2] ?? 1,
      vp[3] ?? 1,
    ];
    try {
      const ext = cameraViewExtent(cv, Math.max(1, canvasWidth), Math.max(1, canvasHeight));
      return { output: 'screen', width: ext.renderWidth, height: ext.renderHeight, viewport };
    } catch {
      return {
        output: 'screen',
        width: Math.max(1, Math.round(canvasWidth * viewport[2])),
        height: Math.max(1, Math.round(canvasHeight * viewport[3])),
        viewport,
      };
    }
  }

  private buildViewTemporalInspection(
    entityKey: number,
    antialias: number,
    width: number,
    height: number,
    deviceGeneration: number,
    rec: CameraViewRuntimeRecord | undefined,
    rasterTsr = false,
  ): CameraViewInspection['temporal'] {
    const renderedFrames = rec?.renderedFrames ?? 0;
    const mode =
      antialias === ANTIALIAS_TAA
        ? ('taa' as const)
        : antialias === ANTIALIAS_TSR
          ? ('tsr' as const)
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
    const bytesPerPixel = mode === 'off' ? 0 : mode === 'tsr' ? (rasterTsr ? 112 : 128) : 42;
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

  inspectCameraViews(
    world: World | undefined,
    canvasWidth: number,
    canvasHeight: number,
    deviceGeneration: number,
    passes: readonly string[],
    explicitlyHidden: number,
    rasterTsr = false,
    resolveEntityKey?: (entity: EntityHandle) => number,
  ): readonly CameraViewInspection[] {
    if (world === undefined) return [];
    const q = world.query({ read: [Camera, CameraView] });
    if (!q.ok) return [];
    const rows: Array<{ readonly order: number; readonly view: CameraViewInspection }> = [];
    q.value.forEach((row) => {
      const cv = row.get(CameraView);
      if (!cv.enabled) return;
      const cam = row.get(Camera);
      const ext = this.resolveInspectedViewExtent(world, cam, cv, canvasWidth, canvasHeight);
      if (ext === undefined) return;
      const localKey = Number(row.entity);
      const entityKey = resolveEntityKey?.(row.entity) ?? localKey;
      const rec = this.viewRuntimeRecords.get(localKey);
      const renderedFrames = rec?.renderedFrames ?? 0;
      const drsRes = world.get(row.entity, DynamicResolution);
      const viewDrsScale = rec?.drsScale ?? 1;
      const dynamicResolution = drsRes.ok
        ? (Object.freeze({
            enabled: true,
            status:
              Math.abs((drsRes.value.minScale ?? 0.5) - (drsRes.value.maxScale ?? 1)) < 1e-6
                ? ('fixed' as const)
                : ('adaptive' as const),
            extent: Object.freeze({
              scale: viewDrsScale,
              internalWidth: Math.max(1, Math.round(ext.width * viewDrsScale)),
              internalHeight: Math.max(1, Math.round(ext.height * viewDrsScale)),
              outputWidth: ext.width,
              outputHeight: ext.height,
            }),
          }) as unknown as CameraViewInspection['dynamicResolution'])
        : undefined;
      const viewPasses = rec?.lastPasses ?? passes;
      const ssrRes = world.get(row.entity, ScreenSpaceReflection);
      const ssrRequested =
        ssrRes.ok && (ssrRes.value as { readonly enabled?: boolean }).enabled !== false;
      const ssrActive = ssrRequested && viewPasses.includes('ssr-trace');
      rows.push({
        order: cv.order ?? 0,
        view: Object.freeze({
          entityKey,
          viewport: ext.viewport,
          width: ext.width,
          height: ext.height,
          renderedFrames,
          output: ext.output,
          passes: viewPasses,
          bloom: Object.freeze({
            enabled: cam.bloom === 1,
            levels: 0,
            passes: Object.freeze([]),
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
          dynamicResolution,
          temporal: this.buildViewTemporalInspection(
            entityKey,
            cam.antialias,
            ext.width,
            ext.height,
            deviceGeneration,
            rec,
            rasterTsr,
          ),
          frustum: Object.freeze({
            total: rec?.frustumTotal ?? 0,
            culled: rec?.frustumCulled ?? 0,
          }),
          visibility: Object.freeze({ explicitlyHidden }),
        }),
      });
    });
    rows.sort((a, b) => a.order - b.order || a.view.entityKey - b.view.entityKey);
    if (rows.length > 0) return rows.map((r) => r.view);
    const stereoQ = world.query({ read: [Camera, StereoCamera] });
    if (!stereoQ.ok) return [];
    const stereoRows: CameraViewInspection[] = [];
    stereoQ.value.forEach((row) => {
      if (stereoRows.length > 0) return;
      const cam = row.get(Camera);
      const stereo = row.get(StereoCamera);
      if (!(stereo.eyeSeparation >= 0) || !(stereo.convergence > cam.near)) return;
      const entityKey = Number(row.entity);
      const rec = this.viewRuntimeRecords.get(entityKey);
      const renderedFrames = rec?.renderedFrames ?? 0;
      const isTopBottom = stereo.layout === StereoLayoutValue['top-bottom'];
      const isAnaglyph = stereo.layout === StereoLayoutValue.anaglyph;
      const eyeW = !isTopBottom && !isAnaglyph ? Math.max(1, canvasWidth >>> 1) : canvasWidth;
      const eyeH = isTopBottom ? Math.max(1, canvasHeight >>> 1) : canvasHeight;
      for (const eye of ['left', 'right'] as const) {
        const slot = (eye === 'left') !== (stereo.swapEyes === true) ? 0 : 1;
        const viewport: readonly [number, number, number, number] = isAnaglyph
          ? [0, 0, canvasWidth, canvasHeight]
          : isTopBottom
            ? [0, slot * eyeH, canvasWidth, eyeH]
            : [slot * eyeW, 0, eyeW, canvasHeight];
        stereoRows.push(
          Object.freeze({
            entityKey,
            eye,
            viewport,
            width: eyeW,
            height: eyeH,
            renderedFrames,
            output: { kind: 'surface' as const },
            passes,
            bloom: Object.freeze({
              enabled: cam.bloom === 1,
              levels: 0,
              passes: Object.freeze([]),
            }) as unknown as CameraViewInspection['bloom'],
            ssr: Object.freeze({
              enabled: false,
              active: false,
            }) as unknown as CameraViewInspection['ssr'],
            dynamicResolution: undefined,
            temporal: this.buildViewTemporalInspection(
              entityKey,
              cam.antialias,
              eyeW,
              eyeH,
              deviceGeneration,
              rec,
            ),
            frustum: Object.freeze({
              total: rec?.frustumTotal ?? 0,
              culled: rec?.frustumCulled ?? 0,
            }),
            visibility: Object.freeze({ explicitlyHidden }),
          }) as unknown as CameraViewInspection,
        );
      }
    });
    return stereoRows;
  }

  recordStereoCamerasRendered(world: World, width: number, height: number, frameId: number): void {
    const stereoQ = world.query({ read: [Camera, StereoCamera] });
    if (!stereoQ.ok) return;
    stereoQ.value.forEach((row) => {
      const stereo = row.get(StereoCamera);
      const isTopBottom = stereo.layout === StereoLayoutValue['top-bottom'];
      const isAnaglyph = stereo.layout === StereoLayoutValue.anaglyph;
      const eyeW = !isTopBottom && !isAnaglyph ? Math.max(1, width >>> 1) : width;
      const eyeH = isTopBottom ? Math.max(1, height >>> 1) : height;
      this.recordCameraRendered(world, row.entity, eyeW, eyeH, frameId);
    });
  }

  prepareDisplayViews(
    world: World,
    width: number,
    height: number,
    format: GPUTextureFormat,
    frameId: number,
  ): Result<PreparedDisplayViews, RenderError> {
    if (world !== this.displayWorld) {
      this.releaseDisplayViews();
      this.viewRuntimeRecords.clear();
      this.displayWorld = world;
    }
    const views = inspectWorldCameraViews(world, width, height);
    const only = views.length === 1 ? views[0] : undefined;
    if (only?.viewport.every((value, lane) => value === (lane < 2 ? 0 : 1))) {
      const camera = only.entityKey as EntityHandle;
      const layout = world.get(camera, CameraView);
      if (
        layout.ok &&
        layout.value.resolutionScale === 1 &&
        layout.value.maxRenderShortSide === 0 &&
        layout.value.updateInterval === 1
      ) {
        this.releaseDisplayViews();
        return ok({ directCamera: camera, views: [] });
      }
    }
    const live = new Set(views.map((view) => view.entityKey));
    for (const [key, scratch] of this.displayScratch) {
      if (live.has(key)) continue;
      this.host.destroyOwnedTexture(scratch.textureId);
      this.displayScratch.delete(key);
      const rec = this.viewRuntimeRecords.get(key);
      if (rec !== undefined) {
        if (rec.temporalStatus !== 'off') {
          this.retiringTemporalBytes +=
            Math.max(1, rec.lastWidth) * Math.max(1, rec.lastHeight) * 8;
        }
        this.viewRuntimeRecords.delete(key);
      }
    }
    const activeOffscreen = new Set(
      findWorldOffscreenTargetCameras(world, this.entries).map((c) => Number(c.cameraEntity)),
    );
    const activeStereo = new Set<number>();
    const stereoQ = world.query({ read: [Camera, StereoCamera] });
    if (stereoQ.ok) {
      stereoQ.value.forEach((row) => {
        activeStereo.add(Number(row.entity));
      });
    }
    for (const [key, rec] of [...this.viewRuntimeRecords.entries()]) {
      if (live.has(key) || activeOffscreen.has(key) || activeStereo.has(key)) continue;
      if (rec.temporalStatus !== 'off') {
        this.retiringTemporalBytes += Math.max(1, rec.lastWidth) * Math.max(1, rec.lastHeight) * 8;
      }
      this.viewRuntimeRecords.delete(key);
    }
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
    const full = world.get(cameraEntity, GlobalTransform);
    const local = world.get(cameraEntity, Transform);
    const position: [number, number, number] = full.ok
      ? [full.value.world[12] ?? 0, full.value.world[13] ?? 0, full.value.world[14] ?? 0]
      : local.ok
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
    const offscreenCameras =
      world !== undefined ? findWorldOffscreenTargetCameras(world, this.entries) : [];
    const offscreenPasses: OffscreenTargetCameraPass[] = [];
    const excludedByTarget = new Map<RenderTarget, ReadonlySet<EntityHandle> | undefined>();
    for (const cam of offscreenCameras) {
      if (world !== undefined && !excludedByTarget.has(cam.target)) {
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
