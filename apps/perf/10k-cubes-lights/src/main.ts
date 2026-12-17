import { forgeaxBundlerAdapter } from 'virtual:forgeax/bundler';
import { defineSystem, type EntityHandle, Update, type World } from '@forgeax/engine-ecs';
import { createApp, createKernelBrowserApp } from '@forgeax/engine-app/browser';

import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import {
  buildProfileModel,
  createProfiler,
  validateProfileCapture,
} from '@forgeax/engine-profiler';
import {
  Camera,
  DEFAULT_STANDARD_PROFILE,
  DirectionalLight,
  MeshFilter,
  MeshRenderer,
  PointLight,
  type Renderer,
  perspective,
  SpotLight,
  TONEMAP_ACES_FILMIC,
} from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import {
  cubePositions,
  DIRECTIONAL_LIGHT_CAST_SHADOW,
  DIRECTIONAL_LIGHT_COLOR,
  DIRECTIONAL_LIGHT_DIRECTION,
  DIRECTIONAL_LIGHT_INTENSITY,
  mulberry32,
  PERF_WORKLOAD_SEED,
  parseWorkloadOptions,
  positionsChecksum,
  type WorkloadOptions,
  workloadFingerprint,
  yawQuaternion,
} from './workload';

const PROFILE_FRAME_LIMIT = 180;
const PROFILE_EVENT_LIMIT = 8192;
const CUBE_SCALE = [0.32, 0.32, 0.32] as const;
const FIXED_DELTA_SECONDS = 1 / 60;

function errorText(error: unknown): string {
  if (typeof error !== 'object' || error === null) return String(error);
  const record = error as {
    readonly code?: unknown;
    readonly hint?: unknown;
    readonly message?: unknown;
  };
  return `${String(record.code ?? 'unknown')}: ${String(record.hint ?? record.message ?? error)}`;
}

function errorDetailText(error: unknown): string {
  if (typeof error !== 'object' || error === null) return '';
  const detail = (error as { readonly detail?: unknown }).detail;
  if (detail === undefined) return '';
  try {
    return `; detail: ${JSON.stringify(detail, (_key, value: unknown) => {
      if (typeof value !== 'object' || value === null) return value;
      const record = value as {
        readonly code?: unknown;
        readonly expected?: unknown;
        readonly hint?: unknown;
        readonly detail?: unknown;
      };
      if (record.code !== undefined || record.expected !== undefined || record.hint !== undefined) {
        return {
          code: record.code,
          expected: record.expected,
          hint: record.hint,
          ...(record.detail === undefined ? {} : { detail: record.detail }),
        };
      }
      return value;
    })}`;
  } catch {
    return '; detail: <unserializable>';
  }
}

export interface PerfEvidence {
  readonly backend: 'webgpu';
  readonly bootstrapMs: number;
  readonly workloadFingerprint: string;
  readonly seed: number;
  readonly requestedCounts: WorkloadOptions;
  readonly postSpawn: {
    readonly cubeCount: number;
    readonly pointLightCount: number;
    readonly spotLightCount: number;
    readonly directionalBaseline: {
      readonly count: number;
      readonly direction: readonly [number, number, number];
      readonly color: readonly [number, number, number];
      readonly intensity: number;
      readonly shadowCasterCount: number;
    };
    readonly meshHandleMatches: number;
    readonly materialHandleMatches: number;
    readonly positionChecksum: string;
  };
  frameProgress: number;
  processedCubeCount: number;
  processedCubeTotal: number;
  cameraRotationRadians: number;
  frameIntervalsMs: number[];
  /** Per frame: from the start of its update to the device finishing all work submitted by then. */
  frameCompletionSamplesMs: number[];
  /** Frames whose completion sample was dropped: the step did not render exactly once, or failed. */
  frameCompletionUnqualified: number;
  /**
   * `?serial=1` only. One frame outstanding at a time: step start to the device finishing that
   * step's submission, kept only for a `ready` receipt with at least one submitted pass.
   */
  serialFrameSamplesMs: number[];
  serialFrameUnqualified: number;
  cubeUpdateSamplesMs: number[];
  appRendererErrors: Array<{ readonly code: string; readonly hint: string }>;
  profileCapture: unknown;
  profileSummary: unknown;
  profileOverhead: { readonly profilerEventObjectAllocations: number };
  rendererInspection: unknown;
  shadowProjection?: {
    readonly requested: 'screen';
    observed: ReturnType<Renderer['inspect']>['directionalShadow']['forwardReceiver'];
    timings: unknown[];
  };
}

declare global {
  interface Window {
    __forgeaxPerf?: PerfEvidence;
  }
}

const canvas = document.querySelector<HTMLCanvasElement>('#app');
if (canvas === null) throw new Error('[perf-10k-cubes-lights] missing <canvas id="app">');

const params = new URLSearchParams(window.location.search);
// Short harnesses (the 60-frame Dawn smoke) close the profile window inside their frame budget.
const requestedProfileFrames = Number.parseInt(params.get('profileFrames') ?? '', 10);
const profileFrameLimit = requestedProfileFrames > 0 ? requestedProfileFrames : PROFILE_FRAME_LIMIT;
const parsed = parseWorkloadOptions(params);
if (!parsed.ok) {
  console.error(`[perf-10k-cubes-lights] ${parsed.error.code}: ${parsed.error.hint}`);
} else {
  void bootstrap(canvas, parsed.value);
}

function projectionConfig(query: URLSearchParams) {
  const projection: 'screen' | undefined = query.get('shadowProjection') === 'screen' ? 'screen' : undefined;
  const projectedSun = projection !== undefined && query.get('shadowedSun') === '1';
  return {
    projection,
    projectedSun,
    rendererConfig: {
      standardProfile: {
        ...DEFAULT_STANDARD_PROFILE,
        lightCount: 32,
        ...(projection === undefined ? {} : { renderPath: 'forward' as const }),
        ...(projection === 'screen'
          ? {
              ...(query.get('shadowFade') === '1' ? { forwardShadowViewFade: true as const } : {}),
              ...(query.get('shadowGather') === '1' ? { forwardShadowSpotFilter: 'gather' as const } : {}),
            }
          : {}),
      },
      ...(projection === undefined ? {} : { gpuPassTiming: { maxFramesInFlight: 8 } }),
    },
    sunConfig: {
      castShadow: projectedSun || DIRECTIONAL_LIGHT_CAST_SHADOW,
      ...(projectedSun ? { mapSize: 256, cascadeCount: 2, shadowDistance: 64 } : {}),
    },
    spotConfig: (index: number) => ({
      castShadow: projection !== undefined && index < 3,
      ...(projection === undefined ? {} : { mapSize: 256 }),
    }),
  };
}

function observeShadowProjection(
  renderer: Renderer,
  evidence: PerfEvidence,
  projection: 'screen' | undefined,
) {
  if (projection === undefined) return;
  const shadowProjection: NonNullable<PerfEvidence['shadowProjection']> = {
    requested: projection,
    observed: undefined,
    timings: [],
  };
  evidence.shadowProjection = shadowProjection;
  renderer.subscribe((event) => {
    if (event.kind !== 'frame-submitted' || event.receipt.presentation !== 'ready') return;
    const progress = evidence.frameProgress;
    if (progress <= 60 || progress > 300) return;
    const sample = { progress, timing: { status: 'pending' } as unknown };
    shadowProjection.timings.push(sample);
    void renderer.observe(event.receipt, { include: ['timings'] }).then((observed) => {
      sample.timing = observed.ok ? observed.value.timings : { status: 'missing' };
    });
    if (shadowProjection.observed === undefined) {
      shadowProjection.observed =
        renderer.inspect({ fields: ['directionalShadow'] }).directionalShadow.forwardReceiver;
    }
  });
}

interface PerfHostHandle {
  readonly useLegacy: boolean;
  readonly world: World;
  readonly assets: import('@forgeax/engine-assets-runtime').AssetRegistry;
  readonly legacyRenderer: Renderer | undefined;
  readonly errors: PerfEvidence['appRendererErrors'];
  start(): { readonly ok: boolean; readonly error?: unknown };
  /** Resolves when the device has finished everything submitted so far; absent on the legacy path. */
  submittedWorkDone(): Promise<void> | undefined;
  /** Render calls made so far. */
  renderCalls(): number;
  /** One update and render, as the automatic loop runs it; absent on the legacy path. */
  step?(deltaSeconds: number): {
    readonly ok: boolean;
    readonly value?: { readonly status: string; readonly submittedPassCount: number };
  };
  inspectRenderer(): unknown;
}

async function createPerfHost(
  target: HTMLCanvasElement,
  useLegacy: boolean,
  profiler: ReturnType<typeof createProfiler> | undefined,
  rendererConfig: ReturnType<typeof projectionConfig>['rendererConfig'],
): Promise<PerfHostHandle | undefined> {
  const errors: PerfEvidence['appRendererErrors'] = [];
  if (useLegacy) {
    const appResult = await createApp(
      target,
      { ...(profiler === undefined ? {} : { profiler }),
        ...rendererConfig,
        time: { fixedDeltaSeconds: 1 / 60, maxStepsPerUpdate: 4, maxDeltaSeconds: 0.1 },
      },
      forgeaxBundlerAdapter(),
    );
    if (!appResult.ok) {
      console.error(`[perf-10k-cubes-lights] createApp ${errorText(appResult.error)}`);
      return undefined;
    }
    const app = appResult.value;
    if (app.assets === undefined) throw new Error('App asset service is unavailable');
    app.onError((error) => {
      const record = {
        code: error.code,
        hint: `${error instanceof Error ? error.message : errorText(error)}${errorDetailText(error)}`,
      };
      errors.push(record);
      console.error(`[perf-10k-cubes-lights] engine error ${record.code}: ${record.hint}`);
    });
    return {
      useLegacy: true,
      world: app.world,
      assets: app.assets,
      legacyRenderer: app.renderer,
      errors,
      start: () => app.start(),
      submittedWorkDone: () => undefined,
      renderCalls: () => 0,
      inspectRenderer: () => {
        const inspection = app.renderer.inspect();
        return {
          engine: 'legacy',
          frustumStats: inspection.frustumStats,
          visibilityStats: inspection.visibilityStats,
          renderScene: inspection.renderScene,
          standardLighting: inspection.standardLighting,
          perFramePassNames: inspection.perFramePassNames,
        };
      },
    };
  }
  const appResult = await createKernelBrowserApp(target, {
    ...(profiler === undefined ? {} : { profiler }),
    onError: (error) => {
      const record = { code: 'kernel-runtime-error', hint: error.message };
      errors.push(record);
      console.error(`[perf-10k-cubes-lights] engine error ${record.code}: ${record.hint}`);
    },
  });
  if (!appResult.ok) {
    console.error(`[perf-10k-cubes-lights] createKernelBrowserApp ${errorText(appResult.error)}`);
    return undefined;
  }
  const app = appResult.value;
  // Opt-in GPU occlusion culling of the main opaque list, for before/after measurement.
  const occlusion =
    params.get('gpuOcclusion') === '1' ? app.host.enableOcclusionCull({ draw: true }) : undefined;
  if (occlusion !== undefined && !occlusion.ok)
    console.error(`[perf-10k-cubes-lights] gpuOcclusion ${errorText(occlusion.error)}`);
  return {
    useLegacy: false,
    world: app.world,
    assets: app.renderer.assets,
    legacyRenderer: undefined,
    errors,
    start: () => app.start(),
    submittedWorkDone: () => app.host.submittedWorkDone(),
    renderCalls: () => app.frameCount,
    step: (deltaSeconds) => app.step(deltaSeconds),
    inspectRenderer: () => ({
      engine: 'kernel',
      backendKind: app.renderer.backendKind,
      ecsSync: app.host.ecsSource.lastSyncStats,
      graph: app.host.inspectGraph(),
      ...(occlusion?.ok === true ? { occlusion: app.host.occlusionStatistics() } : {}),
    }),
  };
}

async function bootstrap(target: HTMLCanvasElement, options: WorkloadOptions): Promise<void> {
  const bootstrapStart = performance.now();
  const { projection, projectedSun, rendererConfig, sunConfig, spotConfig } = projectionConfig(params);
  const profilerAllocations = { profilerEventObjectAllocations: 0 };
  const profilingEnabled = params.get('profile') !== '0';
  const profiler = profilingEnabled
    ? createProfiler({ allocationReport: profilerAllocations })
    : undefined;
  const useLegacy = params.get('engine') === 'legacy' || projection !== undefined;
  const host = await createPerfHost(target, useLegacy, profiler, rendererConfig);
  if (host === undefined) return;
  const { world, assets, errors, legacyRenderer } = host;
  const startApp = () => host.start();
  const inspectRenderer = () => host.inspectRenderer();
  const demoPrimitive = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
  const materialHandle = assets
    .create({
      kind: 'material',
      passes: [
        {
          name: 'Forward',
          program: { module: 'forgeax::default-standard-pbr' },
          renderState: { tags: { LightMode: 'Forward' }, queue: 2000 },
        },
      ],
      values: { baseColor: [0.34, 0.48, 0.72], metallic: 0.05, roughness: 0.58 },
    })
    .unwrap();
  const positions = cubePositions(options);
  for (let index = 0; index < options.cubeCount; index++) {
    const base = index * 3;
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: [positions[base] ?? 0, positions[base + 1] ?? 0, positions[base + 2] ?? 0],
            quat: [0, 0, 0, 1],
            scale: CUBE_SCALE,
          },
        },
        { component: MeshFilter, data: { assetHandle: demoPrimitive } },
        { component: MeshRenderer, data: { materials: [materialHandle] } },
      )
      .unwrap();
  }

  world
    .spawn({
      component: DirectionalLight,
      data: {
        direction: [...DIRECTIONAL_LIGHT_DIRECTION],
        color: [...DIRECTIONAL_LIGHT_COLOR],
        intensity: DIRECTIONAL_LIGHT_INTENSITY,
        ...sunConfig,
      },
    })
    .unwrap();

  // `movingLights=1`: every punctual light is moved through its Transform each frame.
  const movingLights: { entity: EntityHandle; base: readonly [number, number, number] }[] = [];
  const lightRandom = mulberry32(PERF_WORKLOAD_SEED ^ 0x9e3779b9);
  for (let index = 0; index < options.pointLightCount; index++) {
    const x = -18 + lightRandom() * 36;
    const y = -10 + lightRandom() * 20;
    const z = -18 + lightRandom() * 36;
    const light = world
      .spawn(
        { component: Transform, data: { pos: [x, y, z], quat: [0, 0, 0, 1] } },
        {
          component: PointLight,
          data: {
            color: [
              0.55 + lightRandom() * 0.45,
              0.55 + lightRandom() * 0.45,
              0.55 + lightRandom() * 0.45,
            ],
            intensity: 1.5 + lightRandom() * 1.5,
            range: 12,
          },
        },
      )
      .unwrap();
    movingLights.push({ entity: light, base: [x, y, z] });
  }
  for (let index = 0; index < options.spotLightCount; index++) {
    const x = -18 + lightRandom() * 36;
    const y = -10 + lightRandom() * 20;
    const z = -18 + lightRandom() * 36;
    const length = Math.hypot(x, y, z) || 1;
    const light = world
      .spawn(
        { component: Transform, data: { pos: [x, y, z], quat: [0, 0, 0, 1] } },
        {
          component: SpotLight,
          data: {
            direction: [-x / length, -y / length, -z / length],
            color: [
              0.65 + lightRandom() * 0.35,
              0.65 + lightRandom() * 0.35,
              0.65 + lightRandom() * 0.35,
            ],
            intensity: 2 + lightRandom() * 2,
            range: 16,
            innerConeDeg: 20,
            outerConeDeg: 40,
            ...spotConfig(index),
          },
        },
      )
      .unwrap();
    movingLights.push({ entity: light, base: [x, y, z] });
  }

  world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 0], quat: [0, 0, 0, 1] } },
      {
        component: Camera,
        data: {
          ...perspective({ fov: Math.PI / 3, aspect: 16 / 9, near: 0.1, far: 80 }),
          clearColor: [0.005, 0.008, 0.02, 1],
          tonemap: TONEMAP_ACES_FILMIC,
          exposure: 1.15,
        },
      },
    )
    .unwrap();

  const postSpawn = inspectSpawnedWorld(world, demoPrimitive, materialHandle);
  const evidence: PerfEvidence = {
    backend: 'webgpu',
    bootstrapMs: performance.now() - bootstrapStart,
    workloadFingerprint:
      workloadFingerprint(options) +
      (projection === undefined ? '' : `|projectionSpotShadows=3|projectionSun=${Number(projectedSun)}`),
    seed: PERF_WORKLOAD_SEED,
    requestedCounts: options,
    postSpawn,
    frameProgress: 0,
    processedCubeCount: 0,
    processedCubeTotal: 0,
    cameraRotationRadians: 0,
    frameIntervalsMs: [],
    frameCompletionSamplesMs: [],
    frameCompletionUnqualified: 0,
    serialFrameSamplesMs: [],
    serialFrameUnqualified: 0,
    cubeUpdateSamplesMs: [],
    appRendererErrors: errors,
    profileCapture: null,
    profileSummary: null,
    profileOverhead: profilerAllocations,
    rendererInspection: null,
  };
  Object.assign(globalThis, { __forgeaxPerf: evidence });
  if (legacyRenderer !== undefined) {
    observeShadowProjection(legacyRenderer, evidence, projection);
  }
  const capture = profiler?.startCapture({
    frameLimit: profileFrameLimit,
    eventLimit: PROFILE_EVENT_LIMIT,
  });
  if (capture !== undefined && !capture.ok) {
    console.error(`[perf-10k-cubes-lights] profiler ${errorText(capture.error)}`);
    return;
  }
  const moveLights = params.get('movingLights') === '1';
  let elapsed = 0;
  let lastFrameAt: number | undefined;
  const systemToken1 = defineSystem({
      name: 'perf-10k-cubes-rotate',
      queries: [{ write: [Transform], with: [MeshFilter, MeshRenderer] }],
      fn: (_world, results) => {
        const frameAt = performance.now();
        if (lastFrameAt !== undefined) evidence.frameIntervalsMs.push(frameAt - lastFrameAt);
        lastFrameAt = frameAt;
        // The step that runs this system renders the frame before it returns, and the
        // completion promise covers only work submitted before it is asked for. So ask in a
        // microtask, and keep the sample only when exactly one render call was made since
        // this update began and no renderer error was reported.
        const rendersBefore = host.renderCalls();
        const errorsBefore = host.errors.length;
        queueMicrotask(() => {
          if (host.renderCalls() !== rendersBefore + 1 || host.errors.length !== errorsBefore) {
            evidence.frameCompletionUnqualified += 1;
            return;
          }
          void host.submittedWorkDone()?.then(() => {
            if (host.errors.length !== errorsBefore) evidence.frameCompletionUnqualified += 1;
            else evidence.frameCompletionSamplesMs.push(performance.now() - frameAt);
          });
        });
        const start = performance.now();
        elapsed += FIXED_DELTA_SECONDS;
        let processed = 0;
        const spans = results[0]?.spans();
        if (spans === undefined || !spans.ok) {
          throw spans?.error ?? new Error('Transform query did not expose contiguous spans.');
        }
        for (const span of spans.value) {
          const quaternions = span.mut(Transform).quat;
          for (let index = 0; index < span.length; index += 1) {
            const angle = elapsed * (0.35 + (processed % 17) * 0.013) + processed * 0.0007;
            const half = angle * 0.5;
            const offset = index * 4;
            quaternions[offset] = 0;
            quaternions[offset + 1] = Math.sin(half);
            quaternions[offset + 2] = 0;
            quaternions[offset + 3] = Math.cos(half);
            processed += 1;
          }
        }
        if (moveLights)
          for (const [index, { entity, base }] of movingLights.entries())
            world
              .set(entity, Transform, {
                pos: [
                  base[0] + Math.sin(elapsed * 1.3 + index) * 2,
                  base[1] + Math.cos(elapsed * 0.9 + index) * 2,
                  base[2],
                ],
              })
              .unwrap();
        evidence.frameProgress += 1;
        evidence.processedCubeCount = processed;
        evidence.processedCubeTotal += processed;
        if (evidence.cubeUpdateSamplesMs.length < 240) {
          evidence.cubeUpdateSamplesMs.push(performance.now() - start);
        }
        evidence.cameraRotationRadians = elapsed * 0.18;
        const latest = profiler?.latestCapture();
        if (latest !== undefined) {
          evidence.profileCapture = latest;
          const model = buildProfileModel(latest, { orderEvidence: 'recorder-closure' });
          evidence.profileSummary = model.ok
            ? { summary: model.value.summary, phases: model.value.phases }
            : model.error;
        }
        // Capture the previous frame's renderer-owned facts once, after the
        // profiler window has closed. Calling inspect() every frame would
        // perturb the workload we are measuring.
        if (evidence.frameProgress === profileFrameLimit + 1) {
          evidence.rendererInspection = inspectRenderer();
        }
      },
    });
  world
    .addSystem(Update, systemToken1)
    .unwrap();
  const systemToken2 = defineSystem({
      name: 'perf-center-camera-rotate',
      queries: [{ write: [Transform], with: [Camera] }],
      fn: (_world, results) => {
        const quaternion = yawQuaternion(evidence.cameraRotationRadians);
        for (const row of results[0] ?? []) row.mut(Transform).quat.set(quaternion);
      },
    });
  world
    .addSystem(Update, systemToken2)
    .unwrap();
  const serialLimit = Number(params.get('frameLimit') ?? 600);
  if (params.get('serial') === '1' && host.step !== undefined) {
    // Serial control: no rAF, one submission outstanding, the same fixed step each frame.
    const step = host.step;
    const runSerial = async (): Promise<void> => {
      while (evidence.frameProgress < serialLimit) {
        const stepAt = performance.now();
        const errorsBefore = host.errors.length;
        const result = step(FIXED_DELTA_SECONDS);
        const receipt = result.ok ? result.value : undefined;
        // Without a device fence there is nothing to time: awaiting `undefined` would
        // resolve at once and pass for a completion.
        const fence = host.submittedWorkDone();
        if (fence !== undefined) await fence;
        if (
          fence !== undefined &&
          receipt?.status === 'ready' &&
          receipt.submittedPassCount > 0 &&
          host.errors.length === errorsBefore
        )
          evidence.serialFrameSamplesMs.push(performance.now() - stepAt);
        else evidence.serialFrameUnqualified += 1;
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    };
    void runSerial();
    return;
  }
  const started = startApp();
  if (!started.ok) {
    console.error(`[perf-10k-cubes-lights] app.start ${errorText(started.error)}`);
    return;
  }
  console.warn(
    `[perf-10k-cubes-lights] running engine=${useLegacy ? 'legacy' : 'kernel'} fingerprint=${evidence.workloadFingerprint} Standard cubes=${options.cubeCount} pointLights=${options.pointLightCount} spotLights=${options.spotLightCount}`,
  );
}

function inspectSpawnedWorld(
  world: World,
  meshHandle: unknown,
  materialHandle: unknown,
): PerfEvidence['postSpawn'] {
  let cubeCount = 0;
  let meshHandleMatches = 0;
  let materialHandleMatches = 0;
  const positions: number[] = [];
  const cubeQuery = world.query({ read: [Transform, MeshFilter, MeshRenderer] }).unwrap();
  for (const row of cubeQuery) {
    const position = row.get(Transform).pos;
    positions.push(position[0] ?? 0, position[1] ?? 0, position[2] ?? 0);
    cubeCount += 1;
    const mesh = row.get(MeshFilter);
    const renderer = row.get(MeshRenderer);
    if (mesh.assetHandle === meshHandle) meshHandleMatches += 1;
    if (renderer.materials.length === 1 && renderer.materials[0] === materialHandle) {
      materialHandleMatches += 1;
    }
  }
  const pointLightCount = [...world.query({ with: [PointLight] }).unwrap()].length;
  const spotLightCount = [...world.query({ with: [SpotLight] }).unwrap()].length;
  const directionalRows = [...world.query({ read: [DirectionalLight] }).unwrap()];
  const directional = directionalRows[0]?.get(DirectionalLight);
  const direction: [number, number, number] = [
    directional?.direction[0] ?? 0,
    directional?.direction[1] ?? 0,
    directional?.direction[2] ?? 0,
  ];
  const color: [number, number, number] = [
    directional?.color[0] ?? 0,
    directional?.color[1] ?? 0,
    directional?.color[2] ?? 0,
  ];
  return {
    cubeCount,
    pointLightCount,
    spotLightCount,
    directionalBaseline: {
      count: directionalRows.length,
      direction,
      color,
      intensity: directional?.intensity ?? 0,
      shadowCasterCount: directionalRows.filter((row) => row.get(DirectionalLight).castShadow)
        .length,
    },
    meshHandleMatches,
    materialHandleMatches,
    positionChecksum: positionsChecksum(positions),
  };
}

export function profileArtifactIsComplete(value: unknown): boolean {
  const result = validateProfileCapture(value);
  return (
    result.ok &&
    result.value.completeness.status === 'complete' &&
    result.value.completeness.droppedEventCount === 0
  );
}
