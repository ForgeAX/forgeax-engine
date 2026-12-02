import type {
  BindGroupLayout,
  BindGroupLayoutEntry,
  ComputePipeline,
  ComputePipelineDescriptor,
  PipelineLayout,
  RenderPipeline,
  RenderPipelineDescriptor,
  RhiDevice,
  ShaderModule,
} from '@forgeax/engine-rhi';
import { RhiError } from '@forgeax/engine-rhi';
import { type ShaderSource, shaderSourceDescriptor } from '@forgeax/engine-types';
import {
  bglBuf,
  bglSamp,
  bglStorageTex,
  bglTex,
  createBglOrThrow,
  createLayoutOrThrow,
  STAGE_C,
  STAGE_VF,
} from '../assembly/bgl-helpers';
import type { DeviceScope } from '../device/device-scope';
import type { PipelineBuilderShaderModuleFactory } from '../pipeline-builder';
import type { VolumetricFogShaderSources } from '../render-contract';
import type { RenderPipelineTarget } from '../render-pipeline';
import { MAX_VOLUMETRIC_FOG_OWNERS } from './component';
import { VOLUME_FROXEL_FORMAT, VOLUME_HISTORY_FORMAT, VOLUME_RESOLVED_FORMAT } from './resources';

export interface VolumeProgramContext {
  readonly device: RhiDevice;
  readonly deviceScope: DeviceScope;
  readonly shaderModuleFactory: PipelineBuilderShaderModuleFactory;
  readonly isCurrent?: () => boolean;
}
export interface ComputeState {
  readonly pipeline: ComputePipeline;
  readonly layout: BindGroupLayout;
}
interface CompositeState {
  readonly pipeline: RenderPipeline;
  readonly layout: BindGroupLayout;
}
type ComputeLabel = 'volume_inject' | 'volume_integrate' | 'volume_temporal';
type Neighbors = 2 | 4 | 8;
interface Program<T> {
  readonly source: string | ShaderSource;
  readonly factory: PipelineBuilderShaderModuleFactory;
  readonly factoryMethod: PipelineBuilderShaderModuleFactory['createShaderModule'];
  readonly module: ShaderModule;
  state?: T;
  pending?: Promise<T>;
}
interface CompositeProgram extends Program<CompositeState> {
  readonly format: RenderPipelineTarget['format'];
}
interface VolumePrograms {
  readonly compute: Map<ComputeLabel, Program<ComputeState>>;
  // Only the current format per bounded neighbor variant is retained.
  readonly composite: Map<Neighbors, CompositeProgram>;
}
const programs = new WeakMap<DeviceScope, WeakMap<RhiDevice, VolumePrograms>>();
function unavailable(stage: string): RhiError {
  return RhiError.unavailable(
    `volumetric fog ${stage} preparation remains current`,
    'await renderer initialization on the active device generation before drawing',
  );
}
function programsFor(context: VolumeProgramContext): VolumePrograms {
  const { deviceScope: scope, device } = context;
  if (!scope.isAlive() || context.isCurrent?.() === false) throw unavailable('device scope');
  let devices = programs.get(scope);
  if (devices === undefined) {
    devices = new WeakMap();
    programs.set(scope, devices);
    scope._adopt('pipeline', devices, () => {
      programs.delete(scope);
    });
  }
  let result = devices.get(device);
  if (result === undefined) {
    result = { compute: new Map(), composite: new Map() };
    devices.set(device, result);
  }
  return result;
}
/** Density slots continue after the atmosphere texture/sampler at 25/26. */
export function additionalVolumeDensityBinding(index: number): number {
  return index < 7 ? 18 + index : 20 + index;
}
const computeEntries: Readonly<Record<ComputeLabel, readonly BindGroupLayoutEntry[]>> = {
  volume_inject: [
    bglBuf(0, STAGE_C),
    bglTex(3, STAGE_C, 'depth', '2d-array'),
    bglSamp(4, STAGE_C, 'comparison'),
    bglBuf(5, STAGE_C),
    {
      binding: 6,
      visibility: STAGE_C,
      storageTexture: {
        access: 'write-only',
        format: VOLUME_FROXEL_FORMAT,
        viewDimension: '2d-array',
      },
    },
    bglBuf(7, STAGE_C, 'read-only-storage'),
    bglBuf(8, STAGE_C),
    bglTex(9, STAGE_C, 'depth', '2d-array'),
  ],
  volume_integrate: [
    bglTex(0, STAGE_C, 'float', '2d-array'),
    bglTex(1, STAGE_C, 'depth'),
    bglStorageTex(2, STAGE_C, VOLUME_RESOLVED_FORMAT),
    bglBuf(3, STAGE_C),
    bglBuf(4, STAGE_C),
    bglSamp(5, STAGE_C),
    bglTex(6, STAGE_C, 'float', '3d'),
    bglSamp(7, STAGE_C),
    bglStorageTex(8, STAGE_C, VOLUME_HISTORY_FORMAT),
    bglStorageTex(9, STAGE_C, VOLUME_HISTORY_FORMAT),
    bglBuf(10, STAGE_C, 'read-only-storage'),
    bglBuf(11, STAGE_C),
    bglTex(12, STAGE_C),
    bglSamp(13, STAGE_C),
    bglTex(16, STAGE_C),
    bglSamp(17, STAGE_C),
    bglTex(25, STAGE_C),
    bglSamp(26, STAGE_C),
    ...Array.from({ length: MAX_VOLUMETRIC_FOG_OWNERS - 1 }, (_, index) =>
      bglTex(additionalVolumeDensityBinding(index), STAGE_C, 'float', '3d'),
    ),
  ],
  volume_temporal: [
    bglTex(0, STAGE_C),
    bglTex(1, STAGE_C),
    bglStorageTex(2, STAGE_C, VOLUME_HISTORY_FORMAT),
    bglBuf(3, STAGE_C),
    bglBuf(4, STAGE_C),
  ],
};
function witness(context: VolumeProgramContext, source: string | ShaderSource, label: string) {
  const factory = context.shaderModuleFactory;
  const factoryMethod = factory.createShaderModule;
  const result = factoryMethod.call(factory, shaderSourceDescriptor(source, label));
  if (!result.ok) throw result.error;
  return { source, factory, factoryMethod, module: result.value };
}
function sameWitness<T>(
  previous: Program<T> | undefined,
  current: ReturnType<typeof witness>,
): boolean {
  return (
    previous?.source === current.source &&
    previous.factory === current.factory &&
    previous.factoryMethod === current.factoryMethod &&
    previous.module === current.module
  );
}
function computeProgram(
  context: VolumeProgramContext,
  source: string | ShaderSource,
  label: ComputeLabel,
) {
  const owner = programsFor(context);
  const current = witness(context, source, label);
  let entry = owner.compute.get(label);
  if (entry === undefined || !sameWitness(entry, current)) {
    entry = current;
    owner.compute.set(label, entry);
  }
  return entry;
}
function compositeProgram(
  context: VolumeProgramContext,
  source: string | ShaderSource,
  format: RenderPipelineTarget['format'],
  neighbors: Neighbors,
) {
  const owner = programsFor(context);
  const current = witness(context, source, 'volume_composite');
  let entry = owner.composite.get(neighbors);
  if (entry === undefined || !sameWitness(entry, current) || entry.format !== format) {
    entry = { ...current, format };
    owner.composite.set(neighbors, entry);
  }
  return entry;
}
function pipelineLayout(
  context: VolumeProgramContext,
  label: string,
  entries: readonly BindGroupLayoutEntry[],
  named = false,
): { layout: BindGroupLayout; pipelineLayout: PipelineLayout } {
  const layout = createBglOrThrow(context.device, {
    ...(named ? { label: `${label}.bind-group-layout` } : {}),
    entries,
  });
  return {
    layout,
    pipelineLayout: createLayoutOrThrow(context.device, `${label}.layout`, [layout]),
  };
}
function computeDescriptor(
  context: VolumeProgramContext,
  entry: Program<ComputeState>,
  label: ComputeLabel,
) {
  const { layout, pipelineLayout: value } = pipelineLayout(context, label, computeEntries[label]);
  const descriptor: ComputePipelineDescriptor = {
    label,
    layout: value,
    compute: { module: entry.module, entryPoint: label },
  };
  return { layout, descriptor };
}
const COMPOSITE_BLEND: GPUBlendComponent = {
  srcFactor: 'one',
  dstFactor: 'one-minus-src-alpha',
  operation: 'add',
};
function compositeDescriptor(
  context: VolumeProgramContext,
  entry: CompositeProgram,
  neighbors: Neighbors,
) {
  const { layout, pipelineLayout: value } = pipelineLayout(
    context,
    'volume_composite',
    [bglTex(0, STAGE_VF), bglSamp(1, STAGE_VF), bglTex(2, STAGE_VF, 'depth'), bglBuf(3, STAGE_VF)],
    true,
  );
  const descriptor: RenderPipelineDescriptor = {
    label: 'volume_composite',
    layout: value,
    vertex: { module: entry.module, entryPoint: 'volume_vs', buffers: [] },
    fragment: {
      module: entry.module,
      entryPoint: 'volume_fs',
      constants: { VOLUME_COMPOSITE_NEIGHBORS: neighbors },
      targets: [
        { format: entry.format, blend: { color: COMPOSITE_BLEND, alpha: COMPOSITE_BLEND } },
      ],
    },
    primitive: { topology: 'triangle-list' },
  };
  return { layout, descriptor };
}
function resolveState<T>(entry: Program<T>, label: string, create: () => T): T {
  if (entry.state !== undefined) return entry.state;
  if (entry.pending !== undefined) throw unavailable(`${label} pending`);
  entry.state = create();
  return entry.state;
}
export function volumeComputeState(
  context: VolumeProgramContext,
  source: string | ShaderSource,
  label: ComputeLabel,
): ComputeState {
  const entry = computeProgram(context, source, label);
  return resolveState(entry, label, () => {
    const { layout, descriptor } = computeDescriptor(context, entry, label);
    return { layout, pipeline: context.device.createComputePipeline(descriptor).unwrap() };
  });
}
export function volumeCompositeState(
  context: VolumeProgramContext,
  source: string | ShaderSource,
  format: RenderPipelineTarget['format'],
  neighbors: Neighbors,
): CompositeState {
  const entry = compositeProgram(context, source, format, neighbors);
  return resolveState(entry, 'volume_composite', () => {
    const { layout, descriptor } = compositeDescriptor(context, entry, neighbors);
    return { layout, pipeline: context.device.createRenderPipeline(descriptor).unwrap() };
  });
}
async function prepare<T>(
  context: VolumeProgramContext,
  entry: Program<T>,
  create: () => Promise<T>,
): Promise<void> {
  const alive = () => context.deviceScope.isAlive() && context.isCurrent?.() !== false;
  if (!alive()) throw unavailable('retired device scope');
  if (entry.state !== undefined) return;
  entry.pending ??= create();
  const pending = entry.pending;
  try {
    const state = await pending;
    if (!alive()) throw unavailable('retired device scope');
    entry.state = state;
  } finally {
    if (entry.pending === pending) delete entry.pending;
  }
}
/** Prepare immutable programs only: no graph resources, buffers, bind groups or dispatches. */
export async function prepareVolumePrograms(
  context: VolumeProgramContext,
  sources: VolumetricFogShaderSources,
  format: RenderPipelineTarget['format'],
): Promise<void> {
  const { device } = context;
  const prepared: Array<{ label: string; entry: Program<unknown> }> = [];
  const work: Array<() => Promise<void>> = [];
  for (const [stage, label] of [
    ['inject', 'volume_inject'],
    ['integrate', 'volume_integrate'],
    ['temporal', 'volume_temporal'],
  ] as const) {
    const entry = computeProgram(context, sources[stage], label);
    prepared.push({ label, entry });
    work.push(() =>
      prepare(context, entry, async () => {
        const { layout, descriptor } = computeDescriptor(context, entry, label);
        const result = await (device.createComputePipelineAsync?.(descriptor) ??
          device.createComputePipeline(descriptor));
        return { layout, pipeline: result.unwrap() };
      }),
    );
  }
  for (const neighbors of [2, 4, 8] as const) {
    const entry = compositeProgram(context, sources.composite, format, neighbors);
    if (neighbors === 2) prepared.push({ label: 'volume_composite', entry });
    work.push(() =>
      prepare(context, entry, async () => {
        const { layout, descriptor } = compositeDescriptor(context, entry, neighbors);
        const result = await (device.createRenderPipelineAsync?.(descriptor) ??
          device.createRenderPipeline(descriptor));
        return { layout, pipeline: result.unwrap() };
      }),
    );
  }
  await Promise.all(work.map((start) => start()));
  if (!context.deviceScope.isAlive() || context.isCurrent?.() === false)
    throw unavailable('retired device scope');
  for (const { label, entry } of prepared) {
    if (!sameWitness(entry, witness(context, entry.source, label)))
      throw unavailable(`${label} module changed during preparation`);
  }
}
