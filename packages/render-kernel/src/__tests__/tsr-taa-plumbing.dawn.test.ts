import {
  SCENE_VELOCITY_RECONSTRUCTION_WGSL,
  SCENE_VELOCITY_WRITER_WGSL,
  TSR_OPAQUE_WGSL,
} from '@forgeax/engine-shader';
import { describe, expect, it } from 'vitest';
import { createTsrKernelFeature } from '../pipeline/features/tsr-feature.js';

describe('TSR & TAA GPU regression gates (A2, A3, A7)', () => {
  it('sanitizes IEEE NaN in tsrLinearToGcs on real Dawn GPU (A3)', async () => {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error('Requires Dawn GPU adapter');
    const device = await adapter.requestDevice();

    const sceneTex = device.createTexture({
      size: [4, 4],
      format: 'rgba32float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const outTex = device.createTexture({
      size: [4, 4],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    const paramsBuf = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const readback = device.createBuffer({
      size: 256 * 4,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });

    // Inject IEEE NaN, -Infinity, +Infinity, and valid HDR 1.0 across the 4 pixels of row 0.
    const row = new Float32Array(4 * 4 * 4);
    row.set([Number.NaN, Number.NaN, Number.NaN, 1], 0);
    row.set([Number.NEGATIVE_INFINITY, -5, Number.NaN, 1], 4);
    row.set([Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, 1], 8);
    row.set([1.0, 1.0, 1.0, 1.0], 12);
    device.queue.writeTexture({ texture: sceneTex }, row, { bytesPerRow: 4 * 16 }, [4, 4]);
    device.queue.writeBuffer(paramsBuf, 0, new Float32Array([1.0, 0, 0, 0]));

    // Exercise TSR_OPAQUE_WGSL -> tsrFlickerLuma -> tsrLinearToGcs on real Dawn GPU.
    const mod = device.createShaderModule({ code: TSR_OPAQUE_WGSL });
    const pipe = device.createComputePipeline({
      layout: 'auto',
      compute: { module: mod, entryPoint: 'tsr_measure_opaque' },
    });
    const bg = device.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: sceneTex.createView() },
        { binding: 1, resource: outTex.createView() },
        { binding: 2, resource: { buffer: paramsBuf } },
      ],
    });
    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(pipe);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(1, 1, 1);
    pass.end();
    enc.copyTextureToBuffer({ texture: outTex }, { buffer: readback, bytesPerRow: 256 }, [4, 4]);
    device.queue.submit([enc.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const px = new Uint8Array(readback.getMappedRange());
    // Pixel 0 (NaN) -> sanitized to 0
    expect(px[0]).toBe(0);
    // Pixel 1 (-Inf / negative / NaN) -> sanitized to 0
    expect(px[4]).toBe(0);
    // Pixel 2 (+Inf) -> clamped to TSR_MAX_HALF -> finite GLuma ~255
    expect(px[8]).toBeGreaterThanOrEqual(250);
    // Pixel 3 (1.0) -> 1 / (1 + 0.17) ~ 0.8547 -> ~218
    expect(px[12]).toBeGreaterThan(205);
    expect(px[12]).toBeLessThan(230);
    readback.unmap();
    sceneTex.destroy();
    outTex.destroy();
    paramsBuf.destroy();
    readback.destroy();
  });

  it('syncs GPU EyeAdaptationBuffer into TsrParams & falls back when invalid (A2)', async () => {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error('Requires Dawn GPU adapter');
    const device = await adapter.requestDevice();

    const sources = new Map<string, string>();
    let nextId = 1;
    const mockAssets = new Proxy(
      {},
      {
        get: (_t, prop) => (desc?: { code?: string; label?: string }) => {
          if (prop === 'registerShaderProgram' && desc?.label && desc?.code) {
            sources.set(desc.label, desc.code);
          }
          return { ok: true, value: nextId++ };
        },
      },
    ) as unknown as Parameters<typeof createTsrKernelFeature>[0];
    const handle = createTsrKernelFeature(mockAssets).unwrap();
    handle.dispose();

    const syncTsrCode = sources.get('kernel.tsr.syncTsrExposure');
    expect(syncTsrCode).toBeDefined();

    const eyeBuf = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const paramsBuf = device.createBuffer({
      size: 320,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    });
    const histBuf = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    });
    const cfgBuf = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const readback = device.createBuffer({
      size: 320,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });

    const pipe = device.createComputePipeline({
      layout: 'auto',
      compute: {
        module: device.createShaderModule({ code: syncTsrCode ?? '' }),
        entryPoint: 'sync_tsr_exposure',
      },
    });
    const bg = device.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: eyeBuf } },
        { binding: 1, resource: { buffer: paramsBuf } },
        { binding: 2, resource: { buffer: histBuf } },
        { binding: 3, resource: { buffer: cfgBuf } },
      ],
    });

    const runSync = async (
      eye: [number, number, number, number],
      flags: number,
      fallback: number,
    ) => {
      device.queue.writeBuffer(eyeBuf, 0, new Float32Array(eye));
      const cfgU32 = new Uint32Array(4);
      const cfgF32 = new Float32Array(cfgU32.buffer);
      cfgU32[0] = flags >>> 0;
      cfgF32[1] = fallback;
      device.queue.writeBuffer(cfgBuf, 0, cfgU32);
      const enc = device.createCommandEncoder();
      const pass = enc.beginComputePass();
      pass.setPipeline(pipe);
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(1, 1, 1);
      pass.end();
      enc.copyBufferToBuffer(paramsBuf, 0, readback, 0, 320);
      device.queue.submit([enc.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      const out = new Float32Array(readback.getMappedRange().slice(0));
      readback.unmap();
      return out;
    };

    // Frame 0: eyeState invalid (y = 0) -> must fall back to fallbackExp = 2.5, store into hist[0] & res[0]
    // flags: useEye(1) | historyValid(0) | hasRes(0) | resStoreDue(8) | readIdx(1<<4) | writeIdx(0<<5) | resSrc(0) | resStore(0)
    const f0 = await runSync([0, 0, 0, 0], 1 | 8 | (1 << 4), 2.5);
    expect(f0[22]).toBeCloseTo(2.5, 5);
    expect(f0[23]).toBeCloseTo(2.5, 5);

    // Frame 1: eyeState valid (x = 4.25, y = 1.0) -> flicker.z = 4.25, flicker.w = 2.5 (from hist[0]), res.y = 2.5 (from res[0])
    // flags: useEye(1) | historyValid(2) | hasRes(4) | readIdx(0<<4) | writeIdx(1<<5) | resSrc(0<<6)
    const f1 = await runSync([4.25, 1.0, 1.0, 2.5], 1 | 2 | 4 | (1 << 5), 2.5);
    expect(f1[22]).toBeCloseTo(4.25, 5);
    expect(f1[23]).toBeCloseTo(2.5, 5);
    expect(f1[77]).toBeCloseTo(2.5, 5);

    // Frame 2: eyeState valid (x = 0.75, y = 1.0) -> flicker.z = 0.75, flicker.w = 4.25 (from hist[1])
    const f2 = await runSync([0.75, 1.0, 1.0, 2.5], 1 | 2 | (1 << 4), 2.5);
    expect(f2[22]).toBeCloseTo(0.75, 5);
    expect(f2[23]).toBeCloseTo(4.25, 5);

    eyeBuf.destroy();
    paramsBuf.destroy();
    histBuf.destroy();
    cfgBuf.destroy();
    readback.destroy();
  });

  it('preserves SCENE_VELOCITY_RESPONSIVE_BIT from fs_scene_velocity through rg32uint into sceneTemporalFromVelocity (A7)', async () => {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error('Requires Dawn GPU adapter');
    const device = await adapter.requestDevice();

    const velTex = device.createTexture({
      size: [4, 4],
      format: 'rg32uint',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    const depthTex = device.createTexture({
      size: [4, 4],
      format: 'depth32float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    const vb = device.createBuffer({
      size: 6 * 12,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    // Fullscreen clip-space quad at z = 0.5 (Reverse-Z in [0, 1])
    device.queue.writeBuffer(
      vb,
      0,
      new Float32Array([-1, -1, 0.5, 1, -1, 0.5, 1, 1, 0.5, -1, -1, 0.5, 1, 1, 0.5, -1, 1, 0.5]),
    );
    const drawUbo = device.createBuffer({
      size: 88 * 4,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const ident = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const uboF32 = new Float32Array(88);
    uboF32.set(ident, 0);
    uboF32.set(ident, 16);
    uboF32.set(ident, 32);
    uboF32.set(ident, 48);
    uboF32.set(ident, 64);
    uboF32[80] = 1.0; // reactive = 1
    uboF32[81] = 1.0; // motionValid = true
    uboF32[82] = 0.1; // near
    uboF32[83] = 100; // far
    uboF32[84] = 1.0; // ortho
    device.queue.writeBuffer(drawUbo, 0, uboF32);

    const viewUbo = device.createBuffer({
      size: 1408,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const viewF32 = new Float32Array(1408 / 4);
    viewF32.set(ident, 0);
    viewF32.set(ident, 44);
    viewF32.set(ident, 196);
    viewF32.set(ident, 212);
    viewF32[228] = 0.1;
    viewF32[229] = 100;
    viewF32[230] = 1.0;
    device.queue.writeBuffer(viewUbo, 0, viewF32);

    const writerMod = device.createShaderModule({ code: SCENE_VELOCITY_WRITER_WGSL });
    const renderPipe = device.createRenderPipeline({
      layout: 'auto',
      vertex: {
        module: writerMod,
        entryPoint: 'vs_scene_velocity',
        buffers: [
          {
            arrayStride: 12,
            attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
          },
        ],
      },
      fragment: {
        module: writerMod,
        entryPoint: 'fs_scene_velocity',
        targets: [{ format: 'rg32uint' }],
      },
      depthStencil: {
        format: 'depth32float',
        depthWriteEnabled: true,
        depthCompare: 'greater-equal',
      },
    });
    const renderBg = device.createBindGroup({
      layout: renderPipe.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: drawUbo } }],
    });

    const probeWgsl = /* wgsl */ `
      ${SCENE_VELOCITY_RECONSTRUCTION_WGSL}
      @group(0) @binding(0) var t_depth: texture_depth_2d;
      @group(0) @binding(1) var t_vel: texture_2d<u32>;
      @group(0) @binding(2) var<uniform> u_view: View;
      @group(0) @binding(3) var<storage, read_write> out_buf: array<vec4<f32>>;
      @compute @workgroup_size(1)
      fn probe() {
        out_buf[0] = sceneTemporalFromVelocity(vec2<i32>(2, 2), t_depth, t_vel, u_view);
      }
    `;
    const probePipe = device.createComputePipeline({
      layout: 'auto',
      compute: { module: device.createShaderModule({ code: probeWgsl }), entryPoint: 'probe' },
    });
    const outBuf = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    const readback = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const probeBg = device.createBindGroup({
      layout: probePipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: depthTex.createView() },
        { binding: 1, resource: velTex.createView() },
        { binding: 2, resource: { buffer: viewUbo } },
        { binding: 3, resource: { buffer: outBuf } },
      ],
    });

    const enc = device.createCommandEncoder();
    const rpass = enc.beginRenderPass({
      colorAttachments: [
        { view: velTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
      ],
      depthStencilAttachment: {
        view: depthTex.createView(),
        depthLoadOp: 'clear',
        depthStoreOp: 'store',
        depthClearValue: 0,
      },
    });
    rpass.setPipeline(renderPipe);
    rpass.setBindGroup(0, renderBg);
    rpass.setVertexBuffer(0, vb);
    rpass.draw(6);
    rpass.end();

    const cpass = enc.beginComputePass();
    cpass.setPipeline(probePipe);
    cpass.setBindGroup(0, probeBg);
    cpass.dispatchWorkgroups(1, 1, 1);
    cpass.end();
    enc.copyBufferToBuffer(outBuf, 0, readback, 0, 16);
    device.queue.submit([enc.finish()]);

    await readback.mapAsync(GPUMapMode.READ);
    const unpacked = new Float32Array(readback.getMappedRange().slice(0));
    readback.unmap();
    // unpacked.w carries reactive in [0, 1] (and 2.0 when invalid motion)
    expect(unpacked[3]).toBe(1.0);

    velTex.destroy();
    depthTex.destroy();
    vb.destroy();
    drawUbo.destroy();
    viewUbo.destroy();
    outBuf.destroy();
    readback.destroy();
  });
});
