import {
  SCENE_VELOCITY_RECONSTRUCTION_WGSL,
  SCENE_VELOCITY_WRITER_WGSL,
} from '@forgeax/engine-shader/feature-scene-velocity';
import { TEMPORAL_UPSCALER_OPAQUE_WGSL } from '@forgeax/engine-shader/feature-temporal-upscaler';
import type { KernelStandardPipelineFrame } from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import { CMD_COPY_BUFFER, FrameRecorder } from '../command-stream.js';
import type { KernelOwnedAssetApi, KernelShaderProgramDesc } from '../contract.js';
import { ok } from '../errors.js';
import { KernelRenderGraphBuilder } from '../graph/builder.js';
import type {
  KernelGraphBufferHandle,
  KernelGraphTextureHandle,
  MutableKernelPipelineTargets,
} from '../graph/types.js';
import type { BufferId, SamplerId, ShaderProgramId, TextureId } from '../handles.js';
import { createTemporalUpscalerKernelFeature } from '../pipeline/features/temporal-upscaler-feature.js';

interface DawnBufferEntry {
  readonly id: BufferId;
  readonly gpuBuf: GPUBuffer;
  readonly label: string;
  readonly usage: number;
}

function createDawnTemporalUpscalerMockAssets(device: GPUDevice) {
  let nextId = 1;
  const shaderLabels: string[] = [];
  const gpuBuffers = new Map<number, DawnBufferEntry>();

  const assets = new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === 'registerShaderProgram') {
          return (desc?: KernelShaderProgramDesc) => {
            if (desc?.label) shaderLabels.push(desc.label);
            return ok(nextId++ as ShaderProgramId);
          };
        }
        if (prop === 'createBuffer') {
          return (
            desc: { readonly size: number; readonly usage: number; readonly label?: string },
            init?: Uint8Array,
          ) => {
            const id = nextId++ as BufferId;
            const gpuBuf = device.createBuffer({
              size: Math.max(16, desc.size),
              usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
            });
            if (init !== undefined && init.byteLength > 0) {
              device.queue.writeBuffer(gpuBuf, 0, new Uint8Array(init));
            }
            gpuBuffers.set(id, { id, gpuBuf, label: desc.label ?? '', usage: desc.usage });
            return ok(id);
          };
        }
        if (prop === 'writeBuffer') {
          return (id: BufferId, offset: number, data: Uint8Array) => {
            const entry = gpuBuffers.get(id);
            if (entry !== undefined) {
              device.queue.writeBuffer(entry.gpuBuf, offset, new Uint8Array(data));
            }
            return ok(undefined);
          };
        }
        if (prop === 'destroyBuffer') {
          return (id: BufferId) => {
            const entry = gpuBuffers.get(id);
            if (entry !== undefined) {
              entry.gpuBuf.destroy();
              gpuBuffers.delete(id);
            }
            return ok(undefined);
          };
        }
        if (prop === 'createTexture') return () => ok(nextId++ as TextureId);
        if (prop === 'createSampler') return () => ok(nextId++ as SamplerId);
        return () => ok(undefined);
      },
    },
  ) as unknown as KernelOwnedAssetApi;

  return { assets, shaderLabels, gpuBuffers };
}

function replayRecordedCopyBuffers(
  words: Uint32Array,
  enc: GPUCommandEncoder,
  buffers: ReadonlyMap<number, GPUBuffer>,
): number {
  let copies = 0;
  for (let cursor = 0; cursor < words.length; ) {
    const hdr = words[cursor] as number;
    const op = hdr & 0xffff;
    const len = hdr >>> 16;
    if (op === CMD_COPY_BUFFER) {
      const src = buffers.get(words[cursor + 1] as number);
      const srcOffset = words[cursor + 2] as number;
      const dst = buffers.get(words[cursor + 3] as number);
      const dstOffset = words[cursor + 4] as number;
      const byteLength = words[cursor + 5] as number;
      if (src !== undefined && dst !== undefined) {
        enc.copyBufferToBuffer(src, srcOffset, dst, dstOffset, byteLength);
        copies += 1;
      }
    }
    cursor += len;
  }
  return copies;
}

async function readGpuFloat32Buffer(
  device: GPUDevice,
  src: GPUBuffer,
  byteLength: number,
  enc: GPUCommandEncoder,
): Promise<Float32Array> {
  const readback = device.createBuffer({
    size: byteLength,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  enc.copyBufferToBuffer(src, 0, readback, 0, byteLength);
  device.queue.submit([enc.finish()]);
  await readback.mapAsync(GPUMapMode.READ);
  const out = new Float32Array(readback.getMappedRange().slice(0));
  readback.unmap();
  readback.destroy();
  return out;
}

describe('TemporalUpscaler & TAA GPU regression gates (A2, A3, A7)', () => {
  it('sanitizes IEEE NaN in temporalUpscalerLinearToGcs on real Dawn GPU (A3)', async () => {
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

    // Exercise TEMPORAL_UPSCALER_OPAQUE_WGSL -> temporalUpscalerFlickerLuma -> temporalUpscalerLinearToGcs on real Dawn GPU.
    const mod = device.createShaderModule({ code: TEMPORAL_UPSCALER_OPAQUE_WGSL });
    const pipe = device.createComputePipeline({
      layout: 'auto',
      compute: { module: mod, entryPoint: 'temporal_upscaler_measure_opaque' },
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
    // Pixel 2 (+Inf) -> clamped to TEMPORAL_UPSCALER_MAX_HALF -> finite GLuma ~255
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

  it('syncs GPU auto-exposure candidate into TemporalUpscalerParams via zero-compute addCopyBufferPass & falls back cleanly (A2)', async () => {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error('Requires Dawn GPU adapter');
    const device = await adapter.requestDevice();

    const { assets, shaderLabels, gpuBuffers } = createDawnTemporalUpscalerMockAssets(device);
    const aeCandidateId = 9001 as BufferId;
    const aeBuf = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    });
    const handle = createTemporalUpscalerKernelFeature(assets).unwrap();
    try {
      // Zero compute exposure-sync shaders may be registered (replaced by addCopyBufferPass).
      expect(shaderLabels.some((label) => label.includes('syncTemporalUpscalerExposure'))).toBe(
        false,
      );
      expect(shaderLabels.some((label) => label.includes('syncOpaqueExposure'))).toBe(false);

      const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const sceneColor = builder.createTexture('scene-color', { format: 'rgba16float' }).unwrap();
      const sceneDepth = builder.createTexture('scene-depth', { format: 'depth32float' }).unwrap();
      const outputTarget = builder.importSurface('surface', { format: 'bgra8unorm' }).unwrap();
      builder
        .addRasterPass('opaque-scene', {
          colorAttachments: [{ target: sceneColor, loadOp: 'clear', storeOp: 'store' }],
          depthAttachment: { target: sceneDepth, loadOp: 'clear', storeOp: 'store', clearDepth: 0 },
          encode() {},
        })
        .unwrap();
      const extras: Record<string, KernelGraphTextureHandle> = {};
      const extraBuffers: Record<string, KernelGraphBufferHandle> = {};
      const extraBufferResolvers: Record<string, () => BufferId> = {};
      const targets: MutableKernelPipelineTargets = {
        sceneColor,
        sceneDepth,
        currentColor: sceneColor,
        outputTarget,
        extras,
        extraBuffers,
        extraBufferResolvers,
        setCurrentColor(next) {
          targets.currentColor = next;
        },
        setExtra(key, texHandle) {
          extras[key] = texHandle;
        },
        setExtraBuffer(key, bufHandle, resolveId) {
          extraBuffers[key] = bufHandle;
          if (resolveId !== undefined) extraBufferResolvers[key] = resolveId;
        },
      };
      const aeHandle = builder
        .importBuffer('auto-exposure-candidate', () => aeCandidateId)
        .unwrap();
      targets.setExtraBuffer('auto-exposure-candidate', aeHandle, () => aeCandidateId);
      handle.opaqueFeature.install(builder, targets).unwrap();
      handle.feature.install(builder, targets).unwrap();

      const compiled = builder.compile({ surfaceSize: { width: 8, height: 8 } }).unwrap();
      const passNames = compiled.inspect().passes.map((p) => p.name);
      for (const expectedPass of [
        'temporal-upscaler-opaque-exposure-sync',
        'temporal-upscaler-exposure-sync-current',
        'temporal-upscaler-exposure-sync-previous',
        'temporal-upscaler-exposure-sync-previous-reset',
        'temporal-upscaler-exposure-sync-resurrection-0',
        'temporal-upscaler-exposure-sync-resurrection-1',
        'temporal-upscaler-exposure-history-shift',
        'temporal-upscaler-exposure-resurrection-store-0',
        'temporal-upscaler-exposure-resurrection-store-1',
      ]) {
        expect(passNames).toContain(expectedPass);
      }

      const ident = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
      const findGpuBuf = (suffix: string) => {
        for (const entry of gpuBuffers.values()) {
          if (entry.label.endsWith(suffix)) return entry;
        }
        throw new Error(`Missing TemporalUpscaler GPU buffer ending with ${suffix}`);
      };

      const runFrame = async (
        eyeCandidate: number,
        autoExposure: { readonly mode: 'auto' | 'manual'; readonly fallback?: number } | undefined,
        exposure: number,
      ) => {
        device.queue.writeBuffer(aeBuf, 0, new Float32Array([eyeCandidate, 0, 0.18, 1]));
        const rec = new FrameRecorder();
        compiled.record(rec, {
          width: 8,
          height: 8,
          deltaSeconds: 1 / 60,
          camera: {
            viewProj: ident,
            position: [0, 0, 5],
            near: 0.1,
            far: 100,
            exposure,
            ...(autoExposure !== undefined ? { autoExposure } : {}),
          },
        } as unknown as KernelStandardPipelineFrame);
        const byId = new Map<number, GPUBuffer>([[aeCandidateId, aeBuf]]);
        for (const entry of gpuBuffers.values()) byId.set(entry.id, entry.gpuBuf);

        const enc = device.createCommandEncoder();
        const copyCount = replayRecordedCopyBuffers(rec.commandSlice, enc, byId);
        const paramsEntry = findGpuBuf('.params');
        const opaqueEntry = findGpuBuf('.opaque-params');
        const histEntry = findGpuBuf('.exposure-history');
        // Zero STORAGE flag: copy-buffer exposure sync stays 100% WebGPU & WebGL2 compatible.
        expect(paramsEntry.usage & GPUBufferUsage.STORAGE).toBe(0);
        expect(opaqueEntry.usage & GPUBufferUsage.STORAGE).toBe(0);
        expect(histEntry.usage & GPUBufferUsage.STORAGE).toBe(0);

        const paramsRead = device.createBuffer({
          size: 320,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });
        const opaqueRead = device.createBuffer({
          size: 16,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });
        enc.copyBufferToBuffer(paramsEntry.gpuBuf, 0, paramsRead, 0, 320);
        enc.copyBufferToBuffer(opaqueEntry.gpuBuf, 0, opaqueRead, 0, 16);
        device.queue.submit([enc.finish()]);
        await Promise.all([
          paramsRead.mapAsync(GPUMapMode.READ),
          opaqueRead.mapAsync(GPUMapMode.READ),
        ]);
        const params = new Float32Array(paramsRead.getMappedRange().slice(0));
        const opaque = new Float32Array(opaqueRead.getMappedRange().slice(0));
        paramsRead.unmap();
        opaqueRead.unmap();
        paramsRead.destroy();
        opaqueRead.destroy();
        return { params, opaque, copyCount, histBuf: histEntry.gpuBuf };
      };

      // Frame 0 (reset, auto exposure = 4.25): copies candidate -> flicker.z, flicker.w, opaque[0],
      // exposureHistory[0] (prev), and exposureHistory[1] (resurrection slot 0).
      const f0 = await runFrame(4.25, { mode: 'auto', fallback: 2.5 }, 1.0);
      expect(f0.copyCount).toBe(5);
      expect(f0.opaque[0]).toBeCloseTo(4.25, 5);
      expect(f0.params[22]).toBeCloseTo(4.25, 5);
      expect(f0.params[23]).toBeCloseTo(4.25, 5);
      const hist0 = await readGpuFloat32Buffer(
        device,
        f0.histBuf,
        16,
        device.createCommandEncoder(),
      );
      expect(hist0[0]).toBeCloseTo(4.25, 5);
      expect(hist0[1]).toBeCloseTo(4.25, 5);

      // Frame 1 (valid history, auto exposure = 0.75): flicker.z = 0.75, flicker.w = 4.25 (from history[0]).
      const f1 = await runFrame(0.75, { mode: 'auto', fallback: 2.5 }, 1.0);
      expect(f1.opaque[0]).toBeCloseTo(0.75, 5);
      expect(f1.params[22]).toBeCloseTo(0.75, 5);
      expect(f1.params[23]).toBeCloseTo(4.25, 5);

      // Frame 2 (resurrection slot 0 age == 2): flicker.z = 1.5, flicker.w = 0.75, resurrection.y = 4.25.
      const f2 = await runFrame(1.5, { mode: 'auto', fallback: 2.5 }, 1.0);
      expect(f2.opaque[0]).toBeCloseTo(1.5, 5);
      expect(f2.params[22]).toBeCloseTo(1.5, 5);
      expect(f2.params[23]).toBeCloseTo(0.75, 5);
      expect(f2.params[77]).toBeCloseTo(4.25, 5);

      // Frame 3 (manual fallback = 2.5): skips current AE copy, uses CPU fallback 2.5 while keeping prev GPU exposure 1.5.
      const f3 = await runFrame(9.0, { mode: 'manual' }, 2.5);
      expect(f3.opaque[0]).toBeCloseTo(2.5, 5);
      expect(f3.params[22]).toBeCloseTo(2.5, 5);
      expect(f3.params[23]).toBeCloseTo(1.5, 5);
      expect(f3.params[77]).toBeCloseTo(4.25, 5);
    } finally {
      handle.dispose();
      aeBuf.destroy();
    }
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
      size: 100 * 4,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const ident = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const uboF32 = new Float32Array(100);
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
