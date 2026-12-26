import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  type BindingSetId,
  type KernelAssetApi,
  type KernelGraphTextureHandle,
  type KernelPipelineTargets,
  type KernelRenderGraphBuilderLike,
  type KernelStandardPipelineFrame,
  ok,
  type SamplerId,
  type ShaderProgramId,
  SkyPass,
  type TemporalHistoryPool,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import {
  ATMOSPHERE_BACKGROUND_WGSL,
  ATMOSPHERE_CUBEMAP_WGSL,
  CLOUD_KERNEL_TRACE_NO_SECONDARY_WGSL,
  RENDER_WGSL_ASSETS,
} from '@forgeax/engine-shader';
import { createAtmosphereSkyKernelFeature } from '@forgeax/engine-shader/kernel-srp';
import { describe, expect, it } from 'vitest';
import {
  CLOUD_KERNEL_SHADOW_FEATURE,
  type CloudKernelLayer,
  createCloudKernelFeature,
} from '../kernel-feature';
import { CLOUD_FRAME, cloudIblCubeWgsl, cloudShadowWgsl, cloudTraceWgsl } from '../kernel-wgsl';

function makeStubAssets(): KernelAssetApi {
  let nextId = 1;
  return {
    registerShaderProgram: () => ok(nextId++ as ShaderProgramId),
    destroyShaderProgram: () => {},
    createTexture: () => ok(nextId++ as TextureId),
    destroyTexture: () => {},
    createSampler: () => ok(nextId++ as SamplerId),
    destroySampler: () => {},
    createBuffer: () => ok(nextId++ as never),
    destroyBuffer: () => {},
    uploadTexture: () => ok(undefined),
    uploadBuffer: () => ok(undefined),
  } as unknown as KernelAssetApi;
}

function makeProceduralCloudLayer(overrides: Partial<CloudKernelLayer> = {}): CloudKernelLayer {
  return {
    medium: 'procedural',
    bottomMeters: 1200,
    thicknessMeters: 2200,
    entryLimitMeters: 50000,
    traceLimitMeters: 80000,
    layoutScaleMeters: 20000,
    coverageBias: 0.15,
    extinctionPerMeter: 0.008,
    albedo: [0.95, 0.96, 0.98, 1],
    weights: [1, 0, 1, 1, 0.3],
    emissivePerMeter: [0, 0, 0],
    windOffsetMeters: [0, 0, 0],
    useDetail: true,
    skipEmpty: true,
    viewSampleCountScale: 1,
    viewMinSamples: 2,
    viewDistanceToMaxSamplesMeters: 15000,
    viewTraceDownsample: 4,
    viewBlueNoise: false,
    stopTransmittance: 0.01,
    phase: [0.65, -0.25, 0.5],
    multipleScattering: [0.5, 0.5, 0.5, 1],
    selfShadow: true,
    shadowSamples: 4,
    shadowDistanceMeters: 1200,
    directionToLight: [0.4, 0.65, 0.64],
    sunIlluminance: [8, 7.6, 7.0],
    skyRadiance: [0.3, 0.45, 0.8],
    skyLight: true,
    diagnosticMode: 0,
    historyEpoch: 1,
    ...overrides,
  };
}

describe('Real-time SkyLight cloud capture & atmosphere/water WGSL contracts', () => {
  it('generates valid vs_ibl_cube cloud cubemap capture WGSL across all medium kinds', () => {
    for (const medium of ['procedural', 'analytic', 'sampled'] as const) {
      const code = cloudIblCubeWgsl(medium);
      expect(code).toContain('fn vs_ibl_cube(');
      expect(code).toContain('fn fs_main(input: CloudIblCubeVertex)');
      expect(code).toContain('var t_atmo_transmittance: texture_2d<f32>;');
      expect(code).toContain('var t_atmo_distant_sky: texture_2d<f32>;');
      expect(code).toContain('trace_sampled_cloud_lit(');
      expect(code).toContain('cloud_apply_fog_and_aerial(');
    }
  });

  it('quantizes cloud sky-capture signature by wind (32m) and camera (64m) buckets and invalidates on real changes', () => {
    const assets = makeStubAssets();
    const feature = createCloudKernelFeature(assets, {
      historyPool: {} as unknown as TemporalHistoryPool,
      supportsMsaaDepth: false,
      supportsCompute: true,
    }).unwrap();
    try {
      expect(feature.skyCapture.getSignature([0, 10, 0])).toBeUndefined();

      feature.setLayer(makeProceduralCloudLayer()).unwrap();
      const baseSig = feature.skyCapture.getSignature([10, 10, -12]);
      expect(baseSig).toBeDefined();

      // Small camera motion inside the 64m bucket keeps the SkyLight IBL cached (0 per-frame cost).
      expect(feature.skyCapture.getSignature([18, 12, -5])).toBe(baseSig);
      // Crossing the 64m camera bucket invalidates the capture.
      expect(feature.skyCapture.getSignature([96, 10, 0])).not.toBe(baseSig);

      // Small wind drift inside the 32m bucket keeps cache stable; crossing 32m refreshes.
      feature.setLayer(makeProceduralCloudLayer({ windOffsetMeters: [12, 0, -10] })).unwrap();
      expect(feature.skyCapture.getSignature([10, 10, -12])).toBe(baseSig);
      feature.setLayer(makeProceduralCloudLayer({ windOffsetMeters: [48, 0, 0] })).unwrap();
      expect(feature.skyCapture.getSignature([10, 10, -12])).not.toBe(baseSig);

      // Disabling layer clears signature cleanly.
      feature.setLayer(undefined).unwrap();
      expect(feature.skyCapture.getSignature([10, 10, -12])).toBeUndefined();

      // Authored program cloud materials default extinctionPerMeter to -1 ("use material parameter");
      // they must still produce a live SkyLight cloud capture signature and invalidate on param edits.
      const baseProgram = {
        identity: 'test-cloud-prog',
        wgsl: 'fn evaluate_cloud_medium(input: CloudMediumInput) -> CloudMediumSample { return CloudMediumSample(0.01, vec3f(1.0), vec3f(0.0), 1.0); }',
        parameters: new Float32Array([0.65, 0.011]),
        textures: [],
      };
      const programLayer: CloudKernelLayer = {
        ...makeProceduralCloudLayer({
          medium: 'program',
          extinctionPerMeter: -1,
          program: baseProgram,
        }),
      };
      feature.setLayer(programLayer).unwrap();
      const progSig1 = feature.skyCapture.getSignature([10, 10, -12]);
      expect(progSig1).toBeDefined();

      feature
        .setLayer({
          ...programLayer,
          program: {
            ...baseProgram,
            parameters: new Float32Array([0.85, 0.011]),
          },
        })
        .unwrap();
      const progSig2 = feature.skyCapture.getSignature([10, 10, -12]);
      expect(progSig2).toBeDefined();
      expect(progSig2).not.toBe(progSig1);

      // Explicit extinctionPerMeter: 0 disables program sky capture.
      feature.setLayer({ ...programLayer, extinctionPerMeter: 0 }).unwrap();
      expect(feature.skyCapture.getSignature([10, 10, -12])).toBeUndefined();
    } finally {
      feature.dispose();
    }
  });

  it('installs 128x128 (8 mip) SkyLight IBL with ibl-cloud-face-0..5 ordered between ibl-face-* and ibl-mipgen', () => {
    const assets = makeStubAssets();
    const atmo = createAtmosphereSkyKernelFeature(assets, { supportsCompute: true }).unwrap();
    try {
      const synced = atmo.syncIbl?.(true, 'atmo-sig-1');
      expect(synced?.binding?.mipCount).toBe(8);
      expect(synced?.needsEnable).toBe(true);

      const passNames: string[] = [];
      let nextHandle = 1;
      const builder = {
        importTexture: () => ok(nextHandle++ as unknown as KernelGraphTextureHandle),
        importBuffer: () => ok(nextHandle++ as never),
        addRasterPass: (name: string) => {
          passNames.push(name);
          return ok(undefined);
        },
        addComputePass: (name: string) => {
          passNames.push(name);
          return ok(undefined);
        },
        addMipGenPass: (name: string) => {
          passNames.push(name);
          return ok(undefined);
        },
      } as unknown as KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;
      const targets = { extras: {} } as unknown as KernelPipelineTargets;
      atmo.iblFeature?.install(builder, targets).unwrap();

      const lastSkyFace = passNames.indexOf('kernel.atmosphere-sky.ibl-face-5');
      const firstCloudFace = passNames.indexOf('kernel.atmosphere-sky.ibl-cloud-face-0');
      const lastCloudFace = passNames.indexOf('kernel.atmosphere-sky.ibl-cloud-face-5');
      const mipGen = passNames.indexOf('kernel.atmosphere-sky.ibl-mipgen');
      expect(lastSkyFace).toBeGreaterThanOrEqual(0);
      expect(firstCloudFace).toBeGreaterThan(lastSkyFace);
      expect(lastCloudFace).toBe(firstCloudFace + 5);
      expect(mipGen).toBeGreaterThan(lastCloudFace);

      // Setting a cloud sky capture source and refreshing marks IBL dirty cleanly.
      atmo.setCloudSkyCaptureSource?.({
        getSignature: () => 'cloud-v1',
        prepare: () => ({ shader: 1 as ShaderProgramId, bindings: 1 as BindingSetId }),
      });
      atmo.refreshIblIfCloudChanged?.([0, 10, 0]);
    } finally {
      atmo.dispose();
    }
  });

  it('preserves UE 5.9 horizon-concentrated SkyView LUT, SLW planar self-exclusion, 3-band anti-tiling normals, and non-inverted LOD bounds', () => {
    expect(ATMOSPHERE_BACKGROUND_WGSL).toContain('fn atmosphere_sky_uv_sized(');
    expect(ATMOSPHERE_BACKGROUND_WGSL).toContain('let halfTexelY = 0.5 / max(skySize.y, 2.0);');
    expect(ATMOSPHERE_CUBEMAP_WGSL).toContain('atmosphere_cubemap_apply_lower_hemisphere');

    const waterSurfaceSource = readFileSync(
      resolve(import.meta.dirname, '../../../../water/src/shaders/water-surface.wgsl'),
      'utf8',
    );
    expect(waterSurfaceSource).toContain('sampleWaterTextureWaves3Tap');
    expect(waterSurfaceSource).toContain('distantWaterScaleM');
    expect(waterSurfaceSource).toContain('distantNormalStrength');
    const slwLoweringSource = readFileSync(
      resolve(import.meta.dirname, '../../../../water/src/render/slw-material-lowering.ts'),
      'utf8',
    );
    expect(slwLoweringSource).toContain('_slw_planar_self');

    // Cloud aerial transmittance must clamp observer radius above planet surface + 0.001 km
    // (UE 5.9 PLANET_RADIUS_OFFSET) so mirrored planar-reflection cameras below y = 0 still render clouds.
    const cloudTraceRay = RENDER_WGSL_ASSETS['cloud/kernel/trace-ray'];
    expect(cloudTraceRay).toContain('let safe_r = atmo.originRadius.w + 0.001;');
    expect(cloudTraceRay).toContain('max(cam_r, safe_r)');

    // Non-WaterInfo LOD water materials must not invert dynamic bounds containment.
    const waterWavesSource = readFileSync(
      resolve(import.meta.dirname, '../../../../water/src/shaders/water-waves.wgsl'),
      'utf8',
    );
    const boundsFnStart = waterWavesSource.indexOf('fn waterDynamicBoundsContains(');
    const boundsFnEnd = waterWavesSource.indexOf('fn waterFarMeshOutsideBounds(', boundsFnStart);
    expect(boundsFnStart).toBeGreaterThanOrEqual(0);
    const boundsFn = waterWavesSource.slice(boundsFnStart, boundsFnEnd);
    expect(boundsFn).not.toContain('!(all(worldPositionM.xz > minimum)');
  });

  it('strips secondary shadow march body cleanly when allowSecondaryMarch is false', () => {
    expect(CLOUD_KERNEL_TRACE_NO_SECONDARY_WGSL).toContain('fn cloud_secondary_optical_depth(');
    expect(CLOUD_KERNEL_TRACE_NO_SECONDARY_WGSL).not.toContain('cloud_shadow_segment(index, count');
    const noSecTrace = cloudTraceWgsl('procedural', false, undefined, undefined, undefined, false);
    const withSecTrace = cloudTraceWgsl('procedural', false, undefined, undefined, undefined, true);
    expect(noSecTrace).not.toContain('cloud_shadow_segment(index, count');
    expect(withSecTrace).toContain('cloud_shadow_segment(index, count');
    expect(cloudShadowWgsl('procedural')).not.toContain('cloud_shadow_segment(index, count');
    expect(cloudIblCubeWgsl('procedural', undefined, undefined, undefined, false)).not.toContain(
      'cloud_shadow_segment(index, count',
    );
  });

  it('promotes WebGL2 self-shadowing to Beer Shadow Map (even when shadowMap is omitted) without clobbering main shadow basis during IBL capture', () => {
    const assets = makeStubAssets();
    const feature = createCloudKernelFeature(assets, {
      historyPool: {
        acquire: () => ok({ read: 10 as TextureId, write: 11 as TextureId, historyValid: false }),
      } as unknown as TemporalHistoryPool,
      supportsMsaaDepth: false,
      supportsCompute: false,
    }).unwrap();
    try {
      // Case 1: WebGL2 selfShadow=true with NO shadowMap provided synthesizes default Beer Shadow Map.
      feature
        .setLayer(makeProceduralCloudLayer({ selfShadow: true, shadowMap: undefined }))
        .unwrap();
      expect(feature.requiresShadowPass?.()).toBe(true);
      expect(feature.skyCapture.getSignature([0, 10, 0])).toContain('|bsm0|');

      // Case 2: WebGL2 selfShadow=true with shadowMap.lighting=false & cast=true promotes lighting=true
      // and isolates IBL shadow basis from main-view shadow basis.
      feature
        .setLayer(
          makeProceduralCloudLayer({
            selfShadow: true,
            shadowMap: {
              lighting: false,
              cast: true,
              extentMeters: 40000,
              lightDistanceMeters: 12000,
              depthMeters: 16000,
              resolution: 128,
              mapSamples: 12,
              spatialPasses: 1,
              biasMeters: 100,
              strength: 1,
              surfaceStrength: 0.7,
            },
          }),
        )
        .unwrap();
      expect(feature.requiresShadowPass?.()).toBe(true);

      let shadowPrepare:
        | ((frame: KernelStandardPipelineFrame, resources: unknown) => void)
        | undefined;
      let nextHandle = 1;
      const builder = {
        view: (h: KernelGraphTextureHandle) => h,
        createTexture: () => ok(nextHandle++ as unknown as KernelGraphTextureHandle),
        importTexture: () => ok(nextHandle++ as unknown as KernelGraphTextureHandle),
        addRasterPass: (
          name: string,
          desc: { prepare?: (frame: KernelStandardPipelineFrame, resources: unknown) => void },
        ) => {
          if (name === SkyPass.cloudShadow) shadowPrepare = desc.prepare;
          return ok(undefined);
        },
      } as unknown as KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;
      feature.shadowFeature
        .install(builder, { extras: {} } as unknown as KernelPipelineTargets)
        .unwrap();
      expect(shadowPrepare).toBeDefined();

      const makeStubResources = (
        onUniform?: (bytes: Uint8Array) => void,
        boundTex?: Map<number, number>,
      ) => ({
        writeUniform: (bytes: Uint8Array) => {
          onUniform?.(bytes.slice());
          return { offset: 0, length: bytes.byteLength };
        },
        beginBindingSet: () => {
          const set = {
            bindUniformSlice: () => set,
            bindTexture: (slot: number, id: number) => {
              boundTex?.set(slot, id);
              return set;
            },
            bindSampler: () => set,
            finish: () => 1 as BindingSetId,
          };
          return set;
        },
        bindTexture: () => {},
      });

      const ident = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
      const mainCameraFrame = {
        width: 256,
        height: 144,
        defaultWhiteTexture: 999 as TextureId,
        postSampler: 1 as SamplerId,
        camera: { view: ident, proj: ident, viewProj: ident, position: [1200, 10, -800] as const },
      } as unknown as KernelStandardPipelineFrame;

      let shadowUbo: Float32Array | undefined;
      shadowPrepare?.(
        mainCameraFrame,
        makeStubResources((bytes) => {
          shadowUbo = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
        }),
      );
      expect(shadowUbo?.[CLOUD_FRAME.mapSettings]).toBe(1);
      expect(feature.skyCapture.getSignature([1200, 10, -800])).toContain('|bsm1|');

      const mainShadowBeforeIbl = feature.inspect().shadow;
      expect(mainShadowBeforeIbl).toBeDefined();

      // Prepare IBL capture at a distant camera position: must bind published shadow map
      // on slot 7 with mapSettings.x = 1, WITHOUT mutating main-view shadow basis.
      const iblCameraFrame = {
        ...mainCameraFrame,
        camera: { ...mainCameraFrame.camera, position: [-9600, 10, 7400] as const },
      } as unknown as KernelStandardPipelineFrame;
      let iblUbo: Float32Array | undefined;
      const iblBoundTextures = new Map<number, number>();
      const prepared = feature.skyCapture.prepare(
        iblCameraFrame,
        makeStubResources((bytes) => {
          iblUbo = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
        }, iblBoundTextures) as never,
        {
          transmittance: 1 as unknown as KernelGraphTextureHandle,
          distantSkyLight: 2 as unknown as KernelGraphTextureHandle,
          planetRadiusMeters: 6_360_000,
          atmosphereHeightMeters: 60_000,
        },
      );
      expect(prepared).toBeDefined();
      expect(iblUbo?.[CLOUD_FRAME.mapSettings]).toBe(1);
      expect(iblBoundTextures.get(7)).toBe(mainShadowBeforeIbl?.texture);
      expect(iblBoundTextures.get(7)).not.toBe(999);

      const mainShadowAfterIbl = feature.inspect().shadow;
      expect(mainShadowAfterIbl?.origin).toEqual(mainShadowBeforeIbl?.origin);
      expect(mainShadowAfterIbl?.right).toEqual(mainShadowBeforeIbl?.right);
      expect(mainShadowAfterIbl?.up).toEqual(mainShadowBeforeIbl?.up);
      expect(CLOUD_KERNEL_SHADOW_FEATURE).toBe('kernel.volumetric-cloud.shadow');
    } finally {
      feature.dispose();
    }
  });
});
