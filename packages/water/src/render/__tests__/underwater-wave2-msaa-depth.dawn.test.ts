import { mat4 } from '@forgeax/engine-math';
import {
  type BufferId,
  compileKernelRenderPipeline,
  createKernelStandardPipeline,
  type KernelAssetApi,
  ok,
  type SamplerId,
  type ShaderProgramId,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { describe, expect, it } from 'vitest';
import { WATER_UNDERWATER_MSAA_WGSL } from '../../shaders/embedded.js';
import {
  createWaterAdvancedKernelFeature,
  UNDERWATER_POST_PROCESS_DEFAULTS,
  WATER_UNDERWATER_PASS_NAME,
  WATER_UNDERWATER_UNIFORM_BYTES,
} from '../water-advanced-feature.js';

function stripImportPath(wgsl: string): string {
  return wgsl.replace(/^\s*#define_import_path\b[^\n]*\n?/gm, '');
}

function createMockKernelAssets(): {
  readonly assets: KernelAssetApi;
  readonly compiledShaders: string[];
} {
  let nextId = 1;
  const compiledShaders: string[] = [];
  const assets = {
    registerShaderProgram: (desc: { readonly code: string }) => {
      compiledShaders.push(desc.code);
      return ok(nextId++ as ShaderProgramId);
    },
    destroyShaderProgram: () => {},
    createTexture: () => ok(nextId++ as TextureId),
    destroyTexture: () => {},
    writeTexture: () => ok(undefined),
    createBuffer: () => ok(nextId++ as BufferId),
    destroyBuffer: () => {},
    writeBuffer: () => ok(undefined),
    createSampler: () => ok(nextId++ as SamplerId),
    destroySampler: () => {},
  } as unknown as KernelAssetApi;
  return { assets, compiledShaders };
}

function reverseZDeviceZForViewZ(viewZM: number, nearM: number, farM: number): number {
  return (nearM / viewZM - nearM / farM) / (1 - nearM / farM);
}

describe('Wave 2 MSAA depth binding and multisample resolve alignment', () => {
  it('falls back to 1x resolved depth when supportsMsaaDepth is false and compiles native MSAA depth when true', () => {
    const { assets, compiledShaders } = createMockKernelAssets();
    const waterFallback = createWaterAdvancedKernelFeature(assets, {
      enabled: true,
      supportsMsaaDepth: false,
    }).unwrap();
    const waterMsaa = createWaterAdvancedKernelFeature(assets, {
      enabled: true,
      supportsMsaaDepth: true,
    }).unwrap();

    try {
      const msaaTopo = {
        supportsScene4Bgl: true,
        supportsCompute: true,
        deferredPath: false,
        sampleCount: 4 as const,
        prepassMode: 'msaa-native' as const,
        needsMsaaDepthResolve: true,
        hasWaterSlw: true,
        waterUnderwater: true,
        hasUnderwaterPostProcess: true,
        hdrFormat: 'rgba16float' as const,
        outputFormat: 'rgba8unorm' as const,
        headless: true,
        surfaceWidth: 160,
        surfaceHeight: 90,
      };

      const fallbackCompiled = compileKernelRenderPipeline(
        createKernelStandardPipeline(msaaTopo),
        [waterFallback.feature],
        { surfaceSize: { width: 160, height: 90 } },
      );
      expect(fallbackCompiled.ok ? 'ok' : fallbackCompiled.error).toBe('ok');
      if (!fallbackCompiled.ok) return;

      const info = fallbackCompiled.value.inspect();
      const passNames = info.passes.map((p) => p.name);
      expect(passNames).toContain(WATER_UNDERWATER_PASS_NAME);
      expect(compiledShaders.some((code) => code.includes('texture_depth_multisampled_2d'))).toBe(
        false,
      );

      const nativeMsaaCompiled = compileKernelRenderPipeline(
        createKernelStandardPipeline(msaaTopo),
        [waterMsaa.feature],
        { surfaceSize: { width: 160, height: 90 } },
      );
      expect(nativeMsaaCompiled.ok ? 'ok' : nativeMsaaCompiled.error).toBe('ok');
      if (nativeMsaaCompiled.ok) {
        const nativePasses = nativeMsaaCompiled.value.inspect().passes.map((p) => p.name);
        expect(nativePasses).toContain(WATER_UNDERWATER_PASS_NAME);
      }
    } finally {
      waterFallback.dispose();
      waterMsaa.dispose();
    }
  });

  it('compiles WATER_UNDERWATER_MSAA_WGSL cleanly on hardware WebGPU and resolves nearest Reverse-Z MSAA sample across subsamples', async () => {
    const adapter = await navigator.gpu?.requestAdapter();
    if (!adapter) throw new Error('WebGPU adapter required');
    const device = await adapter.requestDevice();

    const w = 8;
    const h = 8;
    const bytesPerRow = 256;
    const srcColor = device.createTexture({
      size: [w, h],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const msaaDepth = device.createTexture({
      size: [w, h],
      sampleCount: 4,
      format: 'depth32float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    const outColor = device.createTexture({
      size: [w, h],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const infoTex = device.createTexture({
      size: [4, 4],
      format: 'rgba32float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const uboBuf = device.createBuffer({
      size: WATER_UNDERWATER_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const zoneBuf = device.createBuffer({
      size: 48,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const bodiesBuf = device.createBuffer({
      size: 128,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const wavesBuf = device.createBuffer({
      size: 32,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const readBuf = device.createBuffer({
      size: bytesPerRow * h,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });

    try {
      const cleanMsaa = stripImportPath(WATER_UNDERWATER_MSAA_WGSL);
      expect(cleanMsaa).toContain('texture_depth_multisampled_2d');
      expect(cleanMsaa).toContain('textureNumSamples(sceneDepthTex)');

      const msaaMod = device.createShaderModule({ code: cleanMsaa });
      expect(
        (await msaaMod.getCompilationInfo()).messages.filter((m) => m.type === 'error'),
      ).toEqual([]);

      const underwaterPipe = await device.createRenderPipelineAsync({
        layout: 'auto',
        vertex: { module: msaaMod, entryPoint: 'vs_main' },
        fragment: { module: msaaMod, entryPoint: 'fs_main', targets: [{ format: 'rgba8unorm' }] },
        primitive: { topology: 'triangle-list' },
      });

      // Helper shader that writes near depth (ViewZ = 0.5 m) ONLY to MSAA sample 2 while samples 0, 1, 3 stay at 0.0 (far clear)
      const nearDeviceZ = reverseZDeviceZForViewZ(0.5, 0.1, 500);
      const seedDepthMod = device.createShaderModule({
        code: `
@vertex
fn vs(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4<f32> {
  let x = f32((idx << 1u) & 2u);
  let y = f32(idx & 2u);
  return vec4<f32>(x * 2.0 - 1.0, 1.0 - y * 2.0, 0.0, 1.0);
}
@fragment
fn fs(@builtin(sample_index) sampleIdx: u32) -> @builtin(frag_depth) f32 {
  return select(0.0, ${nearDeviceZ.toFixed(8)}, sampleIdx == 2u);
}`,
      });
      const seedDepthPipe = await device.createRenderPipelineAsync({
        layout: 'auto',
        vertex: { module: seedDepthMod, entryPoint: 'vs' },
        fragment: { module: seedDepthMod, entryPoint: 'fs', targets: [] },
        depthStencil: {
          format: 'depth32float',
          depthWriteEnabled: true,
          depthCompare: 'always',
        },
        multisample: { count: 4 },
      });

      const white = new Uint8Array(w * h * 4).fill(220);
      device.queue.writeTexture({ texture: srcColor }, white, { bytesPerRow: w * 4 }, [w, h]);
      const infoData = new Float32Array(4 * 4 * 4);
      for (let i = 0; i < 16; i++) infoData.set([0.5, 0.5, 0.5, 0.0], i * 4);
      device.queue.writeTexture({ texture: infoTex }, infoData, { bytesPerRow: 64 }, [4, 4]);
      device.queue.writeBuffer(
        zoneBuf,
        0,
        new Float32Array([0, 0, 200, 200, -10, 10, -10, 1, 1, 0, 0, 1]),
      );

      const bodyBytes = new ArrayBuffer(128);
      new Int32Array(bodyBytes, 0, 4).set([-1, 0, 0, 6]);
      new Float32Array(bodyBytes).set([20.48, 0.0, 5.12, 10.24], 4);
      device.queue.writeBuffer(bodiesBuf, 0, bodyBytes);
      device.queue.writeBuffer(wavesBuf, 0, new Float32Array(8));

      const view = mat4.create();
      const proj = mat4.create();
      const vp = mat4.create();
      const invVp = mat4.create();
      mat4.lookAt(view, [0, -3, 0], [0, -3, -1], [0, 1, 0]);
      mat4.perspectiveReverseZ(proj, Math.PI / 3, 1, 0.1, 500);
      mat4.multiply(vp, proj, view);
      mat4.invert(invVp, vp);

      const d = UNDERWATER_POST_PROCESS_DEFAULTS;
      const ubo = new Float32Array(64);
      ubo.set(invVp, 0);
      ubo.set([0, -3, 0, 0.1], 16);
      ubo.set([0, 0, w, h], 20);
      ubo.set([0, d.fixedWaterDepthM, d.targetWaveMaskDepthM, d.velocityToMaskWavesMps], 24);
      ubo.set([...d.absorptionPerM, 1.0], 28);
      ubo.set([0, 0, 0, d.fogPerM], 32);
      ubo.set([0, 0, 0, d.maxDepthM], 36);
      ubo.set([...d.bandColor, d.bandOpacity], 40);
      ubo.set([d.bandWidthM, d.bandOffset, d.wetAlphaM, d.wetRadiusM], 44);
      ubo.set([0, 1, 0, d.scatteringAniso], 48);
      ubo.set([d.wetHardness, 0, 0, 0], 52);
      ubo.set([1, 0, 0, 0], 60);
      device.queue.writeBuffer(uboBuf, 0, ubo);

      const bg = device.createBindGroup({
        layout: underwaterPipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: uboBuf } },
          { binding: 1, resource: srcColor.createView() },
          { binding: 2, resource: msaaDepth.createView({ aspect: 'depth-only' }) },
          { binding: 3, resource: infoTex.createView() },
          { binding: 4, resource: { buffer: zoneBuf } },
          { binding: 5, resource: { buffer: bodiesBuf } },
          { binding: 6, resource: { buffer: wavesBuf } },
        ],
      });

      const runWithDepthMode = async (seedSample2: boolean): Promise<number> => {
        const enc = device.createCommandEncoder();
        const dp = enc.beginRenderPass({
          colorAttachments: [],
          depthStencilAttachment: {
            view: msaaDepth.createView(),
            depthClearValue: 0.0,
            depthLoadOp: 'clear',
            depthStoreOp: 'store',
          },
        });
        if (seedSample2) {
          dp.setPipeline(seedDepthPipe);
          dp.draw(3);
        }
        dp.end();

        const rp = enc.beginRenderPass({
          colorAttachments: [
            {
              view: outColor.createView(),
              clearValue: [0, 0, 0, 1],
              loadOp: 'clear',
              storeOp: 'store',
            },
          ],
        });
        rp.setPipeline(underwaterPipe);
        rp.setBindGroup(0, bg);
        rp.draw(3);
        rp.end();
        enc.copyTextureToBuffer({ texture: outColor }, { buffer: readBuf, bytesPerRow }, [w, h]);
        device.queue.submit([enc.finish()]);

        await readBuf.mapAsync(GPUMapMode.READ);
        const red = new Uint8Array(readBuf.getMappedRange())[4 * bytesPerRow + 4 * 4] ?? 0;
        readBuf.unmap();
        return red;
      };

      const redWithSample2Covered = await runWithDepthMode(true);
      const redAllSamplesFar = await runWithDepthMode(false);

      // Sample 2 holds ViewZ = 0.5 m (`exp(-0.5 / 3) * 220 ≈ 186`), whereas far 2500 m absorbs red to 0.
      // A sample-0-only load would miss sample 2 and collapse red to 0.
      expect(redAllSamplesFar).toBeLessThan(5);
      expect(redWithSample2Covered).toBeGreaterThan(170);
    } finally {
      srcColor.destroy();
      msaaDepth.destroy();
      outColor.destroy();
      infoTex.destroy();
      uboBuf.destroy();
      zoneBuf.destroy();
      bodiesBuf.destroy();
      wavesBuf.destroy();
      readBuf.destroy();
      device.destroy();
    }
  });
});
