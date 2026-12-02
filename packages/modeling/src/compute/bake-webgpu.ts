import type { BakeRows, PreparedBake, TextureBakeFilterInput } from './bake-ts';

const STORAGE = 0x80;
const UNIFORM = 0x40;
const COPY_SRC = 0x4;
const COPY_DST = 0x8;
const MAP_READ = 0x1;
const SIZE = 8;
const AO_WIDTH = 64;

export const BAKE_GUIDE_WGSL = /* wgsl */ `struct Guide {
  point: vec3<f32>,
  weight: f32,
  normal: vec3<f32>,
  chart: i32,
}`;

export const BAKE_BVH_WGSL = /* wgsl */ `struct Node {
  low: vec3<f32>,
  first: i32,
  high: vec3<f32>,
  endAndCount: u32,
}

fn intersectBox(node: Node, o: vec3<f32>, d: vec3<f32>, limit: f32, pad: f32) -> bool {
  var near = 0.0;
  var far = limit + pad;
  for (var i = 0u; i < 3u; i++) {
    if (abs(d[i]) <= 1e-20) {
      if (o[i] < node.low[i] || o[i] > node.high[i]) { return false; }
    } else {
      let lo = (node.low[i] - o[i]) / d[i];
      let hi = (node.high[i] - o[i]) / d[i];
      near = max(near, min(lo, hi));
      far = min(far, max(lo, hi));
    }
  }
  return near <= far;
}

fn turnAngle(i: u32) -> f32 {
  var h = (i * 16u * 0x27d4eb2du) ^ 0x9c5cd5d7u;
  h = (h ^ (h >> 15u)) * 0x85ebca6bu;
  h = (h ^ (h >> 13u)) * 0xc2b2ae35u;
  return f32(h ^ (h >> 16u)) * (6.283185307179586 / 4294967296.0);
}

fn helperBasisX(n: vec3<f32>) -> vec3<f32> {
  let a = abs(n);
  let helper = select(
    select(vec3<f32>(0.0, 0.0, 1.0), vec3<f32>(0.0, 1.0, 0.0), a.y <= a.z),
    vec3<f32>(1.0, 0.0, 0.0),
    a.x <= a.y && a.x <= a.z,
  );
  return normalize(cross(helper, n));
}`;

/** The fused GPU bake additionally reads back the magnitude of its first curvature map. */
export function bakeFilterShader(curvatureReadback: boolean): string {
  const captureCurvature = `  // Store |curvature| of the primary curvature map in scratch[curvOutOffset..+texels) for 4 MB readback
  if (i32(id.z) == cfg.curvMap) {
    scratch[cfg.curvOutOffset + i] = abs(finalVal.x);
  }`;
  return /* wgsl */ `
struct FilterConfig {
  width: u32,
  height: u32,
  texels: u32,
  radius: i32,
  spline: u32,
  curvMap: i32,
  curvOutOffset: u32,
  pad1: u32,
  kind: vec4<u32>,
  rest: vec4<u32>,
}

${BAKE_GUIDE_WGSL}

@group(0) @binding(0) var<uniform> cfg: FilterConfig;
@group(0) @binding(1) var<storage, read> guides: array<Guide>;
@group(0) @binding(2) var<storage, read> sampled: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read_write> scratch: array<f32>;
@group(0) @binding(4) var<storage, read_write> result: array<vec4<f32>>;

fn neighbor(p: vec2<i32>, chart: i32) -> i32 {
  if (any(p < vec2<i32>(0)) || p.x >= i32(cfg.width) || p.y >= i32(cfg.height)) {
    return -1;
  }
  let j = p.y * i32(cfg.width) + p.x;
  if (guides[j].weight <= 0.0 || guides[j].chart != chart) { return -1; }
  return j;
}

fn tag(map: u32) -> u32 {
  if (map < 4u) { return cfg.kind[map]; }
  return cfg.rest[map - 4u];
}

fn curvature(p: vec2<i32>, g: Guide) -> f32 {
  var sum = 0.0;
  var count = 0.0;
  let offsets = array(vec2(1, 0), vec2(-1, 0), vec2(0, 1), vec2(0, -1));
  for (var n = 0u; n < 4u; n++) {
    let j = neighbor(p + offsets[n], g.chart);
    if (j < 0) { continue; }
    let dq = guides[j].point - g.point;
    let l2 = dot(dq, dq);
    if (l2 > 0.0) {
      sum += dot(guides[j].normal - g.normal, dq) / l2;
      count += 1.0;
    }
  }
  return sum / max(1.0, count);
}

fn denoise(p: vec2<i32>, g: Guide, base: u32, own: f32) -> f32 {
  var sum = 0.0;
  var total = 0.0;
  let r = cfg.radius;
  let reach = f32((r + 1) * (r + 1));
  for (var y = -r; y <= r; y++) {
    for (var x = -r; x <= r; x++) {
      let j = neighbor(p + vec2(x, y), g.chart);
      if (j < 0) { continue; }
      let agree = dot(g.normal, guides[j].normal);
      let fall = 1.0 - f32(x * x + y * y) / reach;
      if (agree <= 0.0 || fall <= 0.0) { continue; }
      let a2 = agree * agree;
      let a4 = a2 * a2;
      let w = fall * fall * a4 * a4;
      sum += w * (sampled[base + u32(j)].x / guides[j].weight);
      total += w;
    }
  }
  if (total > 0.0) { return sum / total; }
  return own;
}

@compute @workgroup_size(${SIZE}, ${SIZE})
fn prefilter(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= cfg.width || id.y >= cfg.height) { return; }
  let kind = tag(id.z);
  if (kind != 1u && kind != 2u) { return; }
  let i = id.y * cfg.width + id.x;
  let g = guides[i];
  if (g.weight <= 0.0) { return; }
  let base = id.z * cfg.texels;
  let p = vec2<i32>(id.xy);
  if (kind == 1u) {
    scratch[base + i] = curvature(p, g);
  } else {
    scratch[base + i] = denoise(p, g, base, sampled[base + i].x / g.weight);
  }
}

fn filteredValue(i: u32, base: u32, kind: u32) -> vec4<f32> {
  var channels = sampled[base + i] / guides[i].weight;
  if (kind == 1u || kind == 2u) { channels.x = scratch[base + i]; }
  return channels;
}

@compute @workgroup_size(${SIZE}, ${SIZE})
fn splineFilter(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= cfg.width || id.y >= cfg.height) { return; }
  let i = id.y * cfg.width + id.x;
  let g = guides[i];
  if (g.weight <= 0.0) { return; }
  let base = id.z * cfg.texels;
  let kind = tag(id.z);
  if (kind == 3u) {
    result[base + i] = sampled[base + i];
    return;
  }
  var finalVal: vec4<f32>;
  if (cfg.spline == 0u) {
    finalVal = filteredValue(i, base, kind);
  } else {
    var sum = vec4<f32>(0.0);
    var total = 0.0;
    for (var y = -1; y <= 1; y++) {
      for (var x = -1; x <= 1; x++) {
        let j = neighbor(vec2<i32>(id.xy) + vec2(x, y), g.chart);
        if (j < 0) { continue; }
        let n = guides[j].normal;
        if (u32(j) != i && dot(g.normal, g.normal) > 0.5 &&
            dot(n, n) > 0.5 && dot(g.normal, n) < 0.9396926207859084) { continue; }
        let w = select(1.0, 4.0, x == 0) * select(1.0, 4.0, y == 0);
        sum += w * filteredValue(u32(j), base, kind);
        total += w;
      }
    }
    finalVal = sum / total;
  }
  result[base + i] = finalVal;
${curvatureReadback ? captureCurvature : ''}
}
`;
}

const source = bakeFilterShader(false);

export function writeBakeFilterConfig(
  range: ArrayBuffer,
  width: number,
  height: number,
  maps: TextureBakeFilterInput['maps'],
  denoise: number,
  bspline: boolean,
): Uint32Array {
  const words = new Uint32Array(range);
  words.set([width, height, width * height, denoise, Number(bspline)]);
  for (let i = 0; i < maps.length; i++) {
    const map = maps[i];
    words[8 + i] =
      map === 'materialId'
        ? 3
        : map === 'curvature' || map === 'cavity' || map === 'edgeWear'
          ? 1
          : denoise > 0 && (map === 'ao' || map === 'ormh')
            ? 2
            : 0;
  }
  return words;
}

export async function filterBakeTexture(device: GPUDevice, input: TextureBakeFilterInput) {
  const {
    grid: { w, h },
    maps,
    sums,
    island,
    weight,
    point,
    normal,
    denoise,
    bspline,
  } = input;
  const texels = w * h;
  const guideBytes = texels * 32;
  const mapBytes = texels * 16;
  const atlasBytes = mapBytes * maps.length;
  if (
    maps.length > 8 ||
    Math.max(guideBytes, atlasBytes) > device.limits.maxStorageBufferBindingSize ||
    [w, h].some((n) => Math.ceil(n / SIZE) > device.limits.maxComputeWorkgroupsPerDimension) ||
    device.limits.maxStorageBuffersPerShaderStage < 4
  )
    return undefined;
  return withBakeGpuBuffers(device, async ({ make }) => {
    const config = make(64, UNIFORM, (range) => {
      writeBakeFilterConfig(range, w, h, maps, denoise, bspline);
    });
    const guides = make(guideBytes, STORAGE, (range) => {
      const values = new Float32Array(range);
      const tags = new Int32Array(range);
      for (let i = 0, at = 0, pixel = 0; i < texels; i++, at += 3, pixel += 8) {
        const count = weight[i] as number;
        if (count <= 0) continue;
        const nx = normal[at] as number,
          ny = normal[at + 1] as number,
          nz = normal[at + 2] as number;
        const length = Math.sqrt(nx * nx + ny * ny + nz * nz);
        if (length > 0) {
          values[pixel + 4] = nx / length;
          values[pixel + 5] = ny / length;
          values[pixel + 6] = nz / length;
        }
        values[pixel] = (point[at] as number) / count;
        values[pixel + 1] = (point[at + 1] as number) / count;
        values[pixel + 2] = (point[at + 2] as number) / count;
        values[pixel + 3] = count;
        tags[pixel + 7] = island[i] as number;
      }
    });
    const sampled = make(atlasBytes, STORAGE, (range) => {
      const values = new Float32Array(range);
      for (const [i, sum] of sums.entries()) values.set(sum, i * texels * 4);
    });
    const scratch = make(atlasBytes / 4, STORAGE);
    const result = make(atlasBytes, STORAGE | COPY_SRC);
    const readback = make(atlasBytes, MAP_READ | COPY_DST);
    const layout = bakeBufferLayout(device, [1, 2], [3, 4]);
    const bindings = bindBakeBuffers(device, layout, [config, guides, sampled, scratch, result]);
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
    const module = device.createShaderModule({ label: 'Modeling bake UV filters', code: source });
    const commands = device.createCommandEncoder();
    for (const entryPoint of ['prefilter', 'splineFilter']) {
      const pipeline = device.createComputePipeline({
        layout: pipelineLayout,
        compute: { module, entryPoint },
      });
      dispatchBakePass(
        commands,
        pipeline,
        bindings,
        Math.ceil(w / SIZE),
        Math.ceil(h / SIZE),
        maps.length,
      );
    }
    commands.copyBufferToBuffer(result, 0, readback, 0, atlasBytes);
    device.queue.submit([commands.finish()]);
    // Keep one owned output for all maps. No view outlives its mapped GPU buffer.
    await readback.mapAsync(MAP_READ);
    const bytes = readback.getMappedRange().slice(0);
    readback.unmap();
    return maps.map((_, i) => new Float32Array(bytes, i * mapBytes, texels * 4));
  });
}

/** Compute bind group zero has the config at binding 0 and explicitly numbered storage slots. */
export function bakeBufferLayout(
  device: GPUDevice,
  read: readonly number[],
  write: readonly number[],
): GPUBindGroupLayout {
  const entry = (binding: number, type: GPUBufferBindingType): GPUBindGroupLayoutEntry => ({
    binding,
    visibility: 4,
    buffer: { type },
  });
  const entries = [entry(0, 'uniform')];
  for (const binding of read) entries.push(entry(binding, 'read-only-storage'));
  for (const binding of write) entries.push(entry(binding, 'storage'));
  return device.createBindGroupLayout({ entries: entries.sort((a, b) => a.binding - b.binding) });
}

export function bindBakeBuffers(
  device: GPUDevice,
  layout: GPUBindGroupLayout,
  buffers: readonly (GPUBuffer | undefined)[],
): GPUBindGroup {
  const entries: GPUBindGroupEntry[] = [];
  for (let binding = 0; binding < buffers.length; binding++) {
    const buffer = buffers[binding];
    if (buffer !== undefined) entries.push({ binding, resource: { buffer } });
  }
  return device.createBindGroup({ layout, entries });
}

export function dispatchBakePass(
  encoder: GPUCommandEncoder,
  pipeline: GPUComputePipeline,
  bindings: GPUBindGroup,
  x: number,
  y?: number,
  z?: number,
): void {
  const pass = encoder.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, bindings);
  pass.dispatchWorkgroups(x, y, z);
  pass.end();
}

export async function withBakeGpuBuffers<T>(
  device: GPUDevice,
  run: (buffers: ReturnType<typeof createBakeGpuBuffers>) => Promise<T>,
): Promise<T> {
  const buffers = createBakeGpuBuffers(device);
  device.pushErrorScope('validation');
  try {
    const result = await run(buffers).then(
      (value) => ({ ok: true, value }) as const,
      (error: unknown) => ({ ok: false, error }) as const,
    );
    const validation = await device.popErrorScope();
    if (validation !== null) throw new Error(validation.message);
    if (!result.ok) throw result.error;
    return result.value;
  } finally {
    buffers.close();
  }
}

function createBakeGpuBuffers(device: GPUDevice) {
  const buffers: GPUBuffer[] = [];
  function make(size: number, usage: number, fill?: (range: ArrayBuffer) => void) {
    const buffer = device.createBuffer({ size, usage, mappedAtCreation: fill !== undefined });
    buffers.push(buffer);
    if (fill !== undefined) {
      fill(buffer.getMappedRange());
      buffer.unmap();
    }
    return buffer;
  }
  return {
    make,
    input: (size: number, fill: (range: ArrayBuffer) => void) => make(size, STORAGE, fill),
    uniform: (size: number, fill: (range: ArrayBuffer) => void) => make(size, UNIFORM, fill),
    readStorage: (size: number) => make(size, STORAGE | COPY_SRC),
    async dispatch(
      code: string,
      entryPoint: string,
      inputs: readonly GPUBuffer[],
      output: GPUBuffer,
      width: number,
      height: number,
    ) {
      const module = device.createShaderModule({ code });
      const pipeline = device.createComputePipeline({
        layout: 'auto',
        compute: { module, entryPoint },
      });
      const bindGroup = bindBakeBuffers(device, pipeline.getBindGroupLayout(0), inputs);
      const commands = device.createCommandEncoder();
      dispatchBakePass(commands, pipeline, bindGroup, width, height);
      const read = make(output.size, MAP_READ | COPY_DST);
      commands.copyBufferToBuffer(output, 0, read, 0, output.size);
      device.queue.submit([commands.finish()]);
      await read.mapAsync(MAP_READ);
      const bytes = read.getMappedRange().slice(0);
      read.unmap();
      return bytes;
    },
    close() {
      for (const buffer of buffers) buffer.destroy();
    },
  };
}

const AO_SHADER = /* wgsl */ `
struct Config { width: u32, height: u32, rays: u32, epsilon: f32 }
${BAKE_BVH_WGSL}
struct Triangle { a: vec3<f32>, e1: vec3<f32>, e2: vec3<f32> }
struct Group { root: i32, reach: f32 }
struct Sample { point: vec3<f32>, group: i32, normal: vec3<f32> }
@group(0) @binding(0) var<uniform> cfg: Config;
@group(0) @binding(1) var<storage, read> nodes: array<Node>;
@group(0) @binding(2) var<storage, read> triangles: array<Triangle>;
@group(0) @binding(3) var<storage, read> groups: array<Group>;
@group(0) @binding(4) var<storage, read> samples: array<Sample>;
@group(0) @binding(5) var<storage, read> rays: array<vec4<f32>>;
@group(0) @binding(6) var<storage, read_write> out: array<f32>;

fn distance(tri: Triangle, o: vec3<f32>, d: vec3<f32>, limit: f32) -> f32 {
  let p = cross(d, tri.e2);
  let det = dot(tri.e1, p);
  if (det == 0.0) { return limit; }
  let s = o - tri.a;
  let u = dot(s, p) / det;
  if (u < 0.0 || u > 1.0) { return limit; }
  let q = cross(s, tri.e1);
  let v = dot(d, q) / det;
  if (v < 0.0 || u + v > 1.0) { return limit; }
  let t = dot(tri.e2, q) / det;
  return select(limit, t, t >= 0.0 && t < limit);
}

fn traceDistance(root: i32, o: vec3<f32>, d: vec3<f32>, reach: f32) -> f32 {
  var limit = reach;
  var i = u32(root);
  let end = nodes[i].endAndCount >> 4;
  while i < end {
    let node = nodes[i];
    if !intersectBox(node, o, d, limit, 0.0) {
      i = node.endAndCount >> 4;
      continue;
    }
    if node.first < 0 {
      let start = u32(-1 - node.first);
      let count = node.endAndCount & 15u;
      for (var t = 0u; t < count; t++) { limit = distance(triangles[start + t], o, d, limit); }
    }
    i++;
  }
  return limit;
}

@compute @workgroup_size(${AO_WIDTH})
fn occlusion(@builtin(global_invocation_id) id: vec3<u32>) {
  if id.x >= cfg.width || id.y >= cfg.height { return; }
  let i = id.y * cfg.width + id.x;
  let at = samples[i];
  if at.group < 0 { return; }
  let group = groups[at.group];
  if group.root < 0 { out[i] = 1.0; return; }
  let n = at.normal;
  let e1 = helperBasisX(n);
  let e2 = cross(n, e1);
  let o = at.point + cfg.epsilon * n;
  let ang = turnAngle(i);
  let c = cos(ang);
  let s = sin(ang);
  var sum = 0.0;
  for (var k = 0u; k < cfg.rays; k++) {
    let r = rays[k];
    let d = e1 * (r.x * c - r.y * s) + e2 * (r.x * s + r.y * c) + n * r.z;
    sum += traceDistance(group.root, o, d, group.reach) / group.reach;
  }
  out[i] = sum / f32(cfg.rays);
}
`;

export function prepareBakeOcclusion(
  device: GPUDevice,
  { params, baker, groups }: PreparedBake,
  width: number,
  height: number,
) {
  const { ao } = params;
  const aoMaps = params.maps.flatMap((kind, index) =>
    kind === 'ao' || kind === 'ormh' ? [index] : [],
  );
  if (
    params.samples !== 1 ||
    ao.scope !== 'group' ||
    ao.floor !== undefined ||
    ao.attenuation !== 'linear' ||
    ao.rays > 64 ||
    ao.denoise === 0 ||
    aoMaps.length === 0 ||
    device.limits.maxStorageBuffersPerShaderStage < 6 ||
    width * height * 32 > device.limits.maxStorageBufferBindingSize ||
    height > device.limits.maxComputeWorkgroupsPerDimension
  )
    return undefined;
  let nodeCount = 0;
  let triangleCount = 0;
  for (const { solid } of groups) {
    if (solid.indices.length === 0) continue;
    nodeCount += solid.nodes;
    triangleCount += solid.indices.length / 3;
  }
  if (
    nodeCount === 0 ||
    Math.max(nodeCount * 32, triangleCount * 48) > device.limits.maxStorageBufferBindingSize
  )
    return undefined;
  const nodes = new Float32Array(nodeCount * 8);
  const triangles = new Float32Array(triangleCount * 12);
  const cursor = { node: 0, triangle: 0 };
  const roots = groups.map(({ solid }) => solid._appendOcclusionTree(nodes, triangles, cursor));
  const sampleGroups = new Int32Array(width * height).fill(-1);
  const { offset, rays } = baker.occlusionInputs();
  return {
    sampleGroups,
    async apply(rows: BakeRows) {
      await withBakeGpuBuffers(device, async ({ input, uniform, readStorage, dispatch }) => {
        const config = uniform(16, (data) => {
          new Uint32Array(data).set([width, height, ao.rays]);
          new Float32Array(data)[3] = offset;
        });
        const nodeData = input(nodes.byteLength, (data) =>
          new Uint32Array(data).set(new Uint32Array(nodes.buffer)),
        );
        const triangleData = input(triangles.byteLength, (data) =>
          new Float32Array(data).set(triangles),
        );
        const groupData = input(groups.length * 8, (data) => {
          const ints = new Int32Array(data);
          const reals = new Float32Array(data);
          for (const [i, group] of groups.entries()) {
            ints[i * 2] = roots[i] as number;
            reals[i * 2 + 1] = group.aoDistance;
          }
        });
        const samples = input(sampleGroups.length * 32, (data) => {
          const coords = new Float32Array(data);
          const index = new Int32Array(data);
          for (const [i, group] of sampleGroups.entries()) {
            const at = i * 8;
            index[at + 3] = group;
            if (group < 0) continue;
            for (let c = 0; c < 3; c++) {
              coords[at + c] = rows.point[i * 3 + c] as number;
              coords[at + 4 + c] = rows.normal[i * 3 + c] as number;
            }
          }
        });
        const rayData = input(ao.rays * 16, (data) => {
          const coords = new Float32Array(data);
          for (let i = 0; i < ao.rays; i++) coords.set(rays.subarray(i * 3, i * 3 + 3), i * 4);
        });
        const result = readStorage(sampleGroups.byteLength);
        const read = new Float32Array(
          await dispatch(
            AO_SHADER,
            'occlusion',
            [config, nodeData, triangleData, groupData, samples, rayData, result],
            result,
            Math.ceil(width / AO_WIDTH),
            height,
          ),
        );
        for (const map of aoMaps) {
          const values = rows.sums[map] as Float64Array;
          for (let i = 0; i < sampleGroups.length; i++)
            if ((sampleGroups[i] as number) >= 0) values[i * 4] = read[i] as number;
        }
      });
    },
  };
}
