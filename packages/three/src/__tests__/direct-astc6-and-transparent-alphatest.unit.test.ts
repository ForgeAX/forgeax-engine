import {
  createNativeRenderKernel,
  isNativeRenderKernelAvailable,
} from '@forgeax/engine-render-kernel/native';
import {
  BufferAttribute,
  Color,
  CompressedTexture,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  NearestFilter,
  NoToneMapping,
  OrthographicCamera,
  PlaneGeometry,
  RepeatWrapping,
  RGBA_ASTC_6x6_Format,
  Scene,
} from 'three/src/Three.Core.js';
import { describe, expect, it } from 'vitest';
import {
  type DirectMaterialEntry,
  existingMaterialStructureMatches,
  extractMaterialProps,
} from '../direct/direct-material-packing';
import {
  buildMultiUvMapShaderKey,
  buildMultiUvMapShaderSpec,
} from '../direct/direct-multi-uv-maps';
import { WebGPURenderer } from '../index';

function sampleRgba(
  pixels: Uint8Array,
  width: number,
  height: number,
  u: number,
  v: number,
): readonly [number, number, number, number] {
  const x = Math.min(width - 1, Math.max(0, Math.floor(width * u)));
  const y = Math.min(height - 1, Math.max(0, Math.floor(height * v)));
  const idx = (y * width + x) * 4;
  return [pixels[idx] ?? 0, pixels[idx + 1] ?? 0, pixels[idx + 2] ?? 0, pixels[idx + 3] ?? 0];
}

function buildAstc6x6EdgeProbeTexture(): CompressedTexture {
  // Khronos ASTC 2D void-extent constant-color 16-byte blocks (RGBA16 UNORM).
  const red = [0xfc, 0xfd, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0, 0xff, 0xff];
  const green = [
    0xfc, 0xfd, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0, 0, 0xff, 0xff, 0, 0, 0xff, 0xff,
  ];
  const w = 512;
  const h = 512;
  const bx = Math.ceil(w / 6); // 86 blocks (physical 516)
  const by = Math.ceil(h / 6);
  const data = new Uint8Array(bx * by * 16);
  for (let y = 0; y < by; y++) {
    for (let x = 0; x < bx; x++) {
      const blk = x === bx - 1 ? green : red;
      data.set(blk, (y * bx + x) * 16);
    }
  }
  const tex = new CompressedTexture([{ data, width: w, height: h }], w, h, RGBA_ASTC_6x6_Format);
  tex.wrapS = RepeatWrapping;
  tex.wrapT = RepeatWrapping;
  tex.minFilter = NearestFilter;
  tex.magFilter = NearestFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

describe('Transparent + alphaTest discard semantics and ASTC 6x6 logical extent parity', () => {
  it('disables opaqueNoDiscard on multi-UV shaders and detects structure change when transparent alphaTest toggles', () => {
    const mat = new MeshStandardMaterial({
      color: 0xff2200,
      transparent: true,
      opacity: 0.18,
      alphaTest: 0.5,
    });
    const props = extractMaterialProps(mat as never, false);
    expect(props.transparent).toBe(true);
    expect(props.masked).toBe(false);
    expect(props.alphaCutoff).toBe(0.5);

    const key = buildMultiUvMapShaderKey('uv1', true, false, false, false, props);
    expect(key).not.toContain(':od');
    const spec = buildMultiUvMapShaderSpec(true, true, false, false, false, props);
    expect(spec.wgsl).not.toContain('// @forgeax:opaque-no-discard');
    expect(spec.wgsl).toContain('if ((mat_flags & 2u) != 0u)');

    // Toggling alphaTest between 0 and >0 on a transparent material must invalidate structural match.
    const fakeEntry = {
      ...props,
      skinned: false,
      alphaCutoff: 0,
      rawSide: mat.side,
      rawShadowSide: mat.shadowSide,
      cullOverride: undefined,
      mirroredFrontFace: false,
      textures: {},
      matClassBits: 0,
      tslPlan: undefined,
    } as unknown as DirectMaterialEntry;
    expect(existingMaterialStructureMatches(fakeEntry, mat as never, false, {}, false)).toBe(false);
    fakeEntry.alphaCutoff = 0.5;
    expect(existingMaterialStructureMatches(fakeEntry, mat as never, false, {}, false)).toBe(true);
  });

  it.skipIf(!isNativeRenderKernelAvailable())(
    'enforces alphaTest discard on transparent materials while preserving alpha blending above cutoff on real GPU',
    async () => {
      const width = 128;
      const height = 64;
      const kernel = createNativeRenderKernel({ width, height }).unwrap();
      const renderer = new WebGPURenderer({
        forgeax: { mode: 'direct-kernel', kernel, headless: true },
        antialias: false,
      });
      await renderer.init();
      renderer.setSize(width, height, false);
      renderer.toneMapping = NoToneMapping;

      const scene = new Scene();
      scene.background = new Color(0x0000ff);
      const camera = new OrthographicCamera(-2, 2, 1, -1, 0.1, 10);
      camera.position.set(0, 0, 2);
      camera.lookAt(0, 0, 0);

      // Left quad: transparent + opacity 0.18 + alphaTest 0.5 (vitrine glass case) -> MUST discard completely.
      const lowOpacityMat = new MeshBasicMaterial({
        color: 0xff0000,
        transparent: true,
        opacity: 0.18,
        alphaTest: 0.5,
      });
      const leftQuad = new Mesh(new PlaneGeometry(1.6, 1.6), lowOpacityMat);
      leftQuad.position.set(-1, 0, 0);
      scene.add(leftQuad);

      // Right quad: transparent + opacity 0.80 + alphaTest 0.5 -> MUST pass discard and alpha-blend with blue bg.
      const highOpacityMat = new MeshBasicMaterial({
        color: 0xff0000,
        transparent: true,
        opacity: 0.8,
        alphaTest: 0.5,
      });
      const rightQuad = new Mesh(new PlaneGeometry(1.6, 1.6), highOpacityMat);
      rightQuad.position.set(1, 0, 0);
      scene.add(rightQuad);

      try {
        const rb1 = await renderer.renderAndReadbackDirect(scene, camera);
        const [leftR, leftG, leftB] = sampleRgba(rb1.pixels, width, height, 0.25, 0.5);
        const [rightR, rightG, rightB] = sampleRgba(rb1.pixels, width, height, 0.75, 0.5);

        // Left quad must be 100% discarded -> pure blue background.
        expect(leftR).toBeLessThan(10);
        expect(leftG).toBeLessThan(10);
        expect(leftB).toBeGreaterThan(245);

        // Right quad must alpha-blend 0.8 red over 0.2 blue (in sRGB output, both R and B are clearly nonzero).
        expect(rightR).toBeGreaterThan(180);
        expect(rightG).toBeLessThan(15);
        expect(rightB).toBeGreaterThan(60);
        expect(rightB).toBeLessThan(200);

        // Live mutation: disabling alphaTest on left quad must immediately show blended red contribution,
        // and re-enabling alphaTest=0.5 must discard it again.
        lowOpacityMat.alphaTest = 0;
        const rb2 = await renderer.renderAndReadbackDirect(scene, camera);
        const [mutatedR] = sampleRgba(rb2.pixels, width, height, 0.25, 0.5);
        expect(mutatedR).toBeGreaterThan(60);

        lowOpacityMat.alphaTest = 0.5;
        const rb3 = await renderer.renderAndReadbackDirect(scene, camera);
        const [restoredR, , restoredB] = sampleRgba(rb3.pixels, width, height, 0.25, 0.5);
        expect(restoredR).toBeLessThan(10);
        expect(restoredB).toBeGreaterThan(245);
      } finally {
        renderer.dispose();
        kernel.dispose();
      }
    },
  );

  it.skipIf(!isNativeRenderKernelAvailable())(
    'samples 512x512 ASTC 6x6 texture with zero UV shift and clean RepeatWrapping across u=1.0',
    async ({ skip }) => {
      const width = 128;
      const height = 32;
      const kernel = createNativeRenderKernel({ width, height }).unwrap();
      const renderer = new WebGPURenderer({
        forgeax: { mode: 'direct-kernel', kernel, headless: true },
        antialias: false,
      });
      await renderer.init();
      if (!renderer.hasFeature('texture-compression-astc')) {
        renderer.dispose();
        kernel.dispose();
        return skip();
      }
      renderer.setSize(width, height, false);
      renderer.toneMapping = NoToneMapping;

      const scene = new Scene();
      const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
      camera.position.set(0, 0, 2);
      camera.lookAt(0, 0, 0);

      const astcTex = buildAstc6x6EdgeProbeTexture();
      // Map UV u across [506/512 .. 514/512] across the fullscreen quad:
      //   x in [0.00, 0.50) -> u in [506/512, 510/512) -> RED (block 84)
      //   x in [0.50, 0.75) -> u in [510/512, 512/512) -> GREEN (block 85, logical x=510..511)
      //   x in [0.75, 1.00) -> u in [1.0, 1.0 + 2/512) -> wraps via RepeatWrapping to RED (block 0)
      const geo = new PlaneGeometry(2, 2);
      const u0 = 506 / 512;
      const u1 = 514 / 512;
      geo.setAttribute(
        'uv',
        new BufferAttribute(new Float32Array([u0, 1, u1, 1, u0, 0, u1, 0]), 2),
      );
      const mat = new MeshBasicMaterial({ map: astcTex });
      scene.add(new Mesh(geo, mat));

      try {
        const rb = await renderer.renderAndReadbackDirect(scene, camera);
        // u ~ 508/512 (x=0.25): must be RED (would shift into GREEN on 516x516!)
        const [r0, g0] = sampleRgba(rb.pixels, width, height, 0.25, 0.5);
        // u ~ 511/512 (x=0.625): must be GREEN
        const [r1, g1] = sampleRgba(rb.pixels, width, height, 0.625, 0.5);
        // u ~ 513/512 (x=0.875, Repeat wrapped): must be RED
        const [r2, g2] = sampleRgba(rb.pixels, width, height, 0.875, 0.5);

        expect(r0).toBeGreaterThan(240);
        expect(g0).toBeLessThan(15);
        expect(r1).toBeLessThan(15);
        expect(g1).toBeGreaterThan(240);
        expect(r2).toBeGreaterThan(240);
        expect(g2).toBeLessThan(15);
      } finally {
        astcTex.dispose();
        renderer.dispose();
        kernel.dispose();
      }
    },
  );
});
