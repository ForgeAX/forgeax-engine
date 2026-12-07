import {
  createNativeRenderKernel,
  isNativeRenderKernelAvailable,
} from '@forgeax/engine-render-kernel/native';
import {
  MeshLambertNodeMaterial,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
} from 'three/src/materials/nodes/NodeMaterials.js';
import {
  BufferAttribute,
  BufferGeometry,
  Color,
  CompressedTexture,
  DataTexture,
  EquirectangularReflectionMapping,
  FloatType,
  LinearSRGBColorSpace,
  Mesh,
  MeshLambertMaterial,
  MeshStandardMaterial,
  NoColorSpace,
  NoToneMapping,
  OrthographicCamera,
  PlaneGeometry,
  RED_GREEN_RGTC2_Format,
  RG11_EAC_Format,
  RGBA_ASTC_4x4_Format,
  RGBAFormat,
  Scene,
  UnsignedByteType,
} from 'three/src/Three.Core.js';
import {
  alphaT,
  anisotropy,
  anisotropyB,
  anisotropyT,
  clamp,
  color,
  dot,
  float,
  mix,
  modelViewMatrix,
  normalLocal,
  normalView,
  positionViewDirection,
  pow,
  roughness,
  tangentGeometry,
  tangentLocal,
  vec4,
} from 'three/src/Three.TSL.js';
import { describe, expect, it } from 'vitest';
import { resolveEffectiveEnvMapIntensity } from '../direct/direct-material-packing';
import { prepareDirectNodeSurface } from '../direct/direct-node-surface';
import { extractCompressedTexture } from '../direct/direct-texture-packing';
import { WebGPURenderer } from '../index';

function makeQuadGeometry(): BufferGeometry {
  const geo = new BufferGeometry();
  geo.setAttribute(
    'position',
    new BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 3),
  );
  geo.setAttribute('normal', new BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), 3));
  geo.setAttribute('uv', new BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1]), 2));
  geo.setAttribute(
    'tangent',
    new BufferAttribute(new Float32Array([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]), 4),
  );
  return geo;
}

describe('DirectNodeSurface viewDirection normalization, orthonormal aniso frame, and 2-ch KTX2 normal formats', () => {
  it('emits normalized, zero-safe, ortho-aware forgeax_view_dir for v_positionViewDirection (car paint Fresnel flop)', () => {
    const mat = new MeshPhysicalNodeMaterial({
      metalness: 0.08,
      roughness: 0.22,
      clearcoat: 1.0,
      clearcoatRoughness: 0.04,
    });
    const facing = clamp(dot(normalView, positionViewDirection), 0, 1);
    mat.colorNode = mix(color('#cbc4b2'), color('#e9e4d8'), pow(facing, float(1.45)));

    const plan = prepareDirectNodeSurface(mat, false, undefined, makeQuadGeometry());
    expect(plan).toBeDefined();
    const wgsl = plan?.wgsl ?? '';
    expect(wgsl).toContain('fn forgeax_view_dir(');
    expect(wgsl).toContain('dot(vp_row3, vp_row3) < 1e-8');
    expect(wgsl).toContain('d * inverseSqrt(len2)');
    expect(wgsl).toContain('forgeax_view_dir(in.world_pos, u_view.view_mat, u_view.view_proj)');
    expect(wgsl).not.toContain('(-(u_view.view_mat * vec4<f32>(in.world_pos, 1.0)).xyz)');
  });

  it('re-orthogonalizes aniso_b against normal-mapped n in custom setupVariants (hair anisotropy)', () => {
    const mat = new MeshStandardNodeMaterial({ roughness: 0.56 });
    const tView = modelViewMatrix
      .mul(vec4(tangentLocal, 0))
      .xyz.toVarying('v_hairTanView')
      .normalize();
    const bLocal = normalLocal.cross(tangentLocal).mul(tangentGeometry.w);
    const bView = modelViewMatrix.mul(vec4(bLocal, 0)).xyz.toVarying('v_hairBitanView').normalize();

    const baseSetupVariants = MeshStandardNodeMaterial.prototype.setupVariants;
    (mat as unknown as Record<string, unknown>).setupVariants = function (
      this: MeshStandardNodeMaterial,
      builder: unknown,
    ) {
      (baseSetupVariants as unknown as (b: unknown) => void).call(this, builder);
      const anisoVal = float(0.72);
      anisotropy.assign(anisoVal);
      alphaT.assign(mix(roughness.pow2(), float(1.0), anisoVal.pow2()));
      anisotropyT.assign(tView);
      anisotropyB.assign(bView);
    };

    const plan = prepareDirectNodeSurface(mat, false, undefined, makeQuadGeometry());
    expect(plan).toBeDefined();
    const wgsl = plan?.wgsl ?? '';
    expect(wgsl).toContain('let _ab_unit = _tsl_aniso.xyz / _ab_len;');
    expect(wgsl).toContain('aniso_t = _at_raw / _at_len;');
    expect(wgsl).toContain('aniso_b = normalize(cross(n, aniso_t));');
  });

  it('maps 2-channel BC5/EAC-RG11 and linear ASTC normal textures to linear GPU formats', () => {
    const cases = [
      { threeFmt: RED_GREEN_RGTC2_Format, expected: 'bc5-rg-unorm' },
      { threeFmt: RG11_EAC_Format, expected: 'eac-rg11unorm' },
      { threeFmt: RGBA_ASTC_4x4_Format, expected: 'astc-4x4-unorm' },
    ] as const;
    for (const c of cases) {
      const tex = new CompressedTexture([{ data: new Uint8Array(16), width: 4, height: 4 }], 4, 4);
      tex.format = c.threeFmt as never;
      tex.colorSpace = NoColorSpace;
      const extracted = extractCompressedTexture(tex);
      expect(extracted).toBeDefined();
      expect(extracted?.format).toBe(c.expected);
    }
  });

  it('gates TSL alphaTestNode alphaToCoverage discard on MSAA render flag bit (128u)', () => {
    const mat = new MeshStandardNodeMaterial({
      color: 0x202020,
      alphaTest: 0.5,
      alphaToCoverage: true,
    });
    mat.alphaTestNode = float(0.45);
    const plan = prepareDirectNodeSurface(mat, false, undefined, makeQuadGeometry());
    expect(plan).toBeDefined();
    const wgsl = plan?.wgsl ?? '';
    expect(wgsl).toContain(
      'if (((mat_flags & 512u) == 0u || (u_view.view_flags.x & 128u) == 0u) && alpha <= alpha_cutoff) { discard; }',
    );
  });

  it('writes opaque alpha=255 for alphaToCoverage cutout materials on non-MSAA targets (no alpha holes)', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const w = 64;
    const h = 64;
    const kernel = createNativeRenderKernel({ width: w, height: h }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    try {
      await renderer.init();
      renderer.setSize(w, h, false);
      renderer.toneMapping = NoToneMapping;
      renderer.toneMappingExposure = 1.0;

      // Horizontal alpha gradient across [0, 255] so many fragments sit in the alphaTest transition band
      const texW = 64;
      const texH = 4;
      const data = new Uint8Array(texW * texH * 4);
      for (let y = 0; y < texH; y++) {
        for (let x = 0; x < texW; x++) {
          const i = (y * texW + x) * 4;
          data[i] = 30;
          data[i + 1] = 30;
          data[i + 2] = 32;
          data[i + 3] = Math.round((x / (texW - 1)) * 255);
        }
      }
      const map = new DataTexture(data, texW, texH, RGBAFormat, UnsignedByteType);
      map.needsUpdate = true;

      const scene = new Scene();
      scene.background = new Color(0x101010);
      const quad = new Mesh(
        new PlaneGeometry(4, 4),
        new MeshStandardMaterial({
          color: 0xffffff,
          map,
          alphaTest: 0.5,
          alphaToCoverage: true,
          transparent: false,
        }),
      );
      scene.add(quad);
      const cam = new OrthographicCamera(-2, 2, 2, -2, 0.1, 10);
      cam.position.set(0, 0, 5);
      cam.lookAt(0, 0, 0);

      const { pixels } = await renderer.renderAndReadbackDirect(scene, cam);
      let fractionalAlphaPixels = 0;
      for (let i = 3; i < pixels.length; i += 4) {
        if ((pixels[i] ?? 0) !== 255) {
          fractionalAlphaPixels += 1;
        }
      }
      expect(fractionalAlphaPixels).toBe(0);
    } finally {
      await renderer.dispose();
      kernel.dispose();
    }
  });

  it('forces opaque alpha=255 even with 4x MSAA alphaToCoverage while preserving transparent canvas clearAlpha=0', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const w = 64;
    const h = 64;
    const kernel = createNativeRenderKernel({ width: w, height: h }).unwrap();
    const renderer = new WebGPURenderer({
      antialias: true,
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    try {
      await renderer.init();
      renderer.setSize(w, h, false);
      renderer.toneMapping = NoToneMapping;
      renderer.toneMappingExposure = 1.0;

      const texW = 64;
      const texH = 4;
      const data = new Uint8Array(texW * texH * 4);
      for (let y = 0; y < texH; y++) {
        for (let x = 0; x < texW; x++) {
          const i = (y * texW + x) * 4;
          data[i] = 30;
          data[i + 1] = 30;
          data[i + 2] = 32;
          data[i + 3] = Math.round((x / (texW - 1)) * 255);
        }
      }
      const map = new DataTexture(data, texW, texH, RGBAFormat, UnsignedByteType);
      map.needsUpdate = true;

      const scene = new Scene();
      scene.background = new Color(0x101010);
      scene.add(
        new Mesh(
          new PlaneGeometry(4, 4),
          new MeshStandardMaterial({
            color: 0xffffff,
            map,
            alphaTest: 0.5,
            alphaToCoverage: true,
            transparent: false,
          }),
        ),
      );
      const cam = new OrthographicCamera(-2, 2, 2, -2, 0.1, 10);
      cam.position.set(0, 0, 5);
      cam.lookAt(0, 0, 0);

      // Opaque canvas (clearAlpha = 1.0): UE 5.8.1 FLAG_ALPHA_CHANNEL == 0 forces OutColor.a = 255.
      renderer.setClearColor(0x101010, 1.0);
      const opaquePx = (await renderer.renderAndReadbackDirect(scene, cam)).pixels;
      let badOpaque = 0;
      for (let i = 3; i < opaquePx.length; i += 4) {
        if ((opaquePx[i] ?? 0) !== 255) badOpaque += 1;
      }
      expect(badOpaque).toBe(0);

      // Transparent canvas (clearAlpha = 0.0): empty background must preserve alpha = 0.
      const emptyScene = new Scene();
      renderer.setClearColor(0x000000, 0.0);
      const transPx = (await renderer.renderAndReadbackDirect(emptyScene, cam)).pixels;
      expect(transPx[3]).toBe(0);
    } finally {
      await renderer.dispose();
      kernel.dispose();
    }
  });

  it('disables scene.environment IBL for MeshLambert(Node)Material and setupEnvironment()=>null subclasses (settlement grass/cypress fix)', async () => {
    const lambert = new MeshLambertMaterial({ color: 0xffffff });
    const lambertNode = new MeshLambertNodeMaterial({ color: 0xffffff });
    const std = new MeshStandardMaterial({ color: 0xffffff });
    const stdNode = new MeshStandardNodeMaterial({ color: 0xffffff });
    class NoEnvGrassMaterial extends MeshStandardNodeMaterial {
      override setupEnvironment(): null {
        return null;
      }
    }
    const noEnvGrass = new NoEnvGrassMaterial({ color: 0xffffff });
    const explicitEnv = new DataTexture(new Float32Array(16), 2, 2, RGBAFormat, FloatType);
    const lambertWithEnv = new MeshLambertMaterial({ envMap: explicitEnv, envMapIntensity: 0.7 });

    expect(resolveEffectiveEnvMapIntensity(lambert as never)).toBe(0);
    expect(resolveEffectiveEnvMapIntensity(lambertNode as never)).toBe(0);
    expect(resolveEffectiveEnvMapIntensity(noEnvGrass as never)).toBe(0);
    expect(resolveEffectiveEnvMapIntensity(std as never)).toBe(1);
    expect(resolveEffectiveEnvMapIntensity(stdNode as never)).toBe(1);
    expect(resolveEffectiveEnvMapIntensity(lambertWithEnv as never)).toBeCloseTo(0.7, 5);

    if (!isNativeRenderKernelAvailable()) return;
    const w = 32;
    const h = 32;
    const kernel = createNativeRenderKernel({ width: w, height: h }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    try {
      await renderer.init();
      renderer.setSize(w, h, false);
      renderer.toneMapping = NoToneMapping;
      renderer.toneMappingExposure = 1.0;

      // Uniform bright blue environment map, zero scene lights
      const ew = 16;
      const eh = 8;
      const edata = new Float32Array(ew * eh * 4);
      for (let i = 0; i < ew * eh; i++) {
        edata[i * 4] = 0.05;
        edata[i * 4 + 1] = 0.2;
        edata[i * 4 + 2] = 2.0;
        edata[i * 4 + 3] = 1.0;
      }
      const envTex = new DataTexture(edata, ew, eh, RGBAFormat, FloatType);
      envTex.mapping = EquirectangularReflectionMapping;
      envTex.colorSpace = LinearSRGBColorSpace;
      envTex.needsUpdate = true;

      const cam = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
      cam.position.set(0, 0, 5);
      cam.lookAt(0, 0, 0);

      // MeshLambertNodeMaterial must NOT receive blue scene.environment IBL
      const lambertScene = new Scene();
      lambertScene.background = new Color(0x000000);
      lambertScene.environment = envTex;
      lambertScene.add(
        new Mesh(new PlaneGeometry(2, 2), new MeshLambertNodeMaterial({ color: 0xffffff })),
      );
      const lamPx = (await renderer.renderAndReadbackDirect(lambertScene, cam)).pixels;
      const center = (Math.floor(h / 2) * w + Math.floor(w / 2)) * 4;
      expect(lamPx[center + 2] ?? 255).toBeLessThan(15);

      // MeshStandardNodeMaterial MUST still receive blue scene.environment IBL
      const stdScene = new Scene();
      stdScene.background = new Color(0x000000);
      stdScene.environment = envTex;
      stdScene.add(
        new Mesh(
          new PlaneGeometry(2, 2),
          new MeshStandardNodeMaterial({ color: 0xffffff, roughness: 1.0 }),
        ),
      );
      const stdPx = (await renderer.renderAndReadbackDirect(stdScene, cam)).pixels;
      expect(stdPx[center + 2] ?? 0).toBeGreaterThan(150);
    } finally {
      await renderer.dispose();
      kernel.dispose();
    }
  });
});
