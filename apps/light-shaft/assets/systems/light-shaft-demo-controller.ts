import type { AssetRegistry } from '@forgeax/engine/assets-runtime';
import type { World } from '@forgeax/engine/ecs';
import {
  ANTIALIAS_FXAA, ANTIALIAS_MSAA, ANTIALIAS_NONE, ANTIALIAS_TAA, ANTIALIAS_TEMPORAL_UPSCALER,
  Atmosphere, Camera, CAMERA_EXPOSURE_MODE_AUTO, CAMERA_EXPOSURE_MODE_MANUAL,
  DEFAULT_STANDARD_PROFILE, DirectionalLight, Fog,
  VolumetricFog, VolumetricFogSamplingValue, type Renderer,
} from '@forgeax/engine/render';
import { sceneEntity, worldDespawnScene, worldResolveSceneEntity } from '@forgeax/engine/scene';
import type { AssetHandle } from '@forgeax/engine/types';
import { SCENE_KEYS } from '../shared/asset-refs.ts';
import { alpineExposure, primarySun } from '../shared/scene-defaults.ts';
import { createCameraController } from './camera-controller.ts';
import {
  clamp, isAntialiasMode, isPreset, isVector, type AntialiasMode, type ConsumersState,
  type DemoCommand, type DemoStateSnapshot, type ExposureMode, type LightShaftParamsState,
  type PresetId, type ProfileLightShaftsState, type RenderPathMode, type ScaleScenarioId,
  type SceneId, type SunOrbitState, type Vec3,
} from './protocol.ts';

const RAD = Math.PI / 180;
const defaults: ProfileLightShaftsState = {
  enabled: true, downSampleFactor: 2, blurPasses: 3, numSamples: 12,
  firstPassDistance: 0.1,
};
const OVERRIDE_ALPINE: Vec3 = [0.303, -0.191, 0.934];
const OVERRIDE_ATRIUM: Vec3 = [0.406, -0.375, 0.833];

const ANTIALIAS_CODE: Record<AntialiasMode, number> = {
  none: ANTIALIAS_NONE,
  fxaa: ANTIALIAS_FXAA,
  msaa: ANTIALIAS_MSAA,
  taa: ANTIALIAS_TAA,
  'temporal-upscaler': ANTIALIAS_TEMPORAL_UPSCALER,
};

import { resolveRenderQualityBudgets } from '@forgeax/engine/render-kernel';

const HIGH_QUALITY_GROUPS = {
  resolution: 'high',
  shadows: 'high',
  ambientOcclusion: 'high',
  reflections: 'high',
  globalIllumination: 'high',
  volumetrics: 'high',
  textures: 'high',
  shading: 'high',
} as const;

function direction(azimuth: number, elevation: number): Vec3 {
  const a = azimuth * RAD, e = elevation * RAD;
  return [-Math.sin(a) * Math.cos(e), -Math.sin(e), Math.cos(a) * Math.cos(e)];
}

function orbit([x, y, z]: Vec3) {
  return { azimuthDeg: Math.atan2(-x, z) / RAD, elevationDeg: Math.atan2(-y, Math.hypot(x, z)) / RAD };
}

function parameters(alpine: boolean, preset: PresetId): LightShaftParamsState {
  const { shafts } = primarySun(alpine);
  return {
    ...shafts,
    occlusionDepthRange: preset === 5 ? 1200 : shafts.occlusionDepthRange,
    lightShaftBloom: preset !== 1 && preset !== 5,
    lightShaftOverrideDirection: [0, 0, 0],
  };
}

function errorMessage(cause: unknown) {
  const message = cause instanceof Error ? cause.message : String(cause);
  switch (message) {
    case 'Expected a finite number': return '请输入有限数值';
    case 'Camera needs two distinct finite points': return '相机位置和目标点必须不同，且坐标必须为有限数值';
    case 'Invalid breathing phase': return '镜头呼吸相位无效';
    default: return message;
  }
}

function clampVec3(v: Vec3, min: number, max: number): Vec3 {
  return [clamp(v[0], min, max), clamp(v[1], min, max), clamp(v[2], min, max)];
}

function patchParams(current: LightShaftParamsState, patch: Partial<LightShaftParamsState>): LightShaftParamsState {
  const p = { ...current, ...patch };
  if (!isVector(p.lightShaftOverrideDirection)) throw new Error('光轴覆盖方向无效');
  if (!isVector(p.bloomTint)) throw new Error('泛光色调无效');
  p.lightShaftOverrideDirection = clampVec3(p.lightShaftOverrideDirection, -1, 1);
  p.bloomTint = clampVec3(p.bloomTint, 0, 1);
  p.occlusionMaskDarkness = clamp(p.occlusionMaskDarkness, 0, 1);
  p.occlusionDepthRange = clamp(p.occlusionDepthRange, 0.1, 5000);
  p.bloomScale = clamp(p.bloomScale, 0, 10);
  p.bloomThreshold = clamp(p.bloomThreshold, 0, 4);
  p.bloomMaxBrightness = clamp(p.bloomMaxBrightness, 0, 100);
  return p;
}

export async function preloadScenes(
  assets: AssetRegistry, config: Record<SceneId, string>, signal: AbortSignal,
) {
  const load = async (id: SceneId) =>
    (await assets.load(assets.parseGuid(config[id]), 'scene', { usage: 'render', signal })).unwrap();
  const alpine = await load('alpine');
  try {
    const atrium = await load('atrium');
    return {
      alpine, atrium,
      dispose() {
        const a = assets.release(alpine);
        const b = assets.release(atrium);
        a.unwrap();
        b.unwrap();
      },
    };
  } catch (cause) {
    assets.release(alpine).unwrap();
    throw cause;
  }
}

export function createDemoController(
  world: World, assets: AssetRegistry, scenes: Record<SceneId, AssetHandle<'scene'>>,
  getRenderer: () => Renderer | undefined,
) {
  const camera = createCameraController(world);
  let scene: SceneId = 'atrium';
  let preset: PresetId = 2;
  let params = parameters(true, 2);
  let sun: SunOrbitState;
  let consumers: ConsumersState;
  let profile = { ...defaults };
  let renderPath: RenderPathMode = 'deferred';
  let antialiasMode: AntialiasMode = 'taa';
  let renderScale = 1;
  let exposureMode: ExposureMode = 'manual';
  let manualExposure = 1;
  let preExposure = 1;
  let abCompareHidden = false;
  let hudVisible = true;
  let gpuPanelOpen = true;
  let error: string | null = null;
  let active: ReturnType<typeof instantiate> | undefined;
  let historyVersion = 0;

  function resetTemporalHistory() {
    if (!active) return;
    historyVersion = (historyVersion + 1) >>> 0;
    world.set(active.camera, Camera, { historyVersion }).unwrap();
  }

  function applyAntialias(nextMode = antialiasMode) {
    if (!isAntialiasMode(nextMode)) throw new Error('抗锯齿模式无效');
    antialiasMode = nextMode;
    if (!active) return;
    world.set(active.camera, Camera, {
      antialias: ANTIALIAS_CODE[antialiasMode],
    }).unwrap();
  }

  function instantiate(id: SceneId) {
    const root = assets.instantiate(scenes[id], world).unwrap();
    try {
      const resolve = (name: string) =>
        worldResolveSceneEntity(world, root, sceneEntity(SCENE_KEYS[id], name)).unwrap();
      const atmosphere = resolve('Atmosphere'), fog = resolve('HeightFog');
      return {
        root, atmosphere, fog, camera: resolve('MainCamera'), sun: resolve('SunLight'),
        volume: id === 'alpine' ? resolve('ValleyVolumetricFog') : fog,
        atmosphereData: structuredClone(world.get(atmosphere, Atmosphere).unwrap()),
        fogData: structuredClone(world.get(fog, Fog).unwrap()),
      };
    } catch (cause) {
      worldDespawnScene(world, root).unwrap();
      throw cause;
    }
  }

  function dispose() {
    if (active) worldDespawnScene(world, active.root).unwrap();
    active = undefined;
  }

  function setConsumers(patch: Partial<ConsumersState>) {
    const a = active!;
    if (patch.atmosphere !== undefined && patch.atmosphere !== consumers.atmosphere) {
      if (patch.atmosphere) world.addComponent(a.atmosphere, { component: Atmosphere, data: a.atmosphereData }).unwrap();
      else world.removeComponent(a.atmosphere, Atmosphere).unwrap();
      consumers.atmosphere = patch.atmosphere;
    }
    if (patch.fog !== undefined && patch.fog !== consumers.fog) {
      if (patch.fog) world.addComponent(a.fog, { component: Fog, data: a.fogData }).unwrap();
      else world.removeComponent(a.fog, Fog).unwrap();
      consumers.fog = patch.fog;
    }
    if (patch.volumetricFog !== undefined && patch.volumetricFog !== consumers.volumetricFog) {
      const alpine = scene === 'alpine';
      if (patch.volumetricFog) {
        world.addComponent(a.volume, { component: VolumetricFog, data: {
          light: a.sun, sampling: VolumetricFogSamplingValue.uniform,
          boundsMin: alpine ? [0, 12.5, -50] : [-10, 0, -12],
          boundsMax: alpine ? [220, 77.5, 130] : [10, 14, 14],
          extinction: alpine ? [0.00032, 0.00032, 0.00032] : [0.0045, 0.0045, 0.0045],
          albedo: alpine ? [0.55, 0.65, 0.78] : [0.92, 0.95, 1],
          emission: [0, 0, 0], anisotropy: alpine ? 0.62 : 0.55, maxDistance: alpine ? 600 : 60,
        } }).unwrap();
      } else world.removeComponent(a.volume, VolumetricFog).unwrap();
      consumers.volumetricFog = patch.volumetricFog;
    }
  }

  function writeLights(moveSun = false) {
    const a = active!;
    const primary = {
      ...params,
      intensity: sun.intensity,
      ...(moveSun && { direction: direction(sun.azimuthDeg, sun.elevationDeg) }),
      lightShaftOcclusion: !abCompareHidden && params.lightShaftOcclusion,
      lightShaftBloom: !abCompareHidden && params.lightShaftBloom,
    };
    world.set(a.sun, DirectionalLight, primary).unwrap();
  }

  function expose(mode: ExposureMode, value = manualExposure) {
    if (mode !== 'auto' && mode !== 'manual') throw new Error('曝光模式无效');
    const exposure = clamp(value, 0.01, 100);
    world.set(active!.camera, Camera, {
      exposureMode: mode === 'auto' ? CAMERA_EXPOSURE_MODE_AUTO : CAMERA_EXPOSURE_MODE_MANUAL,
      exposure, compensationEv: -0.3,
    }).unwrap();
    exposureMode = mode;
    manualExposure = exposure;
    preExposure = exposure;
  }

  function updateProfile(
    path: RenderPathMode,
    patch: Partial<ProfileLightShaftsState>,
    nextScale = renderScale,
  ) {
    try {
      const renderer = getRenderer();
      if (!renderer) throw new Error('渲染器暂不可用');
      if (path !== 'forward' && path !== 'deferred') throw new Error('渲染路径无效');
      const clampedScale = Number(clamp(nextScale, 0.5, 1).toFixed(4));
      const p: ProfileLightShaftsState = {
        enabled: patch.enabled ?? profile.enabled,
        downSampleFactor: Math.round(clamp(patch.downSampleFactor ?? profile.downSampleFactor, 1, 8)),
        blurPasses: Math.round(clamp(patch.blurPasses ?? profile.blurPasses, 0, 6)),
        numSamples: Math.round(clamp(patch.numSamples ?? profile.numSamples, 4, 32)),
        firstPassDistance: clamp(patch.firstPassDistance ?? profile.firstPassDistance, 0.01, 1),
      };
      const current = renderer.inspect().profile;
      const baseQuality = current.quality ?? resolveRenderQualityBudgets(HIGH_QUALITY_GROUPS);
      const quality =
        clampedScale < 0.999 || current.quality !== undefined
          ? { ...baseQuality, resolutionScale: clampedScale }
          : undefined;
      const next = {
        ...DEFAULT_STANDARD_PROFILE,
        ...current,
        ...(quality !== undefined ? { quality } : {}),
        renderPath: path,
        atmosphere: { ...current.atmosphere, aerialPerspectiveQuality: 'fast' as const },
        ambientOcclusion: {
          ...DEFAULT_STANDARD_PROFILE.ambientOcclusion,
          ...current.ambientOcclusion,
          enabled: false,
        },
        lightShafts: p,
      };
      const result = renderer.setProfile(next);
      if (!result.ok) throw result.error;
      profile = p;
      renderPath = path;
      renderScale = clampedScale;
      error = null;
    } catch (cause) {
      error = '画质配置更新失败：' + errorMessage(cause);
    }
  }

  function applyScaleScenario(scenario: ScaleScenarioId) {
    switch (scenario) {
      case 'taa-100':
        applyAntialias('taa');
        updateProfile(renderPath, {}, 1);
        break;
      case 'upscaler-75':
        applyAntialias('temporal-upscaler');
        updateProfile(renderPath, {}, 0.75);
        break;
      case 'fxaa-75':
        applyAntialias('fxaa');
        updateProfile(renderPath, {}, 0.75);
        break;
      case 'none-75':
        applyAntialias('none');
        updateProfile(renderPath, {}, 0.75);
        break;
      default:
        throw new Error('未知抗锯齿与渲染缩放预设');
    }
    resetTemporalHistory();
  }

  function select(id: PresetId, instant = false, directScene?: SceneId) {
    if (!isPreset(id)) throw new Error('请选择预设 1 至 5');
    const alpine = id === 4 ? (directScene ?? scene) === 'alpine' : [1, 2, 5].includes(id);
    const next = alpine ? 'alpine' : 'atrium';
    const changed = !active || next !== scene;
    if (changed) {
      dispose();
      active = instantiate(next);
      scene = next;
      consumers = { atmosphere: true, fog: true, volumetricFog: false };
      applyAntialias();
    }
    const preserveSun = id === 4 && !changed;
    preset = id;
    if (!preserveSun) {
      const baseline = primarySun(alpine);
      sun = {
        ...orbit(baseline.direction),
        intensity: baseline.intensity,
      };
      params = parameters(alpine, id);
      setConsumers({ atmosphere: true, fog: true, volumetricFog: id === 5 });
      expose(alpine ? 'manual' : 'auto', alpine ? alpineExposure : 1);
      camera.preset(active!.camera, alpine ? (id === 5 ? 'A6' : 'A1') : 'B1', instant || changed);
    }
    if (id === 4) {
      params = patchParams(params, {
        lightShaftOverrideDirection: [...(alpine ? OVERRIDE_ALPINE : OVERRIDE_ATRIUM)],
        lightShaftBloom: true,
      });
    }
    writeLights(!preserveSun);
    // Only reset main camera temporal history on genuine scene switches (CameraCut).
    if (changed) resetTemporalHistory();
    if (!preserveSun && (!profile.enabled || directScene !== undefined)) {
      updateProfile(renderPath, { enabled: true });
    }
  }

  function dispatchViewCommand(cmd: DemoCommand): boolean {
    switch (cmd.kind) {
      case 'requestState': return true;
      case 'setPreset': select(cmd.id, cmd.instant); return true;
      case 'setScene':
        if (cmd.scene === 'alpine' || cmd.scene === 'atrium') select(cmd.scene === 'alpine' ? 2 : 3, true);
        return true;
      case 'setCamera': camera.setCamera(cmd.position, cmd.target, cmd.fovDeg); return true;
      case 'setCameraTaa': applyAntialias(cmd.enabled ? 'taa' : 'none'); return true;
      case 'setAntialiasMode': {
        const prev = antialiasMode;
        applyAntialias(cmd.mode);
        if (prev !== antialiasMode) resetTemporalHistory();
        return true;
      }
      case 'setRenderScale': updateProfile(renderPath, {}, cmd.scale); return true;
      case 'setScaleScenario': applyScaleScenario(cmd.scenario); return true;
      case 'setBreathing': camera.setBreathing(cmd.enabled); return true;
      case 'stepBreathingPhase': camera.stepBreathingPhase(cmd.phaseRad); return true;
      case 'setHudVisible': hudVisible = Boolean(cmd.visible); return true;
      case 'setGpuPanelOpen': gpuPanelOpen = Boolean(cmd.open); return true;
      default: return false;
    }
  }

  function dispatchLightingCommand(cmd: DemoCommand) {
    switch (cmd.kind) {
      case 'setAbCompareHidden':
        if (abCompareHidden !== cmd.hidden) {
          abCompareHidden = cmd.hidden;
          writeLights();
        }
        break;
      case 'setExposureMode': expose(cmd.mode, cmd.manualExposure); break;
      case 'setProfile': updateProfile(renderPath, cmd.patch); break;
      case 'setRenderPath': updateProfile(cmd.path, {}); break;
      case 'setParams':
        params = patchParams(params, cmd.patch);
        writeLights();
        break;
      case 'setConsumers': setConsumers(cmd.patch); break;
      case 'setSun': {
        const p = { ...sun, ...cmd.patch };
        p.azimuthDeg = clamp(p.azimuthDeg, -180, 180);
        p.elevationDeg = clamp(p.elevationDeg, -10, 85);
        p.intensity = clamp(p.intensity, 0, 100000);
        sun = p;
        writeLights(true);
        break;
      }
    }
  }

  function dispatch(cmd: DemoCommand) {
    try {
      if (!dispatchViewCommand(cmd)) dispatchLightingCommand(cmd);
    } catch (cause) {
      error = errorMessage(cause);
    }
  }

  return {
    dispose, dispatch, tick: camera.tick,
    isGpuTimingsActive: () => hudVisible && gpuPanelOpen,
    start(query: URLSearchParams) {
      const id = Number(query.get('preset'));
      const initial = query.get('scene') === 'alpine' ? 'alpine' : 'atrium';
      select(isPreset(id) ? id : query.get('scene') === 'atrium' ? 3 : 2, true, initial);
      const aa = query.get('aa');
      if (isAntialiasMode(aa)) applyAntialias(aa);
      const scaleParam = query.get('renderScale');
      if (scaleParam !== null && Number.isFinite(Number(scaleParam))) {
        updateProfile(renderPath, {}, Number(scaleParam));
      }
      const expParam = query.get('exposure');
      if (expParam !== null && Number.isFinite(Number(expParam))) {
        expose('manual', Number(expParam));
      }
    },
    snapshot(): Omit<DemoStateSnapshot, 'telemetry'> {
      return {
        scene, preset, params, sun, consumers, profile, renderPath,
        antialiasMode, renderScale, cameraTaaEnabled: antialiasMode === 'taa',
        exposureMode, manualExposure, preExposure,
        abCompareHidden, hudVisible, gpuPanelOpen, ...camera.snapshot(), error,
      };
    },
  };
}
