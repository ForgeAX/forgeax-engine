// Internal helper utilities for `createKernelCompatRenderer` covering readback devices,
// pass-name normalization, UI/debug overlay sync, GTAO/profile application, startup budgets,
// offscreen target submission, and boot material shader manifest setup.

import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import {
  Context,
  mountPlugins,
  type Plugin,
  readPluginDescriptor,
  type TargetCapability,
} from '@forgeax/engine-plugin/core';
import {
  AmbientOcclusion,
  Camera,
  DEFAULT_STANDARD_PROFILE,
  type FramebufferSnapshotTicket,
  type FrameDomainObservation,
  type FrameReceipt,
  type FrameReceiptObservation,
  type OutputColorSpace,
  PointLight,
  parseRenderAblation,
  perspective,
  type RenderAblation,
  type RenderError,
  RendererOperationError,
  type RendererOptions,
  type RenderFeature,
  type RenderProfile,
  type RenderTargetReadbackTicket,
  renderAblation,
  Skylight,
  SpotLight,
  setRenderAblation,
  TONEMAP_NONE,
  validateDynamicGeometryMeshBudget,
} from '@forgeax/engine-render';
import type { KernelRenderHost, KernelRenderWorldOptions } from '@forgeax/engine-render/kernel';
import type {
  KernelGraphResourceOrigin,
  PendingFrameSubmission,
} from '@forgeax/engine-render-kernel';
import {
  clampAmbientOcclusionIntensity,
  DEFAULT_BROWSER_TARGET_CAPABILITIES,
  decodeGeometryRoutingPixelReadback,
  qualityAllowsAmbientOcclusion,
  type RenderPluginSlotRegistry,
  renderKernelPlugin,
  resolveAmbientOcclusionEffectiveQuality,
  resolveAmbientOcclusionPassCount,
  resolveAmbientOcclusionShaderLevel,
  SSAO_DEFAULT_BIAS,
  SSAO_DEFAULT_INTENSITY,
  SSAO_DEFAULT_MIP_LEVEL_FACTOR,
  SSAO_DEFAULT_QUALITY,
  SSAO_DEFAULT_RADIUS,
} from '@forgeax/engine-render-kernel';
import { Transform } from '@forgeax/engine-scene';

type CompatBufferHandle = object;
type CompatTextureHandle = GPUTexture;
export interface CompatDeviceHandle {
  createCommandEncoder(desc?: { readonly label?: string }): {
    readonly ok: boolean;
    readonly value: {
      copyTextureToBuffer(src: unknown, dst: unknown, size: unknown): void;
      finish(desc?: unknown): { readonly ok: boolean; readonly value: unknown };
    };
  };
  readonly queue: {
    submit(buffers: readonly unknown[]): unknown;
    onSubmittedWorkDone(): Promise<void>;
  };
}

import { type DebugLineLayers, DebugLines } from '@forgeax/engine-scene';
import { err, ok, type Result } from '@forgeax/engine-types';
import type { KernelDeviceCaps, KernelRuntimeRenderer } from './createKernelRenderer';
import {
  normalizeLinearHdrReadback,
  validateUiRgba8PaintBytes,
  worldHasIndirectAmbientSource,
} from './kernel-compat-surface-helpers';
import type {
  CameraViewSnapshotPass,
  KernelCompatTargetRegistry,
  OffscreenTargetCameraPass,
} from './kernel-compat-targets';
import {
  MATERIAL_SHADER_ATMOSPHERE_MIN_SAMPLED_TEXTURES,
  MATERIAL_SHADER_EXTENDED_LIGHTING_MIN_SAMPLED_TEXTURES,
  MATERIAL_SHADER_PROJECTOR_MIN_SAMPLED_TEXTURES,
} from './publication/prepared-mesh-source';
export type CompatObservationDomain = FrameDomainObservation['domain'];
export type CompatObservationInclude = FrameReceiptObservation['include'][number];

interface KernelRenderHostOptionalRhiSurface {
  readonly getRhiDevice?: () => CompatDeviceHandle | undefined;
  readonly getGraphTarget?: (name: string) =>
    | {
        readonly texture: CompatTextureHandle;
        readonly format: string;
        readonly width: number;
        readonly height: number;
        readonly usage: number;
        readonly sampleCount?: number;
      }
    | undefined;
  readonly setPostRenderSurfaceHook?: (hook: unknown, targetReadbackTicketId?: number) => void;
}

const COMPAT_READBACK_BUFFER_TAG = Symbol('forgeax.compat.kernelReadbackBuffer');
const COMPAT_READBACK_EVENT_TAG = Symbol('forgeax.compat.kernelReadbackEvent');
const FULLSCREEN_FEATURE_DECL_KEY = Symbol.for('forgeax.render.fullscreen-declaration');

interface CompatKernelReadbackBuffer {
  readonly [COMPAT_READBACK_BUFFER_TAG]: true;
  readonly bytes: Uint8Array;
  destroyed: boolean;
  pendingRead: Promise<void>;
  armPendingRead(): Promise<void>;
  resolvePendingRead(): void;
  setPendingRead(work: Promise<void>): void;
  mapAsync(_mode: number): Promise<
    Result<
      {
        getMappedRange(): Result<ArrayBuffer, RenderError>;
        unmap(): void;
      },
      RenderError
    >
  >;
}

export function isCompatKernelReadbackBuffer(value: unknown): value is CompatKernelReadbackBuffer {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { readonly [COMPAT_READBACK_BUFFER_TAG]?: unknown })[COMPAT_READBACK_BUFFER_TAG] ===
      true
  );
}

function createCompatKernelReadbackBuffer(size: number): CompatKernelReadbackBuffer {
  const bytes = new Uint8Array(Math.max(0, size));
  const pendingResolvers: (() => void)[] = [];
  const buffer: CompatKernelReadbackBuffer = {
    [COMPAT_READBACK_BUFFER_TAG]: true,
    bytes,
    destroyed: false,
    pendingRead: Promise.resolve(),
    armPendingRead() {
      let resolveFn = () => {};
      const next = new Promise<void>((resolve) => {
        resolveFn = resolve;
      });
      pendingResolvers.push(resolveFn);
      buffer.pendingRead = buffer.pendingRead.then(() => next);
      return next;
    },
    resolvePendingRead() {
      const resolveFn = pendingResolvers.shift();
      if (resolveFn !== undefined) resolveFn();
    },
    setPendingRead(work: Promise<void>) {
      buffer.pendingRead = buffer.pendingRead.then(() => work);
    },
    async mapAsync() {
      await buffer.pendingRead;
      if (buffer.destroyed) {
        return err(makeKernelCompatError('compat readback buffer was destroyed'));
      }
      const copy = buffer.bytes.slice().buffer;
      return ok({
        getMappedRange: () => ok(copy),
        unmap: () => {},
      });
    },
  };
  return buffer;
}

interface CompatKernelReadbackDeviceController {
  readonly device: CompatDeviceHandle;
  trackWork(work: Promise<void>): void;
  drainAll(): void;
}

export function createCompatKernelReadbackDevice(): CompatKernelReadbackDeviceController {
  const inFlight = new Set<Promise<void>>();
  const createdBuffers = new Set<CompatKernelReadbackBuffer>();

  const trackWork = (work: Promise<void>): void => {
    const settled = work.catch(() => {});
    inFlight.add(settled);
    void settled.finally(() => {
      inFlight.delete(settled);
    });
  };

  interface CompatCopyCommand {
    readonly src: CompatKernelReadbackBuffer;
    readonly srcOffset: number;
    readonly dst: CompatKernelReadbackBuffer;
    readonly dstOffset: number;
    readonly size: number;
  }

  const device = {
    createBuffer(desc: { readonly size: number }) {
      const buf = createCompatKernelReadbackBuffer(desc.size);
      createdBuffers.add(buf);
      return ok(buf as unknown as CompatBufferHandle);
    },
    async destroyBuffer(buffer: CompatBufferHandle) {
      if (isCompatKernelReadbackBuffer(buffer)) {
        buffer.destroyed = true;
        buffer.resolvePendingRead();
        createdBuffers.delete(buffer);
      }
      return ok(undefined);
    },
    createCommandEncoder() {
      const copies: CompatCopyCommand[] = [];
      return ok({
        copyBufferToBuffer(
          source: CompatBufferHandle,
          sourceOffset: number,
          destination: CompatBufferHandle,
          destinationOffset: number,
          size: number,
        ) {
          if (isCompatKernelReadbackBuffer(source) && isCompatKernelReadbackBuffer(destination)) {
            copies.push({
              src: source,
              srcOffset: sourceOffset,
              dst: destination,
              dstOffset: destinationOffset,
              size,
            });
          }
        },
        finish() {
          return ok({ __compatCopies: copies });
        },
      });
    },
    queue: {
      writeBuffer(buffer: CompatBufferHandle, offset: number, data: ArrayBufferView | ArrayBuffer) {
        if (isCompatKernelReadbackBuffer(buffer)) {
          const src = ArrayBuffer.isView(data)
            ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
            : new Uint8Array(data);
          const count = Math.min(src.byteLength, Math.max(0, buffer.bytes.byteLength - offset));
          if (count > 0) {
            buffer.bytes.set(src.subarray(0, count), offset);
          }
        }
        return ok(undefined);
      },
      submit(commands: readonly unknown[]) {
        for (const cmd of commands) {
          const copies = (cmd as { readonly __compatCopies?: readonly CompatCopyCommand[] })
            ?.__compatCopies;
          if (copies === undefined) continue;
          for (const copy of copies) {
            const work = copy.src.pendingRead.then(() => {
              const availSrc = Math.max(0, copy.src.bytes.byteLength - copy.srcOffset);
              const availDst = Math.max(0, copy.dst.bytes.byteLength - copy.dstOffset);
              const count = Math.min(copy.size, availSrc, availDst);
              if (count > 0) {
                copy.dst.bytes.set(
                  copy.src.bytes.subarray(copy.srcOffset, copy.srcOffset + count),
                  copy.dstOffset,
                );
              }
            });
            copy.dst.setPendingRead(work);
            trackWork(work);
          }
        }
        return ok(undefined);
      },
      async onSubmittedWorkDone() {
        while (inFlight.size > 0) {
          await Promise.all([...inFlight]);
        }
      },
    },
  } as unknown as CompatDeviceHandle;

  return {
    device,
    trackWork,
    drainAll() {
      for (const buf of createdBuffers) {
        buf.resolvePendingRead();
      }
      createdBuffers.clear();
    },
  };
}

export function compatFormatBytesPerTexel(format: string): number {
  switch (format) {
    case 'r8unorm':
      return 1;
    case 'rg8unorm':
    case 'r16float':
      return 2;
    case 'rg32uint':
    case 'rg32float':
    case 'rgba16float':
      return 8;
    case 'rgba32uint':
    case 'rgba32float':
      return 16;
    default:
      return 4;
  }
}

export const CAPTURABLE_COMPAT_GRAPH_TEXTURES: ReadonlySet<string> = new Set([
  'gtao-calc',
  'standard-deferred-ssao',
  'standard-forward-ssao',
  'kernel.gtao.ao',
  'kernel.gtao.raw',
  'standard-gbuffer-normal-packed',
  'standard-gbuf-normal',
  'standard-grade-output',
  'standard-ldr-linear',
  'standard-ldr-color',
  'standard-encoded-ldr',
  'post-scene-color-half',
]);

export interface InternalBuilderTextureDecl {
  readonly id: number;
  readonly name: string;
  readonly origin: KernelGraphResourceOrigin;
  readonly format: GPUTextureFormat;
}

export interface InternalBuilderPassDecl {
  readonly kind: string;
  readonly desc?: {
    readonly colorAttachments?: readonly {
      readonly target: { readonly id?: number; readonly texture?: { readonly id: number } };
      readonly resolveTarget?: { readonly id?: number; readonly texture?: { readonly id: number } };
    }[];
    readonly textureWrites?: readonly {
      readonly id?: number;
      readonly texture?: { readonly id: number };
    }[];
    readonly destination?: { readonly id?: number; readonly texture?: { readonly id: number } };
  };
}

export function collectWrittenBuilderTextureIds(
  passes: readonly InternalBuilderPassDecl[] | undefined,
): Set<number> {
  const written = new Set<number>();
  if (passes === undefined) return written;
  const recordRef = (
    ref: { readonly id?: number; readonly texture?: { readonly id: number } } | undefined,
  ) => {
    if (ref === undefined) return;
    const id = ref.texture !== undefined ? ref.texture.id : ref.id;
    if (typeof id === 'number') written.add(id);
  };
  for (const pass of passes) {
    if (pass.desc?.colorAttachments !== undefined) {
      for (const att of pass.desc.colorAttachments) {
        recordRef(att.target);
        recordRef(att.resolveTarget);
      }
    }
    if (pass.desc?.textureWrites !== undefined) {
      for (const w of pass.desc.textureWrites) {
        recordRef(w);
      }
    }
    recordRef(pass.desc?.destination);
  }
  return written;
}

export function wrapCompatPreparedBufferFeature(
  feature: RenderFeature<unknown>,
  canReadBuffer: () => boolean,
  trackWork: (work: Promise<void>) => void,
): RenderFeature<unknown> {
  if (
    FULLSCREEN_FEATURE_DECL_KEY in (feature as unknown as Record<PropertyKey, unknown>) ||
    typeof feature.plan !== 'function'
  ) {
    return feature;
  }
  let lastScheduledBuffers: CompatKernelReadbackBuffer[] = [];
  const wrapped = Object.create(
    Object.getPrototypeOf(feature) as object | null,
    Object.getOwnPropertyDescriptors(feature),
  ) as RenderFeature<unknown>;

  return Object.assign(wrapped, {
    plan(data: unknown, context: Parameters<RenderFeature<unknown>['plan']>[1]) {
      lastScheduledBuffers = [];
      const res = feature.plan(data, context);
      if (!res.ok) return res;
      const planValue = res.value;
      if (!('work' in planValue) || !Array.isArray(planValue.work)) return res;
      let anyRewritten = false;
      const extraReadbacks: { readonly resource: string; readonly tag: unknown }[] = [];
      const rewrittenWork = planValue.work.map((work) => {
        const scopeKey =
          work.scope === 'frame'
            ? 'frame'
            : `view:${(work.scope as { readonly view: string }).view}`;
        let workChanged = false;
        const resources = work.resources.map((r: (typeof work.resources)[number]) => {
          if (
            r.kind === 'prepared-gpu-resource' &&
            r.resource.kind === 'buffer' &&
            isCompatKernelReadbackBuffer(r.resource.value)
          ) {
            workChanged = true;
            anyRewritten = true;
            const compatBuf = r.resource.value;
            lastScheduledBuffers.push(compatBuf);
            extraReadbacks.push({
              resource: scopeKey === 'frame' ? r.name : `${scopeKey}::${r.name}`,
              tag: { [COMPAT_READBACK_EVENT_TAG]: compatBuf },
            });
            return {
              kind: 'buffer' as const,
              name: r.name,
              size: r.resource.size,
              usage: r.resource.usage,
            };
          }
          return r;
        });
        return workChanged ? { ...work, resources } : work;
      });
      if (!anyRewritten) return res;
      const existingReadbacks =
        'readbacks' in planValue && Array.isArray(planValue.readbacks) ? planValue.readbacks : [];
      return ok({
        ...planValue,
        work: rewrittenWork,
        readbacks: [...existingReadbacks, ...extraReadbacks],
      });
    },
    onFrameSubmitted(
      data: unknown,
      submission?: Parameters<NonNullable<RenderFeature<unknown>['onFrameSubmitted']>>[1],
    ) {
      if (lastScheduledBuffers.length > 0 && canReadBuffer()) {
        for (const buf of lastScheduledBuffers) {
          trackWork(buf.armPendingRead());
        }
      }
      feature.onFrameSubmitted?.(data, submission);
    },
    onBufferReadback(
      data: unknown,
      event: {
        readonly tag: unknown;
        readonly bytes?: Uint8Array | undefined;
        readonly error?: unknown;
      },
    ) {
      const tagged =
        typeof event.tag === 'object' && event.tag !== null
          ? (event.tag as { readonly [COMPAT_READBACK_EVENT_TAG]?: CompatKernelReadbackBuffer })[
              COMPAT_READBACK_EVENT_TAG
            ]
          : undefined;
      if (tagged !== undefined) {
        if (event.bytes !== undefined && !tagged.destroyed) {
          const count = Math.min(event.bytes.byteLength, tagged.bytes.byteLength);
          tagged.bytes.set(event.bytes.subarray(0, count), 0);
        }
        tagged.resolvePendingRead();
        return;
      }
      (
        feature as unknown as {
          onBufferReadback?: (d: unknown, e: unknown) => void;
        }
      ).onBufferReadback?.(data, event);
    },
  });
}

export function getOptionalHostRhiDevice(host: KernelRenderHost): CompatDeviceHandle | undefined {
  return (host as unknown as KernelRenderHostOptionalRhiSurface).getRhiDevice?.();
}

export function getOptionalHostGraphTarget(host: KernelRenderHost, name: string) {
  return (host as unknown as KernelRenderHostOptionalRhiSurface).getGraphTarget?.(name);
}

export function clearOptionalPostRenderSurfaceHook(host: KernelRenderHost): void {
  (host as unknown as KernelRenderHostOptionalRhiSurface).setPostRenderSurfaceHook?.(undefined);
}

export function makeKernelCompatError(
  message: string,
  code = 'render-backend-error',
  detail?: Readonly<Record<string, unknown>>,
): RenderError {
  const error = new Error(message) as Error & {
    code: string;
    expected: string;
    hint: string;
    detail?: Readonly<Record<string, unknown>>;
  };
  error.code = code;
  error.expected = 'Unified RenderKernel host operation to succeed';
  error.hint = message;
  if (detail !== undefined) error.detail = detail;
  return error as unknown as RenderError;
}

const CAMERA_WITH_QUERY = Object.freeze({ with: Object.freeze([Camera] as const) });

export function worldHasCamera(world: World | undefined): boolean {
  if (world === undefined) return false;
  const q = world.query(CAMERA_WITH_QUERY);
  if (!q.ok) return false;
  let found = false;
  q.value.forEach(() => {
    found = true;
  });
  return found;
}

export function createBlackUiBackdropWorld(): World {
  const world = new World();
  world.spawn({
    component: Camera,
    data: {
      ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 10 }),
      antialias: 0,
      bloom: 0,
      tonemap: TONEMAP_NONE,
      clearColor: [0, 0, 0, 1],
    },
  });
  return world;
}

export function worldHasActiveSkylightEquirect(world: World | undefined): boolean {
  if (world === undefined) return false;
  const q = world.query({ read: [Skylight] });
  if (!q.ok) return false;
  let found = false;
  q.value.forEach((row) => {
    if (Number(row.get(Skylight).equirect) > 0) found = true;
  });
  return found;
}

const COMPAT_PASS_NAME_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  'standard-transparent-pre': 'transparent-before-transmission',
  'standard-transmission-back': 'transmission-backs',
  'standard-transmission-copy-2': 'transmission-backdrop-copy',
  'standard-transmission-mipgen-2': 'transmission-backdrop-mip',
  'standard-deferred-ssr-trace': 'ssr-trace',
  'standard-deferred-ssr-compose': 'ssr-compose',
  'standard-oit-accumulate': 'oit-accumulate',
  'kernel.oit.accum': 'oit-accumulate',
  'standard-oit-composite': 'oit-composite',
  'kernel.oit.composite': 'oit-composite',
  'standard-contact-mask': 'forward-contact-shadow',
  'kernel.gtao.horizon': 'ssao-calc',
  'standard-ssao': 'ssao-calc',
  'standard-ssao-calc': 'ssao-calc',
  'standard-deferred-ssao': 'ssao-calc',
  'standard-forward-ssao': 'ssao-calc',
  'gtao-calc': 'ssao-calc',
  'kernel.gtao.denoise': 'ssao-blurred',
  'standard-ssao-blur': 'ssao-blurred',
  'gtao-spatial': 'ssao-blurred',
  'standard-fxaa': 'fxaa',
  'standard-bg-texture': 'skybox',
  'standard-skybox': 'skybox',
  'standard-motion-blur': 'motion-blur',
  'kernel.auto-exposure.histogram': 'auto-exposure-meter',
  'kernel.auto-exposure.adapt': 'auto-exposure-adapt',
  'kernel.smaa.edges-pass': 'smaa-edges',
  'kernel.smaa.weights-pass': 'smaa-weights',
  'kernel.smaa.blend-pass': 'smaa-blend',
  'kernel.subsurface-scatter.v': 'subsurface-compose',
  'kernel.subsurface-scatter.compose': 'subsurface-compose',
  'kernel.atmosphere-sky': 'atmosphere-background',
  'kernel.atmosphere-sky.sky': 'atmosphere-background',
});

function stripCompatCameraPrefix(raw: string): string {
  const camIdx = raw.indexOf('.camera:');
  if (camIdx >= 0) {
    const dotAfterId = raw.indexOf('.', camIdx + 8);
    if (dotAfterId >= 0 && dotAfterId + 1 < raw.length) {
      return raw.slice(dotAfterId + 1);
    }
  }
  return raw;
}

const PASS_FLAG_FORWARD_OPAQUE = 1;
const PASS_FLAG_DEFERRED_LIGHTING = 2;
const PASS_FLAG_GBUFFER = 4;
const PASS_FLAG_TRANS_COPY_2 = 8;
const PASS_FLAG_TRANS_MIP_2 = 16;
const PASS_FLAG_TRANS_COPY_1_OR_BACK = 32;
const PASS_FLAG_SINGLE_LAYER_MEDIUM = 64;
const PASS_FLAG_MEDIUM_MSAA_RESOLVE = 128;
const PASS_FLAG_HAS_SEGMENT = 256;

function passFlagBit(name: string): number {
  switch (name) {
    case 'standard-forward-opaque':
      return PASS_FLAG_FORWARD_OPAQUE;
    case 'standard-deferred-lighting':
      return PASS_FLAG_DEFERRED_LIGHTING;
    case 'standard-gbuffer':
      return PASS_FLAG_GBUFFER;
    case 'standard-transmission-copy-2':
      return PASS_FLAG_TRANS_COPY_2;
    case 'standard-transmission-mipgen-2':
      return PASS_FLAG_TRANS_MIP_2;
    case 'standard-transmission-copy-1':
    case 'standard-transmission-back':
      return PASS_FLAG_TRANS_COPY_1_OR_BACK;
    case 'single-layer-medium-color':
      return PASS_FLAG_SINGLE_LAYER_MEDIUM;
    case 'single-layer-medium-opaque-resolve':
      return PASS_FLAG_MEDIUM_MSAA_RESOLVE;
    default:
      return 0;
  }
}

function resolveContextCompatPassName(name: string, flags: number): string | undefined {
  if (name === 'standard-gbuffer') {
    return (flags & PASS_FLAG_DEFERRED_LIGHTING) !== 0
      ? 'standard-gbuffer'
      : 'standard-scene-surface-data';
  }
  if (name === 'standard-transmission-copy-1') {
    return (flags & PASS_FLAG_TRANS_COPY_2) !== 0
      ? 'transmission-backdrop-pre-copy'
      : 'transmission-backdrop-copy';
  }
  if (name === 'standard-transmission-mipgen-1') {
    return (flags & PASS_FLAG_TRANS_MIP_2) !== 0
      ? 'transmission-backdrop-pre-mip'
      : 'transmission-backdrop-mip';
  }
  if (name === 'standard-forward-transparent') {
    return (flags & (PASS_FLAG_TRANS_COPY_2 | PASS_FLAG_TRANS_COPY_1_OR_BACK)) !== 0
      ? 'transmission-forward'
      : 'standard-forward-transparent';
  }
  return undefined;
}

/**
 * Returns the true executed graph pass names in exact execution order, stripping only
 * internal readback-harness capture probes (`__compat-capture.*`) and normalizing
 * 1-to-1 kernel pass labels to their public compatibility pass names.
 * Never fabricates or expands unexecuted passes.
 */
export function isCompatGpuDrivenLane(
  lane: string | undefined,
  supportsScene4Bgl: boolean,
): boolean {
  return lane !== 'direct' && supportsScene4Bgl;
}

function pushUniquePass(out: string[], name: string): void {
  if (!out.includes(name)) out.push(name);
}

function isSmaaEdgesGraphPass(name: string): boolean {
  return name === 'smaa-edges' || name === 'kernel.smaa.edges-pass';
}

function pushMultiAliasCompatPass(out: string[], name: string, flags: number): boolean {
  if (name === 'standard-forward-opaque') {
    out.push('standard-forward-opaque', 'main');
    return true;
  }
  if (name === 'single-layer-medium-opaque-resolve') {
    pushUniquePass(out, 'single-layer-medium-opaque-resolve');
    pushUniquePass(out, 'single-layer-medium-nearest-resolve');
    return true;
  }
  if (
    (flags & PASS_FLAG_SINGLE_LAYER_MEDIUM) !== 0 &&
    (flags & PASS_FLAG_MEDIUM_MSAA_RESOLVE) === 0 &&
    name === 'single-layer-medium-color'
  ) {
    pushUniquePass(out, 'single-layer-medium-raw-depth-producer');
    pushUniquePass(out, 'single-layer-medium-nearest-depth-sampled-producer');
    out.push('single-layer-medium-color');
    return true;
  }
  if (name === 'kernel.ssr.trace') {
    out.push('ssr-trace', 'ssr-compose');
    return true;
  }
  if (isSmaaEdgesGraphPass(name)) {
    pushUniquePass(out, 'smaa-area-upload');
    pushUniquePass(out, 'smaa-search-upload');
    pushUniquePass(out, 'smaa-edges');
    return true;
  }
  return false;
}

function pushNormalizedCompatPass(out: string[], name: string, flags: number): void {
  if (pushMultiAliasCompatPass(out, name, flags)) return;
  const normalized =
    resolveContextCompatPassName(name, flags) ?? COMPAT_PASS_NAME_ALIASES[name] ?? name;
  if (normalized !== 'gpu-driven.view-selection') {
    out.push(normalized);
  }
}

function scanPassEntryFlags(entry: string, flags: number): number {
  let start = 0;
  let sep = entry.indexOf(' + ', start);
  if (sep < 0) {
    return flags | PASS_FLAG_HAS_SEGMENT | passFlagBit(stripCompatCameraPrefix(entry));
  }
  while (start <= entry.length) {
    const end = sep < 0 ? entry.length : sep;
    const part = entry.slice(start, end);
    if (!part.startsWith('__compat-capture.')) {
      flags |= PASS_FLAG_HAS_SEGMENT | passFlagBit(stripCompatCameraPrefix(part));
    }
    if (sep < 0) break;
    start = sep + 3;
    sep = entry.indexOf(' + ', start);
  }
  return flags;
}

function emitPassEntry(out: string[], entry: string, flags: number): void {
  let start = 0;
  let sep = entry.indexOf(' + ', start);
  if (sep < 0) {
    pushNormalizedCompatPass(out, stripCompatCameraPrefix(entry), flags);
    return;
  }
  while (start <= entry.length) {
    const end = sep < 0 ? entry.length : sep;
    const part = entry.slice(start, end);
    if (!part.startsWith('__compat-capture.')) {
      pushNormalizedCompatPass(out, stripCompatCameraPrefix(part), flags);
    }
    if (sep < 0) break;
    start = sep + 3;
    sep = entry.indexOf(' + ', start);
  }
}

export function collectExecutedCompatPassNames(
  rawPasses: readonly string[],
  options?: { readonly gpuDriven?: boolean | undefined },
): readonly string[] {
  let flags = 0;
  for (let i = 0; i < rawPasses.length; i++) {
    const entry = rawPasses[i];
    if (entry === undefined || entry.startsWith('__compat-capture.')) continue;
    flags = scanPassEntryFlags(entry, flags);
  }
  const hasForwardOpaque = (flags & PASS_FLAG_FORWARD_OPAQUE) !== 0;
  const hasDeferredDraw =
    (flags & PASS_FLAG_DEFERRED_LIGHTING) !== 0 ||
    ((flags & PASS_FLAG_GBUFFER) !== 0 && !hasForwardOpaque);
  const out: string[] = [];
  if (options?.gpuDriven === true && (flags & PASS_FLAG_HAS_SEGMENT) !== 0) {
    out.push('gpu-driven.view-selection');
  }
  for (let i = 0; i < rawPasses.length; i++) {
    const entry = rawPasses[i];
    if (entry === undefined || entry.startsWith('__compat-capture.')) continue;
    emitPassEntry(out, entry, flags);
  }
  if (hasForwardOpaque && !out.includes('forward-display-draws')) {
    out.push('forward-display-draws');
  }
  if (hasDeferredDraw && !out.includes('deferred-display-draws')) {
    out.push('deferred-display-draws');
  }
  if (!out.includes('main') && (hasForwardOpaque || hasDeferredDraw)) {
    out.push('main');
  }
  return out;
}

/**
 * Maps executed readback graph passes (`standard-hdr-readback`, `standard-ldr-readback`,
 * `standard-readback`) to their public observation pass labels on frames where those
 * observation domains were requested. Never fabricates unexecuted observation passes.
 */
export function mapCompatOutputGraphPassNames(
  passNames: readonly string[],
  domains: readonly CompatObservationDomain[],
): readonly string[] {
  if (domains.length === 0) return passNames;
  const hasHdr = domains.includes('linear-hdr');
  const hasLdr = domains.includes('linear-ldr');
  const hasFinal = domains.includes('final-display');
  return passNames.map((name) => {
    if (hasHdr && name === 'standard-hdr-readback') return 'linear-hdr-observation';
    if (hasLdr && name === 'standard-ldr-readback') return 'linear-ldr-observation';
    if (hasFinal && name === 'standard-readback') return 'final-display-observation';
    return name;
  });
}

/** True when `name` is an executed Bloom graph pass (prefilter, downsample, or upsample/blur). */
export function isBloomGraphPassName(name: string): boolean {
  return (
    name === 'bloom-prefilter' ||
    name === 'bloom-downsample' ||
    name.startsWith('bloom-down-') ||
    name.startsWith('bloom-up-') ||
    name.startsWith('bloom-downsample-') ||
    name.startsWith('bloom-horizontal-') ||
    name.startsWith('bloom-vertical-') ||
    name.startsWith('standard-bloom-')
  );
}

export type StandardCompatOutputContract = 'standard-output-v1' | 'standard-output-v2';

export interface StandardCompatOutputPolicy {
  outputDither: boolean;
  outputContract: StandardCompatOutputContract | undefined;
  premultipliedAlpha: boolean | undefined;
}

export function createStandardCompatOutputPolicy(): StandardCompatOutputPolicy {
  return {
    outputDither: true,
    outputContract: undefined,
    premultipliedAlpha: undefined,
  };
}

/**
 * Applies `configureStandard(...)` output-policy overrides (`outputDither`, `outputContract`,
 * `premultipliedAlpha`, optional `outputColorSpace`) and returns any requested color space.
 */
export function applyStandardCompatOutputPolicy(
  policy: StandardCompatOutputPolicy,
  options?: Readonly<Record<string, unknown>>,
): OutputColorSpace | undefined {
  if (options === undefined) {
    policy.outputDither = true;
    policy.outputContract = undefined;
    policy.premultipliedAlpha = undefined;
    return undefined;
  }
  if (typeof options.outputDither === 'boolean') {
    policy.outputDither = options.outputDither;
  }
  if (
    options.outputContract === 'standard-output-v1' ||
    options.outputContract === 'standard-output-v2'
  ) {
    policy.outputContract = options.outputContract;
  }
  if (typeof options.premultipliedAlpha === 'boolean') {
    policy.premultipliedAlpha = options.premultipliedAlpha;
  }
  if (options.outputColorSpace === 'srgb' || options.outputColorSpace === 'display-p3') {
    return options.outputColorSpace;
  }
  return undefined;
}

export function resolveEffectiveOutputContract(
  policy: StandardCompatOutputPolicy,
  profile: RenderProfile,
): StandardCompatOutputContract {
  return policy.outputContract ?? profile.outputContract ?? 'standard-output-v2';
}

export function buildStandardOutputWorldOptions(
  policy: StandardCompatOutputPolicy,
  profile: RenderProfile,
  outputColorSpace: OutputColorSpace,
): {
  readonly outputColorSpace: OutputColorSpace;
  readonly portableOutputContract: boolean;
  readonly outputDither: boolean;
  readonly outputContract: StandardCompatOutputContract;
  readonly premultipliedAlpha?: boolean;
} {
  const outputContract = resolveEffectiveOutputContract(policy, profile);
  return {
    outputColorSpace,
    portableOutputContract: outputContract === 'standard-output-v1',
    outputDither: policy.outputDither,
    outputContract,
    ...(policy.premultipliedAlpha === undefined
      ? {}
      : { premultipliedAlpha: policy.premultipliedAlpha }),
  };
}

export function forwardOptionalHostConfigureStandard(
  host: KernelRenderHost,
  options?: Readonly<Record<string, unknown>>,
): void {
  const maybeHost = host as unknown as {
    readonly configureStandard?: (opts?: Readonly<Record<string, unknown>>) => void;
  };
  maybeHost.configureStandard?.(options);
}

export const DEFAULT_STATIC_SHADOW_BUDGET_BYTES = 64 * 1024 * 1024;

interface TrackedTextureGeneratorRecord {
  readonly guid: string;
  readonly bytes: number;
  readonly generation: number;
}

export interface TextureGenerationTracker {
  inspect(world: World | undefined): {
    readonly reservedBytes: number;
    readonly groups: readonly {
      readonly guid: string;
      readonly world: string;
      readonly status: 'ready';
      readonly acceptedGeneration: number;
      readonly candidateGeneration: number;
      readonly hasAccepted: true;
    }[];
  };
  dispose(): void;
}

function positiveDimension(value: unknown): number {
  return typeof value === 'number' && value > 0 ? value : 1;
}

function estimateTextureOutputBytes(out: unknown): number {
  const shape = (
    out as {
      readonly shape?: {
        readonly size?: readonly number[];
        readonly extent?: {
          readonly width?: number;
          readonly height?: number;
          readonly depth?: number;
          readonly depthOrArrayLayers?: number;
        };
      };
    } | null
  )?.shape;
  const extent = shape?.extent;
  if (extent !== undefined) {
    const w = positiveDimension(extent.width);
    const h = positiveDimension(extent.height);
    const d = positiveDimension(extent.depthOrArrayLayers ?? extent.depth);
    return w * h * d * 4;
  }
  const size = shape?.size;
  if (!Array.isArray(size)) return 0;
  return positiveDimension(size[0]) * positiveDimension(size[1]) * positiveDimension(size[2]) * 4;
}

function estimateTextureGeneratorBytes(asset: unknown): number {
  if (typeof asset !== 'object' || asset === null) return 0;
  const outputs = (asset as { readonly outputs?: Record<string, unknown> }).outputs;
  if (typeof outputs !== 'object' || outputs === null) return 0;
  let total = 0;
  for (const out of Object.values(outputs)) {
    total += estimateTextureOutputBytes(out);
  }
  return total;
}

export function createTextureGenerationTracker(assets: AssetRegistry): TextureGenerationTracker {
  const records = new Map<number, TrackedTextureGeneratorRecord>();
  const obsRes = typeof assets.observe === 'function' ? assets.observe() : undefined;
  const observer = obsRes?.ok ? obsRes.value : undefined;

  const sync = (): void => {
    if (observer === undefined) return;
    const readRes = observer.read();
    if (!readRes.ok) return;
    for (const change of readRes.value.changes) {
      const handle = change.handle as number;
      if (change.removed) {
        records.delete(handle);
        continue;
      }
      const assetRes = assets.read(change.handle);
      if (!assetRes.ok) {
        records.delete(handle);
        continue;
      }
      const asset = assetRes.value as { readonly kind?: string };
      if (asset.kind !== 'texture-generator') continue;
      const prev = records.get(handle);
      const guid =
        assets.guidOf(handle) ?? (asset as { readonly guid?: string }).guid ?? `handle:${handle}`;
      records.set(handle, {
        guid,
        bytes: estimateTextureGeneratorBytes(asset),
        generation: (prev?.generation ?? 0) + 1,
      });
    }
    readRes.value.accept();
  };

  return {
    inspect(world) {
      sync();
      const worldId = world !== undefined ? String(world.identity) : '';
      let reservedBytes = 0;
      const groups = [];
      for (const rec of records.values()) {
        reservedBytes += rec.bytes;
        groups.push({
          guid: rec.guid,
          world: worldId,
          status: 'ready' as const,
          acceptedGeneration: rec.generation,
          candidateGeneration: rec.generation,
          hasAccepted: true as const,
        });
      }
      return { reservedBytes, groups };
    },
    dispose() {
      observer?.dispose();
      records.clear();
    },
  };
}
export interface CompatStartupBudgetOptions {
  readonly dynamicGeometryMeshBudgetBytes?: RendererOptions['dynamicGeometryMeshBudgetBytes'];
  readonly staticShadowBudgetBytes?: number | undefined;
  readonly featureTextureReadbackBudgetBytes?: number | undefined;
  readonly renderAblation?: RenderAblation | string | undefined;
}

export function validateCompatStartupBudgets(
  options: CompatStartupBudgetOptions,
): Result<void, RenderError> {
  if (options.dynamicGeometryMeshBudgetBytes !== undefined) {
    validateDynamicGeometryMeshBudget(options.dynamicGeometryMeshBudgetBytes);
  }
  if (
    options.staticShadowBudgetBytes !== undefined &&
    (!Number.isSafeInteger(options.staticShadowBudgetBytes) || options.staticShadowBudgetBytes < 0)
  ) {
    throw new RangeError('staticShadowBudgetBytes must be a non-negative safe integer');
  }
  if (
    options.featureTextureReadbackBudgetBytes !== undefined &&
    (!Number.isSafeInteger(options.featureTextureReadbackBudgetBytes) ||
      options.featureTextureReadbackBudgetBytes < 0)
  ) {
    throw new RangeError(
      'featureTextureReadbackBudgetBytes must be an explicit non-negative safe integer',
    );
  }
  if (options.renderAblation !== undefined) {
    const parsed =
      typeof options.renderAblation === 'string'
        ? parseRenderAblation(options.renderAblation)
        : ok(options.renderAblation);
    if (!parsed.ok) {
      return err(makeKernelCompatError(parsed.error.message, parsed.error.code));
    }
    const applied = setRenderAblation(parsed.value);
    if (!applied.ok) {
      return err(makeKernelCompatError(applied.error.message, applied.error.code));
    }
  }
  return ok(undefined);
}

export function isAmbientOcclusionActive(
  world: World | undefined,
  profile: RenderProfile,
  gtaoState?: CompatGtaoState,
): boolean {
  if (!qualityAllowsAmbientOcclusion(profile.quality)) return false;
  if (world !== undefined) {
    const q = world.query({ read: [AmbientOcclusion] });
    if (q.ok) {
      let hasComponent = false;
      let active = false;
      q.value.forEach((row) => {
        hasComponent = true;
        const ao = row.get(AmbientOcclusion);
        if (ao.enabled !== false) active = true;
      });
      if (hasComponent) return active;
    }
  }
  if (profile.ambientOcclusion?.enabled === false) return false;
  const ao = profile.ambientOcclusion;
  return (
    ao !== undefined &&
    ao.enabled === true &&
    (profile.renderPath === 'deferred' ||
      typeof ao.radius === 'number' ||
      typeof ao.intensity === 'number' ||
      gtaoState?.explicitProfileAo === true)
  );
}

export interface CompatGtaoState {
  installed: boolean;
  active: boolean;
  explicitProfileAo: boolean;
  historyFrames: number;
  executionOverride: 'compute' | 'fragment' | undefined;
  candidatePreparationFaultArmed: boolean;
  lastWorld: World | undefined;
  lastRenderPath: RenderProfile['renderPath'] | undefined;
  lastIntensity: number | undefined;
  lastQuality: number | undefined;
  lastQualityTier: number | undefined;
  lastRadius: number | undefined;
  lastSpatialFilter: boolean | undefined;
  lastExecution: 'compute' | 'fragment' | undefined;
  lastUseNormals: boolean | undefined;
  lastMethod: 'ssao' | 'gtao';
}

export function createCompatGtaoState(): CompatGtaoState {
  return {
    installed: false,
    active: false,
    explicitProfileAo: false,
    historyFrames: 0,
    executionOverride: undefined,
    candidatePreparationFaultArmed: false,
    lastWorld: undefined,
    lastRenderPath: undefined,
    lastIntensity: undefined,
    lastQuality: undefined,
    lastQualityTier: undefined,
    lastRadius: undefined,
    lastSpatialFilter: undefined,
    lastExecution: undefined,
    lastUseNormals: undefined,
    lastMethod: 'gtao',
  };
}

function queryEcsAmbientOcclusion(world: World | undefined, allowed: boolean) {
  let ecsAo:
    | {
        readonly enabled?: boolean | undefined;
        readonly intensity?: number | undefined;
        readonly quality?: number | undefined;
        readonly radius?: number | undefined;
        readonly bias?: number | undefined;
        readonly power?: number | undefined;
        readonly fadeDistance?: number | undefined;
        readonly fadeRadius?: number | undefined;
      }
    | undefined;
  if (allowed && world !== undefined) {
    const q = world.query({ read: [AmbientOcclusion] });
    if (q.ok) {
      q.value.forEach((row) => {
        if (ecsAo !== undefined) return;
        ecsAo = row.get(AmbientOcclusion);
      });
    }
  }
  return ecsAo;
}

function resolveFiniteNonNegative(
  ecsValue: number | undefined,
  profileValue: number | undefined,
  fallback: number,
  strictlyPositive = false,
): number {
  const minCheck = (v: number) => (strictlyPositive ? v > 0 : v >= 0);
  if (typeof ecsValue === 'number' && Number.isFinite(ecsValue) && minCheck(ecsValue)) {
    return ecsValue;
  }
  if (typeof profileValue === 'number' && Number.isFinite(profileValue) && minCheck(profileValue)) {
    return profileValue;
  }
  return fallback;
}

function resolveEffectiveAoQualityAndLevels(
  ecsAo: ReturnType<typeof queryEcsAmbientOcclusion>,
  aoProfile: RenderProfile['ambientOcclusion'],
  postProcess: NonNullable<RenderProfile['quality']>['postProcess'],
  qualityAllowed: boolean,
) {
  const tierMaxQuality = postProcess?.ambientOcclusionMaxQuality ?? 100;
  const authoredMaxQuality = aoProfile?.maxQuality;
  const effectiveMaxQuality =
    tierMaxQuality === 0
      ? 0
      : authoredMaxQuality !== undefined && authoredMaxQuality < 0
        ? authoredMaxQuality
        : Math.min(tierMaxQuality, authoredMaxQuality ?? 100);
  const rawQuality =
    typeof ecsAo?.quality === 'number' && Number.isFinite(ecsAo.quality) && ecsAo.quality >= 0
      ? ecsAo.quality
      : (aoProfile?.quality ?? SSAO_DEFAULT_QUALITY);
  const quality = resolveAmbientOcclusionEffectiveQuality(rawQuality, effectiveMaxQuality);
  const qualityPermutation = resolveAmbientOcclusionShaderLevel(quality);
  const levelsOverride = postProcess?.ambientOcclusionLevels === 0 ? 0 : aoProfile?.levels;
  const levels = resolveAmbientOcclusionPassCount(quality, levelsOverride);
  return {
    allowed: qualityAllowed && levels > 0,
    quality,
    qualityPermutation,
    levels,
  };
}

function resolveEffectiveAoGtaoOptions(
  aoProfile: RenderProfile['ambientOcclusion'],
  postProcess: NonNullable<RenderProfile['quality']>['postProcess'],
  radius: number,
) {
  const gtao = aoProfile?.gtao;
  return {
    spatialFilter: gtao?.spatialFilter !== false,
    temporalFilter: gtao?.temporalFilter !== false,
    downsample: gtao?.downsample === true,
    useNormals: gtao?.useNormals === true,
    falloffEnd: gtao?.falloffEnd ?? radius,
    thicknessBlend: gtao?.thicknessBlend ?? 0.5,
    numAngles: gtao?.numAngles ?? postProcess?.gtaoNumAngles ?? 2,
    filterWidth: gtao?.filterWidth ?? 5,
    temporalBlendWeight: gtao?.temporalBlendWeight ?? 0.1,
  };
}

export function readEffectiveAmbientOcclusion(world: World | undefined, profile: RenderProfile) {
  const aoProfile = profile.ambientOcclusion;
  const postProcess = profile.quality?.postProcess;
  const qualityAllowed = qualityAllowsAmbientOcclusion(profile.quality);
  const ecsAo = queryEcsAmbientOcclusion(world, qualityAllowed);
  const tierState = resolveEffectiveAoQualityAndLevels(
    ecsAo,
    aoProfile,
    postProcess,
    qualityAllowed,
  );

  const radiusScale = postProcess?.ambientOcclusionRadiusScale ?? 1.0;
  const rawRadius = resolveFiniteNonNegative(
    ecsAo?.radius,
    aoProfile?.radius,
    SSAO_DEFAULT_RADIUS,
    true,
  );
  const radius = rawRadius * radiusScale;
  const intensity = clampAmbientOcclusionIntensity(
    resolveFiniteNonNegative(ecsAo?.intensity, aoProfile?.intensity, SSAO_DEFAULT_INTENSITY),
  );
  const bias = resolveFiniteNonNegative(ecsAo?.bias, aoProfile?.bias, SSAO_DEFAULT_BIAS);
  const power = resolveFiniteNonNegative(ecsAo?.power, aoProfile?.power, 2.0, true);
  const fadeDistance = resolveFiniteNonNegative(
    ecsAo?.fadeDistance,
    aoProfile?.fadeDistance,
    80.0,
    true,
  );
  const fadeRadius = resolveFiniteNonNegative(ecsAo?.fadeRadius, aoProfile?.fadeRadius, 50.0, true);

  return {
    ...tierState,
    ecsAo,
    intensity,
    radius,
    bias,
    power,
    fadeDistance,
    fadeRadius,
    radiusInWorldSpace: aoProfile?.radiusInWorldSpace === true,
    mipBlend: aoProfile?.mipBlend ?? 0.6,
    mipScale: aoProfile?.mipScale ?? 1.7,
    mipThreshold: aoProfile?.mipThreshold ?? 0.01,
    mipLevelFactor: postProcess?.ambientOcclusionMipLevelFactor ?? SSAO_DEFAULT_MIP_LEVEL_FACTOR,
    method: (aoProfile?.method === 'gtao' ? 'gtao' : 'ssao') as 'ssao' | 'gtao',
    ...resolveEffectiveAoGtaoOptions(aoProfile, postProcess, radius),
  };
}

export function checkFeatureTextureReadbackBudget(
  include: readonly CompatObservationInclude[],
  budget: number | undefined,
  width: number,
  height: number,
): RenderError | undefined {
  if (!include.includes('feature-texture')) return undefined;
  if (budget === undefined) {
    return makeKernelCompatError(
      'featureTextureReadbackBudgetBytes is required for feature-texture readback (missing-profile-budget)',
      'feature-texture-readback-budget-exceeded',
    );
  }
  const alignedRow = Math.ceil((width * 4) / 256) * 256;
  const requiredBytes = alignedRow * height;
  if (requiredBytes > budget) {
    return makeKernelCompatError(
      `feature-texture readback (${requiredBytes} B) exceeds featureTextureReadbackBudgetBytes (${budget} B) (aggregate-profile-cap)`,
      'feature-texture-readback-budget-exceeded',
    );
  }
  return undefined;
}

export function countTicketSetEntries(ticketSet: ReceiptReadbackTicketSet): number {
  let count = 0;
  if (ticketSet.displayTicketId !== undefined) count += 1;
  for (const [, key] of LINEAR_READBACK_TICKETS) {
    if (ticketSet[key] !== undefined) count += 1;
  }
  if (ticketSet.visibleSurfaceTicketId !== undefined) count += 1;
  if (ticketSet.geometryRoutingTicketId !== undefined) count += 1;
  return count;
}

export function estimateTicketSetBytes(
  ticketSet: ReceiptReadbackTicketSet,
  w: number,
  h: number,
): number {
  const align256 = (n: number) => (n + 255) & ~255;
  const width = Math.max(1, w);
  const height = Math.max(1, h);
  let bytes = 0;
  if (ticketSet.displayTicketId !== undefined) bytes += align256(width * 4) * height;
  for (const [domain, key] of LINEAR_READBACK_TICKETS) {
    if (ticketSet[key] === undefined) continue;
    const bpp = domain === 'linear-hdr' ? 8 : 4;
    bytes += align256(width * bpp) * height;
  }
  if (ticketSet.visibleSurfaceTicketId !== undefined) {
    bytes += ticketSet.visibleSurfaceByteLength ?? align256(width * 16) * height;
  }
  if (ticketSet.geometryRoutingTicketId !== undefined) {
    bytes += align256(width * 16) * height;
  }
  return bytes;
}

export function pruneEmptyReceiptTicketSet(
  map: Map<number, ReceiptReadbackTicketSet>,
  frameId: number,
  ticketSet: ReceiptReadbackTicketSet | undefined,
): void {
  if (
    ticketSet !== undefined &&
    ticketSet.displayTicketId === undefined &&
    ticketSet.hdrTicketId === undefined &&
    ticketSet.ldrTicketId === undefined &&
    ticketSet.visibleSurfaceTicketId === undefined &&
    ticketSet.geometryRoutingTicketId === undefined
  ) {
    map.delete(frameId);
  }
}

export async function resolveObservedTargetAndSnapshotExtras(
  targetRegistry: KernelCompatTargetRegistry,
  receipt: FrameReceipt,
  targetReadbacks: readonly RenderTargetReadbackTicket[] | undefined,
  framebufferSnapshots: readonly FramebufferSnapshotTicket[] | undefined,
): Promise<
  Result<Pick<FrameReceiptObservation, 'targetReadbacks' | 'framebufferSnapshots'>, RenderError>
> {
  const targetReadbacksRes =
    targetReadbacks !== undefined && targetReadbacks.length > 0
      ? await targetRegistry.observeTargetReadbacks(
          receipt.frameId,
          receipt.deviceGeneration,
          targetReadbacks,
        )
      : undefined;
  if (targetReadbacksRes !== undefined && !targetReadbacksRes.ok) return targetReadbacksRes;
  const framebufferSnapshotsRes =
    framebufferSnapshots !== undefined && framebufferSnapshots.length > 0
      ? targetRegistry.observeFramebufferSnapshots(
          receipt.frameId,
          receipt.deviceGeneration,
          framebufferSnapshots,
        )
      : undefined;
  if (framebufferSnapshotsRes !== undefined && !framebufferSnapshotsRes.ok) {
    return framebufferSnapshotsRes;
  }
  return ok({
    ...(targetReadbacksRes === undefined ? {} : { targetReadbacks: targetReadbacksRes.value }),
    ...(framebufferSnapshotsRes === undefined
      ? {}
      : { framebufferSnapshots: framebufferSnapshotsRes.value }),
  });
}

/** Draws the World's `DebugLines` layers; uploads only when a layer changed. */
export function createDebugLineSync() {
  let source: DebugLineLayers | undefined;
  let revision = -1;
  let scratch = new Float32Array(0);
  return {
    /** Returns the device failure, if any; the same layers are then retried next frame. */
    sync(world: World | undefined, host: KernelRenderHost): RenderError | undefined {
      // Reads either the local World or the received replica World's DebugLines layers.
      const layers = world?.hasResource(DebugLines)
        ? world.getResource<DebugLineLayers>(DebugLines)
        : undefined;
      if (layers === source && (layers === undefined || layers.revision === revision))
        return undefined;
      source = layers;
      revision = layers?.revision ?? -1;
      const floats = layers?.floatCount ?? 0;
      if (layers === undefined || floats === 0) {
        host.clearDebugLines();
        return undefined;
      }
      if (scratch.length < floats) scratch = new Float32Array(floats * 2);
      const drawn = host.setDebugLines(scratch.subarray(0, layers.compose(scratch)));
      if (drawn.ok) return undefined;
      revision = -1;
      return makeKernelCompatError(drawn.error.message, drawn.error.code);
    },
  };
}

export function syncUiPaintSource(
  uiSource: RendererOptions['ui'] | undefined,
  host: KernelRenderHost,
  timeMs: number,
  width: number,
  height: number,
  emit: (event: Record<string, unknown>) => void,
): RenderError | undefined {
  if (uiSource === undefined) return undefined;
  if (uiSource.kind === 'rgba') {
    const bytes = uiSource.paint(timeMs, width, height);
    if (bytes === null) return undefined;
    try {
      const validated = validateUiRgba8PaintBytes(bytes, width, height);
      host.setUiOverlayRgba(width, height, validated.slice());
      return undefined;
    } catch (cause) {
      const errObj = makeKernelCompatError(
        cause instanceof Error ? cause.message : String(cause),
        'ui-paint-extent-mismatch',
      );
      emit({ kind: 'error', error: errObj });
      return errObj;
    }
  }
  const frame = uiSource.paint(timeMs, width, height);
  if (frame === null) return undefined;
  if (frame.width !== width || frame.height !== height) {
    const errObj = makeKernelCompatError(
      `UI sparse-strips extent ${frame.width}x${frame.height} does not match ${width}x${height}`,
      'ui-paint-extent-mismatch',
    );
    emit({ kind: 'error', error: errObj });
    return errObj;
  }
  // Sparse images are paint inputs. Only the compositor can turn them into a frame.
  const error = makeKernelCompatError(
    'Sparse UI requires an initialized WebGPU compositor. Use native UI on a linked kernel.',
    'ui-raster-failed',
  );
  emit({ kind: 'error', error });
  return error;
}

export function createCompatInitialization(deferredPublication?: {
  readonly promise: Promise<unknown>;
  readonly onSucceeded: () => void;
}): Promise<Result<void, RenderError>> {
  if (deferredPublication === undefined) return Promise.resolve(ok(undefined));
  return (async () => {
    let pubError: RenderError | undefined;
    if (deferredPublication !== undefined) {
      try {
        await deferredPublication.promise;
        deferredPublication.onSucceeded();
      } catch (cause) {
        pubError = makeKernelCompatError(
          cause instanceof Error ? cause.message : String(cause),
          'shader-manifest-load-failed',
        );
      }
    }
    return pubError === undefined ? ok(undefined) : err(pubError);
  })();
}

export function resolveAblatedViewportSize(
  rawWidth: number,
  rawHeight: number,
): readonly [number, number] {
  const scale = renderAblation()?.renderScale;
  const effectiveScale = scale !== undefined && scale >= 0.25 && scale < 1 ? scale : 1;
  return [
    Math.max(1, Math.round(rawWidth * effectiveScale)),
    Math.max(1, Math.round(rawHeight * effectiveScale)),
  ];
}

export interface ReceiptReadbackTicketSet {
  displayTicketId?: number | undefined;
  hdrTicketId?: number | undefined;
  ldrTicketId?: number | undefined;
  visibleSurfaceTicketId?: number | undefined;
  visibleSurfaceRecords?: Uint32Array | undefined;
  visibleSurfaceByteLength?: number | undefined;
  geometryRoutingTicketId?: number | undefined;
}

export const MAX_UNREAD_VISIBLE_SURFACE_OBSERVATIONS = 4;

function domainsNeedDisplayReadback(
  domains: readonly CompatObservationDomain[] | undefined,
): boolean {
  if (domains === undefined) return false;
  return domains.includes('final-display') || domains.includes('feature-texture');
}

export function allocateReadbackTicketSet(
  domains: readonly CompatObservationDomain[] | undefined,
  allocTicket: () => number,
): ReceiptReadbackTicketSet | undefined {
  if (domains === undefined || domains.length === 0) return undefined;
  const displayTicketId = domainsNeedDisplayReadback(domains) ? allocTicket() : undefined;
  const hdrTicketId = domains.includes('linear-hdr') ? allocTicket() : undefined;
  const ldrTicketId = domains.includes('linear-ldr') ? allocTicket() : undefined;
  const visibleSurfaceTicketId = domains.includes('visible-surface') ? allocTicket() : undefined;
  const geometryRoutingTicketId = domains.includes('geometry-routing') ? allocTicket() : undefined;
  if (
    displayTicketId === undefined &&
    hdrTicketId === undefined &&
    ldrTicketId === undefined &&
    visibleSurfaceTicketId === undefined &&
    geometryRoutingTicketId === undefined
  ) {
    return undefined;
  }
  return {
    displayTicketId,
    hdrTicketId,
    ldrTicketId,
    visibleSurfaceTicketId,
    geometryRoutingTicketId,
  };
}

function buildObservationMetadata(
  frameId: number,
  deviceGeneration: number,
  graphGeneration: number,
  rb: {
    readonly width: number;
    readonly height: number;
    readonly format: GPUTextureFormat;
    readonly pixels: Uint8Array;
  },
): {
  readonly frameId: number;
  readonly deviceGeneration: number;
  readonly graphGeneration: number;
  readonly textureIdentity: number;
  readonly readbackIdentity: number;
  readonly width: number;
  readonly height: number;
  readonly bytesPerRow: number;
  readonly format: GPUTextureFormat;
} {
  const fallbackBpp =
    rb.format === 'rgba16float' || rb.format === 'rg32uint'
      ? 8
      : rb.format === 'rgba32float' || rb.format === 'rgba32uint'
        ? 16
        : 4;
  const bytesPerRow =
    rb.height > 0 && rb.pixels.byteLength > 0
      ? Math.floor(rb.pixels.byteLength / rb.height)
      : rb.width * fallbackBpp;
  return {
    frameId,
    deviceGeneration,
    graphGeneration,
    textureIdentity: 1,
    readbackIdentity: frameId * 16 + 2,
    width: rb.width,
    height: rb.height,
    bytesPerRow,
    format: rb.format,
  };
}

export const LINEAR_READBACK_TICKETS = [
  ['linear-hdr', 'hdrTicketId'],
  ['linear-ldr', 'ldrTicketId'],
] as const;

async function appendVisibleSurfaceObservation(
  host: KernelRenderHost,
  frameId: number,
  deviceGeneration: number,
  graphGeneration: number,
  tickets: ReceiptReadbackTicketSet,
  include: readonly CompatObservationInclude[],
  observations: FrameDomainObservation[],
  observationStats?: {
    liveByteLength: number;
    liveCount: number;
    readbackCount: number;
    mapCount: number;
  },
): Promise<Result<void, RenderError>> {
  if (!include.includes('visible-surface') || tickets.visibleSurfaceTicketId === undefined) {
    return ok(undefined);
  }
  const tid = tickets.visibleSurfaceTicketId;
  const records = tickets.visibleSurfaceRecords ?? new Uint32Array(0);
  const byteLength = tickets.visibleSurfaceByteLength ?? 0;
  tickets.visibleSurfaceTicketId = undefined;
  tickets.visibleSurfaceRecords = undefined;
  tickets.visibleSurfaceByteLength = undefined;
  const readback = await host.readbackTicket(tid);
  if (observationStats !== undefined) {
    observationStats.liveCount = Math.max(0, observationStats.liveCount - 1);
    observationStats.liveByteLength = Math.max(0, observationStats.liveByteLength - byteLength);
    if (readback.ok) {
      observationStats.readbackCount += 1;
      observationStats.mapCount += 1;
    }
  }
  if (!readback.ok) return err(makeKernelCompatError(readback.error.message));
  observations.push({
    domain: 'visible-surface',
    bytes: readback.value.pixels,
    records,
    metadata: buildObservationMetadata(frameId, deviceGeneration, graphGeneration, readback.value),
  } as unknown as FrameDomainObservation);
  return ok(undefined);
}

async function appendGeometryRoutingObservation(
  host: KernelRenderHost,
  frameId: number,
  deviceGeneration: number,
  graphGeneration: number,
  tickets: ReceiptReadbackTicketSet,
  include: readonly CompatObservationInclude[],
  observations: FrameDomainObservation[],
  observationStats?: {
    readbackCount: number;
    mapCount: number;
  },
): Promise<Result<void, RenderError>> {
  if (!include.includes('geometry-routing') || tickets.geometryRoutingTicketId === undefined) {
    return ok(undefined);
  }
  const tid = tickets.geometryRoutingTicketId;
  tickets.geometryRoutingTicketId = undefined;
  const readback = await host.readbackTicket(tid);
  if (observationStats !== undefined && readback.ok) {
    observationStats.readbackCount += 1;
    observationStats.mapCount += 1;
  }
  if (!readback.ok) return err(makeKernelCompatError(readback.error.message));
  const meta = buildObservationMetadata(frameId, deviceGeneration, graphGeneration, readback.value);
  const decodedRouting = decodeGeometryRoutingPixelReadback(
    readback.value.pixels,
    meta.width,
    meta.height,
    meta.bytesPerRow,
  );
  const boundOk = await host.resolveReceiptGeometryRoutingObservation?.({
    frameId,
    deviceGeneration,
    graphGeneration,
    routingPixels: decodedRouting,
  });
  if (boundOk === false) {
    return err(
      makeKernelCompatError(
        `Frame receipt ${frameId} geometry-routing readback mismatched active graph/device generation`,
        'frame-receipt-stale',
      ),
    );
  }
  observations.push({
    domain: 'geometry-routing',
    bytes: readback.value.pixels,
    metadata: meta,
  } as unknown as FrameDomainObservation);
  return ok(undefined);
}

export async function resolveObservedDomainBuffers(
  host: KernelRenderHost,
  frameId: number,
  deviceGeneration: number,
  graphGeneration: number,
  tickets: ReceiptReadbackTicketSet | undefined,
  include: readonly CompatObservationInclude[],
  featureIdentity: string,
  displayColorSpace: OutputColorSpace = 'srgb',
  observationStats?: {
    liveByteLength: number;
    liveCount: number;
    readbackCount: number;
    mapCount: number;
  },
): Promise<Result<readonly FrameDomainObservation[], RenderError>> {
  if (tickets === undefined) return ok([]);
  const observations: FrameDomainObservation[] = [];
  const wantsDisplay = include.includes('final-display');
  const wantsFeature = include.includes('feature-texture');
  if ((wantsDisplay || wantsFeature) && tickets.displayTicketId !== undefined) {
    const tid = tickets.displayTicketId;
    tickets.displayTicketId = undefined;
    const rbRes = await host.readbackTicket(tid);
    if (!rbRes.ok) return err(makeKernelCompatError(rbRes.error.message));
    const metadata = buildObservationMetadata(
      frameId,
      deviceGeneration,
      graphGeneration,
      rbRes.value,
    );
    if (wantsDisplay) {
      observations.push({
        domain: 'final-display',
        colorSpace: displayColorSpace,
        bytes: rbRes.value.pixels,
        metadata,
      } as unknown as FrameDomainObservation);
    }
    if (wantsFeature) {
      observations.push({
        domain: 'feature-texture',
        featureIdentity,
        name: 'feature-texture',
        bytes: rbRes.value.pixels,
        metadata,
      } as unknown as FrameDomainObservation);
    }
  }
  for (const [domain, ticketKey] of LINEAR_READBACK_TICKETS) {
    const ticket = tickets[ticketKey];
    if (!include.includes(domain) || ticket === undefined) continue;
    tickets[ticketKey] = undefined;
    const readback = await host.readbackTicket(ticket);
    if (!readback.ok) return err(makeKernelCompatError(readback.error.message));
    const pixels =
      domain === 'linear-hdr' ? normalizeLinearHdrReadback(readback.value) : readback.value;
    observations.push({
      domain,
      bytes: pixels.pixels,
      metadata: buildObservationMetadata(frameId, deviceGeneration, graphGeneration, pixels),
    } as unknown as FrameDomainObservation);
  }
  const vsRes = await appendVisibleSurfaceObservation(
    host,
    frameId,
    deviceGeneration,
    graphGeneration,
    tickets,
    include,
    observations,
    observationStats,
  );
  if (!vsRes.ok) return vsRes;
  const grRes = await appendGeometryRoutingObservation(
    host,
    frameId,
    deviceGeneration,
    graphGeneration,
    tickets,
    include,
    observations,
    observationStats,
  );
  if (!grRes.ok) return grRes;
  return ok(observations);
}

function pollDisplaySubmissionTracker(tracker: DisplaySubmissionTracker): void {
  tracker.poll();
}

class DisplaySubmissionTracker {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private result: Result<void, RenderError> | undefined;
  private submission: PendingFrameSubmission | undefined;
  private onFailure: ((error: RenderError) => void) | undefined;
  private settledListener: (() => void) | undefined;
  private settle: ((r: Result<void, RenderError>) => void) | undefined;
  readonly completed: Promise<Result<void, RenderError>>;

  constructor(
    submission: PendingFrameSubmission,
    onFailure: ((error: RenderError) => void) | undefined,
    onSettled: (() => void) | undefined,
  ) {
    this.submission = submission;
    this.onFailure = onFailure;
    this.settledListener = onSettled;
    this.completed = new Promise<Result<void, RenderError>>((resolve) => {
      this.settle = resolve;
    });
    this.timer = setTimeout(pollDisplaySubmissionTracker, 8, this);
  }

  private finalize(
    next: Result<void, RenderError>,
    notifyFailure: boolean,
  ): Result<void, RenderError> {
    this.result = next;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const listener = this.settledListener;
    const onFailure = this.onFailure;
    const settle = this.settle;
    // Release external references before invoking callbacks so retaining the
    // tracker or bound methods never prolongs submission or listener lifetimes.
    this.submission = undefined;
    this.onFailure = undefined;
    this.settledListener = undefined;
    this.settle = undefined;
    listener?.();
    settle?.(next);
    if (notifyFailure && !next.ok) onFailure?.(next.error);
    return next;
  }

  private finish(wait: boolean): Result<void, RenderError> | undefined {
    if (this.result !== undefined) return this.result;
    const submission = this.submission;
    if (submission === undefined) return this.result;
    let next: Result<void, RenderError>;
    try {
      const frame = submission.finish(wait);
      if (frame === undefined) {
        if (!wait) return undefined;
        throw new Error('The native render thread did not return a frame receipt');
      }
      next = frame.ok ? ok(undefined) : err(makeKernelCompatError(frame.error.message));
    } catch (cause) {
      next = err(makeKernelCompatError(cause instanceof Error ? cause.message : String(cause)));
    }
    return this.finalize(next, true);
  }

  poll(): void {
    this.timer = undefined;
    if (!this.finish(false)) {
      this.timer = setTimeout(pollDisplaySubmissionTracker, 4, this);
    }
  }

  readonly drain = (): Result<void, RenderError> | undefined => this.finish(true);

  readonly abort = (error: RenderError): void => {
    if (this.result !== undefined) return;
    this.finalize(err(error), false);
  };

  readonly onSettled = (listener: () => void): void => {
    if (this.result !== undefined) listener();
    else this.settledListener = listener;
  };
}

/** One native display frame may run concurrently with the next game update.
 * The next draw joins before touching shared frame state. The timer covers a
 * last frame with no successor (idle, paused, or a one-shot draw). */
export function trackDisplaySubmission(
  submission: PendingFrameSubmission,
  onFailure?: (error: RenderError) => void,
  onSettled?: () => void,
) {
  return new DisplaySubmissionTracker(submission, onFailure, onSettled);
}

export function createSubmissionCompletion(
  onSubmittedWorkDone: (() => Promise<void>) | undefined,
): Promise<Result<void, RenderError>> {
  if (onSubmittedWorkDone === undefined) return Promise.resolve(ok(undefined));
  return onSubmittedWorkDone().then(
    () => ok(undefined),
    (cause: unknown) =>
      err(makeKernelCompatError(cause instanceof Error ? cause.message : String(cause))),
  );
}

export function resolveCompatBackendId(
  kernelRenderer: KernelRuntimeRenderer,
): 'wgpu-webgl2' | 'webgpu' {
  return kernelRenderer.backendKind === 'wgpu-webgl2' ? 'wgpu-webgl2' : 'webgpu';
}

export function resolveDrawTimingStep(
  sampleTimeSeconds: unknown,
  lastSampleTime: number,
): readonly [number, number] {
  const sampleTime =
    typeof sampleTimeSeconds === 'number' && Number.isFinite(sampleTimeSeconds)
      ? sampleTimeSeconds
      : lastSampleTime + 1 / 60;
  const dt = Math.max(1 / 240, Math.min(0.1, sampleTime - lastSampleTime || 1 / 60));
  return [sampleTime, dt];
}

/**
 * GPU occlusion culling of the main opaque list: on only for a profile that sets
 * `gpuOcclusion: true`. A device that cannot run it keeps the direct path.
 */
export function applyStandardProfileOcclusion(
  host: KernelRenderHost,
  profile: RenderProfile,
  state: { installed: boolean; refused: boolean },
): void {
  const wanted = profile.gpuOcclusion === true;
  if (wanted === state.installed || (wanted && state.refused)) return;
  if (!wanted) {
    host.disableOcclusionCull();
    state.installed = false;
    return;
  }
  state.installed = host.enableOcclusionCull({ draw: true }).ok;
  state.refused = !state.installed;
}

function isStandardProfileGtaoSuppressed(
  profile: RenderProfile,
  resolved: ReturnType<typeof readEffectiveAmbientOcclusion>,
  ecsEnabled: boolean,
  ecsExplicit: boolean,
): boolean {
  const prepassDisabled =
    profile.renderPath !== 'deferred' &&
    (profile.forwardPrepass === false || profile.directOutput === true);
  return (
    !resolved.allowed ||
    prepassDisabled ||
    (!ecsEnabled && (ecsExplicit || profile.ambientOcclusion?.enabled === false))
  );
}

export function disableGtaoIfActive(host: KernelRenderHost, gtaoState: CompatGtaoState): void {
  if (gtaoState.installed && gtaoState.active) {
    host.setFeatureEnabled('kernel.gtao', false);
    gtaoState.active = false;
  }
  gtaoState.historyFrames = 0;
}

function isGtaoPrepassOrQualitySuppressed(profile: RenderProfile): boolean {
  const prepassDisabled =
    profile.renderPath !== 'deferred' &&
    (profile.forwardPrepass === false || profile.directOutput === true);
  return prepassDisabled || !qualityAllowsAmbientOcclusion(profile.quality);
}

function isDisabledProfileAoSuppressed(
  world: World | undefined,
  profile: RenderProfile,
  preResolvedAo: ReturnType<typeof readEffectiveAmbientOcclusion> | undefined,
): boolean {
  if (preResolvedAo !== undefined || profile.ambientOcclusion?.enabled !== false) return false;
  const ecsAo = queryEcsAmbientOcclusion(world, true);
  return ecsAo === undefined || ecsAo.enabled === false;
}

function recordGtaoFrameHistory(
  world: World | undefined,
  profile: RenderProfile,
  resolved: ReturnType<typeof readEffectiveAmbientOcclusion>,
  gtaoState: CompatGtaoState,
  isFrameSubmission: boolean,
  shouldEnable: boolean,
): void {
  if (!isFrameSubmission || !shouldEnable) {
    if (!shouldEnable) gtaoState.historyFrames = 0;
    return;
  }
  const paramsChanged =
    gtaoState.lastWorld !== world ||
    gtaoState.lastRenderPath !== profile.renderPath ||
    gtaoState.lastIntensity !== resolved.intensity ||
    gtaoState.lastQuality !== resolved.quality ||
    gtaoState.lastRadius !== resolved.radius ||
    gtaoState.lastSpatialFilter !== resolved.spatialFilter ||
    gtaoState.lastExecution !== gtaoState.executionOverride ||
    gtaoState.lastUseNormals !== resolved.useNormals ||
    gtaoState.lastMethod !== resolved.method;
  gtaoState.historyFrames = paramsChanged ? 1 : gtaoState.historyFrames + 1;
  gtaoState.lastWorld = world;
  gtaoState.lastRenderPath = profile.renderPath;
  gtaoState.lastIntensity = resolved.intensity;
  gtaoState.lastQuality = resolved.quality;
  gtaoState.lastRadius = resolved.radius;
  gtaoState.lastSpatialFilter = resolved.spatialFilter;
  gtaoState.lastExecution = gtaoState.executionOverride;
  gtaoState.lastUseNormals = resolved.useNormals;
  gtaoState.lastMethod = resolved.method;
}

export function applyStandardProfileGtao(
  host: KernelRenderHost,
  profile: RenderProfile,
  gtaoState: CompatGtaoState,
  world?: World,
  isFrameSubmission = false,
  preResolvedAo?: ReturnType<typeof readEffectiveAmbientOcclusion>,
): void {
  if (
    isGtaoPrepassOrQualitySuppressed(profile) ||
    isDisabledProfileAoSuppressed(world, profile, preResolvedAo)
  ) {
    disableGtaoIfActive(host, gtaoState);
    return;
  }
  const ao = profile.ambientOcclusion;
  const resolved = preResolvedAo ?? readEffectiveAmbientOcclusion(world, profile);
  const ecsExplicit = resolved.ecsAo !== undefined;
  const ecsEnabled = ecsExplicit && resolved.ecsAo?.enabled !== false;
  if (isStandardProfileGtaoSuppressed(profile, resolved, ecsEnabled, ecsExplicit)) {
    disableGtaoIfActive(host, gtaoState);
    return;
  }
  const hasExplicitTuning =
    ao !== undefined &&
    ao.enabled === true &&
    (typeof ao.radius === 'number' || typeof ao.intensity === 'number');
  const shouldEnable =
    ecsEnabled ||
    (ao?.enabled === true &&
      (profile.renderPath === 'deferred' || hasExplicitTuning || gtaoState.explicitProfileAo));
  const hasAmbient = world === undefined || worldHasIndirectAmbientSource(world);
  const strength = hasAmbient ? 1.0 : 0.0;
  const sliceCount = resolved.quality <= 30 ? 2 : 3;
  const stepsPerSide = resolved.quality <= 30 ? 2 : 4;
  const qualityTier = resolved.quality <= 30 ? 0 : 1;

  if (shouldEnable && !gtaoState.installed) {
    const res = host.enableGtao({
      radius: resolved.radius,
      intensity: resolved.intensity,
      strength,
      spatialFilter: resolved.spatialFilter,
      sliceCount,
      stepsPerSide,
      useGBufferNormal: profile.renderPath === 'deferred',
    });
    if (res.ok) {
      gtaoState.installed = true;
      gtaoState.active = true;
      gtaoState.lastQualityTier = qualityTier;
    }
  } else if (gtaoState.installed) {
    if (gtaoState.active !== shouldEnable) {
      host.setFeatureEnabled('kernel.gtao', shouldEnable);
      gtaoState.active = shouldEnable;
    }
    if (shouldEnable) {
      host.setGtaoParams({
        radius: resolved.radius,
        intensity: resolved.intensity,
        strength,
        spatialFilter: resolved.spatialFilter,
        sliceCount,
        stepsPerSide,
        useGBufferNormal: profile.renderPath === 'deferred',
      });
      if (gtaoState.lastQualityTier !== undefined && gtaoState.lastQualityTier !== qualityTier) {
        host.invalidateGtaoGraph();
      }
      gtaoState.lastQualityTier = qualityTier;
    }
  }

  recordGtaoFrameHistory(world, profile, resolved, gtaoState, isFrameSubmission, shouldEnable);
}

type MutableKernelRenderWorldOptions = {
  -readonly [K in keyof KernelRenderWorldOptions]: KernelRenderWorldOptions[K];
};

function assignCompatProfileSubmitOptions(
  submitOpts: MutableKernelRenderWorldOptions,
  profile: RenderProfile,
  isDeferred: boolean,
  hasCompactChannels: boolean,
): void {
  if (profile.lightCount !== undefined) submitOpts.maxLocalLights = profile.lightCount;
  if (profile.subsurfaceQuality !== undefined) {
    submitOpts.subsurfaceQuality = profile.subsurfaceQuality;
  }
  if (isDeferred && profile.visibleSurface === true) submitOpts.visibleSurface = true;
  if (isDeferred && profile.gbufferFormat === 'default') {
    submitOpts.compactGbuffer = true;
    if (hasCompactChannels) submitOpts.compactGbufferChannels = true;
  }
  if (profile.visibilityBuffer === true) submitOpts.visibilityBuffer = true;
  if (profile.clusterLod !== undefined) submitOpts.clusterLod = profile.clusterLod;
  if (isDeferred && profile.deferredDirectionalShadowReceiver === 'projected') {
    submitOpts.projectedDirectionalShadow = true;
  }
}

function assignCompatPassSubmitOptions(
  submitOpts: MutableKernelRenderWorldOptions,
  params: {
    readonly sceneHdrFormat: KernelRenderWorldOptions['sceneHdrFormat'];
    readonly geometryLane: KernelRenderWorldOptions['geometryLane'];
    readonly forwardInlineSsr: KernelRenderWorldOptions['forwardInlineSsr'];
    readonly forwardFullDepthSsao: KernelRenderWorldOptions['forwardFullDepthSsao'];
    readonly deferredAo: KernelRenderWorldOptions['deferredAo'];
    readonly deferredSsr: KernelRenderWorldOptions['deferredSsr'];
    readonly forwardScreenShadow: KernelRenderWorldOptions['forwardScreenShadow'];
  },
  premultipliedAlpha: boolean | undefined,
): void {
  if (params.sceneHdrFormat !== undefined) submitOpts.sceneHdrFormat = params.sceneHdrFormat;
  if (params.forwardInlineSsr !== undefined) submitOpts.forwardInlineSsr = params.forwardInlineSsr;
  if (params.forwardFullDepthSsao !== undefined) {
    submitOpts.forwardFullDepthSsao = params.forwardFullDepthSsao;
  }
  if (params.geometryLane !== undefined) submitOpts.geometryLane = params.geometryLane;
  if (params.deferredAo !== undefined) submitOpts.deferredAo = params.deferredAo;
  if (params.deferredSsr !== undefined) submitOpts.deferredSsr = params.deferredSsr;
  if (params.forwardScreenShadow !== undefined) {
    submitOpts.forwardScreenShadow = params.forwardScreenShadow;
  }
  if (premultipliedAlpha !== undefined) {
    submitOpts.premultipliedAlpha = premultipliedAlpha;
  }
}

function assignCompatOptionalSubmitInputs(
  submitOpts: MutableKernelRenderWorldOptions,
  params: {
    readonly onCameraExtracted: KernelRenderWorldOptions['onCameraExtracted'];
    readonly cameraEntity: KernelRenderWorldOptions['cameraEntity'];
    readonly displayCameraViews: KernelRenderWorldOptions['displayCameraViews'];
    readonly lightFunctionCameraPositions: KernelRenderWorldOptions['lightFunctionCameraPositions'];
    readonly ticketSet: ReceiptReadbackTicketSet | undefined;
    readonly snapshotCopies: KernelRenderWorldOptions['snapshotCopies'];
    readonly extraReadbacks: KernelRenderWorldOptions['extraReadbacks'];
  },
): void {
  if (params.onCameraExtracted !== undefined) {
    submitOpts.onCameraExtracted = params.onCameraExtracted;
  }
  if (params.cameraEntity !== undefined) submitOpts.cameraEntity = params.cameraEntity;
  if (params.displayCameraViews !== undefined) {
    submitOpts.displayCameraViews = params.displayCameraViews;
  }
  if (params.lightFunctionCameraPositions !== undefined) {
    submitOpts.lightFunctionCameraPositions = params.lightFunctionCameraPositions;
  }
  if (params.ticketSet !== undefined) {
    const t = params.ticketSet;
    if (t.displayTicketId !== undefined) submitOpts.readbackTicketId = t.displayTicketId;
    if (t.hdrTicketId !== undefined) submitOpts.hdrReadbackTicketId = t.hdrTicketId;
    if (t.ldrTicketId !== undefined) submitOpts.ldrReadbackTicketId = t.ldrTicketId;
    if (t.visibleSurfaceTicketId !== undefined) {
      submitOpts.visibleSurfaceReadbackTicketId = t.visibleSurfaceTicketId;
    }
    if (t.geometryRoutingTicketId !== undefined) {
      submitOpts.geometryRoutingReadbackTicketId = t.geometryRoutingTicketId;
    }
  }
  if (params.snapshotCopies !== undefined) submitOpts.snapshotCopies = params.snapshotCopies;
  if (params.extraReadbacks !== undefined) submitOpts.extraReadbacks = params.extraReadbacks;
}

export function buildCompatSubmitWorldOptions(params: {
  readonly width: number;
  readonly height: number;
  readonly deviceGeneration: number;
  readonly deltaSeconds: number;
  readonly elapsedSeconds: number;
  readonly frameId: number;
  readonly onCameraExtracted: KernelRenderWorldOptions['onCameraExtracted'];
  readonly cameraEntity: KernelRenderWorldOptions['cameraEntity'];
  readonly displayCameraViews: KernelRenderWorldOptions['displayCameraViews'];
  readonly lightFunctionCameraPositions: KernelRenderWorldOptions['lightFunctionCameraPositions'];
  readonly profile: RenderProfile;
  readonly maxRenderShortSide: number | undefined;
  readonly activeDrsScale: number;
  readonly isDeferred: boolean;
  readonly hasCompactChannels: boolean;
  readonly sceneHdrFormat: KernelRenderWorldOptions['sceneHdrFormat'];
  readonly geometryLane: KernelRenderWorldOptions['geometryLane'];
  readonly forwardInlineSsr: KernelRenderWorldOptions['forwardInlineSsr'];
  readonly forwardFullDepthSsao: KernelRenderWorldOptions['forwardFullDepthSsao'];
  readonly deferredAo: KernelRenderWorldOptions['deferredAo'];
  readonly deferredSsr: KernelRenderWorldOptions['deferredSsr'];
  readonly forwardScreenShadow: KernelRenderWorldOptions['forwardScreenShadow'];
  readonly ticketSet: ReceiptReadbackTicketSet | undefined;
  readonly outputPolicy: StandardCompatOutputPolicy;
  readonly outputColorSpace: OutputColorSpace;
  readonly snapshotCopies: KernelRenderWorldOptions['snapshotCopies'];
  readonly extraReadbacks: KernelRenderWorldOptions['extraReadbacks'];
}): KernelRenderWorldOptions {
  const { profile, outputPolicy } = params;
  const outputContract = resolveEffectiveOutputContract(outputPolicy, profile);
  const scaleCap = profile.quality?.sceneShortSide ?? params.maxRenderShortSide ?? 0;
  const capScale = scaleCap > 0 ? scaleCap / Math.min(params.width, params.height) : 1;
  const effectiveScale = Math.min(
    params.activeDrsScale,
    profile.quality?.resolutionScale ?? 1,
    capScale,
  );
  const submitOpts: MutableKernelRenderWorldOptions = {
    width: params.width,
    height: params.height,
    deviceGeneration: params.deviceGeneration,
    deltaSeconds: params.deltaSeconds,
    elapsedSeconds: params.elapsedSeconds,
    frameId: params.frameId,
    renderPath: profile.renderPath,
    forwardPrepass: profile.forwardPrepass,
    directOutput: profile.directOutput,
    ibl: profile.ibl,
    virtualShadowMap: profile.virtualShadowMap,
    renderScale: effectiveScale >= 0.999 ? 1 : effectiveScale,
    outputColorSpace: params.outputColorSpace,
    portableOutputContract: outputContract === 'standard-output-v1',
    outputDither: outputPolicy.outputDither,
    outputContract,
    contactShadows: profile.contactShadows,
  };
  assignCompatOptionalSubmitInputs(submitOpts, params);
  if (effectiveScale < 0.999 && scaleCap > 0 && effectiveScale === capScale) {
    submitOpts.fixedSceneScale = true;
  }
  assignCompatProfileSubmitOptions(
    submitOpts,
    profile,
    params.isDeferred,
    params.hasCompactChannels,
  );
  assignCompatPassSubmitOptions(submitOpts, params, outputPolicy.premultipliedAlpha);
  return submitOpts;
}

export function buildCompatSubmittedFrameReceipt<TMapping>(params: {
  readonly frameId: number;
  readonly deviceGeneration: number;
  readonly backendId: 'wgpu-webgl2' | 'webgpu';
  readonly graphGeneration: number;
  readonly configurationRevision: number | undefined;
  readonly presentation: FrameReceipt['presentation'];
  readonly completed: FrameReceipt['completed'];
  readonly coldVolumePending: boolean;
  readonly domains: readonly CompatObservationDomain[] | undefined;
  readonly mapping: TMapping | undefined;
  readonly shadowWorkload: FrameReceipt['shadowWorkload'];
  readonly editorAssistance: FrameReceipt['editorAssistance'];
}): FrameReceipt {
  const receipt: {
    -readonly [K in keyof FrameReceipt]: FrameReceipt[K];
  } & { displayMapping?: TMapping } = {
    frameId: params.frameId,
    deviceGeneration: params.deviceGeneration,
    backendId: params.backendId,
    graphGeneration: params.graphGeneration,
    presentation: params.presentation,
    completed: params.completed,
  };
  if (params.configurationRevision !== undefined) {
    receipt.configurationRevision = params.configurationRevision;
  }
  if (params.coldVolumePending) {
    // Runtime compat code predates the narrower render-kernel union; keep the existing wire value.
    receipt.presentationPendingReason = Object.freeze({
      code: 'feature-pipeline-preparation' as const,
      pass: 'volumetric-fog' as const,
    }) as unknown as NonNullable<FrameReceipt['presentationPendingReason']>;
    receipt.preparationCompleted = Promise.resolve(ok(undefined));
  }
  if (params.domains !== undefined) receipt.observationDomains = params.domains;
  if (params.mapping !== undefined) receipt.displayMapping = params.mapping;
  if (params.shadowWorkload !== undefined) receipt.shadowWorkload = params.shadowWorkload;
  if (params.editorAssistance !== undefined) receipt.editorAssistance = params.editorAssistance;
  return receipt;
}

export function buildCompatScreenAoSubmitPayload(
  resolved: ReturnType<typeof readEffectiveAmbientOcclusion>,
  executionOverride: CompatGtaoState['executionOverride'],
) {
  return {
    enabled: true as const,
    method: resolved.method,
    radius: resolved.radius,
    intensity: resolved.intensity,
    power: resolved.power,
    bias: resolved.bias,
    fadeDistance: resolved.fadeDistance,
    fadeRadius: resolved.fadeRadius,
    radiusInWorldSpace: resolved.radiusInWorldSpace,
    mipBlend: resolved.mipBlend,
    mipScale: resolved.mipScale,
    mipThreshold: resolved.mipThreshold,
    mipLevelFactor: resolved.mipLevelFactor,
    levels: resolved.levels,
    qualityPermutation: resolved.qualityPermutation,
    spatialFilter: resolved.spatialFilter,
    temporalFilter: resolved.temporalFilter,
    downsample: resolved.downsample,
    useNormals: resolved.useNormals,
    execution: executionOverride,
    falloffEnd: resolved.falloffEnd,
    thicknessBlend: resolved.thicknessBlend,
    numAngles: resolved.numAngles,
    filterWidth: resolved.filterWidth,
    temporalBlendWeight: resolved.temporalBlendWeight,
  };
}

export function buildCompatForwardScreenShadowOption(
  renderTargetWorld: World,
  profile: RenderProfile,
  eligible: boolean,
  forwardAoActive: boolean,
  forwardAoResolved: ReturnType<typeof readEffectiveAmbientOcclusion> | undefined,
  pointShadowsPublished: boolean,
) {
  if (!eligible || profile.directOutput === true) {
    return undefined;
  }
  return {
    enabled: true,
    ambientOcclusion: forwardAoActive,
    aoRadius: forwardAoResolved?.radius ?? 2.0,
    aoBias: forwardAoResolved?.bias ?? 3.0,
    aoIntensity: forwardAoResolved?.intensity ?? 0.5,
    aoStrength: worldHasIndirectAmbientSource(renderTargetWorld) ? 1.0 : 0.0,
    gatherSpot:
      (profile as { readonly forwardShadowSpotFilter?: string }).forwardShadowSpotFilter ===
      'gather',
    viewFade:
      (profile as { readonly forwardShadowViewFade?: boolean }).forwardShadowViewFade === true,
    pointShadowsPublished,
  };
}

export function submitOffscreenTargetPasses(
  host: KernelRenderHost,
  world: World,
  passes: readonly OffscreenTargetCameraPass[],
  cameraViewPasses: readonly CameraViewSnapshotPass[],
  targetRegistry: KernelCompatTargetRegistry,
  outputFormat: GPUTextureFormat,
  dt: number,
  sampleTime: number,
  frameId: number,
  lightFunctionCameraPositions: readonly (readonly [number, number, number])[] | undefined,
  renderPath: RenderProfile['renderPath'],
  pendingRenderedMarks: (() => void)[],
  geometryLane?: 'automatic' | 'direct',
): Result<void, RenderError> {
  // Bind EcsAssetSync.currentWorld before the first full sync so video textures
  // resolve VIDEO_SOURCE_PROVIDER_KEY on frame 1 instead of firing a spurious miss.
  host.ecsSource.resolveTextureAssetId(world, host.renderer, 0 as never);
  for (const p of passes) {
    const res = host.renderWorld(world, {
      width: p.width,
      height: p.height,
      deltaSeconds: dt,
      elapsedSeconds: sampleTime,
      frameId,
      lightFunctionCameraPositions,
      renderPath,
      ...(geometryLane !== undefined ? { geometryLane } : {}),
      cameraEntity: p.cameraEntity,
      outputTextureId: p.textureId,
      outputTextureFormats: [p.format],
      outputColorLayer: p.layer,
      readbackTicketId: p.readbackTicketId,
      ...(p.excludedEntities === undefined ? {} : { excludedEntities: p.excludedEntities }),
    });
    if (!res.ok) return err(makeKernelCompatError(res.error.message));
    const viewExecuted = host.getExecutedPassNames();
    const viewRawPasses =
      viewExecuted.length > 0
        ? viewExecuted
        : (host.inspectGraph()?.passes.map((entry) => entry.name) ?? []);
    const viewExecutedPasses = collectExecutedCompatPassNames(viewRawPasses);
    pendingRenderedMarks.push(() => p.markRendered(viewExecutedPasses));
  }
  for (const vp of cameraViewPasses) {
    const scratchTex = targetRegistry.ensureViewScratchTexture(vp.width, vp.height, outputFormat);
    const res = host.renderWorld(world, {
      width: vp.width,
      height: vp.height,
      deltaSeconds: dt,
      elapsedSeconds: sampleTime,
      frameId,
      lightFunctionCameraPositions,
      renderPath,
      ...(geometryLane !== undefined ? { geometryLane } : {}),
      cameraEntity: vp.cameraEntity,
      ...(scratchTex === undefined ? {} : { outputTextureId: scratchTex }),
      snapshotCopies: vp.snapshotCopies,
    });
    if (!res.ok) return err(makeKernelCompatError(res.error.message));
  }
  return ok(undefined);
}

export function worldHasVideoSourceProvider(world: World): boolean {
  const raw = (
    world as unknown as {
      readonly resources?: ReadonlyMap<{ readonly name?: string }, { getSource?: unknown }>;
    }
  ).resources;
  if (raw === undefined) return false;
  for (const [key, value] of raw) {
    if (key?.name === 'VideoSourceProvider' && typeof value?.getSource === 'function') {
      return true;
    }
  }
  return false;
}

export function submitKernelWorldChecked(
  host: KernelRenderHost,
  world: World,
  renderOpts: Parameters<KernelRenderHost['renderWorld']>[1],
  allowQueue = false,
):
  | { readonly ok: true; readonly submission?: PendingFrameSubmission }
  | {
      readonly ok: false;
      readonly error: RenderError;
      readonly failureStage: 'encode-failed' | 'submit-failed';
    } {
  try {
    // Bind EcsAssetSync.currentWorld before the first full sync so video textures
    // resolve VIDEO_SOURCE_PROVIDER_KEY on frame 1 instead of firing a spurious miss.
    host.ecsSource.resolveTextureAssetId(world, host.renderer, 0 as never);
    const res = allowQueue
      ? host.renderWorld(world, renderOpts, true)
      : host.renderWorld(world, renderOpts);
    if (!res.ok) {
      return {
        ok: false,
        error: makeKernelCompatError(res.error.message),
        failureStage: 'submit-failed',
      };
    }
    if (allowQueue && res.value && 'finish' in res.value) {
      return { ok: true, submission: res.value };
    }
    return { ok: true };
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    const isRhiDescriptor =
      cause !== null &&
      typeof cause === 'object' &&
      (cause as { readonly code?: unknown }).code === 'rhi-descriptor-invalid';
    return {
      ok: false,
      error: isRhiDescriptor
        ? makeKernelCompatError(message, 'device-operation-failed', { cause })
        : makeKernelCompatError(message),
      failureStage: 'encode-failed',
    };
  }
}

export function runCompatDisposeSteps(
  steps: readonly (readonly [string, () => void])[],
): Result<void, RenderError> {
  const causes: Array<{
    readonly code: string;
    readonly expected: string;
    readonly hint: string;
  }> = [];
  for (const [label, action] of steps) {
    try {
      action();
    } catch (cause) {
      causes.push({
        code: 'cleanup-failed',
        expected: `${label} completes during Renderer.dispose() without throwing`,
        hint: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }
  if (causes.length === 0) return ok(undefined);
  return err(
    new RendererOperationError('cleanup-failed', {
      operation: 'dispose',
      causes: Object.freeze(causes),
    }) as unknown as RenderError,
  );
}

/**
 * Constructs a `Renderer`-compatible host backed by `createKernelRenderer` / `KernelRenderHost`.
 */
const BOOT_DEFAULT_FALSE_AXES = new Set<string>([
  'ALPHA_MASK',
  'CLIPPING_PLANES',
  'CLUSTER_FORWARD_AVAILABLE',
  'COVERAGE_ONLY',
  'DIRECTIONAL_SHADOW_SIMPLE',
  'FORWARD_INLINE_SSR',
  'GPU_DRIVEN_SCENE_INDEX_AVAILABLE',
  'GPU_DRIVEN_SCENE_INDEX_EXPLICIT',
  'GPU_SCENE_DIRECT',
  'LEAN_LIGHTING',
  'LOD_DITHER',
  'PER_INSTANCE_REGION',
  'PROBE_BLEND_AVAILABLE',
  'REFLECTION_FALLBACK_AVAILABLE',
  'STANDARD_LEAN_INPUTS',
  'TRANSMISSION_AVAILABLE',
  'VERTEX_COLOR_AVAILABLE',
  'VISIBLE_SURFACE_AVAILABLE',
  'WATER_INFO_RGBA16',
  'WATER_WAVES_AVAILABLE',
]);

export function resolveBootMaterialShaderCapValues(
  caps: KernelDeviceCaps | undefined,
): Record<string, boolean> {
  const webgl2 = caps?.backendKind === 'wgpu-webgl2';
  const storageCapable = !webgl2 && caps?.storageBuffer !== false;
  const maxSampled = caps?.limits?.maxSampledTexturesPerShaderStage ?? 16;
  return {
    STORAGE_BUFFER_AVAILABLE: storageCapable,
    WEBGL2_COMPAT: webgl2,
    ATMOSPHERE_AVAILABLE:
      storageCapable && maxSampled >= MATERIAL_SHADER_ATMOSPHERE_MIN_SAMPLED_TEXTURES,
    EXTENDED_LIGHTING_AVAILABLE:
      storageCapable && maxSampled >= MATERIAL_SHADER_EXTENDED_LIGHTING_MIN_SAMPLED_TEXTURES,
    PROJECTOR_AVAILABLE:
      storageCapable && maxSampled >= MATERIAL_SHADER_PROJECTOR_MIN_SAMPLED_TEXTURES,
    SKINNING_DISABLED: true,
  };
}

export function installBootMaterialShaderManifest(
  registry: AssetRegistry['shaderRegistry'] | undefined,
  caps: KernelDeviceCaps | undefined,
): void {
  if (registry === undefined || typeof registry.materialShaderManifestEntries !== 'function') {
    return;
  }
  const capValues = resolveBootMaterialShaderCapValues(caps);
  for (const msEntry of registry.materialShaderManifestEntries()) {
    if (
      msEntry.identifier.startsWith('forgeax::engine-') ||
      registry.isSourceBackedMaterialArtifact?.(msEntry.identifier) === true ||
      registry.materialArtifactDeclaration?.(msEntry.identifier) !== undefined
    ) {
      continue;
    }
    const variants = msEntry.variants ?? [];
    const axes = new Set<string>();
    for (const v of variants) {
      if (v.defines !== undefined) {
        for (const key of Object.keys(v.defines)) axes.add(key);
      }
    }
    const sorted = [...axes]
      .sort()
      .map(
        (axis) =>
          [axis, axis in capValues ? capValues[axis] : !BOOT_DEFAULT_FALSE_AXES.has(axis)] as const,
      );
    const definesKey = sorted.every(([, val]) => val === true)
      ? ''
      : sorted.map(([k, val]) => `${k}=${val}`).join('+');
    const tplRes = registry.installMaterialManifestTemplate?.(msEntry.identifier, definesKey);
    if (tplRes?.ok) continue;
    if (variants.length > 0) {
      const fallbackKey = variants[0]?.definesKey;
      if (fallbackKey !== undefined) {
        const fbRes = registry.installMaterialManifestTemplate?.(msEntry.identifier, fallbackKey);
        if (fbRes?.ok) continue;
      }
    }
    const chosen = variants.find((v) => v.definesKey === definesKey) ?? variants[0];
    const selected = chosen ?? msEntry;
    const wgsl = selected.composedWgsl ?? msEntry.composedWgsl;
    if (typeof wgsl !== 'string' || wgsl.length === 0) continue;
    let paramSchema: readonly unknown[] = [];
    if (typeof msEntry.paramSchema === 'string' && msEntry.paramSchema.length > 0) {
      try {
        paramSchema = JSON.parse(msEntry.paramSchema) as readonly unknown[];
      } catch {
        paramSchema = [];
      }
    }
    const entryPoints =
      chosen?.entryPoints ??
      chosen?.receipt?.entryPoints ??
      msEntry.entryPoints ??
      msEntry.receipt?.entryPoints;
    const receipt = chosen?.receipt ?? msEntry.receipt;
    try {
      registry.installMaterialArtifact(msEntry.identifier, {
        ...(selected.forwardFog !== undefined || selected.receipt?.forwardFog !== undefined
          ? { forwardFog: selected.forwardFog ?? selected.receipt?.forwardFog }
          : {}),
        source: wgsl,
        ...(entryPoints === undefined ? {} : { entryPoints }),
        paramSchema: paramSchema as never,
        ...(receipt === undefined ? {} : { receipt }),
      });
    } catch {
      // Ignore already-installed or incompatible manifest entries.
    }
  }
}

function isDefaultStandardProfileAo(ao: RenderProfile['ambientOcclusion']): boolean {
  if (ao === DEFAULT_STANDARD_PROFILE.ambientOcclusion) return true;
  return (
    Object.isFrozen(ao) &&
    Object.keys(ao).length === 2 &&
    ao.enabled === true &&
    ao.method === DEFAULT_STANDARD_PROFILE.ambientOcclusion.method
  );
}

export function isExplicitProfileAoConfig(
  ao: RenderProfile['ambientOcclusion'] | undefined,
  inheritedAo?: RenderProfile['ambientOcclusion'] | undefined,
): boolean {
  if (ao === undefined || ao.enabled === false) return false;
  if (inheritedAo !== undefined && ao === inheritedAo) return false;
  return !isDefaultStandardProfileAo(ao);
}

export function updateExplicitProfileAoState(
  gtaoState: CompatGtaoState,
  nextAo: RenderProfile['ambientOcclusion'] | undefined,
  prevAo: RenderProfile['ambientOcclusion'] | undefined,
): void {
  if (nextAo === undefined || nextAo === prevAo) return;
  if (nextAo.enabled === false || isDefaultStandardProfileAo(nextAo)) {
    gtaoState.explicitProfileAo = false;
    return;
  }
  gtaoState.explicitProfileAo = true;
}

function collectClusterWorkLights(renderTargetWorld: World | undefined): {
  readonly localLightCount: number;
  readonly lightFingerprint: string;
} {
  let localLightCount = 0;
  const lightParts: string[] = [];
  if (renderTargetWorld !== undefined) {
    const pq = renderTargetWorld.query({ read: [PointLight], optional: [Transform] });
    if (pq.ok) {
      pq.value.forEach((row) => {
        const p = row.get(PointLight);
        const t = row.get(Transform);
        if ((p.intensity ?? 0) <= 0 || (p.range ?? 0) <= 0) return;
        localLightCount += 1;
        lightParts.push(
          `p:${t?.pos?.[0] ?? 0},${t?.pos?.[1] ?? 0},${t?.pos?.[2] ?? 0}:${p.intensity}:${p.range}:${p.color?.[0] ?? 1},${p.color?.[1] ?? 1},${p.color?.[2] ?? 1}`,
        );
      });
    }
    const sq = renderTargetWorld.query({ read: [SpotLight], optional: [Transform] });
    if (sq.ok) {
      sq.value.forEach((row) => {
        const s = row.get(SpotLight);
        const t = row.get(Transform);
        if ((s.intensity ?? 0) <= 0 || (s.range ?? 0) <= 0) return;
        localLightCount += 1;
        lightParts.push(
          `s:${t?.pos?.[0] ?? 0},${t?.pos?.[1] ?? 0},${t?.pos?.[2] ?? 0}:${s.intensity}:${s.range}`,
        );
      });
    }
  }
  return { localLightCount, lightFingerprint: `${localLightCount}|${lightParts.join(';')}` };
}

function resolveClusterWorkMetrics(
  localLightCount: number,
  changed: boolean,
  isWebGl2Transport: boolean,
  lastClusterTransportGen: number,
  fallbackUpload: ReturnType<KernelRenderHost['getLastClusterFallbackUpload']> | undefined,
) {
  const acceptedWriteBytes = changed && localLightCount > 0 ? localLightCount * 64 : 0;
  const clusterTransportGen =
    fallbackUpload !== undefined && fallbackUpload.generation > 0
      ? fallbackUpload.generation
      : Math.max(1, lastClusterTransportGen);
  const clusterUsedRows =
    fallbackUpload !== undefined
      ? fallbackUpload.rows
      : localLightCount > 0
        ? Math.max(1, localLightCount)
        : 0;
  const clusterRowBytes =
    fallbackUpload !== undefined ? fallbackUpload.rowBytes : isWebGl2Transport ? 1024 * 16 : 0;
  const effectiveWriteBytes =
    fallbackUpload !== undefined ? fallbackUpload.writeBytes : acceptedWriteBytes;
  const effectivePackedSlots =
    fallbackUpload !== undefined
      ? fallbackUpload.writeBytes > 0
        ? localLightCount
        : 0
      : changed
        ? localLightCount
        : 0;
  return {
    clusterTransportGen,
    clusterUsedRows,
    clusterRowBytes,
    effectiveWriteBytes,
    effectivePackedSlots,
  };
}

export function buildClusterWorkObservationTrace(params: {
  readonly renderTargetWorld: World | undefined;
  readonly receipt: FrameReceipt;
  readonly cameraEntityKey: number | undefined;
  readonly frameId: number;
  readonly graphGeneration: number;
  readonly isWebGl2Transport: boolean;
  readonly host: KernelRenderHost;
  readonly lastLocalLightFingerprint: string | undefined;
  readonly lastClusterTransportGen: number;
  readonly lastGraphTargetCopy: Record<string, unknown> | undefined;
}) {
  const { localLightCount, lightFingerprint } = collectClusterWorkLights(params.renderTargetWorld);
  const changed = lightFingerprint !== params.lastLocalLightFingerprint;
  const nextLocalLightFingerprint = changed ? lightFingerprint : params.lastLocalLightFingerprint;
  const nextClusterTransportGen = changed
    ? params.lastClusterTransportGen + 1
    : params.lastClusterTransportGen;
  const fallbackUpload = params.isWebGl2Transport
    ? params.host.getLastClusterFallbackUpload()
    : undefined;
  const metrics = resolveClusterWorkMetrics(
    localLightCount,
    changed,
    params.isWebGl2Transport,
    nextClusterTransportGen,
    fallbackUpload,
  );
  const trace = Object.freeze({
    recordFrameNumber: Math.max(0, params.frameId - 1),
    recordStatus: 'submitted',
    observationFrameId: params.receipt.frameId,
    deviceGeneration: params.receipt.deviceGeneration,
    graphGeneration: params.graphGeneration,
    viewEntityKey: params.cameraEntityKey ?? 0,
    clusterTransportGeneration: metrics.clusterTransportGen,
    clusterWork: Object.freeze({
      status: 'captured' as const,
      frameNumber: Math.max(0, params.frameId - 1),
      deviceGeneration: params.receipt.deviceGeneration,
      graphGeneration: params.graphGeneration,
      viewEntityKey: params.cameraEntityKey ?? 0,
      clusterTransportGeneration: metrics.clusterTransportGen,
      ...(params.isWebGl2Transport
        ? { clusterUsedRows: metrics.clusterUsedRows, clusterRowBytes: metrics.clusterRowBytes }
        : {}),
      transport: params.isWebGl2Transport ? ('cpu-texture' as const) : ('storage-buffer' as const),
      scope: params.isWebGl2Transport
        ? ('cluster-texture-host-regions' as const)
        : ('light-data-buffer' as const),
      invocations: 1,
      packedLightSlots: metrics.effectivePackedSlots,
      acceptedWriteBytes: metrics.effectiveWriteBytes,
      writeSucceeded: true,
    }),
    receipt: Object.freeze({
      publicReceiptFrameId: params.receipt.frameId,
      deviceGeneration: params.receipt.deviceGeneration,
      presentation: params.receipt.presentation,
      completion: 'completed',
    }),
    ...(params.lastGraphTargetCopy === undefined
      ? {}
      : { graphTargetCopy: params.lastGraphTargetCopy }),
  });
  return { trace, nextLocalLightFingerprint, nextClusterTransportGen };
}

export async function applyInitialRenderPlugins(
  slots: RenderPluginSlotRegistry,
  options: {
    readonly renderPlugins?: readonly Plugin[] | undefined;
    readonly targetCapabilities?: readonly TargetCapability[] | undefined;
  },
): Promise<void> {
  if (options.renderPlugins === undefined) return;
  const pending = options.renderPlugins.filter((plugin) => {
    const id = readPluginDescriptor(plugin)?.id;
    return id === undefined || !slots.hasPlugin(id);
  });
  if (pending.length === 0) return;
  const ctx = new Context();
  slots.attachPluginContext(ctx);
  await ctx.plugin(renderKernelPlugin(slots));
  await mountPlugins(
    ctx,
    pending,
    options.targetCapabilities ?? DEFAULT_BROWSER_TARGET_CAPABILITIES,
  );
}
