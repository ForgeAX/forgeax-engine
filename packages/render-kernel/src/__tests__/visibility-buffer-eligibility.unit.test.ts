import * as dawn from 'upstream-webgpu';
import { describe, expect, it } from 'vitest';
import {
  areVisibilityShadingBinKeysEqual,
  buildVisibilityCompactShadeProgram,
  type CompactShadeShaderBuildInput,
  classifyVisibilityMaterialEligibility,
  classifyVisibilityViewEligibility,
  deriveVisibilityCompactShadeStructuralKey,
  evaluatePerspectiveBarycentricsCpu,
  MAX_CACHED_SURFACE_SHADE_PROGRAMS,
  packVisibilityDrawRows,
  packVisibilityMeshLayoutId,
  packVisibilityMeshSlices,
  packVisibilityShadeUniform,
  resolveVisibilityTriangleIndices,
  stripWgslCommentsPreservingLength,
  unpackVisibilityU16IndexFromWords,
  VISIBILITY_DRAW_ROW_BYTES,
  VISIBILITY_INDEX_KIND_NONE,
  VISIBILITY_INDEX_KIND_UINT16,
  VISIBILITY_INDEX_KIND_UINT32,
  VISIBILITY_MESH_SLICE_BYTES,
  VISIBILITY_SHADE_UNIFORM_BYTES,
  VISIBILITY_SHADE_WORKGROUP_SIZE,
  VisibilityBufferController,
  type VisibilityShadingBinKey,
  VisibilityShadingBinTable,
} from '../pipeline/visibility-buffer/index.js';
import {
  VERTEX_LAYOUT_ID_LEGACY_STATIC_48,
  VERTEX_LAYOUT_ID_STATIC_PACKED_24,
  VERTEX_LAYOUT_ID_STATIC_PACKED_COLOR_40,
} from '../pso-key.js';
import {
  buildVisibilityBenchmarkWorkload,
  evaluateVisibilityParityMetrics,
  VISIBILITY_BENCHMARK_WORKLOAD_KINDS,
} from './visibility-buffer-parity-helpers.js';

function makeBaseBinKey(overrides: Partial<VisibilityShadingBinKey> = {}): VisibilityShadingBinKey {
  return {
    computeProgramId: 'prog:standard-compact-0',
    computeProgramVersion: 1,
    compileConstants: [['WORKGROUP_SIZE', 64]],
    bindGroupLayoutKey: 'bgl:tier0-indexed',
    textureBindings: [
      { binding: 16, textureViewId: 'tex:red-paint', aspect: 'all' },
      { binding: 18, textureViewId: 'tex:flat-normal', aspect: 'all' },
    ],
    samplerBindings: [{ binding: 17, samplerId: 'smp:aniso4' }],
    uniformBinding: { bufferId: 'ubo:materials', byteOffset: 0, byteLength: 320 },
    materialParamVersion: 1,
    geometryPages: { vertexPageId: 'vb:page-0', indexPageId: 'ib:page-0' },
    outputLayoutKey: 'compact-gbuffer-5x:rgba16float+4xr32uint:ccw',
    derivativePolicy: 'analytic-pixel',
    ...overrides,
  };
}

describe('Visibility Buffer compile-time material eligibility & ShadingBin equality', () => {
  it('admits opaque rigid Standard and eligible custom surface_v1 materials (including traceable affine UV sampling and dead-code immunity)', () => {
    const tier0 = classifyVisibilityMaterialEligibility({
      shadingModel: 'standard',
      alphaMode: 'opaque',
      view: {
        compactGbuffer: true,
        deviceLimits: { maxStorageTexturesPerShaderStage: 5 },
      },
    });
    expect(tier0.eligible).toBe(true);
    if (tier0.eligible) {
      expect(tier0.tier).toBe(0);
      expect(tier0.derivativePolicy).toBe('analytic-pixel');
      expect(tier0.requiredLimits.storageTextures).toBe(5);
      expect(tier0.requiredLimits.storageBuffers).toBe(7);
    }

    const tier1Foliage = classifyVisibilityMaterialEligibility({
      shadingModel: 'two-sided-foliage',
      extendedMapSlots: ['diffuseTransmissionTexture', 'bumpTexture'],
      parallax: { scale: 0.03, bias: -0.01 },
      displacementMode: 1,
      triplanar: { space: 'world', scale: 2.0, sharpness: 4.0 },
      includeIndexBuffer: false,
    });
    expect(tier1Foliage.eligible).toBe(true);
    if (tier1Foliage.eligible) {
      expect(tier1Foliage.tier).toBe(1);
      expect(tier1Foliage.requiredLimits.storageBuffers).toBe(6);
    }

    // Custom surface_v1 with explicit textureSampleGrad, comments mentioning forbidden tokens,
    // and an UNREACHABLE helper function containing dpdx/discard (must NOT false-reject!).
    const explicitGradSurface = classifyVisibilityMaterialEligibility({
      shadingModel: 'standard',
      surfaceModuleWgsl: /* wgsl */ `
        // discard; dpdx(input.uv0); @builtin(frag_depth)
        /* nested /* dpdx(x) textureSample(a, b, c) */ block comment */
        fn dead_debug_helper(v: f32) -> f32 {
          if (v < 0.0) { discard; }
          return dpdx(v);
        }
        fn shade_stripe(uv: vec2<f32>, dx: vec2<f32>, dy: vec2<f32>) -> vec3<f32> {
          return textureSampleGrad(t_albedo, s_albedo, uv, dx, dy).rgb;
        }
        fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
          var d = default_surface_data(input);
          d.baseColor = shade_stripe(input.uv0, vec2<f32>(1.0 / 64.0, 0.0), vec2<f32>(0.0, 1.0 / 64.0));
          d.roughness = textureSampleLevel(t_metallic_roughness, s_albedo, input.uv0, 0.0).g;
          return d;
        }
      `,
    });
    expect(explicitGradSurface.eligible).toBe(true);
    if (explicitGradSurface.eligible) {
      expect(explicitGradSurface.derivativePolicy).toBe('explicit-grad-only');
      expect(explicitGradSurface.loweredSurfaceModuleWgsl).toBeUndefined();
    }

    // Custom surface_v1 with traceable affine vertex-UV textureSample (scale + translation offset):
    // Translation offset drops out of synthesized gradient automatically!
    const traceableUvSurface = classifyVisibilityMaterialEligibility({
      shadingModel: 'standard',
      surfaceModuleWgsl: /* wgsl */ `
        fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
          var d = default_surface_data(input);
          let tiled_uv = input.uv0 * vec2<f32>(4.0, 2.0) + vec2<f32>(0.25, -0.75);
          d.baseColor = textureSample(t_albedo, s_albedo, tiled_uv).rgb;
          return d;
        }
      `,
    });
    expect(traceableUvSurface.eligible).toBe(true);
    if (traceableUvSurface.eligible) {
      expect(traceableUvSurface.derivativePolicy).toBe('analytic-traceable-uv');
      expect(traceableUvSurface.loweredSurfaceModuleWgsl).toContain(
        'sample_material_tex_grad_biased(',
      );
      expect(traceableUvSurface.loweredSurfaceModuleWgsl).toContain('p_vis_duv_dx[0]');
      expect(traceableUvSurface.loweredSurfaceModuleWgsl).not.toContain('0.25) ,');
      expect(traceableUvSurface.loweredSurfaceModuleWgsl).not.toMatch(/\btextureSample\s*\(/);
    }
  });

  it('rejects every ineligible view, blend, mask, depth, derivative, builtin, deformation, and LOD case with structured codes', () => {
    const stripped = stripWgslCommentsPreservingLength(
      'let a = 1; /* dpdx(x) /* nested */ */ // discard\nlet b = 2;',
    );
    expect(stripped).not.toContain('dpdx');
    expect(stripped).not.toContain('discard');

    // 1. Alpha-masked / discard variants
    expect(classifyVisibilityMaterialEligibility({ alphaMode: 'mask' })).toMatchObject({
      eligible: false,
      rejection: { code: 'alpha-masked-or-discard', source: 'alpha-mode' },
    });
    expect(classifyVisibilityMaterialEligibility({ alphaHash: true })).toMatchObject({
      eligible: false,
      rejection: { code: 'alpha-masked-or-discard', source: 'alpha-hash' },
    });
    expect(classifyVisibilityMaterialEligibility({ alphaToCoverage: true })).toMatchObject({
      eligible: false,
      rejection: { code: 'alpha-masked-or-discard', source: 'alpha-to-coverage' },
    });
    expect(classifyVisibilityMaterialEligibility({ hasLocalClippingPlanes: true })).toMatchObject({
      eligible: false,
      rejection: { code: 'alpha-masked-or-discard', source: 'clipping-planes' },
    });
    expect(
      classifyVisibilityMaterialEligibility({
        surfaceModuleWgsl: /* wgsl */ `
          fn clip_inner(a: f32) { if (a < 0.5) { discard; } }
          fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
            clip_inner(input.uv0.x);
            return default_surface_data(input);
          }
        `,
      }),
    ).toMatchObject({
      eligible: false,
      rejection: { code: 'alpha-masked-or-discard', source: 'wgsl-discard', symbol: 'clip_inner' },
    });

    // 2. Transparent / blended / forward-only
    expect(classifyVisibilityMaterialEligibility({ transparent: true })).toMatchObject({
      eligible: false,
      rejection: { code: 'transparent-or-blended', source: 'alpha-blend' },
    });
    expect(classifyVisibilityMaterialEligibility({ additive: true })).toMatchObject({
      eligible: false,
      rejection: { code: 'transparent-or-blended', source: 'additive' },
    });
    expect(classifyVisibilityMaterialEligibility({ multiplicativeBlend: true })).toMatchObject({
      eligible: false,
      rejection: { code: 'transparent-or-blended', source: 'multiplicative' },
    });
    expect(classifyVisibilityMaterialEligibility({ premultipliedAlpha: true })).toMatchObject({
      eligible: false,
      rejection: { code: 'transparent-or-blended', source: 'premultiplied' },
    });
    expect(classifyVisibilityMaterialEligibility({ shadingModel: 'clear-coat' })).toMatchObject({
      eligible: false,
      rejection: { code: 'transparent-or-blended', source: 'forward-only-model' },
    });
    expect(
      classifyVisibilityMaterialEligibility({
        surfaceModuleWgsl: /* wgsl */ `
          fn finish_surface(input: SurfaceInput, s: SurfaceData, l: SurfaceLighting) -> vec3<f32> {
            return l.color;
          }
        `,
      }),
    ).toMatchObject({
      eligible: false,
      rejection: { code: 'transparent-or-blended', source: 'forward-only-model' },
    });

    // 3. Depth write (@builtin(frag_depth) and custom depth/stencil state)
    expect(
      classifyVisibilityMaterialEligibility({
        customFragmentWgsl: '@fragment fn fs_custom() -> @builtin(frag_depth) f32 { return 0.5; }',
      }),
    ).toMatchObject({
      eligible: false,
      rejection: { code: 'custom-depth-write', builtin: 'frag_depth' },
    });
    expect(classifyVisibilityMaterialEligibility({ stencilRef: 3 })).toMatchObject({
      eligible: false,
      rejection: { code: 'custom-depth-write', builtin: 'depth-state' },
    });

    // 4. Implicit derivatives & untraceable textureSample
    expect(
      classifyVisibilityMaterialEligibility({
        surfaceModuleWgsl: /* wgsl */ `
          fn helper_edge(v: vec3<f32>) -> f32 { return length(fwidth(v)); }
          fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
            var d = default_surface_data(input);
            d.roughness = clamp(helper_edge(input.positionWS), 0.05, 1.0);
            return d;
          }
        `,
      }),
    ).toMatchObject({
      eligible: false,
      rejection: {
        code: 'implicit-derivative-or-untraceable-sample',
        operation: 'fwidth',
        callChain: ['evaluate_surface', 'helper_edge'],
      },
    });
    expect(
      classifyVisibilityMaterialEligibility({
        surfaceModuleWgsl: /* wgsl */ `
          fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
            var d = default_surface_data(input);
            let warped = sin(input.uv0 * 12.0);
            d.baseColor = textureSample(t_albedo, s_albedo, warped).rgb;
            return d;
          }
        `,
      }),
    ).toMatchObject({
      eligible: false,
      rejection: {
        code: 'implicit-derivative-or-untraceable-sample',
        operation: 'textureSample',
      },
    });

    // 5. Fragment-only builtins
    expect(
      classifyVisibilityMaterialEligibility({
        customFragmentWgsl:
          '@fragment fn fs_msaa(@builtin(sample_index) si: u32) -> @location(0) vec4<f32> { return vec4<f32>(f32(si)); }',
      }),
    ).toMatchObject({
      eligible: false,
      rejection: { code: 'fragment-only-builtin', builtin: 'sample_index' },
    });

    // 6. Skinned / morph / vertex displacement / deform_vertex
    expect(classifyVisibilityMaterialEligibility({ skinned: true })).toMatchObject({
      eligible: false,
      rejection: { code: 'vertex-deformation', source: 'skinned' },
    });
    expect(classifyVisibilityMaterialEligibility({ hasMorphTargets: true })).toMatchObject({
      eligible: false,
      rejection: { code: 'vertex-deformation', source: 'morph-targets' },
    });
    expect(
      classifyVisibilityMaterialEligibility({
        displacementMode: 0,
        extendedMapSlots: ['displacementTexture'],
      }),
    ).toMatchObject({
      eligible: false,
      rejection: { code: 'vertex-deformation', source: 'vertex-displacement' },
    });
    expect(
      classifyVisibilityMaterialEligibility({
        surfaceModuleWgsl: /* wgsl */ `
          fn deform_vertex(input: SurfaceVertexInput) -> SurfaceVertex {
            return surfaceVertex(input);
          }
        `,
      }),
    ).toMatchObject({
      eligible: false,
      rejection: { code: 'vertex-deformation', source: 'surface-deform-vertex' },
    });

    // 7. Dithered LOD
    expect(classifyVisibilityMaterialEligibility({ hasLodTransition: true })).toMatchObject({
      eligible: false,
      rejection: { code: 'dithered-lod' },
    });

    // 8. View / extra attachments / device limits (< 5 storage textures)
    expect(classifyVisibilityViewEligibility({ compactGbuffer: false })?.source).toBe(
      'non-compact-gbuffer',
    );
    expect(classifyVisibilityViewEligibility({ compactChannels: true })?.source).toBe(
      'compact-channels',
    );
    expect(classifyVisibilityViewEligibility({ withTemporal: true })?.source).toBe(
      'temporal-attachment',
    );
    expect(classifyVisibilityViewEligibility({ sampleCount: 4 })?.source).toBe('msaa');
    expect(classifyVisibilityViewEligibility({ viewCount: 2 })?.source).toBe('multi-view');
    expect(classifyVisibilityViewEligibility({ extraAttachmentCount: 1 })?.source).toBe(
      'extra-attachment',
    );
    expect(
      classifyVisibilityMaterialEligibility({
        view: { deviceLimits: { maxStorageTexturesPerShaderStage: 4 } },
      }),
    ).toMatchObject({
      eligible: false,
      rejection: {
        code: 'extra-attachments-or-view-mode',
        source: 'device-limits',
        requiredLimit: 5,
        actualLimit: 4,
      },
    });
  });

  it('assigns dense per-view ShadingBin indices with exact field-by-field equality under forced hash collisions', () => {
    // 4-instance canonical scenario: Car A (red), Car B (blue), Car C (same as A, diff transform), Sign D (custom)
    const table = new VisibilityShadingBinTable();
    const carA = makeBaseBinKey();
    const carB = makeBaseBinKey({
      textureBindings: [
        { binding: 16, textureViewId: 'tex:blue-paint', aspect: 'all' },
        { binding: 18, textureViewId: 'tex:flat-normal', aspect: 'all' },
      ],
    });
    const carC = makeBaseBinKey();
    const signD = makeBaseBinKey({
      computeProgramId: 'prog:custom-emissive-sign',
      derivativePolicy: 'explicit-grad-only',
      textureBindings: [{ binding: 16, textureViewId: 'tex:sign-mask', aspect: 'all' }],
    });

    expect(table.getOrAssign(carA)).toBe(0);
    expect(table.getOrAssign(carB)).toBe(1);
    expect(table.getOrAssign(carC)).toBe(0);
    expect(table.getOrAssign(signD)).toBe(2);
    expect(table.bins[0]?.drawCount).toBe(2);
    expect(table.summarize()).toEqual({
      shaderProgramCount: 2,
      bindingComboCount: 3,
      pageComboCount: 1,
      finalBinCount: 3,
    });

    // Forced constant hash function: EVERY key lands in bucket 0xdeadbeef; must resolve strictly by full field equality!
    const collidingTable = new VisibilityShadingBinTable(() => 0xdead_beef);
    const base = makeBaseBinKey();
    const distinctVariants: readonly VisibilityShadingBinKey[] = [
      base,
      makeBaseBinKey({ computeProgramId: 'prog:alt' }),
      makeBaseBinKey({ computeProgramVersion: 2 }),
      makeBaseBinKey({
        compileConstants: [
          ['WORKGROUP_SIZE', 64],
          ['USE_LUT', true],
        ],
      }),
      makeBaseBinKey({ bindGroupLayoutKey: 'bgl:tier1' }),
      makeBaseBinKey({
        textureBindings: [
          { binding: 16, textureViewId: 'tex:other', aspect: 'all' },
          { binding: 18, textureViewId: 'tex:flat-normal', aspect: 'all' },
        ],
      }),
      makeBaseBinKey({ samplerBindings: [{ binding: 17, samplerId: 'smp:nearest' }] }),
      makeBaseBinKey({
        uniformBinding: { bufferId: 'ubo:materials', byteOffset: 512, byteLength: 320 },
      }),
      makeBaseBinKey({
        uniformBinding: { bufferId: 'ubo:materials', byteOffset: 0, byteLength: 640 },
      }),
      makeBaseBinKey({ materialParamVersion: 2 }),
      makeBaseBinKey({
        geometryPages: { vertexPageId: 'vb:page-1', indexPageId: 'ib:page-0' },
      }),
      makeBaseBinKey({
        geometryPages: { vertexPageId: 'vb:page-0', indexPageId: null },
      }),
      makeBaseBinKey({ outputLayoutKey: 'compact-gbuffer-5x:rgba16float+4xr32uint:cw' }),
      makeBaseBinKey({ derivativePolicy: 'analytic-traceable-uv' }),
    ];

    distinctVariants.forEach((variant, expectedBin) => {
      expect(collidingTable.getOrAssign(variant)).toBe(expectedBin);
    });
    expect(collidingTable.size).toBe(distinctVariants.length);

    // Re-querying clones under forced collision returns exact existing dense bin indices.
    distinctVariants.forEach((variant, expectedBin) => {
      expect(areVisibilityShadingBinKeysEqual(variant, makeBaseBinKey(variant))).toBe(true);
      expect(collidingTable.getOrAssign(makeBaseBinKey(variant))).toBe(expectedBin);
    });
  });

  it('packs DrawRow (16B) & MeshSlice (32B), bounds-checks u16 odd/even halfwords + signed baseVertex, and matches finite-difference derivatives across near-plane clipping', () => {
    const drawWords = packVisibilityDrawRows([
      { bin: 2, meshSlice: 5, instanceRow: 11, materialRow: 7 },
    ]);
    expect(drawWords.byteLength).toBe(VISIBILITY_DRAW_ROW_BYTES);
    expect(Array.from(drawWords)).toEqual([2, 5, 11, 7]);

    const layoutId = packVisibilityMeshLayoutId({
      baseLayoutId: VERTEX_LAYOUT_ID_STATIC_PACKED_24,
      hasSeparateColorStream: true,
      extraUvChannelMask: 0b000_0101,
    });
    const sliceBytes = packVisibilityMeshSlices([
      {
        vertexByteBase: 64,
        vertexStride: 24,
        vertexCount: 10,
        indexByteBase: 6, // odd u16 start (firstIndex = 3)
        indexCount: 6,
        indexKind: VISIBILITY_INDEX_KIND_UINT16,
        baseVertex: -2,
        layoutId,
      },
    ]);
    expect(sliceBytes.byteLength).toBe(VISIBILITY_MESH_SLICE_BYTES);
    const dv = new DataView(sliceBytes.buffer);
    expect(dv.getInt32(24, true)).toBe(-2);
    expect(dv.getUint32(28, true)).toBe(layoutId);

    const shadeUbo = packVisibilityShadeUniform({
      binIndex: 3,
      workWidth: 320,
      viewportOriginX: 16,
      viewportOriginY: 24,
      viewportWidth: 320,
      viewportHeight: 180,
      frontFace: 'cw',
    });
    expect(shadeUbo.byteLength).toBe(VISIBILITY_SHADE_UNIFORM_BYTES);

    // Pack 10 u16 values into 5 u32 words: [99, 98, 97, 2, 5, 11, 1, 12, 4, 88]
    const u16Arr = new Uint16Array([99, 98, 97, 2, 5, 11, 1, 12, 4, 88]);
    const indexWords = new Uint32Array(u16Arr.buffer);
    // Starting at byte 6 (index 3 -> value 2, 5, 11, 1, 12, 4):
    expect(unpackVisibilityU16IndexFromWords(indexWords, 6, 0, 6)).toBe(2);
    expect(unpackVisibilityU16IndexFromWords(indexWords, 6, 1, 6)).toBe(5);
    expect(unpackVisibilityU16IndexFromWords(indexWords, 6, 2, 6)).toBe(11);
    expect(unpackVisibilityU16IndexFromWords(indexWords, 6, 6, 6)).toBeUndefined(); // blocked from reading trailing 88!

    // Tri 0 raw indices [2, 5, 11] + baseVertex (-2) -> [0, 3, 9] (all in [0, 10))
    expect(
      resolveVisibilityTriangleIndices(
        {
          vertexByteBase: 0,
          vertexStride: 48,
          vertexCount: 10,
          indexByteBase: 6,
          indexCount: 6,
          indexKind: VISIBILITY_INDEX_KIND_UINT16,
          baseVertex: -2,
          layoutId: VERTEX_LAYOUT_ID_LEGACY_STATIC_48,
        },
        0,
        indexWords,
      ),
    ).toEqual([0, 3, 9]);

    // Tri 1 raw indices [1, 12, 4] + baseVertex (-2) -> [-1, 10, 2] -> rejected (< 0 and >= vertexCount)!
    expect(
      resolveVisibilityTriangleIndices(
        {
          vertexByteBase: 0,
          vertexStride: 48,
          vertexCount: 10,
          indexByteBase: 6,
          indexCount: 6,
          indexKind: VISIBILITY_INDEX_KIND_UINT16,
          baseVertex: -2,
          layoutId: VERTEX_LAYOUT_ID_LEGACY_STATIC_48,
        },
        1,
        indexWords,
      ),
    ).toBeUndefined();

    // Near-plane straddling triangle where vertex 2 has w = -0.35 (behind camera!) while pixel is visible:
    const vp: readonly [number, number, number, number] = [8, 12, 128, 96];
    const c0: readonly [number, number, number, number] = [-1.1, -0.9, 0.4, 1.4];
    const c1: readonly [number, number, number, number] = [1.2, -0.8, 0.3, 1.1];
    const c2: readonly [number, number, number, number] = [0.1, 0.95, 0.9, -0.35];
    const px = 68.5;
    const py = 74.5;
    const center = evaluatePerspectiveBarycentricsCpu([px, py], vp, c0, c1, c2);
    expect(center.valid).toBe(true);
    expect(center.isFrontCcw).toBe(true);
    expect(center.clipW).toBeGreaterThan(0);
    expect(center.barycentrics[0] + center.barycentrics[1] + center.barycentrics[2]).toBeCloseTo(
      1.0,
      6,
    );

    const eps = 1e-3;
    const plusX = evaluatePerspectiveBarycentricsCpu([px + eps, py], vp, c0, c1, c2);
    const minusX = evaluatePerspectiveBarycentricsCpu([px - eps, py], vp, c0, c1, c2);
    const plusY = evaluatePerspectiveBarycentricsCpu([px, py + eps], vp, c0, c1, c2);
    const minusY = evaluatePerspectiveBarycentricsCpu([px, py - eps], vp, c0, c1, c2);
    for (let k = 0; k < 3; k++) {
      const fdDx = ((plusX.barycentrics[k] ?? 0) - (minusX.barycentrics[k] ?? 0)) / (2 * eps);
      const fdDy = ((plusY.barycentrics[k] ?? 0) - (minusY.barycentrics[k] ?? 0)) / (2 * eps);
      expect(center.dbDx[k]).toBeCloseTo(fdDx, 4);
      expect(center.dbDy[k]).toBeCloseTo(fdDy, 4);
    }
  });

  it('compiles generated Standard and custom-surface Compact GBuffer compute shaders through Dawn Tint with zero errors', async () => {
    const gpu = dawn.create([]);
    const adapter = await gpu.requestAdapter();
    if (!adapter) throw new Error('No Dawn WebGPU adapter available');
    const maxStorageTex = Math.max(5, Math.min(8, adapter.limits.maxStorageTexturesPerShaderStage));
    const device = await adapter.requestDevice({
      requiredLimits: { maxStorageTexturesPerShaderStage: maxStorageTex },
    });

    try {
      const variants = [
        {
          label: 'tier0-standard-indexed',
          built: buildVisibilityCompactShadeProgram({
            shadingModel: 'standard',
            includeIndexBuffer: true,
          }),
        },
        {
          label: 'tier0-standard-non-indexed',
          built: buildVisibilityCompactShadeProgram({
            shadingModel: 'standard',
            includeIndexBuffer: false,
            tangentFrame32: true,
          }),
        },
        {
          label: 'tier1-subsurface-parallax-bump',
          built: buildVisibilityCompactShadeProgram({
            shadingModel: 'subsurface-profile',
            extendedMapSlots: ['scatterMaskTexture', 'bumpTexture', 'lightMapTexture'],
            parallax: { scale: 0.04, bias: -0.015 },
            displacementMode: 1,
          }),
        },
        {
          label: 'tier1-foliage-triplanar-tf32-vcolor',
          built: buildVisibilityCompactShadeProgram({
            shadingModel: 'two-sided-foliage',
            tangentFrame32: true,
            vertexColors: true,
            triplanar: { space: 'object', scale: 1.5, sharpness: 4.0 },
            extendedMapSlots: ['diffuseTransmissionTexture', 'diffuseTransmissionColorTexture'],
          }),
        },
        {
          label: 'custom-surface-traceable-uv-and-grad',
          built: buildVisibilityCompactShadeProgram({
            shadingModel: 'standard',
            surfaceModuleWgsl: /* wgsl */ `
              fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
                var d = default_surface_data(input);
                let uvScaled = input.uv0 * vec2<f32>(3.0, 3.0) + vec2<f32>(0.1, 0.2);
                let c0 = textureSample(t_albedo, s_mat_0, uvScaled).rgb;
                let c1 = textureSampleGrad(t_emissive, s_mat_0, input.uv0, vec2<f32>(input.uvFootprint0.x, 0.0), vec2<f32>(0.0, input.uvFootprint0.x)).rgb;
                d.baseColor = c0;
                d.emissive = c1 * 0.25;
                return d;
              }
            `,
          }),
        },
      ];

      const failures: string[] = [];
      for (const { label, built } of variants) {
        expect(built.ok, label).toBe(true);
        if (!built.ok) continue;
        expect(built.program.workgroupSize).toBe(VISIBILITY_SHADE_WORKGROUP_SIZE);
        // Zero fragment-only tokens anywhere in generated compute WGSL!
        expect(built.program.wgsl).not.toMatch(/\b(?:dpdx|dpdy|fwidth|discard)\b/);
        expect(built.program.wgsl).not.toMatch(/\btextureSample(?:Bias|Compare)?\s*\(/);

        const mod = device.createShaderModule({ label, code: built.program.wgsl });
        const info = await mod.getCompilationInfo();
        for (const msg of info.messages) {
          if (msg.type === 'error') {
            failures.push(`${label}:${msg.lineNum}:${msg.linePos}: ${msg.message}`);
          }
        }
        await device.createComputePipelineAsync({
          label,
          layout: 'auto',
          compute: { module: mod, entryPoint: built.program.entryPoint },
        });
      }
      expect(failures).toEqual([]);
      expect(VERTEX_LAYOUT_ID_STATIC_PACKED_COLOR_40).toBe(4);
      expect(VISIBILITY_INDEX_KIND_NONE).toBe(0);
      expect(VISIBILITY_INDEX_KIND_UINT32).toBe(2);
    } finally {
      device.destroy();
    }
  });

  it('isolates foreground, edge, background-leak, and worst-region MAE and builds all 5 deterministic Unit 5 workloads', () => {
    const width = 16;
    const height = 16;
    const ref = new Float32Array(width * height * 4);
    const cand = new Float32Array(width * height * 4);
    const hit = new Uint32Array(width * height * 2);

    // Foreground occupies only a small 4x4 square at [8..11, 8..11] (16 of 256 pixels = 6.25% of frame).
    for (let y = 8; y < 12; y++) {
      for (let x = 8; x < 12; x++) {
        const p = y * width + x;
        hit[p * 2] = 1;
        hit[p * 2 + 1] = 0;
        for (let c = 0; c < 4; c++) {
          ref[p * 4 + c] = 0.8;
          // Interior [9..10, 9..10] has error 0.1; boundary ring has error 0.3
          const interior = x >= 9 && x <= 10 && y >= 9 && y <= 10;
          cand[p * 4 + c] = interior ? 0.7 : 0.5;
        }
      }
    }

    const report = evaluateVisibilityParityMetrics({
      width,
      height,
      reference: ref,
      candidate: cand,
      referenceHit: hit,
      candidateHit: hit,
      tileSize: 8,
    });

    expect(report.coverageMismatchPixels).toBe(0);
    expect(report.backgroundLeakPixels).toBe(0);
    expect(report.foreground.pixelCount).toBe(16);
    expect(report.interior.pixelCount).toBe(4);
    expect(report.edge.pixelCount).toBe(12);
    expect(report.interior.mae).toBeCloseTo(0.1, 5);
    expect(report.edge.mae).toBeCloseTo(0.3, 5);
    // Foreground MAE = (4 * 0.1 + 12 * 0.3) / 16 = 0.25, whereas full-frame MAE is diluted 16x to 0.015625!
    expect(report.foreground.mae).toBeCloseTo(0.25, 5);
    expect(report.fullFrame.mae).toBeCloseTo(0.25 / 16, 5);
    expect(report.worstRegion.tileX).toBe(1);
    expect(report.worstRegion.tileY).toBe(1);
    expect(report.worstRegion.mae).toBeCloseTo(0.25, 5);

    for (const kind of VISIBILITY_BENCHMARK_WORKLOAD_KINDS) {
      const a = buildVisibilityBenchmarkWorkload(kind, { seed: 12345 });
      const b = buildVisibilityBenchmarkWorkload(kind, { seed: 12345 });
      expect(a.expectedViewEligible).toBe(true);
      expect(a.objects.length).toBeGreaterThan(0);
      expect(a.materials.length).toBeGreaterThan(0);
      expect(Array.from(a.objects[0]?.worldMatrix ?? [])).toEqual(
        Array.from(b.objects[0]?.worldMatrix ?? []),
      );
    }
    const fallbackShowcase = buildVisibilityBenchmarkWorkload('multi-material-showcase', {
      includeMaskedFallbackProp: true,
    });
    expect(fallbackShowcase.expectedViewEligible).toBe(false);
  });

  it('derives collision-free structural pre-WGSL cache keys across every field of CompactShadeShaderBuildInput and extraCustomBindings', () => {
    const base: CompactShadeShaderBuildInput = {
      shadingModel: 'standard',
      includeIndexBuffer: true,
      hdrStorageFormat: 'rgba16float',
      view: {
        compactGbuffer: true,
        compactChannels: false,
        withTemporal: false,
        sampleCount: 1,
        viewCount: 1,
        extraAttachmentCount: 0,
      },
    };
    const baseKey = deriveVisibilityCompactShadeStructuralKey(base, []);

    const distinctMutations: Array<
      [
        string,
        CompactShadeShaderBuildInput,
        readonly import('../pipeline/visibility-buffer/index.js').CompactShadeBindingEntry[],
      ]
    > = [
      ['entryPoint', { ...base, entryPoint: 'cs_alt_shade' }, []],
      ['hdrStorageFormat', { ...base, hdrStorageFormat: 'rgba32float' }, []],
      ['forceTier0Layout', { ...base, forceTier0Layout: true }, []],
      ['extraParamVec4Count', { ...base, extraParamVec4Count: 2 }, []],
      ['includeIndexBuffer', { ...base, includeIndexBuffer: false }, []],
      ['transparent', { ...base, transparent: true }, []],
      ['additive', { ...base, additive: true }, []],
      ['multiplicativeBlend', { ...base, multiplicativeBlend: true }, []],
      ['premultipliedAlpha', { ...base, premultipliedAlpha: true }, []],
      ['blendMode', { ...base, blendMode: 'additive' }, []],
      ['unlit', { ...base, unlit: true }, []],
      ['forwardOnlyInDeferred', { ...base, forwardOnlyInDeferred: true }, []],
      ['hasMorphTargets', { ...base, hasMorphTargets: true }, []],
      ['depthWrite', { ...base, depthWrite: false }, []],
      ['depthTest', { ...base, depthTest: false }, []],
      ['depthCompare', { ...base, depthCompare: 'less' }, []],
      ['stencilRef', { ...base, stencilRef: 3 }, []],
      ['customFragmentWgsl', { ...base, customFragmentWgsl: '@fragment fn fs() {}' }, []],
      ['customEntryPoint', { ...base, customEntryPoint: 'fs_custom' }, []],
      ['view.compactGbuffer', { ...base, view: { ...base.view, compactGbuffer: false } }, []],
      ['view.compactChannels', { ...base, view: { ...base.view, compactChannels: true } }, []],
      ['view.withTemporal', { ...base, view: { ...base.view, withTemporal: true } }, []],
      ['view.sampleCount', { ...base, view: { ...base.view, sampleCount: 4 } }, []],
      ['view.viewCount', { ...base, view: { ...base.view, viewCount: 2 } }, []],
      [
        'view.extraAttachmentCount',
        { ...base, view: { ...base.view, extraAttachmentCount: 1 } },
        [],
      ],
      ['pass', { ...base, pass: 'gbuffer' }, []],
      ['shadingModel', { ...base, shadingModel: 'subsurface' }, []],
      ['explicitTextureMaskOnly', { ...base, explicitTextureMaskOnly: true }, []],
      ['textureMask', { ...base, textureMask: 0x7f }, []],
      ['standardReusesOcclusionFromMR', { ...base, standardReusesOcclusionFromMR: true }, []],
      ['displacementMode', { ...base, displacementMode: 1 }, []],
      ['directMultiscattering', { ...base, directMultiscattering: 'lut' }, []],
      ['directMultiscatteringLut', { ...base, directMultiscatteringLut: true }, []],
      ['environmentBrdfApprox', { ...base, environmentBrdfApprox: false }, []],
      ['maxSampledTexturesPerShaderStage', { ...base, maxSampledTexturesPerShaderStage: 16 }, []],
      ['group2SceneTextureCount', { ...base, group2SceneTextureCount: 4 }, []],
      ['maxSamplersPerShaderStage', { ...base, maxSamplersPerShaderStage: 16 }, []],
      ['group2SceneSamplerCount', { ...base, group2SceneSamplerCount: 2 }, []],
      ['hasLocalClippingPlanes', { ...base, hasLocalClippingPlanes: true }, []],
      ['localClipPlaneCount', { ...base, localClipPlaneCount: 2 }, []],
      ['alphaMode', { ...base, alphaMode: 'mask' }, []],
      ['alphaHash', { ...base, alphaHash: true }, []],
      ['alphaToCoverage', { ...base, alphaToCoverage: true }, []],
      ['thinTranslucentStage', { ...base, thinTranslucentStage: 'filter' }, []],
      ['clearcoatEnabled', { ...base, clearcoatEnabled: true }, []],
      ['clearcoat', { ...base, clearcoat: 0.5 }, []],
      ['sheen', { ...base, sheen: 0.4 }, []],
      ['sheenColor', { ...base, sheenColor: [0.2, 0.1, 0.0] }, []],
      ['clothWeight', { ...base, clothWeight: 1.0 }, []],
      ['anisotropy', { ...base, anisotropy: -0.5 }, []],
      ['iridescence', { ...base, iridescence: 0.7 }, []],
      ['transmission', { ...base, transmission: 0.5 }, []],
      ['diffuseTransmission', { ...base, diffuseTransmission: 0.3 }, []],
      ['twoSidedFoliage', { ...base, twoSidedFoliage: true }, []],
      ['subsurfaceScatterMask', { ...base, subsurfaceScatterMask: 0.5 }, []],
      ['skinned', { ...base, skinned: true }, []],
      ['tangentFrame32', { ...base, tangentFrame32: true }, []],
      ['vertexColors', { ...base, vertexColors: true }, []],
      ['maxUvChannel', { ...base, maxUvChannel: 2 }, []],
      ['vertexStreamMask', { ...base, vertexStreamMask: 3 }, []],
      ['msaaCentroid', { ...base, msaaCentroid: true }, []],
      ['triplanar', { ...base, triplanar: true }, []],
      ['parallax', { ...base, parallax: { scale: 0.04 } }, []],
      ['normalMapSpace', { ...base, normalMapSpace: 'object' }, []],
      ['shadowAlphaMode', { ...base, shadowAlphaMode: 'texture' }, []],
      ['hasLodTransition', { ...base, hasLodTransition: true }, []],
      ['forwardExtras', { ...base, forwardExtras: true }, []],
      ['pointShadow', { ...base, pointShadow: true }, []],
      ['ltcManualBilinear', { ...base, ltcManualBilinear: true }, []],
      ['unfoggedOpaque', { ...base, unfoggedOpaque: true }, []],
      ['compactChannels', { ...base, compactChannels: true }, []],
      ['withTemporal', { ...base, withTemporal: true }, []],
      ['extendedMapSlots', { ...base, extendedMapSlots: ['bumpTexture'] }, []],
      [
        'slotSamplers',
        {
          ...base,
          slotSamplers: [
            {
              slot: 'baseColorTexture',
              sampler: { magFilter: 'nearest', minFilter: 'nearest', addressModeU: 'repeat' },
            },
          ],
        },
        [],
      ],
      [
        'extendedMaps',
        {
          ...base,
          extendedMaps: {
            bumpTexture: { uvChannel: 1, scale: [2, 2] },
          },
        },
        [],
      ],
      ['surfaceSwitches', { ...base, surfaceSwitches: { subsurface: true } }, []],
      [
        'surfaceModuleWgsl-A',
        {
          ...base,
          surfaceModuleWgsl: 'fn evaluate_surface() { base = vec3<f32>(0.2, 0.4, 0.6); }',
        },
        [],
      ],
      [
        'surfaceModuleWgsl-delimiter-injection',
        { ...base, surfaceModuleWgsl: 'a|b;c[0]:1|fn evaluate_surface() {}' },
        [],
      ],
      [
        'extraCustomBindings-tex',
        base,
        [{ binding: 30, name: 't_extra', kind: 'material-texture', sourceGroup1Binding: 10 }],
      ],
      [
        'extraCustomBindings-smp',
        base,
        [{ binding: 31, name: 's_extra', kind: 'material-sampler', sourceGroup1Binding: 11 }],
      ],
    ];

    const seen = new Set<string>([baseKey]);
    for (const [label, mutated, extra] of distinctMutations) {
      const k = deriveVisibilityCompactShadeStructuralKey(mutated, extra);
      expect(k, `Expected mutation '${label}' to differ from base`).not.toBe(baseKey);
      expect(seen.has(k), `Collision detected on mutation '${label}'`).toBe(false);
      seen.add(k);
    }

    // Uniform-only scalar changes within the same shader variant compile to identical WGSL and share key.
    const sssA: CompactShadeShaderBuildInput = {
      ...base,
      shadingModel: 'subsurface',
      subsurfaceScatterMask: 0.35,
    };
    const sssB: CompactShadeShaderBuildInput = {
      ...base,
      shadingModel: 'subsurface',
      subsurfaceScatterMask: 0.85,
    };
    const builtA = buildVisibilityCompactShadeProgram(sssA);
    const builtB = buildVisibilityCompactShadeProgram(sssB);
    expect(builtA.ok && builtB.ok).toBe(true);
    if (builtA.ok && builtB.ok) {
      expect(builtA.program.wgsl).toBe(builtB.program.wgsl);
    }
    expect(deriveVisibilityCompactShadeStructuralKey(sssA)).toBe(
      deriveVisibilityCompactShadeStructuralKey(sssB),
    );
  });

  it('enforces LRU refresh, in-frame usedShaderIdsThisFrame protection, deferred shader destruction, 257-program fallback, working-buffer cleanup, and steady-state wgslBuildCount === 0', () => {
    expect(MAX_CACHED_SURFACE_SHADE_PROGRAMS).toBe(256);

    let nextShaderId = 100;
    let nextBufId = 500;
    const liveShaders = new Set<number>();
    const destroyedShaders: number[] = [];
    const liveBuffers = new Set<number>();
    const destroyedBuffers: number[] = [];

    const mockKernel = {
      supportsPrimitiveIndex: () => true,
      deviceLimits: () => ({
        maxStorageTexturesPerShaderStage: 8,
        maxStorageBuffersPerShaderStage: 16,
        maxSampledTexturesPerShaderStage: 32,
        maxSamplersPerShaderStage: 16,
        maxUniformBuffersPerShaderStage: 12,
        maxComputeWorkgroupsPerDimension: 65535,
        maxStorageBufferBindingSize: 134_217_728,
        maxBufferSize: 268_435_456,
      }),
    } as unknown as import('../contract.js').RenderKernelExecutionTarget;

    const mockAssets = {
      registerShaderProgram: () => {
        const id = nextShaderId++;
        liveShaders.add(id);
        return { ok: true as const, value: id as import('../handles.js').ShaderProgramId };
      },
      destroyShaderProgram: (id: import('../handles.js').ShaderProgramId) => {
        liveShaders.delete(id as unknown as number);
        destroyedShaders.push(id as unknown as number);
      },
      createBuffer: () => {
        const id = nextBufId++;
        liveBuffers.add(id);
        return { ok: true as const, value: id as import('../handles.js').BufferId };
      },
      destroyBuffer: (id: import('../handles.js').BufferId) => {
        liveBuffers.delete(id as unknown as number);
        destroyedBuffers.push(id as unknown as number);
      },
      writeBuffer: () => {},
    } as unknown as import('../contract.js').KernelAssetApi;

    const controller = new VisibilityBufferController(mockKernel, mockAssets);
    expect(controller.maxCachedSurfaceShadePrograms).toBe(256);
    const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const meshId = 1 as import('../handles.js').MeshId;
    const meshesById = new Map([
      [
        meshId,
        {
          meshId,
          vertexCount: 4,
          indexCount: 6,
          isUint32Index: false,
          submeshes: [
            { firstIndex: 0, indexCount: 6, baseVertex: 0, firstVertex: 0, vertexCount: 4 },
          ],
          vertexStrideBytes: 48,
          revision: 1,
        },
      ],
    ]) as unknown as import('../pipeline/visibility-buffer/vb-controller.js').VisibilityPrepareViewInput['meshesById'];

    const materialsByKey = new Map<string, unknown>();
    const materialMetaById = new Map<number, { renderStateBits: number }>();
    const makeDistinctMat = (idx: number, masked = false) => {
      const matId = (idx + 1) as import('../handles.js').MaterialId;
      const key = `mat-${idx}`;
      const c = ((idx + 1) / 512).toFixed(6);
      materialsByKey.set(key, {
        materialId: matId,
        params: new Float32Array(20),
        revision: 1,
        masked,
        transparent: false,
        unlit: false,
        skinned: false,
        canDiscard: masked,
        input: {
          key,
          baseColor: [1, 1, 1, 1],
          ...(masked
            ? { alphaMode: 'mask' as const, alphaCutoff: 0.5 }
            : {
                surfaceModuleWgsl: `fn evaluate_surface() { base = vec3<f32>(${c}, 0.25, 0.5); }`,
              }),
        },
      });
      materialMetaById.set(matId, { renderStateBits: 1 | 2 });
      return matId;
    };

    for (let i = 0; i < 257; i++) makeDistinctMat(i);
    const maskedMatId = makeDistinctMat(900, true);

    const runPrepare = (
      requested: boolean,
      matIds: readonly number[],
      targetController = controller,
    ) => {
      const rows = Uint32Array.from(matIds.map((_, idx) => idx + 1));
      const objs = new Map(
        matIds.map((mId, idx) => [
          idx + 1,
          {
            meshId,
            materialId: mId as import('../handles.js').MaterialId,
            submeshStart: 0,
            queue: 2000,
            layerMask: 1,
            objFlags: 1 | (maskedMatId === mId ? 4 : 0),
            skinned: false,
            world: identity,
            offset: 0,
            localBoundsMin: [-1, -1, -1] as const,
            localBoundsMax: [1, 1, 1] as const,
          },
        ]),
      );
      return targetController.prepareView(
        {
          requested,
          deferredPath: true,
          compactGbuffer: true,
          compactGbufferChannels: false,
          hasTemporalAttachment: false,
          hasSubsurfaceAttachment: false,
          hasVisibleSurfaceAttachment: false,
          sampleCount: 1,
          multiView: false,
          hasStencil: false,
          velocityPrimedMainDepth: false,
          twoPhaseOcclusion: false,
          hasForwardOnlyDeferred: false,
          unfoggedOpaque: false,
          hdrFormat: 'rgba16float',
          width: 64,
          height: 64,
          layerMask: 0xffff_ffff,
          viewProj: identity,
          customDeferredQueueSet: new Set(),
          excludedNonDeferredQueueSet: new Set(),
          rowToObjectId: rows,
          resolveObject: (oid) =>
            objs.get(oid) as ReturnType<
              import('../pipeline/visibility-buffer/vb-controller.js').VisibilityPrepareViewInput['resolveObject']
            >,
          meshesById,
          materialsByKey:
            materialsByKey as import('../pipeline/visibility-buffer/vb-controller.js').VisibilityPrepareViewInput['materialsByKey'],
          materialMetaById:
            materialMetaById as unknown as import('../pipeline/visibility-buffer/vb-controller.js').VisibilityPrepareViewInput['materialMetaById'],
          customShaders: new Map(),
        },
        true,
      );
    };

    // Pre-fill cache with 256 distinct surface shade programs (matIds 1..256).
    const prefillIds = Array.from({ length: 256 }, (_, i) => i + 1);
    const f1 = runPrepare(true, prefillIds);
    expect(f1.active).toBe(true);
    expect(f1.diagnostics.wgslBuildCount).toBe(256);
    expect(controller.cachedSurfaceShadeProgramCount).toBe(256);
    const shaderIdA = f1.shadeCommands[0]?.shaderId as unknown as number;
    const shaderIdSecond = f1.shadeCommands[1]?.shaderId as unknown as number;
    expect(liveShaders.has(shaderIdA)).toBe(true);

    // Steady-state frame with identical 256 programs -> 0 WGSL string rebuilds!
    const fSteady = runPrepare(true, prefillIds);
    expect(fSteady.active).toBe(true);
    expect(fSteady.diagnostics.wgslBuildCount).toBe(0);

    // Repro 1A: Earliest program A (matId 1) + brand-new program B (matId 257) in same frame.
    const f1a = runPrepare(true, [1, 257]);
    expect(f1a.active).toBe(true);
    expect(f1a.diagnostics.wgslBuildCount).toBe(1);
    expect(f1a.shadeCommands).toHaveLength(2);
    // Program A was protected & LRU-refreshed; Program #2 was chosen as victim and deferred to retiredShaders!
    expect(liveShaders.has(shaderIdA)).toBe(true);
    expect(f1a.shadeCommands[0]?.shaderId).toBe(shaderIdA);
    expect(liveShaders.has(f1a.shadeCommands[1]?.shaderId as unknown as number)).toBe(true);
    expect(controller.pendingRetiredShaderCount).toBe(1);
    expect(destroyedShaders).toHaveLength(0);

    // Next frame flushes deferred retired shader (#2) safely after previous frame retired!
    const fAfter1a = runPrepare(true, [1, 257]);
    expect(fAfter1a.active).toBe(true);
    expect(fAfter1a.diagnostics.wgslBuildCount).toBe(0);
    expect(controller.pendingRetiredShaderCount).toBe(0);
    expect(destroyedShaders).toEqual([shaderIdSecond]);
    expect(liveShaders.has(shaderIdA)).toBe(true);

    // Repro 1B: 257 distinct compute programs in a single frame -> clean whole-view fallback, 0 live shaders evicted!
    const all257 = Array.from({ length: 257 }, (_, i) => i + 1);
    const liveBefore1b = new Set(liveShaders);
    const f1b = runPrepare(true, all257);
    expect(f1b.active).toBe(false);
    expect(f1b.diagnostics.requested).toBe(true);
    expect(f1b.diagnostics.firstFailingStage).toBe('shader-compilation');
    expect(f1b.diagnostics.reason).toBe('shade-program-cache-exhausted');
    expect(controller.pendingRetiredShaderCount).toBe(0);
    expect(liveShaders).toEqual(liveBefore1b);

    // Repro 2: Active -> Mask Fallback -> Disabled cleans up all working GPU buffers and resets retained state!
    const fActive = runPrepare(true, [1]);
    expect(fActive.active).toBe(true);
    expect(liveBuffers.size).toBe(9);
    expect(controller.hasWorkingGpuBuffers()).toBe(true);
    expect(controller.hasRetainedState()).toBe(true);

    const fFallback = runPrepare(true, [1, maskedMatId]);
    expect(fFallback.active).toBe(false);
    expect(fFallback.diagnostics.requested).toBe(true);
    expect(fFallback.diagnostics.selectedPipeline).toBe('standard-deferred');
    expect(controller.hasWorkingGpuBuffers()).toBe(true);
    expect(controller.hasRetainedState()).toBe(true);

    const fDisabled = runPrepare(false, [1]);
    expect(fDisabled.active).toBe(false);
    expect(fDisabled.diagnostics.requested).toBe(false);
    expect(fDisabled.diagnostics.reason).toBe('disabled');
    expect(liveBuffers.size).toBe(0);
    expect(destroyedBuffers).toHaveLength(9);
    expect(controller.hasWorkingGpuBuffers()).toBe(false);
    expect(controller.hasRetainedState()).toBe(false);

    controller.dispose();
    expect(liveShaders.size).toBe(0);

    // Custom maxCachedSurfaceShadePrograms option enforces exact configured capacity & overflow fallback.
    const smallController = new VisibilityBufferController(mockKernel, mockAssets, {
      maxCachedSurfaceShadePrograms: 4,
    });
    expect(smallController.maxCachedSurfaceShadePrograms).toBe(4);
    expect(runPrepare(true, [1, 2, 3, 4], smallController).active).toBe(true);
    expect(smallController.cachedSurfaceShadeProgramCount).toBe(4);
    expect(runPrepare(true, [1, 5], smallController).active).toBe(true);
    expect(smallController.cachedSurfaceShadeProgramCount).toBe(4);
    expect(smallController.pendingRetiredShaderCount).toBe(1);
    const smallOverflow = runPrepare(true, [1, 2, 3, 4, 5], smallController);
    expect(smallOverflow.active).toBe(false);
    expect(smallOverflow.diagnostics.reason).toBe('shade-program-cache-exhausted');
    smallController.dispose();
    expect(liveShaders.size).toBe(0);
  });
});
