import type { TextureFormat } from '@forgeax/engine-rhi';
import type { RenderFeatureLogicalTarget } from './plan';

/** Render-owned logical targets exposed to producer-owned RenderFeatures. */

export type RenderFeatureTargetKind = 'scene-color' | 'scene-depth' | 'graph-texture';

export interface RenderFeatureTargetInput {
  /** Stable alias when a pipeline exposes more than one color role. */
  readonly name?: string;
  readonly kind: RenderFeatureTargetKind;
  readonly format: TextureFormat;
  readonly sampleCount: 1 | 4;
}

interface GraphTextureAllocation {
  readonly allocationKey: string;
  readonly materialSource?: boolean;
  readonly retainWhileUnused?: true;
  readonly producerIdentity?: string;
  /** @internal Overrides execution-scope allocation for shared feature resources. */
  readonly allocationScope?: string;
  readonly descriptor: import('../graph-types').GraphTextureDescriptor & {
    readonly size: {
      readonly width: number;
      readonly height: number;
      readonly depthOrArrayLayers: number;
    };
  };
  readonly view?: import('../graph-types').GraphTextureViewDescriptor;
}

/**
 * A logical attachment supplied by the active RenderPipeline.
 *
 * The semantic kind plus attachment facts identify the target. The active
 * pipeline supplies the graph resource, so feature authors never name an
 * internal graph key.
 */
export interface RenderFeatureTargetHandle
  extends RenderFeatureTargetInput,
    Partial<GraphTextureAllocation> {
  readonly __renderFeatureTarget: unique symbol;
}

export interface RenderFeatureGraphTextureTargetInput
  extends RenderFeatureTargetInput,
    GraphTextureAllocation {
  readonly name: string;
  readonly kind: 'graph-texture';
}

const LOGICAL_TARGET = Symbol('render-feature-logical-target');
type OwnedTarget = RenderFeatureTargetHandle & {
  readonly [LOGICAL_TARGET]: {
    readonly owner: RenderFeatureTargetInput | RenderFeatureGraphTextureTargetInput;
    readonly value: RenderFeatureLogicalTarget;
  };
};

function projectLogicalTarget(
  target: RenderFeatureTargetInput | RenderFeatureGraphTextureTargetInput,
): RenderFeatureLogicalTarget {
  return {
    name: target.name ?? (target.kind === 'scene-depth' ? 'depth' : 'color'),
    kind:
      target.kind === 'scene-depth' ? 'depth' : target.name === 'swapchain' ? 'swapchain' : 'color',
    format: target.format,
    sampleCount: target.sampleCount,
  };
}

export function createRenderFeatureTarget(
  input: RenderFeatureTargetInput | RenderFeatureGraphTextureTargetInput,
): RenderFeatureTargetHandle {
  const target = { ...input };
  // Both the value and its projection belong to this immutable target.
  // A replacement target computes its own projection at creation.
  Object.defineProperty(target, LOGICAL_TARGET, {
    value: Object.freeze({ owner: target, value: Object.freeze(projectLogicalTarget(target)) }),
  });
  return Object.freeze(target) as OwnedTarget;
}

export function isRenderFeatureTargetHandle(value: unknown): value is RenderFeatureTargetHandle {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Partial<
    RenderFeatureTargetInput | RenderFeatureGraphTextureTargetInput
  >;
  return (
    (candidate.kind === 'scene-color' ||
      candidate.kind === 'scene-depth' ||
      candidate.kind === 'graph-texture') &&
    typeof candidate.format === 'string' &&
    (candidate.sampleCount === 1 || candidate.sampleCount === 4) &&
    (candidate.kind !== 'graph-texture' ||
      typeof (candidate as Partial<RenderFeatureGraphTextureTargetInput>).allocationKey ===
        'string')
  );
}

export function createRenderFeatureGraphTextureTarget(
  input: RenderFeatureGraphTextureTargetInput,
): RenderFeatureTargetHandle {
  return createRenderFeatureTarget(input);
}

export function isRenderFeatureGraphTextureTarget(
  value: unknown,
): value is RenderFeatureTargetHandle & RenderFeatureGraphTextureTargetInput {
  return isRenderFeatureTargetHandle(value) && value.kind === 'graph-texture';
}

export const POST_PROCESS_OUTPUT_DEPTH = 'output-depth';

const ownedRosterProjections = new WeakMap<
  readonly RenderFeatureTargetHandle[],
  readonly RenderFeatureLogicalTarget[]
>();

function publishRoster(targets: RenderFeatureTargetHandle[]): readonly RenderFeatureTargetHandle[] {
  Object.freeze(targets);
  ownedRosterProjections.set(targets, projectLogicalTargets(targets));
  return targets;
}

const emptyFeatureTargets = publishRoster([]);

/** Capture membership for a single work row while retaining each borrowed handle. */
export function captureFeatureTargets(
  targets: readonly RenderFeatureTargetHandle[] = emptyFeatureTargets,
  extra?: readonly RenderFeatureTargetHandle[],
): readonly RenderFeatureTargetHandle[] {
  if (extra !== undefined) return [...targets, ...extra];
  return ownedRosterProjections.has(targets) ? targets : [...targets];
}

/** Custom rosters retain their live target projections. Only the exact published array is cached. */
export function logicalRenderFeatureTargets(
  targets: readonly RenderFeatureTargetHandle[],
): readonly RenderFeatureLogicalTarget[] {
  return ownedRosterProjections.get(targets) ?? projectLogicalTargets(targets);
}

function projectLogicalTargets(
  targets: readonly RenderFeatureTargetHandle[],
): readonly RenderFeatureLogicalTarget[] {
  return Object.freeze(
    targets.map((target) => {
      const projection = (target as Partial<OwnedTarget>)[LOGICAL_TARGET];
      // A borrowed proxy may forward private properties without owning them.
      return projection?.owner === target
        ? projection.value
        : projectLogicalTarget(target as RenderFeatureTargetInput);
    }),
  );
}
