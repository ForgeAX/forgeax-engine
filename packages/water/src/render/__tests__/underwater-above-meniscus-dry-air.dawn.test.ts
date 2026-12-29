import { mat4 } from '@forgeax/engine-math';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { preprocessWaterWgslModule, WATER_UNDERWATER_WGSL } from '../../shaders/embedded.js';
import {
  createWaterAdvancedKernelFeature,
  WATER_UNDERWATER_UNIFORM_BYTES,
} from '../water-advanced-feature.js';

describe('Underwater split-waterline above-meniscus dry-air guard on hardware WebGPU', () => {
  it('keeps virtual meniscus nearPlaneM anchored at 0.10 m across arbitrary hardware Camera.near values unless explicitly overridden', () => {
    const mockAssets = {
      nativeGpuDevice: () => undefined,
      getTexture: () => undefined,
      getBuffer: () => undefined,
      createTexture: () => ok(1),
      createBuffer: () => ok(1),
      writeBuffer: () => ok(undefined),
      writeTexture: () => ok(undefined),
      updateBuffer: () => ok(undefined),
      updateTexture: () => ok(undefined),
      destroyTexture: () => {},
      destroyBuffer: () => {},
      registerShaderProgram: () => ok(1),
      destroyShaderProgram: () => {},
    };
    const handle = createWaterAdvancedKernelFeature(mockAssets as never, {
      hdrFormat: 'rgba16float',
      supportsMsaaDepth: true,
    }).unwrap();

    let capturedPrepare: ((frame: unknown, res: unknown) => void) | undefined;
    handle.feature.install(
      {
        createTexture: (name: string, desc: { format: string }) =>
          ok({
            kind: 'graph-texture',
            id: 1,
            name,
            origin: 'transient',
            format: desc.format,
          } as never),
        view: (tex: unknown) => tex as never,
        addRasterPass: (
          _name: string,
          spec: { prepare?: (frame: unknown, res: unknown) => void },
        ) => {
          capturedPrepare = spec.prepare;
          return ok(undefined);
        },
      } as never,
      {
        sceneColor: { id: 1, format: 'rgba16float' },
        sceneDepth: { id: 2, format: 'depth32float' },
        currentColor: { id: 1, format: 'rgba16float' },
      } as never,
    );

    const readVirtualNear = (cameraNear: number, explicitNear?: number): number => {
      let outNear = -1;
      handle.setParams({
        active: true,
        cameraUnderwater: true,
        waterLevelM: 0,
        ...(explicitNear !== undefined ? { nearPlaneM: explicitNear } : {}),
      } as never);
      const vp = mat4.create();
      mat4.perspectiveReverseZ(vp, Math.PI / 3, 16 / 9, cameraNear, 1000);
      capturedPrepare?.(
        {
          width: 640,
          height: 360,
          preExposure: 1.0,
          camera: { position: [0, -0.02, 0], near: cameraNear, far: 1000, viewProj: vp },
        },
        {
          writeUniform: (bytes: Uint8Array) => {
            if (bytes.byteLength === WATER_UNDERWATER_UNIFORM_BYTES) {
              outNear =
                new Float32Array(
                  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + 256),
                )[19] ?? -1;
            }
            return { buffer: 1, offset: 0, length: bytes.byteLength };
          },
          beginBindingSet: () => ({
            bindUniformSlice: () => {},
            bindTexture: () => {},
            bindBuffer: () => {},
            build: () => ok(1),
            finish: () => 1,
          }),
          bindTexture: () => {},
          finishBindingSet: () => ok(1),
        },
      );
      return outNear;
    };

    expect(readVirtualNear(0.05)).toBeCloseTo(0.1, 6);
    expect(readVirtualNear(0.08)).toBeCloseTo(0.1, 6);
    expect(readVirtualNear(0.18)).toBeCloseTo(0.1, 6);
    expect(readVirtualNear(0.8)).toBeCloseTo(0.1, 6);
    expect(readVirtualNear(0.18, 0.12)).toBeCloseTo(0.12, 6);
    handle.dispose();
  });

  it('evaluates underwaterAlpha = 0 above the meniscus while preserving submerged seabed Beer-Lambert absorption on hardware WebGPU', async () => {
    expect(WATER_UNDERWATER_WGSL).not.toContain(
      'else if (surfaceSample.valid && cameraSubmergedM > 0.0',
    );

    const adapter = await navigator.gpu?.requestAdapter();
    if (!adapter) throw new Error('WebGPU adapter required');
    const device = await adapter.requestDevice();

    const w = 8;
    const h = 32;
    const hwNearM = 0.08;
    const virtualNearM = 0.1;
    const farM = 200.0;
    const fovY = Math.PI / 2;
    const camPos: [number, number, number] = [0, -0.015, 0];
    const vp = mat4.create();
    const proj = mat4.create();
    const view = mat4.create();
    mat4.perspectiveReverseZ(proj, fovY, 1.0, hwNearM, farM);
    mat4.lookAt(view, camPos, [0, -0.015, -1], [0, 1, 0]);
    mat4.multiply(vp, proj, view);
    const invVp = mat4.create();
    mat4.invert(invVp, vp);

    const colorTex = device.createTexture({
      size: [w, h],
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    const outTex = device.createTexture({
      size: [w, h],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const depthTex = device.createTexture({
      size: [w, h],
      format: 'depth32float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    const waterInfoTex = device.createTexture({
      size: [1, 1],
      format: 'rgba32float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture(
      { texture: waterInfoTex },
      new Float32Array([0.5, 0.5, 1.0, 0.0]),
      { bytesPerRow: 16 },
      [1, 1],
    );

    const initMod = device.createShaderModule({
      code: `
struct Out { @builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32> };
@vertex fn vs(@builtin(vertex_index) vi: u32) -> Out {
  let x = f32((vi << 1u) & 2u);
  let y = f32(vi & 2u);
  return Out(vec4<f32>(x * 2.0 - 1.0, 1.0 - y * 2.0, 0.0, 1.0), vec2<f32>(x, y));
}
struct FragOut { @location(0) color: vec4<f32>, @builtin(frag_depth) depth: f32 };
@fragment fn fs(in: Out) -> FragOut {
  let viewZ = select(4.0 + (in.uv.y - 0.52) * 16.0, 20.0, in.uv.y < 0.52);
  let devZ = (0.08 * 200.0 / (200.0 - 0.08)) / viewZ - (0.08 / (200.0 - 0.08));
  return FragOut(vec4<f32>(0.8, 0.8, 0.8, 1.0), clamp(devZ, 1e-5, 0.9999));
}
`,
    });
    const initPipe = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: initMod, entryPoint: 'vs' },
      fragment: { module: initMod, entryPoint: 'fs', targets: [{ format: 'rgba16float' }] },
      depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' },
    });

    const uboBytes = new ArrayBuffer(256);
    const uF32 = new Float32Array(uboBytes);
    uF32.set(invVp, 0);
    uF32.set([camPos[0], camPos[1], camPos[2], virtualNearM], 16);
    uF32.set([0, 0, w, h], 20);
    uF32.set([0.0, 10.0, 2.0, 1.0], 24);
    uF32.set([0.45, 0.08, 0.03, 1.0], 28);
    uF32.set([0.1, 0.8, 0.65, 0.02], 32);
    uF32.set([0.02, 0.1, 0.15, 50.0], 36);
    uF32.set([0.08, 1.2, 1.6, 1.0], 40);
    uF32.set([0.005, 0.5, 0.002, 0.0005], 44);
    uF32.set([0.0, 1.0, 0.0, 0.2], 48);
    uF32.set([0.25, 1.0, 0.0, 0.0], 52);

    const ubo = device.createBuffer({
      size: 256,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(ubo, 0, uboBytes);

    const zoneBuf = device.createBuffer({
      size: 48,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(
      zoneBuf,
      0,
      new Float32Array([0, 0, 256, 256, -10, 10, -20, 0, 1, 0, 0, 1]),
    );

    const bodyBytes = new ArrayBuffer(128);
    const bodyI32 = new Int32Array(bodyBytes);
    const bodyF32 = new Float32Array(bodyBytes);
    bodyI32.set([-1, 0, 0, 6], 16);
    bodyF32.set([2.0, 0.0, 10.0, 10.24], 20);
    const bodyBuf = device.createBuffer({
      size: 128,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(bodyBuf, 0, bodyBytes);

    const waveBuf = device.createBuffer({
      size: 32,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });

    const uwMod = device.createShaderModule({
      code: preprocessWaterWgslModule(WATER_UNDERWATER_WGSL, new Set(), true),
    });
    const uwPipe = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: uwMod, entryPoint: 'vs_main' },
      fragment: { module: uwMod, entryPoint: 'fs_main', targets: [{ format: 'rgba8unorm' }] },
    });
    const bg = device.createBindGroup({
      layout: uwPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: ubo } },
        { binding: 1, resource: colorTex.createView() },
        { binding: 2, resource: depthTex.createView() },
        { binding: 3, resource: waterInfoTex.createView() },
        { binding: 4, resource: { buffer: zoneBuf } },
        { binding: 5, resource: { buffer: bodyBuf } },
        { binding: 6, resource: { buffer: waveBuf } },
      ],
    });

    const bytesPerRow = 256;
    const readBuf = device.createBuffer({
      size: bytesPerRow * h,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });

    try {
      const enc = device.createCommandEncoder();
      const p0 = enc.beginRenderPass({
        colorAttachments: [
          {
            view: colorTex.createView(),
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: [0, 0, 0, 1],
          },
        ],
        depthStencilAttachment: {
          view: depthTex.createView(),
          depthLoadOp: 'clear',
          depthStoreOp: 'store',
          depthClearValue: 0,
        },
      });
      p0.setPipeline(initPipe);
      p0.draw(3);
      p0.end();

      const p1 = enc.beginRenderPass({
        colorAttachments: [
          {
            view: outTex.createView(),
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: [0, 0, 0, 1],
          },
        ],
      });
      p1.setPipeline(uwPipe);
      p1.setBindGroup(0, bg);
      p1.draw(3);
      p1.end();

      enc.copyTextureToBuffer({ texture: outTex }, { buffer: readBuf, bytesPerRow }, [w, h]);
      device.queue.submit([enc.finish()]);
      await readBuf.mapAsync(GPUMapMode.READ);
      const pixels = new Uint8Array(readBuf.getMappedRange().slice(0));
      readBuf.unmap();

      const pxAtRow = (row: number) => {
        const off = row * bytesPerRow + 4 * 4;
        return [pixels[off] ?? 0, pixels[off + 1] ?? 0, pixels[off + 2] ?? 0] as const;
      };

      // Row 2 (well above meniscus, submergedNearM < -wetAlphaM): untouched neutral gray (~204, 204, 204)
      const topArch = pxAtRow(2);
      expect(topArch[0]).toBeGreaterThan(200);
      expect(Math.abs(topArch[0] - topArch[1])).toBeLessThanOrEqual(2);
      expect(Math.abs(topArch[0] - topArch[2])).toBeLessThanOrEqual(2);

      // Row 20..28 (submerged sloping seabed): red channel strongly absorbed (< 95) and monotonic
      const seabedNear = pxAtRow(20);
      const seabedFar = pxAtRow(28);
      expect(seabedNear[0]).toBeLessThan(95);
      expect(seabedFar[0]).toBeLessThanOrEqual(seabedNear[0]);
    } finally {
      readBuf.destroy();
      ubo.destroy();
      zoneBuf.destroy();
      bodyBuf.destroy();
      waveBuf.destroy();
      colorTex.destroy();
      outTex.destroy();
      depthTex.destroy();
      waterInfoTex.destroy();
      device.destroy();
    }
  });
});
