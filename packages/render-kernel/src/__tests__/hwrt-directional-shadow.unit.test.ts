import {
  WGSL_HWRT_DIR_SHADOW_FILTER,
  WGSL_HWRT_DIR_SHADOW_TRACE,
} from '@forgeax/engine-shader/feature-dynamic-gi';
import {
  buildKernelUniformPbrWgsl,
  buildStandardTopologyKey,
  HWRT_DIR_SHADOW_UBO_FLOATS,
  type KernelStandardFrameInput,
  type KernelStandardGraphTopology,
  packHwrtDirShadowUniform,
  packStandardViewTailUniforms,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import { PIPELINE_WGSL_ASSETS } from '../../../shader/src/kernel/pipeline-wgsl-assets.js';
import { compileKernelRenderPipeline } from '../graph/builder.js';
import { mountRenderPluginsSync, RenderPluginSlotRegistry } from '../graph/render-plugin-host.js';
import { createKernelStandardPipeline } from '../pipeline/standard-graph.js';
import { deferredPipelinePlugin } from '../plugins/deferred-pipeline.js';
import { vsmPlugin } from '../plugins/vsm.js';

const testSlots = new RenderPluginSlotRegistry();
mountRenderPluginsSync(testSlots, [deferredPipelinePlugin, vsmPlugin]);

const IDENT_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function makeBaseTopology(
  overrides: Partial<KernelStandardGraphTopology> = {},
): KernelStandardGraphTopology {
  return {
    hdrFormat: 'rgba16float',
    outputFormat: 'rgba8unorm',
    headless: true,
    supportsScene4Bgl: true,
    supportsCompute: true,
    hasShadowLight: true,
    shadowAtlasDim: 2048,
    hasSkybox: false,
    hasTransparent: false,
    bloomEnabled: false,
    fxaaEnabled: false,
    hasDebugLines: false,
    hasUiOverlay: false,
    hasReadback: false,
    surfaceWidth: 512,
    surfaceHeight: 288,
    ...overrides,
  };
}

function makeKeyBase(overrides: Partial<Parameters<typeof buildStandardTopologyKey>[1]> = {}) {
  return {
    hdrFormat: 'rgba16float' as GPUTextureFormat,
    outputFormat: 'rgba8unorm' as GPUTextureFormat,
    headless: true,
    supportsScene4Bgl: true,
    supportsCompute: true,
    hasShadowLight: true,
    shadowAtlasDim: 2048,
    shadowAtlasHeight: 2048,
    primaryShadowTileDim: 2048,
    hasTransparent: false,
    hasDebugLines: false,
    hasUiOverlay: false,
    directTargetOutput: false,
    outputColorFormats: ['rgba8unorm' as GPUTextureFormat],
    hasExternalOutputTarget: false,
    hasExternalDepthTarget: false,
    hasBackgroundTexture: false,
    hasStencil: false,
    supportsDepth32FloatStencil8: true,
    hasTransmission: false,
    hasContactShadow: false,
    hasOpaqueDepthSnapshot: false,
    hasOpaqueColorSnapshot: false,
    ...overrides,
  };
}

function makeFrameInput(
  overrides: Partial<Omit<KernelStandardFrameInput, 'objects'>> = {},
): Omit<KernelStandardFrameInput, 'objects'> {
  return {
    width: 512,
    height: 288,
    camera: {
      view: IDENT_MAT4,
      proj: IDENT_MAT4,
      viewProj: IDENT_MAT4,
      position: [1, 2, 3] as const,
      near: 0.1,
      far: 200,
      ...overrides.camera,
    },
    lights: [
      {
        kind: 'directional',
        direction: [0.45, -1.0, -0.2],
        color: [1, 0.95, 0.9],
        intensity: 3.0,
        castShadow: true,
        shadowAngularRadius: 0.00465,
      },
    ],
    ...overrides,
  };
}

describe('CSM receiver-plane gradient parity', () => {
  it('preserves canonical sin(5 deg) grazing floor across deferred/fallback/solar CSM WGSL paths', () => {
    expect(
      PIPELINE_WGSL_ASSETS['lighting/ltc-planar/dir-sample-body-lighting-channels-match'],
    ).toContain('0.0872665');
    expect(buildKernelUniformPbrWgsl({})).toContain('0.0872665');
    expect(PIPELINE_WGSL_ASSETS['pbr/shared/solar']).toContain('0.0872665');
  });
});

describe('HWRT directional light shadow (Track 2)', () => {
  it('exports trace and filter compute shaders with solar cone and alpha-mask support', () => {
    expect(WGSL_HWRT_DIR_SHADOW_TRACE).toContain('enable wgpu_ray_query;');
    expect(WGSL_HWRT_DIR_SHADOW_TRACE).toContain('hwsh_sample_solar_cone');
    expect(WGSL_HWRT_DIR_SHADOW_TRACE).toContain('hwsh_eval_alpha_candidate');
    expect(WGSL_HWRT_DIR_SHADOW_FILTER).toContain('penumbra_px');
    const forward = PIPELINE_WGSL_ASSETS['material/standard/forward-directional'];
    expect(forward).toContain(
      'is_primary && !is_transparent_mat && u_view.shadow_pcss_params.z > 0.5',
    );
    expect(forward).toMatch(
      /shadow_pcss_params\.z > 0\.5\) \{[^}]*textureLoad\(t_scene_backdrop,[^}]*contact_applied = true;[^}]*\} else \{[^}]*eval_dir_shadow_unified/,
    );
    expect(PIPELINE_WGSL_ASSETS['lighting/deferred/directional-csm']).toContain(
      'u_view.shadow_pcss_params.z > 0.5',
    );
    expect(PIPELINE_WGSL_ASSETS['lighting/deferred/directional-vsm']).not.toContain(
      'shadow_pcss_params.z',
    );
  });

  it('packs HwrtDirShadowUniform with normalized toward-sun dir, sin(halfAngle), and camera params', () => {
    const out = new Float32Array(HWRT_DIR_SHADOW_UBO_FLOATS);
    const proj = new Float32Array(16);
    proj[0] = 1.2;
    proj[5] = 2.14;
    proj[10] = 0;
    proj[11] = -1;
    proj[14] = 0.1;
    const input = makeFrameInput({
      camera: {
        view: IDENT_MAT4,
        proj,
        viewProj: IDENT_MAT4,
        position: [3, 4, 5],
        near: 0.1,
        far: 500,
      },
    });
    packHwrtDirShadowUniform(out, input.camera, input.lights[0], 1920, 1080, 70, true);
    expect(out[16]).toBeCloseTo(3, 5);
    expect(out[17]).toBeCloseTo(4, 5);
    expect(out[18]).toBeCloseTo(5, 5);
    expect(out[19]).toBeCloseTo(2.14, 5);
    const lLen = Math.hypot(0.45, -1.0, -0.2);
    expect(out[20]).toBeCloseTo(-0.45 / lLen, 5);
    expect(out[21]).toBeCloseTo(1.0 / lLen, 5);
    expect(out[22]).toBeCloseTo(0.2 / lLen, 5);
    expect(out[23]).toBeCloseTo(Math.sin(0.00465), 6);
    expect(out[24]).toBe(1920);
    expect(out[25]).toBe(1080);
    expect(out[26]).toBe(6); // 70 & 63
    expect(out[28]).toBeCloseTo(0.1, 5);
    expect(out[29]).toBeCloseTo(500, 5);
    expect(out[30]).toBe(0);
    expect(out[31]).toBe(1);
  });

  it('activates hwrtDirectionalShadow in topology, forces prepass + contactMask, and sets shadow_pcss_params.z', () => {
    const off = buildStandardTopologyKey(
      makeFrameInput(),
      makeKeyBase({ hwrtDirectionalShadow: false }),
      [],
    );
    const on = buildStandardTopologyKey(
      makeFrameInput(),
      makeKeyBase({ hwrtDirectionalShadow: true }),
      [],
    );

    expect(off.topology.hwrtDirectionalShadow).toBeUndefined();
    expect(off.topology.hasContactShadow).toBe(false);
    expect(on.topology.hwrtDirectionalShadow).toBe(true);
    expect(on.topology.hasContactShadow).toBe(true);
    expect(on.topology.prepassMode).toBe('single-sample');
    expect(on.topoKey).not.toBe(off.topoKey);
    const atlas = buildStandardTopologyKey(
      makeFrameInput(),
      makeKeyBase({ hwrtDirectionalShadow: true, forwardScreenRoute: 'route-b' }),
      [],
    );
    expect(atlas.topology.hwrtDirectionalShadow).toBe(true);
    expect(atlas.topology.forwardScreenRoute).toBe('route-b');
    expect(atlas.topoKey).not.toBe(on.topoKey);

    const noShadow = buildStandardTopologyKey(
      makeFrameInput(),
      makeKeyBase({ hasShadowLight: false, hwrtDirectionalShadow: true }),
      [],
    );
    expect(noShadow.topology.hwrtDirectionalShadow).toBeUndefined();

    const direct = buildStandardTopologyKey(
      makeFrameInput({ directOutput: true }),
      makeKeyBase({ directTargetOutput: true, hwrtDirectionalShadow: true }),
      [],
    );
    expect(direct.topology.hwrtDirectionalShadow).toBeUndefined();

    const viewUbo = new Float32Array(512);
    packStandardViewTailUniforms(
      viewUbo,
      makeFrameInput(),
      undefined,
      0.01,
      makeFrameInput().lights[0],
      true,
      false,
      undefined,
      undefined,
      1,
      1,
      false,
      0,
      0,
      false,
      undefined,
      { hwrtDirectionalShadowActive: true },
    );
    expect(viewUbo[476 + 2]).toBe(1.0);
  });

  it('compiles trace + filter compute passes in both desktop-forward and deferred pipelines', () => {
    for (const deferredPath of [false, true]) {
      const topo = makeBaseTopology({
        deferredPath,
        hasContactShadow: true,
        hwrtDirectionalShadow: true,
        prepassMode: deferredPath ? 'none' : 'single-sample',
      });
      const pipeline = createKernelStandardPipeline(topo, { slots: testSlots });
      const compiled = compileKernelRenderPipeline(pipeline, [], {
        surfaceSize: { width: 512, height: 288 },
      });
      expect(compiled.ok).toBe(true);
      if (!compiled.ok) continue;
      const names = compiled.value.inspect().passes.map((p) => p.name);
      expect(names).toContain('standard-hwrt-dir-shadow-trace');
      expect(names).toContain('standard-hwrt-dir-shadow-filter');
      expect(names).not.toContain('standard-contact-mask');
      expect(names.indexOf('standard-hwrt-dir-shadow-trace')).toBeLessThan(
        names.indexOf('standard-hwrt-dir-shadow-filter'),
      );
    }

    const fallbackTopo = makeBaseTopology({
      deferredPath: false,
      hasContactShadow: true,
      hwrtDirectionalShadow: false,
      prepassMode: 'single-sample',
    });
    const fbCompiled = compileKernelRenderPipeline(
      createKernelStandardPipeline(fallbackTopo, { slots: testSlots }),
      [],
      {
        surfaceSize: { width: 512, height: 288 },
      },
    );
    expect(fbCompiled.ok).toBe(true);
    if (fbCompiled.ok) {
      const names = fbCompiled.value.inspect().passes.map((p) => p.name);
      expect(names).toContain('standard-contact-mask');
      expect(names).not.toContain('standard-hwrt-dir-shadow-trace');
    }
  });

  it('projects forward VSM from scaled prepass depth before opaque without a directional atlas', () => {
    const base = buildStandardTopologyKey(
      makeFrameInput({
        deferredPath: false,
        forwardPrepass: 'auto',
        renderScale: 0.5,
        virtualShadowMap: true,
      }),
      makeKeyBase({ hasShadowLight: false, forwardPositionOnlyDepth: false }),
      [],
    );
    const graph = compileKernelRenderPipeline(
      createKernelStandardPipeline(
        { ...base.topology, virtualShadowMap: true },
        { slots: testSlots },
      ),
      [],
      { surfaceSize: { width: 512, height: 288 } },
    )
      .unwrap()
      .inspect();
    expect(base.topology.prepassMode).toBe('single-sample');
    const names = graph.passes.map((pass) => pass.name);
    const order = [
      'standard-scene-surface-data',
      'vsm-mark-pages',
      'vsm-allocate-pages',
      'vsm-cull-casters',
      'vsm-raster',
      'vsm-directional-projection',
      'standard-forward-opaque',
    ];
    expect(names.filter((name) => order.includes(name))).toEqual(order);
    expect(names.some((name) => name.startsWith('standard-shadow-csm'))).toBe(false);
    expect(names).not.toContain('standard-contact-mask');
    expect(graph.resources.find((r) => r.name === 'vsm-projected-shadow')).toMatchObject({
      width: 256,
      height: 144,
    });
  });

  it('switches cleanly between HWRT-only and simultaneous VSM+HWRT when ray-query capability is satisfied (R1-02)', () => {
    const vsmPlanStub = {
      active: true,
      debugMode: undefined,
    } as unknown as Parameters<
      typeof import('@forgeax/engine-shader/kernel-frame').resolveVirtualShadowMapTopologyOverlay
    >[1];

    // 1. Ray-query capable + HWRT-only (deferred)
    const hwrtOnlyBase = buildStandardTopologyKey(
      makeFrameInput({ deferredPath: true, hwrtDirectionalShadow: true }),
      makeKeyBase({ hwrtDirectionalShadow: true, hasContactShadow: false }),
      [],
    );
    expect(hwrtOnlyBase.topology.hwrtDirectionalShadow).toBe(true);
    expect(hwrtOnlyBase.topology.hasContactShadow).toBe(true);

    // 2. Ray-query capable + VSM + HWRT (contactShadows off) -> VSM wins, HWRT disabled, contact mask not forced
    const vsmPlusHwrtNoContactBase = buildStandardTopologyKey(
      makeFrameInput({
        deferredPath: true,
        hwrtDirectionalShadow: true,
        virtualShadowMap: { enabled: true },
      }),
      makeKeyBase({ hwrtDirectionalShadow: true, hasContactShadow: false }),
      [],
    );
    expect(vsmPlusHwrtNoContactBase.topology.hwrtDirectionalShadow).toBeUndefined();
    expect(vsmPlusHwrtNoContactBase.topology.hasContactShadow).toBe(false);
    expect(vsmPlusHwrtNoContactBase.topoKey).not.toBe(hwrtOnlyBase.topoKey);

    // 3. Ray-query capable + VSM + HWRT (contactShadows on) -> VSM + standard-contact-mask, no HWRT passes
    const vsmPlusHwrtContactBase = buildStandardTopologyKey(
      makeFrameInput({
        deferredPath: true,
        hwrtDirectionalShadow: true,
        virtualShadowMap: { enabled: true },
      }),
      makeKeyBase({ hwrtDirectionalShadow: true, hasContactShadow: true }),
      [],
    );
    expect(vsmPlusHwrtContactBase.topology.hwrtDirectionalShadow).toBeUndefined();
    expect(vsmPlusHwrtContactBase.topology.hasContactShadow).toBe(true);
    expect(vsmPlusHwrtContactBase.topoKey).not.toBe(hwrtOnlyBase.topoKey);
    expect(vsmPlusHwrtContactBase.topoKey).not.toBe(vsmPlusHwrtNoContactBase.topoKey);

    // Compile all three graphs and verify exact pass isolation + round-trip back to HWRT-only
    const gHwrt1 = compileKernelRenderPipeline(
      createKernelStandardPipeline(hwrtOnlyBase.topology, { slots: testSlots }),
      [],
      { surfaceSize: { width: 512, height: 288 } },
    );
    const gVsmNoContact = compileKernelRenderPipeline(
      createKernelStandardPipeline(
        { ...vsmPlusHwrtNoContactBase.topology, virtualShadowMap: true },
        { slots: testSlots },
      ),
      [],
      { surfaceSize: { width: 512, height: 288 } },
    );
    const gVsmContact = compileKernelRenderPipeline(
      createKernelStandardPipeline(
        { ...vsmPlusHwrtContactBase.topology, virtualShadowMap: true },
        { slots: testSlots },
      ),
      [],
      { surfaceSize: { width: 512, height: 288 } },
    );
    const hwrtRoundTrip = buildStandardTopologyKey(
      makeFrameInput({ deferredPath: true, hwrtDirectionalShadow: true }),
      makeKeyBase({ hwrtDirectionalShadow: true, hasContactShadow: false }),
      [],
    );
    expect(hwrtRoundTrip.topoKey).toBe(hwrtOnlyBase.topoKey);
    expect(vsmPlanStub.active).toBe(true);

    expect(gHwrt1.ok && gVsmNoContact.ok && gVsmContact.ok).toBe(true);
    if (gHwrt1.ok && gVsmNoContact.ok && gVsmContact.ok) {
      const pHwrt = gHwrt1.value.inspect().passes.map((x) => x.name);
      const pVsmNoC = gVsmNoContact.value.inspect().passes.map((x) => x.name);
      const pVsmC = gVsmContact.value.inspect().passes.map((x) => x.name);

      expect(pHwrt).toContain('standard-hwrt-dir-shadow-trace');
      expect(pHwrt).toContain('standard-hwrt-dir-shadow-filter');
      expect(pHwrt.some((n) => n.startsWith('vsm-'))).toBe(false);

      expect(pVsmNoC).toContain('vsm-directional-projection');
      expect(pVsmNoC).not.toContain('standard-hwrt-dir-shadow-trace');
      expect(pVsmNoC).not.toContain('standard-contact-mask');
      expect(pVsmNoC.some((n) => n.startsWith('standard-shadow-csm-'))).toBe(false);

      expect(pVsmC).toContain('vsm-directional-projection');
      expect(pVsmC).toContain('standard-contact-mask');
      expect(pVsmC).not.toContain('standard-hwrt-dir-shadow-trace');
      expect(pVsmC.some((n) => n.startsWith('standard-shadow-csm-'))).toBe(false);
    }

    // View UBO shadow_pcss_params.z reflects active topology (1.0 for HWRT-only, 0.0 for VSM+HWRT)
    const uboHwrt = new Float32Array(512);
    const uboVsmHwrt = new Float32Array(512);
    packStandardViewTailUniforms(
      uboHwrt,
      makeFrameInput({ deferredPath: true, hwrtDirectionalShadow: true }),
      undefined,
      0.01,
      makeFrameInput().lights[0],
      true,
      false,
      undefined,
      undefined,
      1,
      1,
      false,
      0,
      0,
      false,
      undefined,
      { hwrtDirectionalShadowActive: hwrtOnlyBase.topology.hwrtDirectionalShadow === true },
    );
    packStandardViewTailUniforms(
      uboVsmHwrt,
      makeFrameInput({
        deferredPath: true,
        hwrtDirectionalShadow: true,
        virtualShadowMap: { enabled: true },
      }),
      undefined,
      0.01,
      makeFrameInput().lights[0],
      true,
      false,
      undefined,
      undefined,
      1,
      1,
      false,
      0,
      0,
      false,
      undefined,
      {
        hwrtDirectionalShadowActive: vsmPlusHwrtContactBase.topology.hwrtDirectionalShadow === true,
      },
    );
    expect(uboHwrt[476 + 2]).toBe(1.0);
    expect(uboVsmHwrt[476 + 2]).toBe(0.0);
  });
});
