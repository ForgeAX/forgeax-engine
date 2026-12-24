import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, expect, it } from 'vitest';

// Karis 2013 representative point for PointLight / SpotLight sourceRadius and
// sourceLength, run on Dawn from the shipped lighting-punctual.wgsl source.

let device: GPUDevice;
let pipeline: GPUComputePipeline;

function slice(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  if (from < 0 || to < 0) throw new Error(`missing ${start}`);
  return source.slice(from, to + end.length);
}

beforeAll(async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('punctual specular source requires a Dawn adapter');
  device = await adapter.requestDevice();
  const read = (name: string) => readFileSync(new URL(`../${name}.wgsl`, import.meta.url), 'utf8');
  const brdf = read('brdf');
  const punctual = read('lighting-punctual');
  const code = `${slice(brdf, 'const DIRECT_MIN_ROUGHNESS', ';')}
${slice(brdf, 'fn directLightingAlpha', '\n}')}
${slice(punctual, 'struct PunctualSpecularSource', '}')}
${slice(punctual, 'fn punctualSpecularSource', '\n}')}
struct Case { toLight: vec4f, source: vec4f, normal: vec4f, view: vec4f };
@group(0) @binding(0) var<storage, read> cases: array<Case>;
@group(0) @binding(1) var<storage, read_write> output: array<vec4f>;
@compute @workgroup_size(1) fn probe(@builtin(global_invocation_id) id: vec3u) {
  let c = cases[id.x];
  let l = normalize(c.toLight.xyz);
  let s = punctualSpecularSource(l, c.toLight.xyz, c.source, normalize(c.normal.xyz),
    normalize(c.view.xyz), c.toLight.w);
  output[id.x] = vec4f(s.l, s.energy);
}`;
  const module = device.createShaderModule({ code });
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

interface Case {
  readonly toLight: readonly [number, number, number];
  readonly alpha: number;
  readonly source: readonly [number, number, number, number];
  readonly normal?: readonly [number, number, number];
  readonly view: readonly [number, number, number];
}

async function run(cases: readonly Case[]): Promise<number[][]> {
  const input = new Float32Array(cases.length * 16);
  cases.forEach((c, i) => {
    input.set([...c.toLight, c.alpha], i * 16);
    input.set(c.source, i * 16 + 4);
    input.set([...(c.normal ?? [0, 1, 0]), 0], i * 16 + 8);
    input.set([...c.view, 0], i * 16 + 12);
  });
  const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
  const caseBuffer = device.createBuffer({ size: input.byteLength, usage });
  device.queue.writeBuffer(caseBuffer, 0, input);
  const size = cases.length * 16;
  const output = device.createBuffer({
    size,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const read = device.createBuffer({
    size,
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
        { binding: 0, resource: { buffer: caseBuffer } },
        { binding: 1, resource: { buffer: output } },
      ],
    }),
  );
  pass.dispatchWorkgroups(cases.length);
  pass.end();
  encoder.copyBufferToBuffer(output, 0, read, 0, size);
  device.queue.submit([encoder.finish()]);
  await read.mapAsync(GPUMapMode.READ);
  const values = Array.from(new Float32Array(read.getMappedRange().slice(0)));
  read.unmap();
  return cases.map((_, i) => values.slice(i * 4, i * 4 + 4));
}

const norm = (v: readonly number[]) => {
  const l = Math.hypot(...v);
  return v.map((x) => x / l);
};
const close = (a: readonly number[], b: readonly number[], eps = 1e-4) =>
  a.every((x, i) => Math.abs(x - (b[i] ?? 0)) < eps);

// The eye looks down 45 degrees at a +Y floor: the mirror ray R leaves along +Y/-Z.
const VIEW = [0, 1, 1] as const;
const R = norm([0, 1, -1]);

it('keeps a point source on the centre direction with unit energy', async () => {
  const [result] = await run([
    { toLight: [1, 2, -3], alpha: 0.04, source: [0, 0, 0, 0], view: VIEW },
  ]);
  expect(close(result ?? [], [...norm([1, 2, -3]), 1])).toBe(true);
});

it('turns the lobe to the mirror ray where R passes through the sphere', async () => {
  // R passes 0.1 m from the centre at distance 4; a 0.3 m sphere contains it.
  const centre = [0.1, 4 * (R[1] ?? 0), 4 * (R[2] ?? 0)] as const;
  const [inside, outside] = await run([
    { toLight: centre, alpha: 0.04, source: [0, 0, 0, 0.3], view: VIEW },
    { toLight: centre, alpha: 0.04, source: [0, 0, 0, 0.05], view: VIEW },
  ]);
  expect(close(inside?.slice(0, 3) ?? [], R, 1e-3), JSON.stringify(inside)).toBe(true);
  // A 0.05 m sphere cannot reach R: the point 0.05 m from the centre toward R.
  const expected = norm([0.05, centre[1], centre[2]]);
  expect(close(outside?.slice(0, 3) ?? [], expected, 1e-3), JSON.stringify(outside)).toBe(true);
});

it('normalizes a sphere by (alpha / alpha prime)^2 and a tube by alpha / alpha prime', async () => {
  const alpha = 0.04;
  const centre = [0, 4 * (R[1] ?? 0), 4 * (R[2] ?? 0)] as const;
  const [sphere, tube, capsule] = await run([
    { toLight: centre, alpha, source: [0, 0, 0, 0.2], view: VIEW },
    { toLight: centre, alpha, source: [0.5, 0, 0, 0], view: VIEW },
    { toLight: centre, alpha, source: [0.5, 0, 0, 0.2], view: VIEW },
  ]);
  // R hits each source, so the representative point lies on R at distance 4.
  const sphereNorm = (alpha / Math.min(1, alpha + 0.2 / (2 * 4))) ** 2;
  const lineNorm = alpha / Math.min(1, alpha + 0.5 / (2 * 4));
  expect(sphere?.[3]).toBeCloseTo(sphereNorm, 5);
  expect(tube?.[3]).toBeCloseTo(lineNorm, 5);
  expect(capsule?.[3]).toBeCloseTo(lineNorm * sphereNorm, 5);
  for (const value of [sphere, tube, capsule]) expect(value?.[3]).toBeLessThan(1);
});

it('slides along a tube to the point nearest the mirror ray, clamped to its ends', async () => {
  // A vertical tube 3 m ahead, offset 0.4 m sideways: R misses it by 0.4 m.
  const centre = [0.4, 3 * (R[1] ?? 0), 3 * (R[2] ?? 0)] as const;
  const [long, short] = await run([
    { toLight: centre, alpha: 0.04, source: [0, 0, 1, 0], view: VIEW },
    { toLight: [0, 1, -4], alpha: 0.04, source: [0, 0.2, 0, 0], view: VIEW },
  ]);
  // The long tube's nearest point to R is its centre (R is perpendicular to x).
  expect(close(long?.slice(0, 3) ?? [], norm(centre), 1e-3), JSON.stringify(long)).toBe(true);
  // R climbs past the short tube's top end, so it clamps there.
  expect(close(short?.slice(0, 3) ?? [], norm([0, 1.2, -4]), 1e-3), JSON.stringify(short)).toBe(
    true,
  );
});

it('keeps clearcoat D_GGX * energy strictly energy-conserving on smooth coats under wide sphere lights', async () => {
  // Regression for R12B clearcoat overexposure: a smooth coat (roughness=0.09, alpha=0.0081)
  // over a rough base (roughness=0.6, alpha=0.36) under a nearby sphere light (sourceRadius=0.30..1.05)
  // must normalize with the coat's own alpha so peak D_GGX(1, ccAlpha) * energy <= 1 / PI.
  const ccAlpha = 0.09 * 0.09;
  const baseAlpha = 0.6 * 0.6;
  const [coatNear, coatWide, baseWide] = await run([
    { toLight: [0, 0.71, 0], alpha: ccAlpha, source: [0, 0, 0, 0.3], view: [0, 0.13, 0.99] },
    { toLight: [0, 0.71, 0], alpha: ccAlpha, source: [0, 0, 0, 1.05], view: [0, 0.13, 0.99] },
    { toLight: [0, 0.71, 0], alpha: baseAlpha, source: [0, 0, 0, 1.05], view: [0, 0.13, 0.99] },
  ]);
  const dPeakCoat = 1 / (Math.PI * ccAlpha * ccAlpha);
  // Karis 2013: peak D_GGX * energy equals 1 / (PI * alpha'^2), bounded by ~1/(PI * (R/(2d))^2).
  expect(dPeakCoat * (coatNear?.[3] ?? 1)).toBeLessThan(3.0);
  expect(dPeakCoat * (coatWide?.[3] ?? 1)).toBeLessThanOrEqual(1 / Math.PI + 1e-3);
  // Reusing base energy on smooth clearcoat used to explode > 1000x over physical bounds.
  expect((baseWide?.[3] ?? 0) / (coatWide?.[3] ?? 1)).toBeGreaterThan(1000);
});
