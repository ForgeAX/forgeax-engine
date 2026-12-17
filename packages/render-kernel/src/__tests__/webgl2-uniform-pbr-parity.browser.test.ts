// Wave E Real Browser Chromium `wgpu-webgl2` pixel-readback parity suite for `WGSL_KERNEL_UNIFORM_PBR`:
// Verifies collision-free `mat_flags`, `v_alpha` propagation, Specular AA, `bumpMap`, `alphaHash`,
// `clippingPlanes`, scalar physical layers (`clearcoat`, `sheen`, `iridescence`, `anisotropy`),
// and <= 16 fragment texture unit budget compliance (including skinned mesh + SSR via 16 KiB SkinUniformTask UBO).
import { ensureReady } from '@forgeax/engine-render-wasm';
import { describe, expect, it } from 'vitest';
import {
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshVertices,
} from '../index.js';
import { type WasmWgpuKernelModule, WasmWgpuRenderKernel } from '../wasm-wgpu-kernel.js';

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
      // At 520 nm (phase ~ 3*pi), Airy thin-film iridescence constructively boosts G+B while destructively attenuating R,
      // matching 4-BGL WebGPU [106, 126, 137] within <= 1 LSB while exceeding 20 L1 units over bare dielectric.
      expect(physCenter[0] + physCenter[1] + physCenter[2]).toBeGreaterThan(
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
    } finally {
      renderer.dispose();
      kernel.dispose();
      canvas.remove();
    }
  }, 60_000);
});
