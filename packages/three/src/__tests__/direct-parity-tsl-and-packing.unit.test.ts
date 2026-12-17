import { buildKernel4BglCustomSurfaceWgsl } from '@forgeax/engine-render-kernel';
import { MeshStandardNodeMaterial } from 'three/src/materials/nodes/NodeMaterials.js';
import {
  BoxGeometry,
  DataArrayTexture,
  DataTexture,
  RGBAFormat,
  SRGBColorSpace,
  UnsignedShort4444Type,
  UnsignedShort5551Type,
  Vector2,
} from 'three/src/Three.Core.js';
import { int, materialReference, normalMap, texture, uv, vec3 } from 'three/src/Three.TSL.js';
import { describe, expect, it } from 'vitest';
import { prepareDirectNodeSurface } from '../direct/direct-node-surface';
import { extractTexturePayload } from '../direct/direct-texture-packing';

describe('direct TSL parity & texture packing regressions', () => {
  it('resets hijacked standard PBR channels before forgeax_tsl_eval when TSL claims unused slots', () => {
    const geo = new BoxGeometry(1, 1, 1);
    const texA = new DataTexture(new Uint8Array([255, 0, 0, 255]), 1, 1, RGBAFormat);
    const texB = new DataTexture(new Uint8Array([0, 255, 0, 255]), 1, 1, RGBAFormat);
    texA.needsUpdate = true;
    texB.needsUpdate = true;

    const mat = new MeshStandardNodeMaterial({ roughness: 0.6, metalness: 0.1 });
    // Samples 2 custom textures without authoring map/normalMap -> claims standard slots 0 and 1.
    mat.colorNode = texture(texA, uv()).rgb.mul(texture(texB, uv()).rgb);

    const plan = prepareDirectNodeSurface(mat, false, undefined, geo);
    expect(plan).toBeDefined();
    if (plan === undefined) throw new Error('expected compiled plan');

    const evalIdx = plan.wgsl.indexOf('let tsl_out = forgeax_tsl_eval(');
    const resetNormalIdx = plan.wgsl.indexOf('n = geom_n;');
    expect(evalIdx).toBeGreaterThan(0);
    expect(resetNormalIdx).toBeGreaterThan(0);
    // Normal reset must run BEFORE forgeax_tsl_eval so hijacked t_normal never corrupts shading.
    expect(resetNormalIdx).toBeLessThan(evalIdx);
  });

  it('propagates userData, normalScale, and default normalMapType onto the TSL WGSL bridge material', () => {
    const geo = new BoxGeometry(1, 1, 1);
    const layerData = new Uint8Array(2 * 2 * 4 * 2);
    layerData.fill(200);
    const arrTex = new DataArrayTexture(layerData, 2, 2, 2);
    arrTex.needsUpdate = true;
    const normTex = new DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1, RGBAFormat);
    normTex.needsUpdate = true;

    const mat = new MeshStandardNodeMaterial();
    mat.userData = { gain: 0.75 };
    mat.normalScale = new Vector2(0.5, 0.5);
    mat.colorNode = texture(arrTex, uv())
      .depth(int(0))
      .rgb.mul(materialReference('userData.gain', 'float'));
    mat.normalNode = normalMap(texture(normTex, uv()).rgb);

    const plan = prepareDirectNodeSurface(mat, false, undefined, geo);
    expect(plan).toBeDefined();
    if (plan === undefined) throw new Error('expected compiled plan');
    expect(plan.wgsl).toContain('forgeax_tsl_eval(');
    expect(plan.wgsl).toContain('texture_2d_array<f32>');

    // Also verify a material with explicitly undefined normalMapType still compiles normalMap().
    const matDefaultType = new MeshStandardNodeMaterial();
    (matDefaultType as unknown as { normalMapType?: number }).normalMapType = undefined;
    matDefaultType.colorNode = vec3(0.5, 0.5, 0.5);
    matDefaultType.normalNode = normalMap(texture(normTex, uv()).rgb);
    const plan2 = prepareDirectNodeSurface(matDefaultType, false, undefined, geo);
    expect(plan2).toBeDefined();
  });

  it('packs multi-layer DataArrayTexture and unpacks 4444/5551 DataTextures as linear RGBA8 UNORM', () => {
    const depth = 3;
    const w = 2;
    const h = 2;
    const rawArr = new Uint8Array(w * h * 4 * depth);
    for (let layer = 0; layer < depth; layer++) {
      const off = layer * w * h * 4;
      for (let p = 0; p < w * h; p++) {
        rawArr[off + p * 4] = (layer + 1) * 60;
        rawArr[off + p * 4 + 1] = 128;
        rawArr[off + p * 4 + 2] = 255 - layer * 50;
        rawArr[off + p * 4 + 3] = 255;
      }
    }
    const arrTex = new DataArrayTexture(rawArr, w, h, depth);
    arrTex.flipY = false;
    arrTex.needsUpdate = true;

    const arrPayload = extractTexturePayload(arrTex);
    expect(arrPayload).toBeDefined();
    if (arrPayload === undefined) throw new Error('expected arrPayload');
    expect(arrPayload.width).toBe(w);
    expect(arrPayload.height).toBe(h);
    expect(arrPayload.arrayLayerCount).toBe(depth);
    expect(arrPayload.data.byteLength).toBe(w * h * 4 * depth);
    expect(arrPayload.data[0]).toBe(60);
    expect(arrPayload.data[w * h * 4]).toBe(120);
    expect(arrPayload.data[2 * w * h * 4]).toBe(180);
    expect(arrPayload.generateMips).toBe(false);

    // Explicit generateMipmaps = true enables per-layer GPU mip generation for DataArrayTexture.
    arrTex.generateMipmaps = true;
    const arrMippedPayload = extractTexturePayload(arrTex);
    expect(arrMippedPayload).toBeDefined();
    expect(arrMippedPayload?.arrayLayerCount).toBe(depth);
    expect(arrMippedPayload?.generateMips).toBe(true);

    // UnsignedShort4444 with SRGBColorSpace: matches WebGL2 RGBA4 linear UNORM (format code 1).
    const tex4444 = new DataTexture(
      new Uint16Array([0xf84f]),
      1,
      1,
      RGBAFormat,
      UnsignedShort4444Type,
    );
    tex4444.colorSpace = SRGBColorSpace;
    tex4444.flipY = false;
    const p4444 = extractTexturePayload(tex4444);
    expect(p4444).toBeDefined();
    expect(p4444?.format).toBe(1);
    expect(Array.from(p4444?.data ?? [])).toEqual([255, 136, 68, 255]);

    // UnsignedShort5551 with SRGBColorSpace: matches WebGL2 RGB5_A1 linear UNORM (format code 1).
    const tex5551 = new DataTexture(
      new Uint16Array([(31 << 11) | (16 << 6) | (0 << 1) | 1]),
      1,
      1,
      RGBAFormat,
      UnsignedShort5551Type,
    );
    tex5551.colorSpace = SRGBColorSpace;
    tex5551.flipY = false;
    const p5551 = extractTexturePayload(tex5551);
    expect(p5551).toBeDefined();
    expect(p5551?.format).toBe(1);
    expect(p5551?.data[0]).toBe(255);
    expect(p5551?.data[1]).toBeGreaterThanOrEqual(130);
    expect(p5551?.data[2]).toBe(0);
    expect(p5551?.data[3]).toBe(255);
  });

  it('isolates TSL obj.params1.xy from built-in lod_fade and light_channels so InstancedMesh instances 1..N are not discarded', () => {
    const geo = new BoxGeometry(1, 1, 1);
    const tex = new DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, RGBAFormat);
    tex.needsUpdate = true;

    const mat = new MeshStandardNodeMaterial({ roughness: 0.55, metalness: 0.05 });
    mat.colorNode = texture(tex, uv()).rgb;

    const plan = prepareDirectNodeSurface(mat, false, undefined, geo);
    expect(plan).toBeDefined();
    if (plan === undefined) throw new Error('expected compiled plan');

    // DirectSceneSink writes 0-based instanceIndex into obj.params1.x and TSL reference() scalar
    // into obj.params1.y. Custom TSL surfaces must not feed those slots into lod_fade or light_channels.
    expect(plan.wgsl).toContain('0xffffffffu, 0u');
    expect(plan.wgsl).not.toContain('~bitcast<u32>(obj.params1.y)');
    expect(plan.wgsl).not.toContain('bitcast<u32>(obj.params1.x)');
  });

  it('packs many custom vertex varyings within WebGPU maxInterStageShaderVariables (<= 16)', () => {
    const extraVaryings = [
      { name: 'nodeVarying0', type: 'vec3<f32>' },
      { name: 'nodeVarying1', type: 'f32' },
      { name: 'nodeVarying2', type: 'vec2<f32>' },
      { name: 'nodeVarying3', type: 'vec2<f32>' },
      { name: 'nodeVarying4', type: 'vec3<f32>' },
      { name: 'nodeVarying5', type: 'f32' },
      { name: 'nodeVarying6', type: 'f32' },
      { name: 'nodeVarying7', type: 'f32' },
      { name: 'nodeVarying8', type: 'vec2<f32>' },
      { name: 'nodeVarying9', type: 'u32', interpolate: 'flat' },
      { name: 'nodeVarying10', type: 'u32', interpolate: 'flat' },
      { name: 'nodeVarying11', type: 'vec4<f32>' },
    ];
    const wgsl = buildKernel4BglCustomSurfaceWgsl({
      skinned: false,
      extraVec4Count: 0,
      extraVaryings,
      vsExtraVaryingsWgsl: extraVaryings
        .map((v) =>
          v.type === 'u32' ? `  out.${v.name} = 1u;` : `  out.${v.name} = ${v.type}(0.5);`,
        )
        .join('\n'),
      fsSurfaceWgsl: `  base = in.nodeVarying0 + vec3<f32>(in.nodeVarying1 + in.nodeVarying2.x + in.nodeVarying3.y + in.nodeVarying4.z + in.nodeVarying5 + in.nodeVarying6 + in.nodeVarying7 + in.nodeVarying8.x + f32(in.nodeVarying9 + in.nodeVarying10) + in.nodeVarying11.w);`,
      customObjectParamsXY: true,
    });
    const vsOutMatch = /struct\s+VsOut\s*\{([\s\S]*?)\};/.exec(wgsl);
    expect(vsOutMatch).not.toBeNull();
    const locations = [...(vsOutMatch?.[1] ?? '').matchAll(/@location\((\d+)\)/g)].map((m) =>
      Number(m[1]),
    );
    expect(locations.length).toBeLessThanOrEqual(16);
    expect(Math.max(...locations)).toBeLessThan(16);
    expect(wgsl).toContain('in._pk_v0.');
    expect(wgsl).not.toContain('in.nodeVarying0');
  });
});
