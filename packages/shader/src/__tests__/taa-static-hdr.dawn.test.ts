import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('retains an exact stationary history sample next to a bright HDR row', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Dawn adapter required');
  const device = await adapter.requestDevice();
  try {
    // The alpine sun has a dark-to-bright transition between rows 416 and 417.
    // Keep the actual 720p vertical lattice. Uniform rows need only one readback block.
    const width = 32;
    const height = 720;
    const size = { width, height };
    const source = readFileSync(new URL('../taa-resolve.wgsl', import.meta.url), 'utf8').replace(
      /^#define_import_path.*$/m,
      '',
    );
    const module = device.createShaderModule({ code: source });
    const formats = ['rgba16float', 'rgba16float', 'r16float', 'rgba16float'] as const;
    const pipeline = await device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module, entryPoint: 'vs_main' },
      fragment: { module, entryPoint: 'fs_main', targets: formats.map((format) => ({ format })) },
    });
    const input = (format: GPUTextureFormat, data: Uint8Array | Uint16Array) => {
      const texture = device.createTexture({
        size,
        format,
        usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
      });
      device.queue.writeTexture({ texture }, data, { bytesPerRow: data.byteLength / height }, size);
      return texture.createView();
    };
    const radiance = (base: number, peak: number) => {
      const values = new Uint16Array(width * height * 4).fill(base);
      for (let row = 1; row < height; row += 4)
        values.fill(peak, row * width * 4, (row + 1) * width * 4);
      for (let i = 3; i < values.length; i += 4) values[i] = 0x3c00;
      return input('rgba16float', values);
    };
    // Current light 1 / 32768 and history 0.5 / 16384 coincide after a 2x
    // exposure change. Zero motion makes the correct result independent of
    // history weight. All stationary samples have an exact half-float answer.
    const current = radiance(0x3c00, 0x7800);
    const history = radiance(0x3800, 0x7400);
    const metadata = input('rgba16float', new Uint16Array(width * height * 4));
    // One pixel on the dark row moves 720 / 1024 px. It must pull light from
    // the preceding row. Ignoring motion or rejecting all history fails here.
    const moving = 2 * width;
    // An exact 45-pixel move also lands on a texel center. It must use the
    // reprojected coordinate (bright row 1), even on the single-tap path.
    const integerMotion = 46 * width;
    const velocity = new Uint16Array(width * height * 4);
    velocity[moving * 4 + 1] = 0x1400; // +2^-10 in normalized Y
    velocity[integerMotion * 4 + 1] = 0x2c00; // +2^-4 in normalized Y
    const currentTemporal = input('rgba16float', velocity);
    const age = input('r16float', new Uint16Array(width * height).fill(0x3804)); // 128/255
    const params = device.createBuffer({
      size: 48,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const words = new Uint32Array(12);
    words[2] = 1;
    words[3] = 416;
    new Float32Array(words.buffer)[10] = 2;
    device.queue.writeBuffer(params, 0, words);
    const bindings = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(1),
      entries: [
        { binding: 0, resource: current },
        { binding: 2, resource: history },
        {
          binding: 3,
          resource: device.createSampler({ magFilter: 'linear', minFilter: 'linear' }),
        },
        { binding: 4, resource: metadata },
        { binding: 5, resource: device.createSampler() },
        { binding: 8, resource: { buffer: params } },
        { binding: 9, resource: age },
        { binding: 11, resource: currentTemporal },
        ...[10, 12, 13].map((binding) => ({ binding, resource: metadata })),
      ],
    });
    const outputs = formats.map((format) =>
      device.createTexture({
        size,
        format,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      }),
    );
    const result = outputs[0];
    if (!result) throw new Error('Missing TAA output');
    const readback = device.createBuffer({
      size: width * height * 8,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: outputs.map((o) => ({
        view: o.createView(),
        loadOp: 'clear',
        storeOp: 'store',
        clearValue: [0, 0, 0, 0],
      })),
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(
      0,
      device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [] }),
    );
    pass.setBindGroup(1, bindings);
    pass.draw(3);
    pass.end();
    encoder.copyTextureToBuffer(
      { texture: result },
      { buffer: readback, bytesPerRow: width * 8 },
      size,
    );
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const pixels = new Uint16Array(readback.getMappedRange());
    let worst = 0;
    for (let i = 0; i < width * height; i++) {
      if (i === moving || i === integerMotion) continue;
      const reference = Math.floor(i / width) % 4 === 1 ? 0x7800 : 0x3c00;
      for (let c = 0; c < 3; c++)
        worst = Math.max(worst, Math.abs((pixels[i * 4 + c] ?? 0) - reference));
    }
    const movingRed = pixels[moving * 4] ?? 0;
    const integerMotionRed = pixels[integerMotion * 4] ?? 0;
    readback.unmap();
    // Allow a single ULP for the final stochastic half conversion.
    expect(worst).toBeLessThanOrEqual(1);
    expect(movingRed).toBeGreaterThan(0x3c00);
    expect(integerMotionRed).toBeGreaterThan(0x3c00);
  } finally {
    device.destroy();
  }
});
