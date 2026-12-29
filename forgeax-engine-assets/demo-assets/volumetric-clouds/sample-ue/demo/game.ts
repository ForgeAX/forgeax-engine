import { defineSystem, Time, Update } from '@forgeax/engine/ecs';
import {
  INPUT_SNAPSHOT_RESOURCE_KEY,
  type InputFrameStartScan,
  type InputSnapshot,
} from '@forgeax/engine/input';
import type { Plugin } from '@forgeax/engine/plugin';
import {
  ANTIALIAS_TSR,
  AmbientOcclusion,
  Atmosphere,
  Camera,
  LensEffects,
  DirectionalLight,
  type Renderer,
  ScreenSpaceReflection,
  Skylight,
  Visibility,
  VisibilityStateValue,
  VolumetricCloudLayer,
  VolumetricCloudRendering,
} from '@forgeax/engine/render';
import {
  PropagateTransforms,
  sceneEntity,
  Transform,
  worldDespawnScene,
  worldResolveSceneEntity,
} from '@forgeax/engine/scene';
import {
  detailById,
  detailFields,
  displayValue,
  fieldId,
  toEngineValue,
  type EditValue,
  type DetailState,
} from './details.ts';
import { cloudMaterialInstanceKind } from '@forgeax/engine/render/authoring';
import { buildCloudDemoStandardProfile } from './profile.ts';
import {
  type CameraControlMode,
  type CameraPoseState,
  type CameraRoute,
  cameraPoseToTransform,
  createCameraControllerState,
  resetCameraToOrbitStart,
  setCameraFixedPose,
  stepAutoDemoFly,
  stepFigure8Orbit,
  stepFreeFly,
  toggleFigure8FreeFly,
} from './camera-controller.ts';
import {
  atmosphereQuality,
  cloudRenderPolicy,
  CLOUD_PRESETS,
  type CloudCvarOverrides,
  type CloudPresetSpec,
  getEffectiveCloudSampleScales,
} from './presets.ts';
import {
  UE5_BASE_DIR_LIGHT_INTENSITY,
  UE5_BASE_MIE_SCATTERING,
  UE5_BASE_RAYLEIGH_SCATTERING,
  UE5_BASE_SKY_LIGHT_INTENSITY,
} from './scene.ts';
import {
  type CloudShapeKeyframe,
  evaluateCloudShapeForHour,
  evaluateSunSkyPosition,
  formatTimeOfDay,
  getNearestTimePresetIndex,
  resolveActiveCloudShape,
  TIME_KEYFRAMES,
} from './time-of-day.ts';

// CloudDemoPlayerController.cpp:589, LightComponent.cpp:1131. SetLightColor
// stores an sRGB FColor after interpolation. ForgeAX expects linear RGB.
function sunLightChannel(linear: number): number {
  const encoded = linear <= 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055;
  const srgb = Math.round(encoded * 255) / 255;
  return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
}

export const VC_UE_CHANNEL = 'vc-ue/cloud-demo' as const;

export interface EngineConfig {
  readonly scene: string;
  readonly balanced: string;
  readonly compressed: string;
}

export interface CloudDemoStateSnapshot {
  readonly activePresetIndex: number;
  readonly preset: CloudPresetSpec;
  readonly timeOfDay: number;
  readonly formattedTime: string;
  readonly nearestTimePresetIndex: number;
  readonly cloudShapeLocked: boolean;
  readonly activeCloudShape: CloudShapeKeyframe;
  readonly activeSkyLighting: CloudShapeKeyframe;
  readonly sampleScales: readonly [number, number];
  readonly sunElevationDeg: number;
  readonly sunAzimuthDeg: number;
  readonly cameraMode: CameraControlMode;
  readonly cameraPose: Readonly<CameraPoseState>;
  readonly orbitTheta: number;
  readonly flySpeedMps: number;
  readonly hudVisible: boolean;
  readonly statGpuEnabled: boolean;
  readonly statUnitEnabled: boolean;
  readonly mouseLookLocked: boolean;
  readonly autoDemoPhaseLabel: string;
  readonly frameIndex: number;
}

export interface VcUeControlApi {
  readonly state: () => CloudDemoStateSnapshot;
  readonly details: () => DetailState;
  readonly edit: (id: string, value: unknown) => Promise<DetailState>;
  readonly reset: (id?: string) => Promise<DetailState>;
  readonly applyPreset: (index: number) => CloudDemoStateSnapshot;
  readonly setTimeOfDay: (hour: number) => CloudDemoStateSnapshot;
  readonly selectTimePreset: (keyframeIndex: number) => CloudDemoStateSnapshot;
  readonly setCloudShapeLocked: (locked: boolean) => CloudDemoStateSnapshot;
  readonly setCameraMode: (mode: CameraControlMode, theta?: number) => CloudDemoStateSnapshot;
  readonly resetCamera: () => CloudDemoStateSnapshot;
  readonly setBanner: (label: string) => CloudDemoStateSnapshot;
  readonly setHudVisible: (visible: boolean) => CloudDemoStateSnapshot;
  readonly setStatGpu: (enabled: boolean) => CloudDemoStateSnapshot;
  readonly setStatUnit: (enabled: boolean) => CloudDemoStateSnapshot;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseUrlOverrides(): {
  readonly orbitOnStart: boolean;
  readonly fixedPoseOnStart: boolean;
  readonly startPreset: number;
  readonly startKeyframe: number;
  readonly cvarOverrides: CloudCvarOverrides;
} {
  const loc = (globalThis as { location?: { search?: string } }).location;
  const params = new URLSearchParams(loc?.search ?? '');
  const hasFlag = (name: string) =>
    params.has(name) && params.get(name) !== '0' && params.get(name) !== 'false';
  const readNum = (name: string): number | undefined => {
    const raw = params.get(name);
    if (raw === null || raw === '') return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  };

  const vrtModeRaw = readNum('TestVrtMode');
  const upsampleRaw = readNum('TestUpsample');
  const reprojRaw = readNum('TestReprojBox');

  return {
    orbitOnStart: hasFlag('AutoDemo') || hasFlag('Orbit'),
    fixedPoseOnStart: hasFlag('FixedCompareShots') || hasFlag('TimeOfDayShots'),
    startPreset: Math.max(0, Math.min(5, Math.round(readNum('Preset') ?? 2))),
    startKeyframe: Math.max(
      0,
      Math.min(TIME_KEYFRAMES.length - 1, Math.round(readNum('TestKeyframe') ?? 1)),
    ),
    cvarOverrides: {
      vrtMode:
        vrtModeRaw !== undefined && vrtModeRaw >= 0 && vrtModeRaw <= 3
          ? (Math.round(vrtModeRaw) as 0 | 1 | 2 | 3)
          : undefined,
      vrtUpsamplingMode:
        upsampleRaw !== undefined && upsampleRaw >= 0 && upsampleRaw <= 4
          ? (Math.round(upsampleRaw) as 0 | 1 | 2 | 3 | 4)
          : undefined,
      vrtReprojectionBoxConstraint: reprojRaw !== undefined ? reprojRaw !== 0 : undefined,
      vrtMinDistanceKmToDisableDisocclusion: readNum('TestMinDisocc'),
      viewSampleScale: readNum('TestViewScale'),
      shadowSampleScale: readNum('TestShadowScale'),
      stopTransmittance: readNum('TestStopTrans'),
      screenPercentage: readNum('TestScreenPct'),
    },
  };
}

export interface DemoLayout {
  readonly inputAfter: typeof InputFrameStartScan;
  readonly sceneKey: string;
  readonly entityKeys: readonly string[];
  readonly route: CameraRoute;
  readonly resetMode: 'figure8' | 'free-fly';
  readonly fixture?: string;
  readonly viewpoints?: Readonly<Record<string, (current: CameraPoseState) => CameraPoseState>>;
}

export function createCloudDemo(layout: DemoLayout): Plugin.Object<EngineConfig> {
  return {
    name: 'vc-ue/engine',
    inject: ['world', 'assets', 'gameHost'],
    async apply(ctx, config) {
      const { world, assets, gameHost } = ctx;
      if (!assets || !gameHost) throw new Error('vc-ue requires gameHost and assets.');
      const resolveRenderer = (): Renderer | undefined =>
        (ctx.get('renderer', false) as Renderer | undefined) ?? gameHost.renderer;

      await ctx.effect(async function* () {
        const sceneHandle = (await assets.load(config.scene, 'scene')).unwrap();
        yield () => assets.release(sceneHandle).unwrap();

        const balanced = (await assets.load(config.balanced, cloudMaterialInstanceKind)).unwrap();
        yield () => assets.release(balanced).unwrap();
        const compressed = (
          await assets.load(config.compressed, cloudMaterialInstanceKind)
        ).unwrap();
        yield () => assets.release(compressed).unwrap();

        const base = assets.read(balanced).unwrap();
        const optimized = assets.read(compressed).unwrap();
        const live = assets.create(cloudMaterialInstanceKind, optimized).unwrap();
        yield () => assets.release(live).unwrap();

        const root = assets.instantiate(sceneHandle, world).unwrap();
        yield () => {
          worldDespawnScene(world, root).unwrap();
        };

        const source = assets.source(sceneHandle).unwrap();
        if (!source || assets.sourceKeyOf(source.guid) !== layout.sceneKey)
          throw Error('Unexpected cloud demo scene');
        const resolveEntity = (key: string) =>
          worldResolveSceneEntity(world, root, sceneEntity(layout.sceneKey, key)).unwrap();

        const entities = {
          camera: resolveEntity('camera'),
          sun: resolveEntity('sun'),
          skylight: resolveEntity('skylight'),
          atmosphere: resolveEntity('atmosphere'),
          cloud: resolveEntity('cloud'),
        } as const;

        const fixture = layout.fixture ? resolveEntity(layout.fixture) : undefined;
        const unregisterScene = gameHost.gameProjection?.registerRead({
          id: 'vc-ue5.scene',
          title: 'Scene and live entities',
          read: () => {
            const adopted = assets.source(sceneHandle).unwrap();
            return {
              guid: adopted?.guid ?? null,
              sourceKey: layout.sceneKey,
              root,
              sourcePath: adopted?.publication?.sourcePath ?? null,
              sourceRevision: adopted?.publication?.sourceRevision ?? null,
              generation: adopted?.publication?.generation ?? null,
              packageDigest: adopted?.publication?.digest ?? null,
              outputSetDigest: adopted?.publication?.outputSetDigest ?? null,
              entities: Object.fromEntries(
                layout.entityKeys.map((key) => [key, resolveEntity(key)]),
              ),
            };
          },
        });
        if (unregisterScene) yield unregisterScene;
        const urlCfg = parseUrlOverrides();
        const camState = createCameraControllerState(
          urlCfg.fixedPoseOnStart ? 'fixed-pose' : urlCfg.orbitOnStart ? 'figure8' : 'free-fly',
          layout.route,
        );

        let activePresetIndex = urlCfg.startPreset;
        let presetGeneration = 0;
        let currentSolarTime = TIME_KEYFRAMES[urlCfg.startKeyframe].hour;
        let cloudShapeLocked = false;
        let activeSkyLighting = evaluateCloudShapeForHour(currentSolarTime);
        let activeCloudShape = activeSkyLighting;
        let lockedCloudShape = activeCloudShape;
        let sunPos = evaluateSunSkyPosition(activeSkyLighting.lightPathHour);

        let hudVisible = true;
        let statGpuEnabled = true;
        let statUnitEnabled = false;
        let mouseLookLocked = false;
        let autoDemoPhaseLabel = '';
        let frameIndex = 0;

        // Mouse drag & wheel state forwarded from frontend HUD / canvas
        let pendingMouseDx = 0;
        let pendingMouseDy = 0;
        let pendingWheelSteps = 0;

        const port = gameHost.port;
        const edits = new Map<string, EditValue>();
        let detailError: string | undefined;
        let instanceValues: Readonly<Record<string, EditValue>> = {};
        let closed = false;
        yield () => {
          closed = true;
        };

        const groupValues = (domain: 'layer' | 'material' | 'rendering') => {
          const out: Record<string, EditValue> = {};
          for (const [id, value] of edits) {
            const field = detailById.get(id);
            if (!field) throw Error(`Unknown cloud field ${id}`);
            if (field.domain === domain && id !== 'layer.material') out[field.key] = value;
          }
          return out;
        };

        const readDetails = (): DetailState => {
          const layer = world.get(entities.cloud, VolumetricCloudLayer).unwrap();
          const rendering = world.get(entities.cloud, VolumetricCloudRendering).unwrap();
          const inputs: Record<string, EditValue> = {};
          for (const field of detailFields) {
            const id = fieldId(field);
            const current =
              field.domain === 'material'
                ? (instanceValues[field.key] ?? field.value)
                : id === 'layer.material'
                  ? (edits.get(id) ?? 'preset')
                  : field.domain === 'layer'
                    ? layer[field.key as keyof typeof layer]
                    : rendering[field.key as keyof typeof rendering];
            inputs[id] = displayValue(field, current);
          }
          const inspection = resolveRenderer()?.inspect({
            fields: ['cloudLayer', 'featureDiagnostics', 'gi', 'ssr', 'perFramePassNames'],
          });
          const sync = inspection?.featureDiagnostics?.find(
            (row) => row.identity === 'kernel.cloud-layer',
          );
          const view = inspection?.cloudLayer?.[`camera:${Number(entities.camera)}`];
          return {
            inputs,
            modified: [...edits.keys()],
            view,
            lighting: inspection && {
              gi: inspection.gi.effectiveMode,
              reason: inspection.gi.fallbackReason,
              ssr: inspection.ssr.status,
              ao: inspection.perFramePassNames.some((name) => name.includes('ssao')),
            },
            error:
              detailError ??
              (sync?.status === 'failed' ? JSON.stringify(sync.inspection) : undefined),
          };
        };

        const buildSnapshot = (): CloudDemoStateSnapshot => {
          const spec = CLOUD_PRESETS[activePresetIndex];
          const sampleScales = getEffectiveCloudSampleScales(
            spec,
            activeCloudShape.stratocumulusSampleWeight,
            urlCfg.cvarOverrides,
          );
          return {
            activePresetIndex,
            preset: spec,
            timeOfDay: currentSolarTime,
            formattedTime: formatTimeOfDay(currentSolarTime),
            nearestTimePresetIndex: getNearestTimePresetIndex(currentSolarTime),
            cloudShapeLocked,
            activeCloudShape,
            activeSkyLighting,
            sampleScales,
            sunElevationDeg: sunPos.correctedElevationDeg,
            sunAzimuthDeg: sunPos.azimuthDeg,
            cameraMode: camState.mode,
            cameraPose: { ...camState.pose },
            orbitTheta: camState.orbitTheta,
            flySpeedMps: camState.baseFlySpeedMps,
            hudVisible,
            statGpuEnabled,
            statUnitEnabled,
            mouseLookLocked,
            autoDemoPhaseLabel,
            frameIndex,
          };
        };

        const pushState = () => {
          port?.postMessage({
            channel: VC_UE_CHANNEL,
            type: 'state',
            state: buildSnapshot(),
          });
        };

        const syncCameraTransform = () => {
          const t = cameraPoseToTransform(camState.pose);
          world
            .set(entities.camera, Transform, {
              pos: [...t.pos],
              quat: [...t.quat],
            })
            .unwrap();
        };

        const layerDefaults = world.get(entities.cloud, VolumetricCloudLayer).unwrap();
        const renderDefaults = world.get(entities.cloud, VolumetricCloudRendering).unwrap();
        const applyCloudShapeToMaterialsAndLayer = () => {
          const spec = CLOUD_PRESETS[activePresetIndex];
          const sampleScales = getEffectiveCloudSampleScales(
            spec,
            activeCloudShape.stratocumulusSampleWeight,
            urlCfg.cvarOverrides,
          );

          const selected = edits.get('layer.material') ?? 'preset';
          const useCompressed =
            selected === 'preset' ? spec.useOptimizedMaterial : selected === 'compressed';
          const source = useCompressed ? optimized : base;
          const overrides = {
            ...(selected === 'master' ? {} : { ...source.overrides, ...activeCloudShape.values }),
            ...groupValues('material'),
          };
          assets.update(live, { overrides }).unwrap();
          instanceValues = overrides;
          world
            .set(entities.cloud, VolumetricCloudRendering, {
              ...renderDefaults,
              ...cloudRenderPolicy(spec, urlCfg.cvarOverrides),
              ...groupValues('rendering'),
            })
            .unwrap();
          const stopT =
            urlCfg.cvarOverrides.stopTransmittance !== undefined &&
            urlCfg.cvarOverrides.stopTransmittance > 0
              ? urlCfg.cvarOverrides.stopTransmittance
              : spec.stopTransmittance;

          world
            .set(entities.cloud, VolumetricCloudLayer, {
              ...layerDefaults,
              enabled: spec.cloudEnabled,
              materialInstance: live,
              bottomMeters: activeCloudShape.layerBottom * 1000,
              thicknessMeters: activeCloudShape.layerHeight * 1000,
              entryLimitMeters: 350_000,
              traceLimitMeters: spec.tracingMaxDistanceKm * 1000,
              viewSampleCountScale: sampleScales[0],
              shadowViewSampleCountScale: sampleScales[1],
              reflectionViewSampleCountScale: spec.reflSampleScale,
              shadowReflectionViewSampleCountScale: spec.shadowReflSampleScale,
              stopTransmittance: stopT,
              ...groupValues('layer'),
            })
            .unwrap();
        };

        const applySunSkyForActiveLighting = () => {
          const spec = CLOUD_PRESETS[activePresetIndex];
          sunPos = evaluateSunSkyPosition(activeSkyLighting.lightPathHour);

          world
            .set(entities.sun, DirectionalLight, {
              atmosphereSunLight: true,
              atmosphereSunLightIndex: 0,
              castCloudShadows: false,
              cloudScatteredLuminanceScale: [...activeSkyLighting.cloudLight],
              direction: [...sunPos.lightDirectionFx],
              color: activeSkyLighting.lightTint.map(sunLightChannel),
              intensity: UE5_BASE_DIR_LIGHT_INTENSITY * activeSkyLighting.lightIntensity,
              castShadow: spec.scalabilityLevel >= 1,
            })
            .unwrap();

          world
            .set(entities.skylight, Skylight, {
              intensity:
                UE5_BASE_SKY_LIGHT_INTENSITY *
                activeSkyLighting.skyIntensity *
                (spec.scalabilityLevel === 0 ? 0.8 : 1),
              cloudResolutionDivider: spec.skyLightCloudDiv,
            })
            .unwrap();

          // Atmosphere Rayleigh, Mie & UE5 SkyLuminanceFactor scaling
          world
            .set(entities.atmosphere, Atmosphere, {
              rayleighScattering: [
                UE5_BASE_RAYLEIGH_SCATTERING[0] * activeSkyLighting.rayleighScale,
                UE5_BASE_RAYLEIGH_SCATTERING[1] * activeSkyLighting.rayleighScale,
                UE5_BASE_RAYLEIGH_SCATTERING[2] * activeSkyLighting.rayleighScale,
              ],
              mieScattering: UE5_BASE_MIE_SCATTERING * activeSkyLighting.mieScale,
              skyLuminanceFactor: [...activeSkyLighting.skyLuminance],
              ...atmosphereQuality(spec.scalabilityLevel),
            })
            .unwrap();
        };

        // UE IndirectLightRendering.cpp:625–652 chooses an actual reflection method per view.
        const syncScreenEffects = (quality: number, hasLumen: boolean) => {
          const camera = entities.camera;
          const wantReflection = quality === 1 || (quality === 2 && !hasLumen);
          const wantAo = quality > 0 && !hasLumen;
          if (world.hasComponent(camera, ScreenSpaceReflection) !== wantReflection) {
            if (wantReflection)
              world.addComponent(camera, { component: ScreenSpaceReflection, data: {} }).unwrap();
            else world.removeComponent(camera, ScreenSpaceReflection).unwrap();
          }
          if (world.hasComponent(camera, AmbientOcclusion) !== wantAo) {
            if (wantAo)
              world.addComponent(camera, { component: AmbientOcclusion, data: {} }).unwrap();
            else world.removeComponent(camera, AmbientOcclusion).unwrap();
          }
        };

        const applyPreset = (presetIndex: number) => {
          presetGeneration++;
          activePresetIndex = Math.max(
            0,
            Math.min(CLOUD_PRESETS.length - 1, Math.round(presetIndex)),
          );
          const spec = CLOUD_PRESETS[activePresetIndex];
          const effScreenPct =
            urlCfg.cvarOverrides.screenPercentage !== undefined &&
            urlCfg.cvarOverrides.screenPercentage > 0
              ? urlCfg.cvarOverrides.screenPercentage
              : spec.screenPercentage;
          const resScale = Math.max(0.25, Math.min(1.0, effScreenPct / 100));

          const profile = buildCloudDemoStandardProfile({
            resolutionScale: resScale,
            scalabilityLevel: spec.scalabilityLevel,
          });

          const renderer = resolveRenderer();
          if (renderer) {
            const result = renderer.setProfile(profile);
            if (!result.ok) throw new Error(result.error.message);
            const gi = renderer.inspect({ fields: ['gi'] }).gi;
            syncScreenEffects(spec.scalabilityLevel, gi.effectiveMode === 'lumen-hwrt');
          }

          // BaseScalability.ini:614,636,671: Low/Medium use Q4 and High uses Q5.
          world
            .set(entities.camera, Camera, {
              antialias: ANTIALIAS_TSR,
              tsrQuality: spec.scalabilityLevel,
              bloomGaussianTier: spec.scalabilityLevel,
            })
            .unwrap();
          world
            .set(entities.camera, LensEffects, {
              vignetteIntensity: spec.scalabilityLevel === 0 ? 0 : 0.4,
            })
            .unwrap();

          applySunSkyForActiveLighting();
          applyCloudShapeToMaterialsAndLayer();
          pushState();
        };

        const setTimeOfDay = (newHour: number) => {
          let clamped = newHour;
          if (!Number.isFinite(clamped)) clamped = 12.0;
          clamped = Math.max(0, Math.min(24, clamped));
          currentSolarTime = clamped;

          activeSkyLighting = evaluateCloudShapeForHour(currentSolarTime);
          activeCloudShape = resolveActiveCloudShape(
            activeSkyLighting,
            cloudShapeLocked,
            lockedCloudShape,
          );

          applySunSkyForActiveLighting();
          applyCloudShapeToMaterialsAndLayer();
          pushState();
        };

        const setCloudShapeLocked = (locked: boolean) => {
          if (locked === cloudShapeLocked) return;
          if (locked) lockedCloudShape = activeCloudShape;
          cloudShapeLocked = locked;
          activeCloudShape = resolveActiveCloudShape(
            activeSkyLighting,
            cloudShapeLocked,
            lockedCloudShape,
          );
          applyCloudShapeToMaterialsAndLayer();
          pushState();
        };

        // Serialize texture activation and subsequent edits. No pending load may overwrite a reset.
        let editQueue = Promise.resolve();
        const change = (id?: string, input?: unknown, reset = false): Promise<DetailState> => {
          const task = editQueue.then(async () => {
            if (closed) throw Error('CloudDemo has closed');
            const before = new Map(edits);
            const field = id === undefined ? undefined : detailById.get(id);
            let release: (() => void) | undefined;
            try {
              if (id === undefined && reset) edits.clear();
              else if (id === undefined || !field) throw Error('Unknown cloud field');
              else if (reset) edits.delete(id);
              else {
                const value = toEngineValue(field, input);
                if (field.domain === 'material' && typeof value === 'string') {
                  const texture = (await assets.load(value, 'texture')).unwrap();
                  release = () => assets.release(texture).unwrap();
                  if (closed) throw Error('CloudDemo has closed');
                }
                edits.set(id, value);
              }
              applyCloudShapeToMaterialsAndLayer();
              detailError = undefined;
            } catch (error) {
              edits.clear();
              for (const [key, value] of before) edits.set(key, value);
              if (closed) throw error;
              detailError = error instanceof Error ? error.message : String(error);
              applyCloudShapeToMaterialsAndLayer();
            } finally {
              release?.();
            }
            pushState();
            return readDetails();
          });
          editQueue = task.then(
            () => undefined,
            () => undefined,
          );
          return task;
        };
        const sendDetails = (state: DetailState) => {
          if (!closed) port?.postMessage({ channel: VC_UE_CHANNEL, type: 'details', state });
        };

        // A presentation request observes the next actual submission, never the previous preset.
        let stopTiming: (() => void) | undefined;
        let observationPending = false;
        yield () => stopTiming?.();
        const requestTiming = () => {
          if (closed || !port || observationPending || stopTiming) return;
          const renderer = resolveRenderer();
          if (!renderer) {
            port.postMessage({ channel: VC_UE_CHANNEL, type: 'timing', reason: 'no-renderer' });
            return;
          }
          stopTiming = renderer.subscribe((event) => {
            if (event.kind !== 'frame-submitted' || event.receipt.presentation !== 'ready') return;
            stopTiming?.();
            stopTiming = undefined;
            const generation = presetGeneration;
            const receipt = event.receipt;
            observationPending = true;
            void renderer
              .observe(receipt, { include: ['timings'] })
              .then((result) => {
                if (closed || generation !== presetGeneration) return;
                const timings = result.ok ? result.value.timings : undefined;
                const frame = timings && 'frame' in timings ? timings.frame : undefined;
                if (
                  frame &&
                  (frame.frameId !== receipt.frameId ||
                    frame.deviceGeneration !== receipt.deviceGeneration ||
                    frame.graphGeneration !== receipt.graphGeneration)
                ) {
                  port.postMessage({
                    channel: VC_UE_CHANNEL,
                    type: 'timing',
                    reason: 'stale-frame',
                  });
                  return;
                }
                port.postMessage({
                  channel: VC_UE_CHANNEL,
                  type: 'timing',
                  timings,
                  reason: result.ok ? undefined : result.error.code,
                });
              })
              .catch((error: unknown) => {
                if (!closed)
                  port.postMessage({
                    channel: VC_UE_CHANNEL,
                    type: 'timing',
                    reason: String(error),
                  });
              })
              .finally(() => {
                observationPending = false;
              });
          });
        };

        const resetView = () => {
          resetCameraToOrbitStart(camState);
          camState.mode = layout.resetMode;
          if (fixture !== undefined)
            world.set(fixture, Visibility, { state: VisibilityStateValue.visible }).unwrap();
        };
        const toggleFixture = () => {
          if (fixture === undefined) return;
          const visible =
            world.get(fixture, Visibility).unwrap().state === VisibilityStateValue.visible;
          world
            .set(fixture, Visibility, {
              state: visible ? VisibilityStateValue.hidden : VisibilityStateValue.visible,
            })
            .unwrap();
        };
        const handleAction = (msg: Record<string, unknown>) => {
          const action = typeof msg.action === 'string' ? msg.action : '';
          switch (action) {
            case 'toggle-fixture':
              toggleFixture();
              return;
            case 'viewpoint': {
              if (
                typeof msg.key !== 'string' ||
                !layout.viewpoints ||
                !Object.hasOwn(layout.viewpoints, msg.key)
              )
                return;
              camState.pose = layout.viewpoints[msg.key](camState.pose);
              camState.mode = 'free-fly';
              world
                .set(entities.camera, Camera, {
                  historyVersion: world.get(entities.camera, Camera).unwrap().historyVersion + 1,
                })
                .unwrap();
              syncCameraTransform();
              pushState();
              return;
            }
            case 'read-timing':
              requestTiming();
              return;
            case 'read-details':
              sendDetails(readDetails());
              return;
            case 'edit-detail':
              if (typeof msg.id === 'string') void change(msg.id, msg.value).then(sendDetails);
              return;
            case 'reset-detail':
              if (msg.id === undefined || typeof msg.id === 'string')
                void change(msg.id, undefined, true).then(sendDetails);
              return;
            case 'request-state':
              pushState();
              return;
            case 'select-preset':
              if (typeof msg.index === 'number') applyPreset(msg.index);
              return;
            case 'set-time':
              if (typeof msg.hour === 'number') setTimeOfDay(msg.hour);
              return;
            case 'select-time-preset':
              if (typeof msg.index === 'number' && TIME_KEYFRAMES[msg.index]) {
                setTimeOfDay(TIME_KEYFRAMES[msg.index].hour);
              }
              return;
            case 'toggle-cloud-lock':
              setCloudShapeLocked(!cloudShapeLocked);
              return;
            case 'toggle-camera':
              toggleFigure8FreeFly(camState);
              syncCameraTransform();
              pushState();
              return;
            case 'reset-camera':
              resetView();
              syncCameraTransform();
              pushState();
              return;
            case 'toggle-stat-gpu':
              statGpuEnabled = !statGpuEnabled;
              pushState();
              return;
            case 'toggle-stat-unit':
              statUnitEnabled = !statUnitEnabled;
              pushState();
              return;
            case 'set-mouse-lock':
              mouseLookLocked = Boolean(msg.locked);
              if (mouseLookLocked) camState.mode = 'free-fly';
              pushState();
              return;
            case 'toggle-hud':
              hudVisible = !hudVisible;
              pushState();
              return;
            case 'mouse-delta':
              if (typeof msg.dx === 'number') pendingMouseDx += msg.dx;
              if (typeof msg.dy === 'number') pendingMouseDy += msg.dy;
              return;
            case 'wheel':
              if (typeof msg.steps === 'number') pendingWheelSteps += msg.steps;
              return;
            default:
              return;
          }
        };

        if (port) {
          const onMessage = (event: MessageEvent) => {
            if (isRecord(event.data) && event.data.channel === VC_UE_CHANNEL) {
              handleAction(event.data);
            }
          };
          port.addEventListener?.('message', onMessage);
          port.start?.();
          yield () => port.removeEventListener?.('message', onMessage);
        }

        const controlApi: VcUeControlApi = {
          state: () => buildSnapshot(),
          details: readDetails,
          edit: (id, value) => change(id, value),
          reset: (id) => change(id, undefined, true),
          applyPreset: (index) => {
            applyPreset(index);
            return buildSnapshot();
          },
          setTimeOfDay: (hour) => {
            setTimeOfDay(hour);
            return buildSnapshot();
          },
          selectTimePreset: (kIdx) => {
            if (TIME_KEYFRAMES[kIdx]) setTimeOfDay(TIME_KEYFRAMES[kIdx].hour);
            return buildSnapshot();
          },
          setCloudShapeLocked: (locked) => {
            setCloudShapeLocked(locked);
            return buildSnapshot();
          },
          setCameraMode: (mode, theta) => {
            if (mode === 'fixed-pose') {
              setCameraFixedPose(camState, theta ?? Math.PI);
            } else if (mode === 'figure8') {
              resetCameraToOrbitStart(camState);
              if (theta !== undefined) {
                camState.orbitTheta = theta;
                stepFigure8Orbit(camState, 0);
              }
            } else if (mode === 'auto-demo-fly') {
              camState.mode = 'auto-demo-fly';
              camState.autoFlyElapsed = 0;
            } else {
              camState.mode = 'free-fly';
            }
            syncCameraTransform();
            pushState();
            return buildSnapshot();
          },
          resetCamera: () => {
            resetView();
            syncCameraTransform();
            pushState();
            return buildSnapshot();
          },
          setBanner: (label) => {
            autoDemoPhaseLabel = label;
            pushState();
            return buildSnapshot();
          },
          setHudVisible: (visible) => {
            hudVisible = visible;
            pushState();
            return buildSnapshot();
          },
          setStatGpu: (enabled) => {
            statGpuEnabled = enabled;
            pushState();
            return buildSnapshot();
          },
          setStatUnit: (enabled) => {
            statUnitEnabled = enabled;
            pushState();
            return buildSnapshot();
          },
        };

        const hostGlobal = globalThis as { __vcUeController?: VcUeControlApi };
        hostGlobal.__vcUeController = controlApi;
        yield () => {
          delete hostGlobal.__vcUeController;
        };

        const projectCloud = () =>
          JSON.parse(JSON.stringify({ state: buildSnapshot(), details: readDetails() }));
        const unregisterCloud = gameHost.gameProjection?.registerRead({
          id: 'vc-ue5.cloud',
          title: 'Volume material and submitted view',
          read: projectCloud,
          workspace: { entity: () => entities.cloud, read: projectCloud },
        });
        if (unregisterCloud) yield unregisterCloud;

        // Initial sync
        syncCameraTransform();
        applyPreset(activePresetIndex);

        let aspect = 16 / 9;
        let prevKeys = new Set<string>();

        const demoSystem = defineSystem({
          name: 'vc-ue-cloud-demo-system',
          after: [layout.inputAfter],
          before: [PropagateTransforms],
          queries: [],
          fn: () => {
            frameIndex += 1;
            const size = gameHost.drawingBufferSize?.();
            if (size && size.width > 0 && size.height > 0 && size.width / size.height !== aspect) {
              aspect = size.width / size.height;
              world.set(entities.camera, Camera, { aspect }).unwrap();
            }

            const dt = Math.min(0.1, Math.max(0, world.getResource(Time).delta));
            const kb = world.getResource<InputSnapshot>(INPUT_SNAPSHOT_RESOURCE_KEY)?.keyboard;

            const down = (code: string) => Boolean(kb?.downCode(code));
            const justPressed = (code: string) => down(code) && !prevKeys.has(code);

            if (kb) {
              // Preset hotkeys 0-5
              if (justPressed('Digit0') || justPressed('Numpad0')) applyPreset(0);
              else if (justPressed('Digit1') || justPressed('Numpad1')) applyPreset(1);
              else if (justPressed('Digit2') || justPressed('Numpad2')) applyPreset(2);
              else if (justPressed('Digit3') || justPressed('Numpad3')) applyPreset(3);
              else if (justPressed('Digit4') || justPressed('Numpad4')) applyPreset(4);
              else if (justPressed('Digit5') || justPressed('Numpad5')) applyPreset(5);

              // Time scrubbing [ / ] at 2.5 h/s (`CloudDemoPlayerController.cpp:L1017-L1029`)
              const timeScrubRate = 2.5;
              if (down('BracketLeft')) {
                let nextH = currentSolarTime - timeScrubRate * dt;
                if (nextH < 0) nextH += 24;
                setTimeOfDay(nextH);
              }
              if (down('BracketRight')) {
                let nextH = currentSolarTime + timeScrubRate * dt;
                if (nextH >= 24) nextH -= 24;
                setTimeOfDay(nextH);
              }

              if (justPressed('KeyO')) toggleFixture();
              if (justPressed('KeyL')) setCloudShapeLocked(!cloudShapeLocked);
              if (justPressed('KeyF')) {
                toggleFigure8FreeFly(camState);
                pushState();
              }
              if (justPressed('KeyR')) {
                resetView();
                pushState();
              }
              if (justPressed('KeyG')) {
                statGpuEnabled = !statGpuEnabled;
                pushState();
              }
              if (justPressed('KeyU')) {
                statUnitEnabled = !statUnitEnabled;
                pushState();
              }
              if (justPressed('KeyH')) {
                hudVisible = !hudVisible;
                pushState();
              }
              const tracked = [
                'Digit0',
                'Digit1',
                'Digit2',
                'Digit3',
                'Digit4',
                'Digit5',
                'Numpad0',
                'Numpad1',
                'Numpad2',
                'Numpad3',
                'Numpad4',
                'Numpad5',
                'KeyO',
                'KeyL',
                'KeyF',
                'KeyR',
                'KeyG',
                'KeyU',
                'KeyH',
              ];
              const nextPrev = new Set<string>();
              for (const c of tracked) {
                if (down(c)) nextPrev.add(c);
              }
              prevKeys = nextPrev;
            }

            if (dt > 0) {
              const fwd = (down('KeyW') ? 1 : 0) - (down('KeyS') ? 1 : 0);
              const right = (down('KeyD') ? 1 : 0) - (down('KeyA') ? 1 : 0);
              const up =
                (down('KeyE') || down('Space') ? 1 : 0) -
                (down('KeyQ') || down('ControlLeft') ? 1 : 0);
              const keyYaw = (down('ArrowRight') ? 1 : 0) - (down('ArrowLeft') ? 1 : 0);
              const keyPitch = (down('ArrowUp') ? 1 : 0) - (down('ArrowDown') ? 1 : 0);
              const boost = down('ShiftLeft') || down('ShiftRight');

              const manualInput =
                fwd !== 0 ||
                right !== 0 ||
                up !== 0 ||
                keyYaw !== 0 ||
                keyPitch !== 0 ||
                pendingMouseDx !== 0 ||
                pendingMouseDy !== 0 ||
                pendingWheelSteps !== 0;

              if (manualInput && camState.mode !== 'free-fly') {
                camState.mode = 'free-fly';
                pushState();
              }
              if (camState.mode === 'figure8') {
                stepFigure8Orbit(camState, dt);
                syncCameraTransform();
              } else if (camState.mode === 'auto-demo-fly') {
                stepAutoDemoFly(camState, dt);
                syncCameraTransform();
              } else if (manualInput) {
                const prevSpeed = camState.baseFlySpeedMps;
                stepFreeFly(
                  camState,
                  {
                    forward: fwd,
                    right,
                    up,
                    boost,
                    keyYaw,
                    keyPitch,
                    mouseDx: pendingMouseDx,
                    mouseDy: pendingMouseDy,
                    wheelSteps: pendingWheelSteps,
                  },
                  dt,
                );
                pendingMouseDx = 0;
                pendingMouseDy = 0;
                pendingWheelSteps = 0;
                syncCameraTransform();
                if (camState.baseFlySpeedMps !== prevSpeed) {
                  pushState();
                }
              }
            }
          },
        });

        world.addSystem(Update, demoSystem).unwrap();
        yield () => {
          world.removeSystem(Update, demoSystem);
        };
      });
    },
  };
}
