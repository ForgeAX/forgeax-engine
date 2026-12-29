import { mat4 } from '@forgeax/engine-math';
import {
  type BufferId,
  COLOR_DOMAIN_DISPLAY_ENCODED,
  COLOR_DOMAIN_LINEAR_HDR,
  compileKernelRenderPipeline,
  createKernelStandardPipeline,
  type KernelAssetApi,
  type KernelGraphFrameResources,
  type KernelRenderFeature,
  type KernelRenderGraphBuilderLike,
  type KernelStandardPipelineFrame,
  mountRenderPluginsSync,
  ok,
  RenderPluginSlotRegistry,
  type SamplerId,
  type ShaderProgramId,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { smaaPlugin } from '@forgeax/engine-render-kernel/plugins/smaa';
import { describe, expect, it } from 'vitest';
import { WATER_UNDERWATER_WGSL } from '../../shaders/embedded.js';
import {
  createWaterAdvancedKernelFeature,
  UNDERWATER_POST_PROCESS_DEFAULTS,
  WATER_UNDERWATER_PASS_NAME,
  WATER_UNDERWATER_UNIFORM_BYTES,
} from '../water-advanced-feature.js';

function stripImportPath(wgsl: string): string {
  return wgsl.replace(/^\s*#define_import_path\b[^\n]*\n?/gm, '');
}

function createMockKernelAssets(): KernelAssetApi {
  let nextId = 1;
  return {
    registerShaderProgram: () => ok(nextId++ as ShaderProgramId),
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
}

async function renderPostTonemapUnderwaterOnDawn(opts: {
  preExposureSlotValue: number;
  sunDir: readonly [number, number, number];
  eyeY: number;
  deviceZ: number;
}): Promise<Uint8Array> {
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter) throw new Error('WebGPU adapter required');
  const device = await adapter.requestDevice();

  const w = 16;
  const h = 16;
  const bytesPerRow = 256;
  const srcColor = device.createTexture({
    size: [w, h],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const srcDepth = device.createTexture({
    size: [w, h],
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
    const mod = device.createShaderModule({ code: stripImportPath(WATER_UNDERWATER_WGSL) });
    expect((await mod.getCompilationInfo()).messages.filter((m) => m.type === 'error')).toEqual([]);
    const pipeline = await device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module: mod, entryPoint: 'vs_main' },
      fragment: { module: mod, entryPoint: 'fs_main', targets: [{ format: 'rgba8unorm' }] },
      primitive: { topology: 'triangle-list' },
    });

    const srcBytes = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      srcBytes[i * 4 + 0] = 180;
      srcBytes[i * 4 + 1] = 160;
      srcBytes[i * 4 + 2] = 140;
      srcBytes[i * 4 + 3] = 255;
    }
    device.queue.writeTexture({ texture: srcColor }, srcBytes, { bytesPerRow: w * 4 }, [w, h]);

    const infoData = new Float32Array(4 * 4 * 4);
    for (let i = 0; i < 16; i++) {
      infoData.set([0.5, 0.5, 0.5, 0.0], i * 4);
    }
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
    mat4.lookAt(view, [0, opts.eyeY, 0], [0, opts.eyeY, -1], [0, 1, 0]);
    mat4.perspectiveReverseZ(proj, Math.PI / 3, 1, 0.1, 500);
    mat4.multiply(vp, proj, view);
    mat4.invert(invVp, vp);

    const d = UNDERWATER_POST_PROCESS_DEFAULTS;
    const ubo = new Float32Array(64);
    ubo.set(invVp, 0);
    ubo.set([0, opts.eyeY, 0, 0.1], 16);
    ubo.set([0, 0, w, h], 20);
    ubo.set([0, d.fixedWaterDepthM, d.targetWaveMaskDepthM, d.velocityToMaskWavesMps], 24);
    ubo.set([...d.absorptionPerM, 1.0], 28);
    ubo.set([...d.fogScatterColor, d.fogPerM], 32);
    ubo.set([...d.fogAmbientColor, d.maxDepthM], 36);
    ubo.set([...d.bandColor, d.bandOpacity], 40);
    ubo.set([d.bandWidthM, d.bandOffset, d.wetAlphaM, 0.05], 44);
    ubo.set([...opts.sunDir, d.scatteringAniso], 48);
    ubo.set([d.wetHardness, 0, 0, 0], 52);
    ubo.set([opts.preExposureSlotValue, 0, 0, 0], 60);
    device.queue.writeBuffer(uboBuf, 0, ubo);

    const bg = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: uboBuf } },
        { binding: 1, resource: srcColor.createView() },
        { binding: 2, resource: srcDepth.createView({ aspect: 'depth-only' }) },
        { binding: 3, resource: infoTex.createView() },
        { binding: 4, resource: { buffer: zoneBuf } },
        { binding: 5, resource: { buffer: bodiesBuf } },
        { binding: 6, resource: { buffer: wavesBuf } },
      ],
    });

    const enc = device.createCommandEncoder();
    const dp = enc.beginRenderPass({
      colorAttachments: [],
      depthStencilAttachment: {
        view: srcDepth.createView(),
        depthClearValue: opts.deviceZ,
        depthLoadOp: 'clear',
        depthStoreOp: 'store',
      },
    });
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
    rp.setPipeline(pipeline);
    rp.setBindGroup(0, bg);
    rp.draw(3);
    rp.end();
    enc.copyTextureToBuffer({ texture: outColor }, { buffer: readBuf, bytesPerRow }, [w, h]);
    device.queue.submit([enc.finish()]);

    await readBuf.mapAsync(GPUMapMode.READ);
    const mapped = new Uint8Array(readBuf.getMappedRange());
    const compact = new Uint8Array(w * h * 4);
    for (let row = 0; row < h; row++) {
      compact.set(mapped.subarray(row * bytesPerRow, row * bytesPerRow + w * 4), row * w * 4);
    }
    readBuf.unmap();
    return compact;
  } finally {
    srcColor.destroy();
    srcDepth.destroy();
    outColor.destroy();
    infoTex.destroy();
    uboBuf.destroy();
    zoneBuf.destroy();
    bodiesBuf.destroy();
    wavesBuf.destroy();
    readBuf.destroy();
    device.destroy();
  }
}

describe('Wave 2 post-tonemap underwater post-process parity', () => {
  it('schedules water-underwater-post in after-tonemap before kernel.smaa and matches display target format, domain, and output extent', () => {
    const assets = createMockKernelAssets();
    const water = createWaterAdvancedKernelFeature(assets, { enabled: true }).unwrap();
    const slots = new RenderPluginSlotRegistry();
    mountRenderPluginsSync(slots, [smaaPlugin]);
    const createSmaa = slots.get('smaa');
    if (createSmaa === undefined) throw new Error('Missing smaa slot factory');
    const smaa = createSmaa(assets, { outputFormat: 'bgra8unorm' }).unwrap();
    const debugStub: KernelRenderFeature<KernelStandardPipelineFrame> = {
      name: 'kernel.debug-draw',
      stage: 'after-tonemap',
      install(b, t) {
        const cur = t.currentColor ?? t.sceneColor;
        return b.addRasterPass('debug-draw-after-tonemap', {
          colorAttachments: [{ target: cur, loadOp: 'load', storeOp: 'store' }],
          encode() {},
        });
      },
    };

    try {
      expect(water.feature.stage).toBe('after-tonemap');
      expect(water.feature.before).toEqual(
        expect.arrayContaining(['kernel.smaa', 'kernel.debug-draw']),
      );

      for (const outputFormat of ['rgba8unorm', 'bgra8unorm', 'rgba16float'] as const) {
        const compiled = compileKernelRenderPipeline(
          createKernelStandardPipeline({
            supportsScene4Bgl: true,
            supportsCompute: true,
            hdrFormat: 'rgba16float',
            outputFormat,
            renderScale: 0.5,
            fixedSceneScale: true,
            headless: true,
            surfaceWidth: 320,
            surfaceHeight: 180,
            hasUnderwaterPostProcess: true,
          }),
          [debugStub, smaa.feature, water.feature],
          { surfaceSize: { width: 320, height: 180 } },
        );
        expect(compiled.ok ? 'ok' : compiled.error).toBe('ok');
        if (!compiled.ok) continue;

        const info = compiled.value.inspect();
        const passNames = info.passes.map((p) => p.name);
        const idxGrade = passNames.indexOf('standard-grade');
        const idxWater = passNames.indexOf(WATER_UNDERWATER_PASS_NAME);
        const idxSmaa = passNames.findIndex((n) => n.startsWith('kernel.smaa'));
        const idxDebug = passNames.indexOf('debug-draw-after-tonemap');
        expect(idxGrade).toBeGreaterThanOrEqual(0);
        expect(idxWater).toBeGreaterThan(idxGrade);
        expect(idxWater).toBeLessThan(idxSmaa);
        expect(idxWater).toBeLessThan(idxDebug);

        const waterTex = info.resources.find(
          (r) => r.name === `${WATER_UNDERWATER_PASS_NAME}-color`,
        );
        expect(waterTex?.format).toBe(outputFormat);
      }

      // Verify colorDomain & full surface viewportRectPx in post-tonemap vs scaled scene color
      const createdDescs: { format: GPUTextureFormat; colorDomain?: number; width?: number }[] = [];
      let capturedPrepare:
        | ((frame: KernelStandardPipelineFrame, res: KernelGraphFrameResources) => void)
        | undefined;
      const mockBuilder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame> = {
        createTexture: (name, desc) => {
          createdDescs.push(desc as never);
          return ok({
            kind: 'graph-texture',
            id: 99,
            name,
            origin: 'transient',
            format: desc.format,
          } as never);
        },
        view: (tex) => tex as never,
        addRasterPass: (_name, spec) => {
          capturedPrepare = spec.prepare;
          return ok(undefined);
        },
      } as never;

      water.setParams({ active: true });
      water.feature
        .install(mockBuilder, {
          sceneColor: { id: 1, format: 'rgba16float' },
          sceneDepth: { id: 2, format: 'depth32float' },
          currentColor: { id: 15, format: 'bgra8unorm' },
          outputTarget: { id: 3, format: 'bgra8unorm' },
          sceneExtent: { width: 160, height: 90 },
          surfaceExtent: { width: 320, height: 180 },
        } as never)
        .unwrap();

      expect(createdDescs[0]?.format).toBe('bgra8unorm');
      expect(createdDescs[0]?.colorDomain).toBe(COLOR_DOMAIN_DISPLAY_ENCODED);
      expect(createdDescs[0]?.width).toBeUndefined();

      let packedUbo: Float32Array | undefined;
      const viewProj = mat4.create();
      mat4.perspectiveReverseZ(viewProj, Math.PI / 3, 16 / 9, 0.1, 500);
      capturedPrepare?.(
        {
          width: 320,
          height: 180,
          camera: { position: [0, -2, 0], near: 0.1, far: 500, viewProj },
        } as never,
        {
          writeUniform: (bytes: Uint8Array) => {
            if (bytes.byteLength === WATER_UNDERWATER_UNIFORM_BYTES) {
              packedUbo = new Float32Array(
                bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + 256),
              );
            }
            return { buffer: 1 as BufferId, offset: 0, length: bytes.byteLength };
          },
          beginBindingSet: () => ({
            bindUniformSlice: () => {},
            bindTexture: () => {},
            bindBuffer: () => {},
            finish: () => 1 as never,
          }),
          bindTexture: () => {},
        } as never,
      );
      expect(Array.from(packedUbo?.slice(20, 24) ?? [])).toEqual([0, 0, 320, 180]);

      // Float16 output surface keeps linear HDR color domain tag
      createdDescs.length = 0;
      water.feature
        .install(mockBuilder, {
          sceneColor: { id: 1, format: 'rgba16float' },
          sceneDepth: { id: 2, format: 'depth32float' },
          currentColor: { id: 16, format: 'rgba16float' },
          outputTarget: { id: 3, format: 'rgba16float' },
          surfaceExtent: { width: 320, height: 180 },
        } as never)
        .unwrap();
      expect(createdDescs[0]?.colorDomain).toBe(COLOR_DOMAIN_LINEAR_HDR);
    } finally {
      smaa.dispose();
      slots.dispose();
      water.dispose();
    }
  });

  it('removes preExposure scaling in post-tonemap display domain while preserving meniscusColor * phase on hardware WebGPU', async () => {
    const lowPreExp = await renderPostTonemapUnderwaterOnDawn({
      preExposureSlotValue: 0.25,
      sunDir: [0, 0, -1],
      eyeY: -3.0,
      deviceZ: 0.01,
    });
    const highPreExp = await renderPostTonemapUnderwaterOnDawn({
      preExposureSlotValue: 4.0,
      sunDir: [0, 0, -1],
      eyeY: -3.0,
      deviceZ: 0.01,
    });
    expect(Array.from(lowPreExp)).toEqual(Array.from(highPreExp));

    // At the waterline (eyeY = 0.0 m), meniscusColor * phase produces stronger forward scattering toward sun ([0,0,-1]) than away ([0,0,1])
    const meniscusTowardSun = await renderPostTonemapUnderwaterOnDawn({
      preExposureSlotValue: 3.5,
      sunDir: [0, 0, -1],
      eyeY: 0.0,
      deviceZ: 0.02,
    });
    const meniscusAwayFromSun = await renderPostTonemapUnderwaterOnDawn({
      preExposureSlotValue: 0.5,
      sunDir: [0, 0, 1],
      eyeY: 0.0,
      deviceZ: 0.02,
    });
    const midPx = (8 * 16 + 8) * 4;
    expect(meniscusTowardSun[midPx + 2] ?? 0).toBeGreaterThan(
      (meniscusAwayFromSun[midPx + 2] ?? 0) + 25,
    );
  });
});
