import { World } from '@forgeax/engine-ecs';
import { createPlaneGeometry } from '@forgeax/engine-geometry';
import { Camera, Materials, MeshFilter, MeshRenderer } from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import type { TextureAsset } from '@forgeax/engine-types';
import { numMipLevels } from '@forgeax/engine-types';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { assert, expect, it, vi } from 'vitest';
import { drawReadyFrame } from '../../../../../scripts/test/ready-render-frame.mjs';
import { constructRuntimeRendererHost } from '../../internal-renderer-host-shim';
import { offscreenCanvas } from '../hdr-evidence.fixture';
import { shaderManifestUrl } from '../shader-manifest-url.fixture';

const manifestUrl = shaderManifestUrl(await buildEngineShaderTemplateManifest());

it.each([
  ['rgba8unorm-srgb', 1, 188, false],
  ['rgba8unorm', 1, 128, false],
  ['rgba8unorm-srgb', 2, 188, true],
  ['rgba8unorm', 2, 128, true],
  ['rgba8unorm', 100, 64, false],
  ['rgba8unorm', 256, 128, true],
] as const)(
  'uploads %s at width %i with byte %i and generated mips %s',
  async (format, width, value, mipmap) => {
    const expectedMips = mipmap ? numMipLevels({ width, height: width }) : 1;
    let uploadedTexture: GPUTexture | undefined;
    let capturedRawDevice: GPUDevice | undefined;
    const errors: string[] = [];
    const target = offscreenCanvas(64);
    const constructed = await constructRuntimeRendererHost(
      target.canvas,
      {
        gpuDeviceObserver: {
          deviceCreated(raw) {
            capturedRawDevice = raw;
            raw.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
            const originalCreateTexture = raw.createTexture.bind(raw);
            raw.createTexture = (desc: GPUTextureDescriptor) => {
              const size = desc.size as GPUExtent3DDictStrict | readonly number[];
              const w = Array.isArray(size) ? size[0] : (size as GPUExtent3DDictStrict).width;
              const h = Array.isArray(size) ? size[1] : (size as GPUExtent3DDictStrict).height;
              const layers = Array.isArray(size)
                ? (size[2] ?? 1)
                : ((size as GPUExtent3DDictStrict).depthOrArrayLayers ?? 1);
              const mips = desc.mipLevelCount ?? 1;
              const isMatch =
                w === width &&
                h === width &&
                layers === 1 &&
                desc.format === format &&
                mips === expectedMips &&
                (desc.label?.includes('tex') ?? true);
              const patched = isMatch
                ? { ...desc, usage: desc.usage | GPUTextureUsage.COPY_SRC }
                : desc;
              const tex = originalCreateTexture(patched);
              if (isMatch) uploadedTexture = tex;
              return tex;
            };
          },
        },
      },
      { shaderManifestUrl: manifestUrl },
    );
    assert(constructed.ok, constructed.ok ? undefined : String(constructed.error));
    const { renderer, assets } = constructed.value;
    const raw = capturedRawDevice;
    assert(raw);
    raw.pushErrorScope('validation');
    let validationPopped = false;
    let readback: GPUBuffer | undefined;
    try {
      const bytes = new Uint8Array(width * width * 4);
      for (let offset = 0; offset < bytes.length; offset += 4)
        bytes.set([value, value, value, 255], offset);
      const source: TextureAsset = {
        kind: 'texture',
        shape: { viewDimension: '2d', extent: { width, height: width } },
        format,
        colorSpace: format.endsWith('-srgb') ? 'srgb' : 'linear',
        data: bytes,
        mips: mipmap ? { kind: 'generate' } : { kind: 'none' },
      };
      const texHandle = assets.create(source).unwrap();
      const meshHandle = assets.create(createPlaneGeometry(2, 2).unwrap()).unwrap();
      const matHandle = assets
        .create(Materials.standard({ baseColor: [1, 1, 1, 1], baseColorTexture: texHandle }))
        .unwrap();

      const world = new World({ assets });
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 3] } },
          {
            component: Camera,
            data: { fov: Math.PI / 3, aspect: 1, near: 0.1, far: 50, antialias: 0, bloom: 0 },
          },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: {} },
          { component: MeshFilter, data: { assetHandle: meshHandle } },
          { component: MeshRenderer, data: { materials: [matHandle] } },
        )
        .unwrap();
      const lease = renderer.attach(world);
      assert(lease.ok);

      world.update(1 / 60).unwrap();
      await drawReadyFrame(renderer, { source: lease.value });
      assert(uploadedTexture, 'uploaded user TextureAsset must materialize on the Dawn device');

      const write = vi.spyOn(raw.queue, 'writeTexture');
      for (let frame = 0; frame < 60; frame++) {
        world.update(1 / 60).unwrap();
        const drawn = renderer.draw({ source: lease.value });
        assert(drawn.ok);
        assert((await drawn.value.completed).ok);
      }
      const userTextureWrites = write.mock.calls.filter(
        (call) => call[0]?.texture === uploadedTexture,
      );
      expect(userTextureWrites).toEqual([]);
      write.mockRestore();

      const mipLevel = expectedMips - 1;
      const extent = Math.max(1, width >> mipLevel);
      const bytesPerRow = Math.ceil((extent * 4) / 256) * 256;
      readback = raw.createBuffer({
        size: bytesPerRow * extent,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      const encoder = raw.createCommandEncoder();
      encoder.copyTextureToBuffer(
        { texture: uploadedTexture, mipLevel },
        { buffer: readback, bytesPerRow, rowsPerImage: extent },
        { width: extent, height: extent, depthOrArrayLayers: 1 },
      );
      raw.queue.submit([encoder.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      const pixels = new Uint8Array(readback.getMappedRange());
      for (let y = 0; y < extent; y++)
        for (let x = 0; x < extent; x++) {
          const offset = y * bytesPerRow + x * 4;
          for (let channel = 0; channel < 3; channel++)
            expect(Math.abs((pixels[offset + channel] ?? -1000) - value)).toBeLessThanOrEqual(1);
          expect(pixels[offset + 3]).toBe(255);
        }
      readback.unmap();
      await raw.queue.onSubmittedWorkDone();
      expect(await raw.popErrorScope()).toBeNull();
      validationPopped = true;
      expect(errors).toEqual([]);
    } finally {
      readback?.destroy();
      if (!validationPopped) await raw.popErrorScope();
      await renderer.dispose();
      target.destroy();
    }
  },
  60_000,
);
