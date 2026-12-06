import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

// Skylight `groundColor`: the Standard environment's diffuse scale lerps from
// the ground lane (normal down) to the sky tint (normal up), like Three.js
// HemisphereLight. A disabled lane (w = 0) keeps the uniform tint exactly.

const shaderRoot = resolve('packages/shader/src');
const imports = Object.fromEntries(
  [
    'atmosphere-coordinates',
    'atmosphere-table-access',
    'atmosphere-optics',
    'atmosphere-sampling',
    'atmosphere-visibility',
    'cloud',
    'cloud/geometry',
    'cloud/shadow',
    'brdf',
    'material/physical/anisotropy',
    'material/physical/sheen',
    'ibl-sampling',
    'ibl-pmrem',
    'ibl-shared',
    'lighting-attenuation',
    'lighting-directional',
    'lighting-ies-profile',
    'lighting-light-function',
    'lighting-probe',
    'lighting-punctual',
    'lighting-rect-area',
    'lighting-spot-modifiers',
    'lighting-spot-projector',
    'shadow-pcf',
    'standard-gbuffer',
    'standard-lighting',
    'sky-sh-polynomial',
    'cluster-texture-data',
    'standard-cluster',
    'view-atmosphere',
    'common',
  ].map((name) => {
    const source = readFileSync(resolve(shaderRoot, `${name}.wgsl`), 'utf8');
    const path = /^#define_import_path\s+(\S+)/m.exec(source)?.[1];
    if (path === undefined) throw new Error(`${name}.wgsl has no import path`);
    return [path, source];
  }),
);

// Pixel 0: normal +Y, pixel 1: normal -Y, pixel 2: normal +X; the view vector
// equals the normal so the analytic BRDF sees the same angle everywhere.
const SOURCE = `#import forgeax_pbr::standard_lighting::{SkylightUniforms, sampleStandardDiffuseIrradiance, evaluateStandardEnvironment}
#import forgeax_pbr::sky_sh_polynomial::{SkyShPolynomial}
struct Parameters { tint: vec4<f32>, ground: vec4<f32> };
@group(0) @binding(101) var<uniform> parameters: Parameters;
@group(0) @binding(102) var<uniform> skySh: SkyShPolynomial;
@group(0) @binding(103) var prefilter: texture_2d<f32>;
@group(0) @binding(105) var sampleState: sampler;
fn ambient(normal: vec3<f32>) -> vec3<f32> {
  let sky = SkylightUniforms(1.0, parameters.tint.x, parameters.tint.y, parameters.tint.z,
    vec4<f32>(0.0, 0.0, 0.0, 1.0), vec4<f32>(0.0), vec4<f32>(0.0, 0.0, 0.0, 1.0), vec4<f32>(0.0),
    parameters.ground);
  let irradiance = sampleStandardDiffuseIrradiance(sky, normal, vec3<f32>(0.0), skySh);
  let result = evaluateStandardEnvironment(vec3<f32>(0.0), normal, normal, normal, vec3<f32>(1.0),
    vec3<f32>(0.0), 0.0, 1.0, vec3<f32>(0.04), vec4<f32>(0.04, 0.04, 0.04, 1.0), vec3<f32>(1.0),
    sky, sky.ambientIrradiance.xyz, irradiance, prefilter, sampleState);
  return result.diffuse;
}
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  let p = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  return vec4<f32>(p[i], 0.0, 1.0);
}
@fragment fn fs(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> {
  var normals = array<vec3<f32>, 3>(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(0.0, -1.0, 0.0),
    vec3<f32>(1.0, 0.0, 0.0));
  return vec4<f32>(ambient(normals[min(u32(p.x), 2u)]), 1.0);
}`;

const RED = [1, 0, 0, 0];
const CASES = {
  uniform: { tint: RED, ground: [0, 0, 0, 0] },
  green: { tint: RED, ground: [0, 1, 0, 1] },
  same: { tint: RED, ground: [1, 0, 0, 1] },
} as const;

it('Skylight groundColor lerps the diffuse tint by normal.y and is off by default', async () => {
  const compiler = await import(
    /* @vite-ignore */ new URL('../../../shader-compiler/dist/index.mjs', import.meta.url).href
  );
  const compiled = await compiler.compileShader(SOURCE, {
    id: 'skylight-hemisphere',
    imports,
    defines: { STORAGE_BUFFER_AVAILABLE: true, CLUSTER_FORWARD_AVAILABLE: false },
    renderEntries: { vertex: 'vs', fragment: 'fs' },
  });
  if (!compiled.ok) throw compiled.error;
  const adapter = await navigator.gpu.requestAdapter();
  if (adapter === null) throw new Error('Dawn adapter unavailable');
  const device = await adapter.requestDevice();
  const errors: string[] = [];
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  const uniform = device.createBuffer({
    size: 32,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const view = device.createBuffer({ size: 1424, usage: GPUBufferUsage.UNIFORM });
  const skySh = device.createBuffer({
    size: 112,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const white = new Float32Array(28);
  for (const channel of [0, 1, 2]) white[channel * 4 + 3] = 1;
  device.queue.writeBuffer(skySh, 0, white);
  const readback = device.createBuffer({
    size: 256,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  const output = device.createTexture({
    size: [3, 1],
    format: 'rgba32float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });
  const prefilter = device.createTexture({
    size: [1, 1],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture(
    { texture: prefilter },
    new Uint8Array([128, 128, 128, 255]),
    { bytesPerRow: 4, rowsPerImage: 1 },
    [1, 1],
  );
  try {
    const module = device.createShaderModule({ code: compiled.value.wgsl });
    const pipeline = await device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: 'fs', targets: [{ format: 'rgba32float' }] },
    });
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: view } },
        { binding: 101, resource: { buffer: uniform } },
        { binding: 102, resource: { buffer: skySh } },
        { binding: 103, resource: prefilter.createView({ dimension: '2d' }) },
        {
          binding: 105,
          resource: device.createSampler({ minFilter: 'linear', magFilter: 'linear' }),
        },
      ],
    });
    const render = async ({
      tint,
      ground,
    }: {
      tint: readonly number[];
      ground: readonly number[];
    }) => {
      device.queue.writeBuffer(uniform, 0, new Float32Array([...tint, ...ground]));
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [{ view: output.createView(), loadOp: 'clear', storeOp: 'store' }],
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.draw(3);
      pass.end();
      encoder.copyTextureToBuffer(
        { texture: output },
        { buffer: readback, bytesPerRow: 256 },
        [3, 1],
      );
      device.queue.submit([encoder.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      const pixels = new Float32Array(readback.getMappedRange()).slice(0, 12);
      readback.unmap();
      // [up, down, side] RGB
      return [0, 1, 2].map((p) => Array.from(pixels.slice(p * 4, p * 4 + 3)));
    };
    const close = (actual: number[] | undefined, expected: number[], label: string) => {
      expect(actual?.length, label).toBe(3);
      for (let c = 0; c < 3; c++)
        expect(
          Math.abs((actual?.[c] ?? Number.NaN) - (expected[c] ?? Number.NaN)),
          label,
        ).toBeLessThan(1e-5);
    };
    const uniformSky = await render(CASES.uniform);
    const lit = uniformSky[0]?.[0] ?? 0;
    expect(lit, 'red sky lights an upward normal').toBeGreaterThan(0.1);
    // Default (lane off): uniform ambient in every direction.
    for (const [i, rgb] of uniformSky.entries()) close(rgb, [lit, 0, 0], `uniform ${i}`);
    // Red sky, green ground: up keeps the sky, down takes the ground, side is the midpoint.
    const hemisphere = await render(CASES.green);
    close(hemisphere[0], [lit, 0, 0], 'hemisphere up');
    close(hemisphere[1], [0, lit, 0], 'hemisphere down');
    close(hemisphere[2], [lit / 2, lit / 2, 0], 'hemisphere side');
    // An enabled ground equal to the sky reproduces the uniform result.
    const same = await render(CASES.same);
    for (const [i, rgb] of same.entries()) close(rgb, [lit, 0, 0], `same ${i}`);
    expect(errors).toEqual([]);
  } finally {
    prefilter.destroy();
    output.destroy();
    uniform.destroy();
    view.destroy();
    skySh.destroy();
    readback.destroy();
    device.destroy();
  }
});
