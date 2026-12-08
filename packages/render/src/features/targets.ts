import type { TextureFormat } from '@forgeax/engine-rhi';
import { ANALYTIC_CLOUD_DEPTH, ANALYTIC_CLOUD_LT } from '../cloud/analytic-feature';
import { CLOUD_DEPTH_RANGE_QUARTER } from '../cloud/contracts';
import { CLOUD_ATMOSPHERE_TARGETS } from '../cloud/lighting/environment';
import type { CloudShadowFormat } from '../cloud/lighting/shadow-format';
import {
  CLOUD_SHADOW_FINAL_TARGET,
  CLOUD_SHADOW_INTERMEDIATE_TARGETS,
  CLOUD_SHADOW_RAW_TARGET,
} from '../cloud/lighting/shadow-spatial-layout';
import type { CloudTransportFormat } from '../cloud/reconstruction/history';
import { isMultisampleAntialias } from '../components/camera';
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
  readonly descriptor: import('@forgeax/engine-render-graph').GraphTextureDescriptor & {
    readonly size: {
      readonly width: number;
      readonly height: number;
      readonly depthOrArrayLayers: number;
    };
  };
  readonly view?: import('@forgeax/engine-render-graph').GraphTextureViewDescriptor;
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

export function resolveStandardRenderFeatureTargets(input: {
  readonly tonemap: string;
  readonly antialias: string;
  readonly storageBuffer: boolean;
  readonly multisample: boolean;
  readonly colorAttachmentFormat: TextureFormat;
  /** Water's SLW stage exposes its matched single-sample surface before features. */
  readonly singleLayerWater?: boolean;
  /** Expose cloud history aliases only while a CloudLayer is authored. */
  readonly cloudHistory?: boolean;
  readonly analyticCloud?: boolean;
  readonly cloudTransportFormat?: CloudTransportFormat;
  readonly cloudDepthFormat?: CloudTransportFormat;
  readonly cloudShadowFormat?: CloudShadowFormat;
}): readonly RenderFeatureTargetHandle[] {
  const targets = resolveStandardColorFeatureTargets(input);
  if (input.antialias !== 'taa' && input.antialias !== 'tsr') return targets;
  let temporal = temporalTargets.get(targets);
  if (temporal === undefined) {
    temporal = publishRoster([
      ...targets.slice(0, -1),
      TEMPORAL_REACTIVITY_TARGET,
      targets[targets.length - 1] as RenderFeatureTargetHandle,
    ]);
    temporalTargets.set(targets, temporal);
  }
  return temporal;
}

const TEMPORAL_REACTIVITY_TARGET = createRenderFeatureTarget({
  name: 'temporal-reactivity',
  kind: 'scene-color',
  format: 'rgba16float',
  sampleCount: 1,
});
const temporalTargets = new WeakMap<
  readonly RenderFeatureTargetHandle[],
  readonly RenderFeatureTargetHandle[]
>();
const ownedRosterProjections = new WeakMap<
  readonly RenderFeatureTargetHandle[],
  readonly RenderFeatureLogicalTarget[]
>();

function resolveStandardColorFeatureTargets(
  input: Parameters<typeof resolveStandardRenderFeatureTargets>[0],
): readonly RenderFeatureTargetHandle[] {
  const opaqueSampleCount = isMultisampleAntialias(input.antialias) && input.multisample ? 4 : 1;
  const sampleCount: 1 | 4 =
    isMultisampleAntialias(input.antialias) && input.multisample && input.singleLayerWater !== true
      ? 4
      : 1;
  // Standard always exposes the scene to features as a linear float target;
  // the shared Output Transform owns the eventual RGBA8 write for every
  // antialias mode, including no-AA/WebGL2.
  const linearLdr =
    input.tonemap === 'none' ||
    input.antialias === 'fxaa' ||
    (isMultisampleAntialias(input.antialias) && input.multisample);
  const colorFormat =
    input.tonemap !== 'none' || linearLdr ? 'rgba16float' : input.colorAttachmentFormat;
  const cloudHistory = input.cloudHistory === true;
  const analytic =
    input.analyticCloud === true && sampleCount === 1 && colorFormat === 'rgba16float';
  const transport = analytic ? input.cloudTransportFormat : undefined;
  const halfDepth = analytic && input.cloudDepthFormat === 'rgba16float';
  const fullTransport = !halfDepth && transport === 'rgba32float';
  const targets =
    colorFormat === 'rgba16float'
      ? standardLinearRoster(
          sampleCount,
          opaqueSampleCount,
          cloudHistory,
          analytic,
          fullTransport,
          halfDepth,
        )
      : standardTargets(
          sampleCount,
          opaqueSampleCount,
          cloudHistory,
          false,
          'rgba16float',
          'rgba32float',
          colorFormat,
        );
  const format = input.cloudShadowFormat;
  return format === undefined || format === 'rgba32float'
    ? targets
    : cloudShadowTargets(targets, format);
}

const CLOUD_SHADOW_TARGETS = [
  CLOUD_SHADOW_FINAL_TARGET,
  CLOUD_SHADOW_RAW_TARGET,
  ...CLOUD_SHADOW_INTERMEDIATE_TARGETS,
] as const;

const shadowTargetVariants = new WeakMap<
  readonly RenderFeatureTargetHandle[],
  Map<CloudShadowFormat, readonly RenderFeatureTargetHandle[]>
>();

function cloudShadowTargets(
  targets: readonly RenderFeatureTargetHandle[],
  format: CloudShadowFormat,
): readonly RenderFeatureTargetHandle[] {
  let variants = shadowTargetVariants.get(targets);
  if (variants === undefined) {
    variants = new Map();
    shadowTargetVariants.set(targets, variants);
  }
  const cached = variants.get(format);
  if (cached !== undefined) return cached;
  const projected = publishRoster(
    targets.map((target) => {
      const { name } = target;
      return name !== undefined && CLOUD_SHADOW_TARGETS.some((candidate) => candidate === name)
        ? createRenderFeatureTarget({ name, kind: 'scene-color', format, sampleCount: 1 })
        : target;
    }),
  );
  variants.set(format, projected);
  return projected;
}

/** Standard draws the output lattice only for consumers that sample this port. */
export const POST_PROCESS_OUTPUT_DEPTH = 'output-depth';

const presentationTargets = new WeakMap<
  readonly RenderFeatureTargetHandle[],
  Map<TextureFormat, readonly RenderFeatureTargetHandle[]>
>();

/** The Standard after-tonemap overlay can choose the actual encoded attachment format. */
export function withStandardPresentationTarget(
  targets: readonly RenderFeatureTargetHandle[],
  format: TextureFormat,
): readonly RenderFeatureTargetHandle[] {
  if (!ownedRosterProjections.has(targets))
    return Object.freeze(presentationRoster(targets, format));
  let formats = presentationTargets.get(targets);
  if (formats === undefined) {
    formats = new Map();
    presentationTargets.set(targets, formats);
  }
  const existing = formats.get(format);
  if (existing !== undefined) return existing;
  const result = publishRoster(presentationRoster(targets, format));
  formats.set(format, result);
  return result;
}

function presentationRoster(
  targets: readonly RenderFeatureTargetHandle[],
  format: TextureFormat,
): RenderFeatureTargetHandle[] {
  return [
    ...targets,
    createRenderFeatureTarget({ name: 'swapchain', kind: 'scene-color', format, sampleCount: 1 }),
    createRenderFeatureTarget({
      name: POST_PROCESS_OUTPUT_DEPTH,
      kind: 'scene-depth',
      format: 'depth32float-stencil8',
      sampleCount: 1,
    }),
  ];
}

// Only the finite attachment layouts advertised by Standard can enter this table.
const standardRosters: (readonly RenderFeatureTargetHandle[] | undefined)[] = [];

function standardLinearRoster(
  sampleCount: 1 | 4,
  opaqueSampleCount: 1 | 4,
  history: boolean,
  analytic: boolean,
  fullTransport: boolean,
  halfDepth: boolean,
) {
  const layout = sampleCount === 4 ? 2 : opaqueSampleCount === 4 ? 1 : 0;
  const cloud = analytic ? (halfDepth ? 4 : fullTransport ? 3 : 2) : Number(history);
  const index = layout * 5 + cloud;
  let targets = standardRosters[index];
  if (targets === undefined) {
    targets = standardTargets(
      sampleCount,
      opaqueSampleCount,
      analytic || history,
      analytic,
      fullTransport ? 'rgba32float' : 'rgba16float',
      halfDepth ? 'rgba16float' : 'rgba32float',
      'rgba16float',
    );
    standardRosters[index] = targets;
  }
  return targets;
}

function standardTargets(
  sampleCount: 1 | 4,
  opaqueSampleCount: 1 | 4,
  history: boolean,
  analytic: boolean,
  transport: CloudTransportFormat,
  depth: CloudTransportFormat,
  colorFormat: TextureFormat,
): readonly RenderFeatureTargetHandle[] {
  const targets: RenderFeatureTargetHandle[] = [];
  function color(name: string, format: TextureFormat = 'rgba16float', samples: 1 | 4 = 1) {
    targets.push(
      createRenderFeatureTarget({ name, kind: 'scene-color', format, sampleCount: samples }),
    );
  }
  function depthTarget(name: string, samples: 1 | 4) {
    targets.push(
      createRenderFeatureTarget({
        name,
        kind: 'scene-depth',
        format: 'depth32float-stencil8',
        sampleCount: samples,
      }),
    );
  }
  color('color', colorFormat, sampleCount);
  depthTarget('depth', sampleCount);
  color('motion-input', colorFormat, sampleCount);
  color('motion-output', analytic ? transport : colorFormat);
  if (analytic) {
    for (const name of Object.values(CLOUD_ATMOSPHERE_TARGETS)) color(name);
    color(CLOUD_DEPTH_RANGE_QUARTER, 'rg16float');
    color('cloud-mode0-trace-far', transport);
    color('cloud-mode0-trace-near', transport);
    color('cloud-mode0-trace-depth', depth);
    color('cloud-mode0-probe-color');
    color('cloud-mode0-probe-data');
    color('cloud-mode0-probe-depth', 'rgba32float');
    color(ANALYTIC_CLOUD_LT);
    color(ANALYTIC_CLOUD_DEPTH, 'rgba32float');
  }
  for (const name of CLOUD_SHADOW_TARGETS) color(name, 'rgba32float');
  color('barrel-input');
  color('barrel-output');
  color('editor-input');
  color('editor-output');
  depthTarget('editor-depth', sampleCount);
  if (history) {
    color('cloud-history-radiance-previous', transport);
    color('cloud-history-radiance-current', transport);
    color('cloud-history-transmittance-previous', transport);
    color('cloud-history-transmittance-current', transport);
    color('cloud-history-depth-previous', depth);
    color('cloud-history-depth-current', depth);
  }
  depthTarget('opaque-depth', opaqueSampleCount);
  return publishRoster(targets);
}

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
