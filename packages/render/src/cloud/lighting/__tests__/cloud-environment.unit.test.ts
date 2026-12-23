import {
  type BindingSetId,
  CloudLayerInvalidParameterError,
  float32ToHalf,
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
import { describe, expect, it } from 'vitest';
import { type CloudKernelLayer, createCloudKernelFeature } from '../../kernel-feature';
import { CLOUD_FRAME, cloudTraceWgsl } from '../../kernel-wgsl';
import {
  extractSkyShDcLuminance,
  integrateEquirectSkyLuminance,
  selectCloudLightingEnvironment,
} from '../environment';

it('uses atmosphere distant sky when selected and leaves absent sky at zero', () => {
  expect(selectCloudLightingEnvironment(true, undefined)).toEqual({
    atmosphereAvailable: true,
    skyLuminance: [0, 0, 0],
    skySource: 'atmosphere',
  });
  expect(selectCloudLightingEnvironment(false, undefined)).toEqual({
    atmosphereAvailable: false,
    skyLuminance: [0, 0, 0],
    skySource: 'none',
  });
});

it('keeps additive irradiance independent of solid sky intensity and averages a hemisphere', () => {
  const sky = {
    equirectHandle: 0,
    color: [2, 4, 6] as const,
    groundColor: [0, 0, 0] as const,
    ambientIrradiance: [Math.PI, 2 * Math.PI, 3 * Math.PI] as const,
    intensity: 2,
  };
  expect(selectCloudLightingEnvironment(false, sky).skyLuminance).toEqual([5, 10, 15]);
  expect(selectCloudLightingEnvironment(false, { ...sky, intensity: 0 }).skyLuminance).toEqual([
    1, 2, 3,
  ]);
  expect(
    selectCloudLightingEnvironment(false, { ...sky, groundColor: [4, 6, 8] }).skyLuminance,
  ).toEqual([7, 12, 17]);
  expect(selectCloudLightingEnvironment(false, { ...sky, equirectHandle: 2 }).skySource).toBe(
    'unavailable-image',
  );
});

describe('equirect Skylight ambient luminance for volumetric clouds without Atmosphere', () => {
  it('uses pre-integrated equirectSkyLuminance scaled by color * intensity plus ambientIrradiance / PI', () => {
    const env = selectCloudLightingEnvironment(false, {
      equirectHandle: 7,
      equirectSkyLuminance: [0.12, 0.18, 0.34],
      color: [1.0, 0.9, 0.8],
      ambientIrradiance: [0.1 * Math.PI, 0.2 * Math.PI, 0.3 * Math.PI],
      intensity: 1.85,
    });
    expect(env.atmosphereAvailable).toBe(false);
    expect(env.skySource).toBe('skylight');
    expect(env.skyLuminance[0]).toBeCloseTo(0.12 * 1.0 * 1.85 + 0.1, 6);
    expect(env.skyLuminance[1]).toBeCloseTo(0.18 * 0.9 * 1.85 + 0.2, 6);
    expect(env.skyLuminance[2]).toBeCloseTo(0.34 * 0.8 * 1.85 + 0.3, 6);
  });

  it('recovers rotation-invariant SH L0 DC luminance from envSkySh even when zonal L6 makes sh[3] negative', () => {
    // UE 5.9 ReflectionEnvironment.cpp:740-768 packs:
    //   sh[c*4 + 3] = c0*L0 - c3*L6
    //   sh[(3 + c)*4 + 2] = 3*c3*L6
    // A horizon-lit blue-hour sky concentrated along +-Z has positive c3*L6 > c0*L0, making
    // raw sh[3] negative; adding sh[14]/3 cancels -c3*L6 and recovers exact c0*L0.
    const sh = new Float32Array(28);
    const c0L0 = [0.14, 0.22, 0.45] as const;
    const c3L6 = [0.25, 0.3, 0.1] as const;
    for (let ch = 0; ch < 3; ch++) {
      sh[ch * 4 + 3] = (c0L0[ch] as number) - (c3L6[ch] as number);
      sh[(3 + ch) * 4 + 2] = 3 * (c3L6[ch] as number);
    }
    expect(sh[3]).toBeLessThan(0);
    const dc = extractSkyShDcLuminance(sh);
    expect(dc?.[0]).toBeCloseTo(c0L0[0], 6);
    expect(dc?.[1]).toBeCloseTo(c0L0[1], 6);
    expect(dc?.[2]).toBeCloseTo(c0L0[2], 6);

    const env = selectCloudLightingEnvironment(false, {
      equirectHandle: 3,
      envSkySh: sh,
      color: [1, 1, 1],
      intensity: 1.85,
    });
    expect(env.skySource).toBe('skylight');
    expect(env.skyLuminance[0]).toBeCloseTo(c0L0[0] * 1.85, 6);
    expect(env.skyLuminance[1]).toBeCloseTo(c0L0[1] * 1.85, 6);
    expect(env.skyLuminance[2]).toBeCloseTo(c0L0[2] * 1.85, 6);
  });

  it('rejects non-finite or negative equirectSkyLuminance and falls back to unavailable-image when pending', () => {
    expect(
      selectCloudLightingEnvironment(false, {
        equirectHandle: 5,
        color: [1, 1, 1],
        intensity: 1.85,
      }),
    ).toEqual({
      atmosphereAvailable: false,
      skyLuminance: [0, 0, 0],
      skySource: 'unavailable-image',
    });
    expect(() =>
      selectCloudLightingEnvironment(false, {
        equirectHandle: 5,
        equirectSkyLuminance: [-0.1, 0.2, 0.3],
        color: [1, 1, 1],
        intensity: 1,
      }),
    ).toThrow(CloudLayerInvalidParameterError);
  });

  it('integrates solid-angle (sin theta) average linear RGB across float32, float16, linear8 and srgb8 equirects', () => {
    // 4x4 rgba32float: upper hemisphere [0.2, 0.4, 0.8], lower hemisphere [0.04, 0.08, 0.12]
    const w = 4;
    const h = 4;
    const f32 = new Float32Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      const upper = y < h / 2;
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        f32[i] = upper ? 0.2 : 0.04;
        f32[i + 1] = upper ? 0.4 : 0.08;
        f32[i + 2] = upper ? 0.8 : 0.12;
        f32[i + 3] = 1;
      }
    }
    const hemi = integrateEquirectSkyLuminance({
      width: w,
      height: h,
      format: 'rgba32float',
      data: new Uint8Array(f32.buffer),
    });
    expect(hemi?.[0]).toBeCloseTo(0.12, 6);
    expect(hemi?.[1]).toBeCloseTo(0.24, 6);
    expect(hemi?.[2]).toBeCloseTo(0.46, 6);

    // Polar vs equatorial weighting check: bright equator row (sin(theta) ~ 1) outweighs bright pole row (sin(theta) << 1).
    const hBand = 8;
    const bandF32 = new Float32Array(2 * hBand * 4);
    const poleF32 = new Float32Array(2 * hBand * 4);
    for (let x = 0; x < 2; x++) {
      // Equator row y = 3 -> sin(3.5 * pi / 8) ~ 0.9808
      const eqIdx = (3 * 2 + x) * 4;
      bandF32[eqIdx] = 1;
      bandF32[eqIdx + 1] = 1;
      bandF32[eqIdx + 2] = 1;
      // Pole row y = 0 -> sin(0.5 * pi / 8) ~ 0.1951
      const pIdx = x * 4;
      poleF32[pIdx] = 1;
      poleF32[pIdx + 1] = 1;
      poleF32[pIdx + 2] = 1;
    }
    const eqLum = integrateEquirectSkyLuminance({
      width: 2,
      height: hBand,
      format: 'rgba32float',
      data: new Uint8Array(bandF32.buffer),
    });
    const poleLum = integrateEquirectSkyLuminance({
      width: 2,
      height: hBand,
      format: 'rgba32float',
      data: new Uint8Array(poleF32.buffer),
    });
    expect((eqLum?.[0] ?? 0) / (poleLum?.[0] ?? 1)).toBeCloseTo(
      Math.sin((3.5 * Math.PI) / hBand) / Math.sin((0.5 * Math.PI) / hBand),
      5,
    );

    // rgba16float
    const f16 = new Uint16Array(4 * 4);
    for (let p = 0; p < 4; p++) {
      f16[p * 4] = float32ToHalf(0.5);
      f16[p * 4 + 1] = float32ToHalf(0.25);
      f16[p * 4 + 2] = float32ToHalf(0.75);
      f16[p * 4 + 3] = float32ToHalf(1.0);
    }
    const lum16 = integrateEquirectSkyLuminance({
      width: 2,
      height: 2,
      format: 'rgba16float',
      data: new Uint8Array(f16.buffer),
    });
    expect(lum16?.[0]).toBeCloseTo(0.5, 3);
    expect(lum16?.[1]).toBeCloseTo(0.25, 3);
    expect(lum16?.[2]).toBeCloseTo(0.75, 3);

    // rgba8unorm-srgb decodes sRGB 128 (~0.21586 linear) rather than raw 128/255 (~0.50196)
    const u8 = new Uint8Array([128, 128, 128, 255, 128, 128, 128, 255]);
    const lumSrgb = integrateEquirectSkyLuminance({
      width: 2,
      height: 1,
      format: 'rgba8unorm-srgb',
      data: u8,
    });
    const expectedLinear = ((128 / 255 + 0.055) / 1.055) ** 2.4;
    expect(lumSrgb?.[0]).toBeCloseTo(expectedLinear, 5);

    expect(
      integrateEquirectSkyLuminance({
        width: 0,
        height: 4,
        format: 'rgba32float',
        data: new Uint8Array(0),
      }),
    ).toBeUndefined();
  });

  it('wires skyLuminance into CloudFrame.skyAmbient with w=0 when Atmosphere is absent and shader reads ambient.rgb', () => {
    let nextId = 1;
    const assets = {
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
    const historyPool = {
      acquire: () =>
        ok({
          read: 10 as TextureId,
          write: 11 as TextureId,
          historyValid: false,
        }),
    } as unknown as TemporalHistoryPool;

    const cloud = createCloudKernelFeature(assets, {
      historyPool,
      supportsMsaaDepth: false,
      supportsCompute: true,
    }).unwrap();
    try {
      const env = selectCloudLightingEnvironment(false, {
        equirectHandle: 4,
        equirectSkyLuminance: [0.15, 0.25, 0.5],
        color: [1, 1, 1],
        intensity: 1.85,
      });
      const layer: CloudKernelLayer = {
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
        viewBlueNoise: false,
        stopTransmittance: 0.01,
        phase: [0.65, -0.25, 0.5],
        multipleScattering: [0.5, 0.5, 0.5, 1],
        selfShadow: true,
        shadowSamples: 4,
        shadowDistanceMeters: 1200,
        directionToLight: [0.4, 0.2, 0.89],
        sunIlluminance: [2.0, 1.5, 1.2],
        skyRadiance: env.skyLuminance,
        skyLight: true,
        diagnosticMode: 0,
        historyEpoch: 1,
      };
      cloud.setLayer(layer).unwrap();

      let tracePrepare:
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
          if (name === SkyPass.cloudSampledTrace) tracePrepare = desc.prepare;
          return ok(undefined);
        },
      } as unknown as KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;
      const targets = {
        sceneColor: 1 as unknown as KernelGraphTextureHandle,
        sceneDepth: 2 as unknown as KernelGraphTextureHandle,
        extras: {},
      } as unknown as KernelPipelineTargets;
      cloud.feature.install(builder, targets).unwrap();
      expect(tracePrepare).toBeDefined();

      let uploadedUniform: Float32Array | undefined;
      const stubSet = {
        bindUniformSlice: () => stubSet,
        bindTexture: () => stubSet,
        bindSampler: () => stubSet,
        finish: () => 1 as BindingSetId,
      };
      const resources = {
        writeUniform: (bytes: Uint8Array) => {
          uploadedUniform = new Float32Array(bytes.slice().buffer);
          return { offset: 0, length: bytes.byteLength };
        },
        beginBindingSet: () => stubSet,
        bindTexture: () => {},
      };
      const id = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
      const frame = {
        width: 320,
        height: 180,
        defaultWhiteTexture: 1 as TextureId,
        postSampler: 1 as SamplerId,
        camera: {
          position: [0, 10, 0],
          viewProj: id,
          invViewProj: id,
          near: 0.1,
          far: 10000,
        },
      } as unknown as KernelStandardPipelineFrame;
      tracePrepare?.(frame, resources);

      expect(uploadedUniform).toBeDefined();
      // Sky ambient RGB matches equirect luminance * intensity, w = 0 (no Atmosphere LUT).
      expect(uploadedUniform?.[CLOUD_FRAME.skyAmbient]).toBeCloseTo(0.15 * 1.85, 5);
      expect(uploadedUniform?.[CLOUD_FRAME.skyAmbient + 1]).toBeCloseTo(0.25 * 1.85, 5);
      expect(uploadedUniform?.[CLOUD_FRAME.skyAmbient + 2]).toBeCloseTo(0.5 * 1.85, 5);
      expect(uploadedUniform?.[CLOUD_FRAME.skyAmbient + 3]).toBe(0);
      // environment.y = 1 (skyLight sampling enabled)
      expect(uploadedUniform?.[CLOUD_FRAME.environment + 1]).toBe(1);

      // Verify compiled cloud trace WGSL uses ambient.rgb when ambient.w <= 0.5 (no Atmosphere gate).
      const wgsl = cloudTraceWgsl('procedural', false);
      expect(wgsl).toContain('fn cloud_sky_light(');
      expect(wgsl).toContain('return ambient.rgb;');
    } finally {
      cloud.dispose();
    }
  });
});
