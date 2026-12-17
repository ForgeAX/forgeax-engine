import {
  MeshStandardNodeMaterial,
  ShadowNodeMaterial,
} from 'three/src/materials/nodes/NodeMaterials.js';
import PhysicalLightingModel from 'three/src/nodes/functions/PhysicalLightingModel.js';
import {
  BufferAttribute,
  BufferGeometry,
  DataTexture,
  RGBAFormat,
  SRGBColorSpace,
  UnsignedByteType,
} from 'three/src/Three.Core.js';
import {
  alphaT,
  anisotropy,
  anisotropyB,
  anisotropyT,
  cameraViewMatrix,
  clamp,
  diffuseColor,
  dot,
  float,
  mat3,
  materialColor,
  materialRoughness,
  max,
  metalness,
  mix,
  modelViewMatrix,
  normalize,
  normalLocal,
  normalView,
  normalViewGeometry,
  normalWorld,
  positionViewDirection,
  pow,
  roughness,
  sheen,
  sheenRoughness,
  smoothstep,
  specularColor,
  specularColorBlended,
  specularF90,
  sqrt,
  tangentGeometry,
  tangentLocal,
  texture,
  uniform,
  vec2,
  vec3,
  vec4,
  vertexColor,
} from 'three/src/Three.TSL.js';
import { describe, expect, it } from 'vitest';
import { DirectCompatibilityLedger } from '../direct/direct-compat-ledger';
import { packGeometryVertices } from '../direct/direct-geometry-packing';
import {
  packDirectNodeSurfaceExtraParams,
  prepareDirectNodeSurface,
} from '../direct/direct-node-surface';

describe('Batch 2 visual parity fixes (tangent+color, custom LightingModel)', () => {
  it('preserves vertex color when a triangle-list geometry has both tangent and color attributes', () => {
    const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const norm = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
    const uv = new Float32Array([0, 0, 1, 0, 0, 1]);
    const tan = new Float32Array([1, 0, 0, 1, 1, 0, 0, -1, 1, 0, 0, 1]);
    const colF32 = new Float32Array([0.25, 0.5, 0.75, 0.1, 0.2, 0.3, 0.9, 0.8, 0.7]);

    // 1. Dense static Float32 path
    const geoDense = new BufferGeometry();
    geoDense.setAttribute('position', new BufferAttribute(pos, 3));
    geoDense.setAttribute('normal', new BufferAttribute(norm, 3));
    geoDense.setAttribute('uv', new BufferAttribute(uv, 2));
    geoDense.setAttribute('tangent', new BufferAttribute(tan, 4));
    geoDense.setAttribute('color', new BufferAttribute(colF32, 3));
    const packedDense = packGeometryVertices(geoDense, false, 'triangle-list');
    expect(packedDense.vertices[8]).toBeCloseTo(0.25, 5);
    expect(packedDense.vertices[9]).toBeCloseTo(0.5, 5);
    expect(packedDense.vertices[10]).toBeCloseTo(0.75, 5);
    expect(packedDense.vertices[11]).toBe(2);

    // 2. Typed quantized Uint8 + skinned path (e.g. hair SkinnedMesh with tangent + color AO)
    const geoSkinned = new BufferGeometry();
    geoSkinned.setAttribute('position', new BufferAttribute(pos, 3));
    geoSkinned.setAttribute('normal', new BufferAttribute(norm, 3));
    geoSkinned.setAttribute('uv', new BufferAttribute(uv, 2));
    geoSkinned.setAttribute('tangent', new BufferAttribute(tan, 4));
    geoSkinned.setAttribute(
      'color',
      new BufferAttribute(
        new Uint8Array([51, 102, 153, 255, 25, 50, 75, 255, 200, 150, 100, 255]),
        4,
        true,
      ),
    );
    geoSkinned.setAttribute('skinIndex', new BufferAttribute(new Uint16Array(12), 4));
    geoSkinned.setAttribute(
      'skinWeight',
      new BufferAttribute(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]), 4),
    );
    const packedSkinned = packGeometryVertices(geoSkinned, true, 'triangle-list');
    expect(packedSkinned.vertices[8]).toBeCloseTo(51 / 255, 5);
    expect(packedSkinned.vertices[9]).toBeCloseTo(102 / 255, 5);
    expect(packedSkinned.vertices[10]).toBeCloseTo(153 / 255, 5);
    expect(packedSkinned.vertices[11]).toBe(4);

    // 3. Tangent-only geometry (no color) still packs tangent unchanged
    const geoTanOnly = new BufferGeometry();
    geoTanOnly.setAttribute('position', new BufferAttribute(pos, 3));
    geoTanOnly.setAttribute('tangent', new BufferAttribute(tan, 4));
    const packedTanOnly = packGeometryVertices(geoTanOnly, false, 'triangle-list');
    expect(packedTanOnly.vertices[8]).toBe(1);
    expect(packedTanOnly.vertices[11]).toBe(1);
    expect(packedTanOnly.vertices[12 + 11]).toBe(-1);
  });

  it('compiles custom setupSpecular, setupVariants, and PhysicalLightingModel subclass (HairLightingModel pattern) into 4-BGL WGSL', () => {
    const texData = new Uint8Array(4 * 4 * 4).fill(180);
    const mapTex = new DataTexture(texData, 4, 4, RGBAFormat, UnsignedByteType);
    mapTex.colorSpace = SRGBColorSpace;
    const normTex = new DataTexture(
      new Uint8Array(4 * 4 * 4).fill(128),
      4,
      4,
      RGBAFormat,
      UnsignedByteType,
    );

    const mat = new MeshStandardNodeMaterial({ map: mapTex, normalMap: normTex, roughness: 0.56 });
    mat.name = 'Hair_Short_Test';

    const nView = normalViewGeometry;
    const tView = modelViewMatrix
      .mul(vec4(tangentLocal, 0))
      .xyz.toVarying('v_hairTanView')
      .normalize();
    const bLocal = normalLocal.cross(tangentLocal).mul(tangentGeometry.w);
    const bView = modelViewMatrix.mul(vec4(bLocal, 0)).xyz.toVarying('v_hairBitanView').normalize();

    const mapNode = texture(mapTex);
    const rawLum = dot(mapNode.rgb, vec3(0.2126, 0.7152, 0.0722));
    const strandCrest = smoothstep(float(0.02), float(0.2), rawLum);
    mat.colorNode = vec4(mapNode.rgb.mul(0.5), mapNode.a);

    const nTex = texture(normTex).rgb.mul(2.0).sub(1.0);
    mat.normalNode = mat3(tView, bView, nView)
      .mul(vec3(nTex.xy.mul(vec2(1.45, 1.45)), nTex.z))
      .normalize();
    mat.aoNode = vertexColor().r;

    const baseSetupVariants = MeshStandardNodeMaterial.prototype.setupVariants;
    (mat as unknown as Record<string, unknown>).setupSpecular = () => {
      const hairF0 = vec3(0.021, 0.02, 0.019);
      specularColor.assign(hairF0);
      specularColorBlended.assign(hairF0);
      specularF90.assign(float(0.19));
    };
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

    type TslNodeExpr = ReturnType<typeof vec3>;
    interface DirectLightInput {
      readonly lightDirection: TslNodeExpr;
      readonly lightColor: TslNodeExpr;
      readonly lightNode?: {
        readonly light?: { readonly userData?: { readonly shadowOnly?: boolean } };
      };
      readonly reflectedLight: { readonly directDiffuse: { addAssign(v: unknown): void } };
    }
    interface IndirectBuilder {
      readonly context: {
        readonly ambientOcclusion: TslNodeExpr;
        readonly irradiance: TslNodeExpr;
        readonly iblIrradiance: TslNodeExpr;
        readonly reflectedLight: {
          readonly indirectDiffuse: { mulAssign(v: unknown): void };
          readonly indirectSpecular: { addAssign(v: unknown): void };
        };
      };
    }

    class TestHairLightingModel extends PhysicalLightingModel {
      private readonly bViewNode: TslNodeExpr;
      private readonly crestNode: ReturnType<typeof float>;
      private readonly uAnisoStrength = uniform(0.036);
      private readonly uRimStrength = uniform(0.026);
      constructor(bv: TslNodeExpr, crest: ReturnType<typeof float>) {
        super(false, false, false, true);
        this.bViewNode = bv;
        this.crestNode = crest;
      }
      override direct(input: DirectLightInput, builder: never): void {
        if (input?.lightNode?.light?.userData?.shadowOnly) return;
        super.direct(input as never, builder);
        const ndl = dot(normalView, input.lightDirection);
        const geoNdl = dot(normalViewGeometry, input.lightDirection);
        const backGate = smoothstep(float(-0.18), float(0.14), geoNdl);
        const wrap = clamp(ndl.add(0.24).div(1.24), 0.0, 1.0)
          .sub(max(ndl, 0.0))
          .max(0.0)
          .mul(backGate);
        input.reflectedLight.directDiffuse.addAssign(
          diffuseColor.rgb
            .mul(vec3(1.1, 0.94, 0.82))
            .mul(input.lightColor)
            .mul(wrap.mul(0.22)),
        );
      }
      override indirect(builder: IndirectBuilder): void {
        super.indirect(builder as never);
        const ctx = builder.context;
        const nw = normalize(normalWorld);
        const nv = normalize(normalView);
        const ng = normalize(normalViewGeometry);
        const vd = normalize(positionViewDirection);
        const ndv = clamp(dot(nv, vd), float(0.0), float(1.0));
        const ao = clamp(ctx.ambientOcclusion, float(0.0), float(1.0));
        const upW = smoothstep(float(-0.48), float(0.72), nw.y);
        const dN = nv.sub(ng);
        const microSlope = dot(dN, vec3(0.34, 0.86, 0.36));
        ctx.reflectedLight.indirectDiffuse.mulAssign(
          mix(float(0.3), float(1.38), upW).mul(
            clamp(float(1.0).add(microSlope.mul(2.15)), float(0.28), float(2.05)),
          ),
        );
        const skyDirView = normalize(cameraViewMatrix.mul(vec4(0.0, 1.0, 0.0, 0.0)).xyz);
        const skyHalf = normalize(skyDirView.add(vd));
        const tShift = normalize(this.bViewNode.add(nv.mul(float(0.12))));
        const th = dot(tShift, skyHalf);
        const sinTH = sqrt(max(float(1.0).sub(th.mul(th)), float(1e-4)));
        const anisoBand = pow(sinTH, float(20.0));
        const totalIrr = ctx.irradiance.add(ctx.iblIrradiance).mul(1 / Math.PI);
        const rimFres = pow(float(1.0).sub(ndv), float(3.4));
        ctx.reflectedLight.indirectSpecular.addAssign(
          totalIrr
            .mul(anisoBand.mul(this.uAnisoStrength).add(rimFres.mul(this.uRimStrength)).mul(ao))
            .mul(this.crestNode),
        );
      }
    }
    (mat as unknown as Record<string, unknown>).setupLightingModel = () =>
      new TestHairLightingModel(bView, strandCrest);

    const geo = new BufferGeometry();
    geo.setAttribute(
      'position',
      new BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 3),
    );
    geo.setAttribute(
      'normal',
      new BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), 3),
    );
    geo.setAttribute('uv', new BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1]), 2));
    geo.setAttribute(
      'tangent',
      new BufferAttribute(new Float32Array([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]), 4),
    );
    geo.setAttribute(
      'color',
      new BufferAttribute(new Float32Array([0.5, 0.5, 0.5, 1, 1, 1, 0.8, 0.8, 0.8]), 3),
    );

    const ledger = new DirectCompatibilityLedger();
    const plan = prepareDirectNodeSurface(mat, true, ledger, geo);
    expect(plan).toBeDefined();
    expect(ledger.snapshot().totalIssueBuckets).toBe(0);

    const wgsl = plan?.wgsl ?? '';
    expect(wgsl).toContain('fn forgeax_world_tangent(');
    expect(wgsl).toContain('fn forgeax_world_bitangent(');
    expect(wgsl).toContain('f0_dielectric = _tsl_spec.rgb;');
    expect(wgsl).toContain('spec_f90 = mix(_tsl_spec.a, 1.0, metallic);');
    expect(wgsl).toContain('anisotropy = clamp(_tsl_aniso.w, 0.0, 1.0);');
    expect(wgsl).toContain('fn forgeax_tsl_lm_direct(');
    expect(wgsl).toContain('fn forgeax_tsl_lm_indirect(');
    expect(wgsl).toContain('indirect_diffuse = _lm_ind_out.m0.rgb;');
    expect(wgsl).toContain('indirect_specular = _lm_ind_out.m1.rgb;');
    // Verify main + custom lighting uniforms are merged cleanly and packed with valid values
    expect(plan?.extraVec4Count).toBeGreaterThanOrEqual(2);
    const extraBuf = new Float32Array((plan?.extraVec4Count ?? 0) * 4);
    if (plan !== undefined) {
      packDirectNodeSurfaceExtraParams(mat, plan, 0, extraBuf);
    }
    const vals = Array.from(extraBuf);
    expect(vals.some((v) => Math.abs(v - 0.036) < 1e-5)).toBe(true);
    expect(vals.some((v) => Math.abs(v - 0.026) < 1e-5)).toBe(true);
    // Verify identity mat3 texture transform for stage texture lookup is non-zero
    const matMatch =
      /_fxlmi_object\.nodeUniform\d+\s*=\s*mat3x3<f32>\(u_mat\.extra\[(\d+)\]\.xyz/.exec(wgsl);
    if (matMatch !== null) {
      const mIdx = Number(matMatch[1]) * 4;
      expect(extraBuf[mIdx]).toBeCloseTo(1, 4);
      expect(extraBuf[mIdx + 5]).toBeCloseTo(1, 4);
      expect(extraBuf[mIdx + 10]).toBeCloseTo(1, 4);
    }
  });

  it('compiles a shadow node material with no separate analytic light shadow node', () => {
    const plan = prepareDirectNodeSurface(new ShadowNodeMaterial(), false);

    expect(plan?.wgsl).toContain('fn forgeax_tsl_lm_direct(');
    expect(plan?.wgsl).not.toMatch(/\bnull\b/);
  });

  it('compiles setupVariants sheen/sheenRoughness and PhysicalLightingModel.finish() (CharacterLightingModel pattern) with zero ledger issues', () => {
    const texData = new Uint8Array(4 * 4 * 4).fill(20);
    const mapTex = new DataTexture(texData, 4, 4, RGBAFormat, UnsignedByteType);
    mapTex.colorSpace = SRGBColorSpace;
    const mat = new MeshStandardNodeMaterial({ map: mapTex, roughness: 0.9, metalness: 0.0 });
    mat.name = 'TShirt_Black_Test';

    const uDirectSheen = uniform(0.04);
    const uIndirectSheen = uniform(0.46);
    const uIndirectDiffuse = uniform(1.48);

    const baseRgb = materialColor.rgb;
    const lum = dot(baseRgb, vec3(0.2126, 0.7152, 0.0722));
    const darkMask = float(1.0).sub(smoothstep(float(0.015), float(0.095), lum));
    mat.colorNode = vec4(baseRgb.add(vec3(0.002).mul(darkMask)), 1.0);
    mat.roughnessNode = clamp(materialRoughness, float(0.84), float(0.95));

    const baseSetupVariants = MeshStandardNodeMaterial.prototype.setupVariants;
    (mat as unknown as Record<string, unknown>).setupSpecular = () => {
      specularColor.assign(vec3(0.016));
      specularColorBlended.assign(mix(vec3(0.016), diffuseColor.rgb, metalness));
      specularF90.assign(float(0.15));
    };
    (mat as unknown as Record<string, unknown>).setupVariants = function (
      this: MeshStandardNodeMaterial,
      builder: unknown,
    ) {
      (baseSetupVariants as unknown as (b: unknown) => void).call(this, builder);
      const lumNow = dot(materialColor.rgb, vec3(0.2126, 0.7152, 0.0722));
      const fabricMask = float(1.0)
        .sub(smoothstep(float(0.015), float(0.095), lumNow))
        .mul(float(1.0).sub(metalness));
      sheen.assign(vec3(0.062, 0.066, 0.074).mul(fabricMask));
      sheenRoughness.assign(float(0.88));
    };

    class TestCharacterLightingModel extends PhysicalLightingModel {
      constructor() {
        super(false, true, false, false);
      }
      override direct(
        input: {
          readonly lightColor: ReturnType<typeof vec3>;
          readonly reflectedLight: { readonly directDiffuse: { addAssign(v: unknown): void } };
        },
        builder: never,
      ): void {
        super.direct(input as never, builder);
        input.reflectedLight.directDiffuse.addAssign(
          diffuseColor.rgb.mul(input.lightColor).mul(0.09),
        );
      }
      override indirect(builder: {
        readonly context: {
          readonly reflectedLight: { readonly indirectDiffuse: { mulAssign(v: unknown): void } };
        };
      }): void {
        super.indirect(builder as never);
        builder.context.reflectedLight.indirectDiffuse.mulAssign(uIndirectDiffuse);
      }
      override finish(builder: never): void {
        (
          this as unknown as { sheenSpecularDirect: { mulAssign(v: unknown): void } }
        ).sheenSpecularDirect.mulAssign(uDirectSheen);
        (
          this as unknown as { sheenSpecularIndirect: { mulAssign(v: unknown): void } }
        ).sheenSpecularIndirect.mulAssign(uIndirectSheen);
        super.finish(builder);
      }
    }
    (mat as unknown as Record<string, unknown>).setupLightingModel = () =>
      new TestCharacterLightingModel();

    const geo = new BufferGeometry();
    geo.setAttribute(
      'position',
      new BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 3),
    );
    geo.setAttribute(
      'normal',
      new BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), 3),
    );
    geo.setAttribute('uv', new BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1]), 2));

    const ledger = new DirectCompatibilityLedger();
    const plan = prepareDirectNodeSurface(mat, true, ledger, geo);
    expect(plan).toBeDefined();
    expect(ledger.snapshot().totalIssueBuckets).toBe(0);

    const wgsl = plan?.wgsl ?? '';
    expect(wgsl).toContain('variantsSheenOut');
    expect(wgsl).toContain('let _tsl_sheen =');
    expect(wgsl).toContain('sheen_color = max(_tsl_sheen.rgb, vec3<f32>(0.0));');
    expect(wgsl).toContain('fn ibl_sheen_brdf(');
    expect(wgsl).toContain('fn eval_direct_sheen(');
    expect(wgsl).toContain('fn forgeax_tsl_lm_finish(');
    expect(wgsl).toContain(
      'let _lm_fin_out = forgeax_tsl_lm_finish(sheen_direct, sheen_indirect, outgoing_lit);',
    );
    expect(wgsl).toContain(
      'let sheen_irr = select(base_hemi_irr, env_irr_out + select(vec3<f32>(0.0), hemi * sky_i * (1.0 - probe_blend),',
    );
    expect(wgsl).not.toMatch(/\bnull\b/);

    const extraBuf = new Float32Array((plan?.extraVec4Count ?? 0) * 4);
    if (plan !== undefined) {
      packDirectNodeSurfaceExtraParams(mat, plan, 0, extraBuf);
    }
    const vals = Array.from(extraBuf);
    expect(vals.some((v) => Math.abs(v - 0.04) < 1e-5)).toBe(true);
    expect(vals.some((v) => Math.abs(v - 0.46) < 1e-5)).toBe(true);
    expect(vals.some((v) => Math.abs(v - 1.48) < 1e-5)).toBe(true);
  });

  it('records compatibility diagnostics when a custom LightingModel fails or uses unsupported hooks', () => {
    const mat = new MeshStandardNodeMaterial();
    mat.name = 'UnsupportedCustomLM';
    mat.colorNode = vec4(1, 0.5, 0.25, 1);
    class BrokenLightingModel extends PhysicalLightingModel {
      override start(): void {
        // unsupported lifecycle hook
      }
      override indirect(): void {
        throw new Error('simulated unsupported builder access');
      }
    }
    (mat as unknown as Record<string, unknown>).setupLightingModel = () =>
      new BrokenLightingModel();

    const ledger = new DirectCompatibilityLedger();
    const plan = prepareDirectNodeSurface(mat, false, ledger);
    expect(plan).toBeDefined();
    const snap = ledger.snapshot();
    const codes = snap.issues.map((i) => i.code);
    expect(codes).toContain('custom-lighting-model-hook-unsupported');
    expect(codes).toContain('custom-lighting-model-unsupported');
  });

  it('preserves t_metallic_roughness when only roughnessNode or only metalnessNode is authored alongside a shared glTF ORM map', () => {
    const mkTex = (rgba: readonly [number, number, number, number], srgb = false) => {
      const t = new DataTexture(new Uint8Array(rgba), 1, 1, RGBAFormat, UnsignedByteType);
      if (srgb) t.colorSpace = SRGBColorSpace;
      t.needsUpdate = true;
      return t;
    };
    const mrTex = mkTex([255, 220, 0, 255]); // glTF ORM: G=roughness ~0.86, B=metalness 0.0

    // Case 1: roughnessNode authored, metalnessNode NOT authored, metalness=1 + metalnessMap=mrTex.
    const matRoughOnly = new MeshStandardNodeMaterial({
      name: 'GltfCharacterRoughnessNode',
      roughness: 1.0,
      metalness: 1.0,
    });
    matRoughOnly.map = mkTex([32, 32, 32, 255], true);
    matRoughOnly.normalMap = mkTex([128, 128, 255, 255]);
    matRoughOnly.roughnessMap = mrTex;
    matRoughOnly.metalnessMap = mrTex;
    matRoughOnly.aoMap = mkTex([255, 255, 255, 255]);
    matRoughOnly.colorNode = vec4(materialColor.rgb, 1.0);
    matRoughOnly.roughnessNode = clamp(materialRoughness, 0.84, 0.95);
    const baseSetupVariants = MeshStandardNodeMaterial.prototype.setupVariants;
    (matRoughOnly as unknown as Record<string, unknown>).setupVariants = function (
      this: MeshStandardNodeMaterial,
      builder: unknown,
    ) {
      (baseSetupVariants as unknown as (b: unknown) => void).call(this, builder);
      sheen.assign(vec3(0.062, 0.066, 0.074).mul(float(1.0).sub(metalness)));
      sheenRoughness.assign(float(0.88));
    };
    class MetalnessAwareLightingModel extends PhysicalLightingModel {
      override indirect(builder: {
        readonly context: {
          readonly reflectedLight: { readonly indirectDiffuse: { addAssign(v: unknown): void } };
        };
      }): void {
        super.indirect(builder as never);
        const nonMetal = float(1.0).sub(metalness);
        builder.context.reflectedLight.indirectDiffuse.addAssign(vec3(0.02).mul(nonMetal));
      }
    }
    (matRoughOnly as unknown as Record<string, unknown>).setupLightingModel = () =>
      new MetalnessAwareLightingModel();

    const geo = new BufferGeometry();
    geo.setAttribute(
      'position',
      new BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 3),
    );
    geo.setAttribute(
      'normal',
      new BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), 3),
    );
    geo.setAttribute('uv', new BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1]), 2));

    const ledger1 = new DirectCompatibilityLedger();
    const plan1 = prepareDirectNodeSurface(matRoughOnly, true, ledger1, geo);
    expect(plan1).toBeDefined();
    expect(ledger1.snapshot().totalIssueBuckets).toBe(0);
    const wgsl1 = plan1?.wgsl ?? '';
    // Standard PBR `metallic = clamp(u_mat.pbr_params.y * mr_tex.b, 0.0, 1.0)` MUST NOT be
    // overwritten by a hijacked-slot reset to `u_mat.pbr_params.y` (which forces metallic = 1.0).
    expect(wgsl1).not.toContain('metallic = clamp(u_mat.pbr_params.y, 0.0, 1.0);');
    // Custom LightingModel reading TSL `metalness` must receive `metallic` via `_p_metalness`.
    expect(wgsl1).toContain('_p_metalness: f32');
    expect(wgsl1).toMatch(/forgeax_tsl_lm_indirect\([^)]*metallic/);

    // Case 2 (symmetric): metalnessNode authored, roughnessNode NOT authored, roughnessMap=mrTex.
    const matMetalOnly = new MeshStandardNodeMaterial({
      name: 'GltfMetalnessNodeOnly',
      roughness: 1.0,
      metalness: 1.0,
    });
    matMetalOnly.map = mkTex([128, 128, 128, 255], true);
    matMetalOnly.roughnessMap = mrTex;
    matMetalOnly.metalnessMap = mrTex;
    matMetalOnly.colorNode = vec4(materialColor.rgb, 1.0);
    matMetalOnly.metalnessNode = float(0.25);

    const ledger2 = new DirectCompatibilityLedger();
    const plan2 = prepareDirectNodeSurface(matMetalOnly, false, ledger2, geo);
    expect(plan2).toBeDefined();
    expect(ledger2.snapshot().totalIssueBuckets).toBe(0);
    const wgsl2 = plan2?.wgsl ?? '';
    expect(wgsl2).not.toContain('roughness = clamp(u_mat.pbr_params.x, 0.045, 1.0);');
  });
});
