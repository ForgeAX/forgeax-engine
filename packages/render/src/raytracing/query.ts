import type {
  Buffer,
  RhiCommandEncoder,
  RhiDevice,
  RhiError,
  ShaderModule,
} from '@forgeax/engine-rhi';
import { ok, type Result } from '@forgeax/engine-types';
import { createRayBuffers } from './global-sdf-buffers';
import {
  packReferenceRays,
  RAY_HIT_STRIDE,
  type RayReferenceError,
  type RayReferenceScene,
  type ReferenceRay,
  rayReferenceFailure,
} from './scene';

/** A frozen GPU query owns its buffers, while the caller owns submission. */
export interface PackedRayQuery<Kind extends QueryKind> {
  readonly buffers: Readonly<Record<QuerySlot<Kind>, Buffer>>;
  readonly rayCount: number;
  record(encoder: RhiCommandEncoder): Result<void, RayReferenceError>;
  dispose(): void;
}

export type RayReferenceQuery = PackedRayQuery<'ray-reference'>;

type CompileShader = (
  device: RhiDevice,
  desc: { code: string; label: string },
) => Promise<Result<ShaderModule, RhiError>>;

function queryProgram<const Keys extends readonly string[]>(
  slots: Keys,
  label: string,
  entryPoint: string,
  disposed: string,
  resourceLabel?: string,
) {
  const layout = {
    entries: slots.map((key, binding) => ({
      binding,
      visibility: 4,
      buffer: {
        type:
          key === 'settings'
            ? ('uniform' as const)
            : key === 'hits'
              ? ('storage' as const)
              : ('read-only-storage' as const),
      },
    })),
  };
  return { slots, label, entryPoint, disposed, resourceLabel, layout };
}

const QUERY_PROGRAMS = {
  'ray-reference': queryProgram(
    ['triangles', 'nodes', 'rays', 'hits'],
    'ray-reference',
    'queryTriangles',
    'query batch is disposed',
    'ray-reference',
  ),
  sdf: queryProgram(
    ['instances', 'fields', 'rays', 'hits', 'settings'],
    'sdf.trace',
    'main',
    'SDF query is disposed',
  ),
};
type QueryKind = keyof typeof QUERY_PROGRAMS;
type QuerySlot<Kind extends QueryKind> = (typeof QUERY_PROGRAMS)[Kind]['slots'][number];

/** Both kernels consume ordered frozen buffers and dispatch once per 64 rays. */
export async function createPackedRayQuery<Kind extends QueryKind>(
  device: RhiDevice,
  compile: CompileShader,
  kind: Kind,
  code: string,
  data: Record<QuerySlot<Kind>, Uint8Array | number>,
  rayCount: number,
): Promise<Result<PackedRayQuery<Kind>, RhiError>> {
  const program = QUERY_PROGRAMS[kind];
  const keys: readonly QuerySlot<Kind>[] = program.slots;
  const allocated = createRayBuffers(device, kind, data, undefined, keys);
  if (!allocated.ok) return allocated;
  const owner = allocated.value;
  let published = false;
  try {
    const shader = await compile(device, { label: program.label, code });
    if (!shader.ok) return shader;
    const bindings = device.createBindGroupLayout(program.layout);
    if (!bindings.ok) return bindings;
    const layout = device.createPipelineLayout({ bindGroupLayouts: [bindings.value] });
    if (!layout.ok) return layout;
    const pipeline = device.createComputePipeline({
      label: program.resourceLabel,
      layout: layout.value,
      compute: { module: shader.value, entryPoint: program.entryPoint },
    });
    if (!pipeline.ok) return pipeline;
    const group = device.createBindGroup({
      label: program.resourceLabel,
      layout: bindings.value,
      entries: keys.map((key, binding) => ({
        binding,
        resource: { kind: 'buffer', value: { buffer: owner.buffers[key] } },
      })),
    });
    if (!group.ok) return group;
    const groups = Math.ceil(rayCount / 64);
    published = true;
    return ok({
      buffers: owner.buffers,
      rayCount,
      record(encoder) {
        if (owner.disposed) return rayReferenceFailure(program.disposed);
        const pass = encoder.beginComputePass({ label: program.label });
        pass.setPipeline(pipeline.value);
        pass.setBindGroup(0, group.value);
        pass.dispatchWorkgroups(groups, 1, 1);
        pass.end();
        return ok(undefined);
      },
      dispose: owner.dispose,
    });
  } finally {
    if (!published) owner.dispose();
  }
}

/** One immutable scene/ray batch, one device owner. Rebuild to update; no hidden stale cache. */
export async function createRayReferenceQuery(
  device: RhiDevice,
  compile: CompileShader,
  kernel: string,
  scene: RayReferenceScene,
  rays: readonly ReferenceRay[],
): Promise<Result<RayReferenceQuery, RayReferenceError | RhiError>> {
  const packed = packReferenceRays(rays);
  if (!packed.ok) return packed;
  return createPackedRayQuery(
    device,
    compile,
    'ray-reference',
    kernel,
    {
      triangles: scene.triangles,
      nodes: scene.nodes,
      rays: packed.value,
      hits: rays.length * RAY_HIT_STRIDE,
    },
    rays.length,
  );
}
