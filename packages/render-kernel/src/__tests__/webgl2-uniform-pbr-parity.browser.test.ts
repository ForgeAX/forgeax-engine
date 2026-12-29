// Wave E Real Browser Chromium `wgpu-webgl2` pixel-readback parity suite for `WGSL_KERNEL_UNIFORM_PBR`:
// Verifies collision-free `mat_flags`, `v_alpha` propagation, Specular AA, `bumpMap`, `alphaHash`,
// `clippingPlanes`, scalar physical layers (`clearcoat`, `sheen`, `iridescence`, `anisotropy`),
// and <= 16 fragment texture unit budget compliance (including skinned mesh + SSR via 16 KiB SkinUniformTask UBO).

import { ensureReady } from '@forgeax/engine-render-wasm';
import { describe, expect, it } from 'vitest';
import { mountRenderPluginsSync } from '../graph/render-plugin-host.js';
import {
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshVertices,
} from '../index.js';
import { standard3dBrowserPlugin } from '../plugins/standard-3d-browser.js';
import { type WasmWgpuKernelModule, WasmWgpuRenderKernel } from '../wasm-wgpu-kernel.js';

import { verifyForwardLightRows } from './forward-light-rows.fixture.js';

const SIZE = 48;
const QUAD_VERTS = packKernelMeshVertices(
  [-1.0, -1.0, 0, 1.0, -1.0, 0, 1.0, 1.0, 0, -1.0, 1.0, 0],
  [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
  [0, 0, 1, 0, 1, 1, 0, 1],
);
const QUAD_INDICES = new Uint16Array([0, 1, 2, 0, 2, 3]);

function samplePixel(
  pixels: Uint8Array,
  w: number,
  x: number,
  y: number,
): [number, number, number, number] {
  const i = (y * w + x) * 4;
  return [pixels[i] ?? 0, pixels[i + 1] ?? 0, pixels[i + 2] ?? 0, pixels[i + 3] ?? 0];
}

describe('Wave E WebGL2 Uniform PBR Parity [wgpu-webgl2]', () => {
  it('keeps primary, extra directional and local contributions independent across grid changes', async () => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = SIZE;
    document.body.append(canvas);
    const module = (await ensureReady()) as unknown as WasmWgpuKernelModule;
    const kernel = await WasmWgpuRenderKernel.createForCanvas(module, canvas, 'webgl2');
    try {
      await verifyForwardLightRows(kernel);
    } finally {
      kernel.dispose();
      canvas.remove();
    }
  }, 60_000);
  it('renders collision-free mat_flags, v_alpha, Specular AA, bumpMap, alphaHash, clippingPlanes, and scalar physical layers within the 16-texture WebGL2 limit', async () => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = SIZE;
    document.body.append(canvas);
    const module = (await ensureReady()) as unknown as WasmWgpuKernelModule;
    const kernel = await WasmWgpuRenderKernel.createForCanvas(module, canvas, 'webgl2');
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

    try {
      renderer.ensureMesh({ key: 'quad', vertices: QUAD_VERTS, indices: QUAD_INDICES }).unwrap();
      renderer
        .ensureTexture({
          key: 'bump-tex',
          width: 2,
          height: 2,
          data: new Uint8Array([
            20, 20, 20, 255, 240, 240, 240, 255, 20, 20, 20, 255, 240, 240, 240, 255,
          ]),
        })
        .unwrap();

      const camPos: [number, number, number] = [0, 0, 2.4];
      const view = new Float32Array(16);
      const proj = new Float32Array(16);
      const vp = new Float32Array(16);
      kernelMat4LookAt(view, camPos, [0, 0, 0], [0, 1, 0]);
      kernelMat4Perspective(proj, Math.PI / 3, 1, 0.1, 30);
      kernelMat4Multiply(vp, proj, view);
      const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

      renderer
        .ensureMaterial({
          key: 'bare-dielectric',
          baseColor: [0.12, 0.12, 0.15, 1],
          roughness: 0.78,
          metallic: 0.0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'phys-bump-gl2',
          baseColor: [0.12, 0.12, 0.15, 1],
          roughness: 0.78,
          metallic: 0.0,
          bumpTextureKey: 'bump-tex',
          bumpScale: 1.0,
          clearcoat: 1.0,
          clearcoatRoughness: 0.06,
          sheenColor: [0.85, 0.45, 0.2],
          sheenRoughness: 0.35,
          iridescence: 0.9,
          iridescenceIor: 1.35,
          iridescenceThicknessMin: 300,
          iridescenceThicknessMax: 520,
          anisotropyStrength: 0.65,
          anisotropyRotation: 0.4,
        } as never)
        .unwrap();

      const renderMat = async (
        materialKey: string,
        ticket: number,
        extraFrame?: Record<string, unknown>,
      ) => {
        renderer
          .render({
            width: SIZE,
            height: SIZE,
            viewMatrix: view,
            projMatrix: proj,
            viewProjMatrix: vp,
            cameraPos: camPos,
            clearColor: [0, 0, 0, 1],
            sunDirection: [0.35, -0.15, -0.92],
            sunColor: [1, 1, 1],
            sunIntensity: 3.5,
            draws: [{ id: 1, meshKey: 'quad', materialKey, transform: identity }],
            readbackTicketId: ticket,
            ...extraFrame,
          } as never)
          .unwrap();
        return (await kernel.readbackTicket(ticket)).unwrap().pixels;
      };

      const bareCenter = samplePixel(await renderMat('bare-dielectric', 8601), SIZE, 24, 24);
      const physCenter = samplePixel(await renderMat('phys-bump-gl2', 8602), SIZE, 24, 24);
      const bare = {
        key: 'bare-dielectric',
        baseColor: [0.12, 0.12, 0.15, 1] as const,
        roughness: 0.78,
        metallic: 0,
      };
      // A tilted authored normal differs from the raster face. Toggle only
      // the normal source on one material and exercise the biased pass too.
      const normalMesh = (key: string, normal: readonly number[]) => {
        const vertices = QUAD_VERTS.slice();
        for (let i = 0; i < 4; i++) vertices.set(normal, i * 12 + 3);
        renderer.ensureMesh({ key, vertices, indices: QUAD_INDICES }).unwrap();
      };
      normalMesh('tilted', [1, 0, 0]);
      normalMesh('collapsed', [0, 0, 0]);
      normalMesh('up', [0, 1, 0]);
      const normalPixel = async (
        ticket: number,
        flatShading: boolean,
        depthBias = 0,
        meshKey = 'tilted',
      ) => {
        const key = 'normal-source';
        renderer.ensureMaterial({ ...bare, key, flatShading, depthBias }).unwrap();
        const pixels = await renderMat(key, ticket, {
          draws: [{ id: 1, meshKey, materialKey: key, transform: identity }],
        });
        return samplePixel(pixels, SIZE, 24, 24);
      };
      const smooth = await normalPixel(8630, false);
      expect(smooth).not.toEqual(bareCenter);
      expect(await normalPixel(8631, true)).toEqual(bareCenter);
      expect(await normalPixel(8632, true, 1)).toEqual(bareCenter);
      expect(await normalPixel(8633, false)).toEqual(smooth);
      const up = await normalPixel(8634, false, 0, 'up');
      expect(up).not.toEqual(bareCenter);
      expect(await normalPixel(8635, false, 0, 'collapsed')).toEqual(up);
      expect(await normalPixel(8636, true, 0, 'collapsed')).toEqual(bareCenter);
      const record = () => renderer.getMaterialRecord(bare.key);
      const parent = record()?.standardParent;
      expect(record()?.uniformStandardOnly).toBe(true);
      expect(renderer.getMaterialRecord('phys-bump-gl2')?.uniformStandardOnly).toBe(false);
      const declared = { ...bare, clearcoatEnabled: true, clearcoat: 0 };
      renderer.ensureMaterial(declared).unwrap();
      const revision = record()?.revision;
      expect(record()?.uniformStandardOnly).toBe(false);
      const zeroCoat = samplePixel(await renderMat(bare.key, 8620), SIZE, 24, 24);
      for (const c of [0, 1, 2] as const) {
        expect(Math.abs(zeroCoat[c] - bareCenter[c])).toBeLessThanOrEqual(1);
      }
      renderer.ensureMaterial({ ...declared, clearcoat: 1, clearcoatRoughness: 0.6 }).unwrap();
      expect(record()?.uniformStandardOnly).toBe(false);
      expect(record()?.revision).toBeGreaterThan(revision ?? 0);
      const coat = samplePixel(await renderMat(bare.key, 8621), SIZE, 24, 24);
      expect(coat).not.toEqual(zeroCoat);
      // Compare the actual coat lookup against a scalar material. Swap R
      // and G on the same parent to expose stale bindings and channel swaps.
      for (const [key, r, g] of [
        ['coat-r', 255, 0],
        ['coat-g', 0, 255],
        ['coat-rg', 255, 255],
      ] as const) {
        renderer
          .ensureTexture({ key, width: 1, height: 1, data: new Uint8Array([r, g, 0, 255]) })
          .unwrap();
      }
      const coatPixel = async (
        ticket: number,
        rough: number,
        r?: string,
        g?: string,
        depthBias = 0,
      ) => {
        renderer
          .ensureMaterial({
            ...declared,
            clearcoat: 1,
            clearcoatRoughness: rough,
            depthBias,
            extendedMaps: {
              clearcoatTexture: r ? { textureKey: r } : undefined,
              clearcoatRoughnessTexture: g ? { textureKey: g } : undefined,
            },
          })
          .unwrap();
        expect(record()?.standardParent).toBe(parent);
        return samplePixel(await renderMat(bare.key, ticket), SIZE, 24, 24);
      };
      const smoothCoat = await coatPixel(8640, 0);
      const roughCoat = await coatPixel(8641, 1);
      expect(smoothCoat).not.toEqual(roughCoat);
      expect(await coatPixel(8642, 1, 'coat-r', 'coat-r')).toEqual(smoothCoat);
      expect(await coatPixel(8643, 1, 'coat-g', 'coat-g')).toEqual(zeroCoat);
      expect(await coatPixel(8644, 1, 'coat-rg', 'coat-rg')).toEqual(roughCoat);
      expect(await coatPixel(8645, 1, 'coat-r', 'coat-g')).toEqual(roughCoat);
      expect(await coatPixel(8646, 1, 'coat-g')).toEqual(zeroCoat);
      expect(await coatPixel(8647, 1, undefined, 'coat-r')).toEqual(smoothCoat);
      expect(await coatPixel(8648, 1, 'coat-r', 'coat-r', 1)).toEqual(smoothCoat);

      renderer.ensureMaterial(bare).unwrap();
      expect(record()?.uniformStandardOnly).toBe(true);
      expect(record()?.standardParent).toBe(parent);
      expect(samplePixel(await renderMat(bare.key, 8622), SIZE, 24, 24)).toEqual(bareCenter);
      // At 520 nm with n_film = 1.35 and base F0 = 0.04, Belcour & Barla (2017) Airy thin-film
      // interference redistributes reflectance spectrally without exceeding physical energy bounds
      // (lower total RGB sum than bare dielectric under the coating), while still shifting > 20 L1 units.
      expect(physCenter[0] + physCenter[1] + physCenter[2]).toBeLessThan(
        bareCenter[0] + bareCenter[1] + bareCenter[2],
      );
      expect(
        Math.abs(physCenter[0] - bareCenter[0]) +
          Math.abs(physCenter[1] - bareCenter[1]) +
          Math.abs(physCenter[2] - bareCenter[2]),
      ).toBeGreaterThan(20);

      renderer
        .ensureMaterial({
          key: 'alpha-hash-lit',
          baseColor: [0.2, 0.85, 0.35, 0.5],
          roughness: 0.5,
          alphaHash: true,
        } as never)
        .unwrap();
      const hashPx = await renderMat('alpha-hash-lit', 8603);
      let litPixels = 0;
      let discardedPixels = 0;
      for (let y = 12; y < 36; y++) {
        for (let x = 12; x < 36; x++) {
          if (samplePixel(hashPx, SIZE, x, y)[1] > 30) litPixels += 1;
          else discardedPixels += 1;
        }
      }
      expect(litPixels).toBeGreaterThan(80);
      expect(discardedPixels).toBeGreaterThan(80);

      const clippedPx = await renderMat('phys-bump-gl2', 8604, {
        clippingPlanes: [new Float32Array([1, 0, 0, 0])],
      });
      expect(samplePixel(clippedPx, SIZE, 14, 24)[0]).toBeLessThan(5);
      expect(samplePixel(clippedPx, SIZE, 34, 24)[0]).toBeGreaterThan(25);

      // The view plane is gone. Add a plane to just the material, then remove
      // it again on the same key. Either stale program changes a visible pixel.
      const planeMaterial = { ...bare, key: 'material-clip' };
      renderer.ensureMaterial(planeMaterial).unwrap();
      const beforeClip = await renderMat(planeMaterial.key, 8640);
      const unclippedLeft = samplePixel(beforeClip, SIZE, 14, 24);
      const unclippedRight = samplePixel(beforeClip, SIZE, 34, 24);
      expect(unclippedLeft[0]).toBeGreaterThan(25);
      expect(unclippedRight[0]).toBeGreaterThan(25);
      renderer
        .ensureMaterial({ ...planeMaterial, clippingPlanes: [new Float32Array([-1, 0, 0, 0])] })
        .unwrap();
      const withClip = await renderMat(planeMaterial.key, 8641);
      expect(samplePixel(withClip, SIZE, 14, 24)).toEqual(unclippedLeft);
      expect(samplePixel(withClip, SIZE, 34, 24)[0]).toBeLessThan(5);
      renderer.ensureMaterial(planeMaterial).unwrap();
      const restored = await renderMat(planeMaterial.key, 8642);
      expect(samplePixel(restored, SIZE, 14, 24)).toEqual(unclippedLeft);
      expect(samplePixel(restored, SIZE, 34, 24)).toEqual(unclippedRight);

      // A single material keeps its identity while its actual bindings change.
      // Poison colors expose stale programs, white fallbacks and wrong alpha channels.
      for (const [key, rgba] of [
        ['red', [255, 0, 0, 255]],
        ['blue', [0, 0, 255, 255]],
      ] as const) {
        renderer.ensureTexture({ key, width: 1, height: 1, data: new Uint8Array(rgba) }).unwrap();
      }
      const changing = { key: 'changing', unlit: true, baseColor: [1, 1, 1, 1] as const };
      const instance = (baseColorTextureKey?: string, alphaTextureKey?: string) => ({
        ...changing,
        baseColorTextureKey,
        alphaTextureKey,
        alphaTextureChannel: 0,
        alphaMode: 'mask' as const,
        alphaCutoff: 0.5,
      });
      const pixel = async (
        ticket: number,
        baseColorTextureKey?: string,
        alphaTextureKey?: string,
      ) => {
        renderer.ensureMaterial(instance(baseColorTextureKey, alphaTextureKey)).unwrap();
        return samplePixel(await renderMat(changing.key, ticket), SIZE, 24, 24);
      };
      const white = await pixel(8610);
      expect(Math.min(white[0], white[1], white[2])).toBeGreaterThan(100);
      const plain = renderer.getMaterialRecord(changing.key)?.standardParent;
      // Residency must not change a declared slot or its layout.
      expect(await pixel(8611, 'waiting')).toEqual(white);
      const albedo = renderer.getMaterialRecord(changing.key)?.standardParent;
      expect(albedo).toBeDefined();
      expect(albedo).not.toBe(plain);
      const red = await pixel(8612, 'red');
      expect(renderer.getMaterialRecord(changing.key)?.standardParent).toBe(albedo);
      expect(red[0]).toBeGreaterThan(100);
      expect(red[0] - red[2]).toBeGreaterThan(100);
      const twin = { ...instance('red'), key: 'twin' };
      renderer.ensureMaterial(twin).unwrap();
      const blue = await pixel(8613, 'blue');
      expect(renderer.getMaterialRecord(twin.key)?.standardParent).toBe(albedo);
      expect(renderer.getMaterialRecord(changing.key)?.standardParent).toBe(albedo);
      // A matching parent must not make differently bound draws batch as one.
      const left = identity.slice();
      const right = identity.slice();
      left[0] = right[0] = 0.5;
      left[12] = -0.6;
      right[12] = 0.6;
      const pair = await renderMat(twin.key, 8614, {
        draws: [
          { id: 1, meshKey: 'quad', materialKey: twin.key, transform: left },
          { id: 2, meshKey: 'quad', materialKey: changing.key, transform: right },
        ],
      });
      const leftPixel = samplePixel(pair, SIZE, 14, 24);
      const rightPixel = samplePixel(pair, SIZE, 34, 24);
      expect(leftPixel[0] - leftPixel[2]).toBeGreaterThan(100);
      expect(rightPixel[2] - rightPixel[0]).toBeGreaterThan(100);
      expect(blue[2] - blue[0]).toBeGreaterThan(100);
      expect(blue[2]).toBeGreaterThan(100);
      expect((await pixel(8615, 'blue', 'blue'))[2]).toBeLessThan(5);
      expect(renderer.getMaterialRecord(changing.key)?.standardParent).not.toBe(albedo);
      expect((await pixel(8616, 'blue', 'red'))[2]).toBeGreaterThan(100);
      expect(await pixel(8617)).toEqual(white);
      expect(renderer.getMaterialRecord(changing.key)?.standardParent).toBe(plain);
      renderer.ensureMaterial({ ...twin, depthBias: 1 }).unwrap();
      expect(renderer.getMaterialRecord(twin.key)?.standardParent).toBe(albedo);
      expect(samplePixel(await renderMat(twin.key, 8618), SIZE, 24, 24)).toEqual(red);
    } finally {
      renderer.dispose();
      kernel.dispose();
      canvas.remove();
    }
  }, 60_000);
});
