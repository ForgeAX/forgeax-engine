import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { composeShader } from '../../../shader-compiler/src/naga/index';

const source = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

// Two-Sided Foliage G-buffer data: the full layout keeps the factor beside the
// normal word and the tint in the custom-data word (zero subsurface weight);
// the compact Default GBuffer keeps tint and factor in D under model 6. A
// subsurface profile owns the custom-data word and wins.
it('round-trips diffuse transmission through both Standard G-buffer layouts', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (adapter === null)
    throw new Error('Diffuse-transmission G-buffer test requires a GPU adapter');
  const device = await adapter.requestDevice();
  const bytes = 6 * 16;
  const output = device.createBuffer({
    size: bytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const readback = device.createBuffer({
    size: bytes,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  try {
    const code = await composeShader(
      `
#import forgeax_pbr::gbuffer::{decodeStandardDiffuseTransmission, decodeCompactDiffuseTransmission, standardSubsurfaceActive}
#import forgeax_pbr::gbuffer_output::{encodeStandardGBuffer, encodeCompactStandardGBuffer}
@group(0) @binding(0) var<storage, read_write> result : array<vec4f, 6>;
fn full(transmission : vec4f, subsurface : vec4f) -> vec4f {
  let n = vec3f(0.0, 0.0, 1.0);
  let g = encodeStandardGBuffer(n, n, 0.8, vec3f(0.1, 0.2, 0.05), 0.0, vec4f(0.04, 0.04, 0.04, 1.0),
    1.0, vec3f(0.0), 1.0, 0u, true, 1u, subsurface, false, transmission);
  return decodeStandardDiffuseTransmission(g.normal_roughness.y, g.lighting_context.y);
}
fn compact(transmission : vec4f, customData : u32) -> vec4f {
  // The Standard root selects the model: a profile (5) wins over Two-Sided Foliage (6).
  let model = select(select(1u, 6u, transmission.a > 0.0), 5u, customData != 0u);
  let g = encodeCompactStandardGBuffer(vec3f(0.0, 0.0, 1.0), 0.8, vec3f(0.1, 0.2, 0.05), 0.0, 0.04, 1.0,
    vec3f(0.0), 1.0, vec4u(0u), customData, 0u, model, transmission);
  return decodeCompactDiffuseTransmission(g.b, g.d);
}
@compute @workgroup_size(1) fn main() {
  let leaf = vec4f(0.45, 0.9, 0.16, 0.5);
  result[0] = full(leaf, vec4f(0.0));
  result[1] = compact(leaf, 0u);
  // An opaque surface writes neither payload.
  result[2] = full(vec4f(0.0), vec4f(0.0)) + compact(vec4f(0.0), 0u);
  // An active subsurface profile owns the full custom-data word.
  result[3] = full(leaf, vec4f(6.0, 3.0, 1.5, 1.0));
  // The compact Subsurface Profile model keeps its profile in D.
  result[4] = compact(leaf, 0x80000002u);
  // The full tint word never reads as a subsurface profile.
  let n = vec3f(0.0, 0.0, 1.0);
  let g = encodeStandardGBuffer(n, n, 0.8, vec3f(0.1), 0.0, vec4f(0.04, 0.04, 0.04, 1.0),
    1.0, vec3f(0.0), 1.0, 0u, true, 1u, vec4f(0.0), false, leaf);
  result[5] = vec4f(select(0.0, 1.0, standardSubsurfaceActive(g.lighting_context.y)),
    f32(g.normal_roughness.y >> 24u), f32((g.normal_roughness.y >> 16u) & 3u), 0.0);
}`,
      {
        'forgeax_pbr::gbuffer': source('standard-gbuffer.wgsl'),
        'forgeax_pbr::gbuffer_output': source('standard-gbuffer-output.wgsl'),
      },
      {},
    );
    const module = device.createShaderModule({ code });
    expect((await module.getCompilationInfo()).messages.filter((m) => m.type === 'error')).toEqual(
      [],
    );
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
    pass.dispatchWorkgroups(1);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, bytes);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const values = Array.from(new Float32Array(readback.getMappedRange()));
    const row = (index: number) => values.slice(index * 4, index * 4 + 4);
    // Square-root UNORM8 tint codes and a linear UNORM8 factor.
    for (const decoded of [row(0), row(1)]) {
      for (const [channel, expected] of [0.45, 0.9, 0.16, 0.5].entries())
        expect(Math.abs((decoded[channel] ?? NaN) - expected)).toBeLessThan(0.008);
    }
    expect(row(2)).toEqual([0, 0, 0, 0]);
    expect(row(3)).toEqual([0, 0, 0, 0]);
    expect(row(4)).toEqual([0, 0, 0, 0]);
    // Not a subsurface profile; factor byte 128; classified + back-face diffuse bits.
    expect(row(5)).toEqual([0, 128, 3, 0]);
    readback.unmap();
  } finally {
    output.destroy();
    readback.destroy();
    device.destroy();
  }
});
