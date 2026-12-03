import { readFileSync } from 'node:fs';
import { mat4, vec3 } from '@forgeax/engine-math';
import { type GraphTextureView, RenderGraphBuilder } from '@forgeax/engine-render-graph';
import type { RhiDevice } from '@forgeax/engine-rhi';
import { rhi } from '@forgeax/engine-rhi-null';
import { TONEMAP_PARAMS_LAYOUT } from '@forgeax/engine-shader';
import { ok } from '@forgeax/engine-types';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { DEFAULT_DEPTH_OF_FIELD_PARAMS } from '../features/depth-of-field/depth-of-field-params';
import type { RenderFeaturePlanExecution } from '../features/host';
import { createRenderFeatureProjectionState } from '../features/render-graph-contribution';
import { GPU_TEXTURE_USAGE_COPY_SRC } from '../gpu-texture-usage';
import { shouldExecuteStandardClusterMembershipPass } from '../pipeline/standard-lighting/graph';
import {
  prepareStandardLighting,
  type StandardLightFrame,
} from '../pipeline/standard-lighting/prepare';
import {
  deriveStandardTopologyInput,
  standardLightingTopologySignature,
} from '../pipeline/standard-lighting/topology';
import { importAutoExposureGraphResources } from '../pipeline/standard-output/auto-exposure/gpu';
import { standardPipeline } from '../pipeline/standard-pipeline';
import { DEFAULT_STANDARD_PROFILE } from '../pipeline/standard-profile';
import { CPU_SETUP_SHADER, cpuSetupFixture } from '../record/__tests__/main-pass-cpu-setup-fixture';
import { currentOutputDither } from '../record/display-ports';
import { importSsrSceneColorTargets } from '../record/frame-graph-history';
import type { RenderFrameState } from '../record/frame-snapshot';
import type { RenderSystemInternals } from '../record/render-context';
import { scenePipelinePreparations } from '../record/scene-pipeline-preparation';
import { standardFeatureContribution } from '../record/standard-feature-contribution';
import {
  isMotionBlurTemporalDemand,
  resolvePostProcessChainAdmission,
} from '../record/typed-frame-graph';
import { STANDARD_OUTPUT_TRANSFORM_FEATURE_ID } from '../render-contract';
import type {
  RenderPipeline,
  RenderPipelineBuildContext,
  RenderPipelineFrame,
  RenderPipelineTopology,
} from '../render-pipeline';
import { createRenderPipelineTarget, resolveOutputDither } from '../render-pipeline';
import { admitSsrSpatial } from '../ssr/admission';
import {
  SCENE_DATA_STANDARD_SURFACE_DEPTH_V1_SCHEMA,
  SCENE_DATA_STANDARD_SURFACE_NORMAL_V1_SCHEMA,
} from '../temporal/scene-data';
import { standardTemporalPostOrder } from '../temporal/standard-scene-data';
import { addTypedOutputTransformPass } from '../typed-render-graph-primitives';
import { type OpaquePassPlan, planOpaque } from '../world/pass-plan-systems';
import { selectTestStandardClusterTransport as selectStandardClusterTransport } from './cluster-test-abi';

function requiredFixtureValue<T>(value: T | null | undefined): T {
  if (value === undefined || value === null) throw new Error('Required fixture value is missing');
  return value;
}

let device: RhiDevice;

type TopologyOverrides = Omit<Partial<RenderPipelineTopology>, 'camera'> & {
  readonly camera?: Partial<RenderPipelineTopology['camera']>;
};

beforeAll(async () => {
  const adapter = await rhi.requestAdapter();
  if (!adapter.ok) throw adapter.error;
  const created = await adapter.value.requestDevice();
  if (!created.ok) throw created.error;
  device = created.value;
});

function topology(
  pipelineId: 'forgeax::standard',
  overrides: TopologyOverrides = {},
): RenderPipelineTopology {
  const { camera: cameraOverride, ...rest } = overrides;
  const planned: Omit<RenderPipelineTopology, 'opaque'> & { opaque?: OpaquePassPlan } = {
    pipelineId,
    config: undefined,
    surface: {
      width: 800,
      height: 600,
      storageFormat: 'bgra8unorm',
      viewFormat: 'bgra8unorm-srgb',
    },
    camera: {
      tonemap: 'aces-filmic',
      antialias: 'fxaa',
      bloom: 'on',
      bloomIntensity: 1,
      ...cameraOverride,
    },
    shadow: {
      directional: { mapSize: 1024, cascadeCount: 4 },
      spotMapSize: 1024,
      pointCount: 1,
      pointFaceSize: 512,
      spotCount: 1,
    },
    lane: {
      compute: true,
      storageBuffer: true,
      multisample: true,
      maxColorAttachments: 8,
      maxColorAttachmentBytesPerSample: 128,
    },
    featureTopologySignature: 'none',
    gpuDrivenTopologySignature: '',
    ...rest,
  };
  // Fixtures plan the opaque lane exactly as the view's RenderQueue does.
  return {
    ...planned,
    opaque:
      rest.opaque ??
      planOpaque({
        renderPath: (planned.standardProfile ?? DEFAULT_STANDARD_PROFILE).renderPath,
        gpuOcclusion: planned.config?.gpuOcclusion,
        clearOnly: planned.clearOnly === true,
      }),
  };
}

function zeroStandardLighting(caps: { compute: boolean; storageBuffer: boolean }, localCount = 1) {
  const prepared = prepareStandardLighting({
    directional: undefined,
    local: Array.from({ length: localCount }, (_, index) => ({
      kind: 'point' as const,
      shadowed: false,
      position: vec3.create(index, 0, -4),
      range: 2,
    })),
    view: mat4.create(),
    projection: mat4.create(),
    near: 0.1,
    far: 100,
    grid: { x: 4, y: 3, z: 4 },
    lightCount: DEFAULT_STANDARD_PROFILE.lightCount,
    renderPath: 'forward',
  });
  if (!prepared.ok) throw prepared.error;
  const transport = selectStandardClusterTransport(
    { ...caps, maxTextureDimension2D: 8192, membershipPipelineReady: caps.compute },
    prepared.value,
  );
  if (!transport.ok) return transport;
  return deriveStandardTopologyInput({
    kind: 'clustered',
    prepared: prepared.value,
    transport: transport.value,
  });
}

function noLocalStandardLighting() {
  const prepared = prepareStandardLighting({
    directional: undefined,
    local: [],
    view: mat4.create(),
    projection: mat4.create(),
    near: 0.1,
    far: 100,
    grid: { x: 4, y: 3, z: 4 },
    lightCount: 1,
    renderPath: 'forward',
  });
  if (!prepared.ok) throw prepared.error;
  return deriveStandardTopologyInput({ kind: 'no-local-lights', prepared: prepared.value });
}

function compile(
  pipeline: RenderPipeline,
  input: RenderPipelineTopology,
  projectGpuDriven: (
    graph: RenderGraphBuilder<RenderPipelineFrame>,
  ) => RenderPipelineBuildContext<RenderPipelineFrame>['projectGpuDriven'] = () => () =>
    ok(undefined),
  context:
    | { readonly gtaoExecutionOverride?: 'fragment' | 'compute' }
    | ((
        graph: RenderGraphBuilder<RenderPipelineFrame>,
      ) => Partial<RenderPipelineBuildContext<RenderPipelineFrame>>) = {},
  featureContribution?: (
    graph: RenderGraphBuilder<RenderPipelineFrame>,
  ) => RenderPipelineBuildContext<RenderPipelineFrame>['contributeFeatures'],
) {
  const graph = new RenderGraphBuilder<RenderPipelineFrame>();
  const standardLighting = zeroStandardLighting({
    compute: input.lane.compute,
    storageBuffer: input.lane.storageBuffer,
  });
  if (!standardLighting.ok) return standardLighting;
  const importedHistory =
    input.camera.antialias === 'taa' ? createImportedHistory(graph) : undefined;
  const built = pipeline.build(
    {
      graph,
      standardLighting: standardLighting.value,
      capabilities: { rgba16floatRenderable: true },
      ...(importedHistory === undefined ? {} : { taaHistory: importedHistory }),
      projectGpuDriven: projectGpuDriven(graph),
      contributeFeatures: featureContribution?.(graph) ?? (() => ok(undefined)),
      ...(typeof context === 'function' ? context(graph) : context),
    },
    input,
  );
  if (!built.ok) return built;
  return graph.compile({
    device,
    surfaceSize: { width: input.surface.width, height: input.surface.height },
  });
}

function disabledDirectionalTopology(): RenderPipelineTopology {
  return topology('forgeax::standard', {
    shadow: {
      directional: 'disabled',
      pointCount: 0,
      pointFaceSize: 512,
      spotCount: 0,
    } as unknown as RenderPipelineTopology['shadow'],
  });
}

function disabledDirectionalVolumeTopology(lightKind: 'point' | 'spot'): RenderPipelineTopology {
  return topology('forgeax::standard', {
    shadow: {
      directional: 'disabled',
      spotMapSize: 1024,
      pointCount: 0,
      pointFaceSize: 512,
      spotCount: lightKind === 'spot' ? 1 : 0,
    },
    volumetricFog: {
      enabled: true,
      lightKind,
      lightEntity: 1,
      format: 'rgba8unorm',
      extent: { width: 8, height: 8, depth: 8 },
      froxelExtent: { width: 16, height: 16, depth: 8 },
      resolvedExtent: { width: 8, height: 8, depth: 1 },
    },
  });
}

function createImportedHistory(graph: RenderGraphBuilder<RenderPipelineFrame>) {
  const target = (
    label: string,
    format: 'rgba16float' | 'r8unorm' | 'rgba8unorm' = 'rgba16float',
  ) => {
    const texture = graph.importTexture(
      label,
      { format, size: 'surface', usage: 0x17 },
      (frame) => frame.outputTarget().texture,
    );
    if (!texture.ok) throw texture.error;
    const view = graph.importView(
      texture.value,
      { label: `${label}.view` },
      (frame) => frame.outputTarget().view,
    );
    if (!view.ok) throw view.error;
    return {
      texture: texture.value,
      view: view.value,
      format,
      sampleCount: 1 as const,
    };
  };
  return {
    currentColor: target('taa-history-current-color'),
    previousColor: target('taa-history-previous-color'),
    currentTemporal: target('taa-history-current-temporal'),
    previousTemporal: target('taa-history-previous-temporal'),
    currentStability: target('taa-history-current-stability', 'r8unorm'),
    previousStability: target('taa-history-previous-stability', 'r8unorm'),
    currentFlicker: target('taa-history-current-flicker', 'rgba8unorm'),
    previousFlicker: target('taa-history-previous-flicker', 'rgba8unorm'),
  };
}

describe('typed built-in pipeline topology', () => {
  it.each([
    false,
    true,
  ])('composites MSAA OIT onto the scene target needed by later writers (feature=%s)', async (sceneFeature) => {
    const compiled = compile(
      standardPipeline,
      topology('forgeax::standard', {
        standardProfile: { ...DEFAULT_STANDARD_PROFILE, renderPath: 'forward' },
        camera: { antialias: 'msaa', bloom: 'off' },
        transparency: { weightedBlended: true, residual: true },
      }),
      undefined,
      () => ({ hasFeatureWork: (_identity, placement) => sceneFeature && placement === 'scene' }),
    ).unwrap();
    try {
      const passes = compiled.inspect().passes;
      const colors = (name: string) =>
        passes
          .find((pass) => pass.name === name)
          ?.accesses.filter((access) => access.usage === 'color-attachment')
          .map((access) => access.resource);
      expect(colors('transparent')).toEqual(
        sceneFeature ? ['scene-color-msaa'] : ['scene-color-msaa', 'scene-color'],
      );
      expect(colors('oit-composite')).toEqual(
        sceneFeature ? ['scene-color-msaa', 'scene-color'] : ['scene-color'],
      );
    } finally {
      await compiled.retire();
    }
  });

  it.each([
    'forward',
    'deferred',
  ] as const)('places generic %s receiver composition after opaque lighting and before Water', async (renderPath) => {
    const compiled = compile(
      standardPipeline,
      topology('forgeax::standard', {
        standardProfile: { ...DEFAULT_STANDARD_PROFILE, renderPath },
        camera: { antialias: 'none' },
        water: true,
      }),
      undefined,
      (graph) => ({
        contributeFeatures: (projection) => {
          if (projection.placement !== 'before-medium') return ok(undefined);
          const color = projection.targets.find((target) => target.kind === 'scene-color');
          expect(color).toBeDefined();
          if (color === undefined) throw new Error('Missing lit opaque target');
          expect(
            projection.semanticTargets?.some((target) => target.format.startsWith('depth')),
          ).toBe(true);
          return graph.addRasterPass('generic-before-medium-receiver', {
            accesses: [{ resource: color.view, usage: 'color-attachment' }],
            colorAttachments: [{ view: color.view, loadOp: 'load', storeOp: 'store' }],
            encodeDirect: () => {},
          });
        },
      }),
    ).unwrap();
    const names = compiled.inspect().passes.map((pass) => pass.name);
    const receiver = names.indexOf('generic-before-medium-receiver');
    expect(receiver, JSON.stringify(names)).toBeGreaterThan(0);
    const opaque = names.findIndex(
      (name) => name === (renderPath === 'deferred' ? 'lighting' : 'main'),
    );
    expect(opaque, JSON.stringify(names)).toBeGreaterThanOrEqual(0);
    expect(receiver).toBeGreaterThan(opaque);
    const firstWater = names.indexOf('water-no-water-color-copy');
    expect(firstWater, JSON.stringify(names)).toBeGreaterThan(receiver);
    await compiled.retire();
  });
  it.each([
    'forward',
    'deferred',
  ] as const)('compiles native scene contribution through the real Standard %s pipeline', async (renderPath) => {
    const input = topology('forgeax::standard', {
      standardProfile: {
        ...DEFAULT_STANDARD_PROFILE,
        renderPath,
        ambientOcclusion: { enabled: true },
      },
      config: { ambientOcclusion: { enabled: true } },
      camera: { antialias: 'taa' },
      shadow: {
        directional: { mapSize: 1024, cascadeCount: 3 },
        spotMapSize: 1024,
        spotCount: 0,
        pointFaceSize: 512,
        pointCount: 0,
      },
    });
    // The same real Standard topology without a native contribution must compile.
    const ordinary = compile(standardPipeline, input);
    expect(ordinary.ok).toBe(true);
    if (ordinary.ok) await ordinary.value.retire();
    const execution: RenderFeaturePlanExecution = {
      featureIdentity: 'test.standard-native-view',
      scope: 'view:main',
      order: 0,
      placement: 'scene',
      passes: [],
    };
    const compiled = compile(standardPipeline, input, undefined, {}, (builder) =>
      standardFeatureContribution({
        // No shader/binding execution is needed to test the actual graph ports.
        internals: { device } as RenderSystemInternals,
        frameState: { frameNumber: 1 } as RenderFrameState,
        builder,
        projectedFeaturePlans: [execution],
        featurePostProcessEntries: new Map(),
        fullscreenFeatureIds: new Set(),
        featureProjection: createRenderFeatureProjectionState(),
        sceneDataDepthViews: new Map(),
        transientViews: new Set([execution.featureIdentity]),
        transientSlots: new Map(),
        sceneInputs: undefined,
        surfaceSize: { width: input.surface.width, height: input.surface.height },
        reportError: (error) => {
          throw error;
        },
      }),
    );
    if (!compiled.ok) expect(compiled.ok).toBe(true);
    if (compiled.ok) await compiled.value.retire();
  });
  it.each([
    false,
    true,
  ])('prepares Forward Water motion only when demanded (%s)', async (motionBlur) => {
    let builtGraph: RenderGraphBuilder<RenderPipelineFrame> | undefined;
    const compiled = compile(
      standardPipeline,
      topology('forgeax::standard', {
        camera: { antialias: 'msaa' },
        water: true,
        temporal: { taa: false, motionBlur },
      }),
      undefined,
      (graph) => {
        builtGraph = graph;
        return {};
      },
    ).unwrap();
    if (builtGraph === undefined) throw new Error('missing Standard graph');
    const module = (await rhi.createShaderModule(device, { code: CPU_SETUP_SHADER })).unwrap();
    const fixture = cpuSetupFixture(device, module);
    const entry = fixture.add({ entity: 1, submeshes: 1 });
    entry.source.material.adopt({
      ...entry.source.material.snapshot,
      renderState: { alphaToCoverageEnabled: true },
    });
    Object.assign(entry.source, {
      pipelinePreparation: [
        {
          materialHandle: 7,
          passIndex: 0,
          tags: { LightMode: 'Forward' },
          materialShaderId: entry.source.material.snapshot.materialShaderId,
          vertexEntry: 'vs_main',
          fragmentEntry: 'fs_main',
        },
      ],
    });
    Object.assign(fixture.c, { pipelinePreparationEntries: [entry] });
    fixture.acceptMaterials();
    const lookup = vi.spyOn(fixture.c.runtime, 'getMaterialShaderPipelineEntry');
    try {
      for (const prepare of scenePipelinePreparations(builtGraph)) prepare(fixture.c, new Map());
      expect(lookup.mock.calls.some((args) => args[6] === 'temporal')).toBe(motionBlur);
      expect(lookup.mock.calls.some((args) => args[19] === 'fs_ao_input_msaa')).toBe(false);
      const inspection = compiled.inspect();
      const order = inspection.passes.map(({ name }) => name);
      if (motionBlur) {
        expect(order).toContain('standard-depth-velocity');
        expect(order.indexOf('standard-depth-velocity')).toBeLessThan(order.indexOf('main'));
        expect(order).not.toContain('standard-scene-data');
      }
      const resources = inspection.resources.map(({ label }) => label);
      expect(resources.includes('water-opaque-temporal-msaa')).toBe(motionBlur);
      expect(resources.includes('standard-scene-temporal')).toBe(motionBlur);
      const resolve = inspection.passes.find(
        ({ name }) => name === 'water-opaque-msaa-surface-resolve',
      );
      expect(
        resolve?.accesses
          .filter(({ usage }) => usage === 'color-attachment')
          .map(({ resource }) => resource),
      ).toEqual(
        motionBlur
          ? ['water-opaque-selected-sample', 'standard-scene-temporal', 'water-opaque-raw-depth']
          : ['water-opaque-selected-sample', 'water-opaque-raw-depth'],
      );
    } finally {
      lookup.mockRestore();
      fixture.dispose();
      await compiled.retire();
    }
  });
  it.each([
    false,
    true,
  ])('keeps matched opaque samples through the real 4x Water/Fog caller (underwater=%s)', (underwater) => {
    const ssr = admitSsrSpatial({
      camera: {
        projection: 'perspective',
        near: 0.1,
        far: 100,
        screenSpaceReflection: {
          maxDistance: 12,
          thickness: 0.2,
          maxRoughness: 0.65,
        },
      },
      environment: {
        lane: 'forward',
        pairedMsaaSurface: true,
        m0: { status: 'admitted' },
        sceneInputs: true,
        temporal: true,
        reflectionFallback: true,
        capabilities: {
          compute: true,
          storageTexture: true,
          rgba16floatRenderable: true,
          r32floatSampledStorage: true,
        },
      },
    });
    expect(ssr.status).toBe('admitted');
    const compiled = compile(
      standardPipeline,
      topology('forgeax::standard', {
        camera: { antialias: 'msaa', bloom: 'off' },
        water: true,
        waterView: { kind: 'available', underwater },
        analyticFog: true,
        unfoggedOpaque: true,
        reflectionFallback: { enabled: true },
        ssr,
      }),
    ).unwrap();
    const info = compiled.inspect();
    const names = info.passes.map((pass) => pass.name);
    const pass = (name: string) => info.passes.find((entry) => entry.name === name);
    const resource = (label: string) => info.resources.find((entry) => entry.label === label);
    for (const label of ['scene-color-msaa', 'scene-depth', 'water-opaque-temporal-msaa']) {
      expect(resource(label)?.descriptor).toMatchObject({ sampleCount: 4 });
    }
    expect(names).not.toContain('water-opaque-normal-msaa');
    expect(resource('water-opaque-normal-msaa')).toBeUndefined();
    expect(resource('water-opaque-normal')).toBeUndefined();
    for (const label of [
      'water-opaque-selected-sample',
      'standard-scene-temporal',
      'water-opaque-raw-depth',
      'water-opaque-depth',
      'water-opaque-nearest-color',
    ]) {
      expect(resource(label)?.descriptor).toMatchObject({ sampleCount: 1 });
    }
    expect(resource('water-prepass-depth')).toBeUndefined();
    expect(resource('water-mask')).toBeUndefined();
    expect(resource('water-nearest-raw-depth')).toBeUndefined();
    expect(names).not.toContain('water-depth-prepass');
    expect(names).not.toContain('water-depth-copy');
    expect(resource('water-opaque-depth')?.descriptor).toMatchObject({
      format: 'depth32float-stencil8',
    });
    expect(names.filter((name) => name === 'water-opaque-msaa-surface-resolve')).toHaveLength(1);
    expect(names).not.toContain('g-buffer');
    expect(names).not.toContain('analytic-fog');
    expect(names).not.toContain('main-unfogged');
    expect(names.indexOf('water-opaque-msaa-surface-resolve')).toBeGreaterThan(
      names.indexOf('main'),
    );
    expect(pass('main')?.accesses).toContainEqual({
      resource: 'scene-color-msaa',
      usage: 'color-attachment',
    });
    expect(pass('water-opaque-msaa-surface-resolve')?.accesses).toEqual(
      expect.arrayContaining([
        { resource: 'scene-depth', usage: 'sampled-read' },
        { resource: 'water-opaque-temporal-msaa', usage: 'sampled-read' },
        { resource: 'water-opaque-depth', usage: 'depth-stencil-write' },
      ]),
    );
    const gather = pass('water-opaque-msaa-color-resolve');
    expect(gather?.accesses).toContainEqual({
      resource: 'water-opaque-selected-sample',
      usage: 'sampled-read',
    });
    expect(gather?.accesses).toContainEqual({
      resource: 'scene-color-msaa',
      usage: 'sampled-read',
    });
    expect(gather?.accesses.some((access) => access.resource.includes('depth'))).toBe(false);
    expect(names.indexOf('water-opaque-msaa-surface-resolve')).toBeLessThan(
      names.indexOf('transparent'),
    );
    expect(names.indexOf('main')).toBeLessThan(names.indexOf('transparent'));
    if (underwater) {
      expect(pass('transparent')?.accesses).toContainEqual({
        resource: 'scene-color-msaa',
        usage: 'color-attachment',
      });
      expect(names.indexOf('transparent')).toBeLessThan(
        names.indexOf('water-opaque-msaa-color-resolve'),
      );
    } else {
      expect(pass('transparent')?.accesses).toContainEqual({
        resource: 'scene-color',
        usage: 'color-attachment',
      });
      expect(names.indexOf('transparent')).toBeGreaterThan(names.indexOf('water-slw-inner-color'));
    }
    expect(names.indexOf('water-opaque-msaa-color-resolve')).toBeLessThan(
      names.indexOf('water-no-water-color-copy'),
    );
    expect(pass('water-no-water-color-copy')?.accesses).toEqual([
      { resource: 'water-opaque-nearest-color', usage: 'copy-src' },
      { resource: 'water-no-water-color-hdr', usage: 'copy-dst' },
    ]);
    expect(pass('water-slw-inner-color')?.accesses).toContainEqual({
      resource: 'water-no-water-color-hdr',
      usage: 'sampled-read',
    });
    expect(pass('water-slw-inner-color')?.accesses).toContainEqual({
      resource: 'scene-color',
      usage: 'color-attachment',
    });
    expect(resource('water-no-water-display-hdr')).toBeUndefined();
    expect(resource('water-slw-optics-hdr')).toBeUndefined();
    expect(names).not.toContain('water-reflection-composite');
    expect(names).not.toContain('water-ssr-trace');
    expect(names).not.toContain('water-slw-current-scene');
    expect(names).not.toContain('water-hzb-seed');
  });

  it.each([
    false,
    true,
  ])('renders single-sample Forward Water with optical depth and motion (SSR=%s)', (inlineSsr) => {
    const compiled = compile(
      standardPipeline,
      topology('forgeax::standard', {
        camera: { antialias: 'taa', bloom: 'off' },
        water: true,
        inlineSsr,
        config: { ambientOcclusion: { enabled: true, method: 'ssao' } },
        waterView: { kind: 'available', underwater: false },
      }),
    ).unwrap();
    const info = compiled.inspect();
    const names = info.passes.map((pass) => pass.name);
    expect(names).toContain('main');
    expect(names).not.toContain('g-buffer');
    expect(names).toContain('water-slw-inner-color');
    expect(names).not.toContain('water-reflection-composite');
    expect(names).toContain('transparent');
    expect(names.indexOf('water-slw-inner-color')).toBeLessThan(names.indexOf('transparent'));
    expect(names).not.toContain('water-ssr-trace');
    const color = info.passes.find((pass) => pass.name === 'water-slw-inner-color');
    expect(color?.accesses).toContainEqual({
      resource: 'water-no-water-raw-depth',
      usage: 'sampled-read',
    });
    expect(color?.accesses.some(({ resource }) => resource === 'hzb')).toBe(inlineSsr);
    expect(info.resources.filter(({ label }) => label === 'hzb')).toHaveLength(1);
    expect(info.resources.find(({ label }) => label === 'water-hzb')).toBeUndefined();
    expect(color?.accesses).toContainEqual({
      resource: 'scene-velocity',
      usage: 'color-attachment',
    });
    expect(info.resources.find(({ label }) => label === 'water-no-water-depth')).toBeUndefined();
    expect(info.resources.find(({ label }) => label === 'water-prepass-depth')).toBeUndefined();
    expect(info.resources.find(({ label }) => label === 'water-mask')).toBeUndefined();
    expect(info.resources.find(({ label }) => label === 'water-nearest-raw-depth')).toBeUndefined();
    expect(names).not.toContain('water-depth-copy');
    expect(names).not.toContain('water-depth-prepass');
    expect(names).toContain('water-opaque-motion');
    expect(names).toContain('water-transmission-reactivity');
    expect(names.indexOf('water-opaque-motion')).toBeLessThan(
      names.indexOf('water-slw-inner-color'),
    );
    expect(names.indexOf('water-slw-inner-color')).toBeLessThan(
      names.indexOf('water-transmission-reactivity'),
    );
    expect(info.resources.find(({ label }) => label === 'water-wpo-velocity')).toBeUndefined();
    expect(names).not.toContain('water-scene-temporal');
    expect(names).not.toContain('standard-scene-data');
    expect(info.passes.find(({ name }) => name === 'taa-resolve')?.accesses).toEqual(
      expect.arrayContaining([
        { resource: 'scene-velocity', usage: 'sampled-read' },
        { resource: 'scene-depth', usage: 'sampled-read' },
      ]),
    );
  });
  it.each([
    { width: 800, postWriter: false, shared: true },
    { width: 801, postWriter: false, shared: false },
    { width: 800, postWriter: true, shared: false },
  ])('selects the bloom half image at width $width with postWriter=$postWriter', ({
    width,
    postWriter,
    shared,
  }) => {
    const input = topology('forgeax::standard', {
      camera: { antialias: 'none' },
      surface: { width, height: 600, storageFormat: 'bgra8unorm', viewFormat: 'bgra8unorm-srgb' },
    });
    const graph = compile(standardPipeline, input, undefined, (builder) => ({
      ...importSsrSceneColorTargets(builder, width, 600).unwrap(),
      hasFeatureWork: () => postWriter,
    }))
      .unwrap()
      .inspect();
    expect(graph.passes.some(({ name }) => name === 'post-scene-color-half')).toBe(!shared);
    expect(
      graph.passes.some(
        ({ name, accesses }) =>
          name.startsWith('bloom-') &&
          accesses.some(
            ({ resource, usage }) =>
              resource === (shared ? 'ssr-scene-color-output' : 'post-scene-color-half') &&
              usage === 'sampled-read',
          ),
      ),
    ).toBe(true);
  });

  it.each([
    { execution: 'compute', antialias: 'taa' },
    { execution: 'fragment', antialias: 'none' },
    { execution: 'manual', antialias: 'none' },
  ] as const)('meters post-motion HDR for $execution with AA=$antialias and keeps SSR pre-motion', ({
    execution,
    antialias,
  }) => {
    const autoExposure = execution !== 'manual';
    const compute = execution !== 'fragment';
    const compiled = compile(
      standardPipeline,
      topology('forgeax::standard', {
        camera: {
          antialias,
          depthOfField: { blurSide: 'both', useNear: true, useFar: true },
        },
        temporal: { taa: antialias === 'taa', motionBlur: true },
        lane: { compute, storageBuffer: compute, multisample: true, maxColorAttachments: 8 },
        output: { autoExposure, colorLut: false, colorLutStrength: 0 },
      }),
      undefined,
      (graph) => ({
        camera: { depthOfField: DEFAULT_DEPTH_OF_FIELD_PARAMS },
        ...(execution === 'manual'
          ? {}
          : {
              standardOutput: {
                autoExposure: importAutoExposureGraphResources(graph, execution).unwrap(),
              },
            }),
        ...(antialias === 'taa'
          ? {}
          : {
              ssrSceneColorOutput: createRenderPipelineTarget(graph, 'ssr-color-output', {
                format: 'rgba16float',
                size: 'surface',
                domain: 'linear-hdr',
              }).unwrap(),
            }),
      }),
    );
    const info = compiled.unwrap().inspect();
    const names = info.passes.map((pass) => pass.name);
    const focus = names.indexOf('dof-composite');
    const motion = names.indexOf('motion-blur');
    const bloom = names.findIndex((name) => name.startsWith('bloom-'));
    expect(focus).toBeGreaterThan(-1);
    const preMotion = antialias === 'taa' ? 'taa-history-current-color' : 'dof-composite';
    const snapshot = names.indexOf('ssr-scene-color-history');
    if (antialias === 'taa') {
      const resolved = names.indexOf('taa-resolve');
      expect(resolved).toBeGreaterThan(focus);
      expect(motion).toBeGreaterThan(resolved);
      expect(snapshot).toBe(-1);
    } else {
      expect(snapshot).toBeGreaterThan(focus);
      expect(motion).toBeGreaterThan(snapshot);
      expect(info.passes[snapshot]?.accesses).toEqual([
        { resource: preMotion, usage: 'sampled-read' },
        { resource: 'ssr-color-output', usage: 'color-attachment' },
      ]);
    }
    expect(bloom).toBeGreaterThan(motion);
    expect(info.passes[motion]?.accesses).toContainEqual({
      resource: preMotion,
      usage: 'sampled-read',
    });
    if (execution === 'manual') {
      expect(names.some((name) => name.startsWith('auto-exposure-'))).toBe(false);
    } else {
      const meter = names.indexOf(
        execution === 'compute' ? 'auto-exposure-meter' : 'auto-exposure-classify',
      );
      expect(info.passes[meter]?.accesses).toContainEqual({
        resource: 'motion-blurred-color',
        usage: 'sampled-read',
      });
      expect(meter).toBeGreaterThan(motion);
      expect(bloom).toBeGreaterThan(meter);
    }
  });
  it.each([
    'compute',
    'fragment',
  ] as const)('shares one half-resolution scene color between UE exposure and Bloom on %s', (execution) => {
    const compute = execution === 'compute';
    const info = compile(
      standardPipeline,
      topology('forgeax::standard', {
        camera: { antialias: 'none' },
        lane: { compute, storageBuffer: compute, multisample: true, maxColorAttachments: 8 },
        surface: {
          width: 801,
          height: 601,
          storageFormat: 'bgra8unorm',
          viewFormat: 'bgra8unorm-srgb',
        },
        output: {
          autoExposure: true,
          autoExposureHalfRes: true,
          colorLut: false,
          colorLutStrength: 0,
        },
      }),
      undefined,
      (graph) => ({
        standardOutput: {
          autoExposure: importAutoExposureGraphResources(graph, execution).unwrap(),
        },
      }),
    )
      .unwrap()
      .inspect();
    const half = 'post-scene-color-half';
    expect(info.resources.find(({ label }) => label === half)?.descriptor).toMatchObject({
      width: 401,
      height: 301,
      format: 'rgba16float',
    });
    expect(
      info.passes.filter(({ accesses }) =>
        accesses.some(({ resource, usage }) => resource === half && usage === 'color-attachment'),
      ),
    ).toHaveLength(1);
    const meter = execution === 'compute' ? 'auto-exposure-meter' : 'auto-exposure-classify';
    for (const name of [meter, 'bloom-horizontal-0']) {
      expect(info.passes.find((pass) => pass.name === name)?.accesses).toContainEqual({
        resource: half,
        usage: 'sampled-read',
      });
    }
  });
  it.each([
    'none',
    'msaa',
    'taa',
  ] as const)('schedules LightShafts only when admitted, before the temporal resolve (%s)', (antialias) => {
    const lightShaftPasses = [
      'standard-light-shafts-mask',
      'standard-light-shafts-fine',
      'standard-light-shafts-blur',
      'standard-light-shafts',
    ];
    const passNames = (lightShafts: boolean) =>
      compile(
        standardPipeline,
        topology('forgeax::standard', {
          camera: {
            antialias,
            ...(lightShafts ? { lightShafts: true } : {}),
            depthOfField: { blurSide: 'far', useNear: false, useFar: true },
          },
        }),
        undefined,
        () => ({ camera: { depthOfField: DEFAULT_DEPTH_OF_FIELD_PARAMS } }),
      )
        .unwrap()
        .inspect();
    const absent = passNames(false);
    expect(absent.passes.filter(({ name }) => name.includes('light-shafts'))).toEqual([]);
    expect(absent.resources.filter(({ label }) => label.includes('light-shafts'))).toEqual([]);
    const info = passNames(true);
    const names = info.passes.map((pass) => pass.name);
    const indices = lightShaftPasses.map((name) => names.indexOf(name));
    expect(indices.every((index) => index > -1)).toBe(true);
    expect(indices).toEqual([...indices].sort((a, b) => a - b));
    const pass = (name: string) => info.passes.find((candidate) => candidate.name === name);
    // DoF result feeds the mask and the composite; the composite feeds the resolve.
    expect(pass('standard-light-shafts-mask')?.accesses).toContainEqual({
      resource: 'dof-composite',
      usage: 'sampled-read',
    });
    expect(pass('standard-light-shafts')?.accesses).toEqual(
      expect.arrayContaining([
        { resource: 'dof-composite', usage: 'sampled-read' },
        { resource: 'standard-light-shafts-blur', usage: 'sampled-read' },
        { resource: 'standard-light-shafts', usage: 'color-attachment' },
      ]),
    );
    const mask = info.resources.find(({ label }) => label === 'standard-light-shafts-mask');
    expect(mask?.descriptor).toMatchObject({ width: 400, height: 300, format: 'rgba16float' });
    if (antialias === 'taa') {
      const resolve = names.indexOf('taa-resolve');
      expect(resolve).toBeGreaterThan(names.indexOf('standard-light-shafts'));
      expect(info.passes[resolve]?.accesses).toContainEqual({
        resource: 'standard-light-shafts',
        usage: 'sampled-read',
      });
    }
    const bloom = names.findIndex((name) => name.startsWith('bloom-'));
    expect(bloom).toBeGreaterThan(names.indexOf('standard-light-shafts'));
  });
  it('schedules LightShafts on the Deferred lane after its lighting', () => {
    const info = compile(
      standardPipeline,
      topology('forgeax::standard', {
        camera: { antialias: 'none', lightShafts: true },
        standardProfile: { ...DEFAULT_STANDARD_PROFILE, renderPath: 'deferred' },
      }),
    )
      .unwrap()
      .inspect();
    const names = info.passes.map((pass) => pass.name);
    expect(info.passes.find(({ name }) => name === 'standard-light-shafts-mask')).toBeDefined();
    const lighting = names.findIndex((name) => name.includes('deferred'));
    expect(lighting).toBeGreaterThan(-1);
    expect(names.indexOf('standard-light-shafts-mask')).toBeGreaterThan(lighting);
  });
  it('drops LightShafts with the other HDR-only stages on an LDR camera', () => {
    const info = compile(
      standardPipeline,
      topology('forgeax::standard', {
        camera: { antialias: 'none', tonemap: 'none', bloom: 'off', lightShafts: true },
      }),
    )
      .unwrap()
      .inspect();
    expect(info.passes.filter(({ name }) => name.includes('light-shafts'))).toEqual([]);
  });
  it('routes generic post writers to the current DoF result consumed by Bloom', () => {
    const compiled = compile(
      standardPipeline,
      topology('forgeax::standard', {
        camera: {
          antialias: 'none',
          depthOfField: { blurSide: 'both', useNear: true, useFar: true },
        },
      }),
      undefined,
      (graph) => ({
        camera: { depthOfField: DEFAULT_DEPTH_OF_FIELD_PARAMS },
        contributeFeatures: (projection) => {
          if (projection.placement !== undefined) return ok(undefined);
          const color = projection.targets.find((target) => target.kind === 'scene-color');
          if (color === undefined) throw new Error('missing current post target');
          return graph.addRasterPass('generic-post-writer', {
            accesses: [{ resource: color.view, usage: 'color-attachment' }],
            colorAttachments: [{ view: color.view, loadOp: 'load', storeOp: 'store' }],
            encodeDirect: () => {},
          });
        },
      }),
    ).unwrap();
    const info = compiled.inspect();
    expect(info.passes.find((pass) => pass.name === 'generic-post-writer')?.accesses).toEqual([
      { resource: 'dof-composite', usage: 'color-attachment' },
    ]);
    const names = info.passes.map((pass) => pass.name);
    expect(names.indexOf('generic-post-writer')).toBeGreaterThan(names.indexOf('dof-composite'));
    expect(names.indexOf('bloom-horizontal-0')).toBeGreaterThan(
      names.indexOf('generic-post-writer'),
    );
  });
  it('defaults final output dither on and accepts an asset-level opt-out', () => {
    expect(resolveOutputDither(undefined)).toBe(true);
    expect(resolveOutputDither({})).toBe(true);
    expect(resolveOutputDither({ outputDither: true })).toBe(true);
    expect(resolveOutputDither({ outputDither: false })).toBe(false);
  });

  it('omits every Directional shadow graph resource and pass when disabled', () => {
    const compiled = compile(standardPipeline, disabledDirectionalTopology());
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const info = compiled.value.inspect();
    expect(info.resources.some((resource) => resource.label === 'directional-shadow-depth')).toBe(
      false,
    );
    expect(
      info.passes.some(
        (pass) =>
          pass.name.startsWith('shadowCascade') || pass.name === 'directional-shadow-observation',
      ),
    ).toBe(false);
    const main = info.passes.find((pass) => pass.name === 'main');
    expect(main?.accesses.some((access) => access.resource === 'directional-shadow-depth')).toBe(
      false,
    );
  });

  it('falsifies a test-only shadow-off topology that still builds a Directional pass', () => {
    const compiled = compile(standardPipeline, disabledDirectionalTopology());
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const count = compiled.value
      .inspect()
      .passes.filter(
        (pass) =>
          pass.name.startsWith('shadowCascade') || pass.name === 'directional-shadow-observation',
      ).length;
    const expected = process.env.FALSIFY === 'shadow-off-still-builds-pass' ? 1 : 0;
    expect(count).toBe(expected);
  });

  it.each([
    'point',
    'spot',
  ] as const)('keeps %s volumetric fog graphable when directional shadows are disabled', (lightKind) => {
    const compiled = compile(standardPipeline, disabledDirectionalVolumeTopology(lightKind));
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const info = compiled.value.inspect();
    expect(info.resources.some((resource) => resource.label === 'directional-shadow-depth')).toBe(
      false,
    );
    expect(info.passes.some((pass) => pass.name === 'volume-inject')).toBe(true);
    expect(
      info.passes.some(
        (pass) =>
          pass.name.startsWith('shadowCascade') || pass.name === 'directional-shadow-observation',
      ),
    ).toBe(false);
  });

  it('derives topology only from prepared transport facts', () => {
    const frame: StandardLightFrame = {
      directional: undefined,
      local: [{ kind: 'point', shadowed: false, position: vec3.create(0, 0, -4), range: 2 }],
      view: mat4.lookAt(mat4.create(), [0, 0, 0], [0, 0, -1], [0, 1, 0]),
      projection: mat4.perspective(mat4.create(), Math.PI / 3, 1, 0.1, 100),
      near: 0.1,
      far: 100,
      grid: { x: 4, y: 3, z: 4 },
      lightCount: 32,
      renderPath: 'forward',
    };
    const prepared = prepareStandardLighting(frame);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    const transport = selectStandardClusterTransport(
      { compute: true, storageBuffer: true, membershipPipelineReady: true },
      prepared.value,
    );
    expect(transport.ok).toBe(true);
    if (!transport.ok) return;
    const derived = deriveStandardTopologyInput({
      prepared: prepared.value,
      kind: 'clustered',
      transport: transport.value,
    });
    expect(derived.ok).toBe(true);
    if (!derived.ok) return;
    expect(derived.value.kind).toBe('clustered');
    if (derived.value.kind !== 'clustered') return;
    expect(derived.value.transport.kind).toBe('compute-storage');
    expect(derived.value.prepared).toBe(prepared.value);
  });

  it('admits the complete local-light corpus through the no-storage texture transport', () => {
    const make = (count: number, kind: 'point' | 'spot' = 'point', shadowed = false) => {
      const prepared = prepareStandardLighting({
        directional: undefined,
        local: Array.from({ length: count }, (_, index) => ({
          kind,
          shadowed,
          position: vec3.create(index, 0, -4),
          range: 2,
        })),
        view: mat4.create(),
        projection: mat4.create(),
        near: 0.1,
        far: 100,
        grid: { x: 4, y: 3, z: 4 },
        lightCount: 32,
        renderPath: 'forward',
      });
      if (!prepared.ok) throw prepared.error;
      const transport = selectStandardClusterTransport(
        {
          compute: false,
          storageBuffer: false,
          maxTextureDimension2D: 4096,
          membershipPipelineReady: false,
        },
        prepared.value,
      );
      if (!transport.ok) throw transport.error;
      return deriveStandardTopologyInput({
        kind: 'clustered',
        prepared: prepared.value,
        transport: transport.value,
      });
    };
    expect(make(1).ok).toBe(true);
    expect(make(4).ok).toBe(true);
    expect(make(0).ok).toBe(true);
    expect(make(5).ok).toBe(true);
    expect(make(1, 'spot').ok).toBe(true);
    expect(make(1, 'point', true).ok).toBe(true);
    const one = make(1);
    const four = make(4);
    if (!one.ok || !four.ok) return;
    expect(standardLightingTopologySignature(one.value)).toBe(
      standardLightingTopologySignature(four.value),
    );
  });

  it('keeps graph identity stable for per-frame light movement and count changes', () => {
    const make = (localCount: number) => {
      const prepared = prepareStandardLighting({
        directional: undefined,
        local: Array.from({ length: localCount }, (_, index) => ({
          kind: index % 2 === 0 ? ('point' as const) : ('spot' as const),
          shadowed: false,
          position: vec3.create(index, 0, -4),
          range: 2,
        })),
        view: mat4.create(),
        projection: mat4.create(),
        near: 0.1,
        far: 100,
        grid: { x: 4, y: 3, z: 4 },
        lightCount: 32,
        renderPath: 'forward',
      });
      if (!prepared.ok) throw prepared.error;
      const transport = selectStandardClusterTransport(
        { compute: true, storageBuffer: true, membershipPipelineReady: true },
        prepared.value,
      );
      if (!transport.ok) throw transport.error;
      const input = deriveStandardTopologyInput({
        kind: 'clustered',
        prepared: prepared.value,
        transport: transport.value,
      });
      if (!input.ok) throw input.error;
      return input.value;
    };
    expect(standardLightingTopologySignature(make(1))).toBe(
      standardLightingTopologySignature(make(2)),
    );
    const empty = noLocalStandardLighting();
    expect(empty.ok).toBe(true);
    if (!empty.ok) return;
    expect(standardLightingTopologySignature(make(1))).not.toBe(
      standardLightingTopologySignature(empty.value),
    );
    expect(standardLightingTopologySignature(undefined)).not.toBe(
      standardLightingTopologySignature(empty.value),
    );
  });

  it('keeps the clustered graph and ABI stable across local-light 1 to 0 to 1', () => {
    const capabilities = { compute: true, storageBuffer: true };
    const one = zeroStandardLighting(capabilities, 1);
    const zero = zeroStandardLighting(capabilities, 0);
    const oneAgain = zeroStandardLighting(capabilities, 1);
    expect(one.ok && zero.ok && oneAgain.ok).toBe(true);
    if (!one.ok || !zero.ok || !oneAgain.ok) return;
    expect(one.value.kind).toBe('clustered');
    expect(zero.value.kind).toBe('clustered');
    expect(oneAgain.value.kind).toBe('clustered');
    expect(standardLightingTopologySignature(zero.value)).toBe(
      standardLightingTopologySignature(one.value),
    );
    expect(standardLightingTopologySignature(oneAgain.value)).toBe(
      standardLightingTopologySignature(one.value),
    );

    const graph = new RenderGraphBuilder<RenderPipelineFrame>();
    const built = standardPipeline.build(
      {
        graph,
        standardLighting: zero.value,
        capabilities: { rgba16floatRenderable: true },
        projectGpuDriven: () => ok(undefined),
        contributeFeatures: () => ok(undefined),
      },
      topology('forgeax::standard', {
        shadow: {
          directional: 'disabled',
          pointCount: 0,
          pointFaceSize: 512,
          spotCount: 0,
        } as unknown as RenderPipelineTopology['shadow'],
        camera: { tonemap: 'none', antialias: 'none', bloom: 'off' },
      }),
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const compiled = graph.compile({ device, surfaceSize: { width: 800, height: 600 } });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const info = compiled.value.inspect();
    expect(info.passes.map((pass) => pass.name)).toContain('cluster-membership-producer');
    expect(info.resources.map((resource) => resource.label)).toContain('hdrp-light-data');
  });

  it('evaluates Cluster membership from the current frame, not graph-build light count', () => {
    const one = zeroStandardLighting({ compute: true, storageBuffer: true }, 1);
    const zero = zeroStandardLighting({ compute: true, storageBuffer: true }, 0);
    expect(one.ok && zero.ok).toBe(true);
    if (!one.ok || !zero.ok) return;
    const asFrame = (standardLighting: typeof one.value) =>
      ({ standardLighting }) as unknown as RenderPipelineFrame;
    expect(shouldExecuteStandardClusterMembershipPass(asFrame(zero.value))).toBe(false);
    expect(shouldExecuteStandardClusterMembershipPass(asFrame(one.value))).toBe(true);
    expect(shouldExecuteStandardClusterMembershipPass(asFrame(zero.value))).toBe(false);
  });

  it('rejects raw capability and light data at the topology adapter boundary', () => {
    const empty = zeroStandardLighting({ compute: true, storageBuffer: true });
    expect(empty.ok).toBe(true);
    if (!empty.ok) return;
    expect(empty.value.kind).toBe('clustered');
    if (empty.value.kind !== 'clustered') return;
    const derived = deriveStandardTopologyInput({
      kind: 'clustered',
      prepared: empty.value.prepared,
      transport: empty.value.transport,
      lights: [],
    } as unknown as Parameters<typeof deriveStandardTopologyInput>[0]);
    expect(derived.ok).toBe(false);
    if (derived.ok) return;
    expect(derived.error.code).toBe('topology-input-invalid');
  });

  it('accepts an explicit no-local topology without allocating Cluster resources', () => {
    const standardLighting = noLocalStandardLighting();
    expect(standardLighting.ok).toBe(true);
    if (!standardLighting.ok) return;
    const graph = new RenderGraphBuilder<RenderPipelineFrame>();
    const built = standardPipeline.build(
      {
        graph,
        standardLighting: standardLighting.value,
        capabilities: { rgba16floatRenderable: false },
        projectGpuDriven: () => ok(undefined),
        contributeFeatures: () => ok(undefined),
      },
      topology('forgeax::standard', {
        config: { ambientOcclusion: { enabled: false } },
        lane: { compute: false, storageBuffer: false, multisample: false, maxColorAttachments: 4 },
        camera: { tonemap: 'none', antialias: 'none', bloom: 'off' },
      }),
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const compiled = graph.compile({ device, surfaceSize: { width: 800, height: 600 } });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const info = compiled.value.inspect();
    expect(info.passes.map((pass) => pass.name)).not.toContain('cluster-membership-producer');
    expect(info.resources.map((resource) => resource.label)).not.toContain('hdrp-light-data');
  });
  it('declares explicit output target domain and avoids alternate sRGB views', () => {
    const source = readFileSync(new URL('../render-pipeline.ts', import.meta.url), 'utf8');
    const postChainSource = readFileSync(
      new URL('../pipeline/standard-post.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('domain');
    expect(source).toContain("'display-encoded'");
    expect(postChainSource).toContain("'rgba16float'");
    expect(source).not.toContain('viewFormats: [topology.surface.viewFormat]');
  });

  it('uploads the current exposure, declared output extent and pass dither without editing camera bytes', async () => {
    const graph = new RenderGraphBuilder<RenderPipelineFrame>();
    const source = createRenderPipelineTarget(graph, 'fullscreen-source', {
      size: 'surface',
      format: 'rgba16float',
    }).unwrap();
    graph
      .addRasterPass('seed', {
        accesses: [{ resource: source.view, usage: 'color-attachment' }],
        colorAttachments: [{ view: source.view, loadOp: 'clear', storeOp: 'store' }],
        encodeDirect: () => {},
      })
      .unwrap();
    const output = (name: string, width: number) =>
      createRenderPipelineTarget(graph, name, {
        size: { width, height: 3 },
        format: 'rgba8unorm',
      }).unwrap();
    const first = output('first', 4);
    const second = output('second', 2);
    addTypedOutputTransformPass(graph, source, first, {
      name: 'current-dither',
      dither: currentOutputDither,
    }).unwrap();
    addTypedOutputTransformPass(graph, first, second, {
      name: 'without-dither',
      dither: false,
    }).unwrap();
    const compiled = graph.compile({ device, surfaceSize: { width: 4, height: 3 } }).unwrap();
    const layout = TONEMAP_PARAMS_LAYOUT;
    const params = new Uint8Array(layout.byteSize);
    const values = new DataView(params.buffer);
    const buffer = device.createBuffer({ size: layout.byteSize, usage: 0x48 }).unwrap();
    const captured: number[][] = [];
    const stages = new Set<ArrayBufferView | ArrayBuffer>();
    const write = device.queue.writeBuffer.bind(device.queue);
    const watch = vi
      .spyOn(device.queue, 'writeBuffer')
      .mockImplementation((target, offset, data, start, count) => {
        if (target === buffer && ArrayBuffer.isView(data)) {
          stages.add(data);
          const words = new DataView(data.buffer, data.byteOffset, data.byteLength);
          captured.push(
            [
              layout.exposureOffset,
              layout.outputWidthOffset,
              layout.outputHeightOffset,
              layout.ditherOffset,
            ].map((position) => words.getFloat32(position, true)),
          );
        }
        return write(target, offset, data, start, count);
      });
    const shader = {
      source: '',
      params: { byteSize: layout.byteSize, defaultValue: new Uint8Array(layout.byteSize) },
    };
    const frame = {
      runtime: {
        device,
        lookupPostProcess: () => shader,
        getPostProcessParamsBuffer: () => buffer,
        getPostProcessPipeline: () => null,
        errorRegistry: {
          fire: (error: Error) => {
            throw error;
          },
        },
      },
      postProcessParams: new Map([[STANDARD_OUTPUT_TRANSFORM_FEATURE_ID, params]]),
    };
    try {
      for (let i = 1; i <= 60; i++) {
        const dither = i % 2 === 0;
        const frameState = { installedPipelineConfig: { outputDither: dither } };
        values.setFloat32(layout.exposureOffset, i, true);
        const encoder = device.createCommandEncoder().unwrap();
        compiled
          .execute({ ...frame, frameState, encoder } as unknown as RenderPipelineFrame)
          .unwrap();
        device.queue.submit([encoder.finish().unwrap()]).unwrap();
        expect(captured.splice(0)).toEqual([
          [i, 4, 3, Number(dither)],
          [i, 2, 3, 0],
        ]);
        expect(values.getFloat32(layout.outputWidthOffset, true)).toBe(0);
        expect(values.getFloat32(layout.ditherOffset, true)).toBe(0);
      }
      expect(stages.size).toBe(2);
    } finally {
      watch.mockRestore();
      await compiled.retire();
      device.destroyBuffer(buffer).unwrap();
    }
  });

  it('keeps the admitted LUT topology linear until the single encoding writer', () => {
    const source = readFileSync(new URL('../pipeline/standard-post.ts', import.meta.url), 'utf8');
    const tone = source.indexOf("name: 'standard-tone'");
    const lut = source.indexOf("'standard-color-lut'");
    const fxaa = source.indexOf("name: 'fxaa'");
    const encoding = source.indexOf("'standard-output-encoding'");
    expect(tone).toBeGreaterThanOrEqual(0);
    expect(lut).toBeGreaterThan(tone);
    expect(fxaa).toBeGreaterThan(lut);
    expect(encoding).toBeGreaterThan(fxaa);
    expect(source).toContain("fragmentEntryPoint: 'fs_tone_only'");
    expect(source).toContain("fragmentEntryPoint: 'fs_encode_only'");
    expect(source).toContain("domain: 'linear-ldr'");
    const fxaaStage = source.slice(source.indexOf('function addFxaaStage'), fxaa);
    expect(fxaaStage).toContain('dither: compact ? route.outputDither : false');
    expect(source.slice(fxaa, encoding)).toContain('paramsTransform: () => FXAA_NO_DITHER_PARAMS');
  });

  it('declares stable JSON-safe output and observation inspection facts', () => {
    const source = readFileSync(new URL('../render-contract.ts', import.meta.url), 'utf8');
    for (const field of [
      'outputTransform',
      'displayEncoded',
      'intermediateFormat',
      'surfaceStorage',
      'surfaceDisplay',
      'endpoint',
      'capability',
      'observationId',
      'frameId',
    ]) {
      expect(source).toContain(field);
    }
    expect(source).toContain('readonly output: RenderOutputInspection;');
    expect(source).not.toContain('pixelPayload');
  });

  it('orders HDRP compute, g-buffer, shadow, SSAO, lighting, forward, observation, and output work', () => {
    const compiled = compile(
      standardPipeline,
      topology('forgeax::standard', {
        standardProfile: {
          ...DEFAULT_STANDARD_PROFILE,
          renderPath: 'deferred',
          ambientOcclusion: { enabled: true },
        },
      }),
    );
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const info = compiled.value.inspect();
    const names = info.passes.map((pass) => pass.name);
    const ordered = [
      'cluster-membership-producer',
      // Deferred shadows follow the g-buffer so final casters can test the
      // camera depth pyramid the g-buffer phases produce.
      'g-buffer',
      'shadowCascade0',
      'directional-shadow-observation',
      'hzb-seed',
      'ssao-half',
      'ssao-calc',
      'lighting',
      'forward',
      'linear-hdr-observation',
      'output-transform',
    ];
    for (let index = 1; index < ordered.length; index += 1) {
      expect(names.indexOf(ordered[index] ?? '')).toBeGreaterThan(
        names.indexOf(ordered[index - 1] ?? ''),
      );
    }
    expect(names.filter((name) => /^point-shadow-\d+-\d+$/.test(name))).toHaveLength(6);
    expect(names.filter((name) => name.startsWith('shadowCascade'))).toHaveLength(4);
    expect(names).toContain('directional-shadow-observation');
    expect(names).toContain('linear-hdr-observation');

    const membership = info.passes.find((pass) => pass.name === 'cluster-membership-producer');
    expect(membership?.kind).toBe('compute');
    expect(membership?.accesses).toContainEqual({
      resource: 'hdrp-light-index-list',
      usage: 'storage-write',
    });
    const lighting = info.passes.find((pass) => pass.name === 'lighting');
    expect(lighting?.accesses).toEqual(
      expect.arrayContaining([
        { resource: 'gbuffer-normal-roughness', usage: 'sampled-read' },
        { resource: 'gbuffer-albedo-metallic', usage: 'sampled-read' },
        { resource: 'gbuffer-dielectric-specular', usage: 'sampled-read' },
        { resource: 'gbuffer-lighting-context', usage: 'sampled-read' },
        { resource: 'hdrp-depth', usage: 'sampled-read' },
        { resource: 'ssao-calc', usage: 'sampled-read' },
        { resource: 'hdrp-scene-color', usage: 'color-attachment' },
      ]),
    );
  });

  it('produces Forward AO from a depth-only prepass on the no-storage lane', () => {
    const compiled = compile(
      standardPipeline,
      topology('forgeax::standard', {
        standardProfile: {
          ...DEFAULT_STANDARD_PROFILE,
          renderPath: 'forward',
          ambientOcclusion: { enabled: true },
        },
        lane: {
          compute: false,
          storageBuffer: false,
          multisample: false,
          maxColorAttachments: 1,
        },
      }),
    );
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const info = compiled.value.inspect();
    const names = info.passes.map((pass) => pass.name);
    expect(names.indexOf('standard-scene-surface-data')).toBeLessThan(names.indexOf('ssao-calc'));
    expect(names.indexOf('ssao-calc')).toBeLessThan(names.indexOf('main'));
    expect(names).not.toContain('ssao-cluster-pack');
    // AO is the only prepass consumer: depth only, normals reconstructed from it.
    expect(info.passes.find((pass) => pass.name === 'ssao-calc')?.accesses).toEqual(
      expect.arrayContaining([
        { resource: 'scene-depth', usage: 'sampled-read' },
        { resource: 'hzb', usage: 'sampled-read' },
        { resource: 'ssao-calc', usage: 'color-attachment' },
      ]),
    );
    expect(
      info.passes.find((pass) => pass.name === 'standard-scene-surface-data')?.accesses,
    ).not.toEqual(expect.arrayContaining([expect.objectContaining({ usage: 'color-attachment' })]));
    expect(info.passes.find((pass) => pass.name === 'main')?.accesses).toContainEqual({
      resource: 'ssao-calc',
      usage: 'sampled-read',
    });
    expect(
      info.resources.find((resource) => resource.label === 'standard-scene-surface-normal'),
    ).toBeUndefined();
    const depthResource = info.resources.find((resource) => resource.label === 'scene-depth');
    expect(depthResource?.derivedUsage).toBeDefined();
    expect((depthResource?.derivedUsage ?? 0) & GPU_TEXTURE_USAGE_COPY_SRC).toBe(0);
  });

  it.each([
    'contact',
    'capsules',
    'decals',
    'ssr',
    'scene-data-normal',
    'scene-data-depth',
    'compute-gtao',
  ] as const)('keeps Forward prepass colorless with a %s consumer', (reader) => {
    const ssr =
      reader === 'ssr'
        ? admitSsrSpatial({
            camera: {
              projection: 'perspective',
              near: 0.1,
              far: 100,
              screenSpaceReflection: {
                maxDistance: 12,
                thickness: 0.2,
                maxRoughness: 0.65,
              },
            },
            environment: {
              lane: 'forward',
              m0: { status: 'admitted' },
              sceneInputs: true,
              temporal: true,
              reflectionFallback: true,
              capabilities: {
                compute: true,
                storageTexture: true,
                rgba16floatRenderable: true,
                r32floatSampledStorage: true,
              },
            },
          })
        : undefined;
    if (ssr !== undefined) expect(ssr.status).toBe('admitted');
    const ambientOcclusion = { enabled: true, method: 'gtao' } as const;
    const compiled = compile(
      standardPipeline,
      topology('forgeax::standard', {
        standardProfile: {
          ...DEFAULT_STANDARD_PROFILE,
          renderPath: 'forward',
          ambientOcclusion,
        },
        config: { ambientOcclusion },
        ...(reader === 'contact' ? { forwardContactShadows: true } : {}),
        ...(reader === 'capsules' ? { forwardCapsuleShadows: true } : {}),
        ...(reader === 'decals' ? { projectedDecals: [[]] } : {}),
        ...(ssr === undefined
          ? {}
          : {
              ssr,
              reflectionFallback: { enabled: true },
              camera: { tonemap: 'aces-filmic', antialias: 'taa', bloom: 'off' },
            }),
        ...(reader === 'scene-data-normal'
          ? {
              sceneDataBindings: [
                { schema: SCENE_DATA_STANDARD_SURFACE_NORMAL_V1_SCHEMA, owners: [] },
              ],
            }
          : {}),
        ...(reader === 'scene-data-depth'
          ? {
              sceneDataBindings: [
                { schema: SCENE_DATA_STANDARD_SURFACE_DEPTH_V1_SCHEMA, owners: [] },
              ],
            }
          : {}),
      }),
      undefined,
      reader === 'compute-gtao' ? { gtaoExecutionOverride: 'compute' } : {},
    );
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const info = compiled.value.inspect();
    const normal = info.resources.find(
      (resource) => resource.label === 'standard-scene-surface-normal',
    );
    const primary = info.passes.find(
      (pass) =>
        pass.name === 'standard-scene-surface-data' || pass.name === 'standard-depth-prepass',
    );
    expect(normal).toBeUndefined();
    expect(primary).toBeDefined();
    expect(primary?.accesses).not.toContainEqual(
      expect.objectContaining({ usage: 'color-attachment' }),
    );
    if (reader === 'ssr') {
      expect(info.passes.find(({ name }) => name === 'main')?.accesses).toContainEqual({
        resource: 'reflection-surface-linear-hdr',
        usage: 'color-attachment',
      });
      expect(
        info.passes.find(({ name }) => name === 'ssr-forward-pack-surface')?.accesses,
      ).toContainEqual({
        resource: 'reflection-surface-linear-hdr',
        usage: 'sampled-read',
      });
    }
  });

  it('omits disabled Forward AO and keeps material-normal inputs independent of MSAA', () => {
    const plain = compile(
      standardPipeline,
      topology('forgeax::standard', {
        config: { ambientOcclusion: { enabled: false } },
      }),
    );
    expect(plain.ok).toBe(true);
    if (!plain.ok) return;
    const names = plain.value.inspect().passes.map((pass) => pass.name);
    for (const name of ['ssao-calc', 'ssao-blur']) expect(names).not.toContain(name);
    expect(names).toContain('main');
    expect(names).toContain('standard-scene-surface-data');

    const msaa = compile(
      standardPipeline,
      topology('forgeax::standard', {
        standardProfile: {
          ...DEFAULT_STANDARD_PROFILE,
          renderPath: 'forward',
          ambientOcclusion: { enabled: true },
        },
        camera: { antialias: 'msaa' },
      }),
    );
    expect(msaa.ok).toBe(true);
    if (!msaa.ok) return;
    const passes = msaa.value.inspect().passes.map((pass) => pass.name);
    expect(passes.filter((name) => name === 'ssao-calc')).toHaveLength(1);
    expect(passes.indexOf('standard-scene-surface-data')).toBeLessThan(passes.indexOf('main'));
    expect(passes).not.toContain('g-buffer');
    expect(passes).not.toContain('forward-ao-composite');
  });

  it.each([
    'none',
    'msaa',
    'msaa-fxaa',
  ] as const)('writes %s scene depth in Forward color with the shared prepass disabled', (antialias) => {
    const compiled = compile(
      standardPipeline,
      topology('forgeax::standard', {
        standardProfile: {
          ...DEFAULT_STANDARD_PROFILE,
          renderPath: 'forward',
          forwardPrepass: false,
          ambientOcclusion: { enabled: false },
        },
        camera: { antialias },
      }),
    );
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const info = compiled.value.inspect();
    expect(info.passes.some((pass) => pass.name === 'standard-scene-surface-data')).toBe(false);
    expect(info.passes.find((pass) => pass.name === 'main')?.accesses).toContainEqual({
      resource: 'scene-depth',
      usage: 'depth-stencil-write',
    });
    expect(
      info.resources.find((resource) => resource.label === 'scene-depth')?.descriptor,
    ).toMatchObject({ sampleCount: antialias === 'none' ? 1 : 4 });
    expect(info.passes.map((pass) => pass.name)).not.toContain('forward-depth-seed');
    expect(
      info.resources.some((resource) => resource.label === 'standard-scene-surface-depth'),
    ).toBe(false);
  });

  it.each([false, true])('reuses MSAA scene depth for inline SSR with AO=%s', (ao) => {
    const compiled = compile(
      standardPipeline,
      topology('forgeax::standard', {
        standardProfile: { ...DEFAULT_STANDARD_PROFILE, renderPath: 'forward' },
        camera: { antialias: 'msaa' },
        inlineSsr: true,
        config: { ambientOcclusion: { enabled: ao } },
      }),
      undefined,
      (graph) => {
        const format = 'rgba16float' as const;
        const texture = graph
          .importTexture(
            'previous-ssr-color',
            { format, size: { width: 400, height: 300 }, usage: 0x04 },
            (frame) => frame.outputTarget().texture,
          )
          .unwrap();
        return {
          ssrSceneColorHistory: {
            texture,
            view: graph.view(texture).unwrap(),
            format,
            sampleCount: 1 as const,
          },
        };
      },
    );
    if (!compiled.ok) throw compiled.error;
    const { passes, resources } = compiled.value.inspect();
    expect(passes.some((pass) => pass.name === 'standard-scene-surface-center')).toBe(false);
    expect(resources.find(({ label }) => label === 'scene-depth')).toMatchObject({
      descriptor: { sampleCount: 4 },
    });
    expect(passes.filter(({ name }) => name === 'forward-screen-depth-resolve')).toHaveLength(
      ao ? 1 : 0,
    );
    expect(passes.find(({ name }) => name === 'hzb-seed')?.accesses).toContainEqual({
      resource: ao ? 'forward-screen-depth-resolve-depth' : 'scene-depth',
      usage: 'sampled-read',
    });
  });

  it('drops early-depth consumers together and keeps color post processing without a prepass', () => {
    const compiled = compile(
      standardPipeline,
      topology('forgeax::standard', {
        standardProfile: { ...DEFAULT_STANDARD_PROFILE, forwardPrepass: false },
        config: { ambientOcclusion: { enabled: true } },
        camera: { antialias: 'msaa-fxaa' },
        inlineSsr: true,
        projectedDecals: [[]],
        forwardContactShadows: true,
        forwardCapsuleShadows: true,
        temporal: { taa: false, motionBlur: true },
      }),
    );
    if (!compiled.ok) throw compiled.error;
    const info = compiled.value.inspect();
    const names = info.passes.map(({ name }) => name);
    expect(names).toContain('main');
    expect(names).toContain('fxaa');
    expect(
      names.filter((name) =>
        /^(standard-scene-surface|forward-screen-depth|forward-screen-shadow|hzb-|ssao-|ssr-|projected-decal|motion-blur)/.test(
          name,
        ),
      ),
    ).toEqual([]);
    expect(info.resources.some(({ label }) => label === 'scene-temporal-msaa')).toBe(false);
  });

  it('produces single-sample temporal inputs after opaque color when the prepass is disabled', () => {
    const compiled = compile(
      standardPipeline,
      topology('forgeax::standard', {
        standardProfile: { ...DEFAULT_STANDARD_PROFILE, forwardPrepass: false },
        camera: { antialias: 'taa' },
        temporal: { taa: true, motionBlur: true },
      }),
    );
    if (!compiled.ok) throw compiled.error;
    const names = compiled.value.inspect().passes.map(({ name }) => name);
    expect(names).not.toContain('standard-scene-surface-data');
    const opaque = names.indexOf('main');
    expect(opaque).toBeGreaterThanOrEqual(0);
    expect(names.indexOf('standard-scene-data')).toBeGreaterThan(opaque);
    expect(names.indexOf('taa-resolve')).toBeGreaterThan(names.indexOf('standard-scene-data'));
    expect(names.indexOf('motion-blur')).toBeGreaterThan(names.indexOf('taa-resolve'));
  });

  it('resolves MSAA motion with its selected opaque depth sample', () => {
    const compiled = compile(
      standardPipeline,
      topology('forgeax::standard', {
        camera: { antialias: 'msaa' },
        temporal: { taa: false, motionBlur: true },
      }),
    );
    if (!compiled.ok) throw compiled.error;
    const { passes, resources } = compiled.value.inspect();
    const resolve = passes.find(({ name }) => name === 'forward-screen-depth-resolve');
    expect(resources.find(({ label }) => label === 'scene-temporal-msaa')).toMatchObject({
      descriptor: { sampleCount: 4 },
    });
    expect(resolve?.accesses).toEqual(
      expect.arrayContaining([
        { resource: 'scene-depth', usage: 'sampled-read' },
        { resource: 'scene-temporal-msaa', usage: 'sampled-read' },
        { resource: 'standard-scene-temporal', usage: 'color-attachment' },
      ]),
    );
    expect(passes.some(({ name }) => name === 'standard-scene-surface-center')).toBe(false);
    expect(passes.some(({ name }) => name === 'motion-blur')).toBe(true);
  });

  it('resolves MSAA depth for ordinary Forward AO without another geometry depth producer', () => {
    const compiled = compile(
      standardPipeline,
      topology('forgeax::standard', {
        standardProfile: {
          ...DEFAULT_STANDARD_PROFILE,
          renderPath: 'forward',
          ambientOcclusion: { enabled: true },
        },
        camera: { antialias: 'msaa' },
      }),
    );
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const info = compiled.value.inspect();
    expect(
      info.passes.find((pass) => pass.name === 'standard-scene-surface-data')?.accesses,
    ).toContainEqual({ resource: 'scene-depth', usage: 'depth-stencil-write' });
    expect(
      info.passes.find((pass) => pass.name === 'forward-screen-depth-resolve')?.accesses,
    ).toContainEqual({ resource: 'scene-depth', usage: 'sampled-read' });
    expect(
      info.resources.some((resource) => resource.label === 'standard-scene-surface-normal'),
    ).toBe(false);
  });

  it('shares the primary depth attachment with Forward main for both sample counts', () => {
    for (const antialias of ['none', 'msaa'] as const) {
      const compiled = compile(
        standardPipeline,
        topology('forgeax::standard', {
          standardProfile: {
            ...DEFAULT_STANDARD_PROFILE,
            renderPath: 'forward',
            ambientOcclusion: { enabled: true },
          },
          camera: { antialias },
        }),
      );
      expect(compiled.ok).toBe(true);
      if (!compiled.ok) return;
      const info = compiled.value.inspect();
      const names = info.passes.map((pass) => pass.name);
      expect(names).not.toContain('forward-depth-seed');
      expect(names.indexOf('standard-scene-surface-data')).toBeLessThan(names.indexOf('main'));
      for (const name of ['standard-scene-surface-data', 'main'])
        expect(info.passes.find((pass) => pass.name === name)?.accesses).toContainEqual({
          resource: 'scene-depth',
          usage: 'depth-stencil-write',
        });
      expect(
        info.resources.some((resource) => resource.label === 'standard-scene-surface-depth'),
      ).toBe(false);
    }
  });

  it('omits SSAO and compute membership on the bounded fallback lane', () => {
    const compiled = compile(
      standardPipeline,
      topology('forgeax::standard', {
        standardProfile: { ...DEFAULT_STANDARD_PROFILE, renderPath: 'deferred' },
        config: { ambientOcclusion: { enabled: false } },
        lane: {
          compute: false,
          storageBuffer: true,
          multisample: false,
          maxColorAttachments: 8,
          maxColorAttachmentBytesPerSample: 128,
        },
      }),
    );
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const names = compiled.value.inspect().passes.map((pass) => pass.name);
    expect(names).not.toContain('cluster-membership-producer');
    expect(names.some((name) => name.startsWith('ssao-'))).toBe(false);
  });

  it('chains encoded post effects directly between FXAA and the debug overlay', () => {
    const compiled = compile(
      standardPipeline,
      topology('forgeax::standard', {
        config: { postEffects: ['example::a', 'example::b', 'example::c'] },
      }),
    ).unwrap();
    const info = compiled.inspect();
    const names = info.passes.map((pass) => pass.name);
    expect(names.some((name) => name.startsWith('post-effect-copy-'))).toBe(false);
    expect(info.resources.some(({ label }) => label.startsWith('post-effect-scratch-'))).toBe(
      false,
    );
    const targets = [
      'standard-post-effects-input',
      'post-effect-output-0',
      'post-effect-output-1',
      'surface',
    ];
    const stages = ['fxaa', 'post-effect-0', 'post-effect-1', 'post-effect-2', 'debug-overlay'];
    for (let index = 1; index < stages.length; index++) {
      expect(names.indexOf(stages[index] ?? '')).toBeGreaterThan(
        names.indexOf(stages[index - 1] ?? ''),
      );
    }
    expect(info.passes.find(({ name }) => name === 'fxaa')?.accesses).toContainEqual({
      resource: targets[0],
      usage: 'color-attachment',
    });
    for (let index = 0; index < targets.length - 1; index++) {
      const pass = info.passes.find(({ name }) => name === `post-effect-${index}`);
      expect(pass?.accesses).toContainEqual({ resource: targets[index], usage: 'sampled-read' });
      expect(pass?.accesses).toContainEqual({
        resource: targets[index + 1],
        usage: 'color-attachment',
      });
      expect(pass?.dependencies).toContain(stages[index]);
      expect(
        info.resources.find(({ label }) => label === targets[index])?.descriptor,
      ).toMatchObject({
        format: 'bgra8unorm',
        domain: 'display-encoded',
      });
    }
  });

  it('admits the fullscreen post-effect chain atomically', () => {
    const visited: string[] = [];
    const pending = resolvePostProcessChainAdmission(['example::a', 'example::b'], (identity) => {
      visited.push(identity);
      return identity === 'example::a';
    });
    expect(pending).toEqual({ admitted: [], pending: true });
    expect(visited).toEqual(['example::a', 'example::b']);

    const ready = resolvePostProcessChainAdmission(['example::a', 'example::b'], () => true);
    expect(ready).toEqual({
      admitted: ['example::a', 'example::b'],
      pending: false,
    });
  });

  it('removes unsupported MSAA while retaining the CPU storage lane', () => {
    const compiled = compile(
      standardPipeline,
      topology('forgeax::standard', {
        camera: { tonemap: 'none', antialias: 'msaa', bloom: 'off' },
        config: { postEffects: ['example::a'] },
        lane: {
          compute: false,
          storageBuffer: true,
          multisample: false,
          maxColorAttachments: 4,
        },
      }),
    );
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const info = compiled.value.inspect();
    expect(info.resources.some((resource) => resource.label.includes('msaa'))).toBe(false);
    expect(info.passes.some((pass) => pass.name.startsWith('post-effect-'))).toBe(true);
  });

  it('runs Forward contact shadows from depth and keeps packed velocity in the prepass', () => {
    const graph = compile(
      standardPipeline,
      topology('forgeax::standard', {
        camera: { antialias: 'taa' },
        forwardContactShadows: true,
      }),
    )
      .unwrap()
      .inspect();
    const order = graph.passes.map(({ name }) => name);
    const contact = graph.passes.find(({ name }) => name === 'forward-contact-shadow');
    expect(contact?.accesses).toEqual(
      expect.arrayContaining([{ resource: 'scene-depth', usage: 'sampled-read' }]),
    );
    expect(order.indexOf('forward-contact-shadow')).toBeGreaterThan(
      order.indexOf('standard-depth-velocity'),
    );
    expect(order.indexOf('main')).toBeGreaterThan(order.indexOf('forward-contact-shadow'));
    expect(graph.resources.map(({ label }) => label)).not.toContain(
      'standard-scene-surface-normal',
    );
  });

  it('writes Forward depth and velocity before the BasePass and TAA', () => {
    const compiled = compile(
      standardPipeline,
      topology('forgeax::standard', {
        camera: { tonemap: 'aces-filmic', antialias: 'taa', bloom: 'off' },
      }),
    );
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const names = compiled.value.inspect().passes.map((pass) => pass.name);
    const order = ['standard-depth-prepass', 'standard-depth-velocity', 'main', 'taa-resolve'];
    for (const [index, name] of order.entries()) {
      expect(names.filter((candidate) => candidate === name)).toHaveLength(1);
      if (index > 0)
        expect(names.indexOf(name)).toBeGreaterThan(
          names.indexOf(requiredFixtureValue(order[index - 1])),
        );
    }
    expect(names).not.toContain('standard-scene-data');
    expect(names.filter((name) => name.includes('taa')).length).toBe(1);
    expect(compiled.value.inspect().resources.map((resource) => resource.label)).toEqual(
      expect.arrayContaining([
        'taa-history-current-color',
        'taa-history-previous-color',
        'taa-history-current-temporal',
        'taa-history-previous-temporal',
      ]),
    );
    expect(
      compiled.value.inspect().passes.find((pass) => pass.name === 'taa-resolve')?.accesses,
    ).toEqual(
      expect.arrayContaining([
        { resource: 'scene-velocity', usage: 'sampled-read' },
        { resource: 'scene-depth', usage: 'sampled-read' },
        { resource: 'taa-history-previous-color', usage: 'sampled-read' },
        { resource: 'taa-history-previous-temporal', usage: 'sampled-read' },
      ]),
    );
  });

  it.each([
    { antialias: 'taa' as const, afterTonemap: true, exact: true },
    { antialias: 'taa' as const, afterTonemap: true, exact: false },
    { antialias: 'taa' as const, afterTonemap: false, exact: true },
    { antialias: 'none' as const, afterTonemap: true, exact: true },
  ])('selects depth for after-tonemap effects ($antialias/$afterTonemap/$exact)', ({
    antialias,
    afterTonemap,
    exact,
  }) => {
    let samplesUnjitteredView = false;
    const compiled = compile(
      standardPipeline,
      topology('forgeax::standard', {
        camera: { tonemap: 'aces-filmic', antialias, bloom: 'off' },
        extent: {
          outputWidth: 800,
          outputHeight: 600,
          internalWidth: antialias === 'taa' ? 536 : 800,
          internalHeight: antialias === 'taa' ? 402 : 600,
          scale: antialias === 'taa' ? 0.67 : 1,
          generation: 1,
        },
      }),
      undefined,
      (graph) => ({
        afterTonemapOutput: afterTonemap
          ? { endpointFeatures: [], needsIntermediate: false, needsOutputDepth: exact }
          : null,
        hasFeatureWork: (_identity, placement) => placement === 'after-tonemap' && afterTonemap,
        contributeFeatures: (input) => {
          if (input.placement !== 'after-tonemap') return ok(undefined);
          const color = input.targets.find((target) => target.kind === 'scene-color');
          const depth = input.targets.find((target) =>
            exact ? target.name === 'output-depth' : target.kind === 'scene-depth',
          );
          if (color === undefined || depth === undefined)
            throw new Error('missing post-process input');
          samplesUnjitteredView = depth.view === input.unjitteredDepth;
          return graph.addRasterPass('after-tonemap-depth-consumer', {
            accesses: [
              { resource: color.view, usage: 'color-attachment' },
              { resource: depth.view, usage: 'sampled-read' },
            ],
            colorAttachments: [{ view: color.view, loadOp: 'load', storeOp: 'store' }],
            encodeDirect: () => {},
          });
        },
      }),
    ).unwrap();
    const info = compiled.inspect();
    const matched = antialias === 'taa' && afterTonemap && exact;
    const producer = info.passes.find((pass) => pass.name === 'standard-post-process-coverage');
    expect(producer !== undefined).toBe(matched);
    expect(samplesUnjitteredView).toBe(matched);
    if (!afterTonemap) return;
    expect(
      info.passes.find((pass) => pass.name === 'after-tonemap-depth-consumer')?.accesses,
    ).toContainEqual({
      resource: matched ? 'standard-post-process-depth' : 'scene-depth',
      usage: 'sampled-read',
    });
    if (matched) {
      expect(producer?.accesses).toEqual(
        expect.arrayContaining([
          { resource: 'standard-post-process-coverage', usage: 'color-attachment' },
          { resource: 'standard-post-process-depth', usage: 'depth-stencil-write' },
        ]),
      );
      expect(producer?.accesses).not.toContainEqual({
        resource: 'taa-history-current-temporal',
        usage: 'sampled-read',
      });
      expect(
        info.resources.find((resource) => resource.label === 'standard-post-process-depth')
          ?.descriptor,
      ).toMatchObject({ format: 'depth32float-stencil8', width: 800, height: 600, sampleCount: 1 });
    }
  });

  it.each([
    false,
    true,
  ])('shares the Water foam producer with post-process geometry when underwater=%s', (underwater) => {
    const compiled = compile(
      standardPipeline,
      topology('forgeax::standard', {
        standardProfile: { ...DEFAULT_STANDARD_PROFILE, renderPath: 'deferred' },
        camera: { antialias: 'taa', bloom: 'off' },
        water: true,
        waterView: { kind: 'available', underwater },
      }),
      undefined,
      () => ({
        afterTonemapOutput: {
          endpointFeatures: [],
          needsIntermediate: true,
          needsOutputDepth: true,
        },
      }),
    ).unwrap();
    const info = compiled.inspect();
    expect(
      info.resources.filter((resource) => resource.label === 'water-foam-simulation'),
    ).toMatchObject([{ descriptor: { width: 1, height: 1, format: 'rgba16float' } }]);
    const producers = info.passes.filter(
      (pass) => pass.name === 'water-foam-no-simulation-initialize',
    );
    expect(producers).toHaveLength(1);
    for (const name of ['water-slw-inner-color', 'standard-post-process-water-velocity']) {
      const consumer = info.passes.find((pass) => pass.name === name);
      expect(consumer, name).toBeDefined();
      expect(consumer?.accesses, name).toContainEqual({
        resource: 'water-foam-simulation',
        usage: 'sampled-read',
      });
      expect(requiredFixtureValue(producers[0]).executionIndex, name).toBeLessThan(
        requiredFixtureValue(consumer).executionIndex,
      );
    }
    expect(info.passes.find((pass) => pass.name === 'water-depth-prepass')).toBeUndefined();
    expect(
      info.passes.find((pass) => pass.name === 'water-slw-inner-color')?.accesses,
    ).toContainEqual({ resource: 'standard-scene-temporal', usage: 'color-attachment' });
    expect(info.passes.some((pass) => pass.name === 'water-scene-temporal')).toBe(false);
  });

  it('writes compact Deferred Water velocity in the water material pass and feeds it directly to TAA', () => {
    const info = compile(
      standardPipeline,
      topology('forgeax::standard', {
        standardProfile: { ...DEFAULT_STANDARD_PROFILE, renderPath: 'deferred' },
        compactGbuffer: 'standard-gbuffer/4',
        camera: { antialias: 'taa', bloom: 'off' },
        water: true,
      }),
    )
      .unwrap()
      .inspect();
    const pass = (name: string) => info.passes.find((row) => row.name === name);
    expect(pass('water-depth-prepass')).toBeUndefined();
    expect(pass('water-slw-inner-color')?.accesses).toEqual(
      expect.arrayContaining([
        { resource: 'hdrp-scene-color', usage: 'color-attachment' },
        { resource: 'gbuffer-a', usage: 'color-attachment' },
        { resource: 'gbuffer-b', usage: 'color-attachment' },
        { resource: 'scene-velocity', usage: 'color-attachment' },
      ]),
    );
    expect(pass('taa-resolve')?.accesses).toEqual(
      expect.arrayContaining([
        { resource: 'scene-velocity', usage: 'sampled-read' },
        { resource: 'hdrp-depth', usage: 'sampled-read' },
      ]),
    );
    expect(pass('water-tile-classify')).toBeDefined();
    expect(pass('water-reflection-composite')?.accesses).toEqual(
      expect.arrayContaining([
        { resource: 'hdrp-scene-color', usage: 'color-attachment' },
        { resource: 'water-tile-list', usage: 'storage-read' },
        { resource: 'water-tile-indirect', usage: 'indirect-read' },
      ]),
    );
    expect(pass('water-scene-temporal')).toBeUndefined();
    expect(pass('standard-scene-data')).toBeUndefined();
  });

  it.each([
    { compactGbuffer: undefined, decals: false, water: false, label: 'full' },
    { compactGbuffer: 'standard-gbuffer/4', decals: false, water: false, label: 'Default' },
    {
      compactGbuffer: 'standard-gbuffer/4',
      decals: true,
      water: false,
      label: 'Default with decals',
    },
    { compactGbuffer: undefined, decals: false, water: true, label: 'full Water' },
    {
      compactGbuffer: undefined,
      decals: false,
      water: true,
      label: 'full Water from below',
      underwater: true,
    },
    { compactGbuffer: 'standard-gbuffer/4', decals: false, water: true, label: 'Default Water' },
    {
      compactGbuffer: 'standard-gbuffer/4',
      decals: true,
      water: true,
      label: 'Default Water with decals',
    },
  ] as const)('feeds SSR source reactivity to TAA ($label)', (scenario) => {
    const { compactGbuffer, decals, water } = scenario;
    const underwater = 'underwater' in scenario && scenario.underwater;
    const ssr = admitSsrSpatial({
      camera: {
        projection: 'perspective',
        near: 0.1,
        far: 100,
        screenSpaceReflection: {
          maxDistance: 12,
          thickness: 0.2,
          maxRoughness: 0.65,
        },
      },
      environment: {
        lane: 'deferred',
        m0: { status: 'admitted' },
        sceneInputs: true,
        temporal: true,
        reflectionFallback: true,
        capabilities: {
          compute: true,
          storageTexture: true,
          rgba16floatRenderable: true,
          r32floatSampledStorage: true,
        },
      },
    });
    const compiled = compile(
      standardPipeline,
      topology('forgeax::standard', {
        standardProfile: { ...DEFAULT_STANDARD_PROFILE, renderPath: 'deferred' },
        camera: { tonemap: 'aces-filmic', antialias: 'taa', bloom: 'off' },
        ...(compactGbuffer === undefined ? {} : { compactGbuffer }),
        ...(decals ? { projectedDecals: [[]] } : {}),
        reflectionFallback: { enabled: true },
        ssr,
        water,
        ...(underwater ? { waterView: { kind: 'available', underwater } } : {}),
      }),
    ).unwrap();
    const info = compiled.inspect();
    expect(info.resources.some((resource) => resource.label === 'deferred-reflection-table')).toBe(
      false,
    );
    expect(info.resources.filter((r) => r.label === 'ssr-hit-reactivity')).toHaveLength(1);
    expect(info.passes.find((p) => p.name === 'ssr-trace')?.accesses).toContainEqual({
      resource: 'ssr-hit-reactivity',
      usage: 'storage-write',
    });
    if (water) {
      expect(
        info.resources.find(({ label }) => label === 'water-ssr-hit-reactivity'),
      ).toBeUndefined();
      expect(info.resources.find(({ label }) => label === 'water-wpo-velocity')).toBeUndefined();
      expect(info.resources.find(({ label }) => label === 'water-slw-optics-hdr')).toBeUndefined();
      expect(info.resources.find(({ label }) => label === 'water-capture-sky-hdr')).toBeUndefined();
      expect(
        info.resources.find(({ label }) => label === 'water-env-brdf-shore-weight'),
      ).toBeUndefined();
      expect(
        info.resources.find(({ label }) => label === 'water-normal-roughness'),
      ).toBeUndefined();
      expect(info.resources.find(({ label }) => label === 'water-prepass-depth')).toBeUndefined();
      const optics = info.passes.find(({ name }) => name === 'water-slw-inner-color');
      const classify = info.passes.find(({ name }) => name === 'water-tile-classify');
      const trace = info.passes.find(({ name }) => name === 'water-ssr-trace');
      const composite = info.passes.find(({ name }) => name === 'water-reflection-composite');
      expect(optics?.executionIndex).toBeLessThan(classify?.executionIndex ?? -1);
      expect(classify?.executionIndex).toBeLessThan(trace?.executionIndex ?? -1);
      expect(trace?.executionIndex).toBeLessThan(composite?.executionIndex ?? -1);
      expect(trace?.accesses).toEqual(
        expect.arrayContaining([
          { resource: 'hdrp-depth', usage: 'sampled-read' },
          { resource: 'water-no-water-raw-depth', usage: 'sampled-read' },
          { resource: 'water-tile-list', usage: 'storage-read' },
          { resource: 'water-tile-indirect', usage: 'indirect-read' },
        ]),
      );
    }
    for (const name of water ? ['water-ssr-trace'] : []) {
      expect(info.passes.find((pass) => pass.name === name)?.accesses).toEqual(
        expect.arrayContaining([
          {
            resource: decals
              ? 'decal-surface-normal'
              : compactGbuffer === undefined
                ? 'gbuffer-normal-roughness'
                : 'gbuffer-a',
            usage: 'sampled-read',
          },
        ]),
      );
    }
    if (compactGbuffer !== undefined) {
      expect(info.passes.find((p) => p.name === 'ssr-scene-temporal')?.accesses).toContainEqual({
        resource: 'scene-velocity',
        usage: 'sampled-read',
      });
      for (const name of ['ssr-trace', 'ssr-compose']) {
        expect(info.passes.find((p) => p.name === name)?.accesses).toContainEqual({
          resource: decals ? 'decal-surface-f0' : 'gbuffer-b',
          usage: 'sampled-read',
        });
      }
    }
    if (decals) {
      const apply = info.passes.find((p) => p.name === 'decal-apply');
      expect(apply?.accesses).toContainEqual({ resource: 'gbuffer-b', usage: 'sampled-read' });
      expect(info.passes.find((p) => p.name === 'lighting')?.accesses).toContainEqual({
        resource: 'decal-surface-f0',
        usage: 'sampled-read',
      });
    }
    // The separable footprint max reads the producer once; TAA samples its rows.
    expect(
      info.passes.find((p) => p.name === 'taa-secondary-reactivity-rows')?.accesses,
    ).toContainEqual({ resource: 'ssr-hit-reactivity', usage: 'sampled-read' });
    expect(info.passes.find((p) => p.name === 'taa-resolve')?.accesses).toContainEqual({
      resource: 'taa-secondary-reactivity-rows',
      usage: 'sampled-read',
    });
    expect(info.passes.find((p) => p.name === 'taa-resolve')?.accesses).toContainEqual({
      resource: 'ssr-hit-reactivity',
      usage: 'sampled-read',
    });
    const names = info.passes.map((p) => p.name);
    expect(names.indexOf('ssr-trace')).toBeLessThan(names.indexOf('taa-secondary-reactivity-rows'));
    expect(names.indexOf('taa-secondary-reactivity-rows')).toBeLessThan(
      names.indexOf('taa-resolve'),
    );
  });

  it('pairs post-TAA Motion Blur color with resolved temporal coverage', () => {
    const compiled = compile(
      standardPipeline,
      topology('forgeax::standard', {
        camera: { tonemap: 'aces-filmic', antialias: 'taa', bloom: 'off' },
        temporal: { taa: true, motionBlur: true },
      }),
    );
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const accesses = compiled.value
      .inspect()
      .passes.find((pass) => pass.name === 'motion-blur')?.accesses;
    expect(accesses).toEqual(
      expect.arrayContaining([
        { resource: 'taa-history-current-color', usage: 'sampled-read' },
        { resource: 'taa-history-current-temporal', usage: 'sampled-read' },
      ]),
    );
    expect(accesses).not.toContainEqual({
      resource: 'standard-scene-temporal',
      usage: 'sampled-read',
    });
  });

  it('fails closed when TAA history imports are missing', () => {
    const graph = new RenderGraphBuilder<RenderPipelineFrame>();
    const standardLighting = zeroStandardLighting({ compute: true, storageBuffer: true });
    if (!standardLighting.ok) throw standardLighting.error;
    const built = standardPipeline.build(
      {
        graph,
        standardLighting: standardLighting.value,
        capabilities: { rgba16floatRenderable: true },
        projectGpuDriven: () => ok(undefined),
        contributeFeatures: () => ok(undefined),
      },
      topology('forgeax::standard', {
        camera: { tonemap: 'aces-filmic', antialias: 'taa', bloom: 'off' },
      }),
    );
    expect(built.ok).toBe(false);
    if (built.ok) return;
    expect(built.error).toMatchObject({
      code: 'scene-data-unavailable',
      detail: { reason: 'producer-missing' },
    });
  });

  it('uses an owned scene intermediate for CPU WebGL2 temporal output', () => {
    const compiled = compile(
      standardPipeline,
      topology('forgeax::standard', {
        camera: { tonemap: 'none', antialias: 'taa', bloom: 'off' },
        temporal: { taa: true, motionBlur: true },
        lane: {
          compute: false,
          storageBuffer: true,
          multisample: false,
          maxColorAttachments: 4,
        },
      }),
    );
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    const info = compiled.value.inspect();
    const names = info.passes.map((pass) => pass.name);
    const ordered = ['standard-scene-data', 'taa-resolve', 'motion-blur', 'output-transform'];
    for (let index = 1; index < ordered.length; index += 1) {
      expect(names.indexOf(ordered[index] ?? '')).toBeGreaterThan(
        names.indexOf(ordered[index - 1] ?? ''),
      );
    }

    const sceneColor = info.resources.find((resource) => resource.label === 'scene-color');
    const surface = info.resources.find((resource) => resource.label === 'surface');
    expect(sceneColor?.origin).toBe('created');
    expect(sceneColor?.derivedUsage).toBeGreaterThanOrEqual(0x04);
    expect(surface?.derivedUsage).toBe(0x10);

    const resolve = info.passes.find((pass) => pass.name === 'taa-resolve');
    expect(resolve?.accesses).toContainEqual({
      resource: 'scene-color',
      usage: 'sampled-read',
    });
    const motionBlur = info.passes.find((pass) => pass.name === 'motion-blur');
    expect(motionBlur?.accesses).toContainEqual({
      resource: 'motion-blurred-color',
      usage: 'color-attachment',
    });
    expect(motionBlur?.accesses).toContainEqual({
      resource: 'taa-history-current-color',
      usage: 'sampled-read',
    });
    const output = info.passes.find((pass) => pass.name === 'output-transform');
    expect(output?.accesses).toContainEqual({
      resource: 'motion-blurred-color',
      usage: 'sampled-read',
    });
    expect(output?.accesses).toContainEqual({ resource: 'surface', usage: 'color-attachment' });
  });

  it('keeps none and fxaa free of temporal topology', () => {
    for (const antialias of ['none', 'fxaa'] as const) {
      const compiled = compile(
        standardPipeline,
        topology('forgeax::standard', {
          camera: { tonemap: 'aces-filmic', antialias, bloom: 'off' },
        }),
      );
      expect(compiled.ok).toBe(true);
      if (!compiled.ok) continue;
      const names = compiled.value.inspect().passes.map((pass) => pass.name);
      expect(names.some((name) => name.includes('taa'))).toBe(false);
      expect(names.some((name) => name.includes('temporal'))).toBe(false);
    }
  });

  it('keeps zero-shutter Motion Blur free of temporal target and passes', () => {
    expect(
      isMotionBlurTemporalDemand({
        shutterAngle: 0,
        maxRadiusPixels: 32,
        sampleCount: 8,
        targetFps: 60,
      }),
    ).toBe(false);
    const compiled = compile(
      standardPipeline,
      topology('forgeax::standard', {
        camera: { tonemap: 'aces-filmic', antialias: 'none', bloom: 'off' },
        temporal: { taa: false, motionBlur: false },
      }),
    );
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const info = compiled.value.inspect();
    expect(info.resources.filter((resource) => resource.label.includes('temporal'))).toHaveLength(
      0,
    );
    expect(
      info.passes.filter((pass) =>
        ['standard-scene-data', 'taa-resolve', 'motion-blur'].includes(pass.name),
      ),
    ).toHaveLength(0);
  });

  it('rejects insufficient MRT capability even with Cluster transport', () => {
    const built = compile(
      standardPipeline,
      topology('forgeax::standard', {
        standardProfile: { ...DEFAULT_STANDARD_PROFILE, renderPath: 'deferred' },
        lane: {
          compute: true,
          storageBuffer: true,
          multisample: true,
          maxColorAttachments: 3,
        },
      }),
    );
    expect(built).toMatchObject({ ok: false, error: { code: 'resource-descriptor-invalid' } });
  });
});

describe('Standard temporal post topology', () => {
  it('orders TAA then Motion Blur before Bloom and tone', () => {
    expect(standardTemporalPostOrder({ taa: true, motionBlur: true, bloom: true })).toEqual([
      'scene',
      'standard-scene-data',
      'taa-resolve',
      'motion-blur',
      'bloom',
      'tone',
      'output',
    ]);
  });

  it('does not reserve temporal work when both consumers are disabled', () => {
    expect(standardTemporalPostOrder({ taa: false, motionBlur: false, bloom: false })).toEqual([
      'scene',
      'output',
    ]);
  });
});

describe('Standard two-phase GPU occlusion topology', () => {
  // Stands in for the GPU-driven projection: the late cull writes the late
  // indirect region that every GPU-driven scene pass reads.
  function lateOcclusionProjection(requests: boolean[]) {
    return (graph: RenderGraphBuilder<RenderPipelineFrame>) => {
      const indirect = graph.importBuffer(
        'stub-gpu-driven-indirect',
        { size: 256, usage: 0x100 | 0x80 },
        (frame) => frame.pipelineState.viewUniformBuffer,
      );
      if (!indirect.ok) throw indirect.error;
      return (target: { readonly lateOcclusion?: boolean }) => {
        requests.push(target.lateOcclusion === true);
        return ok({
          accesses: [{ resource: indirect.value, usage: 'indirect-read' as const }],
          hasWork: () => true,
          encode: () => {},
          ...(target.lateOcclusion === true
            ? {
                addLateOcclusion: (pyramid: GraphTextureView) => {
                  const cull = graph.addComputePass('gpu-driven.occlusion-cull', {
                    accesses: [
                      { resource: pyramid, usage: 'sampled-read' },
                      { resource: indirect.value, usage: 'storage-read-write' },
                    ],
                    encode: () => {},
                  });
                  if (!cull.ok) return cull;
                  return ok(['gpu-driven.occlusion-cull']);
                },
              }
            : {}),
        });
      };
    };
  }

  function passNames(input: RenderPipelineTopology, requests: boolean[] = []) {
    const compiled = compile(standardPipeline, input, lateOcclusionProjection(requests));
    if (!compiled.ok) throw compiled.error;
    return compiled.value.inspect().passes.map((pass) => pass.name);
  }

  function expectOrder(names: readonly string[], ordered: readonly string[]) {
    for (const name of ordered) expect(names).toContain(name);
    for (let index = 1; index < ordered.length; index += 1) {
      expect(names.indexOf(ordered[index] ?? '')).toBeGreaterThan(
        names.indexOf(ordered[index - 1] ?? ''),
      );
    }
  }

  it.each([
    'none',
    'msaa',
  ] as const)('keeps AO Hi-Z independent from Forward occlusion culling (%s)', (antialias) => {
    const requests: boolean[] = [];
    const names = passNames(
      topology('forgeax::standard', {
        camera: { antialias },
        config: { ambientOcclusion: { enabled: true } },
        standardProfile: {
          ...DEFAULT_STANDARD_PROFILE,
          renderPath: 'forward',
          ambientOcclusion: { enabled: true },
        },
      }),
      requests,
    );
    expect(requests).not.toContain(true);
    for (const name of ['standard-scene-surface-data', 'hzb-seed', 'ssao-calc', 'main'])
      expect(names).toContain(name);
    expect(names.some((name) => name.startsWith('occlusion-hzb'))).toBe(false);
    for (const name of [
      'gpu-driven.occlusion-cull',
      'standard-scene-surface-data-late',
      'main-late',
    ])
      expect(names).not.toContain(name);
  });

  it.each([
    'none',
    'msaa',
  ] as const)('uses a single Forward depth pass despite a shared occlusion setting (%s)', (antialias) => {
    const requests: boolean[] = [];
    const names = passNames(
      topology('forgeax::standard', {
        camera: { antialias },
        config: { gpuOcclusion: true },
      }),
      requests,
    );
    expect(requests).not.toContain(true);
    expectOrder(names, ['standard-scene-surface-data', 'main']);
    expect(names).not.toContain('gpu-driven.occlusion-cull');
    expect(names).not.toContain('standard-scene-surface-data-late');
    expect(names).not.toContain('main-late');
  });

  it.each([
    'ao',
    'contact',
    'capsules',
    'decals',
  ] as const)('completes Forward depth before %s consumes its surface', (consumer) => {
    const names = passNames(
      topology('forgeax::standard', {
        standardProfile: {
          ...DEFAULT_STANDARD_PROFILE,
          renderPath: 'forward',
          ambientOcclusion: { enabled: consumer === 'ao' },
        },
        config: {
          gpuOcclusion: true,
          ...(consumer === 'ao' ? { ambientOcclusion: { enabled: true } } : {}),
        },
        ...(consumer === 'contact' ? { forwardContactShadows: true } : {}),
        ...(consumer === 'capsules' ? { forwardCapsuleShadows: true } : {}),
        ...(consumer === 'decals' ? { projectedDecals: [[]] } : {}),
      }),
    );
    const firstConsumer =
      consumer === 'ao'
        ? 'ssao-calc'
        : consumer === 'contact' || consumer === 'capsules'
          ? 'forward-contact-shadow'
          : 'decal-project';
    expectOrder(names, ['standard-scene-surface-data', firstConsumer, 'main']);
    expect(names).not.toContain('gpu-driven.occlusion-cull');
    expect(names).not.toContain('main-late');
  });

  it('builds the furthest pyramid from deferred G-buffer depth before the late G-buffer', () => {
    const names = passNames(
      topology('forgeax::standard', {
        standardProfile: { ...DEFAULT_STANDARD_PROFILE, renderPath: 'deferred' },
      }),
    );
    expectOrder(names, [
      'g-buffer',
      'occlusion-hzb-seed',
      'gpu-driven.occlusion-cull',
      'g-buffer-late',
      'lighting',
    ]);
  });

  it('adds no late phase when the asset opts out or without a reservation', () => {
    const optOutRequests: boolean[] = [];
    const optOut = passNames(
      topology('forgeax::standard', { config: { gpuOcclusion: false } }),
      optOutRequests,
    );
    expect(optOutRequests).not.toContain(true);
    expect(optOut).not.toContain('main-late');

    const compiled = compile(standardPipeline, topology('forgeax::standard'));
    if (!compiled.ok) throw compiled.error;
    const plain = compiled.value.inspect().passes.map((pass) => pass.name);
    expect(plain).not.toContain('main-late');
    expect(plain).not.toContain('occlusion-hzb-seed');
  });
});
