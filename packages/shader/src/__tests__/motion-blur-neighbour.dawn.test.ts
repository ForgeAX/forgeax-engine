import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { composeShader } from '../../../shader-compiler/src/naga/index';

it('retains two perpendicular one-pixel movers beside a static receiver and rejects an occluded mover', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Motion blur neighbourhood requires a GPU adapter');
  const device = await adapter.requestDevice();
  try {
    const source = (name: string) =>
      readFileSync(new URL(`../${name}.wgsl`, import.meta.url), 'utf8');
    const code = await composeShader(
      source('motion-blur') +
        `
@group(0) @binding(0) var<storage,read_write> results: array<vec4f>;
@compute @workgroup_size(1) fn probe(@builtin(global_invocation_id) id: vec3u) {
  let p = vec2i(4 + 8 * i32(id.x), 4);
  let size = vec2i(textureDimensions(sceneTemporal));
  let candidate = selectNeighbourMotion(temporalAt(p,size,size),p,size,size,1.0,1.0,32.0);
  results[id.x] = vec4f(candidate.primary, candidate.secondary);
}`,
      {
        'forgeax_view::common': source('common'),
        forgeax_scene_temporal: source('scene-temporal'),
      },
      {
        STORAGE_BUFFER_AVAILABLE: false,
        PER_INSTANCE_REGION: false,
        EXTENDED_LIGHTING_AVAILABLE: false,
      },
    );
    const module = device.createShaderModule({ code });
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module, entryPoint: 'probe' },
    });
    const width = 32,
      height = 16;
    const data = new Uint16Array(width * height * 4);
    const set = (x: number, y: number, vx: number, vy: number, depth: number) =>
      data.set([vx, vy, depth, 0], 4 * (y * width + x));
    // Half-float motion of 1/4 in X and 1/4 in Y gives 8 and 4 pixels.
    set(5, 4, 0x3400, 0, 0);
    set(4, 5, 0, 0x3400, 0);
    set(13, 4, 0x3400, 0, 0x3c00);
    const texture = device.createTexture({
      size: [width, height],
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture({ texture }, data, { bytesPerRow: width * 8 }, [width, height]);
    const output = device.createBuffer({
      size: 32,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    const readback = device.createBuffer({
      size: 32,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: output } }],
      }),
    );
    pass.setBindGroup(
      1,
      device.createBindGroup({
        layout: pipeline.getBindGroupLayout(1),
        entries: [{ binding: 3, resource: texture.createView() }],
      }),
    );
    pass.dispatchWorkgroups(2);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, 32);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    expect(Array.from(new Float32Array(readback.getMappedRange()))).toEqual([
      8, 0, 0, 4, 0, 0, 0, 0,
    ]);
    readback.unmap();
  } finally {
    device.destroy();
  }
});
