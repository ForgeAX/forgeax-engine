// Wave E Stream E2 unit & real Dawn Tint WGSL compilation suite:
// Verifies Contract A 26+4 slots, 22 shading models, 7 companion passes, Tier-0/Tier-1 @group(1) budget,
// MAT-P0-7/8/9/12, surface_v1 (deform_vertex + evaluate_surface + vec3/vec4 finish_surface), and #5958 TSL GBuffer.
import { createHash } from 'node:crypto';
import { CLIPPING_WGSL, DIRECT_DFG_LUT_SIZE, directDfgLutBytes } from '@forgeax/engine-shader';
import { SUBSURFACE_DIFFUSION_COMPACT_WGSL } from '@forgeax/engine-shader/feature-sss';
import {
  buildKernel4BglPbrWgsl,
  buildKernelUniformPbrWgsl,
  MATERIAL_UBO_FLOATS,
  packWaveETier1MaterialParams,
  resolveMaterialGroup1Plan,
} from '@forgeax/engine-shader/kernel-frame';
import * as dawn from 'upstream-webgpu';
import { describe, expect, it } from 'vitest';
import { mountRenderPluginsSync, RenderPluginSlotRegistry } from '../graph/render-plugin-host.js';
import {
  buildKernel4BglCustomDeferredGbufferWgsl,
  buildKernel4BglCustomGBufferWgsl,
  buildKernel4BglCustomSurfaceWgsl,
  buildStandardMaterial4BglWgsl,
  buildStandardMaterialCompanionPrograms,
  classifyMaterialEarlyPassRouting,
  computeMaterialRenderStateBits,
  deduplicateMaterialSlotSamplers,
  deriveStandardMaterialProgramKey,
  encodeKernelShadingModelCode,
  GPU_BUF_COPY_DST,
  GPU_BUF_COPY_SRC,
  GPU_BUF_INDEX,
  GPU_BUF_INDIRECT,
  GPU_BUF_STORAGE,
  GPU_BUF_UNIFORM,
  GPU_BUF_VERTEX,
  KERNEL_SHADING_MODELS,
  type KernelShadingModel,
  MaterialResourceBudgetError,
  needsForwardInDeferred,
  packExtendedSlotUvRecord,
  RENDER_STATE_ALPHA_TO_COVERAGE,
  RENDER_STATE_FRONT_FACE_CW,
  RENDER_STATE_MULTIPLICATIVE_BLEND,
  RENDER_STATE_PREMULTIPLIED_BLEND,
  RENDER_STATE_SEEDED_EQUAL,
  STANDARD_MATERIAL_TEXTURE_SLOTS,
  type StandardMaterialPassKind,
  StandardMaterialTextureSlot,
  validateKernelVertexInputLayout,
} from '../index.js';
import { createSubsurfaceScatterKernelFeature } from '../pipeline/features/subsurface-scatter-feature.js';
import { physicalMaterialExtensionsPlugin } from '../plugins/physical-material-extensions.js';

describe('Wave E Stream E2: Two-Tier @group(1) Material Builder, 22 Shading Models & MAT-P0 Gates', () => {
  it('bounds extended shader inputs once without clipping pre-texture colors or distance flags', () => {
    const input = { extendedMapSlots: ['roughnessTexture'] as const };
    const built = buildStandardMaterial4BglWgsl(input);
    const plan = resolveMaterialGroup1Plan(input, built.programKey);
    expect(plan.tierIndex).toBe(1);
    const material = {
      key: 'extended',
      baseColor: [1, 1, 1, 1],
      iridescenceIor: 0.7,
      subsurfaceColor: [-1, 0.5, 2],
      thinTransmittanceColor: [2, -1, 0.5],
      thinSurfaceCoverage: 4,
      thinCoatingOpacity: -1,
      hairBacklit: -1,
      clothWeight: 2,
      triplanar: { scale: -2, sharpness: 128 },
      eyeIrisRegion: [-2, 1.2, 3],
      phongShininess: 0,
      lightMapIntensity: -1,
      diffuseTransmissionColor: [3, -2, 1],
    } as const;
    const extra = packWaveETier1MaterialParams(material, plan).subarray(MATERIAL_UBO_FLOATS);
    expect(extra[1]).toBe(1);
    expect([...extra.slice(4, 7)]).toEqual([3, -2, 1]);
    expect([...extra.slice(8, 11)]).toEqual([0, 0.5, 1]);
    expect([...extra.slice(12, 16)]).toEqual([1, 0, 0.5, 1]);
    expect(extra[16]).toBe(-2);
    expect(extra[18]).toBe(1);
    expect([...extra.slice(20, 24)]).toEqual([0, 1, 1, 0]);
    expect(extra[31]).toBe(0);
    expect(extra[35]).toBeCloseTo(1e-4, 7);
    expect(extra[36]).toBe(32);
    expect(
      packWaveETier1MaterialParams(
        { ...material, shadingModel: 'distance', distanceReferencePosition: [0, 0, 0] },
        plan,
      )[MATERIAL_UBO_FLOATS + 31],
    ).toBe(1);
    expect(built.wgsl).not.toMatch(/(?:saturate|max)\(u_mat\.extra\[(?:0|2|3|4|5|7)\]\.\w+[,)]/);
    expect(built.wgsl).toContain('saturate(u_mat.extra[2].w * scatter_mask_tex)');
  });

  it('resolves unlit from the parent shading model before generating forward code', () => {
    for (const shadingModel of ['default-lit', 'unlit'] as const) {
      const programs = buildStandardMaterialCompanionPrograms({
        shadingModel,
        extendedMapSlots: ['roughnessTexture'],
      });
      const forward = programs.get('forward')?.wgsl;
      expect(forward).toBeDefined();
      expect(forward).not.toContain('mat_flags & 8u');
      expect(forward?.includes('let _unlit_hdr')).toBe(shadingModel === 'unlit');
    }
  });
  it('shares the selected normal source across extended Standard companion passes', () => {
    const input = { extendedMapSlots: ['roughnessTexture'] as const, alphaMode: 'mask' as const };
    const smooth = buildStandardMaterialCompanionPrograms({ ...input, flatShading: false });
    const flat = buildStandardMaterialCompanionPrograms({ ...input, flatShading: true });
    expect([...smooth.keys()]).toEqual([...flat.keys()]);
    expect(smooth.has('forward')).toBe(true);
    expect(smooth.has('deferred-gbuffer-full')).toBe(true);
    for (const [pass, program] of smooth) {
      const other = flat.get(pass);
      expect(program.programKey).not.toEqual(other?.programKey);
      expect(program.wgsl).not.toMatch(/use_flat|flat_cross|raw_mat_flags & 128u/);
      expect(other?.wgsl).not.toMatch(
        /use_flat|raw_mat_flags & 128u|geometricNormalSpread\(geom_n\)/,
      );
      expect(other?.wgsl).toContain('cross(dpos_dy, dpos_dx)');
    }
  });

  it('routes opaque models to exactly the GBuffer companions the shader can supply', () => {
    for (const shadingModel of KERNEL_SHADING_MODELS) {
      const program = buildStandardMaterial4BglWgsl({ shadingModel });
      const separate = needsForwardInDeferred({ key: shadingModel, shadingModel });
      expect(program.companionPasses.includes('deferred-gbuffer-full'), shadingModel).toBe(
        !separate,
      );
      expect(program.companionPasses.includes('deferred-gbuffer-compact'), shadingModel).toBe(
        !separate,
      );
    }
    expect(needsForwardInDeferred({ key: 'forced', forwardOnlyInDeferred: true })).toBe(true);
    for (const input of [
      { forwardOnlyInDeferred: true },
      { extendedMapSlots: ['gradientMap'] as const },
      { extendedMapSlots: ['matcapTexture'] as const },
    ]) {
      const programs = buildStandardMaterialCompanionPrograms(input);
      expect(programs.has('forward')).toBe(true);
      expect(programs.has('deferred-gbuffer-full')).toBe(false);
      expect(programs.has('deferred-gbuffer-compact')).toBe(false);
    }
    expect(needsForwardInDeferred({ key: 'gradient', gradientMapKey: 'g' })).toBe(true);
    expect(needsForwardInDeferred({ key: 'gradient', gradientMapTextureKey: 'g' })).toBe(true);
    expect(
      needsForwardInDeferred({ key: 'finish', surfaceModuleWgsl: 'fn finish_surface() {}' }),
    ).toBe(true);
    expect(needsForwardInDeferred({ key: 'custom', customShaderKey: 'f' })).toBe(true);
    expect(
      needsForwardInDeferred({
        key: 'writer',
        customShaderKey: 'f',
        customDeferredGbufferShaderKey: 'g',
      }),
    ).toBe(false);
  });

  it('verifies canonical 26+4 StandardMaterialTextureSlot (0..29), GPU_BUF_*, 22 shading models, and staged Stream E3 helper contracts', () => {
    expect(GPU_BUF_COPY_SRC).toBe(0x0004);
    expect(GPU_BUF_COPY_DST).toBe(0x0008);
    expect(GPU_BUF_INDEX).toBe(0x0010);
    expect(GPU_BUF_VERTEX).toBe(0x0020);
    expect(GPU_BUF_UNIFORM).toBe(0x0040);
    expect(GPU_BUF_STORAGE).toBe(0x0080);
    expect(GPU_BUF_INDIRECT).toBe(0x0100);

    expect(STANDARD_MATERIAL_TEXTURE_SLOTS).toHaveLength(30);
    expect(StandardMaterialTextureSlot.baseColor).toBe(0);
    expect(StandardMaterialTextureSlot.displacement).toBe(9);
    expect(StandardMaterialTextureSlot.clearcoat).toBe(11);
    expect(StandardMaterialTextureSlot.transmission).toBe(21);
    expect(StandardMaterialTextureSlot.scatterMask).toBe(25);
    expect(StandardMaterialTextureSlot.gradientMap).toBe(26);
    expect(StandardMaterialTextureSlot.matcap).toBe(27);
    expect(StandardMaterialTextureSlot.brdfLut).toBe(28);
    expect(StandardMaterialTextureSlot.directDfgLut).toBe(29);

    expect(KERNEL_SHADING_MODELS.length).toBeGreaterThanOrEqual(20);
    for (const sm of KERNEL_SHADING_MODELS) {
      expect(encodeKernelShadingModelCode(sm)).toBeGreaterThanOrEqual(0);
    }

    // Sampler deduplication across 26+4 slots
    const repeat4 = {
      addressModeU: 'repeat' as const,
      addressModeV: 'repeat' as const,
      magFilter: 'linear' as const,
      minFilter: 'linear' as const,
      mipmapFilter: 'linear' as const,
      maxAnisotropy: 4,
    };
    const clamp1 = {
      addressModeU: 'clamp-to-edge' as const,
      addressModeV: 'clamp-to-edge' as const,
      magFilter: 'nearest' as const,
      minFilter: 'nearest' as const,
      mipmapFilter: 'nearest' as const,
      maxAnisotropy: 1,
    };
    const dedup = deduplicateMaterialSlotSamplers([
      { slot: 'baseColorTexture', sampler: repeat4 },
      { slot: 'clearcoatTexture', sampler: repeat4 },
      { slot: 'gradientMap', sampler: clamp1 },
    ]);
    expect(dedup.uniqueSamplers).toHaveLength(2);
    expect(dedup.samplerIndexBySlot.get('baseColorTexture')).toBe(0);
    expect(dedup.samplerIndexBySlot.get('clearcoatTexture')).toBe(0);
    expect(dedup.samplerIndexBySlot.get('gradientMap')).toBe(1);

    // 48B per-slot UV record with scroll velocity tail
    const rec = new Float32Array(12);
    packExtendedSlotUvRecord(rec, 0, {
      texCoord: 3,
      flipY: true,
      offset: [0.25, -0.5],
      scale: [2, 4],
      rotation: 0,
      scroll: [0.5, -0.25],
    });
    expect(Array.from(rec)).toEqual([0.25, -0.5, 2, 4, 3, 1, 1, 1, 1, 0, 0.5, -0.25]);

    // Comment-immune vertex layout guard
    const wgslWithCommentedLoc = `
      struct VIn {
        @location(0) pos: vec3<f32>,
        // @location(9) ghost: vec4<f32>,
        /* @location(11) blockGhost: vec2<f32>, */
        @location(2) uv: vec2<f32>,
      };
      @vertex fn vs_main(in: VIn) -> @builtin(position) vec4<f32> { return vec4<f32>(in.pos, 1.0); }
    `;
    const okLayout = validateKernelVertexInputLayout(wgslWithCommentedLoc, 'vs_main', [
      {
        arrayStride: 20,
        attributes: [
          { shaderLocation: 0, offset: 0, format: 'float32x3' },
          { shaderLocation: 2, offset: 12, format: 'float32x2' },
        ],
      },
    ]);
    expect(okLayout.ok).toBe(true);
    const badLayout = validateKernelVertexInputLayout(wgslWithCommentedLoc, 'vs_main', [
      {
        arrayStride: 12,
        attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
      },
    ]);
    expect(badLayout.ok).toBe(false);

    // Early pass routing (V2P-P1-2 & MAT-P0-9) + render state bits + MAT-P0-7 deferred routing
    expect(
      classifyMaterialEarlyPassRouting({
        alphaMode: 'opaque',
        alphaHash: false,
        hasLocalClippingPlanes: true,
        hasLodTransition: false,
      }),
    ).toEqual({ prepassVariant: 'masked-20b', shadowVariant: 'masked-20b', ezpmmEligible: true });

    expect(
      needsForwardInDeferred({
        key: 'm-cc-mask',
        baseColor: [1, 1, 1, 1],
        alphaMode: 'mask',
        clearcoat: 1,
      }),
    ).toBe(true);
    expect(
      needsForwardInDeferred({
        key: 'm-sss-mask',
        baseColor: [1, 1, 1, 1],
        alphaMode: 'mask',
        shadingModel: 'subsurface-profile',
      }),
    ).toBe(false);

    const bitsPremul = computeMaterialRenderStateBits(
      {
        key: 'm-bits-premul',
        baseColor: [1, 1, 1, 0.5],
        transparent: true,
        premultipliedAlpha: true,
        frontFace: 'cw',
      } as never,
      true,
      false,
      false,
    );
    expect((bitsPremul & RENDER_STATE_PREMULTIPLIED_BLEND) !== 0).toBe(true);
    expect((bitsPremul & RENDER_STATE_FRONT_FACE_CW) !== 0).toBe(true);
    const bitsMul = computeMaterialRenderStateBits(
      {
        key: 'm-bits-mul',
        baseColor: [1, 1, 1, 0.5],
        multiplicativeBlend: true,
      } as never,
      true,
      false,
      false,
    );
    expect((bitsMul & RENDER_STATE_MULTIPLICATIVE_BLEND) !== 0).toBe(true);
    const bitsMasked = computeMaterialRenderStateBits(
      {
        key: 'm-bits-masked',
        baseColor: [1, 1, 1, 1],
        alphaMode: 'mask',
        alphaToCoverage: true,
      } as never,
      false,
      false,
      true,
    );
    expect((bitsMasked & RENDER_STATE_ALPHA_TO_COVERAGE) !== 0).toBe(true);
    expect((bitsMasked & RENDER_STATE_SEEDED_EQUAL) !== 0).toBe(true);

    // Subsurface feature handle name & Compact WGSL
    expect(SUBSURFACE_DIFFUSION_COMPACT_WGSL).toContain('COMPACT_SUBSURFACE_PROFILE');
    const sssRes = createSubsurfaceScatterKernelFeature(
      {
        createShaderProgram: () => ({ ok: true as const, value: 1 as never }),
        createBuffer: () => ({ ok: true as const, value: 1 as never }),
        updateBuffer: () => ({ ok: true as const, value: undefined }),
        destroyShaderProgram: () => ({ ok: true as const, value: undefined }),
        destroyBuffer: () => ({ ok: true as const, value: undefined }),
      } as never,
      { hdrFormat: 'rgba16float' },
    );
    expect(sssRes.ok).toBe(true);
    if (sssRes.ok) {
      expect(sssRes.value.name).toBe('kernel.subsurface-scatter');
      sssRes.value.dispose();
    }
  });

  it('enforces Tier-0 vs Tier-1 @group(1) budget, ORM dedup, displacement visibility, LUT digest, MAT-P0-8/9, and #5958 TSL GBuffer', () => {
    expect(CLIPPING_WGSL).toContain('applyLocalClipping');
    const dfgBytes = directDfgLutBytes();
    expect(DIRECT_DFG_LUT_SIZE).toBe(16);
    expect(createHash('sha256').update(dfgBytes).digest('hex')).toBe(
      [
        'b41ba8e2',
        'bd29fa00',
        '7dfbf034',
        'd4d58b85',
        '3f378062',
        '18384784',
        '6b1f6d22',
        '8f2c7e79',
      ].join(''),
    );

    const tier0 = buildStandardMaterial4BglWgsl({
      pass: 'forward',
      shadingModel: 'default-lit',
    });
    expect(tier0.tier).toBe(0);
    expect(tier0.fragmentTextureCount).toBe(5);

    const ormDedup = buildStandardMaterial4BglWgsl({
      pass: 'forward',
      shadingModel: 'clear-coat',
      extendedMapSlots: ['clearcoatTexture'],
      standardReusesOcclusionFromMR: true,
    });
    const ormSeparate = buildStandardMaterial4BglWgsl({
      pass: 'forward',
      shadingModel: 'clear-coat',
      extendedMapSlots: ['clearcoatTexture'],
      standardReusesOcclusionFromMR: false,
    });
    expect(ormDedup.tier).toBe(1);
    expect(ormDedup.fragmentTextureCount).toBe(ormSeparate.fragmentTextureCount - 1);
    expect(ormDedup.wgsl).toContain('evaluateClearcoatDirect');
    expect(ormDedup.wgsl).toContain('evaluateClearcoatEnvironment');
    expect(ormDedup.customMaterialLayout[0]?.binding).toBe(0);
    expect(ormDedup.kernelCustomMaterialLayout.every((e) => e.binding >= 1)).toBe(true);

    // Displacement mode 0 (vertex) vs 1 (fragment POM)
    const vDisp = buildStandardMaterial4BglWgsl({
      pass: 'forward',
      displacementMode: 0,
      extendedMapSlots: ['displacementTexture'],
    });
    expect(
      vDisp.customMaterialLayout.find((e) => e.slotName === 'displacementTexture')?.visibility,
    ).toMatch(/vertex/);
    const fDisp = buildStandardMaterial4BglWgsl({
      pass: 'forward',
      displacementMode: 1,
      extendedMapSlots: ['displacementTexture'],
    });
    expect(
      fDisp.customMaterialLayout.find((e) => e.slotName === 'displacementTexture')?.visibility,
    ).toBe('fragment');

    // MAT-P0-9 pure-opaque local clip planes require masked prepass
    const clippedOpaque = buildStandardMaterial4BglWgsl({
      pass: 'forward',
      hasLocalClippingPlanes: true,
    });
    expect(clippedOpaque.requiresMaskedPrepass).toBe(true);
    expect(clippedOpaque.wgsl).toContain('applyLocalClipping');
    expect(clippedOpaque.wgsl).toContain('applyViewClipping');

    // MAT-P0-8 premultiplied alpha avoids double-multiplying RGB
    const premul = buildStandardMaterial4BglWgsl({
      pass: 'forward',
      transparent: true,
      premultipliedAlpha: true,
    });
    expect(premul.wgsl).not.toContain('lit_out * alpha * alpha');

    // Resource budget exceeded throws structured MaterialResourceBudgetError
    expect(() =>
      buildStandardMaterial4BglWgsl({
        pass: 'forward',
        shadingModel: 'clear-coat',
        directMultiscattering: 'lut',
        environmentBrdfApprox: false,
        extendedMapSlots: [
          'metallicTexture',
          'roughnessTexture',
          'alphaTexture',
          'bumpTexture',
          'lightMapTexture',
          'clearcoatTexture',
          'clearcoatRoughnessTexture',
          'clearcoatNormalTexture',
          'sheenColorTexture',
        ],
        maxSampledTexturesPerShaderStage: 16,
        group2SceneTextureCount: 8,
      }),
    ).toThrow(MaterialResourceBudgetError);

    // #5958 TSL GBuffer & Compact Deferred GBuffer preservation
    const tslGbuf = buildKernel4BglCustomGBufferWgsl({
      fsSurfaceWgsl: 'base = vec3<f32>(0.2, 0.5, 0.9); roughness = 0.25;',
      skipStdSamples: { albedo: true },
    });
    expect(tslGbuf).toContain('struct GBufferOut');
    const tslCompactDef = buildKernel4BglCustomDeferredGbufferWgsl(
      {
        fsSurfaceWgsl: 'base = vec3<f32>(0.8, 0.3, 0.2);',
      },
      true,
    );
    expect(tslCompactDef).toContain('COMPACT_SUBSURFACE_PROFILE');
  });

  it('compiles all 22 shading models, all 7 companion passes, LUTs, POM/triplanar, and surface_v1 hooks through real Dawn Tint with 0 errors', async () => {
    const gpu = dawn.create([]);
    const adapter = await gpu.requestAdapter();
    if (!adapter) throw new Error('No Dawn adapter');
    const device = await adapter.requestDevice();
    mountRenderPluginsSync(new RenderPluginSlotRegistry(), [physicalMaterialExtensionsPlugin]);

    try {
      const candidates: { readonly name: string; readonly wgsl: string }[] = [];

      // 1. All 22 shading models in forward pass
      for (const sm of KERNEL_SHADING_MODELS) {
        const extraSlots =
          sm === 'toon'
            ? (['gradientMap'] as const)
            : sm === 'matcap'
              ? (['matcapTexture'] as const)
              : sm === 'clear-coat' || sm === 'physical'
                ? ([
                    'clearcoatTexture',
                    'clearcoatRoughnessTexture',
                    'clearcoatNormalTexture',
                  ] as const)
                : sm === 'sheen' || sm === 'cloth'
                  ? (['sheenColorTexture', 'sheenRoughnessTexture'] as const)
                  : sm === 'iridescence'
                    ? (['iridescenceTexture', 'iridescenceThicknessTexture'] as const)
                    : sm === 'anisotropy'
                      ? (['anisotropyTexture'] as const)
                      : sm === 'subsurface-profile'
                        ? (['scatterMaskTexture'] as const)
                        : sm === 'two-sided-foliage'
                          ? ([
                              'diffuseTransmissionTexture',
                              'diffuseTransmissionColorTexture',
                            ] as const)
                          : (['specularTexture', 'specularColorTexture'] as const);
        const built = buildStandardMaterial4BglWgsl({
          pass: 'forward',
          shadingModel: sm as KernelShadingModel,
          extendedMapSlots: extraSlots,
          transmission: sm === 'physical' ? 0.5 : 0,
        });
        candidates.push({ name: `forward:${sm}`, wgsl: built.wgsl });
      }

      // 2. All 7 passes on a rich Tier-1 material with deform_vertex + displacement + alpha-mask + local clip
      const allPasses: readonly StandardMaterialPassKind[] = [
        'forward',
        'forward-screen-shadow',
        'deferred-gbuffer-full',
        'deferred-gbuffer-compact',
        'depth-prepass',
        'shadow-caster',
        'velocity',
      ];
      const surfaceWgsl = `
        #define_import_path wave_e::unit_surface
        #import forgeax_material::surface_v1::{SurfaceInput, SurfaceData, SurfaceVertexInput, SurfaceVertex, SurfaceLighting, surfaceVertex}
        fn deform_vertex(input: SurfaceVertexInput) -> SurfaceVertex {
          var v = surfaceVertex(input);
          v.positionOS.y += 0.05 * sin(input.frameTime + input.positionOS.x);
          v.uv7 = vec2<f32>(0.5, 0.25);
          return v;
        }
        fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
          var d = default_surface_data(input);
          let axis = input.objectToWorld * vec3<f32>(1.0, 0.0, 0.0);
          d.emissive += vec3<f32>(input.uv7.x, saturate(axis.y), 0.1);
          return d;
        }
        fn finish_surface(input: SurfaceInput, surface: SurfaceData, lighting: SurfaceLighting) -> vec4<f32> {
          return vec4<f32>(lighting.directDiffuse + lighting.directSpecular + lighting.indirectDiffuse + lighting.indirectSpecular + lighting.emissive, surface.opacity);
        }
      `;
      const companions = buildStandardMaterialCompanionPrograms({
        shadingModel: 'subsurface-profile',
        alphaMode: 'mask',
        hasLocalClippingPlanes: true,
        displacementMode: 0,
        directMultiscattering: 'lut',
        environmentBrdfApprox: false,
        extendedMapSlots: ['displacementTexture', 'alphaTexture', 'scatterMaskTexture'],
        surfaceModuleWgsl: surfaceWgsl,
      });
      for (const pass of allPasses) {
        const prog =
          companions.get(pass) ??
          buildStandardMaterial4BglWgsl({
            pass,
            shadingModel: 'subsurface-profile',
            alphaMode: 'mask',
            hasLocalClippingPlanes: true,
            displacementMode: 0,
            directMultiscattering: 'lut',
            environmentBrdfApprox: false,
            extendedMapSlots: ['displacementTexture', 'alphaTexture', 'scatterMaskTexture'],
            surfaceModuleWgsl: surfaceWgsl,
          });
        candidates.push({ name: `pass:${pass}`, wgsl: prog.wgsl });
      }

      // 3. Skinned + tangentFrame32 + triplanar + POM + vec3 finish_surface
      const pomTriplanar = buildStandardMaterial4BglWgsl({
        pass: 'forward',
        shadingModel: 'preintegrated-skin',
        skinned: true,
        tangentFrame32: true,
        vertexColors: true,
        triplanar: { space: 'object', scale: 2, sharpness: 4 },
        parallax: { scale: 0.04, bias: -0.02 },
        displacementMode: 1,
        extendedMapSlots: ['displacementTexture', 'bumpTexture'],
        surfaceModuleWgsl: `
          fn finish_surface(input: SurfaceInput, surface: SurfaceData, lighting: SurfaceLighting) -> vec3<f32> {
            return lighting.color;
          }
        `,
      });
      candidates.push({ name: 'skinned-tf32-triplanar-pom-vec3-finish', wgsl: pomTriplanar.wgsl });

      // The no-texture, single-slot and aliased layouts have different
      // dependencies. A height field needs perturbation but no tangent decode.
      const slot = StandardMaterialTextureSlot;
      for (const textureMask of [
        0,
        1 << slot.baseColor,
        1 << slot.normal,
        1 << slot.bump,
        1 << slot.alpha,
        1 << slot.occlusion,
        31,
      ]) {
        candidates.push(
          { name: `forward-scene-${textureMask}`, wgsl: buildKernel4BglPbrWgsl({ textureMask }) },
          {
            name: `forward-simple-${textureMask}`,
            wgsl: buildKernel4BglPbrWgsl({
              textureMask,
              skinned: true,
              standardPbrOnly: true,
              noDiscard: true,
            }),
          },
          {
            name: `forward-uniform-${textureMask}`,
            wgsl: buildKernelUniformPbrWgsl({
              textureMask,
              instanced: true,
              forwardScreenMode: 'route-b',
            }),
          },
        );
      }

      // A TSL surface can supply every core channel and still consume mat_uv.
      candidates.push({
        name: 'custom-uv-without-standard-samples',
        wgsl: buildKernel4BglCustomSurfaceWgsl({
          standardPbrOnly: true,
          fsSurfaceWgsl: 'base = vec3<f32>(mat_uv, 1.0);',
          skipStdSamples: {
            albedo: true,
            normal: true,
            mr: true,
            emissive: true,
            occlusion: true,
            uvDeriv: true,
          },
        }),
      });

      const failures: string[] = [];
      for (const c of candidates) {
        const mod = device.createShaderModule({ label: c.name, code: c.wgsl });
        const info = await mod.getCompilationInfo();
        for (const msg of info.messages) {
          if (msg.type === 'error') {
            failures.push(`${c.name}:${msg.lineNum}:${msg.linePos}: ${msg.message}`);
          }
        }
      }
      expect(deriveStandardMaterialProgramKey({ shadingModel: 'hair' }).shadingModel).toBe('hair');
      expect(candidates.length).toBeGreaterThanOrEqual(28);
      expect(failures).toEqual([]);
    } finally {
      device.destroy();
    }
  });
});
