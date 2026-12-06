import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, expect, it } from 'vitest';

// A water receiver reflecting a far shore across a lake.
// The view is a reverse-Z orthographic box: clip x is world x, device depth is
// (far - z) / (far - near), so world z is the linear distance the trace uses.
// Each case fills the furthest-depth pyramid's level 0 (8 x 8 cells of a
// 16 x 16 view) with one depth per column: the ray runs along +x.
const NEAR = 0.5;
const FAR = 10;
const THICKNESS = 0.1;
const SUBMERGED = 9;

let device: GPUDevice;
let pipeline: GPUComputePipeline;

beforeAll(async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('SSR trace requires a Dawn adapter');
  device = await adapter.requestDevice();
  const shader = (name: string) =>
    readFileSync(new URL(`../${name}.wgsl`, import.meta.url), 'utf8').replace(/^#.*$/gm, '');
  const common = shader('common');
  const viewType = common.slice(
    common.indexOf('struct AtmosphereMedium'),
    common.indexOf('// Direct Mesh draws'),
  );
  const module = device.createShaderModule({
    code: `${viewType}
${shader('depth-pyramid-sample')}
${shader('ssr-ray')}
struct Ray { origin: vec4f, direction: vec4f, control: vec4u };
@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var depth: texture_2d<f32>;
@group(0) @binding(2) var<storage, read_write> output: vec4f;
@group(0) @binding(3) var<uniform> ray: Ray;
@compute @workgroup_size(1) fn probe() {
  // A temporal phase rotates the march's step offset.
  var temporal = view;
  temporal.ssrQuality.w = f32(ray.control.z);
  let hit = traceSsrRay(depth, temporal, vec2u(16u), ray.origin.xyz, normalize(ray.direction.xyz), 0.0,
    ray.control.x, ray.control.y != 0u);
  output = vec4f(hit.uv, hit.depth, f32(hit.found));
}`,
  });
  const messages = (await module.getCompilationInfo()).messages.filter(
    ({ type }) => type === 'error',
  );
  expect(messages).toEqual([]);
  pipeline = await device.createComputePipelineAsync({
    layout: 'auto',
    compute: { module, entryPoint: 'probe' },
  });
});

afterAll(() => device?.destroy());

interface Trace {
  readonly found: boolean;
  readonly u: number;
}

async function trace(
  columns: readonly number[],
  origin: readonly [number, number],
  direction: readonly [number, number],
  options: {
    readonly steps?: number;
    readonly receiverInDepth?: boolean;
    readonly phase?: number;
  } = {},
): Promise<Trace> {
  const pyramid = device.createTexture({
    size: [8, 8],
    mipLevelCount: 4,
    format: 'r32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  for (let level = 0; level < 4; level++) {
    const size = 8 >> level;
    const cells = new Float32Array(size * size);
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++)
        // Coarser levels hold the furthest depth of their footprint.
        cells[y * size + x] =
          level === 0
            ? (columns[x] ?? SUBMERGED)
            : Math.max(...columns.slice(x << level, (x + 1) << level));
    device.queue.writeTexture(
      { texture: pyramid, mipLevel: level },
      cells,
      { bytesPerRow: size * 4, rowsPerImage: size },
      [size, size],
    );
  }
  // The shared View includes a trailing lightFunctionAtlas vec4, unused by this probe.
  const viewData = new Float32Array(1424 / Float32Array.BYTES_PER_ELEMENT);
  viewData.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1 / (FAR - NEAR), 0, 0, 0, FAR / (FAR - NEAR), 1]);
  // temporalProjection (orthographic), previous camera, then ssrParams: a
  // 4 m reach, THICKNESS metres, roughness cut 0.6, mode 1.
  viewData.set([NEAR, FAR, 1, 0, 0, 0, 0, 0, 4, THICKNESS, 0.6, 1], 228);
  const view = device.createBuffer({
    size: viewData.byteLength,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(view, 0, viewData);
  const rayData = new ArrayBuffer(48);
  new Float32Array(rayData, 0, 8).set([
    origin[0],
    0,
    origin[1],
    0,
    direction[0],
    0,
    direction[1],
    0,
  ]);
  new Uint32Array(rayData, 32, 4).set([
    options.steps ?? 16,
    options.receiverInDepth ? 1 : 0,
    options.phase ?? 0,
    0,
  ]);
  const rayBuffer = device.createBuffer({
    size: 48,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(rayBuffer, 0, rayData);
  const output = device.createBuffer({
    size: 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const readback = device.createBuffer({
    size: 16,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  const encoder = device.createCommandEncoder();
  const pass = encoder.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(
    0,
    device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: view } },
        { binding: 1, resource: pyramid.createView() },
        { binding: 2, resource: { buffer: output } },
        { binding: 3, resource: { buffer: rayBuffer } },
      ],
    }),
  );
  pass.dispatchWorkgroups(1);
  pass.end();
  encoder.copyBufferToBuffer(output, 0, readback, 0, 16);
  device.queue.submit([encoder.finish()]);
  await readback.mapAsync(GPUMapMode.READ);
  const [u = 0, , , found = 0] = new Float32Array(readback.getMappedRange());
  readback.unmap();
  for (const resource of [pyramid, view, rayBuffer, output, readback]) resource.destroy();
  return { found: found === 1, u };
}

// The ray climbs 4 m of depth per metre of x: 1 m per pyramid cell. It
// starts over submerged lake bed (far) and meets the shore at cell 4
// (u = 0.5) already 0.6 m behind it, more than the 0.1 m thickness: the
// shore is closer than the bed, so there is no in-front sample on it.
const SHORE = [SUBMERGED, SUBMERGED, SUBMERGED, SUBMERGED, 3, 3.3, 3.6, 3.9] as const;
const CLIMB = [1, 4] as const;

it('hits a grazing shore from a water receiver instead of missing to the sky', async () => {
  const hit = await trace(SHORE, [-0.4, 2], CLIMB);
  expect(hit.found).toBe(true);
  expect(hit.u).toBeCloseTo(0.5, 2);
});

it('finds the shore inside the first jittered step from the receiver', async () => {
  // The receiver stands 0.05 m short of the shore line. Phase 1 offsets this
  // pixel's samples by +0.48 of a step, past the crossing (0.1 of a step out):
  // a search from that offset lands 0.18 m into the shore cell, not at its edge.
  const hit = await trace(SHORE, [-0.05, 2.95], CLIMB, { steps: 2, phase: 1 });
  expect(hit.found).toBe(true);
  expect(hit.u).toBeCloseTo(0.5, 2);
});

it('finds the first crossing of a coarse step that also spans a farther silhouette', async () => {
  // Shore at cell 4, a gap to far hills at cell 5, trees at cell 6. One
  // coarse step covers all three; bisecting it whole settles on the
  // hills-to-trees edge, metres behind the trees.
  const columns = [SUBMERGED, SUBMERGED, SUBMERGED, SUBMERGED, 3, 9.5, 3.6, 3.9];
  const hit = await trace(columns, [-0.4, 2], CLIMB, { steps: 2 });
  expect(hit.found).toBe(true);
  expect(hit.u).toBeCloseTo(0.5, 2);
});

it('keeps the thickness test for an opaque receiver and for thin occluders', async () => {
  // An opaque receiver is in the traced depth: one cell of ray depth would
  // also accept its own grazing surface.
  expect((await trace(SHORE, [-0.4, 2], CLIMB, { receiverInDepth: true })).found).toBe(false);
  // A one-cell post passed 2 m behind, beyond one cell of ray depth, stays a miss.
  const post = [SUBMERGED, SUBMERGED, SUBMERGED, SUBMERGED, 3, 9.5, 9.5, 9.5];
  expect((await trace(post, [-0.4, 3.4], CLIMB)).found).toBe(false);
});
