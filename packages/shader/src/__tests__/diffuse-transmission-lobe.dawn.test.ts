import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { brdfShaderImports } from './shader-library.fixture';

const source = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

// Real point-light execution of the two thin-surface transmission profiles.
it.each([
  'KHR',
  'foliage',
  'subsurface',
] as const)('%s transmission matches its reference angular response', async (profile) => {
  const compiler = await import(
    /* @vite-ignore */ new URL('../../../shader-compiler/dist/index.mjs', import.meta.url).href
  );
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Dawn diffuse-transmission regression requires a GPU adapter');
  const device = await adapter.requestDevice();
  const bytes = 7 * 16;
  const output = device.createBuffer({
    size: bytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const readback = device.createBuffer({
    size: bytes,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  try {
    const compiled = await compiler.compileShader(
      `
        #import forgeax_pbr::brdf::{prepareDirectSpecularView, setSubsurfaceMaterial, subsurfaceTransmission}
        #import forgeax_pbr::lighting_punctual::{DirectSurface, evalPointLobes}
        @group(0) @binding(0) var<storage, read_write> result: array<vec4<f32>, 7>;
        @compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
          let normal = vec3<f32>(0.0, 1.0, 0.0);
          let viewDir = select(normal, vec3<f32>(0.8, 0.6, 0.0), id.x == 5u);
          let back = id.x < 2u || id.x >= 4u;
          var lightPos = select(vec3<f32>(0.0, 2.0, 0.0), vec3<f32>(0.0, -2.0, 0.0), back);
          if (id.x == 6u) { lightPos = vec3<f32>(2.0, 0.0, 0.0); }
          var transmission = vec3<f32>(0.0);
          if (id.x == 0u || id.x == 3u || id.x >= 5u) { transmission = vec3<f32>(1.0); }
          if (id.x == 4u) { transmission = vec3<f32>(0.2, 0.5, 1.0); }
#ifdef SUBSURFACE_SHADING_MODEL
          let p = select(select(1.0, 0.5, id.x == 1u), 0.0, id.x == 4u);
          let tint = select(vec3f(1.0), vec3f(0.8, 0.4, 0.2), id.x == 5u);
          setSubsurfaceMaterial(tint, p, 1.0, false);
          transmission = vec3f(0.0);
          if (id.x == 5u) {
            result[id.x] = vec4f(subsurfaceTransmission(-1.0, -1.0, 0.0), 1.0);
            return;
          }
          if (id.x == 3u) {
            result[id.x] = vec4f(subsurfaceTransmission(1.0, 1.0, 1.0), 1.0);
            return;
          }
#endif
          let surface = DirectSurface(normal, viewDir, vec3<f32>(0.5), 0.0, 0.25, vec3<f32>(0.04),
            transmission, prepareDirectSpecularView(0.25, 1.0, vec3<f32>(0.04), false), false);
          let value = evalPointLobes(lightPos, vec3<f32>(1.0), 0.0, 2.0, vec4<f32>(0.0), vec3<f32>(0.0), surface);
          result[id.x] = vec4<f32>(value.radiance, 1.0);
        }`,
      {
        id: 'forgeax::diffuse-transmission-lobe-regression',
        defines: {
          DIFFUSE_TRANSMISSION_AVAILABLE: true,
          ...(profile === 'subsurface' ? { SUBSURFACE_SHADING_MODEL: true } : {}),
          ...(profile === 'foliage' ? { TWO_SIDED_FOLIAGE: true } : {}),
        },
        imports: {
          ...brdfShaderImports,
          'forgeax_pbr::lighting_attenuation': source('lighting-attenuation.wgsl'),
          'forgeax_pbr::lighting_ies_profile': source('lighting-ies-profile.wgsl'),
          'forgeax_pbr::lighting_punctual': source('lighting-punctual.wgsl'),
          'forgeax_pbr::lighting_spot_modifiers': source('lighting-spot-modifiers.wgsl'),
          'forgeax_pbr::lighting_light_function': source('lighting-light-function.wgsl'),
          'forgeax_pbr::shadow_pcf': source('shadow-pcf.wgsl'),
          'forgeax_view::common': source('common.wgsl'),
        },
      },
    );
    if (!compiled.ok) throw compiled.error;
    const module = device.createShaderModule({ code: compiled.value.wgsl });
    const compilation = await module.getCompilationInfo();
    expect(
      compilation.messages
        .filter((message) => message.type === 'error')
        .map((message) => message.message),
    ).toEqual([]);
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module, entryPoint: 'main' },
    });
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: output } }],
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(7);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, bytes);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const values = Array.from(new Float32Array(readback.getMappedRange()));
    readback.unmap();
    expect(values.every(Number.isFinite)).toBe(true);
    if (profile === 'subsurface') {
      // Stored golden values for SubsurfaceBxDF with unit AO and incidence.
      // Point positions are two world units away, giving a radiance factor of 1/4.
      expect(values[0]).toBeCloseTo(0.1 / 4, 5);
      expect(values[4]).toBeCloseTo(1.50623239 / 4, 5);
      expect(values[12]).toBeCloseTo(0.26525824, 5);
      expect(values[16]).toBeCloseTo(2.68169011 / 4, 5);
      expect(values[20]).toBeCloseTo(0.08, 5);
      expect(values[21]).toBeCloseTo(0.08 * 0.5 ** (1 / 0.15), 5);
      expect(values[24]).toBeCloseTo(0.051049 / 4, 5);
      return;
    }
    // two-sided foliage BTDF uses wrap=0.5, GGX alpha squared=0.36. The point
    // light is two units away, so every expected radiance includes 1/4.
    const foliage = (nl: number, vl: number) =>
      ((Math.max(0, 0.5 - nl) / 2.25) * 0.36) /
      (4 * Math.PI * (1 - 0.64 * Math.max(0, -vl) ** 2) ** 2);
    const backLit = profile === 'foliage' ? foliage(-1, -1) : 1 / (Math.PI * 4);
    expect(values[20]).toBeCloseTo(profile === 'foliage' ? foliage(-1, -0.6) : backLit, 5);
    expect(values[24]).toBeCloseTo(profile === 'foliage' ? foliage(0, 0) : 0, 5);
    for (const channel of [0, 1, 2]) expect(values[channel]).toBeCloseTo(backLit, 5);
    // Back light, opaque: the reflection lobe contributes nothing.
    for (const channel of [4, 5, 6]) expect(values[channel]).toBe(0);
    // Front light: transmission does not change the reflected response.
    for (const channel of [8, 9, 10]) {
      expect(values[channel]).toBeGreaterThan(0);
      expect(values[channel + 4]).toBeCloseTo(values[channel] ?? Number.NaN, 6);
    }
    // Tinted transmission scales per channel.
    expect(values[16]).toBeCloseTo(0.2 * backLit, 5);
    expect(values[17]).toBeCloseTo(0.5 * backLit, 5);
    expect(values[18]).toBeCloseTo(backLit, 5);
  } finally {
    output.destroy();
    readback.destroy();
    device.destroy();
  }
});
