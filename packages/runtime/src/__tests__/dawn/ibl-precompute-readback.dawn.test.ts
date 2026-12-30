// Read back the actual Dawn GPU PMREM cubemap, 2D prefilter atlas, and published
// Sky SH coefficients produced by the production EcsEnvironmentSync + RenderKernel pipeline.
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import {
  Camera,
  Materials,
  MeshFilter,
  MeshRenderer,
  Skylight,
  TONEMAP_NONE,
} from '@forgeax/engine-render';
import { EcsEnvSync } from '@forgeax/engine-render/kernel';
import { Transform } from '@forgeax/engine-scene';
import {
  computeEnvPmremMipCount,
  IBL_PREFILTER_PMREM_WGSL,
  pmremCubeUvExtent,
  prefilterEnvironmentCubemapRgb32f,
  prefilterEnvironmentCubemapRgba16f,
} from '@forgeax/engine-shader/feature-ibl-pmrem';
import { type EquirectAsset, ok, type TextureFormat } from '@forgeax/engine-types';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { assert, describe, expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../../scripts/test/ready-render-frame.mjs';
import { constructRuntimeRendererHost } from '../../internal-renderer-host-shim';
import { offscreenCanvas } from '../hdr-evidence.fixture';
import { shaderManifestUrl } from '../shader-manifest-url.fixture';

const dawnReady = typeof navigator !== 'undefined' && navigator.gpu !== undefined;
const manifestUrl = shaderManifestUrl(await buildEngineShaderTemplateManifest());

function makeWhiteEquirect(): EquirectAsset {
  // 4x2 rgba16float, all 1.0 (HDR white). 16-bit float 1.0 = 0x3C00 = 15360.
  const w = 4;
  const h = 2;
  const data = new Uint8Array(w * h * 8);
  const dv = new DataView(data.buffer);
  for (let i = 0; i < w * h * 4; i++) {
    dv.setUint16(i * 2, 0x3c00, true);
  }
  return {
    kind: 'equirect',
    width: w,
    height: h,
    format: 'rgba16float' as TextureFormat,
    data,
    colorSpace: 'linear',
  };
}

function f16ToF32(u16: number): number {
  const sign = (u16 & 0x8000) >> 15;
  const exp = (u16 & 0x7c00) >> 10;
  const frac = u16 & 0x03ff;
  if (exp === 0) return (sign ? -1 : 1) * 2 ** -14 * (frac / 1024);
  if (exp === 0x1f) return frac ? Number.NaN : (sign ? -1 : 1) * Number.POSITIVE_INFINITY;
  return (sign ? -1 : 1) * 2 ** (exp - 15) * (1 + frac / 1024);
}

async function readbackRgba16f(
  device: GPUDevice,
  texture: GPUTexture,
  arrayLayer: number,
  mipLevel: number,
): Promise<{ values: number[]; rawBytes: number[] }> {
  const bytesPerRow = 256;
  const buffer = device.createBuffer({
    size: bytesPerRow,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  const encoder = device.createCommandEncoder({ label: 'ibl-readback' });
  encoder.copyTextureToBuffer(
    { texture, mipLevel, origin: { x: 0, y: 0, z: arrayLayer } },
    { buffer, bytesPerRow },
    { width: 1, height: 1, depthOrArrayLayers: 1 },
  );
  device.queue.submit([encoder.finish()]);
  await buffer.mapAsync(GPUMapMode.READ);
  const range = buffer.getMappedRange();
  const raw = new Uint8Array(range.slice(0));
  const dv = new DataView(raw.buffer);
  buffer.unmap();
  buffer.destroy();
  return {
    values: [
      f16ToF32(dv.getUint16(0, true)),
      f16ToF32(dv.getUint16(2, true)),
      f16ToF32(dv.getUint16(4, true)),
      f16ToF32(dv.getUint16(6, true)),
    ],
    rawBytes: [...raw.slice(0, 8)],
  };
}

interface TextureReadbackSpec {
  readonly label: string;
  readonly texture: GPUTexture;
  readonly width: number;
  readonly height: number;
  readonly faces: number;
  readonly mipLevels: number;
  readonly identity: string;
}

async function assertFiniteTextureRgba16f(
  device: GPUDevice,
  spec: TextureReadbackSpec,
): Promise<void> {
  const bytesPerPixel = 8;
  const parts: Array<{
    readonly buffer: GPUBuffer;
    readonly width: number;
    readonly height: number;
    readonly face: number;
    readonly mip: number;
    readonly rowPitch: number;
  }> = [];
  const encoder = device.createCommandEncoder({ label: `${spec.label}-full-readback` });
  for (let mip = 0; mip < spec.mipLevels; mip += 1) {
    const width = Math.max(1, spec.width >> mip);
    const height = Math.max(1, spec.height >> mip);
    const rowPitch = Math.ceil((width * bytesPerPixel) / 256) * 256;
    for (let face = 0; face < spec.faces; face += 1) {
      const buffer = device.createBuffer({
        label: `${spec.label}-readback-face${face}-mip${mip}`,
        size: rowPitch * height,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
      });
      encoder.copyTextureToBuffer(
        { texture: spec.texture, mipLevel: mip, origin: { x: 0, y: 0, z: face } },
        { buffer, bytesPerRow: rowPitch },
        { width, height, depthOrArrayLayers: 1 },
      );
      parts.push({ buffer, width, height, face, mip, rowPitch });
    }
  }
  device.queue.submit([encoder.finish()]);
  await Promise.all(parts.map((part) => part.buffer.mapAsync(GPUMapMode.READ)));
  try {
    for (const part of parts) {
      const raw = new Uint8Array(part.buffer.getMappedRange()).slice();
      const view = new DataView(raw.buffer);
      for (let y = 0; y < part.height; y += 1) {
        for (let x = 0; x < part.width; x += 1) {
          const offset = y * part.rowPitch + x * bytesPerPixel;
          for (let channel = 0; channel < 4; channel += 1) {
            const value = f16ToF32(view.getUint16(offset + channel * 2, true));
            if (!Number.isFinite(value)) {
              const rawBytes = [...raw.slice(offset, offset + bytesPerPixel)];
              throw new Error(
                `${spec.label} non-finite sample at texture=${spec.identity}, face=${part.face}, mip=${part.mip}, x=${x}, y=${y}; rawBytes=${rawBytes.join(',')}`,
              );
            }
          }
        }
      }
    }
  } finally {
    for (const part of parts) {
      part.buffer.unmap();
      part.buffer.destroy();
    }
  }
}

async function loadPhysicalGuidEquirect(): Promise<EquirectAsset> {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const crypto = await import('node:crypto');
  const here = path.dirname(new URL(import.meta.url).pathname);
  const guid = '019e4a26-3c29-7420-af5d-20f2724a16b0';
  const bodyPath = path.resolve(
    here,
    '../../../../../apps/hello/physical-material/dist/assets',
    `${guid}-body.bin`,
  );
  const raw = (fs.readFileSync as unknown as (path: string) => Uint8Array)(bodyPath);
  const data = new Uint8Array(raw.byteLength);
  data.set(raw);
  const digest = crypto.createHash('sha256').update(data).digest('hex');
  const expected = '391ac77feea42745a6ae6b12d4da46bed90e8af4721525f4def0882c10cd8084';
  if (digest !== expected) throw new Error(`physical HDR body hash mismatch: ${digest}`);
  return {
    kind: 'equirect',
    width: 1600,
    height: 800,
    format: 'rgba16float',
    data,
    colorSpace: 'linear',
  };
}

describe('t51 (M3.5) -- dawn IBL precompute non-zero finite readback', () => {
  it.skipIf(!dawnReady)(
    'publishes finite Sky SH and nonzero equirect PMREM cube, 2D atlas and lit IBL output',
    async () => {
      let pmremCube: GPUTexture | undefined;
      let pmremCubeMips = 1;
      let pmremCubeSize = 0;
      let pmremAtlas: GPUTexture | undefined;
      let pmremAtlasWidth = 0;
      let pmremAtlasHeight = 0;
      let capturedRawDevice: GPUDevice | undefined;

      const target = offscreenCanvas(64);
      const constructed = await constructRuntimeRendererHost(
        target.canvas,
        {
          gpuDeviceObserver: {
            deviceCreated(raw) {
              capturedRawDevice = raw;
              const originalCreateTexture = raw.createTexture.bind(raw);
              raw.createTexture = (desc: GPUTextureDescriptor) => {
                const label = desc.label ?? '';
                const isEnvCube = label.startsWith('ecs.env-pmrem.') && !label.includes('-2d.');
                const isEnvAtlas = label.startsWith('ecs.env-pmrem-2d.');
                const patched =
                  isEnvCube || isEnvAtlas
                    ? { ...desc, usage: desc.usage | GPUTextureUsage.COPY_SRC }
                    : desc;
                const tex = originalCreateTexture(patched);
                const size = desc.size as GPUExtent3DDictStrict | readonly number[];
                const w = Array.isArray(size) ? size[0] : (size as GPUExtent3DDictStrict).width;
                const h = Array.isArray(size) ? size[1] : (size as GPUExtent3DDictStrict).height;
                if (isEnvCube) {
                  pmremCube = tex;
                  pmremCubeMips = desc.mipLevelCount ?? 1;
                  pmremCubeSize = w;
                } else if (isEnvAtlas) {
                  pmremAtlas = tex;
                  pmremAtlasWidth = w;
                  pmremAtlasHeight = h;
                }
                return tex;
              };
            },
          },
        },
        { shaderManifestUrl: manifestUrl },
      );
      assert(constructed.ok, constructed.ok ? undefined : String(constructed.error));
      const { renderer, assets } = constructed.value;
      const rawDevice = capturedRawDevice;
      assert(rawDevice);
      rawDevice.pushErrorScope('validation');
      let validationPopped = false;
      try {
        const world = new World({ assets });
        const equirect =
          process.env.FORGEAX_IBL_REAL_SOURCE === '1'
            ? await loadPhysicalGuidEquirect()
            : makeWhiteEquirect();
        const equirectHandle = assets.create(equirect).unwrap();
        const boxHandle = assets.create(createBoxGeometry(1.5, 1.5, 1.5).unwrap()).unwrap();
        const whiteMat = assets
          .create(Materials.standard({ baseColor: [1, 1, 1, 1], roughness: 0.5, metallic: 0 }))
          .unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: [0, 0, 3.5] } },
            {
              component: Camera,
              data: {
                fov: Math.PI / 3,
                aspect: 1,
                near: 0.1,
                far: 50,
                antialias: 0,
                bloom: 0,
                tonemap: TONEMAP_NONE,
                clearColor: [0, 0, 0, 1],
              },
            },
          )
          .unwrap();
        world
          .spawn({ component: Skylight, data: { equirect: equirectHandle, intensity: 1 } })
          .unwrap();
        world
          .spawn(
            { component: Transform, data: {} },
            { component: MeshFilter, data: { assetHandle: boxHandle } },
            { component: MeshRenderer, data: { materials: [whiteMat] } },
          )
          .unwrap();

        // 1) Verify published Sky SH polynomial coefficients via EcsEnvSync
        const envSync = new EcsEnvSync();
        let nextTexId = 1;
        const binding = envSync.sync(
          world,
          {
            createTexture: () => ok(nextTexId++ as never),
            destroyTexture: () => {},
            registerShaderProgram: () => ok(1 as never),
            createSampler: () => ok(1 as never),
          } as never,
          {
            installKernelFeature: () => ok(undefined),
            setFeatureEnabled: () => true,
            getIblPmrem: () => ({
              prefilterEnvironmentCubemapRgb32f,
              prefilterEnvironmentCubemapRgba16f,
              computeEnvPmremMipCount,
              pmremCubeUvExtent,
              iblPrefilterPmremWgsl: IBL_PREFILTER_PMREM_WGSL,
            }),
          },
        );
        const packed = binding.envSkySh;
        assert(packed, 'EcsEnvironmentSync must publish Sky SH coefficients');
        expect(packed.length).toBe(28);
        expect(packed.every(Number.isFinite)).toBe(true);
        if (process.env.FORGEAX_IBL_REAL_SOURCE === '1') {
          expect(packed[3]).toBeGreaterThan(0);
        } else {
          for (let i = 0; i < packed.length; i++)
            expect(packed[i]).toBeCloseTo(i === 3 || i === 7 || i === 11 ? 1 : 0, 3);
        }

        // 2) Render through real Dawn host and read back actual GPU PMREM cube & 2D atlas
        const lease = renderer.attach(world);
        assert(lease.ok);
        world.update(1 / 60).unwrap();
        await drawReadyFrame(renderer, { source: lease.value });

        assert(pmremCube, 'Dawn renderer must upload the PMREM RGBA16F cubemap');
        const cubePx = await readbackRgba16f(rawDevice, pmremCube, 0, 0);
        expect(cubePx.values.some((c) => c !== 0)).toBe(true);
        await assertFiniteTextureRgba16f(rawDevice, {
          label: 'pmrem-cube',
          texture: pmremCube,
          width: pmremCubeSize,
          height: pmremCubeSize,
          faces: 6,
          mipLevels: pmremCubeMips,
          identity: 'ecs.env-pmrem',
        });

        assert(pmremAtlas, 'Dawn renderer must upload the 2D CubeUV prefilter atlas');
        const prefPx = await readbackRgba16f(rawDevice, pmremAtlas, 0, 0);
        expect(prefPx.values.some((c) => c !== 0)).toBe(true);
        await assertFiniteTextureRgba16f(rawDevice, {
          label: 'prefilter-atlas',
          texture: pmremAtlas,
          width: pmremAtlasWidth,
          height: pmremAtlasHeight,
          faces: 1,
          mipLevels: 1,
          identity: 'ecs.env-pmrem-2d',
        });

        // 3) Verify lit PBR surface receives non-zero IBL irradiance from the white equirect
        assert(renderer.requestObservation);
        assert(renderer.requestObservation(['final-display']).ok);
        const drawn = renderer.draw({ source: lease.value });
        assert(drawn.ok);
        assert((await drawn.value.completed).ok);
        const observed = await renderer.observe(drawn.value, { include: ['final-display'] });
        assert(observed.ok);
        const image = observed.value.observations?.find((o) => o.domain === 'final-display');
        assert(image);
        const centerOffset = 32 * image.metadata.bytesPerRow + 32 * 4;
        expect(image.bytes[centerOffset]).toBeGreaterThan(100);
        expect(image.bytes[centerOffset + 1]).toBeGreaterThan(100);
        expect(image.bytes[centerOffset + 2]).toBeGreaterThan(100);

        expect(await rawDevice.popErrorScope()).toBeNull();
        validationPopped = true;
      } finally {
        if (!validationPopped) await rawDevice.popErrorScope();
        await renderer.dispose();
        target.destroy();
      }
    },
    60_000,
  );
});
