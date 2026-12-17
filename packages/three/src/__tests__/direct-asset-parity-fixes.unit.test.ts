import {
  createNativeRenderKernel,
  isNativeRenderKernelAvailable,
} from '@forgeax/engine-render-kernel/native';
import { describe, expect, it } from 'vitest';
import { blurCubemapBaseHalfFaces } from '../direct/direct-cube-capture.js';
import {
  existingMaterialScalarsMatch,
  extractMaterialProps,
  type ThreeMaterialLike,
} from '../direct/direct-material-packing.js';
import {
  buildMultiUvMapShaderKey,
  buildMultiUvMapShaderSpec,
  hasDistinctTextureUvTransform,
  needsExtraTangentBinding,
  resolveTextureSecUvAttr,
} from '../direct/direct-multi-uv-maps.js';
import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  Color,
  DataTexture,
  DataUtils,
  InstancedMesh,
  Matrix4,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  NoToneMapping,
  OrthographicCamera,
  RGBAFormat,
  Scene,
  UnsignedByteType,
  WebGPURenderer,
} from '../index.js';

describe('Three.js direct-kernel asset-parity fixes', () => {
  it('preserves HDR specularColor in extractMaterialProps and detects changes in existingMaterialScalarsMatch', () => {
    const mat = new MeshPhysicalMaterial({
      color: 0xffff44,
      ior: 1.45,
      specularIntensity: 1.0,
    });
    mat.specularColor.setRGB(2, 2, 2);

    const props = extractMaterialProps(mat);
    expect(props.specularColor).toEqual([2, 2, 2]);

    const fakeEntry = {
      ...props,
      specularColor: [...props.specularColor] as [number, number, number],
      sheenColor: [...props.sheenColor] as [number, number, number],
      baseColor: [...props.baseColor] as [number, number, number, number],
      emissive: [...props.emissive] as [number, number, number],
      uvTransform: [...props.uvTransform] as [number, number, number, number, number, number],
      flipYMap: false,
    };
    expect(
      existingMaterialScalarsMatch(fakeEntry as never, mat as unknown as ThreeMaterialLike),
    ).toBe(true);

    mat.specularColor.setRGB(1, 1, 1);
    expect(
      existingMaterialScalarsMatch(fakeEntry as never, mat as unknown as ThreeMaterialLike),
    ).toBe(false);
  });

  it('routes explicit vertex tangents via storage buffer when a mesh has both color and tangent with normalMap', () => {
    const geo = new BufferGeometry();
    geo.setAttribute(
      'position',
      new BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 3),
    );
    geo.setAttribute(
      'color',
      new BufferAttribute(new Float32Array([1, 1, 1, 1, 1, 1, 1, 1, 1]), 3),
    );
    geo.setAttribute(
      'tangent',
      new BufferAttribute(new Float32Array([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]), 4),
    );
    const nTex = new DataTexture(
      new Uint8Array([128, 128, 255, 255]),
      1,
      1,
      RGBAFormat,
      UnsignedByteType,
    );

    const matWithNorm = new MeshStandardMaterial({ vertexColors: true, normalMap: nTex });
    const matNoNorm = new MeshStandardMaterial({ vertexColors: true });

    expect(needsExtraTangentBinding(matWithNorm as unknown as ThreeMaterialLike, geo)).toBe(true);
    expect(needsExtraTangentBinding(matNoNorm as unknown as ThreeMaterialLike, geo)).toBe(false);

    const props = extractMaterialProps(matWithNorm);
    const key = buildMultiUvMapShaderKey(
      undefined,
      false,
      false,
      false,
      false,
      props,
      false,
      true,
      false,
    );
    expect(key).toContain(':tanS');

    const spec = buildMultiUvMapShaderSpec(false, false, false, false, false, false, true, false);
    expect(spec.wgsl).toContain('var<storage, read> s_extra_tan: array<vec4<f32>>;');
    expect(spec.wgsl).toContain('out.world_t = vec4<f32>(_et_norm, _et.w * det_sign);');
    expect(spec.wgsl).toContain('out.world_b = cross(out.world_n, _et_norm) * (_et.w * det_sign);');
    expect(
      spec.customMaterialLayout.some(
        (e) => e.binding === 7 && e.kind === 'read-only-storage-buffer',
      ),
    ).toBe(true);
  });

  it('detects per-slot KHR_texture_transform divergence and supports secondary UV roughness/metalness maps', () => {
    const mrTex = new DataTexture(
      new Uint8Array([255, 128, 0, 255]),
      1,
      1,
      RGBAFormat,
      UnsignedByteType,
    );
    mrTex.repeat.set(20, 20);
    const aoTex = new DataTexture(
      new Uint8Array([200, 200, 200, 255]),
      1,
      1,
      RGBAFormat,
      UnsignedByteType,
    );
    aoTex.repeat.set(1, 1);

    const mat = new MeshStandardMaterial({ roughnessMap: mrTex, aoMap: aoTex });
    const props = extractMaterialProps(mat);
    expect(hasDistinctTextureUvTransform(aoTex, props.uvTransform)).toBe(true);
    expect(hasDistinctTextureUvTransform(mrTex, props.uvTransform)).toBe(false);

    const geo = new BufferGeometry();
    geo.setAttribute('uv', new BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1]), 2));
    geo.setAttribute('uv1', new BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1]), 2));
    mrTex.channel = 1;
    expect(resolveTextureSecUvAttr(mrTex, 0, geo)).toBe('uv1');

    const spec = buildMultiUvMapShaderSpec(true, false, false, false, false, true, false, false);
    expect(spec.wgsl).toContain(
      'let mr_sec_tex = textureSample(t_metallic_roughness, s_albedo, mr_uv_xform);',
    );
  });

  it('preserves white-furnace energy across 2-pass spherical Gaussian cubemap blur', () => {
    const size = 8;
    const cubeU16 = new Uint16Array(6 * size * size * 4);
    const rH = DataUtils.toHalfFloat(1.5);
    const gH = DataUtils.toHalfFloat(0.75);
    const bH = DataUtils.toHalfFloat(0.25);
    const aH = DataUtils.toHalfFloat(1.0);
    for (let i = 0; i < 6 * size * size; i++) {
      cubeU16[i * 4] = rH;
      cubeU16[i * 4 + 1] = gH;
      cubeU16[i * 4 + 2] = bH;
      cubeU16[i * 4 + 3] = aH;
    }
    blurCubemapBaseHalfFaces(cubeU16, size, 0.04);
    for (let i = 0; i < 6 * size * size; i++) {
      expect(DataUtils.fromHalfFloat(cubeU16[i * 4] ?? 0)).toBeCloseTo(1.5, 2);
      expect(DataUtils.fromHalfFloat(cubeU16[i * 4 + 1] ?? 0)).toBeCloseTo(0.75, 2);
      expect(DataUtils.fromHalfFloat(cubeU16[i * 4 + 2] ?? 0)).toBeCloseTo(0.25, 2);
    }
    // Sanity check Color import stays clean
    expect(new Color(1, 1, 1).r).toBe(1);
  });

  it('renders every submesh group and material of a multi-material InstancedMesh', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const w = 96;
    const h = 96;
    const kernel = createNativeRenderKernel({ width: w, height: h }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    try {
      await renderer.init();
      renderer.setSize(w, h, false);
      renderer.toneMapping = NoToneMapping;

      const scene = new Scene();
      scene.background = new Color(0x000000);
      const cam = new OrthographicCamera(-2, 2, 2, -2, 0.1, 10);
      cam.position.set(0, 0, 5);

      // BoxGeometry has 6 material groups; front face (+Z) is group 4!
      // Before the multi-group InstancedMesh fix, group 4 used material[0] (red) instead of material[4] (green).
      const geo = new BoxGeometry(1.2, 1.2, 1.2);
      const mats = [
        new MeshBasicMaterial({ color: 0xff0000 }),
        new MeshBasicMaterial({ color: 0xff0000 }),
        new MeshBasicMaterial({ color: 0xff0000 }),
        new MeshBasicMaterial({ color: 0xff0000 }),
        new MeshBasicMaterial({ color: 0x00ff00 }), // +Z front face (group 4)
        new MeshBasicMaterial({ color: 0x0000ff }),
      ];
      const inst = new InstancedMesh(geo, mats, 2);
      inst.setMatrixAt(0, new Matrix4().makeTranslation(-0.9, 0, 0));
      inst.setMatrixAt(1, new Matrix4().makeTranslation(0.9, 0, 0));
      inst.instanceMatrix.needsUpdate = true;
      scene.add(inst);

      const px = (await renderer.renderAndReadbackDirect(scene, cam)).pixels;
      // Sample centers of left instance (x=26, y=48) and right instance (x=70, y=48)
      for (const cx of [26, 70]) {
        const idx = (48 * w + cx) * 4;
        expect(px[idx] ?? 255).toBeLessThan(10); // R ~ 0
        expect(px[idx + 1] ?? 0).toBeGreaterThan(240); // G ~ 255 (group 4!)
        expect(px[idx + 2] ?? 255).toBeLessThan(10); // B ~ 0
      }
    } finally {
      await renderer.dispose();
      kernel.dispose();
    }
  });
});
