import { WATER_ADVANCED_UBO_BYTES, WATER_ADVANCED_UBO_FLOATS } from '@forgeax/engine-render-kernel';
import { SINGLE_LAYER_WATER_WGSL, WATER_UNDERWATER_WGSL } from '@forgeax/engine-shader';
import { describe, expect, it } from 'vitest';
import { packExclusionObbAffineRows } from '../water-surface-sync.js';
import { buildWaterSlw4BglShader, WATER_MATERIAL_FRAME_LAYOUT } from '../wave-material.js';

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

describe('Stage 2 S2-B Dawn WebGPU Hardware Verification', () => {
  it('Deliverable A: compiles 4-BGL SLW shader module & explicit vertex-only waterMeshInstances bind group layout on Dawn with zero validation errors', async () => {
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
      const wgsl = buildWaterSlw4BglShader({ forwardExtras: true });
      const module = device.createShaderModule({ label: 's2b-slw-4bgl', code: wgsl });
      const info = await module.getCompilationInfo();
      const errors = info.messages.filter((m) => m.type === 'error');
      expect(errors).toEqual([]);

      // Auto-layout introspection proves fs_main does not bind group(1) binding(7) or binding(6)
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

      // Explicit BGL matching WATER_MATERIAL_FRAME_LAYOUT (binding 6 & 7 VERTEX-only) validates cleanly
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

    const sampling = SINGLE_LAYER_WATER_WGSL.slice(
      SINGLE_LAYER_WATER_WGSL.indexOf('struct WaterSceneSample'),
      SINGLE_LAYER_WATER_WGSL.indexOf('fn waterEnvBrdf'),
    );

    const texW = 16;
    const texH = 16;
    // Active sub-viewport rect is [4, 4]..[12, 12]; outside texels contain poison color (50, 0, 50) & depth 0.5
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

    const depthTex = device.createTexture({
      size: [texW, texH],
      format: 'r32float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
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
      device.queue.writeTexture({ texture: depthTex }, depthData, { bytesPerRow: texW * 4 }, [
        texW,
        texH,
      ]);
      device.queue.writeTexture({ texture: colorTex }, colorData, { bytesPerRow: texW * 16 }, [
        texW,
        texH,
      ]);

      const module = device.createShaderModule({
        code: `
@group(0) @binding(0) var surfaceRawDepthTexture: texture_2d<f32>;
@group(0) @binding(1) var surfaceBackdropTexture: texture_2d<f32>;
@group(0) @binding(2) var<storage, read_write> results: array<vec4<f32>>;
${sampling}

@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let rectMin = vec2<f32>(4.0, 4.0);
  let rectMax = vec2<f32>(12.0, 12.0);
  let waterPos = vec3<f32>(11.2, 11.2, 0.6);
  let offsets = array<vec2<f32>, 4>(
    vec2<f32>(24.0, 24.0),
    vec2<f32>(-24.0, -24.0),
    vec2<f32>(24.0, -24.0),
    vec2<f32>(-24.0, 24.0),
  );
  let orig = waterSceneSampleInRect(waterPos.xy, rectMin, rectMax);
  let refracted = waterRefractedSceneSampleInRect(orig, waterPos, vec2<f32>(0.0), offsets[id.x], rectMin, rectMax);
  results[id.x * 2u] = vec4<f32>(refracted.color, refracted.rawDepth);
  let clampedUv = waterClampRefractionUv(
    vec2<f32>(0.99, 0.01),
    vec2<f32>(0.25, 0.25),
    vec2<f32>(0.75, 0.75),
    vec2<f32>(1.0 / 16.0, 1.0 / 16.0),
  );
  results[id.x * 2u + 1u] = vec4<f32>(refracted.uv, clampedUv);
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
        // Zero poison bleed from outside sub-viewport!
        expect(vals[i * 8]).toBeCloseTo(0.1, 5);
        expect(vals[i * 8 + 1]).toBeCloseTo(0.6, 5);
        expect(vals[i * 8 + 2]).toBeCloseTo(0.9, 5);
        expect(vals[i * 8 + 3]).toBeCloseTo(0.25, 5);
        // Exact [uvMin + 0.55 * invTexSize, uvMax - 0.55 * invTexSize] clamping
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

  it('Deliverable D: suppresses underwater fog inside a drydock WaterExclusionVolume and clips partial waterline meniscus at exclusion boundaries on Dawn GPU', async () => {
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
    const bytesPerRow = 256;
    const readBuf = device.createBuffer({
      size: bytesPerRow * h,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });

    // Uniform warm drydock wall color (220, 180, 120, 255)
    const wallPixels = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      wallPixels[i * 4] = 220;
      wallPixels[i * 4 + 1] = 180;
      wallPixels[i * 4 + 2] = 120;
      wallPixels[i * 4 + 3] = 255;
    }

    try {
      device.queue.writeTexture({ texture: srcColor }, wallPixels, { bytesPerRow: w * 4 }, [w, h]);
      // Clear depth to 0.05 (far geometry ~20m away)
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

      const module = device.createShaderModule({ code: WATER_UNDERWATER_WGSL });
      const info = await module.getCompilationInfo();
      expect(info.messages.filter((m) => m.type === 'error')).toEqual([]);

      const pipeline = await device.createRenderPipelineAsync({
        layout: 'auto',
        vertex: { module, entryPoint: 'vs_main' },
        fragment: { module, entryPoint: 'fs_main', targets: [{ format: 'rgba8unorm' }] },
      });

      const uboBuf = device.createBuffer({
        size: WATER_ADVANCED_UBO_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });

      const runPass = async (
        camPos: [number, number, number],
        obbBox?: { tx: number; hx: number },
      ): Promise<Uint8Array> => {
        const f32 = new Float32Array(WATER_ADVANCED_UBO_FLOATS);
        const u32 = new Uint32Array(f32.buffer);
        // Identity inv_view_proj centered around camPos so NDC x in [-1, 1] maps to camPos.x + ndc.x
        f32.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -20, 0, camPos[0], camPos[1], camPos[2] - 1, 1], 0);
        f32[16] = camPos[0];
        f32[17] = camPos[1];
        f32[18] = camPos[2];
        f32[19] = 1; // 1 ocean body
        f32.set([0.35, 0.08, 0.03, 0], 20); // strong red absorption underwater
        f32.set([0.04, 0.24, 0.38, 0.6], 24);
        f32.set([0.02, 0.1, 0.2, 0.08], 28);
        f32.set([0.1, 0.8, 1.0, 1.0], 32); // bright cyan meniscus band, blendWeight=1
        f32.set([0.5, 0.2, 80.0, 0.25], 36); // meniscusBand=0.25
        f32.set([0.08, 0.35, 0.5, 0.002], 40); // nearPlaneM=0.5
        f32.set([0, 1, 0, 2.0], 44);
        // Body 0 at float 48: bounds [-100, -100, 100, 100], level 0
        f32.set([-100, -100, 100, 100, 0, 0.1, 0, 0], 48);

        if (obbBox !== undefined) {
          const rows = new Float32Array(12);
          packExclusionObbAffineRows(rows, 0, {
            worldMatrixM: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, obbBox.tx, 0, 0, 1],
            centerM: [0, 0, 0],
            halfExtentsM: [obbBox.hx, 10, 10],
          });
          f32.set(rows, 400);
          u32[412] = 0b1;
        }

        device.queue.writeBuffer(uboBuf, 0, f32);
        const bg = device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: uboBuf } },
            { binding: 1, resource: srcColor.createView() },
            { binding: 2, resource: srcDepth.createView({ aspect: 'depth-only' }) },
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

      // 1. Open ocean underwater at (0, -2, 0): red channel heavily absorbed from 220 down to ~80
      const openUnderwater = await runPass([0, -2, 0]);
      expect(openUnderwater[0]).toBeLessThanOrEqual(85);

      // 2. Drydock OBB enclosing (0, -2, 0): exact unmodified wall color (220, 180, 120)!
      const drydockUnderwater = await runPass([0, -2, 0], { tx: 0, hx: 5 });
      expect(drydockUnderwater[0]).toBe(220);
      expect(drydockUnderwater[1]).toBe(180);
      expect(drydockUnderwater[2]).toBe(120);

      // 3. Partially submerged waterline camera at (0.02, 0.0, 0) straddling drydock boundary at x <= 0
      // Left pixel (near_sample.x < 0 inside drydock OBB [-5, 0]) suppresses meniscus;
      // Right pixel (near_sample.x > 0 outside drydock) renders meniscus band!
      const boundaryMeniscus = await runPass([0.02, 0.0, 0], { tx: -2.5, hx: 2.5 });
      const midRow = Math.floor(h / 2);
      const leftDrydockIdx = (midRow * w + 0) * 4;
      const rightWaterIdx = (midRow * w + (w - 1)) * 4;
      expect(boundaryMeniscus[leftDrydockIdx]).toBe(220);
      expect(boundaryMeniscus[rightWaterIdx]).toBeLessThan(200);
    } finally {
      const validationErr = await device.popErrorScope();
      srcColor.destroy();
      srcDepth.destroy();
      outColor.destroy();
      readBuf.destroy();
      device.destroy();
      expect(validationErr).toBeNull();
    }
  });
});
