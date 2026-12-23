import { describe, expect, it } from 'vitest';
import { WATER_CONTENT_TEXTURE_BINDINGS } from '../../content.js';
import { createWaterMaterialAsset } from '../../material-family.js';
import { WATER_UNDERWATER_WGSL } from '../../shaders/embedded.js';
import { compileSingleLayerWaterProgramSet } from '../slw-material-lowering.js';
import { WATER_UNDERWATER_UNIFORM_BYTES } from '../water-advanced-feature.js';
import { WATER_MATERIAL_FRAME_LAYOUT } from '../wave-material.js';

function mapVisibility(vis: 'vertex' | 'fragment' | 'vertex-fragment'): GPUShaderStageFlags {
  if (vis === 'vertex') return GPUShaderStage.VERTEX;
  if (vis === 'fragment') return GPUShaderStage.FRAGMENT;
  return GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
}

function createGroup1BindGroupLayout(device: GPUDevice): GPUBindGroupLayout {
  const entries: GPUBindGroupLayoutEntry[] = [
    {
      binding: 0,
      visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
      buffer: { type: 'uniform' },
    },
  ];
  for (const entry of WATER_MATERIAL_FRAME_LAYOUT) {
    const visibility = mapVisibility(entry.visibility);
    if (entry.kind === 'read-only-storage-buffer') {
      entries.push({ binding: entry.binding, visibility, buffer: { type: 'read-only-storage' } });
    } else if (entry.kind === 'uniform-buffer') {
      entries.push({ binding: entry.binding, visibility, buffer: { type: 'uniform' } });
    } else if (entry.kind === 'sampler-filtering') {
      entries.push({ binding: entry.binding, visibility, sampler: { type: 'filtering' } });
    } else if (entry.kind === 'texture-depth-2d') {
      entries.push({ binding: entry.binding, visibility, texture: { sampleType: 'depth' } });
    } else {
      entries.push({ binding: entry.binding, visibility, texture: { sampleType: 'float' } });
    }
  }
  return device.createBindGroupLayout({ label: 's2b-slw-group1', entries });
}

async function seedDepthTexture(
  device: GPUDevice,
  width: number,
  height: number,
  depths: Float32Array,
): Promise<GPUTexture> {
  const depthTex = device.createTexture({
    size: [width, height],
    format: 'depth32float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  });
  const seedBuf = device.createBuffer({
    size: Math.max(16, depths.byteLength),
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(seedBuf, 0, depths);
  try {
    const mod = device.createShaderModule({
      code: `
@group(0) @binding(0) var<storage, read> depths: array<f32>;
@vertex fn vs(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4<f32> {
  let p = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  return vec4<f32>(p[idx], 0.0, 1.0);
}
@fragment fn fs(@builtin(position) pos: vec4<f32>) -> @builtin(frag_depth) f32 {
  let px = u32(pos.y) * ${width}u + u32(pos.x);
  return depths[px];
}`,
    });
    const pipe = await device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module: mod, entryPoint: 'vs' },
      fragment: { module: mod, entryPoint: 'fs', targets: [] },
      depthStencil: {
        format: 'depth32float',
        depthWriteEnabled: true,
        depthCompare: 'always',
      },
    });
    const bg = device.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: seedBuf } }],
    });
    const enc = device.createCommandEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [],
      depthStencilAttachment: {
        view: depthTex.createView(),
        depthClearValue: 0,
        depthLoadOp: 'clear',
        depthStoreOp: 'store',
      },
    });
    pass.setPipeline(pipe);
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
    device.queue.submit([enc.finish()]);
  } finally {
    seedBuf.destroy();
  }
  return depthTex;
}

describe('Stage 2 S2-B Dawn WebGPU Hardware Verification', () => {
  it('Deliverable A: compiles 4-BGL SLW shader module & explicit vertex-only waves/waterMeshInstances bind group layout on Dawn with maxStorageBuffersPerShaderStage=10', async () => {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error('S2-B Dawn test requires a WebGPU adapter');
    const device = await adapter.requestDevice({
      requiredLimits: {
        maxSampledTexturesPerShaderStage: Math.min(
          adapter.limits.maxSampledTexturesPerShaderStage,
          32,
        ),
        maxStorageBuffersPerShaderStage: Math.min(
          adapter.limits.maxStorageBuffersPerShaderStage,
          10,
        ),
      },
    });
    const uncaptured: string[] = [];
    device.addEventListener('uncapturederror', (e) => uncaptured.push(e.error.message));
    device.pushErrorScope('validation');

    try {
      const oceanMat = createWaterMaterialAsset({
        kind: 'ocean',
        textures: WATER_CONTENT_TEXTURE_BINDINGS,
      });
      const wgsl = compileSingleLayerWaterProgramSet({
        asset: oceanMat,
        vertexMode: 'quadtree',
        forwardExtras: true,
      }).forwardWgsl;
      const module = device.createShaderModule({ label: 's2b-slw-4bgl', code: wgsl });
      const info = await module.getCompilationInfo();
      const errors = info.messages.filter((m) => m.type === 'error');
      expect(errors).toEqual([]);

      const autoFsPipeline = await device.createRenderPipelineAsync({
        layout: 'auto',
        vertex: {
          module,
          entryPoint: 'vs_main',
          buffers: [
            {
              arrayStride: 48,
              attributes: [
                { shaderLocation: 0, offset: 0, format: 'float32x3' },
                { shaderLocation: 1, offset: 12, format: 'float32x3' },
                { shaderLocation: 2, offset: 24, format: 'float32x2' },
                { shaderLocation: 3, offset: 32, format: 'float32x4' },
              ],
            },
          ],
        },
        fragment: {
          module,
          entryPoint: 'fs_main',
          targets: [{ format: 'rgba16float' }],
        },
      });
      expect(autoFsPipeline).toBeDefined();

      const group1Bgl = createGroup1BindGroupLayout(device);
      expect(group1Bgl).toBeDefined();
    } finally {
      const validationErr = await device.popErrorScope();
      device.destroy();
      expect(validationErr).toBeNull();
      expect(uncaptured).toEqual([]);
    }
  });

  it('Deliverable C: clamps distorted SLW refraction color & depth taps strictly inside active DRS / sub-viewport 0.55-texel guard band on Dawn GPU', async () => {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error('S2-B DRS refraction test requires Dawn');
    const device = await adapter.requestDevice();
    device.pushErrorScope('validation');

    const oceanMat = createWaterMaterialAsset({
      kind: 'ocean',
      textures: WATER_CONTENT_TEXTURE_BINDINGS,
    });
    const forwardWgsl = compileSingleLayerWaterProgramSet({
      asset: oceanMat,
      forwardExtras: false,
    }).forwardWgsl;
    const samplingStart = forwardWgsl.indexOf('struct WaterSceneSample');
    const samplingEnd = forwardWgsl.indexOf('const SLW_FOUR_PI', samplingStart);
    const sampling = forwardWgsl.slice(samplingStart, samplingEnd);

    const texW = 16;
    const texH = 16;
    // Active sub-viewport rect is [4, 4]..[12, 12]; outside texels contain poison color (50, 0, 50) & closer foreground depth
    const colorData = new Float32Array(texW * texH * 4);
    const depthData = new Float32Array(texW * texH);
    for (let y = 0; y < texH; y++) {
      for (let x = 0; x < texW; x++) {
        const inside = x >= 4 && x < 12 && y >= 4 && y < 12;
        const idx = (y * texW + x) * 4;
        colorData[idx] = inside ? 0.1 : 50.0;
        colorData[idx + 1] = inside ? 0.6 : 0.0;
        colorData[idx + 2] = inside ? 0.9 : 50.0;
        colorData[idx + 3] = 1.0;
        depthData[y * texW + x] = inside ? 0.25 : 0.3;
      }
    }

    const depthTex = await seedDepthTexture(device, texW, texH, depthData);
    const colorTex = device.createTexture({
      size: [texW, texH],
      format: 'rgba32float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const outBytes = 8 * 4 * 4;
    const outBuf = device.createBuffer({
      size: outBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    const readBuf = device.createBuffer({
      size: outBytes,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });

    try {
      device.queue.writeTexture({ texture: colorTex }, colorData, { bytesPerRow: texW * 16 }, [
        texW,
        texH,
      ]);

      const module = device.createShaderModule({
        code: `
@group(0) @binding(0) var slwOpaqueRawDepthTexture: texture_depth_2d;
@group(0) @binding(1) var t_scene_backdrop: texture_2d<f32>;
@group(0) @binding(2) var<storage, read_write> results: array<vec4<f32>>;
${sampling}

@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let projection = vec4<f32>(0.1, 100.0, 0.0, 0.0);
  let rectMin = vec2<f32>(4.0, 4.0);
  let rectMax = vec2<f32>(12.0, 12.0);
  let waterPos = vec2<f32>(11.2, 11.2);
  let waterDepthM = waterConvertFromDeviceZ(0.6, projection);
  let offsets = array<vec2<f32>, 4>(
    vec2<f32>(24.0, 24.0),
    vec2<f32>(-24.0, -24.0),
    vec2<f32>(24.0, -24.0),
    vec2<f32>(-24.0, 24.0),
  );
  let orig = waterSceneSampleInRect(waterPos, rectMin, rectMax);
  let refracted = waterRefractedSceneSampleBilateralInRect(
    orig,
    waterPos,
    waterDepthM,
    0.0,
    offsets[id.x],
    projection,
    rectMin,
    rectMax,
  );
  results[id.x * 2u] = vec4<f32>(refracted.color, refracted.rawDepth);
  let clampedPos = waterClampSubViewportRectPos(
    vec2<f32>(0.99 * 16.0, 0.01 * 16.0),
    rectMin,
    rectMax,
    vec2<f32>(16.0, 16.0),
  ) / 16.0;
  results[id.x * 2u + 1u] = vec4<f32>(refracted.uv, clampedPos);
}`,
      });

      const pipeline = await device.createComputePipelineAsync({
        layout: 'auto',
        compute: { module, entryPoint: 'main' },
      });
      const bg = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: depthTex.createView() },
          { binding: 1, resource: colorTex.createView() },
          { binding: 2, resource: { buffer: outBuf } },
        ],
      });
      const enc = device.createCommandEncoder();
      const pass = enc.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(4);
      pass.end();
      enc.copyBufferToBuffer(outBuf, 0, readBuf, 0, outBytes);
      device.queue.submit([enc.finish()]);

      await readBuf.mapAsync(GPUMapMode.READ);
      const vals = new Float32Array(readBuf.getMappedRange()).slice();
      readBuf.unmap();

      for (let i = 0; i < 4; i++) {
        expect(vals[i * 8]).toBeCloseTo(0.1, 5);
        expect(vals[i * 8 + 1]).toBeCloseTo(0.6, 5);
        expect(vals[i * 8 + 2]).toBeCloseTo(0.9, 5);
        expect(vals[i * 8 + 3]).toBeCloseTo(0.25, 5);
        expect(vals[i * 8 + 6]).toBeCloseTo(0.75 - 0.55 / 16, 5);
        expect(vals[i * 8 + 7]).toBeCloseTo(0.25 + 0.55 / 16, 5);
      }
    } finally {
      const validationErr = await device.popErrorScope();
      depthTex.destroy();
      colorTex.destroy();
      outBuf.destroy();
      readBuf.destroy();
      device.destroy();
      expect(validationErr).toBeNull();
    }
  });

  it('Deliverable D: suppresses underwater fog inside a drydock WaterInfo exclusion region and clips partial waterline meniscus at exclusion boundaries on Dawn GPU', async () => {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error('S2-B drydock underwater test requires Dawn');
    const device = await adapter.requestDevice();
    device.pushErrorScope('validation');

    const w = 16;
    const h = 8;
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
      size: [16, 16],
      format: 'rgba32float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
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
    const bytesPerRow = 256;
    const readBuf = device.createBuffer({
      size: bytesPerRow * h,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    const uboBuf = device.createBuffer({
      size: WATER_UNDERWATER_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    const wallPixels = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      wallPixels[i * 4] = 220;
      wallPixels[i * 4 + 1] = 180;
      wallPixels[i * 4 + 2] = 120;
      wallPixels[i * 4 + 3] = 255;
    }

    try {
      device.queue.writeTexture({ texture: srcColor }, wallPixels, { bytesPerRow: w * 4 }, [w, h]);
      const clearEnc = device.createCommandEncoder();
      const depthPass = clearEnc.beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: {
          view: srcDepth.createView(),
          depthClearValue: 0.05,
          depthLoadOp: 'clear',
          depthStoreOp: 'store',
        },
      });
      depthPass.end();
      device.queue.submit([clearEnc.finish()]);

      // Body row 1: USE_WATER_INFO (flag = 1), zone 0
      const bodyBytes = new ArrayBuffer(128);
      const bodyInts = new Int32Array(bodyBytes);
      const bodyFloats = new Float32Array(bodyBytes);
      bodyInts.set([-1, 0, 0, 0], 0);
      bodyInts.set([0, 0, 0, 1], 16);
      bodyFloats.set([20.48, 0.0, 5.12, 10.24], 20);
      device.queue.writeBuffer(bodiesBuf, 0, bodyBytes);

      // Zone: center=(0,0), extent=(20,20), waterMin=-5, waterMax=5, groundMin=-5, hasWaterInfo=1
      device.queue.writeBuffer(
        zoneBuf,
        0,
        new Float32Array([0, 0, 20, 20, -5, 5, -5, 1, 1, 0, 0, 1]),
      );

      const cleanWgsl = WATER_UNDERWATER_WGSL.replace(/^\s*#define_import_path\b[^\n]*\n?/gm, '');
      const module = device.createShaderModule({ code: cleanWgsl });
      const info = await module.getCompilationInfo();
      expect(info.messages.filter((m) => m.type === 'error')).toEqual([]);

      const pipeline = await device.createRenderPipelineAsync({
        layout: 'auto',
        vertex: { module, entryPoint: 'vs_main' },
        fragment: { module, entryPoint: 'fs_main', targets: [{ format: 'rgba8unorm' }] },
      });

      const writeWaterInfo = (drydockRangeX?: readonly [number, number]) => {
        const texels = new Float32Array(16 * 16 * 4);
        for (let y = 0; y < 16; y++) {
          for (let x = 0; x < 16; x++) {
            const worldX = -10 + ((x + 0.5) / 16) * 20;
            const excluded =
              drydockRangeX !== undefined &&
              worldX >= drydockRangeX[0] &&
              worldX <= drydockRangeX[1];
            const base = (y * 16 + x) * 4;
            texels[base] = 0.5;
            texels[base + 1] = 0.5;
            // Water surface Y = 0 -> normalized B = (0 - (-5)) / (5 - (-5)) = 0.5; excluded B = 0 -> pushed to ground - 2.56m = -7.56m!
            texels[base + 2] = excluded ? 0 : 0.5;
            // Ground Y = -5m -> normalized A = 0
            texels[base + 3] = 0;
          }
        }
        device.queue.writeTexture({ texture: infoTex }, texels, { bytesPerRow: 16 * 16 }, [16, 16]);
      };

      const runPass = async (
        camPos: [number, number, number],
        drydockRangeX?: readonly [number, number],
      ): Promise<Uint8Array> => {
        writeWaterInfo(drydockRangeX);
        const f32 = new Float32Array(WATER_UNDERWATER_UNIFORM_BYTES / 4);
        // Identity-like invViewProj centered around camPos so NDC x in [-1, 1] maps to camPos.x + ndc.x * 2
        f32.set(
          [2, 0, 0, 0, 0, 0.2, 0, 0, 0, 0, 20, 0, camPos[0], camPos[1], camPos[2] - 20.5, 1],
          0,
        );
        f32.set([camPos[0], camPos[1], camPos[2], 0.5], 16); // cameraPosAndNearM
        f32.set([0, 0, w, h], 20); // viewportRectPx
        f32.set([0, 5.12, 20.48, 1.0], 24); // waterLevelAndDepthsM
        f32.set([0.35, 0.08, 0.03, 1.0], 28); // absorptionAndBlendWeight (strong red absorption, blendWeight=1)
        f32.set([0.15, 0.3, 0.25, 0.02], 32); // fogScatterColorAndFogPerM
        f32.set([0.025, 0.1, 0.1875, 2500.0], 36); // fogAmbientColorAndMaxDepthM
        f32.set([0.05, 0.3, 0.4, 1.0], 40); // bandColorAndOpacity
        f32.set([0.05, 0.5, 0.002, 0.5], 44); // meniscusParamsM (wetRadiusM = 0.5m)
        f32.set([0, 1, 0, 0.2], 48); // sunDirAndAniso
        f32.set([0.25, 1.0, 0.0, 0.0], 52); // wetHardnessAndBodyIndex (bodyIndex = 1)

        device.queue.writeBuffer(uboBuf, 0, f32);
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
        const pass = enc.beginRenderPass({
          colorAttachments: [
            {
              view: outColor.createView(),
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: [0, 0, 0, 1],
            },
          ],
        });
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, bg);
        pass.draw(3);
        pass.end();
        enc.copyTextureToBuffer({ texture: outColor }, { buffer: readBuf, bytesPerRow }, [w, h]);
        device.queue.submit([enc.finish()]);
        await readBuf.mapAsync(GPUMapMode.READ);
        const out = new Uint8Array(w * h * 4);
        const mapped = new Uint8Array(readBuf.getMappedRange());
        for (let row = 0; row < h; row++) {
          out.set(mapped.subarray(row * bytesPerRow, row * bytesPerRow + w * 4), row * w * 4);
        }
        readBuf.unmap();
        return out;
      };

      // 1. Open ocean underwater at (0, -2, 0): red channel heavily absorbed from 220 down to < 85
      const openUnderwater = await runPass([0, -2, 0]);
      expect(openUnderwater[0]).toBeLessThanOrEqual(85);

      // 2. Drydock WaterInfo exclusion [-8, 8] enclosing (0, -2, 0): exact unmodified wall color (220, 180, 120)!
      const drydockUnderwater = await runPass([0, -2, 0], [-8, 8]);
      expect(drydockUnderwater[0]).toBe(220);
      expect(drydockUnderwater[1]).toBe(180);
      expect(drydockUnderwater[2]).toBe(120);

      // 3. Partially submerged waterline camera at (0, 0, 0) straddling drydock boundary [-10, 0]:
      // Left pixel (nearWorldPos.x < 0 inside drydock) suppresses meniscus -> 220;
      // Right pixel (nearWorldPos.x > 0 outside drydock) renders meniscus band -> < 150!
      const boundaryMeniscus = await runPass([0, 0, 0], [-10, 0]);
      const midRow = Math.floor(h / 2);
      const leftDrydockIdx = (midRow * w + 0) * 4;
      const rightWaterIdx = (midRow * w + (w - 1)) * 4;
      expect(boundaryMeniscus[leftDrydockIdx]).toBe(220);
      expect(boundaryMeniscus[rightWaterIdx]).toBeLessThan(150);
    } finally {
      const validationErr = await device.popErrorScope();
      srcColor.destroy();
      srcDepth.destroy();
      outColor.destroy();
      infoTex.destroy();
      zoneBuf.destroy();
      bodiesBuf.destroy();
      wavesBuf.destroy();
      readBuf.destroy();
      uboBuf.destroy();
      device.destroy();
      expect(validationErr).toBeNull();
    }
  });
});
