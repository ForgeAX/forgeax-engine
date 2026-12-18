import { mipDimension, numMipLevels, type RenderTextureSourceToken } from '@forgeax/engine-types';
import type { RenderResult, RenderTargetEnvironmentSource } from './color-space.js';
import {
  type RenderError,
  RenderTargetCapabilityMissingError,
  RenderTargetDescriptorInvalidError,
  RenderTargetOperationFailedError,
  RenderTargetStateInvalidError,
} from './render-errors.js';
export interface RenderTargetEnvironmentLease {
  readonly source: RenderTargetEnvironmentSource;
  release(): RenderResult<void, RenderError>;
}
type RenderTargetFormatU0 = 'rgba16float' | 'rgba8unorm' | 'rgba8unorm-srgb' | 'r8unorm';
type RenderTargetFormatU1 = 'rg8unorm' | 'r16float' | 'rg16float' | 'r32float';
type RenderTargetFormatU2 = 'rg32float' | 'rgba32float';
export type RenderTargetFormat = RenderTargetFormatU0 | RenderTargetFormatU1 | RenderTargetFormatU2;
export function isFloat32TargetFormat(format: RenderTargetFormat): boolean {
  return format === 'r32float' || format === 'rg32float' || format === 'rgba32float';
}
export type RenderTargetShape = '2d' | 'cube' | '3d' | '2d-array';
export type RenderTargetLayeredShape = '3d' | '2d-array';
export type RenderTargetMipLevels = 1 | 'full';
export type RenderTargetSampleCount = 1 | 4;
export type RenderTargetDepthFormat =
  | 'depth24plus-stencil8'
  | 'depth32float-stencil8'
  | 'depth32float';
type RenderTargetDescriptorFacts = Readonly<Record<'width' | 'height', number>> &
  Readonly<Record<'sampled' | 'readback', boolean>> & {
    readonly sampleCount: RenderTargetSampleCount;
    readonly mipLevels: RenderTargetMipLevels;
    readonly format: RenderTargetFormat;
    readonly depth?: RenderTargetDepthFormat;
    readonly sampledDepth?: boolean;
  };
export type RenderTargetDescriptor =
  | (RenderTargetDescriptorFacts & {
      readonly shape: '2d' | 'cube';
      readonly depthOrArrayLayers?: never;
    })
  | (RenderTargetDescriptorFacts & {
      readonly shape: RenderTargetLayeredShape;
      readonly depthOrArrayLayers: number;
    });
export function renderTargetLayerCount(descriptor: RenderTargetDescriptor): number {
  switch (descriptor.shape) {
    case '2d':
      return 1;
    case 'cube':
      return 6;
    case '3d':
    case '2d-array':
      return descriptor.depthOrArrayLayers;
  }
}
declare const RenderTargetBrand: unique symbol;
declare const RenderTargetReadbackTicketBrand: unique symbol;
export interface RenderTarget {
  readonly [RenderTargetBrand]: 'RenderTarget';
}
export type RenderTargetTextureAspect = 'color' | 'depth';
export interface RenderTargetTextureSourceOptions {
  readonly aspect: RenderTargetTextureAspect;
  readonly dimension: RenderTargetShape;
  readonly mipLevel: number;
  readonly mipLevels?: 'chain';
}
export interface RenderTargetTextureSource extends RenderTextureSourceToken {
  readonly source: 'target';
}
export interface RenderTargetReadbackRequest {
  readonly mipLevel: number;
  readonly layer?: number;
}
export interface RenderTargetReadbackTicket {
  readonly [RenderTargetReadbackTicketBrand]: 'RenderTargetReadbackTicket';
}
export type RenderTargetReadbackData = Readonly<
  Record<'frameId' | 'deviceGeneration' | 'mipLevel' | 'bytesPerRow' | 'byteLength', number>
> & {
  readonly bytes: Uint8Array;
  readonly ticket: RenderTargetReadbackTicket;
  readonly layer?: number;
};
declare const FramebufferSnapshotTicketBrand: unique symbol;
export type FramebufferSnapshotRegion = Readonly<Record<'x' | 'y' | 'width' | 'height', number>>;
export interface FramebufferSnapshotRequest {
  readonly region: FramebufferSnapshotRegion;
  readonly destination?: { readonly x: number; readonly y: number };
  readonly camera?: number;
}
export interface FramebufferSnapshotTicket {
  readonly [FramebufferSnapshotTicketBrand]: 'FramebufferSnapshotTicket';
}
export type FramebufferSnapshotData = Readonly<Record<'frameId' | 'deviceGeneration', number>> & {
  readonly ticket: FramebufferSnapshotTicket;
  readonly camera: number | undefined;
  readonly region: FramebufferSnapshotRegion;
  readonly destination: { readonly x: number; readonly y: number };
  readonly sourceExtent: { readonly width: number; readonly height: number };
};
export type RenderTargetAdmissionLimits = Readonly<
  Record<
    | 'maxTextureDimension2D'
    | 'maxTextureDimension3D'
    | 'maxTextureArrayLayers'
    | 'maxBytesPerTarget',
    number
  >
> & {
  readonly depthFormats: readonly RenderTargetDepthFormat[];
  readonly sampleCounts: readonly RenderTargetSampleCount[];
  readonly renderableFormats: readonly RenderTargetFormat[];
};
export const RENDER_TARGET_FORMAT_BYTES: Readonly<Record<RenderTargetFormat, number>> = {
  rgba16float: 8,
  rgba8unorm: 4,
  'rgba8unorm-srgb': 4,
  r8unorm: 1,
  rg8unorm: 2,
  r16float: 2,
  rg16float: 4,
  r32float: 4,
  rg32float: 8,
  rgba32float: 16,
};
export const RENDER_TARGET_DEPTH_ATTACHMENT = {
  format: 'depth32float-stencil8',
  bytesPerPixel: 8,
} as const;
export function renderTargetMipCount(descriptor: RenderTargetDescriptor): number {
  return descriptor.mipLevels === 1 ? 1 : numMipLevels(descriptor);
}
export function resolveRenderTargetMipExtent(
  descriptor: RenderTargetDescriptor,
  mipLevel: number,
): { readonly width: number; readonly height: number } {
  const level = Math.max(0, Math.min(mipLevel, renderTargetMipCount(descriptor) - 1));
  return {
    width: mipDimension(descriptor.width, level),
    height: mipDimension(descriptor.height, level),
  };
}
export function renderTargetAllocationBytes(descriptor: RenderTargetDescriptor): number {
  const layers = renderTargetLayerCount(descriptor);
  const basePixels = descriptor.width * descriptor.height;
  let colorPixels = 0;
  for (let level = 0; level < renderTargetMipCount(descriptor); level++) {
    const extent = resolveRenderTargetMipExtent(descriptor, level);
    colorPixels += extent.width * extent.height;
  }
  if (descriptor.sampleCount > 1) colorPixels += basePixels * descriptor.sampleCount;
  return (
    colorPixels * layers * RENDER_TARGET_FORMAT_BYTES[descriptor.format] +
    basePixels * RENDER_TARGET_DEPTH_ATTACHMENT.bytesPerPixel * descriptor.sampleCount
  );
}
export const invalidTargetDescriptor = (
  field: string,
  value: unknown,
  expected: string,
): RenderResult<never, RenderError> => ({
  ok: false,
  error: new RenderTargetDescriptorInvalidError({ field, value, expected }),
});
export const invalidTargetState = (
  detail: ConstructorParameters<typeof RenderTargetStateInvalidError>[0],
): RenderResult<never, RenderError> => ({
  ok: false,
  error: new RenderTargetStateInvalidError(detail),
});
export const targetOperationFailed = (
  detail: ConstructorParameters<typeof RenderTargetOperationFailedError>[0],
): RenderResult<never, RenderError> => ({
  ok: false,
  error: new RenderTargetOperationFailedError(detail),
});
const missingCapability = (
  requested: string,
  capability: string,
  actual: string,
): RenderResult<never, RenderError> => ({
  ok: false,
  error: new RenderTargetCapabilityMissingError({
    operation: 'create',
    requested,
    capability,
    actual,
  }),
});
function admitRenderTargetShape(
  d: RenderTargetDescriptor,
  limits: RenderTargetAdmissionLimits,
): RenderResult<never, RenderError> | undefined {
  if (d.shape === 'cube' && d.width !== d.height)
    return invalidTargetDescriptor('shape', d.shape, 'cube width === height');
  if (d.shape === '2d-array' && d.depthOrArrayLayers > limits.maxTextureArrayLayers)
    return missingCapability(
      String(d.depthOrArrayLayers),
      'maxTextureArrayLayers',
      String(limits.maxTextureArrayLayers),
    );
  if (d.shape === '3d') {
    if (d.depthOrArrayLayers > limits.maxTextureDimension3D)
      return missingCapability(
        String(d.depthOrArrayLayers),
        'maxTextureDimension3D',
        String(limits.maxTextureDimension3D),
      );
    for (const field of ['sampleCount', 'mipLevels'] as const)
      if (d[field] !== 1) return invalidTargetDescriptor(field, d[field], '1 for a 3d target');
  }
  return undefined;
}
const isPosInt = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1;
export function admitRenderTargetDescriptor(
  d: RenderTargetDescriptor,
  limits: RenderTargetAdmissionLimits,
): RenderResult<RenderTargetDescriptor, RenderError> {
  for (const field of ['width', 'height'] as const)
    if (!isPosInt(d[field])) return invalidTargetDescriptor(field, d[field], 'an integer >= 1');
  const layered = d.shape === '3d' || d.shape === '2d-array';
  if (!layered && d.depthOrArrayLayers !== undefined)
    return invalidTargetDescriptor(
      'depthOrArrayLayers',
      d.depthOrArrayLayers,
      `omitted for a ${d.shape} target`,
    );
  if (layered && !isPosInt(d.depthOrArrayLayers))
    return invalidTargetDescriptor('depthOrArrayLayers', d.depthOrArrayLayers, 'an integer >= 1');
  const maxExtent = d.shape === '3d' ? limits.maxTextureDimension3D : limits.maxTextureDimension2D;
  if (d.width > maxExtent || d.height > maxExtent)
    return invalidTargetDescriptor(
      'extent',
      { width: d.width, height: d.height },
      `width and height <= ${maxExtent}`,
    );
  const shape = admitRenderTargetShape(d, limits);
  if (shape !== undefined) return shape;
  if (!limits.renderableFormats.includes(d.format))
    return missingCapability(d.format, 'renderableFormats', limits.renderableFormats.join(', '));
  if (d.sampleCount === 4 && isFloat32TargetFormat(d.format))
    return invalidTargetDescriptor('sampleCount', d.sampleCount, `1 for a ${d.format} target`);
  if (!limits.sampleCounts.includes(d.sampleCount))
    return missingCapability(String(d.sampleCount), 'sampleCounts', limits.sampleCounts.join(', '));
  if (d.depth !== undefined && !limits.depthFormats.includes(d.depth))
    return missingCapability(d.depth, 'depthFormats', limits.depthFormats.join(', '));
  const bytes = renderTargetAllocationBytes(d);
  if (bytes > limits.maxBytesPerTarget)
    return invalidTargetDescriptor(
      'bytes',
      bytes,
      `estimated allocation <= ${limits.maxBytesPerTarget}`,
    );
  return { ok: true, value: d };
}
type RenderTargetMaterialSourceView = Readonly<Record<'mipChain' | 'resolveRequired', boolean>> & {
  readonly dimension: RenderTargetTextureSourceOptions['dimension'];
  readonly mipLevel: number;
};
export interface RenderTargetMaterialSourceBinding {
  readonly source: RenderTargetTextureSource;
  readonly target: RenderTarget;
  readonly aspect: RenderTargetTextureSourceOptions['aspect'];
  readonly generation: number;
  readonly shape: RenderTargetDescriptor['shape'];
  readonly format: RenderTargetDescriptor['format'];
  readonly view: RenderTargetMaterialSourceView;
  readonly textureView?: GPUTextureView;
}
const sourceBindings = new Map<string, Map<number, RenderTargetMaterialSourceBinding>>();
export function retireRenderTargetMaterialSources(owner: string): void {
  sourceBindings.delete(owner);
}
export function resolveRenderTargetMaterialSource(
  source: RenderTargetTextureSource,
): RenderTargetMaterialSourceBinding | undefined {
  return sourceBindings.get(source.owner)?.get(source.id);
}
function depthAspectSampleable(
  descriptor: RenderTargetDescriptor,
  options: Pick<RenderTargetTextureSourceOptions, 'mipLevel' | 'mipLevels'>,
): boolean {
  return (
    descriptor.shape === '2d' &&
    descriptor.depth !== undefined &&
    options.mipLevel === 0 &&
    options.mipLevels === undefined &&
    (descriptor.sampleCount === 1 || descriptor.sampledDepth === true)
  );
}
export function createRenderTargetMaterialSource(
  target: RenderTarget,
  descriptor: RenderTargetDescriptor,
  options: RenderTargetTextureSourceOptions & {
    readonly generation: number;
    readonly source: RenderTargetTextureSource;
  },
): RenderResult<RenderTargetMaterialSourceBinding, RenderError> {
  const mipCount = renderTargetMipCount(descriptor);
  const checks: readonly [boolean, string, unknown, string][] = [
    [
      options.aspect !== 'color' && options.aspect !== 'depth',
      'aspect',
      options.aspect,
      "'color' or 'depth'",
    ],
    [
      options.aspect === 'depth' && !depthAspectSampleable(descriptor, options),
      'aspect',
      options.aspect,
      'level 0 of a 2D target with a depth attachment, declared sampledDepth when multisampled',
    ],
    [
      options.dimension !== descriptor.shape,
      'dimension',
      options.dimension,
      `dimension matches ${descriptor.shape}`,
    ],
    [
      !Number.isInteger(options.mipLevel) || options.mipLevel < 0 || options.mipLevel >= mipCount,
      'mipLevel',
      options.mipLevel,
      `an admitted mip level below ${mipCount}`,
    ],
    [
      options.mipLevels !== undefined && options.mipLevels !== 'chain',
      'mipLevels',
      options.mipLevels,
      "'chain' or omitted",
    ],
    [
      options.mipLevels === 'chain' && (descriptor.shape !== '2d' || options.mipLevel !== 0),
      'mipLevels',
      options.mipLevels,
      'a 2D target chain from level 0',
    ],
    [
      !Number.isInteger(options.generation) || options.generation < 0,
      'generation',
      options.generation,
      'a non-negative device generation',
    ],
  ];
  for (const [bad, field, val, expected] of checks)
    if (bad) return invalidTargetDescriptor(field, val, expected);
  const value: RenderTargetMaterialSourceBinding = Object.freeze({
    source: options.source,
    target,
    aspect: options.aspect,
    generation: options.generation,
    shape: descriptor.shape,
    format: descriptor.format,
    view: Object.freeze({
      dimension: options.dimension,
      mipLevel: options.mipLevel,
      mipChain: options.mipLevels === 'chain',
      resolveRequired: descriptor.sampleCount === 4,
    }),
  });
  let owned = sourceBindings.get(options.source.owner);
  if (owned === undefined) {
    owned = new Map();
    sourceBindings.set(options.source.owner, owned);
  }
  owned.set(options.source.id, value);
  return { ok: true, value };
}
type RenderTargetOwnerState = 'uninitialized' | 'candidate' | 'active' | 'rebuilding' | 'destroyed';
interface RenderTargetPhysicalCandidate {
  readonly generation: number;
  readonly descriptor: RenderTargetDescriptor;
}
export interface RenderTargetOwnerInspection {
  readonly token: RenderTarget;
  readonly state: RenderTargetOwnerState;
  readonly generation: number;
  readonly descriptor: RenderTargetDescriptor;
  readonly candidate?: RenderTargetPhysicalCandidate;
}
interface RenderTargetOwnerOptions {
  readonly rendererId: symbol;
  readonly getGeneration: () => number;
}
export interface RenderTargetOwner {
  create(descriptor: RenderTargetDescriptor): RenderResult<RenderTarget, RenderError>;
  stage(
    target: RenderTarget,
    descriptor?: RenderTargetDescriptor,
  ): RenderResult<RenderTargetPhysicalCandidate, RenderError>;
  promote(target: RenderTarget, generation: number): RenderResult<void, RenderError>;
  rejectCandidate(
    target: RenderTarget,
    generation: number,
    stage: 'allocation' | 'compile' | 'write' | 'submit',
  ): RenderResult<void, RenderError>;
  beginRecovery(target: RenderTarget, generation: number): RenderResult<void, RenderError>;
  finishRecovery(target: RenderTarget): RenderResult<void, RenderError>;
  retire(target: RenderTarget, generation: number): RenderResult<void, RenderError>;
  destroy(target: RenderTarget): RenderResult<void, RenderError>;
  inspect(target: RenderTarget): RenderResult<RenderTargetOwnerInspection, RenderError>;
}
interface TargetState {
  readonly target: RenderTarget;
  readonly rendererId: symbol;
  state: RenderTargetOwnerState;
  generation: number;
  descriptor: RenderTargetDescriptor;
  candidate: RenderTargetPhysicalCandidate | undefined;
  candidateBaseState: 'active' | 'uninitialized';
  retiredGenerations: Set<number>;
}
const frozenDescriptor = (descriptor: RenderTargetDescriptor): RenderTargetDescriptor =>
  Object.freeze({ ...descriptor });
const invalid = (
  operation: 'inspect' | 'resize' | 'source' | 'readback' | 'destroy',
  reason: 'foreign-renderer' | 'destroyed' | 'uninitialized' | 'generation-mismatch',
  state: RenderTargetOwnerState,
  generation: number,
) => invalidTargetState({ operation, reason, state, generation });
export function createRenderTargetOwner(options: RenderTargetOwnerOptions): RenderTargetOwner {
  const targets = new WeakMap<object, TargetState>();
  const OK_VOID: RenderResult<void, RenderError> = { ok: true, value: undefined };
  const mismatch = (state: TargetState) =>
    invalid('resize', 'generation-mismatch', state.state, state.generation);
  const withTarget = <T>(
    target: RenderTarget,
    operation: 'inspect' | 'resize' | 'source' | 'readback' | 'destroy',
    run: (state: TargetState) => RenderResult<T, RenderError>,
    allowDestroyed = false,
  ): RenderResult<T, RenderError> => {
    const state = targets.get(target as object);
    if (state === undefined) return invalid(operation, 'foreign-renderer', 'destroyed', 0);
    if (state.rendererId !== options.rendererId)
      return invalid(operation, 'foreign-renderer', state.state, state.generation);
    if (!allowDestroyed && state.state === 'destroyed')
      return invalid(operation, 'destroyed', state.state, state.generation);
    return run(state);
  };
  return {
    create(descriptor) {
      const target = Object.freeze({}) as RenderTarget;
      targets.set(target as object, {
        target,
        rendererId: options.rendererId,
        state: 'uninitialized',
        generation: options.getGeneration(),
        descriptor: frozenDescriptor(descriptor),
        candidate: undefined,
        candidateBaseState: 'uninitialized',
        retiredGenerations: new Set(),
      });
      return { ok: true, value: target };
    },
    stage: (target, descriptor) =>
      withTarget<RenderTargetPhysicalCandidate>(target, 'resize', (state) => {
        if (state.state === 'rebuilding') return mismatch(state);
        if (state.state !== 'candidate')
          state.candidateBaseState = state.state === 'active' ? 'active' : 'uninitialized';
        const candidate = Object.freeze({
          generation: Math.max(options.getGeneration(), state.generation),
          descriptor: frozenDescriptor(descriptor ?? state.descriptor),
        });
        state.candidate = candidate;
        state.state = 'candidate';
        return { ok: true, value: candidate };
      }),
    promote: (target, generation) =>
      withTarget(target, 'resize', (state) => {
        if (state.candidate?.generation !== generation) return mismatch(state);
        state.descriptor = state.candidate.descriptor;
        state.generation = generation;
        state.candidate = undefined;
        state.state = 'active';
        return OK_VOID;
      }),
    rejectCandidate: (target, generation, stage) =>
      withTarget(target, 'resize', (state) => {
        if (state.candidate?.generation !== generation) return mismatch(state);
        state.candidate = undefined;
        state.state = state.candidateBaseState;
        return targetOperationFailed({
          operation: 'resize',
          stage,
          generation,
          cause: new Error(`candidate ${generation} failed during ${stage}`),
          recovery: state.state === 'uninitialized' ? 'retry' : 'retain-last-known-good',
        });
      }),
    beginRecovery: (target, generation) =>
      withTarget(target, 'resize', (state) => {
        if (
          state.state === 'rebuilding' ||
          generation <= Math.max(state.generation, state.candidate?.generation ?? 0)
        )
          return mismatch(state);
        state.generation = generation;
        state.descriptor = state.candidate?.descriptor ?? state.descriptor;
        state.candidate = undefined;
        state.state = 'rebuilding';
        return OK_VOID;
      }),
    finishRecovery: (target) =>
      withTarget(target, 'resize', (state) => {
        if (state.state !== 'rebuilding') return mismatch(state);
        state.state = 'uninitialized';
        return OK_VOID;
      }),
    retire: (target, generation) =>
      withTarget(target, 'destroy', (state) => {
        state.retiredGenerations.add(generation);
        return OK_VOID;
      }),
    destroy: (target) =>
      withTarget(
        target,
        'destroy',
        (state) => {
          if (state.state !== 'destroyed') {
            state.candidate = undefined;
            state.state = 'destroyed';
          }
          return OK_VOID;
        },
        true,
      ),
    inspect: (target) =>
      withTarget(target, 'inspect', (state) => ({
        ok: true,
        value: Object.freeze({
          token: state.target,
          state: state.state,
          generation: state.generation,
          descriptor: state.descriptor,
          ...(state.candidate === undefined ? {} : { candidate: state.candidate }),
        }),
      })),
  };
}
