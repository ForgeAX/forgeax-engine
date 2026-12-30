import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { preprocessWgslDefines } from '../wgsl-slice-helpers.js';

async function runCompute(
  wgsl: string,
  floats: number,
  setup?: (device: GPUDevice, bindEntries: GPUBindGroupEntry[]) => (() => void) | undefined,
): Promise<Float32Array> {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('GPU verification requires a Dawn adapter');
  const device = await adapter.requestDevice();
  const outBuf = device.createBuffer({
    size: floats * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const stage = device.createBuffer({
    size: floats * 4,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  const extraEntries: GPUBindGroupEntry[] = [];
  const cleanup = setup?.(device, extraEntries);
  try {
    device.pushErrorScope('validation');
    const module = device.createShaderModule({ code: wgsl });
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module, entryPoint: 'main' },
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: outBuf } }, ...extraEntries],
      }),
    );
    pass.dispatchWorkgroups(1);
    pass.end();
    encoder.copyBufferToBuffer(outBuf, 0, stage, 0, floats * 4);
    device.queue.submit([encoder.finish()]);
    await stage.mapAsync(GPUMapMode.READ);
    expect(await device.popErrorScope()).toBeNull();
    const copy = new Float32Array(stage.getMappedRange()).slice();
    stage.unmap();
    return copy;
  } finally {
    cleanup?.();
    outBuf.destroy();
    stage.destroy();
    device.destroy();
  }
}

function encodeRgba8(v: number): number {
  return Math.round(Math.max(0, Math.min(1, v)) * 255);
}

it.each([
  'rgba16float',
  'rgba8unorm',
] as const)('squares filtered sqrt-encoded transmittance LUT values for %s', async (format) => {
  const opticsSrc = readFileSync(new URL('../atmosphere-optics.wgsl', import.meta.url), 'utf8');
  const accessSrc = readFileSync(
    new URL('../atmosphere-table-access.wgsl', import.meta.url),
    'utf8',
  );
  const kernelSrc = readFileSync(
    new URL('../atmosphere-table-kernels.wgsl', import.meta.url),
    'utf8',
  );
  // Extract the exact production encode and decode lines from WGSL sources.
  expect(kernelSrc).toContain('return vec4f(sqrt(max(exp(-opticalDepth), vec3f(0.0))), 0.0);');
  const sampleBody = accessSrc.slice(
    accessSrc.indexOf('fn atmosphere_table_dimensions(lut: texture_2d<f32>'),
    accessSrc.indexOf('#else'),
  );
  const solarFn = opticsSrc.slice(
    opticsSrc.indexOf('fn atmosphere_solar_transmittance('),
    opticsSrc.indexOf('// Directional-light ground reference'),
  );
  const helpers = preprocessWgslDefines(
    opticsSrc.slice(
      opticsSrc.indexOf('struct AtmosphereOpticalSample'),
      opticsSrc.indexOf('fn atmosphere_multi_source('),
    ),
    new Set(['STORAGE_BUFFER_AVAILABLE']),
  );
  const commonStub = `
struct AtmosphereMedium {
  originRadius: vec4<f32>,
  rayleigh: vec4<f32>,
  mie: vec4<f32>,
  absorption: vec4<f32>,
  ground: vec4<f32>,
  geometry: vec4<f32>,
};
`;
  const wgsl = `
${commonStub}
${sampleBody}
${helpers}
@group(0) @binding(0) var<storage, read_write> out: array<f32>;
@group(0) @binding(1) var lut: texture_2d<f32>;
@group(0) @binding(2) var filtering: sampler;
@compute @workgroup_size(1) fn main() {
  // Endpoints T = 0.01 and T = 0.81 encoded with sqrt => 0.1 and 0.9.
  // Midpoint interpolation in sqrt domain gives 0.5, squared => 0.25 (linear midpoint would be 0.41).
  let e0 = atmosphere_table_sample(lut, filtering, vec2<f32>(0.25, 0.5), 0u);
  let e1 = atmosphere_table_sample(lut, filtering, vec2<f32>(0.75, 0.5), 0u);
  let mid = atmosphere_table_sample(lut, filtering, vec2<f32>(0.5, 0.5), 0u);
  let d0 = e0 * e0;
  let d1 = e1 * e1;
  let dMid = mid * mid;
  out[0] = d0.r;
  out[1] = d1.r;
  out[2] = dMid.r;
  out[3] = d0.g;
  out[4] = d1.g;
  out[5] = dMid.g;
  // Also validate solar transmittance decodes via square on a zenith ray.
  let m = AtmosphereMedium(
    vec4f(0.0, 0.0, 0.0, 6360.0),
    vec4f(0.0, 0.0, 0.0, 8.0),
    vec4f(0.0, 0.0, 1.2, 0.8),
    vec4f(0.0, 0.0, 0.0, 25.0),
    vec4f(0.4, 0.4, 0.4, 15.0),
    vec4f(60.0, 1.0, 0.1, 1.0),
  );
  let solar = atmosphere_solar_transmittance(m, vec3f(0.0, 6360.0, 0.0), vec3f(0.0, 1.0, 0.0), lut, filtering);
  out[6] = solar.r;
  out[7] = solar.g;
}
`;
  expect(solarFn).toContain('return encoded*encoded;');
  // Verify texel write & read end-to-end on real GPU texture format.
  const results = await runCompute(wgsl, 8, (device, entries) => {
    const tex = device.createTexture({
      size: [2, 1],
      format,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const sampler = device.createSampler({
      minFilter: 'linear',
      magFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    });
    // Texel 0: R=sqrt(0.01)=0.1, G=sqrt(0.0)=0.0; Texel 1: R=sqrt(0.81)=0.9, G=sqrt(0.25)=0.5
    if (format === 'rgba8unorm') {
      const px = new Uint8Array([
        encodeRgba8(Math.sqrt(0.01)),
        encodeRgba8(Math.sqrt(0.0)),
        encodeRgba8(1.0),
        255,
        encodeRgba8(Math.sqrt(0.81)),
        encodeRgba8(Math.sqrt(0.25)),
        encodeRgba8(1.0),
        255,
      ]);
      device.queue.writeTexture({ texture: tex }, px, { bytesPerRow: 8 }, [2, 1]);
    } else {
      // Float16 bits for 0.1, 0.0, 1.0, 1.0 and 0.9, 0.5, 1.0, 1.0
      const f16 = (v: number): number => {
        const f32 = new Float32Array([v]);
        const u32 = new Uint32Array(f32.buffer)[0] ?? 0;
        const sign = (u32 >>> 16) & 0x8000;
        const exp = ((u32 >>> 23) & 0xff) - 127 + 15;
        let mant = u32 & 0x7fffff;
        if (exp <= 0) return sign;
        if (exp >= 31) return sign | 0x7c00;
        mant = Math.round(mant / 8192);
        return sign | (exp << 10) | mant;
      };
      const px = new Uint16Array([
        f16(Math.sqrt(0.01)),
        f16(0),
        f16(1),
        f16(1),
        f16(Math.sqrt(0.81)),
        f16(0.5),
        f16(1),
        f16(1),
      ]);
      device.queue.writeTexture({ texture: tex }, px, { bytesPerRow: 16 }, [2, 1]);
    }
    entries.push({ binding: 1, resource: tex.createView() }, { binding: 2, resource: sampler });
    return () => {
      tex.destroy();
    };
  });
  const tol = format === 'rgba8unorm' ? 0.01 : 0.002;
  expect(results[0]).toBeCloseTo(0.01, format === 'rgba8unorm' ? 2 : 3);
  expect(results[1]).toBeCloseTo(0.81, format === 'rgba8unorm' ? 2 : 3);
  // Square-root midpoint = 0.25 (NOT linear 0.41!).
  expect(Math.abs((results[2] ?? 0) - 0.25)).toBeLessThan(tol);
  expect(Math.abs((results[2] ?? 0) - 0.41)).toBeGreaterThan(0.14);
  expect(results[3]).toBeCloseTo(0.0, 4);
  expect(results[4]).toBeCloseTo(0.25, format === 'rgba8unorm' ? 2 : 3);
  expect(Math.abs((results[5] ?? 0) - 0.0625)).toBeLessThan(tol);
  // Zenith ray uv.x = 0 -> texel 0.
  expect(results[6]).toBeCloseTo(0.01, format === 'rgba8unorm' ? 2 : 3);
  expect(results[7]).toBeCloseTo(0.0, 4);
});

it('evaluates RGB directionalInscatteringLuminance and removes sky-only cloud AP factor', async () => {
  const fogSrc = readFileSync(new URL('../fog.wgsl', import.meta.url), 'utf8');
  const lightsStruct = fogSrc.slice(
    fogSrc.indexOf('struct HeightFogLights'),
    fogSrc.indexOf('fn height_fog_integrate('),
  );
  const wgsl = `
${lightsStruct}
@group(0) @binding(0) var<storage, read_write> out: array<f32>;
@compute @workgroup_size(1) fn main() {
  let ray = vec3f(0.0, 0.0, 1.0);
  // Case 0: RGB directional color with zero sky contribution (h = 0), past start distance.
  let l0 = HeightFogLights(
    vec4f(0.0, 0.0, 1.0, 1.0),
    vec4f(0.0, 0.0, 0.0, 0.0),
    vec4f(0.0, 0.0, 1.0, 4.0),
    vec4f(0.0, 0.0, 0.0, 20.0),
    vec4f(0.2, 0.6, 1.0, 0.0),
  );
  let r0 = height_fog_directional(l0, ray, 0.05, 60.0);
  out[0] = r0.r; out[1] = r0.g; out[2] = r0.b;
  // Case 1: before directional start distance -> zero.
  let r1 = height_fog_directional(l0, ray, 0.05, 15.0);
  out[3] = r1.r; out[4] = r1.g; out[5] = r1.b;
  // Case 2: orthogonal ray with tiny exponent 1e-6 -> exact zero, no NaN.
  let lTiny = HeightFogLights(
    vec4f(0.0, 0.0, 1.0, 1.0),
    vec4f(1.0, 1.0, 1.0, 1.0),
    vec4f(0.0, 0.0, 1.0, 0.0),
    vec4f(0.0, 0.0, 0.0, 0.0),
    vec4f(1.0, 0.5, 0.25, 0.0),
  );
  let r2 = height_fog_directional(lTiny, vec3f(1.0, 0.0, 0.0), 0.05, 60.0);
  out[6] = r2.r; out[7] = r2.g; out[8] = r2.b;
  // Case 3: exponent > 1000 clamps to 1000.
  let lHi = HeightFogLights(
    vec4f(0.0, 0.0, 1.0, 1.0),
    vec4f(0.0, 0.0, 0.0, 0.0),
    vec4f(0.0, 0.0, 1.0, 5000.0),
    vec4f(0.0, 0.0, 0.0, 0.0),
    vec4f(1.0, 1.0, 1.0, 0.0),
  );
  let r3 = height_fog_directional(lHi, normalize(vec3f(0.05, 0.0, 1.0)), 0.05, 60.0);
  out[9] = r3.r;
}
`;
  const data = await runCompute(wgsl, 10);
  const weight = 1 - Math.exp(-0.05 * (60 - 20));
  expect(data[0]).toBeCloseTo(0.2 * weight, 5);
  expect(data[1]).toBeCloseTo(0.6 * weight, 5);
  expect(data[2]).toBeCloseTo(1.0 * weight, 5);
  expect(data[3]).toBe(0);
  expect(data[4]).toBe(0);
  expect(data[5]).toBe(0);
  expect(data[6]).toBe(0);
  expect(data[7]).toBe(0);
  expect(data[8]).toBe(0);
  expect(Number.isNaN(data[6] ?? NaN)).toBe(false);
  const mu = 1.0 / Math.hypot(0.05, 0, 1.0);
  expect(data[9]).toBeCloseTo(mu ** 1000 * (1 - Math.exp(-0.05 * 60)), 5);
  expect(data[9]).toBeGreaterThan(mu ** 5000 * (1 - Math.exp(-0.05 * 60)) * 20);

  const cloudAerial = readFileSync(new URL('../cloud/aerial.wgsl', import.meta.url), 'utf8');
  expect(cloudAerial).not.toContain('cloud_light.skyFactor');
  expect(cloudAerial).toContain('AtmosphereIncident(sun.direction.xyz,sun.outer.rgb)');
  expect(cloudAerial).toContain('AtmosphereIncident(second.direction.xyz,second.outer.rgb)');
});
