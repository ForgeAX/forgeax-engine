import { describe, expect, it } from 'vitest';
import { resolveAtmosphereSunLightIndex } from '../../ground-solar.js';
import type {
  KernelAssetApi,
  KernelGraphTextureHandle,
  KernelOwnedAssetApi,
  KernelPipelineTargets,
  KernelRenderGraphBuilderLike,
} from '../../kernel-interfaces.js';
import { ok, type ShaderProgramId, type TextureId } from '../../kernel-primitives.js';
import type { KernelStandardLightInput, KernelStandardPipelineFrame } from '../../types.js';
import { createAtmosphereSkyKernelFeature } from '../atmosphere-sky-feature.js';
import {
  buildAtmosphereAerialSig,
  buildAtmosphereIblViewSig,
  buildAtmosphereMediumSig,
  buildAtmosphereSkyViewSig,
  buildAtmosphereSunDirSig,
  matchesAtmosphereAerialSig,
  matchesAtmosphereIblViewSig,
  matchesAtmosphereMediumSig,
  matchesAtmosphereSkyViewSig,
  matchesAtmosphereSunDirSig,
} from '../atmosphere-sky-sig.js';
import {
  type AtmosphereMutableState,
  createInitialAtmosphereState,
  packAtmosphereViewUniform,
  resolveSunFromFrame,
  TABLE_UNIFORM_FLOATS,
} from '../atmosphere-sky-view.js';

function legacyMediumSig(state: AtmosphereMutableState): string {
  return [
    state.physical,
    state.planetRadius,
    state.atmosphereHeight,
    state.rayleighScattering,
    state.rayleighScaleHeight,
    state.mieScattering,
    state.mieAbsorption,
    state.mieScaleHeight,
    state.mieAnisotropy,
    state.absorption,
    state.absorptionPeakHeight,
    state.absorptionHalfWidth,
    state.multipleScattering,
    state.groundColor,
    state.transmittanceSmallFormat,
  ].join('|');
}

function legacySunDirSig(
  frame: KernelStandardPipelineFrame,
  state: AtmosphereMutableState,
): string {
  const scratch: [number, number, number] = [0.45, 0.65, 0.6];
  const primary = resolveSunFromFrame(frame, state.explicitSunDir, scratch);
  const secondary = frame.lights?.[resolveAtmosphereSunLightIndex(frame.lights, undefined, 1)];
  return [
    legacyMediumSig(state),
    scratch,
    state.explicitSunColor ?? primary?.color ?? state.sunColor,
    state.explicitSunIntensity ?? primary?.intensity ?? state.sunIntensity,
    state.exposureScale,
    state.skyLuminanceFactor,
    secondary?.direction,
    secondary?.color,
    secondary?.intensity,
  ].join('|');
}

function legacySkyViewSigAtAlt(
  frame: KernelStandardPipelineFrame,
  state: AtmosphereMutableState,
  altitudeMeters: number,
): string {
  return [
    legacySunDirSig(frame, state),
    altitudeMeters,
    state.skyViewSampleCountMin,
    state.skyViewSampleCountMax,
    frame.camera.unjitteredViewProj ?? frame.camera.viewProj,
  ].join('|');
}

function legacySkyViewSig(
  frame: KernelStandardPipelineFrame,
  state: AtmosphereMutableState,
): string {
  return legacySkyViewSigAtAlt(
    frame,
    state,
    frame.camera.position[1] - (frame.camera.preViewTranslation?.[1] ?? 0),
  );
}

function legacyIblViewSig(
  frame: KernelStandardPipelineFrame,
  state: AtmosphereMutableState,
): string {
  return `${legacySkyViewSigAtAlt(frame, state, state.capture.position[1])}|${state.capture.position}`;
}

function legacyAerialSig(
  frame: KernelStandardPipelineFrame,
  state: AtmosphereMutableState,
): string {
  return [
    legacySkyViewSig(frame, state),
    frame.camera.position,
    frame.camera.preViewTranslation,
    state.aerialPerspectiveDistanceScale,
    state.aerialPerspectiveStartDepth,
    state.aerialPerspectiveQuality,
    state.fastAerialDepth,
    state.sampleCountMaxPerSlice,
  ].join('|');
}

function makeVp(seed = 0): Float32Array {
  return new Float32Array([
    1.1 + seed,
    0,
    0,
    0,
    0,
    1.8 + seed * 0.5,
    0,
    0,
    0,
    0,
    -1.0001,
    -1,
    seed * 0.1,
    -0.5,
    0.1,
    0,
  ]);
}

function makeFrame(): KernelStandardPipelineFrame & {
  camera: {
    position: [number, number, number];
    preViewTranslation?: [number, number, number] | undefined;
    viewProj: Float32Array;
    unjitteredViewProj?: Float32Array | undefined;
  };
  lights: KernelStandardLightInput[];
} {
  return {
    width: 960,
    height: 540,
    postSampler: 1 as never,
    defaultWhiteTexture: 2 as never,
    camera: {
      position: [1, 2.5, 6],
      preViewTranslation: [0, 0, 0],
      viewProj: makeVp(0),
    },
    lights: [
      {
        id: 1,
        kind: 'directional',
        atmosphereSunLightIndex: 0,
        direction: [-0.4, -0.7, -0.5],
        color: [1, 0.95, 0.9],
        intensity: 3.2,
        castShadow: true,
      },
      {
        id: 2,
        kind: 'directional',
        atmosphereSunLightIndex: 1,
        direction: [0.2, -0.5, 0.8],
        color: [0.4, 0.5, 0.8],
        intensity: 0.6,
        castShadow: false,
      },
    ],
  } as unknown as KernelStandardPipelineFrame & {
    camera: {
      position: [number, number, number];
      preViewTranslation?: [number, number, number] | undefined;
      viewProj: Float32Array;
      unjitteredViewProj?: Float32Array | undefined;
    };
    lights: KernelStandardLightInput[];
  };
}

function makeMutableState(): AtmosphereMutableState {
  const s = createInitialAtmosphereState({});
  s.rayleighScattering = [5.802e-6, 13.558e-6, 33.1e-6];
  s.absorption = [0.65e-6, 1.881e-6, 0.085e-6];
  s.groundColor = [0.4, 0.4, 0.4];
  s.sunColor = [1, 1, 1];
  s.skyLuminanceFactor = [1, 1, 1];
  s.capture = {
    realTimeCapture: false,
    timeSlice: false,
    cloudResolutionDivider: 2,
    lowerHemisphereColor: undefined,
    position: [0, 1, 0],
  };
  return s;
}

describe('atmosphere-sky-sig zero-buffer string matching equivalence', () => {
  it('builds byte-for-byte identical strings and matches legacy equality across mutations, special floats, and malformed shapes', () => {
    const state = makeMutableState();
    const frame = makeFrame();
    const scratch: [number, number, number] = [0.45, 0.65, 0.6];

    let refMedium = legacyMediumSig(state);
    let refSunDir = legacySunDirSig(frame, state);
    let refSkyView = legacySkyViewSig(frame, state);
    let refIblView = legacyIblViewSig(frame, state);
    let refAerial = legacyAerialSig(frame, state);

    const rebuildAndCheck = (label: string) => {
      refMedium = legacyMediumSig(state);
      refSunDir = legacySunDirSig(frame, state);
      refSkyView = legacySkyViewSig(frame, state);
      refIblView = legacyIblViewSig(frame, state);
      refAerial = legacyAerialSig(frame, state);
      expect(buildAtmosphereMediumSig(state), `${label}:buildMed`).toBe(refMedium);
      expect(buildAtmosphereSunDirSig(frame, state, scratch), `${label}:buildSun`).toBe(refSunDir);
      expect(buildAtmosphereSkyViewSig(frame, state, scratch), `${label}:buildSv`).toBe(refSkyView);
      expect(buildAtmosphereIblViewSig(frame, state, scratch), `${label}:buildIbl`).toBe(
        refIblView,
      );
      expect(buildAtmosphereAerialSig(frame, state, scratch), `${label}:buildAer`).toBe(refAerial);
    };

    const assertMatchesLegacy = (label: string) => {
      expect(matchesAtmosphereMediumSig(refMedium, state), `${label}:med`).toBe(
        legacyMediumSig(state) === refMedium,
      );
      expect(matchesAtmosphereSunDirSig(refSunDir, frame, state, scratch), `${label}:sun`).toBe(
        legacySunDirSig(frame, state) === refSunDir,
      );
      expect(matchesAtmosphereSkyViewSig(refSkyView, frame, state, scratch), `${label}:sv`).toBe(
        state.aerialPerspectiveQuality !== 'fast' && legacySkyViewSig(frame, state) === refSkyView,
      );
      expect(matchesAtmosphereIblViewSig(refIblView, frame, state, scratch), `${label}:ibl`).toBe(
        legacyIblViewSig(frame, state) === refIblView,
      );
      expect(matchesAtmosphereAerialSig(refAerial, frame, state, scratch), `${label}:aer`).toBe(
        legacyAerialSig(frame, state) === refAerial,
      );
    };

    rebuildAndCheck('initial');
    assertMatchesLegacy('initial');

    // Trailing characters and delimiter prefix collisions must never match.
    expect(matchesAtmosphereMediumSig(`${refMedium}0`, state)).toBe(false);
    expect(matchesAtmosphereAerialSig(`${refAerial}|`, frame, state, scratch)).toBe(false);
    expect(matchesAtmosphereMediumSig(undefined, state)).toBe(false);

    const mutations: readonly [string, () => void, () => void][] = [
      [
        'physical',
        () => {
          state.physical = false;
        },
        () => {
          state.physical = true;
        },
      ],
      [
        'transmittanceSmallFormat',
        () => {
          state.transmittanceSmallFormat = true;
        },
        () => {
          state.transmittanceSmallFormat = false;
        },
      ],
      [
        'rayleigh-in-place-tiny-delta',
        () => {
          (state.rayleighScattering as number[])[0] = 5.802e-6 + 1e-18;
        },
        () => {
          (state.rayleighScattering as number[])[0] = 5.802e-6;
        },
      ],
      [
        'groundColor-in-place',
        () => {
          (state.groundColor as number[])[2] = 0.400001;
        },
        () => {
          (state.groundColor as number[])[2] = 0.4;
        },
      ],
      [
        'prefix-digit-collision',
        () => {
          state.multipleScattering = 10;
        },
        () => {
          state.multipleScattering = 1;
        },
      ],
      [
        'primary-dir-in-place',
        () => {
          const dir = frame.lights[0]?.direction as number[];
          dir[1] = -0.70001;
        },
        () => {
          const dir = frame.lights[0]?.direction as number[];
          dir[1] = -0.7;
        },
      ],
      [
        'primary-color-in-place',
        () => {
          const color = frame.lights[0]?.color as number[];
          color[0] = 0.99;
        },
        () => {
          const color = frame.lights[0]?.color as number[];
          color[0] = 1;
        },
      ],
      [
        'secondary-dir-in-place',
        () => {
          const dir = frame.lights[1]?.direction as number[];
          dir[2] = 0.81;
        },
        () => {
          const dir = frame.lights[1]?.direction as number[];
          dir[2] = 0.8;
        },
      ],
      [
        'secondary-color-in-place',
        () => {
          const color = frame.lights[1]?.color as number[];
          color[1] = 0.51;
        },
        () => {
          const color = frame.lights[1]?.color as number[];
          color[1] = 0.5;
        },
      ],
      [
        'secondary-intensity-zero',
        () => {
          (frame.lights[1] as { intensity: number }).intensity = 0;
        },
        () => {
          (frame.lights[1] as { intensity: number }).intensity = 0.6;
        },
      ],
      [
        'secondary-removed',
        () => {
          frame.lights.pop();
        },
        () => {
          frame.lights.push({
            id: 2,
            kind: 'directional',
            atmosphereSunLightIndex: 1,
            direction: [0.2, -0.5, 0.8],
            color: [0.4, 0.5, 0.8],
            intensity: 0.6,
            castShadow: false,
          });
        },
      ],
      [
        'explicit-sun-dir-differs',
        () => {
          state.explicitSunDir = [0.4, 0.7, 0.500001];
        },
        () => {
          state.explicitSunDir = undefined;
        },
      ],
      [
        'camera-pos-and-pvt-same-altitude',
        () => {
          frame.camera.position[1] += 10;
          const pvt = frame.camera.preViewTranslation;
          if (pvt) pvt[1] += 10;
        },
        () => {
          frame.camera.position[1] -= 10;
          const pvt = frame.camera.preViewTranslation;
          if (pvt) pvt[1] -= 10;
        },
      ],
      [
        'pvt-undefined-vs-zero',
        () => {
          frame.camera.preViewTranslation = undefined;
        },
        () => {
          frame.camera.preViewTranslation = [0, 0, 0];
        },
      ],
      [
        'vp-in-place-1ulp',
        () => {
          frame.camera.viewProj[12] = Math.fround((frame.camera.viewProj[12] ?? 0) + 1e-6);
        },
        () => {
          frame.camera.viewProj[12] = 0;
        },
      ],
      [
        'unjittered-vp-override-identical',
        () => {
          frame.camera.unjitteredViewProj = new Float32Array(frame.camera.viewProj);
        },
        () => {
          frame.camera.unjitteredViewProj = undefined;
        },
      ],
      [
        'unjittered-vp-override-differs',
        () => {
          const vp = new Float32Array(frame.camera.viewProj);
          vp[0] = 1.2;
          frame.camera.unjitteredViewProj = vp;
        },
        () => {
          frame.camera.unjitteredViewProj = undefined;
        },
      ],
      [
        'capture-pos-in-place',
        () => {
          (state.capture.position as number[])[1] = 1.001;
        },
        () => {
          (state.capture.position as number[])[1] = 1;
        },
      ],
      [
        'aerial-quality',
        () => {
          state.aerialPerspectiveQuality = 'fast';
        },
        () => {
          state.aerialPerspectiveQuality = 'rgb';
        },
      ],
      [
        'fast-aerial-depth',
        () => {
          state.fastAerialDepth = 4;
        },
        () => {
          state.fastAerialDepth = 16;
        },
      ],
      [
        'neg-zero-matches-pos-zero',
        () => {
          const pvt = frame.camera.preViewTranslation;
          if (pvt) pvt[0] = -0;
        },
        () => {
          const pvt = frame.camera.preViewTranslation;
          if (pvt) pvt[0] = 0;
        },
      ],
      [
        'sample-count-max',
        () => {
          state.sampleCountMaxPerSlice = 4;
        },
        () => {
          state.sampleCountMaxPerSlice = 2;
        },
      ],
    ];

    for (const [label, apply, revert] of mutations) {
      apply();
      assertMatchesLegacy(label);
      revert();
      assertMatchesLegacy(`${label}:reverted`);
    }

    // NaN, Infinity, -Infinity round-trip exactly.
    state.mieAnisotropy = Number.NaN;
    state.exposureScale = Number.POSITIVE_INFINITY;
    rebuildAndCheck('nan-pos-inf');
    assertMatchesLegacy('nan-pos-inf');
    state.exposureScale = Number.NEGATIVE_INFINITY;
    assertMatchesLegacy('neg-inf');
    state.mieAnisotropy = 0.8;
    assertMatchesLegacy('nan-to-finite');
    state.exposureScale = 1;
    rebuildAndCheck('finite-restored');

    // Non-standard runtime shapes (non-16 vp, non-3 tuple, custom/pipe quality string, undefined element).
    frame.camera.viewProj = new Float32Array([1, 2, 3]);
    (state as { aerialPerspectiveQuality: string }).aerialPerspectiveQuality = 'a|b';
    (state as { groundColor: readonly number[] }).groundColor = [0.4, undefined as never, 0.2];
    (frame.lights[0] as { direction: readonly number[] }).direction = [-0.4, -0.7];
    rebuildAndCheck('non-standard');
    assertMatchesLegacy('non-standard');
    frame.camera.viewProj[1] = 2.5;
    assertMatchesLegacy('non-standard-mutated');
    frame.camera.viewProj = makeVp(0);
    state.aerialPerspectiveQuality = 'rgb';
    state.groundColor = [0.4, 0.4, 0.4];
    (frame.lights[0] as { direction: readonly number[] }).direction = [-0.4, -0.7, -0.5];
    rebuildAndCheck('standard-restored');
    assertMatchesLegacy('standard-restored');
  });

  it('distinguishes undefined vs zero secondary light fields', () => {
    const state = makeMutableState();
    const frame = makeFrame();
    const scratch: [number, number, number] = [0.45, 0.65, 0.6];
    const primary = frame.lights[0];
    if (primary === undefined) throw new Error('expected primary light');
    frame.lights = [primary];
    const sig = buildAtmosphereSunDirSig(frame, state, scratch);
    expect(matchesAtmosphereSunDirSig(sig, frame, state, scratch)).toBe(true);

    frame.lights.push({
      id: 2,
      kind: 'directional',
      atmosphereSunLightIndex: 1,
      direction: undefined,
      color: [0, 0, 0],
      intensity: 0,
      castShadow: false,
    });
    expect(matchesAtmosphereSunDirSig(sig, frame, state, scratch)).toBe(false);
  });

  it('matches legacy sun selection across explicit, no-light, multi-light, unresolved, and changing cases without escaping scratch', () => {
    const state = makeMutableState();
    const scratch: [number, number, number] = [9, 9, 9];
    const checkCase = (
      label: string,
      frame: KernelStandardPipelineFrame,
      expectedSig?: string,
    ): string => {
      const legacy = legacySunDirSig(frame, state);
      const built = buildAtmosphereSunDirSig(frame, state, scratch);
      expect(built, `${label}:build`).toBe(legacy);
      if (expectedSig !== undefined) {
        expect(
          matchesAtmosphereSunDirSig(expectedSig, frame, state, scratch),
          `${label}:prev`,
        ).toBe(legacy === expectedSig);
      }
      // Overwrite scratch before matching to confirm callers never depend on stale scratch values.
      scratch[0] = -99;
      scratch[1] = -98;
      scratch[2] = -97;
      expect(matchesAtmosphereSunDirSig(built, frame, state, scratch), `${label}:self`).toBe(true);
      expect(
        matchesAtmosphereSunDirSig(built, frame, state, [99, 98, 97]),
        `${label}:alt-scratch`,
      ).toBe(true);
      return built;
    };

    // 1. No lights (undefined and empty) fall back to default direction and state color/intensity.
    const noLightsFrame = makeFrame();
    (noLightsFrame as { lights?: KernelStandardLightInput[] }).lights = undefined;
    const noLightsSig = checkCase('lights-undefined', noLightsFrame);
    noLightsFrame.lights = [];
    expect(checkCase('lights-empty', noLightsFrame, noLightsSig)).toBe(noLightsSig);

    // 2. Explicit sun direction (standard and non-length-3) overrides light direction.
    state.explicitSunDir = [0.3, 0.8, 0.5];
    const explicitNoLightSig = checkCase('explicit-no-light', noLightsFrame, noLightsSig);
    expect(explicitNoLightSig).not.toBe(noLightsSig);
    state.explicitSunDir = [0.3, 0.8] as unknown as readonly [number, number, number];
    const explicitShortSig = checkCase('explicit-short', noLightsFrame, explicitNoLightSig);
    expect(explicitShortSig).not.toBe(explicitNoLightSig);
    (state.explicitSunDir as number[])[0] = 0.25;
    const explicitShortMutatedSig = checkCase(
      'explicit-short-mutated',
      noLightsFrame,
      explicitShortSig,
    );
    expect(explicitShortMutatedSig).not.toBe(explicitShortSig);
    state.explicitSunDir = undefined;

    // 3. Unresolved lights (point light and NaN-intensity slot 0) fall back to defaults;
    // a resolved slot-0 directional light with missing direction keeps its color/intensity.
    const unresolvedFrame = makeFrame();
    unresolvedFrame.lights = [
      {
        id: 9,
        kind: 'point',
        atmosphereSunLightIndex: 0,
        direction: [0, -1, 0],
        color: [5, 0, 0],
        intensity: 99,
        castShadow: true,
      } as unknown as KernelStandardLightInput,
      {
        id: 10,
        kind: 'directional',
        atmosphereSunLightIndex: 0,
        direction: undefined,
        color: [1, 0, 0],
        intensity: Number.NaN,
        castShadow: false,
      } as unknown as KernelStandardLightInput,
    ];
    const unresolvedSig = checkCase('unresolved-slot0', unresolvedFrame, noLightsSig);
    expect(unresolvedSig).toBe(noLightsSig);

    const noDirFrame = makeFrame();
    noDirFrame.lights = [
      {
        id: 10,
        kind: 'directional',
        atmosphereSunLightIndex: 0,
        direction: undefined,
        color: [0.8, 0.7, 0.6],
        intensity: 2.5,
        castShadow: false,
      } as unknown as KernelStandardLightInput,
    ];
    const noDirSig = checkCase('missing-direction-slot0', noDirFrame, unresolvedSig);
    expect(noDirSig).not.toBe(unresolvedSig);
    expect(noDirSig).toContain('|0.45,0.65,0.6|0.8,0.7,0.6|2.5|');

    // 4. Ordinary directional lights without atmosphereSunLightIndex prefer castShadow.
    const ordinaryFrame = makeFrame();
    ordinaryFrame.lights = [
      {
        id: 11,
        kind: 'directional',
        direction: [0, -1, 0],
        color: [0.5, 0.5, 0.5],
        intensity: 2,
        castShadow: false,
      },
      {
        id: 12,
        kind: 'directional',
        direction: [-0.2, -0.9, -0.3],
        color: [0.9, 0.8, 0.7],
        intensity: 1.5,
        castShadow: true,
      },
    ];
    const ordinarySig = checkCase('ordinary-shadow-wins', ordinaryFrame, unresolvedSig);
    expect(ordinarySig).not.toBe(unresolvedSig);

    // 5. Multi-light slot 0 and slot 1 select highest luminance; in-place intensity change flips winner.
    const multiFrame = makeFrame();
    multiFrame.lights = [
      {
        id: 1,
        kind: 'directional',
        atmosphereSunLightIndex: 0,
        direction: [-0.4, -0.7, -0.5],
        color: [1, 1, 1],
        intensity: 2,
        castShadow: false,
      },
      {
        id: 2,
        kind: 'directional',
        atmosphereSunLightIndex: 0,
        direction: [0.3, -0.8, 0.5],
        color: [0.9, 0.95, 1],
        intensity: 5,
        castShadow: false,
      },
      {
        id: 3,
        kind: 'directional',
        atmosphereSunLightIndex: 1,
        direction: [0.1, -0.6, 0.8],
        color: [0.4, 0.5, 0.9],
        intensity: 0.4,
        castShadow: false,
      },
      {
        id: 4,
        kind: 'directional',
        atmosphereSunLightIndex: 1,
        direction: [-0.6, -0.5, 0.6],
        color: [0.6, 0.6, 0.8],
        intensity: 1.2,
        castShadow: false,
      },
    ];
    const multiSig1 = checkCase('multi-initial', multiFrame, ordinarySig);
    (multiFrame.lights[0] as { intensity: number }).intensity = 8;
    const multiSig2 = checkCase('multi-primary-flipped', multiFrame, multiSig1);
    expect(multiSig2).not.toBe(multiSig1);
    (multiFrame.lights[2] as { intensity: number }).intensity = 2;
    const multiSig3 = checkCase('multi-secondary-flipped', multiFrame, multiSig2);
    expect(multiSig3).not.toBe(multiSig2);

    // 6. Explicit direction + color/intensity overrides coexist with secondary light selection.
    state.explicitSunDir = [0.5, 0.5, 0.7];
    state.explicitSunColor = [1, 0.9, 0.8];
    state.explicitSunIntensity = 4.2;
    const explicitMultiSig = checkCase('multi-with-explicit', multiFrame, multiSig3);
    expect(explicitMultiSig).not.toBe(multiSig3);
    state.explicitSunDir = undefined;
    state.explicitSunColor = undefined;
    state.explicitSunIntensity = undefined;
    expect(checkCase('multi-reverted', multiFrame, explicitMultiSig)).toBe(multiSig3);
  });
});

interface RecordedPass {
  readonly name: string;
  readonly when?: (frame: KernelStandardPipelineFrame) => boolean;
  readonly prepare?: (frame: KernelStandardPipelineFrame, res: unknown) => void;
}

function makeStubAssets(): KernelAssetApi & Partial<KernelOwnedAssetApi> {
  let nextTex = 10;
  let nextBuf = 100;
  let nextProg = 1000;
  return {
    createTexture: () => ok(nextTex++ as TextureId),
    destroyTexture: () => {},
    createBuffer: () => ok(nextBuf++ as never),
    destroyBuffer: () => {},
    registerShaderProgram: () => ok(nextProg++ as ShaderProgramId),
    destroyShaderProgram: () => {},
  } as unknown as KernelAssetApi & Partial<KernelOwnedAssetApi>;
}

function makeMockResources(shouldThrow?: () => boolean) {
  const b = {
    bindUniformSlice: () => b,
    bindTexture: () => b,
    bindTextureView: () => b,
    bindSampler: () => b,
    bindBuffer: () => b,
    finish: () => {
      if (shouldThrow?.()) throw new Error('simulated prepare failure');
      return 1;
    },
  };
  return {
    writeUniform: () => ({ offset: 0, length: 64 }),
    beginBindingSet: () => b,
    bindTexture: () => b,
  };
}

function installFeaturePasses(
  atmo: ReturnType<typeof createAtmosphereSkyKernelFeature> extends { ok: true; value: infer T }
    ? T
    : never,
  includeIbl: boolean,
) {
  const passes: RecordedPass[] = [];
  let nextHandle = 1;
  const builder = {
    importTexture: () => ok(nextHandle++ as unknown as KernelGraphTextureHandle),
    createTexture: () => ok(nextHandle++ as unknown as KernelGraphTextureHandle),
    importBuffer: () => ok(nextHandle++ as never),
    view: (h: KernelGraphTextureHandle) => h,
    addRasterPass: (name: string, desc: Omit<RecordedPass, 'name'>) => {
      passes.push({ name, ...desc });
      return ok(undefined);
    },
    addComputePass: (name: string, desc: Omit<RecordedPass, 'name'>) => {
      passes.push({ name, ...desc });
      return ok(undefined);
    },
    addMipGenPass: (name: string) => {
      passes.push({ name });
      return ok(undefined);
    },
  } as unknown as KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;
  const targets = {
    sceneColor: 1 as unknown as KernelGraphTextureHandle,
    sceneDepth: 2 as unknown as KernelGraphTextureHandle,
    extras: {},
    setExtra(k: string, v: unknown) {
      (this.extras as Record<string, unknown>)[k] = v;
    },
  } as unknown as KernelPipelineTargets;
  atmo.feature.install(builder, targets).unwrap();
  if (includeIbl) {
    atmo.syncIbl?.(true, 'sky-sig', false);
    atmo.iblFeature?.install(builder, targets).unwrap();
  }
  return passes;
}

it('keeps a ground-level fast sky in world space while the camera and aerial volume move', () => {
  const state = createInitialAtmosphereState({
    aerialPerspectiveQuality: 'fast',
    fastAerialDepth: 4,
  });
  const frame = makeFrame();
  const scratch: [number, number, number] = [0, 0, 0];
  const sky = buildAtmosphereSkyViewSig(frame, state, scratch);
  const aerial = buildAtmosphereAerialSig(frame, state, scratch);
  const matches = () => matchesAtmosphereSkyViewSig(sky, frame, state, scratch);
  frame.camera.position = [8, 3, -14];
  frame.camera.viewProj[12] = 4;
  frame.camera.viewProj[3] = 1;
  frame.camera.viewProj[11] = 0;
  expect(matches()).toBe(true);
  expect(matchesAtmosphereAerialSig(aerial, frame, state, scratch)).toBe(false);
  const view = new Float32Array(TABLE_UNIFORM_FLOATS);
  const pack = (capture = false) =>
    packAtmosphereViewUniform(view, frame, state, new Float32Array(16), scratch, capture);
  pack();
  expect(view[367]).toBe(1);
  expect(view[3]).toBe(1);
  pack(true);
  expect(view[366]).toBe(1);
  frame.camera.position = [108, 103, 86];
  frame.camera.preViewTranslation = [100, 100, 100];
  expect(matches()).toBe(true);
  frame.camera.position[1] = 115;
  expect(matches()).toBe(false);
  frame.camera.position = [2000, 103, 100];
  expect(matches()).toBe(false);
  frame.camera.position = [108, 103, 86];
  frame.camera.viewProj[3] = 0;
  frame.camera.viewProj[15] = 1;
  expect(matches()).toBe(false);
  pack();
  expect(view[367]).toBe(0);
  frame.camera.viewProj = makeVp();
  expect(matches()).toBe(true);
  state.skyViewSampleCountMax += 1;
  expect(matches()).toBe(false);
  state.skyViewSampleCountMax -= 1;
  state.aerialPerspectiveQuality = 'rgb';
  pack();
  expect(view[367]).toBe(0);
  expect(matches()).toBe(false);
});

describe('createAtmosphereSkyKernelFeature invalidation, retry, exception, and multi-view semantics', () => {
  it.each([
    false,
    true,
  ])('handles cold, pending, discard/retry, exception/retry, steady, rotation, in-place edits, and dispose (supportsCompute=%s)', (supportsCompute) => {
    const atmo = createAtmosphereSkyKernelFeature(makeStubAssets(), {
      supportsCompute,
      aerialPerspectiveQuality: 'fast',
      fastAerialDepth: 4,
    }).unwrap();
    try {
      const passes = installFeaturePasses(atmo, true);
      let failPrepare = false;
      const res = makeMockResources(() => failPrepare);
      const frame = makeFrame();

      const evalPasses = (runPrepare: boolean): string[] => {
        const ran: string[] = [];
        for (const p of passes) {
          if (p.when?.(frame)) {
            ran.push(p.name);
            if (runPrepare) p.prepare?.(frame, res);
          }
        }
        return ran;
      };

      const suffix = supportsCompute ? '' : '-fragment';
      const transName = `atmosphere-transmittance${suffix}`;
      const msName = `atmosphere-multiple-scattering${suffix}`;
      const distName = `atmosphere-distant-sky-light${suffix}`;
      const svName = `atmosphere-sky-view${suffix}`;
      const aerialName = supportsCompute
        ? 'atmosphere-aerial-perspective-fast'
        : 'atmosphere-packed-aerial-fast-fragment';
      const pmName = 'atmosphere-packed-medium-fragment';

      // Cold frame prepares all active LUT passes.
      const cold = evalPasses(true);
      expect(cold).toContain(transName);
      expect(cold).toContain(msName);
      expect(cold).toContain(distName);
      expect(cold).toContain(svName);
      expect(cold).toContain(aerialName);
      if (!supportsCompute) expect(cold).toContain(pmName);

      // While pending (neither submitted nor discarded), base LUTs deduplicate; aerial still checks cached only.
      const inFlight = evalPasses(false);
      expect(inFlight).not.toContain(transName);
      expect(inFlight).not.toContain(msName);
      expect(inFlight).not.toContain(distName);
      expect(inFlight).not.toContain(svName);
      if (!supportsCompute) expect(inFlight).not.toContain(pmName);
      expect(inFlight).toContain(aerialName);

      // Discard restores retry for all pending passes. Re-sync IBL before retrying capture.
      atmo.feature.onFrameDiscarded?.();
      atmo.iblFeature?.onFrameDiscarded?.();
      atmo.syncIbl?.(true, 'sky-sig', false);
      const retried = evalPasses(true);
      expect(retried).toContain(transName);
      expect(retried).toContain(msName);
      expect(retried).toContain(distName);
      expect(retried).toContain(svName);
      expect(retried).toContain(aerialName);

      // Commit makes zero-change steady frame skip every LUT and IBL pass.
      atmo.feature.onFrameSubmitted?.();
      atmo.iblFeature?.onFrameSubmitted?.();
      expect(evalPasses(true)).toEqual([]);

      // The fast sky is independent of FOV. Only aerial volume preparation retries.
      frame.camera.viewProj[0] = 1.25;
      failPrepare = true;
      expect(() => evalPasses(true)).toThrow('simulated prepare failure');
      failPrepare = false;
      atmo.feature.onFrameDiscarded?.();
      const afterException = evalPasses(true);
      expect(afterException).not.toContain(transName);
      expect(afterException).not.toContain(msName);
      expect(afterException).not.toContain(distName);
      if (!supportsCompute) expect(afterException).not.toContain(pmName);
      expect(afterException).not.toContain(svName);
      expect(afterException).toContain(aerialName);
      atmo.feature.onFrameSubmitted?.();
      atmo.iblFeature?.onFrameSubmitted?.();

      // In-place camera translation (same altitude) invalidates aerial only.
      frame.camera.position[0] += 5;
      const translated = evalPasses(true);
      expect(translated).not.toContain(transName);
      expect(translated).not.toContain(msName);
      expect(translated).not.toContain(distName);
      expect(translated).not.toContain(svName);
      expect(translated).toContain(aerialName);
      atmo.feature.onFrameSubmitted?.();

      // In-place primary sun direction edit invalidates distant, sky-view, aerial, and packed medium.
      const primaryDir = frame.lights[0]?.direction as number[];
      primaryDir[0] = -0.2;
      const sunEdited = evalPasses(true);
      expect(sunEdited).not.toContain(transName);
      expect(sunEdited).not.toContain(msName);
      expect(sunEdited).toContain(distName);
      expect(sunEdited).toContain(svName);
      expect(sunEdited).toContain(aerialName);
      if (!supportsCompute) expect(sunEdited).toContain(pmName);
      atmo.feature.onFrameSubmitted?.();

      // setCloudShadowSource invalidates cached sky-view without touching transmittance/ms/distant.
      atmo.setCloudShadowSource(undefined);
      const afterCloud = evalPasses(true);
      expect(afterCloud).not.toContain(transName);
      expect(afterCloud).not.toContain(msName);
      expect(afterCloud).not.toContain(distName);
      expect(afterCloud).toContain(svName);
      atmo.feature.onFrameSubmitted?.();

      // dispose clears all signatures so a subsequent evaluation treats everything as cold again.
      atmo.dispose();
      const afterDispose = evalPasses(false);
      expect(afterDispose).toContain(transName);
      expect(afterDispose).toContain(msName);
      expect(afterDispose).toContain(distName);
      expect(afterDispose).toContain(svName);
      expect(afterDispose).toContain(aerialName);
    } finally {
      atmo.dispose();
    }
  });

  it('isolates independent feature instances and avoids cross-frame caching across alternating views', () => {
    const viewA = createAtmosphereSkyKernelFeature(makeStubAssets(), {
      supportsCompute: false,
      aerialPerspectiveQuality: 'fast',
      fastAerialDepth: 4,
    }).unwrap();
    const viewB = createAtmosphereSkyKernelFeature(makeStubAssets(), {
      supportsCompute: false,
      aerialPerspectiveQuality: 'fast',
      fastAerialDepth: 4,
    }).unwrap();
    try {
      const passesA = installFeaturePasses(viewA, true);
      const passesB = installFeaturePasses(viewB, true);
      const res = makeMockResources();
      const frameA = makeFrame();
      const frameB = makeFrame();
      frameB.camera.viewProj = makeVp(0.4);
      // Use two distinct effective heights, above and below the observer floor.
      frameB.camera.position = [12, 14, -8];

      const evalAll = (passes: RecordedPass[], frame: KernelStandardPipelineFrame) => {
        const ran: string[] = [];
        for (const p of passes) {
          if (p.when?.(frame)) {
            ran.push(p.name);
            p.prepare?.(frame, res);
          }
        }
        return ran;
      };

      evalAll(passesA, frameA);
      viewA.feature.onFrameSubmitted?.();
      viewA.iblFeature?.onFrameSubmitted?.();
      expect(evalAll(passesA, frameA)).toEqual([]);

      const coldB = evalAll(passesB, frameB);
      expect(coldB).toContain('atmosphere-transmittance-fragment');
      expect(coldB).toContain('atmosphere-sky-view-fragment');
      viewB.feature.onFrameSubmitted?.();
      viewB.iblFeature?.onFrameSubmitted?.();
      expect(evalAll(passesB, frameB)).toEqual([]);

      viewA.dispose();
      expect(evalAll(passesB, frameB)).toEqual([]);

      const backToA = evalAll(passesB, frameA);
      expect(backToA).not.toContain('atmosphere-transmittance-fragment');
      expect(backToA).not.toContain('atmosphere-multiple-scattering-fragment');
      expect(backToA).not.toContain('atmosphere-distant-sky-light-fragment');
      expect(backToA).toContain('atmosphere-sky-view-fragment');
      expect(backToA).toContain('atmosphere-packed-aerial-fast-fragment');
      viewB.feature.onFrameSubmitted?.();

      const backToB = evalAll(passesB, frameB);
      expect(backToB).toContain('atmosphere-sky-view-fragment');
      expect(backToB).toContain('atmosphere-packed-aerial-fast-fragment');
      viewB.feature.onFrameSubmitted?.();
    } finally {
      viewA.dispose();
      viewB.dispose();
    }
  });
});
