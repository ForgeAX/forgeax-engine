import { expect, it } from 'vitest';
import { APPROXIMATE_DIRECT_DFG_WGSL } from '../embedded-wgsl.js';
import { DFG_EDGE, UNIFORM_DFG_BINDINGS, UNIFORM_DFG_LOOKUP } from '../kernel/forward-dfg.js';
import { bakeForwardDfgLut } from '../kernel-frame/forward-dfg-lut.js';

it('matches the analytic DFG and energy at boundaries and between texels', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Forward DFG requires a Dawn adapter');
  const device = await adapter.requestDevice();
  try {
    const n = DFG_EDGE;
    const texels = bakeForwardDfgLut();
    device.pushErrorScope('validation');
    const lut = device.createTexture({
      size: [n, n],
      format: 'rg16float',
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
    });
    device.queue.writeTexture({ texture: lut }, new Uint8Array(texels), { bytesPerRow: n * 4 }, [
      n,
      n,
    ]);
    const sampler = device.createSampler({ minFilter: 'linear', magFilter: 'linear' });
    const module = device.createShaderModule({
      code: `
${APPROXIMATE_DIRECT_DFG_WGSL}
${UNIFORM_DFG_BINDINGS}
@group(0) @binding(0) var<storage, read_write> error: array<vec2f>;
// Expose the exact energy sent to compensation.
fn pbr_comp_from_energy(_f0:vec3f, energy:f32) -> f32 { return energy; }
@compute @workgroup_size(64)
fn check(@builtin(global_invocation_id) id: vec3u) {
  let xy=vec2f(f32(id.x%256u),f32((id.x/256u)%256u));
  let p=xy/255.0;
  // Boundary grid plus half-texel offsets in log space.
  let q=(xy+0.5)/255.0;
  let rnv=select(vec2f(0.045+0.955*p.x,0.0001+0.9999*p.y*p.y),min(vec2f(1.0),pow(vec2f(0.045,0.0001),1.0-q)),id.x>=65536u);
  let roughness=rnv.x;
  let ndotv=rnv.y;
  let exact=approximateDirectDfg(roughness,ndotv);
  let f0=vec3f(0.04);
  ${UNIFORM_DFG_LOOKUP}
  let delta=abs(fb_ibl_dfg-exact);
  error[id.x]=vec2f(max(delta.x,delta.y),abs(fb_ms_comp-(exact.x+exact.y)));
}`,
    });
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module, entryPoint: 'check' },
    });
    const count = 2 * 65536;
    const size = count * 8;
    const out = device.createBuffer({
      size,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    const readback = device.createBuffer({
      size,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: out } },
        { binding: 16, resource: lut.createView() },
        { binding: 17, resource: sampler },
      ],
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(count / 64);
    pass.end();
    encoder.copyBufferToBuffer(out, 0, readback, 0, size);
    device.queue.submit([encoder.finish()]);
    expect(await device.popErrorScope()).toBeNull();
    await readback.mapAsync(GPUMapMode.READ);
    const delta = new Float32Array(readback.getMappedRange());
    let coefficient = 0,
      energy = 0;
    for (let i = 0; i < count; i++) {
      coefficient = Math.max(coefficient, delta[i * 2] as number);
      energy = Math.max(energy, delta[i * 2 + 1] as number);
    }
    readback.unmap();
    expect(coefficient).toBeLessThan(0.0015);
    expect(energy).toBeLessThan(0.0015);
  } finally {
    device.destroy();
  }
});
