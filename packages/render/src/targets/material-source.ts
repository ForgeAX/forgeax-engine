import type { TextureView } from '@forgeax/engine-rhi';
import type { RenderError } from '../errors/render';
import type { RenderResult } from '../render-contract';
import {
  invalidTargetDescriptor,
  invalidTargetState,
  type RenderTarget,
  type RenderTargetDescriptor,
  type RenderTargetTextureSource,
  type RenderTargetTextureSourceOptions,
  renderTargetMipCount,
} from './contracts';

interface RenderTargetMaterialSourceView {
  readonly dimension: RenderTargetTextureSourceOptions['dimension'];
  readonly mipLevel: number;
  /** The view spans the whole chain instead of `mipLevel` alone. */
  readonly mipChain: boolean;
  readonly resolveRequired: boolean;
}

export interface RenderTargetMaterialSourceBinding {
  readonly source: RenderTargetTextureSource;
  readonly target: RenderTarget;
  readonly aspect: RenderTargetTextureSourceOptions['aspect'];
  readonly generation: number;
  readonly shape: RenderTargetDescriptor['shape'];
  readonly format: RenderTargetDescriptor['format'];
  readonly view: RenderTargetMaterialSourceView;
  /** Renderer-local physical view, present only for the active generation. */
  readonly textureView?: TextureView;
}

interface RenderTargetMaterialSourceExpectation {
  readonly target: RenderTarget;
  readonly generation: number;
  readonly shape: RenderTargetDescriptor['shape'];
  readonly format: RenderTargetDescriptor['format'];
  readonly dimension: RenderTargetTextureSourceOptions['dimension'];
  readonly mipLevel: number;
}

// Each Renderer owns exactly one table; disposal removes it in one operation.
const sourceBindings = new Map<string, Map<number, RenderTargetMaterialSourceBinding>>();
const targetIdentities = new WeakMap<object, number>();
let nextTargetIdentity = 1;

function targetIdentity(target: RenderTarget): number {
  const object = target as object;
  const existing = targetIdentities.get(object);
  if (existing !== undefined) return existing;
  const identity = nextTargetIdentity;
  nextTargetIdentity += 1;
  targetIdentities.set(object, identity);
  return identity;
}

export function retireRenderTargetMaterialSources(owner: string): void {
  sourceBindings.delete(owner);
}

/** Resolve a source only inside the renderer-owned material projection. */
export function resolveRenderTargetMaterialSource(
  source: RenderTargetTextureSource,
): RenderTargetMaterialSourceBinding | undefined {
  return sourceBindings.get(source.owner)?.get(source.id);
}

/**
 * Returns the stable renderer-local resource identity used by batch grouping.
 * The opaque source object is intentionally not stringified: target identity,
 * device generation, and view subresource are the producer-owned facts that
 * determine whether two draws may share one material bind group.
 */
export function renderTargetMaterialSourceIdentity(
  source: RenderTargetTextureSource,
): string | undefined {
  const binding = resolveRenderTargetMaterialSource(source);
  if (binding === undefined) return undefined;
  return [
    targetIdentity(binding.target),
    binding.generation,
    binding.shape,
    binding.format,
    binding.view.dimension,
    binding.view.mipLevel,
    binding.view.mipChain ? 1 : 0,
    binding.view.resolveRequired ? 1 : 0,
    binding.aspect,
  ].join(':');
}

/**
 * A material samples depth only from level 0 of a 2D target with a depth
 * attachment, and a multisampled one only when it declared `sampledDepth`.
 */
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

export function validateRenderTargetMaterialSource(
  binding: RenderTargetMaterialSourceBinding,
  expected: RenderTargetMaterialSourceExpectation,
): RenderResult<void, RenderError> {
  const stateFail = (reason: 'foreign-renderer' | 'generation-mismatch') =>
    invalidTargetState({
      operation: 'source',
      reason,
      state: 'active',
      generation: binding.generation,
    });
  if (binding.target !== expected.target) return stateFail('foreign-renderer');
  if (binding.generation !== expected.generation) return stateFail('generation-mismatch');
  if (binding.shape !== expected.shape || binding.format !== expected.format)
    return invalidTargetDescriptor(
      'descriptor',
      { shape: binding.shape, format: binding.format },
      'matching target descriptor',
    );
  if (binding.view.dimension !== expected.dimension || binding.view.mipLevel !== expected.mipLevel)
    return invalidTargetDescriptor('view', binding.view, 'matching target view subresource');
  return { ok: true, value: undefined };
}
