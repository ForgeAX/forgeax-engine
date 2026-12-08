import {
  type BindGroupLayout,
  type Buffer,
  type ComputePipeline,
  type RhiComputePassEncoder,
  type RhiDevice,
  RhiError,
  type RhiLimits,
  type ShaderModule,
} from '@forgeax/engine-rhi';
import { err, ok, type Result } from '@forgeax/engine-types';
import { prepareRayKernel } from './prepare-pipeline';

export type BufferSlot<Name extends string = string> = readonly [
  name: Name,
  minBindingSize: number,
  type: 'uniform' | 'storage' | 'read-only-storage',
];

export type BufferBindingRange = {
  readonly buffer: Buffer;
  readonly offset?: number;
  readonly size?: number;
};

export type RayBufferFailure = (
  expected: string,
  code?: RhiError['code'],
) => Result<never, RhiError>;

export function rayBufferFailure(hint: string): RayBufferFailure {
  return (expected, code = 'rhi-descriptor-invalid') => err(new RhiError({ code, expected, hint }));
}

export async function prepareRayBufferKernel(
  device: RhiDevice,
  module: ShaderModule,
  slots: readonly BufferSlot[],
  label: string,
  entryPoint: string,
  subject: string,
  hint: string,
  sampleLayout?: BindGroupLayout,
): Promise<
  Result<
    {
      readonly layout: BindGroupLayout;
      readonly pipeline: ComputePipeline;
      readonly fail: RayBufferFailure;
    },
    RhiError
  >
> {
  const fail = rayBufferFailure(hint);
  if (!device.caps.compute || !device.caps.storageBuffer)
    return fail(`compute and storage-buffer support for ${subject}`, 'rhi-not-available');
  const limit = rayBufferLimit(device.limits, slots);
  if (limit !== undefined)
    return fail(`${subject} require${subject.endsWith('s') ? '' : 's'} ${limit}`, 'limit-exceeded');
  const layout = rayBufferLayout(device, slots);
  if (!layout.ok) return layout;
  const pipeline = await prepareRayKernel(
    device,
    module,
    layout.value,
    label,
    entryPoint,
    sampleLayout,
  );
  if (!pipeline.ok) return pipeline;
  return ok({ layout: layout.value, pipeline: pipeline.value, fail });
}

export function validateRayBufferRanges<Name extends string>(
  limits: RhiLimits,
  slots: readonly BufferSlot<Name>[],
  input: Readonly<Record<Name, BufferBindingRange>>,
  fail: RayBufferFailure,
  aliasError: string,
): Result<void, RhiError> {
  for (let i = 0; i < slots.length; i++) {
    const [name, , type] = slots[i] as BufferSlot<Name>;
    const range = input[name];
    const uniform = type === 'uniform';
    if (!isBufferOffsetAligned(limits, range.offset ?? 0, uniform))
      return fail(`device-aligned nonnegative ${name} offset`);
    if (!isBufferRangeWithinLimits(limits, range, uniform))
      return fail(`${name} range within device buffer limits`, 'limit-exceeded');
    if (type !== 'storage') continue;
    for (let j = 0; j < slots.length; j++) {
      if (i !== j && input[(slots[j] as BufferSlot<Name>)[0]].buffer === range.buffer)
        return fail(aliasError);
    }
  }
  return ok(undefined);
}

export function recordRayBufferPass<Name extends string>(
  device: RhiDevice,
  layout: BindGroupLayout,
  pipeline: ComputePipeline,
  pass: RhiComputePassEncoder,
  slots: readonly BufferSlot<Name>[],
  input: Readonly<Record<Name, BufferBindingRange>>,
  workgroups: number,
): Result<void, RhiError> {
  const group = device.createBindGroup({
    layout,
    entries: slots.map(([name], binding) => ({
      binding,
      resource: { kind: 'buffer' as const, value: input[name] },
    })),
  });
  if (!group.ok) return group;
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, group.value);
  pass.dispatchWorkgroups(workgroups);
  return ok(undefined);
}

/** Layout, limits, and actual bindings use the same ordered group-0 ABI. */
export function rayBufferLayout(device: RhiDevice, slots: readonly BufferSlot[]) {
  return device.createBindGroupLayout({
    entries: slots.map(([, minBindingSize, type], binding) => ({
      binding,
      visibility: 4,
      buffer: { type, minBindingSize },
    })),
  });
}

export function rayBufferLimit(
  limits: RhiLimits,
  slots: readonly BufferSlot[],
): string | undefined {
  let uniforms = 0,
    maxUniformBytes = 0;
  for (const [, bytes, type] of slots) {
    if (type !== 'uniform') continue;
    uniforms++;
    maxUniformBytes = Math.max(maxUniformBytes, bytes);
  }
  for (const [key, count] of [
    ['maxBindGroups', 1],
    ['maxBindingsPerBindGroup', slots.length],
    ['maxStorageBuffersPerShaderStage', slots.length - uniforms],
    ['maxUniformBuffersPerShaderStage', uniforms],
    ['maxUniformBufferBindingSize', maxUniformBytes],
    ['maxComputeWorkgroupSizeX', 64],
    ['maxComputeInvocationsPerWorkgroup', 64],
  ] as const) {
    if (!(limits[key] >= count)) return `${key} >= ${count}`;
  }
  return undefined;
}

/** Callers own exact kernel sizes and alias policy; these checks own device limits. */
export function isBufferOffsetAligned(
  limits: RhiLimits,
  offset: number,
  uniform: boolean,
): boolean {
  const alignment = uniform
    ? limits.minUniformBufferOffsetAlignment
    : limits.minStorageBufferOffsetAlignment;
  return Number.isSafeInteger(offset) && offset >= 0 && offset % alignment === 0;
}

export function isBufferRangeWithinLimits(
  limits: RhiLimits,
  range: { readonly offset?: number; readonly size?: number },
  uniform: boolean,
): boolean {
  const offset = range.offset ?? 0;
  if (range.size === undefined) return offset < limits.maxBufferSize;
  const limit = uniform ? limits.maxUniformBufferBindingSize : limits.maxStorageBufferBindingSize;
  return (
    Number.isSafeInteger(offset + range.size) &&
    offset + range.size <= limits.maxBufferSize &&
    range.size <= limit
  );
}
