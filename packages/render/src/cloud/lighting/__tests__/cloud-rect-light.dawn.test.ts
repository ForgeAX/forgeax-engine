/// <reference types="@webgpu/types" />
import { expect, it } from 'vitest';
import { cloudVolumeWgsl } from '../../kernel-wgsl';
import { volumeGrid } from './cloud-grid.fixture';

it('integrates finite rect emitters in the cloud light grid, including grazing edges', async () => {
  // Emitted radiance times scattering intensity cancels the isotropic phase.
  const rect = {
    id: 1,
    kind: 'rect',
    position: [0, 6000, -100],
    direction: [1, 0, 0],
    range: 1,
    rectHalfHeight: [0, 1, 0, 1],
    color: [1, 0, 0],
    intensity: 8 * Math.PI,
    volumetricScatteringIntensity: 0.5,
  } as const;
  const { table, bytes, uniforms, layer, pipeline, inspection } = volumeGrid(
    [
      rect,
      { ...rect, id: 2, range: 0.5, rectHalfHeight: [0, 1, 0, 1.5], color: [0, 1, 0] },
      { ...rect, id: 3, range: 0, color: [0, 0, 1] },
      { ...rect, id: 4, rectHalfHeight: [0, 1, 0, 0], color: [0, 0, 1] },
    ],
    true,
  );
  expect(inspection).toMatchObject({ localLightGrid: 'clustered', localLightCount: 4 });
  const code =
    cloudVolumeWgsl(layer.material, 'main', false, pipeline) +
    `
@group(0) @binding(30) var<storage,read_write> result:array<vec4f>;
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id:vec3u) {
  let offsets = array(vec3f(0,0,1), vec3f(1.5,-0.5,2), vec3f(0,-1,1.0/1024.0),
                      vec3f(0,0,-1), vec3f(-0.5,0,0), vec3f(1,1,0), vec3f(0));
  let ray = vec3f(0,0,-1);
  let point = cloud_volume_context(vec3f(0,6000,-100) + offsets[id.x], ray, 0.0);
  result[id.x] = vec4f(cloud_local_lighting(point,ray,vec3f(0.7,0.5,0.6))[0], 1.0);
}`;
  // RectLight.ush:107-157, independent double-precision sum of four weighted
  // edge cross products. Red is a square, green is 1x3, blue has zero area.
  const expected = [
    [1.746446074, 1.268716538],
    [0.451994772, 0.30520952],
    [1.582408146, 3.060452902],
    [0, 0],
    [3.099430904, 1.547845164],
    [0, 0.037841313],
    [0, 0],
  ] as const;
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Dawn adapter unavailable');
  if (process.env.FORGEAX_CLOUD_REQUIRE_HARDWARE === '1')
    expect(adapter.info.isFallbackAdapter).toBe(false);
  const device = await adapter.requestDevice();
  try {
    const compute = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module: device.createShaderModule({ code }), entryPoint: 'main' },
    });
    const extent = [table.width, table.height];
    const grid = device.createTexture({
      size: extent,
      format: 'rgba32uint',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture(
      { texture: grid },
      bytes.slice(),
      { bytesPerRow: table.width * 16 },
      extent,
    );
    const frame = new Float32Array(124);
    frame.set([0, -6360000, 0, 6360000, 5000, 10000, 350000, 50000], 52);
    uniforms.set(0, frame);
    uniforms.set(32, new Float32Array(4)); // vacuum
    const entries = [0, 10, 16, 32].map((binding) => {
      const data = uniforms.get(binding) as Float32Array;
      const buffer = device.createBuffer({
        size: data.byteLength,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      device.queue.writeBuffer(buffer, 0, data.slice());
      return { binding, resource: { buffer } };
    });
    const size = expected.length * 16;
    const output = device.createBuffer({
      size,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    const stage = device.createBuffer({
      size,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(compute);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: compute.getBindGroupLayout(0),
        entries: [
          ...entries,
          { binding: 23, resource: grid.createView() },
          { binding: 30, resource: { buffer: output } },
        ],
      }),
    );
    pass.dispatchWorkgroups(expected.length);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, stage, 0, size);
    device.queue.submit([encoder.finish()]);
    await stage.mapAsync(GPUMapMode.READ);
    const actual = new Float32Array(stage.getMappedRange()).slice();
    stage.unmap();
    if (process.env.FORGEAX_CLOUD_REQUIRE_HARDWARE === '1') {
      const { device, vendor, isFallbackAdapter } = adapter.info;
      process.stdout.write(
        `cloud-rect-readback ${JSON.stringify({ device, vendor, isFallbackAdapter, observed: Array.from(actual) })}\n`,
      );
    }
    for (const [i, row] of expected.entries()) {
      for (const [channel, value] of [...row, 0, 1].entries()) {
        const check = expect(actual[i * 4 + channel], `sample ${i}, channel ${channel}`);
        if (value === 0) check.toBe(0);
        else check.toBeCloseTo(value, 5);
      }
    }
  } finally {
    device.destroy();
  }
}, 30000);
