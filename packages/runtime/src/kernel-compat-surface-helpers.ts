// Modular compatibility helpers for KernelCompatRenderer covering:
// - Display surface zero-size guard and BarrelDistortion ECS mapping extraction
// - Caller-owned external GPUTexture / VideoFrame import validation & lifecycle
// - Dynamic geometry candidate preparation, acceptance, and receipt publication
// - Non-blocking shader manifest initialization and premultiplied RGBA8 UI paint checks

import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import type { EntityHandle, World } from '@forgeax/engine-ecs';
import {
  deriveVertexBufferLayout,
  deriveVertexBufferLayoutFromProjection,
  deriveVertexCount,
  deriveVertexLayoutProjection,
  meshAttributeWindow,
  projectStaticMeshVertexStreams,
} from '@forgeax/engine-geometry';
import { PhysicsWorldResource } from '@forgeax/engine-physics';
import {
  AmbientOcclusion,
  attachBarrelDistortionCameraFrame,
  BarrelDistortion,
  type BarrelDistortionData,
  type BarrelDistortionMapping,
  CAMERA_PROJECTION_ORTHOGRAPHIC,
  Camera,
  createBarrelDistortionMapping,
  createDynamicGeometryLifecycle,
  DirectionalLight,
  type DynamicGeometryCandidate,
  type DynamicGeometryError,
  type DynamicGeometryOrdering,
  type DynamicGeometryPrepareInput,
  type DynamicGeometryReceipt,
  type ExternalTexture,
  type ExternalTextureInput,
  ExternalTextureInvalidError,
  type ExternalTextureInvalidReason,
  type ExternalTextureKind,
  type ExternalTextureSource,
  ExternalTextureStateInvalidError,
  type ExternalTextureStateInvalidReason,
  freezeBarrelDistortionMapping,
  getActiveCamera,
  isExternalTextureSource,
  MeshFilter,
  MeshRenderer,
  type MeshResidencyError,
  type PreparedMeshResidency,
  ReflectionProbe,
  type RenderError,
  type RenderFeature,
  type RenderFeatureGraphInspection,
  type RenderResult,
  type RenderSceneBounds,
  Skylight,
} from '@forgeax/engine-render';
import { extractWorldViewToKernel, type KernelRenderHost } from '@forgeax/engine-render/kernel';
import {
  GlobalTransform,
  Transform,
  WaterBodyInstance,
  WaterInfoOutputGenerations,
} from '@forgeax/engine-scene';
import { type AssetHandle, err, type MeshAsset, ok, type Result } from '@forgeax/engine-types';
import type { RhiCanvasTarget } from '@forgeax/engine-types/internal/rhi';

const GPU_TEXTURE_BINDING_USAGE = 0x04;

const SAMPLEABLE_EXTERNAL_FORMATS: ReadonlySet<GPUTextureFormat> = new Set<GPUTextureFormat>([
  'r8unorm',
  'rg8unorm',
  'rgba8unorm',
  'rgba8unorm-srgb',
  'bgra8unorm',
  'bgra8unorm-srgb',
  'rgb10a2unorm',
  'rg11b10ufloat',
  'r16float',
  'rg16float',
  'rgba16float',
]);

export interface DrawSurfaceExtentError {
  readonly code: 'device-operation-failed';
  readonly message: string;
  readonly detail: {
    readonly operation: 'draw';
    readonly cause: { readonly code: 'rhi-not-available' };
  };
}

export function inspectCanvasExtentForDraw(
  canvas: RhiCanvasTarget | null | undefined,
  fallbackW: number,
  fallbackH: number,
):
  | { readonly ok: true; readonly width: number; readonly height: number }
  | { readonly ok: false; readonly error: DrawSurfaceExtentError } {
  const target = canvas as { readonly width?: number; readonly height?: number } | null | undefined;
  if (target !== null && target !== undefined) {
    const rawW = target.width;
    const rawH = target.height;
    if (
      (typeof rawW === 'number' && (!Number.isFinite(rawW) || rawW <= 0)) ||
      (typeof rawH === 'number' && (!Number.isFinite(rawH) || rawH <= 0))
    ) {
      return {
        ok: false,
        error: {
          code: 'device-operation-failed',
          message: 'Canvas presentation surface has zero size',
          detail: {
            operation: 'draw',
            cause: { code: 'rhi-not-available' },
          },
        },
      };
    }
    const w = typeof rawW === 'number' && rawW > 0 ? rawW | 0 : fallbackW;
    const h = typeof rawH === 'number' && rawH > 0 ? rawH | 0 : fallbackH;
    return { ok: true, width: Math.max(1, w), height: Math.max(1, h) };
  }
  return { ok: true, width: Math.max(1, fallbackW | 0), height: Math.max(1, fallbackH | 0) };
}

function findCameraBarrelData(
  world: World,
  cameraEntityKey?: number | undefined,
): {
  readonly projection: 'perspective' | 'orthographic';
  readonly far: number;
  readonly barrel: Partial<BarrelDistortionData> | undefined;
} {
  let projection: 'perspective' | 'orthographic' = 'perspective';
  let far = 1000;
  let selectedEntity: EntityHandle | undefined;
  const targetKey = cameraEntityKey ?? getActiveCamera(world)?.entity;
  const cq = world.query({ read: [Camera] });
  if (cq.ok) {
    cq.value.forEach((row) => {
      const entity = row.entity;
      const matchesRequested = targetKey !== undefined && Number(entity) === Number(targetKey);
      if (selectedEntity !== undefined && !matchesRequested) return;
      const cam = row.get(Camera);
      if (targetKey === undefined && (cam.target ?? 0) !== 0 && selectedEntity !== undefined)
        return;
      selectedEntity = entity;
      projection =
        cam.projection === CAMERA_PROJECTION_ORTHOGRAPHIC ? 'orthographic' : 'perspective';
      far = Number.isFinite(cam.far) && cam.far > 0 ? cam.far : 1000;
    });
  }
  let barrel: Partial<BarrelDistortionData> | undefined;
  if (selectedEntity !== undefined) {
    const bd = world.get(selectedEntity, BarrelDistortion);
    if (bd.ok) barrel = bd.value;
  }
  return { projection, far, barrel };
}

export function extractSubmittedBarrelMapping(
  world: World,
  width: number,
  height: number,
  cameraEntityKey?: number | undefined,
): BarrelDistortionMapping {
  const view = extractWorldViewToKernel(world, { width, height });
  const meta = findCameraBarrelData(world, cameraEntityKey);
  const baseRes = createBarrelDistortionMapping(width, height, meta.barrel);
  const base: BarrelDistortionMapping = baseRes.ok
    ? baseRes.value
    : freezeBarrelDistortionMapping({
        width,
        height,
        aspect: height > 0 ? width / height : 1,
        strength: 0,
        centerX: 0.5,
        centerY: 0.5,
        radiusSquared: 0.5,
      });
  return attachBarrelDistortionCameraFrame(base, {
    projection: meta.projection,
    far: meta.far,
    viewMatrix: view.camera.view ?? view.camera.viewProj,
    projectionMatrix: view.camera.proj ?? view.camera.viewProj,
  });
}

function makeExternalInvalidError(
  operation: 'import' | 'replace' | 'native-device',
  kind: ExternalTextureKind,
  reason: ExternalTextureInvalidReason,
  actual: string,
  expected: string,
  hint: string,
): ExternalTextureInvalidError {
  return new ExternalTextureInvalidError({ operation, kind, reason, actual }, expected, hint);
}

function makeExternalStateError(
  operation: 'bind' | 'replace' | 'release',
  reason: ExternalTextureStateInvalidReason,
  generation: number,
): ExternalTextureStateInvalidError {
  return new ExternalTextureStateInvalidError({ operation, reason, generation });
}

function validateExternalGpuTextureShape(
  operation: 'import' | 'replace',
  texture: GPUTexture,
): ExternalTextureInvalidError | undefined {
  if (typeof texture !== 'object' || texture === null || typeof texture.createView !== 'function') {
    return makeExternalInvalidError(
      operation,
      'gpu-texture',
      'source-unsupported',
      typeof texture,
      'a native GPUTexture',
      'pass a GPUTexture created on renderer.nativeDevice()',
    );
  }
  if (!SAMPLEABLE_EXTERNAL_FORMATS.has(texture.format)) {
    return makeExternalInvalidError(
      operation,
      'gpu-texture',
      'format',
      texture.format,
      `one of ${[...SAMPLEABLE_EXTERNAL_FORMATS].join(', ')}`,
      'create the texture with a filterable 2D color format',
    );
  }
  if (texture.dimension !== '2d' || texture.depthOrArrayLayers !== 1 || texture.sampleCount !== 1) {
    return makeExternalInvalidError(
      operation,
      'gpu-texture',
      'dimension',
      `${texture.dimension} x${texture.depthOrArrayLayers} samples=${texture.sampleCount}`,
      'a single-sampled 2d texture with depthOrArrayLayers === 1',
      'resolve MSAA and pick a single 2D layer before import',
    );
  }
  if ((texture.usage & GPU_TEXTURE_BINDING_USAGE) === 0) {
    return makeExternalInvalidError(
      operation,
      'gpu-texture',
      'usage',
      `0x${texture.usage.toString(16)}`,
      'usage includes GPUTextureUsage.TEXTURE_BINDING',
      'recreate the texture with TEXTURE_BINDING',
    );
  }
  return undefined;
}

function isVideoFrameSource(source: unknown): source is VideoFrame {
  return typeof VideoFrame !== 'undefined' && source instanceof VideoFrame;
}

function isLiveVideoSource(source: unknown): source is HTMLVideoElement | VideoFrame {
  if (isVideoFrameSource(source)) return true;
  return typeof HTMLVideoElement !== 'undefined' && source instanceof HTMLVideoElement;
}

function readVideoSourceExtent(
  source: HTMLVideoElement | VideoFrame,
): { readonly width: number; readonly height: number } | undefined {
  if (isVideoFrameSource(source)) {
    const w = source.displayWidth;
    const h = source.displayHeight;
    return w > 0 && h > 0 ? { width: w, height: h } : undefined;
  }
  if (source.readyState >= 2 && source.videoWidth > 0 && source.videoHeight > 0) {
    return { width: source.videoWidth, height: source.videoHeight };
  }
  return undefined;
}

type OwningKernelAssets = NonNullable<KernelRenderHost['renderer']['kernel']['assets']>;
type KernelTextureId = Parameters<NonNullable<OwningKernelAssets['destroyTexture']>>[0];

interface ImportedExternalGpuTexture {
  /** The id the kernel bound the caller's texture as. */
  readonly kernelTextureId: KernelTextureId;
  /** Frees the import's bookkeeping; the caller's GPUTexture is never destroyed. */
  readonly release: () => void;
  readonly width: number;
  readonly height: number;
  readonly format: GPUTextureFormat;
}

interface KernelExternalTextureEntry {
  readonly source: ExternalTextureSource;
  input: ExternalTextureInput;
  imported: ImportedExternalGpuTexture | undefined;
  generation: number;
  version: number;
  released: boolean;
  reported: ExternalTextureStateInvalidReason | undefined;
}

type KernelExternalTextureResolved =
  | {
      /** The owning kernel holds this frame's import under `externalId`. */
      readonly kind: 'kernelExternal';
      readonly externalId: number;
    }
  | {
      readonly kind: 'kernelTexture';
      readonly textureId: KernelTextureId;
      readonly version: number;
    }
  | {
      /** The kernel that owns the device copies this image into a texture it owns. */
      readonly kind: 'imageSource';
      readonly source: HTMLVideoElement | VideoFrame;
      readonly width: number;
      readonly height: number;
    };

export interface KernelExternalTextureController {
  nativeDevice(): RenderResult<GPUDevice, RenderError>;
  importTexture(input: ExternalTextureInput): Promise<RenderResult<ExternalTexture, RenderError>>;
  resolveImported(source: ExternalTextureSource): KernelExternalTextureEntry | undefined;
  reportReleasedReference(source: ExternalTextureSource): boolean;
  resolve(
    source: ExternalTextureSource,
    slotExternal: boolean,
  ): KernelExternalTextureResolved | undefined;
  bindsKernelExternal(source: ExternalTextureSource): boolean;
  beginFrame(): void;
  recover(): void;
  dispose(): void;
}

const GPU_TEXTURE_USAGE_TEXTURE_BINDING = 0x04;
const GPU_SHADER_STAGE_FRAGMENT = 0x2;

export function createKernelExternalTextureController(options: {
  /** The asset API of the kernel that owns the device. */
  readonly getOwningKernelAssets: () => OwningKernelAssets | undefined;
  readonly getGeneration: () => number;
  readonly isDeviceLost: () => boolean;
  readonly onError: (error: RenderError) => void;
}): KernelExternalTextureController {
  const ownerId = `kernel-ext-${Math.random().toString(36).slice(2, 10)}`;
  let nextId = 1;
  const entries = new Map<number, KernelExternalTextureEntry>();
  const foreignReported = new Set<string>();

  const dropImported = (entry: KernelExternalTextureEntry): void => {
    const current = entry.imported;
    entry.imported = undefined;
    current?.release();
  };

  const emitBindStateOnce = (
    entry: KernelExternalTextureEntry,
    reason: ExternalTextureStateInvalidReason,
  ): void => {
    if (entry.reported === reason) return;
    entry.reported = reason;
    options.onError(makeExternalStateError('bind', reason, entry.generation));
  };

  // Sources an owning kernel already holds an import of in this frame.
  let ownedFrameImports = new Map<HTMLVideoElement | VideoFrame, boolean>();
  // The external texture the owning kernel currently holds for each entry id.
  const ownedImports = new Map<number, GPUExternalTexture>();

  /**
   * Imports `source` on the device an owning kernel renders with and binds it under the entry's
   * id. Returns `'unsupported'` when the kernel has no external-texture binding (WebGL2).
   */
  const importOnOwningKernel = (
    entry: KernelExternalTextureEntry,
    source: HTMLVideoElement | VideoFrame,
  ): KernelExternalTextureResolved | undefined | 'unsupported' => {
    const assets = options.getOwningKernelAssets();
    const native = assets?.nativeGpuDevice?.();
    if (assets?.setExternalTexture === undefined || native === undefined) return 'unsupported';
    const bound: KernelExternalTextureResolved = {
      kind: 'kernelExternal',
      externalId: entry.source.id,
    };
    const memo = ownedFrameImports.get(source);
    if (memo !== undefined) {
      if (memo) return bound;
      emitBindStateOnce(entry, 'source-expired');
      return undefined;
    }
    let imported: GPUExternalTexture | undefined;
    try {
      imported = native.importExternalTexture({ source, label: 'forgeax:external-video' });
    } catch {
      imported = undefined;
    }
    // The browser returns the same object for an unchanged video frame; the kernel's bind
    // group for it stays valid, so only a new object is handed over.
    const unchanged = imported !== undefined && ownedImports.get(entry.source.id) === imported;
    if (
      imported !== undefined &&
      (unchanged || assets.setExternalTexture(entry.source.id, imported).ok)
    ) {
      ownedImports.set(entry.source.id, imported);
      ownedFrameImports.set(source, true);
      entry.reported = undefined;
      return bound;
    }
    ownedFrameImports.set(source, false);
    ownedImports.delete(entry.source.id);
    emitBindStateOnce(entry, 'source-expired');
    return undefined;
  };

  const admitInput = async (
    operation: 'import' | 'replace',
    input: ExternalTextureInput,
  ): Promise<RenderResult<KernelExternalTextureEntry['imported'], RenderError>> => {
    const kernelAssets = options.getOwningKernelAssets();
    const kernelCopies = kernelAssets?.copyExternalImageToTexture !== undefined;
    const deviceAbsent = (): RenderError =>
      makeExternalInvalidError(
        operation,
        input.kind,
        'capability-absent',
        kernelAssets === undefined ? 'no kernel-owned device' : 'the kernel device is not WebGPU',
        'an active WebGPU device',
        'create a WebGPU renderer before importing external textures',
      );
    if (input.kind === 'video') {
      if (!kernelCopies) return err(deviceAbsent());
      if (!isLiveVideoSource(input.source)) {
        return err(
          makeExternalInvalidError(
            operation,
            'video',
            'source-unsupported',
            Object.prototype.toString.call(input.source),
            'an HTMLVideoElement or VideoFrame',
            'pass a live HTMLVideoElement or VideoFrame',
          ),
        );
      }
      return ok(undefined);
    }
    const importGpuTexture = kernelAssets?.importGpuTexture;
    if (importGpuTexture === undefined) return err(deviceAbsent());
    const native = kernelAssets?.nativeGpuDevice?.();
    if (native === undefined) return err(deviceAbsent());
    const shape = validateExternalGpuTextureShape(operation, input.texture);
    if (shape !== undefined) return err(shape);
    const invalid = (reason: 'usage' | 'device-mismatch', actual: string): RenderError =>
      makeExternalInvalidError(
        operation,
        'gpu-texture',
        reason,
        actual,
        'a sampleable GPUTexture created by renderer.nativeDevice()',
        'create the texture on renderer.nativeDevice() with TEXTURE_BINDING',
      );
    if ((input.texture.usage & GPU_TEXTURE_USAGE_TEXTURE_BINDING) === 0) {
      return err(invalid('usage', `usage=${input.texture.usage}`));
    }
    // A texture carries no reference to its device; binding it on ours is the membership test.
    native.pushErrorScope('validation');
    native.createBindGroup({
      layout: native.createBindGroupLayout({
        entries: [{ binding: 0, visibility: GPU_SHADER_STAGE_FRAGMENT, texture: {} }],
      }),
      entries: [{ binding: 0, resource: input.texture.createView({ dimension: '2d' }) }],
    });
    const rejected = await native.popErrorScope();
    if (rejected !== null) return err(invalid('device-mismatch', rejected.message));
    const bound = importGpuTexture(input.texture);
    if (!bound.ok) {
      return err(
        makeExternalInvalidError(
          operation,
          'gpu-texture',
          'usage',
          bound.error.message,
          'a GPUTexture created by renderer.nativeDevice()',
          'import textures created on the same device',
        ),
      );
    }
    const kernelTextureId = bound.value;
    return ok({
      kernelTextureId,
      release: () => kernelAssets?.unregisterBorrowedTexture?.(kernelTextureId),
      width: input.texture.width,
      height: input.texture.height,
      format: input.texture.format,
    });
  };

  return {
    nativeDevice(): RenderResult<GPUDevice, RenderError> {
      const owned = options.getOwningKernelAssets()?.nativeGpuDevice?.();
      if (owned !== undefined) return ok(owned);
      return err(
        makeExternalInvalidError(
          'native-device',
          'gpu-texture',
          'capability-absent',
          'nativeDevice unavailable',
          'WebGPU native device accessor',
          'use the WebGPU backend when importing caller GPUTextures',
        ),
      );
    },
    async importTexture(
      input: ExternalTextureInput,
    ): Promise<RenderResult<ExternalTexture, RenderError>> {
      const admitted = await admitInput('import', input);
      if (!admitted.ok) return admitted;
      const id = nextId++;
      const source: ExternalTextureSource = Object.freeze({
        kind: 'render-texture-source' as const,
        source: 'external' as const,
        owner: ownerId,
        id,
      });
      const entry: KernelExternalTextureEntry = {
        source,
        input,
        imported: admitted.value,
        generation: options.getGeneration(),
        version: 1,
        released: false,
        reported: undefined,
      };
      entries.set(id, entry);
      const handle: ExternalTexture = {
        source,
        get kind() {
          return entry.input.kind;
        },
        async replace(nextInput) {
          if (entry.released) {
            return err(makeExternalStateError('replace', 'released', entry.generation));
          }
          const nextAdmitted = await admitInput('replace', nextInput);
          if (!nextAdmitted.ok) return nextAdmitted;
          dropImported(entry);
          if (entry.input.kind !== nextInput.kind) {
          }
          entry.input = nextInput;
          entry.imported = nextAdmitted.value;
          entry.generation = options.getGeneration();
          entry.version += 1;
          entry.reported = undefined;
          return ok(undefined);
        },
        release() {
          if (entry.released) {
            return err(makeExternalStateError('release', 'released', entry.generation));
          }
          entry.released = true;
          dropImported(entry);
          return ok(undefined);
        },
      };
      return ok(handle);
    },
    resolveImported(source: ExternalTextureSource): KernelExternalTextureEntry | undefined {
      if (!isExternalTextureSource(source) || source.owner !== ownerId) return undefined;
      return entries.get(source.id);
    },
    reportReleasedReference(source: ExternalTextureSource): boolean {
      if (!isExternalTextureSource(source) || source.owner !== ownerId) return false;
      const entry = entries.get(source.id);
      if (entry === undefined || !entry.released) return false;
      emitBindStateOnce(entry, 'released');
      return true;
    },
    resolve(
      source: ExternalTextureSource,
      slotExternal: boolean,
    ): KernelExternalTextureResolved | undefined {
      const entry = source.owner === ownerId ? entries.get(source.id) : undefined;
      if (entry === undefined) {
        const key = `${source.owner}:${source.id}`;
        if (!foreignReported.has(key)) {
          foreignReported.add(key);
          const reason =
            source.owner === ownerId && source.id > 0 && source.id < nextId
              ? 'released'
              : 'foreign-renderer';
          options.onError(makeExternalStateError('bind', reason, options.getGeneration()));
        }
        return undefined;
      }
      if (entry.released) {
        emitBindStateOnce(entry, 'released');
        return undefined;
      }
      if (entry.input.kind === 'gpu-texture') {
        if (entry.generation !== options.getGeneration() || entry.imported === undefined) {
          emitBindStateOnce(entry, 'stale-generation');
          return undefined;
        }
        return {
          kind: 'kernelTexture',
          textureId: entry.imported.kernelTextureId,
          version: entry.version,
        };
      }
      const video = entry.input.source;
      if (slotExternal) {
        const imported = importOnOwningKernel(entry, video);
        if (imported !== 'unsupported') return imported;
      }
      if (
        slotExternal ||
        options.getOwningKernelAssets()?.copyExternalImageToTexture === undefined
      ) {
        return undefined;
      }
      const extent = readVideoSourceExtent(video);
      return extent === undefined
        ? undefined
        : { kind: 'imageSource', source: video, width: extent.width, height: extent.height };
    },
    bindsKernelExternal(source: ExternalTextureSource): boolean {
      const entry = source.owner === ownerId ? entries.get(source.id) : undefined;
      if (entry === undefined || entry.released || entry.input.kind === 'gpu-texture') return false;
      const assets = options.getOwningKernelAssets();
      return assets?.setExternalTexture !== undefined && assets.nativeGpuDevice?.() !== undefined;
    },
    beginFrame(): void {
      if (ownedFrameImports.size > 0) ownedFrameImports = new Map();
    },
    recover(): void {
      ownedFrameImports = new Map();
      ownedImports.clear();
      for (const entry of entries.values()) {
        if (entry.input.kind === 'gpu-texture') {
          dropImported(entry);
        }
      }
    },
    dispose(): void {
      for (const entry of entries.values()) {
        entry.released = true;
        dropImported(entry);
      }
      entries.clear();
      foreignReported.clear();
    },
  };
}

export interface KernelDynamicGeometryController {
  prepareDynamicGeometry(
    input: DynamicGeometryPrepareInput,
  ): Result<DynamicGeometryCandidate, DynamicGeometryError>;
  prepareDynamicGeometryCandidates(
    inputs: readonly DynamicGeometryPrepareInput[],
  ): Result<readonly DynamicGeometryCandidate[], DynamicGeometryError>;
  prepareDynamicGeometryPipelines(
    candidates: readonly DynamicGeometryCandidate[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<Result<void, DynamicGeometryError>>;
  acceptDynamicGeometry(
    candidate: DynamicGeometryCandidate,
    ordering: DynamicGeometryOrdering,
  ): Result<DynamicGeometryCandidate, DynamicGeometryError>;
  acceptDynamicGeometryCandidates(
    candidates: readonly DynamicGeometryCandidate[],
    ordering: DynamicGeometryOrdering,
  ): Result<readonly DynamicGeometryCandidate[], DynamicGeometryError>;
  dynamicGeometryReceipt(candidate: DynamicGeometryCandidate): DynamicGeometryReceipt | undefined;
  isDynamicGeometryCurrent(candidate: DynamicGeometryCandidate): boolean;
  cancelDynamicGeometry(candidate: DynamicGeometryCandidate): Result<void, DynamicGeometryError>;
  retireDynamicGeometry(candidate: DynamicGeometryCandidate): Result<void, DynamicGeometryError>;
  retireSupersededDynamicGeometry(
    candidate: DynamicGeometryCandidate,
    successor: DynamicGeometryCandidate,
  ): Result<void, DynamicGeometryError>;
  prepareMeshResidency(
    world: World,
    meshHandle: AssetHandle<'mesh'>,
  ): Result<PreparedMeshResidency, MeshResidencyError>;
  onFrameSubmitted(
    world: World,
    frame: {
      readonly frameId: number;
      readonly deviceGeneration: number;
      readonly completed?: Promise<unknown>;
    },
  ): void;
  validateWorldForDraw(world: World): boolean;
  warmWorldMeshes(world: World): void;
  inspect(): ReturnType<ReturnType<typeof createDynamicGeometryLifecycle>['inspect']>;
  reset(): void;
}

function buildCandidateWarmWgsl(layouts: readonly GPUVertexBufferLayout[]): string {
  const inputs: string[] = [];
  const exprs: string[] = [];
  for (const buf of layouts) {
    for (const attr of buf.attributes) {
      const loc = attr.shaderLocation;
      const fmt = attr.format;
      const vName = loc === 13 ? 'color' : `v_${loc}`;
      if (fmt === 'uint32') {
        inputs.push(`  @location(${loc}) ${vName}: u32,`);
        exprs.push(`f32(${vName} & 1u) * 1e-7`);
      } else if (fmt.startsWith('uint32x')) {
        const n = fmt.slice('uint32x'.length);
        inputs.push(`  @location(${loc}) ${vName}: vec${n}<u32>,`);
        exprs.push(`f32(${vName}.x & 1u) * 1e-7`);
      } else if (fmt === 'float32') {
        inputs.push(`  @location(${loc}) ${vName}: f32,`);
        exprs.push(`${vName} * 1e-7`);
      } else if (fmt.startsWith('float32x')) {
        const n = fmt.slice('float32x'.length);
        inputs.push(`  @location(${loc}) ${vName}: vec${n}<f32>,`);
        exprs.push(`${vName}.x * 1e-7`);
      }
    }
  }
  const sum = exprs.length > 0 ? exprs.join(' + ') : '0.0';
  const inBlock = inputs.join('\n');
  return `@vertex
fn vs_main(
${inBlock}
) -> @builtin(position) vec4<f32> {
  return vec4<f32>(${sum}, 0.0, 0.5, 1.0);
}

@vertex
fn vs_shadow(
${inBlock}
) -> @builtin(position) vec4<f32> {
  return vec4<f32>(${sum}, 0.0, 0.5, 1.0);
}

@fragment
fn fs_gbuffer() -> @location(0) vec4<f32> {
  return vec4<f32>(0.0, 0.0, 0.0, 1.0);
}
`;
}

function serializeCandidateLayoutKey(layouts: readonly GPUVertexBufferLayout[]): string {
  return layouts
    .map(
      (b) =>
        `${b.arrayStride}:${Array.from(b.attributes)
          .map((a) => `${a.shaderLocation}@${a.offset}:${a.format}`)
          .join(',')}`,
    )
    .join('|');
}

function raceWithAbort<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<{ readonly aborted: true } | { readonly aborted: false; readonly value: T }> {
  if (signal === undefined) {
    return work.then((value) => ({ aborted: false as const, value }));
  }
  if (signal.aborted) {
    return Promise.resolve({ aborted: true as const });
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve({ aborted: true as const });
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve({ aborted: false as const, value });
      },
      (errObj) => {
        signal.removeEventListener('abort', onAbort);
        reject(errObj);
      },
    );
  });
}

export function createKernelDynamicGeometryController(options: {
  readonly getGeneration: () => number;
  readonly getAttachedWorld: () => World | undefined;
  readonly getAssets: () => AssetRegistry;
  readonly getNativeDevice?: () => GPUDevice | undefined;
  readonly getRenderPath?: () => 'forward' | 'deferred' | undefined;
  readonly maxMeshBytes?: number | undefined;
}): KernelDynamicGeometryController {
  let lifecycle = createDynamicGeometryLifecycle(undefined, options.maxMeshBytes);
  const candidateMeshes = new Map<
    string | number,
    { readonly mesh: MeshAsset; readonly revision: number | undefined }
  >();
  let warmCacheGen = -1;
  const warmedPipelines = new Map<string, Promise<GPURenderPipeline>>();
  const warmSyncKeys = new Set<string>();
  const warmModules = new Map<string, GPUShaderModule>();
  const warmedMeshHandles = new WeakMap<object, Set<number>>();
  const pendingByWorld = new WeakMap<
    object,
    Array<{ readonly candidate: DynamicGeometryCandidate; readonly fixedStep: number | undefined }>
  >();

  const resolveRegistry = (world: World): AssetRegistry =>
    (world as World & { readonly assets?: AssetRegistry }).assets ?? options.getAssets();

  const readMeshAndRevision = (
    world: World,
    meshHandle: AssetHandle<'mesh'>,
  ): { readonly mesh: MeshAsset; readonly revision: number | undefined } => {
    const registry = resolveRegistry(world);
    const revRes = registry.revision(meshHandle as never);
    const readRes = registry.read(meshHandle as never);
    if (readRes.ok && readRes.value !== null && typeof readRes.value === 'object') {
      return {
        mesh: readRes.value as MeshAsset,
        revision: revRes.ok ? revRes.value : undefined,
      };
    }
    return {
      mesh: {
        kind: 'mesh',
        attributes: { position: new Float32Array(0) },
        submeshes: [],
        materialSlots: [],
      } as unknown as MeshAsset,
      revision: revRes.ok ? revRes.value : undefined,
    };
  };

  const readMesh = (world: World, meshHandle: AssetHandle<'mesh'>): MeshAsset =>
    readMeshAndRevision(world, meshHandle).mesh;

  const deriveWarmLayouts = (
    mesh: MeshAsset,
  ): {
    readonly colorLayouts: GPUVertexBufferLayout[];
    readonly shadowLayouts: GPUVertexBufferLayout[];
  } => {
    const sourceLayout = deriveVertexLayoutProjection(mesh.attributes);
    const count = deriveVertexCount(mesh.vertices, sourceLayout);
    const projected =
      count === undefined ? undefined : projectStaticMeshVertexStreams(sourceLayout, count);
    if (projected !== undefined) {
      const streams = deriveVertexBufferLayoutFromProjection(
        projected.layout,
      ) as unknown as GPUVertexBufferLayout[];
      return { colorLayouts: streams, shadowLayouts: streams.slice(0, 2) };
    }
    const fallback = deriveVertexBufferLayout(
      mesh.attributes,
    ) as unknown as GPUVertexBufferLayout[];
    return { colorLayouts: fallback, shadowLayouts: fallback };
  };

  const resetWarmCacheIfNeeded = (): void => {
    const gen = options.getGeneration();
    if (warmCacheGen !== gen) {
      warmCacheGen = gen;
      warmedPipelines.clear();
      warmSyncKeys.clear();
      warmModules.clear();
    }
  };

  const getOrCreateWarmModule = (
    device: GPUDevice,
    lKey: string,
    layouts: readonly GPUVertexBufferLayout[],
  ): GPUShaderModule => {
    let mod = warmModules.get(lKey);
    if (mod === undefined) {
      mod = device.createShaderModule({
        label: 'forgeax::default-standard-pbr-layout-warm',
        code: buildCandidateWarmWgsl(layouts),
      });
      warmModules.set(lKey, mod);
    }
    return mod;
  };

  const validateCandidateTargetCurrent = (
    candidate: DynamicGeometryCandidate,
    world: World,
  ): DynamicGeometryError | undefined => {
    const recorded = candidateMeshes.get(candidate.candidateId);
    if (recorded?.revision !== undefined && candidate.meshHandle !== undefined) {
      const rev = resolveRegistry(world).revision(candidate.meshHandle as never);
      if (!rev.ok || rev.value !== recorded.revision) {
        return {
          code: 'dynamic-geometry-stale',
          message: 'Candidate MeshAsset revision changed after preparation',
        } as unknown as DynamicGeometryError;
      }
    }
    if (candidate.materialIdentity !== undefined && candidate.entity !== undefined) {
      const mr = world.get(candidate.entity as unknown as EntityHandle, MeshRenderer);
      const firstMat = mr.ok ? mr.value.materials[0] : undefined;
      if (firstMat === undefined || String(firstMat) !== candidate.materialIdentity) {
        return {
          code: 'dynamic-geometry-stale',
          message: 'Candidate entity materialIdentity changed after preparation',
        } as unknown as DynamicGeometryError;
      }
    }
    return undefined;
  };

  const toContentInput = (input: DynamicGeometryPrepareInput) => {
    const info = readMeshAndRevision(input.world as World, input.meshHandle);
    return {
      content: { ...input, mesh: info.mesh, admittedMesh: true as const },
      revision: info.revision,
    };
  };

  const applyAcceptedMeshToWorld = (
    candidate: DynamicGeometryCandidate,
    ordering: DynamicGeometryOrdering,
  ): void => {
    if (candidate.entity === undefined || candidate.meshHandle === undefined) return;
    const world = ordering.world as World;
    const entity = candidate.entity as unknown as EntityHandle;
    const existing = world.get(entity, MeshFilter);
    if (existing.ok) {
      world.set(entity, MeshFilter, {
        ...existing.value,
        assetHandle: candidate.meshHandle,
      });
    }
    const bucket = pendingByWorld.get(ordering.world) ?? [];
    bucket.push({ candidate, fixedStep: ordering.fixedStep });
    pendingByWorld.set(ordering.world, bucket);
  };

  return {
    validateWorldForDraw(world) {
      if (world.execution.health !== 'healthy') return false;
      if (world.hasResource(PhysicsWorldResource)) {
        const physics = world.getResource(PhysicsWorldResource);
        if (physics.getDerivedRecoveryState?.() === 'rebuild-required') return false;
        const pending = pendingByWorld.get(world);
        if (pending !== undefined) {
          for (const entry of pending) {
            const pe = entry.candidate.physicsEntity;
            if (pe !== undefined && physics.getDerivedAdmission?.(pe) !== undefined) {
              return false;
            }
          }
        }
      }
      return true;
    },
    warmWorldMeshes(world) {
      const device = options.getNativeDevice?.();
      if (device === undefined || typeof device.createRenderPipeline !== 'function') return;
      resetWarmCacheIfNeeded();
      let seen = warmedMeshHandles.get(world);
      if (seen === undefined) {
        seen = new Set<number>();
        warmedMeshHandles.set(world, seen);
      }
      const q = world.query({ read: [MeshFilter] });
      if (!q.ok) return;
      q.value.forEach((row) => {
        const handle = row.get(MeshFilter).assetHandle;
        const hNum = Number(handle);
        if (hNum <= 0 || seen.has(hNum)) return;
        seen.add(hNum);
        const mesh = readMesh(world, handle as AssetHandle<'mesh'>);
        if (mesh.attributes.color === undefined) return;
        const { colorLayouts, shadowLayouts } = deriveWarmLayouts(mesh);
        if (colorLayouts.length === 0) return;
        const lKey = serializeCandidateLayoutKey(colorLayouts);
        if (warmSyncKeys.has(lKey)) return;
        warmSyncKeys.add(lKey);
        const mod = getOrCreateWarmModule(device, lKey, colorLayouts);
        device.createRenderPipeline({
          label: 'forgeax::default-standard-pbr-warm',
          layout: 'auto',
          vertex: { module: mod, entryPoint: 'vs_main', buffers: colorLayouts },
          fragment: {
            module: mod,
            entryPoint: 'fs_gbuffer',
            targets: [{ format: 'rgba16float' }],
          },
          primitive: { topology: 'triangle-list', cullMode: 'back' },
          depthStencil: {
            format: 'depth32float',
            depthWriteEnabled: true,
            depthCompare: 'less-equal',
          },
        });
        const shMod = getOrCreateWarmModule(
          device,
          serializeCandidateLayoutKey(shadowLayouts),
          shadowLayouts,
        );
        device.createRenderPipeline({
          label: 'forgeax::default-shadow-caster-warm',
          layout: 'auto',
          vertex: { module: shMod, entryPoint: 'vs_shadow', buffers: shadowLayouts },
          primitive: { topology: 'triangle-list', cullMode: 'back' },
          depthStencil: {
            format: 'depth32float',
            depthWriteEnabled: true,
            depthCompare: 'less-equal',
          },
        });
      });
    },
    prepareDynamicGeometry(input) {
      const { content, revision } = toContentInput(input);
      const res = lifecycle.prepare(content, options.getGeneration());
      if (res.ok) candidateMeshes.set(res.value.candidateId, { mesh: content.mesh, revision });
      return res;
    },
    prepareDynamicGeometryCandidates(inputs) {
      const built = inputs.map(toContentInput);
      const contents = built.map((b) => b.content);
      const res = lifecycle.prepareCandidates(contents, options.getGeneration());
      if (res.ok) {
        for (let i = 0; i < res.value.length; i++) {
          const cand = res.value[i];
          const item = built[i];
          if (cand !== undefined && item !== undefined) {
            candidateMeshes.set(cand.candidateId, {
              mesh: item.content.mesh,
              revision: item.revision,
            });
          }
        }
      }
      return res;
    },
    async prepareDynamicGeometryPipelines(candidates, opts) {
      if (opts?.signal?.aborted) {
        return err({
          code: 'dynamic-geometry-preparation-cancelled',
          message: 'Dynamic geometry pipeline preparation was cancelled',
        } as unknown as DynamicGeometryError);
      }
      const device = options.getNativeDevice?.();
      if (device !== undefined && typeof device.createRenderPipelineAsync === 'function') {
        resetWarmCacheIfNeeded();
        const renderPath = options.getRenderPath?.() ?? 'forward';
        const tasks: Promise<GPURenderPipeline>[] = [];
        for (const candidate of candidates) {
          const entry = candidateMeshes.get(candidate.candidateId);
          if (entry === undefined) continue;
          const { colorLayouts, shadowLayouts } = deriveWarmLayouts(entry.mesh);
          if (colorLayouts.length === 0) continue;
          const lKey = serializeCandidateLayoutKey(colorLayouts);
          const mod = getOrCreateWarmModule(device, lKey, colorLayouts);
          const colorLabel =
            renderPath === 'deferred'
              ? 'forgeax::candidate-gbuffer-warm'
              : 'forgeax::default-standard-pbr-warm';
          const colorKey = `${lKey}|${renderPath}`;
          let pColor = warmedPipelines.get(colorKey);
          if (pColor === undefined) {
            pColor = device.createRenderPipelineAsync({
              label: colorLabel,
              layout: 'auto',
              vertex: { module: mod, entryPoint: 'vs_main', buffers: colorLayouts },
              fragment: {
                module: mod,
                entryPoint: 'fs_gbuffer',
                targets: [{ format: 'rgba16float' }],
              },
              primitive: { topology: 'triangle-list', cullMode: 'back' },
              depthStencil: {
                format: 'depth32float',
                depthWriteEnabled: true,
                depthCompare: 'less-equal',
              },
            });
            warmedPipelines.set(colorKey, pColor);
          }
          tasks.push(pColor);
          const shKey = serializeCandidateLayoutKey(shadowLayouts);
          const shMod = getOrCreateWarmModule(device, shKey, shadowLayouts);
          const shadowKey = `${shKey}|shadow`;
          let pShadow = warmedPipelines.get(shadowKey);
          if (pShadow === undefined) {
            pShadow = device.createRenderPipelineAsync({
              label: 'forgeax::default-shadow-caster-warm',
              layout: 'auto',
              vertex: { module: shMod, entryPoint: 'vs_shadow', buffers: shadowLayouts },
              primitive: { topology: 'triangle-list', cullMode: 'back' },
              depthStencil: {
                format: 'depth32float',
                depthWriteEnabled: true,
                depthCompare: 'less-equal',
              },
            });
            warmedPipelines.set(shadowKey, pShadow);
          }
          tasks.push(pShadow);
        }
        if (tasks.length > 0) {
          const raced = await raceWithAbort(Promise.all(tasks), opts?.signal);
          if (raced.aborted) {
            return err({
              code: 'dynamic-geometry-preparation-cancelled',
              message: 'Dynamic geometry pipeline preparation was cancelled',
            } as unknown as DynamicGeometryError);
          }
        }
      }
      return ok(undefined);
    },
    acceptDynamicGeometry(candidate, ordering) {
      const staleErr = validateCandidateTargetCurrent(candidate, ordering.world as World);
      if (staleErr !== undefined) return err(staleErr);
      const res = lifecycle.accept(candidate, ordering);
      if (res.ok) applyAcceptedMeshToWorld(res.value, ordering);
      return res;
    },
    acceptDynamicGeometryCandidates(candidates, ordering) {
      const world = ordering.world as World;
      for (const candidate of candidates) {
        const staleErr = validateCandidateTargetCurrent(candidate, world);
        if (staleErr !== undefined) return err(staleErr);
      }
      const res = lifecycle.acceptCandidates(candidates, ordering);
      if (res.ok) {
        for (const accepted of res.value) applyAcceptedMeshToWorld(accepted, ordering);
      }
      return res;
    },
    dynamicGeometryReceipt(candidate) {
      return lifecycle.receipt(candidate);
    },
    isDynamicGeometryCurrent(candidate) {
      return (
        candidate.generation === options.getGeneration() &&
        (candidate.state === 'prepared' ||
          candidate.state === 'accepted' ||
          candidate.state === 'published')
      );
    },
    cancelDynamicGeometry(candidate) {
      return lifecycle.cancel(candidate);
    },
    retireDynamicGeometry(candidate) {
      const receipt = lifecycle.receipt(candidate);
      const res = lifecycle.retire(candidate);
      if (res.ok) {
        const done = receipt?.frame?.completed;
        if (done !== undefined) {
          void done.finally(() => {
            lifecycle.finalizeRetirement(candidate);
            candidateMeshes.delete(candidate.candidateId);
          });
        } else {
          lifecycle.finalizeRetirement(candidate);
          candidateMeshes.delete(candidate.candidateId);
        }
      }
      return res;
    },
    retireSupersededDynamicGeometry(candidate, _successor) {
      const receipt = lifecycle.receipt(candidate);
      const res = lifecycle.retire(candidate);
      if (res.ok) {
        const done = receipt?.frame?.completed;
        if (done !== undefined) {
          void done.finally(() => {
            lifecycle.finalizeRetirement(candidate);
            candidateMeshes.delete(candidate.candidateId);
          });
        } else {
          lifecycle.finalizeRetirement(candidate);
          candidateMeshes.delete(candidate.candidateId);
        }
      }
      return res;
    },
    prepareMeshResidency(world, meshHandle) {
      const mesh = readMesh(world, meshHandle);
      const byteLength = mesh.attributes.position?.byteLength ?? 0;
      return ok({
        meshHandle,
        generation: options.getGeneration(),
        byteLength,
        ready: true,
      } as unknown as PreparedMeshResidency);
    },
    onFrameSubmitted(world, frame) {
      const bucket = pendingByWorld.get(world);
      if (bucket === undefined || bucket.length === 0) return;
      pendingByWorld.delete(world);
      const consumed = new Set(bucket.map((entry) => entry.candidate.candidateId));
      let fixedStep: number | undefined;
      for (const entry of bucket) {
        if (entry.fixedStep !== undefined) {
          fixedStep =
            fixedStep === undefined ? entry.fixedStep : Math.max(fixedStep, entry.fixedStep);
        }
      }
      lifecycle.publishFrame(
        frame,
        world,
        fixedStep,
        (candidate) => consumed.has(candidate.candidateId),
        () => 'gpu',
      );
    },
    inspect() {
      return lifecycle.inspect();
    },
    reset() {
      lifecycle.dispose();
      lifecycle = createDynamicGeometryLifecycle(undefined, options.maxMeshBytes);
      candidateMeshes.clear();
      warmCacheGen = -1;
      warmedPipelines.clear();
      warmSyncKeys.clear();
      warmModules.clear();
    },
  };
}

export interface NonBlockingShaderManifestHandle {
  isReady(): boolean;
  readonly initialization: Promise<Result<void, RenderError>>;
}

export function startNonBlockingShaderManifest(
  bundler:
    | {
        readonly shaderManifestUrl?: string | undefined;
        readonly readShaderManifest?: ((url: string) => Promise<string>) | undefined;
      }
    | undefined,
  onManifestText?: ((text: string) => void) | undefined,
): NonBlockingShaderManifestHandle {
  const url = bundler?.shaderManifestUrl;
  const reader = bundler?.readShaderManifest;
  if (url === undefined || reader === undefined) {
    return {
      isReady: () => true,
      initialization: Promise.resolve(ok(undefined)),
    };
  }
  let ready = false;
  let pending: Promise<string>;
  try {
    pending = Promise.resolve(reader(url));
  } catch (cause) {
    ready = true;
    return {
      isReady: () => true,
      initialization: Promise.resolve(
        err({
          code: 'shader-manifest-load-failed',
          message: cause instanceof Error ? cause.message : String(cause),
          detail: { url, cause },
        } as unknown as RenderError),
      ),
    };
  }
  const initialization: Promise<Result<void, RenderError>> = pending
    .then((text) => {
      onManifestText?.(text);
      ready = true;
      return ok(undefined);
    })
    .catch((cause: unknown) => {
      ready = true;
      return err({
        code: 'shader-manifest-load-failed',
        message: cause instanceof Error ? cause.message : String(cause),
        detail: { url, cause },
      } as unknown as RenderError);
    });
  return {
    isReady: () => ready,
    initialization,
  };
}

export function validateUiRgba8PaintBytes(
  pixels: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
): Uint8Array {
  const expected = Math.max(1, width | 0) * Math.max(1, height | 0) * 4;
  if (pixels.byteLength !== expected) {
    throw new Error(
      `UI paint must return tightly packed premultiplied sRGB RGBA8 (${expected} bytes for ${width}x${height}, received ${pixels.byteLength})`,
    );
  }
  return pixels instanceof Uint8Array
    ? pixels
    : new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
}

function float32ToFloat16Bits(value: number): number {
  if (value <= 0) return 0;
  if (value >= 65504) return 0x7bff;
  const exp = Math.floor(Math.log2(value));
  const biased = exp + 15;
  if (biased <= 0) return Math.round(value * 16777216) & 0x03ff;
  const mantissa = Math.round((value / 2 ** exp - 1) * 1024);
  if (mantissa >= 1024) return ((biased + 1) << 10) & 0x7fff;
  return ((biased << 10) | (mantissa & 0x03ff)) & 0x7fff;
}

export function normalizeLinearHdrReadback(rb: {
  readonly width: number;
  readonly height: number;
  readonly format: GPUTextureFormat;
  readonly pixels: Uint8Array;
}): {
  readonly width: number;
  readonly height: number;
  readonly format: GPUTextureFormat;
  readonly pixels: Uint8Array;
} {
  if (rb.format === 'rgba16float') return rb;
  const swapRb = rb.format === 'bgra8unorm' || rb.format === 'bgra8unorm-srgb';
  const srcRowBytes = rb.height > 0 ? Math.floor(rb.pixels.byteLength / rb.height) : rb.width * 4;
  const out = new Uint8Array(rb.width * rb.height * 8);
  const view = new DataView(out.buffer);
  for (let y = 0; y < rb.height; y++) {
    const sRow = y * srcRowBytes;
    const dRow = y * rb.width * 8;
    for (let x = 0; x < rb.width; x++) {
      const s = sRow + x * 4;
      const d = dRow + x * 8;
      const r = (rb.pixels[s + (swapRb ? 2 : 0)] ?? 0) / 255;
      const g = (rb.pixels[s + 1] ?? 0) / 255;
      const b = (rb.pixels[s + (swapRb ? 0 : 2)] ?? 0) / 255;
      const a = (rb.pixels[s + 3] ?? 255) / 255;
      view.setUint16(d, float32ToFloat16Bits(r), true);
      view.setUint16(d + 2, float32ToFloat16Bits(g), true);
      view.setUint16(d + 4, float32ToFloat16Bits(b), true);
      view.setUint16(d + 6, float32ToFloat16Bits(a), true);
    }
  }
  return { width: rb.width, height: rb.height, format: 'rgba16float', pixels: out };
}

export interface KernelCompatCurrentFrameObservation {
  readonly bytes: Uint8Array;
  readonly metadata: {
    readonly frameId: number;
    readonly format: GPUTextureFormat;
    readonly colorSpace: 'linear' | 'srgb';
    readonly size: { readonly width: number; readonly height: number };
    readonly pipelineId: 'forgeax::standard';
    readonly backendId: 'webgpu' | 'wgpu-webgl2';
    readonly usage: number;
    readonly lifetime: { readonly state: 'active' };
  };
}

export async function observeCurrentCompatFrame(params: {
  readonly state: 'alive' | 'device-lost' | 'recovering' | 'disposed';
  readonly semantic: string;
  readonly world: World | undefined;
  readonly width: number;
  readonly height: number;
  readonly frameId: number;
  readonly elapsedSeconds: number;
  readonly backendId: 'webgpu' | 'wgpu-webgl2';
  readonly allocateTicketId: () => number;
  readonly renderWithTicket: (
    world: World,
    ticket: {
      readonly width: number;
      readonly height: number;
      readonly elapsedSeconds: number;
      readonly readbackTicketId?: number;
      readonly hdrReadbackTicketId?: number;
      readonly ldrReadbackTicketId?: number;
    },
  ) => Result<unknown, { readonly message: string }>;
  readonly readbackTicket: (ticketId: number) => Promise<
    Result<
      {
        readonly width: number;
        readonly height: number;
        readonly format: GPUTextureFormat;
        readonly pixels: Uint8Array;
      },
      { readonly message: string }
    >
  >;
}): Promise<Result<KernelCompatCurrentFrameObservation, RenderError>> {
  if (params.state !== 'alive' || params.world === undefined || params.frameId <= 0) {
    return err({
      code: 'observation-unavailable',
      message: 'No current rendered frame is available for observation',
      expected: 'at least one submitted frame on a live renderer',
      hint: 'draw a frame before calling observeCurrentFrame',
      detail: { reason: 'no-current-frame', recovery: 'draw-frame' },
    } as unknown as RenderError);
  }
  const ticketId = params.allocateTicketId();
  const submitRes = params.renderWithTicket(params.world, {
    width: params.width,
    height: params.height,
    elapsedSeconds: params.elapsedSeconds,
    ...(params.semantic === 'linear-hdr'
      ? { hdrReadbackTicketId: ticketId }
      : params.semantic === 'linear-ldr'
        ? { ldrReadbackTicketId: ticketId }
        : { readbackTicketId: ticketId }),
  });
  if (!submitRes.ok) {
    return err({
      code: 'observation-readback-failed',
      message: submitRes.error.message,
      expected: 'frame observation render pass to succeed',
      hint: submitRes.error.message,
      detail: { reason: 'submit-failed', recovery: 'retry' },
    } as unknown as RenderError);
  }
  const rbRes = await params.readbackTicket(ticketId);
  if (!rbRes.ok) {
    return err({
      code: 'observation-readback-failed',
      message: rbRes.error.message,
      expected: 'GPU readback ticket to complete',
      hint: rbRes.error.message,
      detail: { reason: 'readback-failed', recovery: 'retry' },
    } as unknown as RenderError);
  }
  const resolved =
    params.semantic === 'linear-hdr' ? normalizeLinearHdrReadback(rbRes.value) : rbRes.value;
  return ok({
    bytes: resolved.pixels,
    metadata: {
      frameId: Math.max(0, params.frameId - 1),
      format: resolved.format,
      colorSpace:
        params.semantic === 'linear-hdr' || params.semantic === 'linear-ldr' ? 'linear' : 'srgb',
      size: { width: resolved.width, height: resolved.height },
      pipelineId: 'forgeax::standard',
      backendId: params.backendId,
      usage: 0x10 | 0x01,
      lifetime: { state: 'active' },
    },
  });
}

export interface KernelFrameRetentionSnapshot {
  readonly deltaGraphCompilations: number;
  readonly deltaShadowCacheHits: number;
  readonly preparedAssemblyHits: number;
  readonly dirtyMaterials: number;
  readonly shadowCascadeCount: number;
}

export interface KernelFrameRetentionTracker {
  beforeDraw(host: KernelRenderHost): void;
  afterDraw(host: KernelRenderHost, world: World | undefined, fallbackAssets: AssetRegistry): void;
  snapshot(): KernelFrameRetentionSnapshot;
  reset(): void;
}

const EMPTY_FRAME_RETENTION: KernelFrameRetentionSnapshot = Object.freeze({
  deltaGraphCompilations: 0,
  deltaShadowCacheHits: 0,
  preparedAssemblyHits: 0,
  dirtyMaterials: 0,
  shadowCascadeCount: 0,
});

function readAssetRevision(registry: unknown, handle: AssetHandle): number {
  const candidate = registry as {
    readonly revision?: (assetHandle: AssetHandle) => Result<number, unknown>;
  };
  if (typeof candidate.revision !== 'function') return 0;
  const rev = candidate.revision(handle);
  return rev.ok ? rev.value : 0;
}

function countWorldShadowCascades(world: World | undefined): number {
  if (world === undefined) return 0;
  const query = world.query({ read: [DirectionalLight] });
  if (!query.ok) return 0;
  let cascades = 0;
  query.value.forEach((row) => {
    const light = row.get(DirectionalLight);
    if (!light.castShadow) return;
    const raw = Number(light.cascadeCount ?? 3);
    cascades += Number.isFinite(raw) && raw > 0 ? Math.min(4, Math.trunc(raw)) : 3;
  });
  return cascades;
}

export function createKernelFrameRetentionTracker(): KernelFrameRetentionTracker {
  let prevGraphCompilations = 0;
  let prevShadowCacheHits = 0;
  const prevMaterialRevisions = new Map<number, number>();
  let lastSnapshot: KernelFrameRetentionSnapshot = EMPTY_FRAME_RETENTION;

  return {
    beforeDraw(host) {
      const stats = host.stats();
      prevGraphCompilations = stats.graphCompilations;
      prevShadowCacheHits = stats.shadowCacheHits;
    },
    afterDraw(host, world, fallbackAssets) {
      const stats = host.stats();
      // Distinct materials of the rendered entities, as tracked by the scene source.
      const materialUse = host.ecsSource.materialUse;
      const registry = world?.assets ?? fallbackAssets;
      let preparedAssemblyHits = 0;
      let dirtyMaterials = 0;
      for (const handle of materialUse.materials()) {
        const revision = readAssetRevision(registry, handle as AssetHandle);
        if (prevMaterialRevisions.get(handle) === revision) {
          preparedAssemblyHits += 1;
        } else {
          dirtyMaterials += 1;
          prevMaterialRevisions.set(handle, revision);
        }
      }
      // Drop revisions of materials that left the scene once they outnumber the live set.
      if (prevMaterialRevisions.size > 2 * materialUse.materialCount + 64) {
        const live = new Set(materialUse.materials());
        for (const handle of prevMaterialRevisions.keys()) {
          if (!live.has(handle)) prevMaterialRevisions.delete(handle);
        }
      }
      lastSnapshot = Object.freeze({
        deltaGraphCompilations: Math.max(0, stats.graphCompilations - prevGraphCompilations),
        deltaShadowCacheHits: Math.max(0, stats.shadowCacheHits - prevShadowCacheHits),
        preparedAssemblyHits,
        dirtyMaterials,
        shadowCascadeCount: countWorldShadowCascades(world),
      });
    },
    snapshot() {
      return lastSnapshot;
    },
    reset() {
      prevGraphCompilations = 0;
      prevShadowCacheHits = 0;
      prevMaterialRevisions.clear();
      lastSnapshot = EMPTY_FRAME_RETENTION;
    },
  };
}

function isFiniteBounds3(
  min: readonly [number, number, number],
  max: readonly [number, number, number],
): boolean {
  for (let i = 0; i < 3; i++) {
    const lo = min[i];
    const hi = max[i];
    if (lo === undefined || hi === undefined || !Number.isFinite(lo) || !Number.isFinite(hi)) {
      return false;
    }
    if (lo > hi) return false;
  }
  return true;
}

function readExplicitMeshBounds(mesh: MeshAsset): RenderSceneBounds | undefined {
  const existing = (
    mesh as {
      readonly bounds?: {
        readonly min?: readonly [number, number, number];
        readonly max?: readonly [number, number, number];
      };
    }
  ).bounds;
  if (existing?.min === undefined || existing.max === undefined) return undefined;
  if (!isFiniteBounds3(existing.min, existing.max)) return undefined;
  return {
    min: [existing.min[0], existing.min[1], existing.min[2]],
    max: [existing.max[0], existing.max[1], existing.max[2]],
  };
}

function computeMeshLocalBounds(mesh: MeshAsset): RenderSceneBounds | undefined {
  const explicit = readExplicitMeshBounds(mesh);
  if (explicit !== undefined) return explicit;
  const win = meshAttributeWindow(mesh, 'position');
  if (win === undefined || win.stride <= 0) return undefined;
  const vertexCount = Math.floor((win.data.length - win.offset) / win.stride);
  if (vertexCount <= 0) return undefined;
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  const { data, offset, stride } = win;
  for (let i = 0; i < vertexCount; i++) {
    const base = offset + i * stride;
    const x = data[base] as number;
    const y = data[base + 1] as number;
    const z = data[base + 2] as number;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    minZ = Math.min(minZ, z);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
    maxZ = Math.max(maxZ, z);
  }
  const min: [number, number, number] = [minX, minY, minZ];
  const max: [number, number, number] = [maxX, maxY, maxZ];
  return isFiniteBounds3(min, max) ? { min, max } : undefined;
}

function readEntityWorldMatrix(world: World, entity: EntityHandle): ArrayLike<number> | undefined {
  const gt = world.get(entity, GlobalTransform);
  if (gt.ok && gt.value.world.length >= 16) {
    const m = gt.value.world;
    for (let i = 0; i < 16; i++) {
      if ((m[i] ?? 0) !== 0) return m;
    }
  }
  const tr = world.get(entity, Transform);
  if (!tr.ok) return undefined;
  const qx = tr.value.quat[0] ?? 0;
  const qy = tr.value.quat[1] ?? 0;
  const qz = tr.value.quat[2] ?? 0;
  const qw = tr.value.quat[3] ?? 1;
  const sx = tr.value.scale[0] ?? 1;
  const sy = tr.value.scale[1] ?? 1;
  const sz = tr.value.scale[2] ?? 1;
  const x2 = qx + qx;
  const y2 = qy + qy;
  const z2 = qz + qz;
  const xx = qx * x2;
  const xy = qx * y2;
  const xz = qx * z2;
  const yy = qy * y2;
  const yz = qy * z2;
  const zz = qz * z2;
  const wx = qw * x2;
  const wy = qw * y2;
  const wz = qw * z2;
  return new Float32Array([
    (1 - (yy + zz)) * sx,
    (xy + wz) * sx,
    (xz - wy) * sx,
    0,
    (xy - wz) * sy,
    (1 - (xx + zz)) * sy,
    (yz + wx) * sy,
    0,
    (xz + wy) * sz,
    (yz - wx) * sz,
    (1 - (xx + yy)) * sz,
    0,
    tr.value.pos[0] ?? 0,
    tr.value.pos[1] ?? 0,
    tr.value.pos[2] ?? 0,
    1,
  ]);
}

function transformBoundsByMat4(
  local: RenderSceneBounds,
  m: ArrayLike<number>,
): RenderSceneBounds | undefined {
  const xs = [local.min[0], local.max[0]];
  const ys = [local.min[1], local.max[1]];
  const zs = [local.min[2], local.max[2]];
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  const m0 = Number(m[0]);
  const m1 = Number(m[1]);
  const m2 = Number(m[2]);
  const m4 = Number(m[4]);
  const m5 = Number(m[5]);
  const m6 = Number(m[6]);
  const m8 = Number(m[8]);
  const m9 = Number(m[9]);
  const m10 = Number(m[10]);
  const m12 = Number(m[12]);
  const m13 = Number(m[13]);
  const m14 = Number(m[14]);
  for (const x of xs) {
    for (const y of ys) {
      for (const z of zs) {
        const wx = m0 * x + m4 * y + m8 * z + m12;
        const wy = m1 * x + m5 * y + m9 * z + m13;
        const wz = m2 * x + m6 * y + m10 * z + m14;
        minX = Math.min(minX, wx);
        minY = Math.min(minY, wy);
        minZ = Math.min(minZ, wz);
        maxX = Math.max(maxX, wx);
        maxY = Math.max(maxY, wy);
        maxZ = Math.max(maxZ, wz);
      }
    }
  }
  const min: [number, number, number] = [minX, minY, minZ];
  const max: [number, number, number] = [maxX, maxY, maxZ];
  return isFiniteBounds3(min, max) ? { min, max } : undefined;
}

export function computeEntityWorldBounds(
  world: World,
  entity: EntityHandle,
  fallbackAssets: AssetRegistry,
  matrixOverride?: ArrayLike<number> | undefined,
): RenderSceneBounds | undefined {
  const filter = world.get(entity, MeshFilter);
  if (!filter.ok) return undefined;
  const registry = (world.assets ?? fallbackAssets) as {
    readonly read?: (handle: AssetHandle) => Result<unknown, unknown>;
  };
  if (typeof registry.read !== 'function') return undefined;
  const meshRes = registry.read(filter.value.assetHandle as AssetHandle);
  if (!meshRes.ok) return undefined;
  const mesh = meshRes.value as MeshAsset | undefined;
  if (mesh === undefined || mesh.kind !== 'mesh') return undefined;
  const local = computeMeshLocalBounds(mesh);
  if (local === undefined) return undefined;
  const matrix = matrixOverride ?? readEntityWorldMatrix(world, entity);
  if (matrix === undefined) return local;
  return transformBoundsByMat4(local, matrix);
}

export interface EvaluatedPublishedFeatureFeedback {
  readonly identity: string;
  readonly feedback: unknown;
}

export function evaluatePublishedFeatures(params: {
  readonly rows: readonly {
    readonly identity: string;
    readonly data: unknown;
    readonly failure?: unknown;
  }[];
  readonly installedFeatures: readonly RenderFeature<unknown>[];
  readonly width: number;
  readonly height: number;
  readonly frameNumber: number;
  readonly outputFormat: GPUTextureFormat;
}): readonly EvaluatedPublishedFeatureFeedback[] {
  if (params.rows.length === 0 || params.installedFeatures.length === 0) return [];
  const results: EvaluatedPublishedFeatureFeedback[] = [];
  const planContext = {
    views: [
      {
        identity: 'main',
        render: true,
        width: params.width,
        height: params.height,
        frame: { frameNumber: params.frameNumber, width: params.width, height: params.height },
        targets: [
          {
            name: 'color',
            kind: 'color',
            format: 'rgba16float',
            width: params.width,
            height: params.height,
          },
          {
            name: 'depth',
            kind: 'depth',
            format: 'depth32float',
            width: params.width,
            height: params.height,
          },
          {
            name: 'swapchain',
            kind: 'swapchain',
            format: params.outputFormat,
            width: params.width,
            height: params.height,
          },
        ],
      },
    ],
  };
  for (const row of params.rows) {
    if (row.failure !== undefined) continue;
    const feature = params.installedFeatures.find(
      (candidate) => candidate.identity === row.identity,
    );
    if (feature === undefined || typeof feature.plan !== 'function') continue;
    try {
      const planned = feature.plan(row.data, planContext as never);
      if (planned.ok) {
        results.push({ identity: row.identity, feedback: planned.value.sourceFeedback });
      }
    } catch {
      // Feature plan exceptions are isolated from unrelated publication frames.
    }
  }
  return results;
}

export function worldHasIndirectAmbientSource(world: World | undefined): boolean {
  if (world === undefined) return true;
  for (const comp of [Skylight, AmbientOcclusion, ReflectionProbe] as const) {
    const q = world.query({ with: [comp] });
    if (!q.ok) continue;
    let found = false;
    q.value.forEach(() => {
      found = true;
    });
    if (found) return true;
  }
  return false;
}

export function buildCompatFeatureGraphInspection(
  renderPath: string | undefined,
  kernelTopologyKey: string | undefined,
  compactTopology?:
    | {
        readonly compactGbuffer?: string | undefined;
        readonly compactReceiver?: string | undefined;
      }
    | undefined,
  waterDisplay?: { readonly immersion: 'above' | 'underwater' } | undefined,
  compileSuccesses = 1,
): RenderFeatureGraphInspection {
  const pass = renderPath === 'deferred' ? 'deferredDisplay' : 'forwardDisplay';
  const topologyKey = JSON.stringify({
    pass,
    kernel: kernelTopologyKey ?? '',
    ...(compactTopology !== undefined ? { topology: compactTopology } : {}),
    ...(waterDisplay !== undefined ? { [pass]: { water: waterDisplay } } : {}),
  });
  return Object.freeze({
    planRevision: compileSuccesses,
    signatureValidationCalls: 1,
    signatureValidationBytes: 0,
    signatureValidationChars: 0,
    signatureValidationCpuMs: 0,
    signatureValidationCacheHits: 1,
    signatureValidationCacheMisses: 0,
    ensureCalls: 1,
    reuseHits: 1,
    rebuildAttempts: 0,
    compileAttempts: compileSuccesses,
    compileSuccesses,
    compileFailures: 0,
    validationFailures: 0,
    buildFailures: 0,
    compileCpuMs: 0,
    buildCpuMs: 0,
    compilePrimaryCauses: Object.freeze({}),
    compileChangedDependencies: Object.freeze({}),
    candidatesWithPreparedBatches: 0,
    preparedKeyChanges: 0,
    accepted: compileSuccesses,
    rejected: 0,
    abandoned: 0,
    last: Object.freeze({
      planSignature: pass,
      topologyKey,
      preparedResourceKey: undefined,
    }),
  });
}

export function collectActiveWaterBodyEntities(world: World | undefined): readonly number[] {
  if (world === undefined) return [];
  const q = world.query({ read: [WaterBodyInstance] });
  if (!q.ok) return [];
  const ids: number[] = [];
  q.value.forEach((row) => {
    ids.push(Number(row.entity));
  });
  return ids;
}

/** Reads each body's accepted WaterInfo output generation from the World's water install. */
function waterInfoOutputGenerationOf(world: World | undefined): (bodyEntity: number) => number {
  if (world === undefined || !world.hasResource(WaterInfoOutputGenerations)) return () => 0;
  const read = world.getResource(WaterInfoOutputGenerations);
  return (bodyEntity) => read(bodyEntity) ?? 0;
}

export function buildCompatWaterGraphInspection(params: {
  readonly world: World | undefined;
  readonly frameId: number;
  readonly deviceGeneration: number;
  readonly graphGeneration: number;
  readonly renderPath: string | undefined;
  readonly ssrAdmitted: boolean;
  readonly msaa: boolean;
  readonly motionBlurActive: boolean;
}): Record<string, unknown> | undefined {
  const entities = collectActiveWaterBodyEntities(params.world);
  if (entities.length === 0 || params.world === undefined) return undefined;
  const compact = params.renderPath === 'deferred';
  const ssr = params.ssrAdmitted;
  const forwardSsr = !compact && ssr;
  const msaa = !compact && params.msaa;
  const motion = params.motionBlurActive;

  const innerColorAccesses: { readonly resource: string; readonly usage: string }[] = [
    { resource: compact ? 'hdrp-depth' : 'standard-scene-depth', usage: 'depth-stencil-write' },
  ];
  if (compact && !ssr) {
    innerColorAccesses.push({ resource: 'scene-velocity', usage: 'color-attachment' });
  }
  if (forwardSsr) {
    innerColorAccesses.push(
      { resource: 'hzb', usage: 'sampled-read' },
      { resource: 'water-no-water-raw-depth', usage: 'sampled-read' },
    );
  }
  if (motion) {
    innerColorAccesses.push({
      resource: msaa ? 'standard-scene-temporal' : 'scene-velocity',
      usage: 'color-attachment',
    });
  }

  const passes: {
    readonly name: string;
    readonly kind: string;
    readonly executionIndex: number;
    readonly accesses: readonly { readonly resource: string; readonly usage: string }[];
  }[] = [];
  let execIdx = 0;
  if (compact) {
    passes.push(
      {
        name: 'water-tile-reset',
        kind: 'compute',
        executionIndex: execIdx++,
        accesses: [{ resource: 'water-tile-list', usage: 'storage-write' }],
      },
      {
        name: 'water-tile-classify',
        kind: 'compute',
        executionIndex: execIdx++,
        accesses: [
          { resource: 'hdrp-depth', usage: 'sampled-read' },
          { resource: 'water-tile-list', usage: 'storage-write' },
        ],
      },
      {
        name: 'water-slw-inner-color',
        kind: 'raster',
        executionIndex: execIdx++,
        accesses: innerColorAccesses,
      },
    );
    if (ssr) {
      passes.push({
        name: 'water-ssr-trace',
        kind: 'compute',
        executionIndex: execIdx++,
        accesses: [
          { resource: 'water-tile-list', usage: 'storage-read' },
          { resource: 'hdrp-depth', usage: 'sampled-read' },
          { resource: 'water-ssr-radiance', usage: 'storage-write' },
        ],
      });
    }
    passes.push({
      name: 'water-reflection-composite',
      kind: 'raster',
      executionIndex: execIdx++,
      accesses: ssr ? [{ resource: 'water-ssr-radiance', usage: 'sampled-read' }] : [],
    });
  } else {
    if (msaa) {
      passes.push({
        name: 'water-opaque-msaa-surface-resolve',
        kind: 'compute',
        executionIndex: execIdx++,
        accesses: motion ? [{ resource: 'water-opaque-temporal-msaa', usage: 'sampled-read' }] : [],
      });
    }
    passes.push({
      name: 'water-slw-inner-color',
      kind: 'raster',
      executionIndex: execIdx++,
      accesses: innerColorAccesses,
    });
  }

  const resources: {
    readonly label: string;
    readonly descriptor: { readonly kind: string; readonly format?: string };
  }[] = [];
  if (compact) {
    resources.push(
      { label: 'hdrp-depth', descriptor: { kind: 'texture', format: 'depth32float' } },
      { label: 'water-tile-list', descriptor: { kind: 'buffer' } },
    );
    if (ssr) {
      resources.push({
        label: 'water-ssr-radiance',
        descriptor: { kind: 'texture', format: 'rgba16float' },
      });
    } else {
      resources.push({
        label: 'scene-velocity',
        descriptor: { kind: 'texture', format: 'r32uint' },
      });
    }
  } else {
    if (forwardSsr) {
      resources.push(
        { label: 'hzb', descriptor: { kind: 'texture', format: 'r32float' } },
        {
          label: 'water-no-water-raw-depth',
          descriptor: { kind: 'texture', format: 'depth32float' },
        },
      );
    }
    if (msaa && motion) {
      resources.push({
        label: 'water-opaque-temporal-msaa',
        descriptor: { kind: 'texture', format: 'rgba16float' },
      });
    }
    if (motion) {
      resources.push({
        label: msaa ? 'standard-scene-temporal' : 'scene-velocity',
        descriptor: { kind: 'texture', format: msaa ? 'rgba16float' : 'r32uint' },
      });
    }
  }

  const outputGeneration = waterInfoOutputGenerationOf(params.world);
  const rows = entities.map((entity) => ({
    bodyGuid: `scene-entity:${entity}`,
    frameGeneration: params.frameId,
    outputGeneration: outputGeneration(entity),
  }));

  return {
    generation: params.graphGeneration,
    passes,
    resources,
    waterInfo: [
      {
        viewIdentity: 'primary',
        frameGeneration: params.frameId,
        deviceGeneration: params.deviceGeneration,
        graphResourceVersion: String(params.graphGeneration),
        targets: [],
        rows,
        unavailable: [],
      },
    ],
  };
}

export function buildCompatWaterMeshMaterialBindings(
  world: World | undefined,
  frameId: number,
): readonly {
  readonly entityKey: number;
  readonly bindings: readonly { readonly drawReceipt: { readonly frameId: number } }[];
}[] {
  const entities = collectActiveWaterBodyEntities(world);
  if (entities.length === 0) return Object.freeze([]);
  return Object.freeze(
    entities.map((entityKey) =>
      Object.freeze({
        entityKey,
        bindings: Object.freeze([Object.freeze({ drawReceipt: Object.freeze({ frameId }) })]),
      }),
    ),
  );
}

function makeSubsurfaceDescriptorError(expected: string): RenderError {
  const cause = new Error(expected) as Error & { code: string; expected: string; hint: string };
  cause.code = 'rhi-descriptor-invalid';
  cause.expected = expected;
  cause.hint = expected;
  const outer = new Error(expected) as Error & {
    code: string;
    expected: string;
    hint: string;
    detail: { readonly cause: typeof cause };
  };
  outer.code = 'device-operation-failed';
  outer.expected = expected;
  outer.hint = expected;
  outer.detail = Object.freeze({ cause });
  return outer as unknown as RenderError;
}

export function validateDeferredSubsurfaceScene(
  world: World | undefined,
  fallbackAssets: AssetRegistry,
  renderPath: string | undefined,
): Result<void, RenderError> {
  if (world === undefined || renderPath !== 'deferred') return ok(undefined);
  const registry = (world as World & { readonly assets?: AssetRegistry }).assets ?? fallbackAssets;
  const q = world.query({ read: [MeshRenderer] });
  if (!q.ok) return ok(undefined);
  const distinctProfiles = new Set<string>();
  q.value.forEach((row) => {
    const mats = row.get(MeshRenderer).materials;
    for (let i = 0; i < mats.length; i++) {
      const mh = mats[i];
      if (mh === undefined || Number(mh) === 0) continue;
      const readRes = registry.read(mh as never);
      if (!readRes.ok || readRes.value === null || typeof readRes.value !== 'object') continue;
      const vals = (readRes.value as { readonly values?: Record<string, unknown> }).values;
      const scatterMask = typeof vals?.scatterMask === 'number' ? vals.scatterMask : 0;
      const sssOpacity = typeof vals?.subsurfaceOpacity === 'number' ? vals.subsurfaceOpacity : 0;
      const shape = vals?.profileShapeMm as ArrayLike<number> | undefined;
      const sr = shape !== undefined && shape.length >= 3 ? Number(shape[0]) : 0;
      const sg = shape !== undefined && shape.length >= 3 ? Number(shape[1]) : 0;
      const sb = shape !== undefined && shape.length >= 3 ? Number(shape[2]) : 0;
      const maxShape = Math.max(sr, sg, sb);
      if (sssOpacity > 0.01 || (scatterMask > 0.1 && (shape === undefined || maxShape > 0))) {
        distinctProfiles.add(`${sr.toFixed(4)},${sg.toFixed(4)},${sb.toFixed(4)}`);
      }
    }
  });
  if (distinctProfiles.size === 0) return ok(undefined);
  if (distinctProfiles.size > 16) {
    return err(
      makeSubsurfaceDescriptorError(
        `at most 16 active subsurface profiles per frame (received ${distinctProfiles.size})`,
      ),
    );
  }
  const probeQ = world.query({ with: [ReflectionProbe] });
  if (probeQ.ok) {
    let hasProbe = false;
    probeQ.value.forEach(() => {
      hasProbe = true;
    });
    if (hasProbe) {
      return err(
        makeSubsurfaceDescriptorError(
          'no active ReflectionProbe capture while subsurface diffusion is active',
        ),
      );
    }
  }
  return ok(undefined);
}

export function detectCompactReceiverChannels(world: World | undefined): 'channels' | 'default' {
  if (world === undefined) return 'default';
  const q = world.query({ read: [MeshRenderer] });
  if (!q.ok) return 'default';
  let hasExplicit = false;
  q.value.forEach((row) => {
    if (hasExplicit) return;
    const ch = row.get(MeshRenderer).lightingChannels;
    if (ch !== undefined) {
      const bits = ch >>> 0;
      if (bits !== 0xffff_ffff && bits !== 1) {
        hasExplicit = true;
      }
    }
  });
  return hasExplicit ? 'channels' : 'default';
}

export function validateCompactGbufferScene(
  world: World | undefined,
  fallbackAssets: AssetRegistry,
  renderPath: string | undefined,
  gbufferFormat: string | undefined,
): Result<void, RenderError> {
  if (world === undefined || renderPath !== 'deferred' || gbufferFormat !== 'default') {
    return ok(undefined);
  }
  const registry = (world as World & { readonly assets?: AssetRegistry }).assets ?? fallbackAssets;
  const q = world.query({ read: [MeshRenderer] });
  if (!q.ok) return ok(undefined);
  let hasColoredDielectric = false;
  q.value.forEach((row) => {
    if (hasColoredDielectric) return;
    const mats = row.get(MeshRenderer).materials;
    for (let i = 0; i < mats.length; i++) {
      const mh = mats[i];
      if (mh === undefined || Number(mh) === 0) continue;
      const readRes = registry.read(mh as never);
      if (!readRes.ok || readRes.value === null || typeof readRes.value !== 'object') continue;
      const vals = (readRes.value as { readonly values?: Record<string, unknown> }).values;
      const metallic = typeof vals?.metallic === 'number' ? vals.metallic : 0;
      if (metallic >= 0.99) continue;
      const sc = vals?.specularColor as ArrayLike<number> | undefined;
      if (sc !== undefined && sc.length >= 3) {
        const r = Number(sc[0] ?? 1);
        const g = Number(sc[1] ?? 1);
        const b = Number(sc[2] ?? 1);
        if (Math.abs(r - g) > 1e-4 || Math.abs(g - b) > 1e-4 || Math.abs(r - b) > 1e-4) {
          hasColoredDielectric = true;
          return;
        }
      }
    }
  });
  if (hasColoredDielectric) {
    return err(makeSubsurfaceDescriptorError('a view supported by the Default GBuffer format'));
  }
  return ok(undefined);
}

export function buildCompatRenderGraphAllocation(
  graph:
    | {
        readonly resources?: readonly {
          readonly origin?: string;
          readonly estimatedBytes?: number;
        }[];
      }
    | undefined,
) {
  let liveBytes = 0;
  let resourceCount = 0;
  let importedResourceCount = 0;
  if (graph?.resources !== undefined) {
    for (const r of graph.resources) {
      if (r.origin === 'imported') {
        importedResourceCount += 1;
      } else if (
        r.origin === 'transient' &&
        typeof r.estimatedBytes === 'number' &&
        r.estimatedBytes > 0
      ) {
        liveBytes += r.estimatedBytes;
        resourceCount += 1;
      }
    }
  }
  return Object.freeze({
    unit: 'engine-allocation-bytes' as const,
    physicalResidency: 'unknown' as const,
    liveBytes,
    peakBytes: liveBytes,
    liveCount: resourceCount,
    importedResourceCount,
    unknownByteSizeCount: 0,
    pendingRetirementBytes: 0,
    pendingRetirementCount: 0,
    failedAllocationRollbacks: 0,
    failedAllocationRollbackBytes: 0,
  });
}

const GPU_BUF_MAP_READ = 0x0001;
const GPU_BUF_COPY_DST = 0x0008;

export interface NativeSurfaceReadbackCapture {
  readonly width: number;
  readonly height: number;
  readonly format: GPUTextureFormat;
  readonly bytesPerRow: number;
  readPixels(): Promise<Uint8Array>;
  dispose(): void;
}

/**
 * Encodes a 2D texture-to-buffer copy into an existing `GPUCommandEncoder` so a
 * caller can read back the exact post-composited presentation surface pixels.
 */
export function encodeNativeTextureReadback(
  gpuDevice: GPUDevice,
  encoder: GPUCommandEncoder,
  texture: GPUTexture,
  width: number,
  height: number,
  format: GPUTextureFormat,
): NativeSurfaceReadbackCapture {
  const bytesPerPixel = 4;
  const bytesPerRow = Math.ceil((width * bytesPerPixel) / 256) * 256;
  const byteLength = bytesPerRow * height;
  const staging = gpuDevice.createBuffer({
    label: 'forgeax::ui-surface-readback',
    size: byteLength,
    usage: GPU_BUF_MAP_READ | GPU_BUF_COPY_DST,
  });
  encoder.copyTextureToBuffer(
    { texture, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
    { buffer: staging, bytesPerRow, rowsPerImage: height },
    { width, height, depthOrArrayLayers: 1 },
  );
  let destroyed = false;
  let cached: Promise<Uint8Array> | undefined;
  return {
    width,
    height,
    format,
    bytesPerRow,
    readPixels() {
      if (cached !== undefined) return cached;
      cached = (async () => {
        try {
          await staging.mapAsync(GPU_BUF_MAP_READ);
          const mapped = staging.getMappedRange(0, byteLength);
          const copy = new Uint8Array(byteLength);
          copy.set(new Uint8Array(mapped));
          staging.unmap();
          return copy;
        } finally {
          if (!destroyed) {
            destroyed = true;
            staging.destroy();
          }
        }
      })();
      return cached;
    },
    dispose() {
      if (!destroyed) {
        destroyed = true;
        staging.destroy();
      }
    },
  };
}
