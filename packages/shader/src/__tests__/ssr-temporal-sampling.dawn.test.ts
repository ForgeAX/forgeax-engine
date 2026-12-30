import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const BLOCK = 16;
const PHASES = 64;

/**
 * Still-camera SSR under TAA/TemporalUpscaler averages each pixel's march step offsets over
 * consecutive temporal phases. Every pixel's temporal mean must be the same: a
 * pixel-dependent bias is a fixed checker grain the resolvers keep, which the
 * former 8-phase interleaved-gradient cycle produced on semi-rough receivers.
 */
it('gives every pixel the same temporal mean of SSR step offsets', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('SSR sampling requires a Dawn adapter');
  const device = await adapter.requestDevice();
  const bytes = BLOCK * BLOCK * 16;
  const output = device.createBuffer({
    size: bytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const readback = device.createBuffer({
    size: bytes,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  const shader = (name: string) =>
    readFileSync(new URL(`../${name}.wgsl`, import.meta.url), 'utf8').replace(/^#.*$/gm, '');
  const common = shader('common');
  const viewType = common.slice(
    common.indexOf('struct AtmosphereMedium'),
    common.indexOf('// Direct Mesh draws'),
  );
  // Production declarations; the probe sweeps a 16x16 pixel block over 64
  // consecutive phases of a temporal view.
  const module = device.createShaderModule({
    code: `${viewType}
${shader('depth-pyramid-sample')}
${shader('ssr-ray')}
@group(0) @binding(0) var<storage, read_write> output: array<vec4f>;
@compute @workgroup_size(${BLOCK}, ${BLOCK}) fn probe(@builtin(local_invocation_id) id: vec3u) {
  let pixel = vec2f(id.xy + vec2u(37u, 101u));
  var sum = 0.0;
  var lowest = 1.0;
  var highest = -1.0;
  for (var phase = 1u; phase <= ${PHASES}u; phase++) {
    let offset = ssrStepOffset(pixel, f32(phase));
    sum += offset;
    lowest = min(lowest, offset);
    highest = max(highest, offset);
  }
  output[id.y * ${BLOCK}u + id.x] = vec4f(sum / ${PHASES}.0, lowest, highest, 0.0);
}`,
  });
  try {
    expect(
      (await module.getCompilationInfo()).messages.filter(({ type }) => type === 'error'),
    ).toEqual([]);
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module, entryPoint: 'probe' },
    });
    const bind = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: output } }],
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bind);
    pass.dispatchWorkgroups(1);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, bytes);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const values = new Float32Array(readback.getMappedRange().slice(0));
    readback.unmap();
    let bias = 0;
    let span = 1;
    for (let i = 0; i < BLOCK * BLOCK; i++) {
      bias = Math.max(bias, Math.abs(values[i * 4] ?? 0));
      span = Math.min(span, (values[i * 4 + 2] ?? 0) - (values[i * 4 + 1] ?? 0));
    }
    // Offsets lie in [-0.5, 0.5); every pixel sweeps that range with mean 0.
    expect(span).toBeGreaterThan(0.9);
    expect(bias).toBeLessThan(0.02);
  } finally {
    device.destroy();
  }
});
