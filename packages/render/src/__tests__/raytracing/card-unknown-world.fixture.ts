import { buildVisibilityDistanceField, createBoxGeometry } from '@forgeax/engine-geometry';
import { vec3 } from '@forgeax/engine-math';
import { GLOBAL_SDF_COMPOSE_WGSL, packGlobalSdfComposition } from '../../raytracing/global-sdf';

function triangleNear(
  origin: readonly number[],
  direction: readonly number[],
  positions: Float32Array,
  indices: Uint16Array | Uint32Array,
  transform: readonly number[],
): number {
  // Independent Float64 Moller-Trumbore oracle over the complete authored cube.
  const point = (index: number) =>
    [0, 1, 2].map(
      (axis) =>
        (transform[axis] ?? 0) * (positions[index * 3] ?? 0) +
        (transform[axis + 4] ?? 0) * (positions[index * 3 + 1] ?? 0) +
        (transform[axis + 8] ?? 0) * (positions[index * 3 + 2] ?? 0),
    );
  const sub = (a: readonly number[], b: readonly number[]) => a.map((v, i) => v - (b[i] ?? 0));
  const cross = (a: readonly number[], b: readonly number[]) => [
    (a[1] ?? 0) * (b[2] ?? 0) - (a[2] ?? 0) * (b[1] ?? 0),
    (a[2] ?? 0) * (b[0] ?? 0) - (a[0] ?? 0) * (b[2] ?? 0),
    (a[0] ?? 0) * (b[1] ?? 0) - (a[1] ?? 0) * (b[0] ?? 0),
  ];
  const dot = (a: readonly number[], b: readonly number[]) =>
    a.reduce((sum, v, i) => sum + v * (b[i] ?? 0), 0);
  let nearest = Infinity;
  for (let i = 0; i < indices.length; i += 3) {
    const a = point(indices[i] ?? 0),
      e1 = sub(point(indices[i + 1] ?? 0), a),
      e2 = sub(point(indices[i + 2] ?? 0), a);
    const h = cross(direction, e2),
      determinant = dot(e1, h);
    if (Math.abs(determinant) < 1e-12) continue;
    const s = sub(origin, a),
      u = dot(s, h) / determinant,
      q = cross(s, e1),
      v = dot(direction, q) / determinant,
      t = dot(e2, q) / determinant;
    if (u >= 0 && v >= 0 && u + v <= 1 && t >= 0) nearest = Math.min(nearest, t);
  }
  return nearest;
}

export async function prepareAuthoredWorld(
  direction: number[],
  buffer: (bytes: Uint8Array, usage?: number) => GPUBuffer,
  device: GPUDevice,
  dispatch: (pipeline: GPUComputePipeline, group: GPUBindGroup, count?: number) => void,
) {
  const d = vec3.create(direction[0] ?? 0, direction[1] ?? 0, direction[2] ?? 0),
    axis = Math.abs(d[0] ?? 0) < 0.8 ? vec3.create(1, 0, 0) : vec3.create(0, 1, 0),
    u = vec3.normalize(vec3.create(), vec3.cross(vec3.create(), axis, d)),
    v = vec3.normalize(vec3.create(), vec3.cross(vec3.create(), d, u)),
    n = vec3.negate(vec3.create(), vec3.normalize(vec3.create(), d));
  const origin = direction.map((value) => Math.fround(-3 * value));
  const transform = [...u, 0, ...v, 0, ...d, 0, 0, 0, 0, 1];
  const geometry = createBoxGeometry(2, 2, 2).unwrap();
  if (!geometry.indices) throw Error('Complete authored indexed cube required');
  // Keep the same authored cube, front-face plane and central lighting ray.
  // The material oracle needs a uniquely identifiable primitive after the
  // rotation. Triangulate the front quad around an off-center interior point.
  const base = geometry.attributes.position as Float32Array;
  const positions = Float32Array.from([...base, -0.5, 0.25, -1]);
  const center = base.length / 3;
  const indices: number[] = [];
  for (let i = 0; i < geometry.indices.length; i += 3) {
    const face = Array.from(geometry.indices.subarray(i, i + 3));
    if (face.every((v) => base[v * 3 + 2] === -1)) {
      for (let edge = 0; edge < 3; edge++) {
        const a = face[edge] as number,
          b = face[(edge + 1) % 3] as number;
        if (base[a * 3] === base[b * 3] || base[a * 3 + 1] === base[b * 3 + 1])
          indices.push(a, b, center);
      }
    } else indices.push(...face);
  }
  const authoredIndices = Uint32Array.from(indices);
  const nearest = triangleNear(origin, direction, positions, authoredIndices, transform);
  const field = (
    await buildVisibilityDistanceField(positions, authoredIndices, {
      voxelSize: 0.05,
      triangleSidedness: new Uint8Array(authoredIndices.length / 3),
    })
  ).unwrap();
  // The World and Field queries start in free space. The screen consumer
  // launches from an authored opaque vertex just behind that original ray.
  const receiverOrigin = direction.map((value) => Math.fround(-3.25 * value));
  const receiver = (
    await buildVisibilityDistanceField(
      Float32Array.of(0, 0, 0, 1, 0, 0, 0, 1, 0),
      Uint32Array.of(0, 1, 2),
      { voxelSize: 0.125, triangleSidedness: new Uint8Array(1) },
    )
  ).unwrap();
  const packed = packGlobalSdfComposition(
    [
      { instanceId: 7, geometryId: 1, mask: 255, transform, field },
      {
        instanceId: 8,
        geometryId: 2,
        mask: 255,
        transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, ...receiverOrigin, 1],
        field: receiver,
      },
    ],
    {
      origin: [-4, -4, -4],
      dimensions: [33, 33, 33],
      spacing: 0.25,
      maxDistance: 4,
      coverageDistance: 0.25,
    },
    { sourceEpoch: 1 },
  ).unwrap();
  const world = [
    buffer(packed.data.voxels),
    buffer(packed.data.settings, 64 | 8),
    buffer(packed.data.instances),
    buffer(packed.data.fields),
    buffer(packed.data.bounds),
  ];
  if (!packed.sourceExpected) throw Error('Accepted producer source tuple is required');
  const compose = await device.createComputePipelineAsync({
    layout: 'auto',
    compute: {
      module: device.createShaderModule({ code: GLOBAL_SDF_COMPOSE_WGSL }),
      entryPoint: 'main',
    },
  });
  dispatch(
    compose,
    device.createBindGroup({
      layout: compose.getBindGroupLayout(0),
      entries: [world[2], world[3], world[4], world[1], world[0]].map((value, binding) => ({
        binding,
        resource: { buffer: value as GPUBuffer },
      })),
    }),
    Math.ceil(packed.voxelCount / 64),
  );
  return {
    d,
    u,
    v,
    n,
    origin,
    receiverOrigin,
    transform,
    indices: authoredIndices,
    positions,
    nearest,
    field,
    world,
    expectedSource: packed.sourceExpected,
  };
}
