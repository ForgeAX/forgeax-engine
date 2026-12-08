import type {
  BindGroup,
  BindGroupDescriptor,
  BindGroupEntry,
  BindGroupLayout,
  RenderPipeline,
  RhiDevice,
} from '@forgeax/engine-rhi';
import type { ShaderEntryPointReads } from '@forgeax/engine-types';
import { bgBuf, bglBuf, bglSamp, bglTex, bgSamp, bgView, STAGE_F } from '../assembly/bgl-helpers';
import type { SkylightBindGroupResources } from '../ibl/skylight-bind-group';
import { bindGroupChainNode } from '../record/mesh-ssbo';

const REFLECTION_TEXTURE = 32;
const REFLECTION_SAMPLER = 33;
const REFLECTION_PARAMS = 34;
const reflectionEntries: readonly GPUBindGroupLayoutEntry[] = [
  bglTex(REFLECTION_TEXTURE, STAGE_F),
  bglSamp(REFLECTION_SAMPLER, STAGE_F),
  bglBuf(REFLECTION_PARAMS, STAGE_F, 'uniform'),
];
export type PrimitiveReflection = Pick<
  SkylightBindGroupResources,
  'prefilterView' | 'prefilterSampler' | 'intensityBuffer'
>;

export function samePrimitiveReflection(
  left: PrimitiveReflection | undefined,
  right: PrimitiveReflection | undefined,
): boolean {
  return (
    left === right ||
    (left !== undefined &&
      right !== undefined &&
      left.prefilterView === right.prefilterView &&
      left.prefilterSampler === right.prefilterSampler &&
      left.intensityBuffer === right.intensityBuffer)
  );
}

/** Each admitted layout owns the physical groups for exactly its reflected slots. */
export class ReflectionLayout {
  private readonly groups = new WeakMap<object, unknown>();

  constructor(
    readonly base: BindGroupLayout,
    readonly layout: BindGroupLayout,
    private readonly mask: number,
  ) {}

  bind(
    device: Pick<RhiDevice, 'createBindGroup'>,
    base: BindGroup,
    reflection: PrimitiveReflection,
  ): BindGroup {
    let node = bindGroupChainNode(this.groups, base);
    if (this.mask & 1) node = bindGroupChainNode(node, reflection.prefilterView);
    if (this.mask & 2) node = bindGroupChainNode(node, reflection.prefilterSampler);
    if (this.mask & 4) node = bindGroupChainNode(node, reflection.intensityBuffer);
    const installed = node.get(this) as BindGroup | undefined;
    if (installed !== undefined) return installed;

    const descriptor = primitiveGroups.get(base);
    if (descriptor === undefined) throw new Error('The primitive binding has no geometry receipt');
    const entries: BindGroupEntry[] = [...descriptor.entries];
    if (this.mask & 1) entries.push(bgView(REFLECTION_TEXTURE, reflection.prefilterView));
    if (this.mask & 2) entries.push(bgSamp(REFLECTION_SAMPLER, reflection.prefilterSampler));
    if (this.mask & 4) entries.push(bgBuf(REFLECTION_PARAMS, reflection.intensityBuffer));
    const group = device
      .createBindGroup({ label: 'pbr-primitive-reflection-bg', layout: this.layout, entries })
      .unwrap();
    node.set(this, group);
    return group;
  }
}

const baseLayouts = new WeakMap<BindGroupLayout, Map<number, ReflectionLayout>>();
const pipelines = new WeakMap<RenderPipeline, ReflectionLayout>();
const primitiveGroups = new WeakMap<BindGroup, BindGroupDescriptor>();

export function primitiveReflectionBindingBit(binding: number): number {
  return binding >= REFLECTION_TEXTURE && binding <= REFLECTION_PARAMS
    ? 1 << (binding - REFLECTION_TEXTURE)
    : 0;
}

export function primitiveReflectionReads(
  entries: readonly ShaderEntryPointReads[] | undefined,
  fragment: string | null | undefined,
): number {
  const reads = entries?.find((entry) => entry.stage === 'fragment' && entry.name === fragment);
  let mask = 0;
  for (const { group, binding } of reads?.bindings ?? [])
    if (group === 2) mask |= primitiveReflectionBindingBit(binding);
  return mask;
}

export function projectPrimitiveReflectionLayout(
  device: Pick<RhiDevice, 'createBindGroupLayout'>,
  base: BindGroupLayout,
  entries: readonly GPUBindGroupLayoutEntry[],
  mask: number,
): ReflectionLayout {
  let byReads = baseLayouts.get(base);
  if (byReads === undefined) {
    byReads = new Map();
    baseLayouts.set(base, byReads);
  }
  const cached = byReads.get(mask);
  if (cached !== undefined) return cached;
  const selected = reflectionEntries.filter((_, index) => (mask & (1 << index)) !== 0);
  const layout = device
    .createBindGroupLayout({
      label: 'pbr-primitive-reflection-bgl',
      entries: [...entries, ...selected],
    })
    .unwrap();
  const result = new ReflectionLayout(base, layout, mask);
  byReads.set(mask, result);
  return result;
}

/** Keep geometry windows and offsets in their existing owner; decorate only entries read. */
export function createPrimitiveBindGroup(
  device: Pick<RhiDevice, 'createBindGroup'>,
  descriptor: BindGroupDescriptor,
) {
  const result = device.createBindGroup(descriptor);
  if (result.ok) primitiveGroups.set(result.value, descriptor);
  return result;
}

export function retainPipelinePrimitiveReflection(
  pipeline: RenderPipeline,
  layout: ReflectionLayout | undefined,
): void {
  if (layout !== undefined) pipelines.set(pipeline, layout);
}

export function primitiveForPipeline(
  device: Pick<RhiDevice, 'createBindGroup'>,
  pipeline: RenderPipeline,
  base: BindGroup,
  reflection: PrimitiveReflection | undefined,
): BindGroup {
  const layout = pipelines.get(pipeline);
  if (layout === undefined) return base;
  if (reflection === undefined) throw new Error('Primitive reflection resources are required');
  return layout.bind(device, base, reflection);
}
