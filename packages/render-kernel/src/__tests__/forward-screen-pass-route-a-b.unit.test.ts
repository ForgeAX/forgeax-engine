import { describe, expect, it, vi } from 'vitest';
import type { KernelAssetApi, KernelShaderProgramDesc, KernelTextureDesc } from '../contract.js';
import { TEXTURE_FORMAT_RGBA32_FLOAT, TEXTURE_FORMAT_RGBA32_UINT } from '../dynamic-texture.js';
import { ok } from '../errors.js';
import { compileKernelRenderPipeline } from '../graph/builder.js';
import type {
  KernelGraphTextureHandle,
  KernelRenderPipeline,
  MutableKernelPipelineTargets,
} from '../graph/types.js';
import type { BufferId, SamplerId, ShaderProgramId, TextureId } from '../handles.js';
import {
  CAPSULE_SHADOW_MAX_FRAME_CAPSULES,
  CAPSULE_SHADOW_TEXTURE_WIDTH,
  CAPSULE_SHADOW_TILE_COUNT_BITS,
  CAPSULE_SHADOW_WORLD_STRIDE,
  CapsuleShadowTileBinner,
  computeCapsuleShadowTextureExtent,
  computeCapsuleShadowTileTextureExtent,
  createCapsuleShadowKernelFeature,
  packCapsuleShadowRouteBTextures,
} from '../pipeline/features/capsule-shadow-feature.js';
import {
  createProjectedDecalKernelFeature,
  PROJECTED_DECAL_COLOR_FORMAT,
  PROJECTED_DECAL_NORMAL_FORMAT,
  PROJECTED_DECAL_ROUGHNESS_FORMAT,
  WGSL_DECAL_PROJECT_DEFERRED_COMPACT,
  WGSL_DECAL_PROJECT_DEFERRED_FULL,
  WGSL_DECAL_PROJECT_DEPTH,
} from '../pipeline/features/projected-decal-feature.js';
import {
  addForwardScreenData,
  computeForwardScreenDataAtlasExtent,
  createForwardScreenDataShaders,
  FORWARD_CONTACT_FRAME_UBO_FLOATS,
  FORWARD_CONTACT_SHADOW_FORMAT,
  FORWARD_CONTACT_SHADOW_PASS,
  FORWARD_CONTACT_VIEW_UBO_FLOATS,
  FORWARD_SCREEN_COMPOSE_PASS,
  FORWARD_SCREEN_COMPOSE_UBO_WORDS,
  FORWARD_SCREEN_DATA_EXTRA_KEY,
  FORWARD_SCREEN_DATA_FORMAT,
  FORWARD_SCREEN_DATA_TARGET,
  FORWARD_SCREEN_NEUTRAL_FORMAT,
  FORWARD_SCREEN_NEUTRAL_PASS,
  FORWARD_SCREEN_SURFACE_EXTRA_KEY,
  hasForwardScreenDataDemand,
  linearizeReverseZDepth,
  packForwardContactFrameUniform,
  packForwardContactViewUniform,
  packForwardScreenComposeParams,
  WGSL_FORWARD_CONTACT_SHADOW,
  WGSL_FORWARD_SCREEN_COMPOSE,
  WGSL_FORWARD_SCREEN_DATA_BASEPASS_HELPERS,
} from '../pipeline/forward-screen-data.js';
import {
  addForwardDirectionalShadowRouteAPass,
  computeForwardShadowFarDepth,
  computeReverseZClipDepth,
  createForwardDirectionalShadowRouteAShaders,
  FORWARD_DIRECTIONAL_SHADOW_PASS,
  FORWARD_SHADOW_AO_SOURCE,
  type ForwardShadowAdmissionInput,
  hasOtherForwardScreenInput,
  inspectForwardShadow,
  packScreenToShadowUbo,
  planForwardPunctualShadows,
  resolveForwardShadowAdmission,
  SCREEN_TO_SHADOW_UBO_BYTES,
  SCREEN_TO_SHADOW_UBO_FLOATS,
  ScreenToShadowPacker,
  selectDirectionalDepthCompare,
  selectDirectionalWriteMask,
  selectPunctualCullMode,
  selectPunctualDepthCompare,
  selectPunctualWriteMask,
  shadowViewFade,
  WGSL_FORWARD_DIRECTIONAL_SHADOW_ROUTE_A,
  WGSL_FORWARD_SCREEN_SHADOW_RECEIVER,
  WGSL_FORWARD_SHADOW_PROJECTION,
} from '../pipeline/forward-screen-shadow.js';
import { kernelMat4LookAt, kernelMat4Multiply, kernelMat4Perspective } from '../pipeline/math.js';
import type { KernelStandardCameraInput, KernelStandardPipelineFrame } from '../pipeline/types.js';

function createMockAssets() {
  let nextId = 1;
  const registeredShaders: KernelShaderProgramDesc[] = [];
  const createdTextures: KernelTextureDesc[] = [];
  const writtenTextureRegions: {
    readonly id: TextureId;
    readonly width: number;
    readonly height: number;
  }[] = [];
  const destroyedTextures: TextureId[] = [];
  const destroyedShaders: ShaderProgramId[] = [];
  const destroyedBuffers: BufferId[] = [];

  const assets: KernelAssetApi = {
    createMesh: vi.fn(() => ok(nextId++ as never)),
    destroyMesh: vi.fn(() => ok(undefined)),
    createTexture: vi.fn((desc: KernelTextureDesc) => {
      createdTextures.push(desc);
      return ok((desc.updateTextureId ?? (nextId++ as TextureId)) as TextureId);
    }),
    destroyTexture: vi.fn((id: TextureId) => {
      destroyedTextures.push(id);
      return ok(undefined);
    }),
    createDynamicTexture: vi.fn(() => ok(nextId++ as never)),
    uploadDynamicTexture: vi.fn(() => ok(false)),
    destroyDynamicTexture: vi.fn(() => ok(undefined)),
    createBuffer: vi.fn(() => ok(nextId++ as BufferId)),
    writeBuffer: vi.fn(() => ok(undefined)),
    destroyBuffer: vi.fn((id: BufferId) => {
      destroyedBuffers.push(id);
      return ok(undefined);
    }),
    createSampler: vi.fn(() => ok(nextId++ as SamplerId)),
    destroySampler: vi.fn(() => ok(undefined)),
    registerShaderProgram: vi.fn((desc: KernelShaderProgramDesc) => {
      registeredShaders.push(desc);
      return ok(nextId++ as ShaderProgramId);
    }),
    destroyShaderProgram: vi.fn((id: ShaderProgramId) => {
      destroyedShaders.push(id);
      return ok(undefined);
    }),
    createMaterial: vi.fn(() => ok(nextId++ as never)),
    destroyMaterial: vi.fn(() => ok(undefined)),
    writeTextureRegion: vi.fn((id, _data, _layout, _origin, size) => {
      writtenTextureRegions.push({ id, width: size.width, height: size.height });
      return ok(undefined);
    }),
  };

  return {
    assets,
    registeredShaders,
    createdTextures,
    writtenTextureRegions,
    destroyedTextures,
    destroyedShaders,
    destroyedBuffers,
  };
}

function makeReverseZPerspective(
  fovY: number,
  aspect: number,
  near: number,
  far: number,
): Float32Array {
  const m = new Float32Array(16);
  const f = 1 / Math.tan(fovY * 0.5);
  m[0] = f / aspect;
  m[5] = f;
  m[11] = -1;
  if (Number.isFinite(far)) {
    m[10] = near / (far - near);
    m[14] = (far * near) / (far - near);
  } else {
    // Infinite Reverse-Z perspective: p10 = 0, p14 = near.
    m[10] = 0;
    m[14] = near;
  }
  return m;
}

function makeTestCamera(
  eye: readonly [number, number, number] = [0, 2, 8],
  target: readonly [number, number, number] = [0, 0, 0],
): KernelStandardCameraInput {
  const view = new Float32Array(16);
  const proj = new Float32Array(16);
  const viewProj = new Float32Array(16);
  kernelMat4LookAt(eye, target, [0, 1, 0], view);
  kernelMat4Perspective(Math.PI / 3, 16 / 9, 0.1, 100, proj);
  kernelMat4Multiply(proj, view, viewProj);
  return {
    view,
    proj,
    viewProj,
    position: eye,
    near: 0.1,
    far: 100,
  };
}

function makeBaseAdmissionInput(
  overrides: Partial<ForwardShadowAdmissionInput> = {},
): ForwardShadowAdmissionInput {
  return {
    renderPath: 'forward',
    directOutput: false,
    forwardPrepass: true,
    width: 1280,
    height: 720,
    display: true,
    clearOnly: false,
    opaqueLane: 'forward',
    storageBuffer: true,
    sampleCount: 1,
    programAvailable: true,
    coverage: true,
    directionalShadow: true,
    pointCount: 0,
    spotCount: 0,
    ambientOcclusion: false,
    aoAvailable: true,
    ...overrides,
  };
}

function makeMutableTargets(
  sceneColor: KernelGraphTextureHandle,
  sceneDepth: KernelGraphTextureHandle,
  outputTarget: KernelGraphTextureHandle,
): MutableKernelPipelineTargets {
  const extras: Record<string, KernelGraphTextureHandle> = {};
  const extraBuffers = {};
  const extraBufferResolvers = {};
  const targets: MutableKernelPipelineTargets = {
    sceneColor,
    sceneDepth,
    currentColor: sceneColor,
    outputTarget,
    extras,
    extraBuffers,
    extraBufferResolvers,
    setCurrentColor(next) {
      targets.currentColor = next;
    },
    setExtra(name, handle) {
      extras[name] = handle;
    },
    setExtraBuffer() {},
  };
  return targets;
}

function extractWgslFunction(wgsl: string, fnName: string): string {
  const marker = `fn ${fnName}(`;
  const start = wgsl.indexOf(marker);
  expect(start, `Missing WGSL function ${fnName}`).toBeGreaterThanOrEqual(0);
  const braceStart = wgsl.indexOf('{', start);
  let depth = 0;
  for (let i = braceStart; i < wgsl.length; i++) {
    if (wgsl[i] === '{') depth += 1;
    else if (wgsl[i] === '}') {
      depth -= 1;
      if (depth === 0) return wgsl.slice(start, i + 1);
    }
  }
  return wgsl.slice(start);
}

describe('Route A — Authoritative Forward Shadow Admission & Punctual Channel Packing', () => {
  it('admits directional-only (r8unorm), directional+AO (rgba8unorm), and inlineSsr without disqualification', () => {
    const dirOnly = resolveForwardShadowAdmission(makeBaseAdmissionInput());
    expect(dirOnly).toMatchObject({ mode: 'screen', format: 'r8unorm', width: 1280, height: 720 });

    const dirContact = resolveForwardShadowAdmission(
      makeBaseAdmissionInput({ forwardContactShadows: true }),
    );
    expect(dirContact).toMatchObject({ mode: 'screen', format: 'r8unorm', contact: true });

    const dirWithAo = resolveForwardShadowAdmission(
      makeBaseAdmissionInput({ ambientOcclusion: true, aoAvailable: true }),
    );
    expect(dirWithAo).toMatchObject({
      mode: 'screen',
      format: 'rgba8unorm',
      ambientOcclusion: true,
    });

    // Inline Forward SSR + AO must both stay admitted on Route A (AO fuses into channel A).
    const dirWithInlineSsrAndAo = resolveForwardShadowAdmission(
      makeBaseAdmissionInput({
        ambientOcclusion: true,
        aoAvailable: true,
        inlineSsr: true,
        deferredSsrAdmitted: false,
      }),
    );
    expect(dirWithInlineSsrAndAo).toMatchObject({
      mode: 'screen',
      format: 'rgba8unorm',
      ambientOcclusion: true,
    });
  });

  it('returns CAP-P1-8 capability fallback when AO is active but aoAvailable is false', () => {
    const res = resolveForwardShadowAdmission(
      makeBaseAdmissionInput({ ambientOcclusion: true, aoAvailable: false }),
    );
    expect(res).toEqual({ mode: 'raw', reason: 'capability' });
  });

  it('disqualifies Route B inputs and all incompatible coverage/shadow-family/view inputs with exact reasons', () => {
    expect(resolveForwardShadowAdmission(makeBaseAdmissionInput({ directOutput: true }))).toEqual({
      mode: 'raw',
      reason: 'forward-direct-output',
    });
    expect(
      resolveForwardShadowAdmission(makeBaseAdmissionInput({ forwardPrepass: false })),
    ).toEqual({ mode: 'raw', reason: 'forward-prepass-disabled' });
    expect(
      resolveForwardShadowAdmission(makeBaseAdmissionInput({ directionalShadow: false })),
    ).toEqual({ mode: 'raw', reason: 'no-shadow-lights' });
    expect(
      resolveForwardShadowAdmission(makeBaseAdmissionInput({ renderPath: 'deferred' })),
    ).toEqual({ mode: 'raw', reason: 'view' });
    expect(
      resolveForwardShadowAdmission(
        makeBaseAdmissionInput({ sampleCount: 4, resolvedDepthReady: false }),
      ),
    ).toEqual({ mode: 'raw', reason: 'capability' });

    // Coverage disqualifiers
    for (const patch of [
      { coverage: false },
      { materialSceneDepth: true },
      { unfoggedOpaque: true },
      { water: true },
      { transmissionActiveCount: 1 },
    ] satisfies Partial<ForwardShadowAdmissionInput>[]) {
      expect(resolveForwardShadowAdmission(makeBaseAdmissionInput(patch))).toEqual({
        mode: 'raw',
        reason: 'coverage',
      });
    }

    // Shadow-family disqualifiers
    for (const patch of [
      { customShadowViewProjection: true },
      { shadowBiasMode: 1 },
      { hasTerrainReceivers: true },
    ] satisfies Partial<ForwardShadowAdmissionInput>[]) {
      expect(resolveForwardShadowAdmission(makeBaseAdmissionInput(patch))).toEqual({
        mode: 'raw',
        reason: 'shadow-family',
      });
    }

    // Route-B / screen-inputs disqualifiers (inlineSsr is NOT in this list!)
    expect(hasOtherForwardScreenInput({ forwardCapsuleShadows: true })).toBe(true);
    expect(hasOtherForwardScreenInput({ projectedDecalCount: 2 })).toBe(true);
    expect(hasOtherForwardScreenInput({ deferredSsrAdmitted: true })).toBe(true);
    expect(hasOtherForwardScreenInput({ sceneDataBindingCount: 1 })).toBe(true);
    expect(hasOtherForwardScreenInput({})).toBe(false);

    for (const patch of [
      { forwardCapsuleShadows: true },
      { projectedDecalCount: 1 },
      { deferredSsrAdmitted: true },
      { sceneDataBindingCount: 1 },
    ] satisfies Partial<ForwardShadowAdmissionInput>[]) {
      expect(resolveForwardShadowAdmission(makeBaseAdmissionInput(patch))).toEqual({
        mode: 'raw',
        reason: 'screen-inputs',
      });
    }
  });

  it('enforces channel budget 4 - Number(directional) - Number(ao), packs disjoint punctuals, and reports channel-overflow', () => {
    const camera = makeTestCamera([0, 2, 12], [0, 0, 0]);
    const overlappingLights = [
      {
        id: 1,
        kind: 'point' as const,
        position: [0, 0, 0] as const,
        range: 4,
        intensity: 1,
        castShadow: true,
      },
      {
        id: 2,
        kind: 'point' as const,
        position: [1, 0, 0] as const,
        range: 4,
        intensity: 1,
        castShadow: true,
      },
      {
        id: 3,
        kind: 'point' as const,
        position: [-1, 0, 0] as const,
        range: 4,
        intensity: 1,
        castShadow: true,
      },
    ];
    const pointShadows = [
      { lightIndex: 0, baseSlot: 4, layer: 0 },
      { lightIndex: 1, baseSlot: 10, layer: 1 },
      { lightIndex: 2, baseSlot: 16, layer: 2 },
    ];

    // Directional + AO leaves only 2 channels (G=1, B=2) -> 3 overlapping lights overflow!
    const overflowPlan = planForwardPunctualShadows({
      lights: overlappingLights,
      camera,
      width: 640,
      height: 360,
      directional: true,
      ambientOcclusion: true,
      viewFade: false,
      spotShadowSlots: [],
      spotVps: [],
      pointShadows,
    });
    expect(overflowPlan).toEqual({ kind: 'raw', reason: 'channel-overflow' });
    expect(
      resolveForwardShadowAdmission(
        makeBaseAdmissionInput({
          ambientOcclusion: true,
          pointCount: 3,
          punctualPlan: overflowPlan,
        }),
      ),
    ).toEqual({ mode: 'raw', reason: 'channel-overflow' });

    // Without AO, directional leaves 3 channels (G=1, B=2, A=3) -> 3 overlapping lights succeed!
    const threeChanPlan = planForwardPunctualShadows({
      lights: overlappingLights,
      camera,
      width: 640,
      height: 360,
      directional: true,
      ambientOcclusion: false,
      viewFade: false,
      spotShadowSlots: [],
      spotVps: [],
      pointShadows,
    });
    expect(threeChanPlan.kind).toBe('projected');
    if (threeChanPlan.kind === 'projected') {
      expect(threeChanPlan.channelCount).toBe(3);
      expect(threeChanPlan.lights.map((l) => l.channel)).toEqual([1, 2, 3]);
      expect(threeChanPlan.lights.map((l) => l.pointAtlasLayer)).toEqual([0, 1, 2]);
    }

    // Disjoint punctuals share channels even with Directional + AO (only 2 channels available)!
    const disjointLights = [
      {
        id: 1,
        kind: 'point' as const,
        position: [-6, 0, 0] as const,
        range: 2,
        intensity: 1,
        castShadow: true,
      },
      {
        id: 2,
        kind: 'point' as const,
        position: [6, 0, 0] as const,
        range: 2,
        intensity: 1,
        castShadow: true,
      },
      {
        id: 3,
        kind: 'point' as const,
        position: [0, 0, 0] as const,
        range: 2,
        intensity: 1,
        castShadow: true,
      },
    ];
    const sharedPlan = planForwardPunctualShadows({
      lights: disjointLights,
      camera,
      width: 640,
      height: 360,
      directional: true,
      ambientOcclusion: true,
      viewFade: false,
      spotShadowSlots: [],
      spotVps: [],
      pointShadows,
    });
    expect(sharedPlan.kind).toBe('projected');
    if (sharedPlan.kind === 'projected') {
      expect(sharedPlan.lights.length).toBe(3);
      expect(sharedPlan.channelCount).toBe(1);
      expect(sharedPlan.lights.every((l) => l.channel === 1)).toBe(true);
      const adm = resolveForwardShadowAdmission(
        makeBaseAdmissionInput({
          ambientOcclusion: true,
          pointCount: 3,
          punctualPlan: sharedPlan,
        }),
      );
      expect(adm).toMatchObject({
        mode: 'screen',
        format: 'rgba8unorm',
        ambientOcclusion: true,
        punctual: { point: true, spot: false },
      });
      const inspected = inspectForwardShadow(adm, sharedPlan);
      expect(inspected).toMatchObject({ mode: 'screen', projectedLights: 4 });
    }
  });
});

describe('Route A — 880B ScreenToShadow Layout, spotAtlasTile 0..3 Indexing, View Fade & Infinite Reverse-Z', () => {
  it('packs exact 880-byte ScreenToShadow UBO with spot/spotVolume/spotFade indexed by spotAtlasTile 0..3', () => {
    expect(SCREEN_TO_SHADOW_UBO_FLOATS).toBe(220);
    expect(SCREEN_TO_SHADOW_UBO_BYTES).toBe(880);

    const proj = makeReverseZPerspective(Math.PI / 3, 16 / 9, 0.1, 100);
    const view = new Float32Array(16);
    const worldToClip = new Float32Array(16);
    kernelMat4LookAt([0, 2, 8], [0, 0, 0], [0, 1, 0], view);
    kernelMat4Multiply(proj, view, worldToClip);

    const ident = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const spotMat = new Float32Array(16);
    kernelMat4Perspective(Math.PI / 4, 1, 0.2, 25, spotMat);

    const packer = new ScreenToShadowPacker();
    const out = packer.update({
      projection: proj,
      worldToClip,
      cascades: {
        lightViewProj: [ident, ident],
        splitPlanes: [10, 0.05, 20, 0, 40, 0.2, 80, 0],
        cascadeCount: 2,
        cascadeBlend: 0.1,
      },
      spots: [{ shadowAtlasTile: 2, lightViewProj: spotMat }],
      sunSize: 2048,
      spotSize: 1024,
      spotFades: [{ shadowAtlasTile: 2, fade: 0.42 }],
      pointFades: [{ shadowAtlasLayer: 1, fade: 0.65 }],
      hasDirectional: true,
      hasContact: true,
      temporalFrameIndex: 70, // 70 % 64 == 6
      aoSource: FORWARD_SHADOW_AO_SOURCE.inlineSsao,
    });

    expect(out.byteLength).toBe(880);
    // Spot matrix lives at (4 + tile=2) * 16 = 96..111, NOT global atlas slot 4..7!
    const spotSlice = out.subarray((4 + 2) * 16, (4 + 3) * 16);
    expect(spotSlice.some((v) => v !== 0)).toBe(true);
    // Spot volume lives at (8 + tile=2) * 16 = 160..175
    expect(packer.spotVolumes[2]?.some((v) => v !== 0)).toBe(true);
    expect(packer.spotVolumes[0]?.every((v) => v === 0)).toBe(true);
    // transition[0] = 1 / ((0.5 * 0.05) / 20) = 800
    expect(out[192]).toBeCloseTo(800, 3);
    // clipSplits[0..1] in Reverse-Z (0 < split1 < split0 < 1), unused [2..3] = -1
    expect(out[196]).toBeGreaterThan(out[197] as number);
    expect(out[197]).toBeGreaterThan(0);
    expect(out[198]).toBe(-1);
    expect(out[199]).toBe(-1);
    // farDepth = max(0, clipSplits[1] - 1e-5)
    expect(packer.farDepth(2)).toBeCloseTo((out[197] as number) - 1e-5, 6);
    // atlas = [2048, 1/2048, 1024, 1/1024]
    expect(out[204]).toBe(2048);
    expect(out[205]).toBeCloseTo(1 / 2048, 7);
    expect(out[206]).toBe(1024);
    expect(out[207]).toBeCloseTo(1 / 1024, 7);
    // spotFade[0..3]: default 1.0, tile 2 = 0.42
    expect(out[208]).toBe(1);
    expect(out[210]).toBeCloseTo(0.42, 5);
    // pointFade[0..3]: default 1.0, layer 1 = 0.65
    expect(out[212]).toBe(1);
    expect(out[213]).toBeCloseTo(0.65, 5);
    // effects = [hasDirectional=1, hasContact=1, 70%64=6, aoSource=1]
    expect(Array.from(out.subarray(216, 220))).toEqual([1, 1, 6, 1]);
  });

  it('handles oblique projections and infinite Reverse-Z depth linearizer without NaN (DTL-P0-6)', () => {
    const infProj = makeReverseZPerspective(Math.PI / 3, 16 / 9, 0.25, Number.POSITIVE_INFINITY);
    const clipAt10 = computeReverseZClipDepth(infProj, 10);
    expect(Number.isFinite(clipAt10)).toBe(true);
    expect(clipAt10).toBeCloseTo(0.25 / 10, 6);
    expect(computeForwardShadowFarDepth([clipAt10, -1, -1, -1], 1)).toBeCloseTo(clipAt10 - 1e-5, 6);

    // Oblique projection disables clipSplits (-1) and farDepth (0).
    const oblique = new Float32Array(infProj);
    oblique[2] = 0.15;
    const out = new Float32Array(SCREEN_TO_SHADOW_UBO_FLOATS);
    packScreenToShadowUbo(out, {
      projection: oblique,
      worldToClip: oblique,
      cascades: {
        lightViewProj: [new Float32Array(16)],
        splitPlanes: [10, 0.05, 20, 0],
        cascadeCount: 1,
        cascadeBlend: 0,
      },
      sunSize: 1024,
      spotSize: 1024,
      hasDirectional: true,
      hasContact: false,
      temporalFrameIndex: 0,
      aoSource: FORWARD_SHADOW_AO_SOURCE.off,
    });
    expect(out[196]).toBe(-1);
    expect(computeForwardShadowFarDepth(out.subarray(196, 200), 1)).toBe(0);

    // Infinite Reverse-Z linearizer: no Infinity / Infinity = NaN!
    for (const far of [100, 1e38, Number.POSITIVE_INFINITY]) {
      const zNear = linearizeReverseZDepth(1.0, 0.1, far, false);
      const zMid = linearizeReverseZDepth(0.5, 0.1, far, false);
      const zFar = linearizeReverseZDepth(1e-5, 0.1, far, false);
      expect(Number.isNaN(zNear)).toBe(false);
      expect(Number.isNaN(zMid)).toBe(false);
      expect(Number.isNaN(zFar)).toBe(false);
      expect(zNear).toBeCloseTo(0.1, 5);
    }
    expect(linearizeReverseZDepth(0.5, 0.1, Number.POSITIVE_INFINITY, false)).toBeCloseTo(0.2, 6);
    expect(linearizeReverseZDepth(1.0, 1.0, 50.0, true)).toBeCloseTo(1.0, 6);
    expect(linearizeReverseZDepth(0.0, 1.0, 50.0, true)).toBeCloseTo(50.0, 6);

    // UE view-size fade curve
    expect(shadowViewFade(5, 'point')).toBe(0);
    expect(shadowViewFade(100, 'point')).toBe(1);
    expect(shadowViewFade(20, 'spot')).toBeGreaterThan(0);
    expect(shadowViewFade(20, 'spot')).toBeLessThan(1);
  });

  it('enforces punctual discard, writeMask, Reverse-Z depth bounds, inline HDRP SSAO, and projectionPcf in WGSL & graph passes', () => {
    expect(selectDirectionalDepthCompare(false)).toBe('less-equal');
    expect(selectDirectionalDepthCompare(true)).toBe('always');
    expect(selectDirectionalWriteMask('r8unorm')).toBe(0x1);
    expect(selectDirectionalWriteMask('rgba8unorm')).toBe(0x9);
    expect(selectPunctualDepthCompare('front')).toBe('greater-equal');
    expect(selectPunctualDepthCompare(undefined)).toBe('greater-equal');
    expect(selectPunctualDepthCompare('back')).toBe('always');
    expect(selectPunctualCullMode('front', false)).toBe('back');
    expect(selectPunctualCullMode('front', true)).toBe('front');
    expect(selectPunctualCullMode('back', false)).toBe('front');
    expect(selectPunctualCullMode(undefined, false)).toBe('none');
    expect(selectPunctualWriteMask(0)).toBe(0x1);
    expect(selectPunctualWriteMask(1)).toBe(0x2);
    expect(selectPunctualWriteMask(2)).toBe(0x4);
    expect(selectPunctualWriteMask(3)).toBe(0x8);

    // CRITICAL INVARIANT: EVERY punctual fragment entry MUST discard when !receiver.covered.
    const punctualEntries = [
      'fs_point',
      'fs_point_basic',
      'fs_spot',
      'fs_spot_compact',
      'fs_spot_gather',
    ];
    for (const wgsl of [WGSL_FORWARD_DIRECTIONAL_SHADOW_ROUTE_A, WGSL_FORWARD_SHADOW_PROJECTION]) {
      for (const entry of punctualEntries) {
        const body = extractWgslFunction(wgsl, entry);
        expect(body, `${entry} must discard uncovered pixels`).toContain(
          'if (!receiver.covered) { discard; }',
        );
      }
      // Infinite Reverse-Z safe depth linearizer (no `(near * far) / ...`)
      expect(wgsl).not.toContain('(near * far) /');
      expect(wgsl).toContain('near / max(');
    }

    // Authoritative Route A WGSL features
    expect(WGSL_FORWARD_DIRECTIONAL_SHADOW_ROUTE_A).toContain('struct ScreenToShadow');
    expect(WGSL_FORWARD_DIRECTIONAL_SHADOW_ROUTE_A).toContain('fn projectionPcf(');
    expect(WGSL_FORWARD_DIRECTIONAL_SHADOW_ROUTE_A).toContain('textureGatherCompare(spotShadowMap');
    expect(WGSL_FORWARD_DIRECTIONAL_SHADOW_ROUTE_A).toContain('aoSource == 1.0');
    expect(WGSL_FORWARD_DIRECTIONAL_SHADOW_ROUTE_A).toContain('screenSsaoReconstruct');
    expect(WGSL_FORWARD_DIRECTIONAL_SHADOW_ROUTE_A).toContain('screenSsaoRotateToWorld');
    expect(WGSL_FORWARD_DIRECTIONAL_SHADOW_ROUTE_A).toContain('aoSource == 2.0');
    expect(WGSL_FORWARD_DIRECTIONAL_SHADOW_ROUTE_A).toContain('screenAoResolvedAtPixel');

    // Compile Route A graph pass with r8unorm (directional-only) and rgba8unorm (directional + AO)
    const { assets } = createMockAssets();
    const shaders = createForwardDirectionalShadowRouteAShaders(assets).unwrap();
    try {
      const pipeline: KernelRenderPipeline<KernelStandardPipelineFrame> = {
        name: 'test-route-a',
        build(builder) {
          const depth = builder.createTexture('scene-depth', { format: 'depth32float' }).unwrap();
          const csm = builder
            .importTexture(
              'shadow-csm',
              { format: 'depth32float', width: 256, height: 256, arrayLayerCount: 2 },
              () => 1 as TextureId,
            )
            .unwrap();
          const hzb = builder
            .importTexture(
              'hzb',
              { format: 'r32float', width: 64, height: 64 },
              () => 2 as TextureId,
            )
            .unwrap();
          const color = builder.createTexture('scene-color', { format: 'rgba16float' }).unwrap();
          const surface = builder.importSurface('surface', { format: 'rgba8unorm' }).unwrap();
          builder
            .addRasterPass('depth-prepass', {
              colorAttachments: [],
              depthAttachment: { target: depth, loadOp: 'clear', storeOp: 'store', clearDepth: 0 },
              encode() {},
            })
            .unwrap();
          const targets = makeMutableTargets(color, depth, surface);
          const admission = resolveForwardShadowAdmission(
            makeBaseAdmissionInput({
              width: 128,
              height: 128,
              ambientOcclusion: true,
              aoAvailable: true,
            }),
          );
          expect(admission.mode).toBe('screen');
          if (admission.mode !== 'screen') return ok(undefined);
          const out = addForwardDirectionalShadowRouteAPass(builder, {
            admission,
            depth,
            directionalShadowMap: csm,
            hzbTexture: hzb,
            shadowSampler: 1 as SamplerId,
            shaders,
            targets,
            prepareViewUniforms: () => ({
              viewBytes: new Uint8Array(64),
              casterBytes: new Uint8Array(64),
              ssaoBytes: new Uint8Array(272),
              cascadeCount: 2,
            }),
          });
          if (!out.ok) return out;
          expect(targets.extras.forwardScreenSurface).toBe(out.value);
          return ok(undefined);
        },
      };
      const compiled = compileKernelRenderPipeline(pipeline, [], {
        surfaceSize: { width: 128, height: 128 },
      }).unwrap();
      const info = compiled.inspect();
      const target = info.resources.find((r) => r.name === FORWARD_DIRECTIONAL_SHADOW_PASS);
      expect(target?.format).toBe('rgba8unorm');
      expect(target?.width).toBe(128);
      expect(target?.height).toBe(128);
      const pass = info.passes.find((p) => p.name === FORWARD_DIRECTIONAL_SHADOW_PASS);
      expect(pass?.depthAttachment?.readOnly).toBe(true);
    } finally {
      shaders.dispose();
    }
  });

  it('R1-P0-1 / R1-P0-2 / R1-P1-5: binds all unconditional/optional Route A BGL slots with fallbacks, restores PCSS/PCF/punctual WGSL, and gates inline fog on external opaque fog flag', () => {
    // 1. Authoritative screenDirectionalCascade (PCSS 4/5, Soft PCF 7, Sized PCF 3/2, sampleDirectionalShadowClip, view.cascadeMeta.y depth floor)
    const dirFn = extractWgslFunction(
      WGSL_FORWARD_DIRECTIONAL_SHADOW_ROUTE_A,
      'screenDirectionalCascade',
    );
    expect(dirFn).toContain('profile == 4u || profile == 5u');
    expect(dirFn).toContain('profile == 7u');
    expect(dirFn).toContain('profile == 3u');
    expect(dirFn).toContain('sampleDirectionalShadowClip');
    expect(dirFn).toContain('max(projected.z, view.cascadeMeta.y)');
    expect(dirFn).not.toContain('max(projected.z, casterBias)');

    // 2. Punctual point/spot shaders differentiate fs_point vs fs_point_basic and fs_spot vs fs_spot_compact
    const fsPoint = extractWgslFunction(WGSL_FORWARD_DIRECTIONAL_SHADOW_ROUTE_A, 'fs_point');
    const fsPointBasic = extractWgslFunction(
      WGSL_FORWARD_DIRECTIONAL_SHADOW_ROUTE_A,
      'fs_point_basic',
    );
    const pointProj = extractWgslFunction(
      WGSL_FORWARD_DIRECTIONAL_SHADOW_ROUTE_A,
      'pointProjection',
    );
    const fsSpot = extractWgslFunction(WGSL_FORWARD_DIRECTIONAL_SHADOW_ROUTE_A, 'fs_spot');
    const fsSpotCompact = extractWgslFunction(
      WGSL_FORWARD_DIRECTIONAL_SHADOW_ROUTE_A,
      'fs_spot_compact',
    );
    const spotVis = extractWgslFunction(WGSL_FORWARD_DIRECTIONAL_SHADOW_ROUTE_A, 'spotVisibility');
    expect(fsPoint).toContain('pointProjection(in.position.xy, light, receiver, false)');
    expect(fsPointBasic).toContain('pointProjection(in.position.xy, light, receiver, true)');
    expect(pointProj).toContain('pointShadowVisibility(');
    expect(pointProj).toContain('shadowParams[12 + layer].xyz');
    expect(fsSpot).toContain('spotVisibility(');
    expect(fsSpot).toContain('shadowParams[8 + tile]');
    expect(fsSpotCompact).toContain('spotVisibility(');
    expect(fsSpotCompact).toContain('spotDefaultShadowParams(');
    expect(spotVis).toContain('spotShadowVisibilityAtClip(');

    // 3. Forward Route A receiver gates inline apply_view_fog on KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG (8192u)
    expect(WGSL_FORWARD_SCREEN_SHADOW_RECEIVER).toContain('(u_view.view_flags.x & 8192u) == 0u');

    // 4. Full optional layout binds fallback depth2d-array (slot 3), cube-array (slot 5), shadowParams (slot 6),
    //    spot depth2d-array (slot 8), white AO (slot 16), and lights buffer (group1 slot 2) even when omitted!
    const { assets, destroyedTextures, destroyedBuffers } = createMockAssets();
    const fullShaders = createForwardDirectionalShadowRouteAShaders(assets, {
      point: true,
      spot: true,
      punctual: true,
      shadowParams: true,
    }).unwrap();
    expect(fullShaders.layoutFlags).toEqual({
      point: true,
      spot: true,
      punctual: true,
      shadowParams: true,
    });
    expect(fullShaders.fallbackDepth2dArray).toBeGreaterThan(0);
    expect(fullShaders.fallbackDepthCubeArray).toBeGreaterThan(0);
    expect(fullShaders.fallbackLightsBuffer).toBeGreaterThan(0);

    const runRouteAPrepare = (
      shaders: ReturnType<typeof createForwardDirectionalShadowRouteAShaders> extends {
        unwrap(): infer T;
      }
        ? T
        : never,
      includeOptionalInputs: boolean,
    ) => {
      const boundGroups: Array<{
        uniforms: number[];
        textures: number[];
        textureViews: Array<{ slot: number; dimension?: string }>;
        samplers: number[];
        buffers: number[];
      }> = [];
      let capturedPrepare: ((frame: KernelStandardPipelineFrame, res: unknown) => void) | undefined;
      const depthHandle: KernelGraphTextureHandle = {
        kind: 'graph-texture',
        id: 1,
        name: 'scene-depth',
        origin: 'transient',
        format: 'depth32float',
      };
      const optTex = (id: number, name: string): KernelGraphTextureHandle => ({
        kind: 'graph-texture',
        id,
        name,
        origin: 'imported',
        format: 'depth32float',
      });
      const fakeBuilder = {
        createTexture: (name: string) =>
          ok({ kind: 'graph-texture', id: 2, name, origin: 'transient', format: 'r8unorm' }),
        view: (texture: KernelGraphTextureHandle) => ({
          kind: 'graph-texture-view',
          texture,
          baseMipLevel: 0,
          baseArrayLayer: 0,
          aspect: 'depth-only' as const,
        }),
        addRasterPass(_name: string, desc: { prepare?: typeof capturedPrepare }) {
          capturedPrepare = desc.prepare;
          return ok(undefined);
        },
      };
      const admission = resolveForwardShadowAdmission(
        makeBaseAdmissionInput({ width: 64, height: 64 }),
      );
      expect(admission.mode).toBe('screen');
      if (admission.mode !== 'screen') return boundGroups;
      addForwardDirectionalShadowRouteAPass(fakeBuilder as never, {
        admission,
        depth: depthHandle,
        ...(includeOptionalInputs
          ? {
              pointShadowMap: optTex(3, 'point-shadow'),
              spotShadowMap: optTex(4, 'spot-shadow'),
              lightsBuffer: 99 as BufferId,
            }
          : {}),
        shadowSampler: 1 as SamplerId,
        shaders,
        prepareViewUniforms: () => ({
          viewBytes: new Uint8Array(64),
          casterBytes: new Uint8Array(64),
          ssaoBytes: new Uint8Array(272),
          cascadeCount: 1,
        }),
      }).unwrap();
      expect(capturedPrepare).toBeDefined();
      const fakeResources = {
        writeUniform: (b: Uint8Array) => ({ offset: 0, length: b.byteLength }),
        beginBindingSet() {
          const group = {
            uniforms: [] as number[],
            textures: [] as number[],
            textureViews: [] as Array<{ slot: number; dimension?: string }>,
            samplers: [] as number[],
            buffers: [] as number[],
          };
          boundGroups.push(group);
          const bgId = boundGroups.length;
          return {
            bindUniformSlice(slot: number) {
              group.uniforms.push(slot);
            },
            bindTexture(slot: number) {
              group.textures.push(slot);
            },
            bindTextureView(slot: number, _tex: TextureId, desc?: { dimension?: string }) {
              group.textureViews.push({ slot, dimension: desc?.dimension });
            },
            bindSampler(slot: number) {
              group.samplers.push(slot);
            },
            bindBuffer(slot: number) {
              group.buffers.push(slot);
            },
            finish: () => bgId,
          };
        },
        bindTexture(b: { bindTexture(slot: number): void }, slot: number) {
          b.bindTexture(slot);
        },
      };
      capturedPrepare?.(
        {
          defaultWhiteTexture: 7 as TextureId,
          camera: makeTestCamera(),
        } as unknown as KernelStandardPipelineFrame,
        fakeResources,
      );
      return boundGroups;
    };

    const fullGroups = runRouteAPrepare(fullShaders, false);
    expect(fullGroups).toHaveLength(2);
    // Group 0: uniforms 0, 6, 7, 14; sampler 4; textures/views 3 (2d-array), 5 (cube-array), 8 (2d-array), 16 (white)
    expect(fullGroups[0]?.uniforms).toEqual([0, 6, 7, 14]);
    expect(fullGroups[0]?.samplers).toEqual([4]);
    expect(fullGroups[0]?.textureViews).toEqual([
      { slot: 3, dimension: '2d-array' },
      { slot: 5, dimension: 'cube-array' },
      { slot: 8, dimension: '2d-array' },
    ]);
    expect(fullGroups[0]?.textures).toEqual([16]);
    // Group 1: texture 0 (depth), uniform 1 (s2s), buffer 2 (fallback lights), sampler 3
    expect(fullGroups[1]?.textures).toEqual([0]);
    expect(fullGroups[1]?.uniforms).toEqual([1]);
    expect(fullGroups[1]?.buffers).toEqual([2]);
    expect(fullGroups[1]?.samplers).toEqual([3]);
    fullShaders.dispose();
    expect(destroyedTextures).toContain(fullShaders.fallbackDepth2dArray);
    expect(destroyedTextures).toContain(fullShaders.fallbackDepthCubeArray);
    expect(destroyedBuffers).toContain(fullShaders.fallbackLightsBuffer);

    // Minimal layout (point/spot/punctual/shadowParams=false) NEVER binds omitted optional slots
    const minShaders = createForwardDirectionalShadowRouteAShaders(assets, {
      point: false,
      spot: false,
      punctual: false,
      shadowParams: false,
    }).unwrap();
    const minGroups = runRouteAPrepare(minShaders, true);
    expect(minGroups[0]?.uniforms).toEqual([0, 7, 14]);
    expect(minGroups[0]?.textureViews).toEqual([{ slot: 3, dimension: '2d-array' }]);
    expect(minGroups[0]?.textures).toEqual([16]);
    expect(minGroups[1]?.buffers).toEqual([]);
    minShaders.dispose();
  });
});

describe('Route B — forward-screen-data 2x2 rgba16float Atlas, r8unorm Contact+Capsule, and Capsule Tile Producer', () => {
  it('computes Route B demand and compiles neutral + r8unorm contact + 2x2 rgba16float compose atlas', () => {
    expect(hasForwardScreenDataDemand({ forwardContactShadows: true })).toBe(true);
    expect(hasForwardScreenDataDemand({ forwardCapsuleShadows: true })).toBe(true);
    expect(hasForwardScreenDataDemand({ projectedDecalCount: 1 })).toBe(true);
    expect(hasForwardScreenDataDemand({ forwardContactShadows: true, routeAAdmitted: true })).toBe(
      false,
    );
    expect(hasForwardScreenDataDemand({})).toBe(false);
    expect(computeForwardScreenDataAtlasExtent(320, 180)).toEqual({ width: 640, height: 360 });

    const composeU32 = new Uint32Array(FORWARD_SCREEN_COMPOSE_UBO_WORDS);
    packForwardScreenComposeParams(composeU32, 320, 180, true, true, true);
    expect(Array.from(composeU32)).toEqual([320, 180, 0, 0, 1, 1, 1, 0]);

    const frameF32 = new Float32Array(FORWARD_CONTACT_FRAME_UBO_FLOATS);
    packForwardContactFrameUniform(frameF32, 131, true, 0.25, 320);
    expect(Array.from(frameF32)).toEqual([3, 1, 0.25, 20]);

    const viewF32 = new Float32Array(FORWARD_CONTACT_VIEW_UBO_FLOATS);
    const cam = makeTestCamera();
    packForwardContactViewUniform(viewF32, {
      worldViewProj: cam.viewProj,
      inverseViewProj: cam.viewProj,
      lightDir: [0, -1, 0],
      rayLength: 0.5,
      near: 0.1,
      far: Number.POSITIVE_INFINITY,
      orthographic: false,
    });
    expect(Number.isFinite(viewF32[37])).toBe(true);
    expect(viewF32[35]).toBe(0.5);

    expect(WGSL_FORWARD_CONTACT_SHADOW).toContain(
      'capsuleShadow(surface.position, pixel) * contact.visibility',
    );
    expect(WGSL_FORWARD_CONTACT_SHADOW).toContain(
      'near / max(value + (1.0 - value) * (near / far), 1e-7)',
    );
    expect(WGSL_FORWARD_SCREEN_COMPOSE).toContain('return vec4<f32>(0.0, contact, 0.0, ao);');
    expect(WGSL_FORWARD_SCREEN_DATA_BASEPASS_HELPERS).toContain('fn applyStandardScreenDecals(');

    const { assets } = createMockAssets();
    const shaders = createForwardScreenDataShaders(assets).unwrap();
    try {
      let publishedData: KernelGraphTextureHandle | undefined;
      let publishedSurface: KernelGraphTextureHandle | undefined;
      const pipeline: KernelRenderPipeline<KernelStandardPipelineFrame> = {
        name: 'test-route-b',
        build(builder) {
          const depth = builder.createTexture('scene-depth', { format: 'depth32float' }).unwrap();
          const color = builder.createTexture('scene-color', { format: 'rgba16float' }).unwrap();
          const ao = builder
            .importTexture(
              'ssao',
              { format: 'r8unorm', width: 160, height: 90 },
              () => 1 as TextureId,
            )
            .unwrap();
          const dColor = builder
            .importTexture(
              'decal-color',
              { format: PROJECTED_DECAL_COLOR_FORMAT, width: 160, height: 90 },
              () => 2 as TextureId,
            )
            .unwrap();
          const dNormal = builder
            .importTexture(
              'decal-normal',
              { format: PROJECTED_DECAL_NORMAL_FORMAT, width: 160, height: 90 },
              () => 3 as TextureId,
            )
            .unwrap();
          const dRough = builder
            .importTexture(
              'decal-roughness',
              { format: PROJECTED_DECAL_ROUGHNESS_FORMAT, width: 160, height: 90 },
              () => 4 as TextureId,
            )
            .unwrap();
          const surface = builder.importSurface('surface', { format: 'rgba8unorm' }).unwrap();
          builder
            .addRasterPass('depth-prepass', {
              colorAttachments: [],
              depthAttachment: { target: depth, loadOp: 'clear', storeOp: 'store', clearDepth: 0 },
              encode() {},
            })
            .unwrap();
          const targets = makeMutableTargets(color, depth, surface);
          const res = addForwardScreenData(builder, {
            size: { width: 160, height: 90 },
            depth,
            contact: true,
            capsules: true,
            decals: { color: dColor, normal: dNormal, roughness: dRough },
            ao,
            shaders,
            targets,
          });
          if (!res.ok) return res;
          publishedData = targets.extras[FORWARD_SCREEN_DATA_EXTRA_KEY];
          publishedSurface = targets.extras[FORWARD_SCREEN_SURFACE_EXTRA_KEY];
          return ok(undefined);
        },
      };
      const compiled = compileKernelRenderPipeline(pipeline, [], {
        surfaceSize: { width: 160, height: 90 },
      }).unwrap();
      const info = compiled.inspect();
      const passNames = info.passes.map((p) => p.name);
      expect(passNames).toEqual([
        'depth-prepass',
        FORWARD_SCREEN_NEUTRAL_PASS,
        FORWARD_CONTACT_SHADOW_PASS,
        FORWARD_SCREEN_COMPOSE_PASS,
      ]);

      const neutralRes = info.resources.find((r) => r.name === FORWARD_SCREEN_NEUTRAL_PASS);
      expect(neutralRes).toMatchObject({
        width: 1,
        height: 1,
        format: FORWARD_SCREEN_NEUTRAL_FORMAT,
      });
      const contactRes = info.resources.find((r) => r.name === FORWARD_CONTACT_SHADOW_PASS);
      expect(contactRes).toMatchObject({
        width: 160,
        height: 90,
        format: FORWARD_CONTACT_SHADOW_FORMAT,
      });
      const atlasRes = info.resources.find((r) => r.name === FORWARD_SCREEN_DATA_TARGET);
      expect(atlasRes).toMatchObject({
        width: 320,
        height: 180,
        format: FORWARD_SCREEN_DATA_FORMAT,
      });
      expect(publishedData?.name).toBe(FORWARD_SCREEN_DATA_TARGET);
      expect(publishedSurface?.name).toBe(FORWARD_SCREEN_DATA_TARGET);
    } finally {
      shaders.dispose();
    }
  });

  it('packs 16x16 capsule tiles into rgba32float + rgba32uint textures and suppresses legacy Forward HDR multiply when Route B consumes capsules', () => {
    expect(computeCapsuleShadowTextureExtent(true)).toEqual({
      width: CAPSULE_SHADOW_TEXTURE_WIDTH,
      height: Math.ceil((CAPSULE_SHADOW_MAX_FRAME_CAPSULES * 2) / CAPSULE_SHADOW_TEXTURE_WIDTH),
    });
    expect(computeCapsuleShadowTextureExtent(false)).toEqual({ width: 1, height: 1 });
    const tileExt = computeCapsuleShadowTileTextureExtent(160, 160, true);
    expect(tileExt.width).toBe(CAPSULE_SHADOW_TEXTURE_WIDTH);
    expect(tileExt.height).toBeGreaterThanOrEqual(64);

    const cam = makeTestCamera([0, 1, 6], [0, 1, 0]);
    const rawCapsules = new Float32Array(CAPSULE_SHADOW_WORLD_STRIDE);
    rawCapsules.set([0, 0.5, 0, 0.25, 0, 1.5, 0, 0], 0);
    const binner = new CapsuleShadowTileBinner();
    const binned = binner.bin(
      rawCapsules,
      1,
      [0, -1, 0],
      0.02,
      cam.position,
      cam.viewProj,
      160,
      160,
    );
    const packed = packCapsuleShadowRouteBTextures(binned);
    expect(packed.width).toBe(256);
    expect(packed.capsuleFloats[3]).toBeCloseTo(0.25, 5);
    expect(packed.capsuleFloats[7]).toBeGreaterThan(0);
    const centerHeader = packed.tileWordsU32[5 * 10 + 5] as number;
    expect(centerHeader & ((1 << CAPSULE_SHADOW_TILE_COUNT_BITS) - 1)).toBe(1);

    const { assets, createdTextures, writtenTextureRegions, destroyedTextures } =
      createMockAssets();
    const capFeat = createCapsuleShadowKernelFeature(assets, { enabled: true }).unwrap();
    try {
      capFeat.setParams({
        active: true,
        capsules: rawCapsules,
        capsuleCount: 1,
        lightDirection: [0, -1, 0],
        lightAngularRadius: 0.02,
      });
      expect(capFeat.isRouteBActive()).toBe(true);
      const prepared = capFeat
        .prepareRouteBTextures({ camera: cam } as unknown as KernelStandardPipelineFrame, 160, 160)
        .unwrap();
      expect(prepared.active).toBe(true);
      expect(prepared.coneHalfAngle).toBeGreaterThan(0);
      expect(createdTextures.some((t) => t.format === TEXTURE_FORMAT_RGBA32_FLOAT)).toBe(true);
      expect(createdTextures.some((t) => t.format === TEXTURE_FORMAT_RGBA32_UINT)).toBe(true);
      expect(writtenTextureRegions.length).toBe(2);

      // When Route B consumes capsules pre-opaque, legacy post-opaque HDR pass is suppressed!
      capFeat.setRouteBConsumed(true);
      expect(capFeat.isRouteBConsumed()).toBe(true);
      const suppressedPipeline: KernelRenderPipeline<KernelStandardPipelineFrame> = {
        name: 'test-capsule-suppressed',
        build(builder, features) {
          const color = builder.createTexture('scene-color', { format: 'rgba16float' }).unwrap();
          const depth = builder.createTexture('scene-depth', { format: 'depth32float' }).unwrap();
          const surface = builder.importSurface('surface', { format: 'rgba8unorm' }).unwrap();
          const targets = makeMutableTargets(color, depth, surface);
          return builder.installFeatures('after-opaque', features, targets);
        },
      };
      const compiled = compileKernelRenderPipeline(suppressedPipeline, [capFeat.feature], {
        surfaceSize: { width: 160, height: 160 },
      }).unwrap();
      expect(compiled.inspect().passes.map((p) => p.name)).not.toContain('capsule-shadow');
    } finally {
      capFeat.dispose();
    }
    expect(destroyedTextures.length).toBe(2);
  });

  it('R1-P0-5 / R1-P1-6: keeps capsule MSAA depth shader strictly lazy, reuses upload scratch without per-frame allocs, and guards 4x MSAA depth in forward-screen-data', () => {
    // 1. Capsule feature registers ZERO MSAA depth shaders at init even when supportsMsaaDepth is allowed.
    const mock = createMockAssets();
    const noRegionAssets: KernelAssetApi = {
      ...mock.assets,
      writeTextureRegion: undefined,
    };
    const capFeat = createCapsuleShadowKernelFeature(noRegionAssets, {
      enabled: true,
      supportsMsaaDepth: true,
    }).unwrap();
    try {
      expect(
        mock.registeredShaders.some((s) => s.code.includes('texture_depth_multisampled_2d')),
      ).toBe(false);

      // 2. Fallback row upload reuses pre-allocated scratch ArrayBuffer across frames (zero per-frame new Uint8Array).
      const cam = makeTestCamera([0, 1, 6], [0, 1, 0]);
      const rawCapsules = new Float32Array(CAPSULE_SHADOW_WORLD_STRIDE);
      rawCapsules.set([0, 0.5, 0, 0.25, 0, 1.5, 0, 0], 0);
      capFeat.setParams({
        active: true,
        capsules: rawCapsules,
        capsuleCount: 1,
        lightDirection: [0, -1, 0],
        lightAngularRadius: 0.02,
      });
      const fakeFrame = { camera: cam } as unknown as KernelStandardPipelineFrame;
      capFeat.prepareRouteBTextures(fakeFrame, 160, 160).unwrap();
      const firstUploadCount = mock.createdTextures.length;
      const firstBuffers = mock.createdTextures
        .filter((t) => t.updateTextureId !== undefined)
        .map((t) => t.data?.buffer);
      capFeat.prepareRouteBTextures(fakeFrame, 160, 160).unwrap();
      const secondBuffers = mock.createdTextures
        .slice(firstUploadCount)
        .filter((t) => t.updateTextureId !== undefined)
        .map((t) => t.data?.buffer);
      expect(firstBuffers.length).toBe(2);
      expect(secondBuffers.length).toBe(2);
      expect(secondBuffers[0]).toBe(firstBuffers[0]);
      expect(secondBuffers[1]).toBe(firstBuffers[1]);
    } finally {
      capFeat.dispose();
    }

    // 3. forward-screen-data prefers targets.resolvedDepth and skips drawing contact pass on 4x MSAA without 1x depth!
    const sdMock = createMockAssets();
    const sdShaders = createForwardScreenDataShaders(sdMock.assets).unwrap();
    try {
      const capturedReads: Record<string, string[]> = {};
      let contactPassDesc:
        | {
            prepare?: (frame: KernelStandardPipelineFrame, res: unknown) => void;
            encode: (pass: { drawFullscreen(): void }, frame: KernelStandardPipelineFrame) => void;
          }
        | undefined;
      const makeHandle = (
        id: number,
        name: string,
        format: GPUTextureFormat,
      ): KernelGraphTextureHandle => ({
        kind: 'graph-texture',
        id,
        name,
        origin: 'transient',
        format,
      });
      const color = makeHandle(1, 'scene-color', 'rgba16float');
      const msaaDepth = makeHandle(2, 'scene-depth-msaa', 'depth32float');
      const resolvedDepth = makeHandle(3, 'resolved-depth-1x', 'depth32float');
      const surface = makeHandle(4, 'surface', 'rgba8unorm');

      const fakeBuilder = {
        createTexture: (name: string, desc: { format: GPUTextureFormat }) =>
          ok(makeHandle(10, name, desc.format)),
        view: (texture: KernelGraphTextureHandle) => ({
          kind: 'graph-texture-view' as const,
          texture,
          baseMipLevel: 0,
          baseArrayLayer: 0,
          aspect: 'depth-only' as const,
        }),
        addRasterPass(
          name: string,
          desc: {
            reads?: ReadonlyArray<{ name?: string; texture?: { name: string } }>;
            prepare?: (frame: KernelStandardPipelineFrame, res: unknown) => void;
            encode: (pass: { drawFullscreen(): void }, frame: KernelStandardPipelineFrame) => void;
          },
        ) {
          capturedReads[name] = (desc.reads ?? []).map((r) => r.texture?.name ?? r.name ?? '');
          if (name === FORWARD_CONTACT_SHADOW_PASS) contactPassDesc = desc;
          return ok(undefined);
        },
      };

      // Case A: targets.resolvedDepth is present -> contact shadow pass reads resolvedDepth instead of msaaDepth!
      const targetsWithResolved = makeMutableTargets(color, msaaDepth, surface);
      targetsWithResolved.resolvedDepth = resolvedDepth;
      addForwardScreenData(fakeBuilder as never, {
        size: { width: 64, height: 64 },
        depth: msaaDepth,
        contact: true,
        shaders: sdShaders,
        targets: targetsWithResolved,
      }).unwrap();
      expect(capturedReads[FORWARD_CONTACT_SHADOW_PASS]).toContain('resolved-depth-1x');
      expect(capturedReads[FORWARD_CONTACT_SHADOW_PASS]).not.toContain('scene-depth-msaa');

      // Case B: no resolvedDepth + frame.sampleCount === 4 -> skips drawFullscreen safely (neutral clear preserved)!
      const targetsNoResolved = makeMutableTargets(color, msaaDepth, surface);
      addForwardScreenData(fakeBuilder as never, {
        size: { width: 64, height: 64 },
        depth: msaaDepth,
        contact: true,
        shaders: sdShaders,
        targets: targetsNoResolved,
      }).unwrap();
      const drawFullscreen = vi.fn();
      const msaaFrame = {
        sampleCount: 4,
        camera: makeTestCamera(),
        lights: [{ kind: 'directional', direction: [0, -1, 0], color: [1, 1, 1], intensity: 1 }],
        defaultWhiteTexture: 1 as TextureId,
      } as unknown as KernelStandardPipelineFrame;
      contactPassDesc?.prepare?.(msaaFrame, {
        writeUniform: () => ({ offset: 0, length: 16 }),
        beginBindingSet: () => ({
          bindUniformSlice() {},
          bindTexture() {},
          finish: () => 1,
        }),
        bindTexture() {},
      });
      contactPassDesc?.encode({ drawFullscreen }, msaaFrame);
      expect(drawFullscreen).not.toHaveBeenCalled();
    } finally {
      sdShaders.dispose();
    }
  });
});

describe('Projected Decals — Route B Pre-Opaque fs_depth, Compact GBuffer r32uint Decode & CAP-P0-11 Gate', () => {
  it('installs pre-opaque Route B decal-project (fs_depth) with rgba8unorm/rgba16float/rgba8unorm targets and suppresses post-opaque HDR apply', () => {
    expect(WGSL_DECAL_PROJECT_DEPTH).toContain('fn fs_depth(');
    expect(WGSL_DECAL_PROJECT_DEPTH).toContain('reconstructDepthSurface');
    expect(WGSL_DECAL_PROJECT_DEFERRED_COMPACT).toContain(
      'const standardSceneNormalLayout : u32 = 2u;',
    );
    expect(WGSL_DECAL_PROJECT_DEFERRED_COMPACT).toContain(
      'depth > 0.0 && loadStandardSceneSurfaceValid(sceneNormal, coord)',
    );
    expect(WGSL_DECAL_PROJECT_DEFERRED_FULL).toContain(
      'const standardSceneNormalLayout : u32 = 1u;',
    );

    const { assets } = createMockAssets();
    const decalFeat = createProjectedDecalKernelFeature(assets, {
      enabled: true,
      routeBPreOpaque: true,
    }).unwrap();
    try {
      expect(decalFeat.supported).toBe(true);
      expect(decalFeat.getDecalChannelFormats()).toEqual({
        color: 'rgba8unorm',
        normal: 'rgba16float',
        roughness: 'rgba8unorm',
      });
      const pipeline: KernelRenderPipeline<KernelStandardPipelineFrame> = {
        name: 'test-route-b-decals',
        build(builder, features) {
          const depth = builder.createTexture('scene-depth', { format: 'depth32float' }).unwrap();
          const color = builder.createTexture('scene-color', { format: 'rgba16float' }).unwrap();
          const surface = builder.importSurface('surface', { format: 'rgba8unorm' }).unwrap();
          builder
            .addRasterPass('depth-prepass', {
              colorAttachments: [],
              depthAttachment: { target: depth, loadOp: 'clear', storeOp: 'store', clearDepth: 0 },
              encode() {},
            })
            .unwrap();
          const targets = makeMutableTargets(color, depth, surface);
          const pre = decalFeat.installPreOpaqueChannels(builder, { depth, targets }).unwrap();
          expect(pre?.color.format).toBe('rgba8unorm');
          expect(pre?.normal.format).toBe('rgba16float');
          expect(pre?.roughness.format).toBe('rgba8unorm');
          expect(targets.extras.decalColor).toBe(pre?.color);
          expect(targets.extras.decalNormal).toBe(pre?.normal);
          expect(targets.extras.decalRoughness).toBe(pre?.roughness);
          return builder.installFeatures('after-opaque', features, targets);
        },
      };
      const compiled = compileKernelRenderPipeline(pipeline, [decalFeat.feature], {
        surfaceSize: { width: 128, height: 128 },
      }).unwrap();
      const info = compiled.inspect();
      // Only depth-prepass + pre-opaque `decal-project` run; legacy post-opaque Forward HDR `decal-apply` is suppressed!
      expect(info.passes.map((p) => p.name)).toEqual(['depth-prepass', 'decal-project']);
    } finally {
      decalFeat.dispose();
    }
  });

  it('binds compact GBuffer r32uint normal target into Deferred decal-project and emits r32uint decal-apply output', () => {
    const { assets } = createMockAssets();
    const decalFeat = createProjectedDecalKernelFeature(assets, { enabled: true }).unwrap();
    try {
      const pipeline: KernelRenderPipeline<KernelStandardPipelineFrame> = {
        name: 'test-deferred-compact-decals',
        build(builder, features) {
          const depth = builder.createTexture('scene-depth', { format: 'depth32float' }).unwrap();
          const color = builder.createTexture('scene-color', { format: 'rgba16float' }).unwrap();
          const gbA = builder.createTexture('gbuffer-a', { format: 'r32uint' }).unwrap();
          const gbB = builder.createTexture('gbuffer-b', { format: 'r32uint' }).unwrap();
          const gbC = builder.createTexture('gbuffer-c', { format: 'r32uint' }).unwrap();
          const surface = builder.importSurface('surface', { format: 'rgba8unorm' }).unwrap();
          builder
            .addRasterPass('standard-gbuffer', {
              colorAttachments: [
                { target: gbA, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
                { target: gbB, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
                { target: gbC, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
              ],
              depthAttachment: { target: depth, loadOp: 'clear', storeOp: 'store', clearDepth: 0 },
              encode() {},
            })
            .unwrap();
          const targets = makeMutableTargets(color, depth, surface);
          targets.setExtra('deferredGbufNormalPacked', gbA);
          targets.setExtra('deferredGbufSpecular', gbB);
          targets.setExtra('deferredGbufAlbedo', gbC);
          return builder.installFeatures('after-opaque', features, targets);
        },
      };
      const compiled = compileKernelRenderPipeline(pipeline, [decalFeat.feature], {
        surfaceSize: { width: 128, height: 128 },
      }).unwrap();
      const info = compiled.inspect();
      expect(info.passes.map((p) => p.name)).toEqual([
        'standard-gbuffer',
        'decal-project',
        'decal-apply',
      ]);
      expect(info.resources.find((r) => r.name === 'decal-gbuf-normal-packed')?.format).toBe(
        'r32uint',
      );
    } finally {
      decalFeat.dispose();
    }
  });

  it('gates off rgba16float DBuffer allocation & shader compilation when rgba16floatRenderable is false (CAP-P0-11)', () => {
    const { assets, registeredShaders, createdTextures } = createMockAssets();
    const gated = createProjectedDecalKernelFeature(assets, {
      enabled: true,
      rgba16floatRenderable: false,
    }).unwrap();
    try {
      expect(gated.supported).toBe(false);
      expect(gated.getActiveCount()).toBe(0);
      expect(registeredShaders.length).toBe(0);
      expect(createdTextures.length).toBe(0);

      const pipeline: KernelRenderPipeline<KernelStandardPipelineFrame> = {
        name: 'test-cap-p0-11-decal-gate',
        build(builder, features) {
          const depth = builder.createTexture('scene-depth', { format: 'depth32float' }).unwrap();
          const color = builder.createTexture('scene-color', { format: 'rgba8unorm' }).unwrap();
          const surface = builder.importSurface('surface', { format: 'rgba8unorm' }).unwrap();
          const targets = makeMutableTargets(color, depth, surface);
          const pre = gated.installPreOpaqueChannels(builder, { depth, targets }).unwrap();
          expect(pre).toBeUndefined();
          return builder.installFeatures('after-opaque', features, targets);
        },
      };
      const compiled = compileKernelRenderPipeline(pipeline, [gated.feature], {
        surfaceSize: { width: 128, height: 128 },
      }).unwrap();
      expect(compiled.inspect().passes.length).toBe(0);
    } finally {
      gated.dispose();
    }
  });
});
