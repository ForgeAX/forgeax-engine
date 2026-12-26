import type { GameHost } from '@forgeax/engine/app';
import type { AssetRegistry } from '@forgeax/engine/assets-runtime';
import {
  defineSystem,
  Time,
  Update,
  type EntityHandle,
  type TimeScaleLease,
  type World,
} from '@forgeax/engine/ecs';
import {
  VIDEO_SOURCE_PROVIDER_KEY,
  VideoPlayer,
  type VideoSourceProvider,
} from '@forgeax/engine/assets-runtime';
import {
  DirectionalLight,
  Fog,
  LIGHT_FUNCTION_UV_MODE_VALUE,
  LightFunction,
  PointLight,
  readLightFunctionAtlasSettings,
  readLightFunctionAtlasStats,
  RectAreaLight,
  renderFeatureTextureSource,
  setLightFunctionAtlasSettings,
  SKYBOX_MODE_CUBEMAP,
  SkyboxBackground,
  SpotLight,
  type Renderer,
} from '@forgeax/engine/render';
import { Transform } from '@forgeax/engine/scene';
import type {
  AssetHandle,
  EquirectAsset,
  LightFunctionAtlasFormat,
  LightFunctionUvMode,
  MaterialAsset,
  MaterialValue,
  VideoAsset,
} from '@forgeax/engine/types';
import { RT2D_RIPPLE_TARGET_NAME } from '../rt2d-ripple.ts';
import {
  guidText,
  LF_MATERIAL_REFS,
  LF_MEDIA_REFS,
  LF_STRESS_LIGHT_COUNT,
  LF_TEXTURE_REFS,
  SAMPLER_REFS,
} from '../shared/asset-refs.ts';
import { LOCAL_LIGHT_FUNCTION_FADE_DISTANCE } from '../shared/scene-layout.ts';
import {
  DEFAULT_COURTYARD_LIGHTS_STATE,
  parseCorridorCurvePreset,
  parseUvMode,
  type AtlasSlotLabelState,
  type CourtyardAtlasTelemetry,
  type CourtyardHeroParamsState,
  type CourtyardLightsState,
  type CourtyardRenderPath,
  type CourtyardTimeSpeed,
  type LightFunctionGroupId,
} from './protocol.ts';
import { SCENE_ENTITY_KEYS, tryResolveCourtyardEntity } from './scene-refs.ts';

const DEFAULT_FOG_DENSITY = 0.0075;
// Preserve L_A2 brick-niche aspect ratio (0.35 / 0.50) when adjusting the uniform scale slider.
const A2_SCALE_Y_RATIO = 0.35 / 0.5;
const DEFAULT_PIP_LAYOUT = Object.freeze({
  sizePx: 200,
  rightPx: 16,
  topPx: 16,
  gridOpacity: 0.45,
});

/** Staggered courtyard perimeter positions for the +10 unique-material eviction stress test. */
const STRESS_LIGHT_SPOTS: readonly {
  readonly pos: readonly [number, number, number];
  readonly target: readonly [number, number, number];
  readonly color: readonly [number, number, number];
}[] = Object.freeze([
  { pos: [-2.2, 3.6, 3.5], target: [-2.2, 0.0, 2.2], color: [1.0, 0.52, 0.48] },
  { pos: [2.2, 3.6, 3.5], target: [2.2, 0.0, 2.2], color: [0.48, 0.92, 1.0] },
  { pos: [-6.8, 3.5, -3.8], target: [-6.8, 0.0, -5.2], color: [0.64, 1.0, 0.56] },
  { pos: [6.8, 3.5, -3.8], target: [6.8, 0.0, -5.2], color: [1.0, 0.84, 0.42] },
  { pos: [-9.8, 3.4, -1.2], target: [-9.8, 0.0, -2.5], color: [0.82, 0.58, 1.0] },
  { pos: [9.8, 3.4, -1.2], target: [9.8, 0.0, -2.5], color: [1.0, 0.48, 0.82] },
  { pos: [-5.5, 4.2, -12.0], target: [-5.5, 0.0, -14.5], color: [0.45, 0.82, 1.0] },
  { pos: [5.5, 4.2, -16.0], target: [5.5, 0.0, -18.5], color: [1.0, 0.72, 0.38] },
  { pos: [-5.5, 4.4, -24.0], target: [-5.5, 0.0, -26.5], color: [0.58, 1.0, 0.82] },
  { pos: [5.5, 4.4, -32.0], target: [5.5, 0.0, -34.5], color: [0.96, 0.62, 1.0] },
]);

function normalizeDir(
  from: readonly [number, number, number],
  to: readonly [number, number, number],
): [number, number, number] {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const dz = to[2] - from[2];
  const len = Math.max(1e-5, Math.hypot(dx, dy, dz));
  return [dx / len, dy / len, dz / len];
}

function clampNum(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

function uvModeValue(mode: LightFunctionUvMode): number {
  return mode === 'repeat'
    ? LIGHT_FUNCTION_UV_MODE_VALUE.repeat
    : LIGHT_FUNCTION_UV_MODE_VALUE.clamp;
}

interface SlotMeta {
  readonly label: string;
  readonly groupId?: LightFunctionGroupId;
}

function buildGuidMetaMap(): Map<string, SlotMeta> {
  const map = new Map<string, SlotMeta>();
  map.set(guidText(LF_MATERIAL_REFS.moonClouds), { label: 'D1 月光', groupId: 'D1' });
  map.set(guidText(LF_MATERIAL_REFS.radialFan), { label: 'A1 风扇', groupId: 'A1' });
  map.set(guidText(LF_MATERIAL_REFS.videoWall), { label: 'A2 视频', groupId: 'A2' });
  map.set(guidText(LF_MATERIAL_REFS.sanhuLogo), { label: 'A3 Logo', groupId: 'A3' });
  map.set(guidText(LF_MATERIAL_REFS.cubeLantern), { label: 'B1 灯笼', groupId: 'B1' });
  map.set(guidText(LF_MATERIAL_REFS.rectBlinds), { label: 'C1 百叶', groupId: 'C1' });
  map.set(guidText(LF_MATERIAL_REFS.rt2dRipple), { label: 'C2 RT2D', groupId: 'C2' });
  map.set(guidText(LF_MATERIAL_REFS.volumeNoise3d), { label: 'C3 3D噪声', groupId: 'C3' });
  map.set(guidText(LF_MATERIAL_REFS.corridorFlickerRoot), { label: 'E1-6 根', groupId: 'E1_6' });
  map.set(guidText(LF_MATERIAL_REFS.corridorFlickerMic), { label: 'E1-6 MIC', groupId: 'E1_6' });
  map.set(guidText(LF_MATERIAL_REFS.orthogonalGrid), { label: 'E7 晶格', groupId: 'E7' });
  for (let i = 0; i < LF_MATERIAL_REFS.stressMics.length; i += 1) {
    map.set(guidText(LF_MATERIAL_REFS.stressMics[i]!), { label: `压测${i + 1}` });
  }
  return map;
}

export interface LightFunctionControllerHandle {
  readonly setAtlasSettings: (patch: {
    readonly enabled?: boolean;
    readonly format?: LightFunctionAtlasFormat;
    readonly slotResolution?: number;
    readonly supersample?: boolean;
    readonly deferredUsesAtlas?: boolean;
    readonly debugPreview?: boolean;
  }) => void;
  readonly setRenderPath: (renderPath: CourtyardRenderPath) => void;
  readonly setTimeSpeed: (speed: CourtyardTimeSpeed) => void;
  readonly setFogEnabled: (enabled: boolean) => void;
  readonly setHeroParams: (patch: Partial<CourtyardHeroParamsState>) => void;
  readonly setLightGroup: (
    groupId: LightFunctionGroupId,
    patch: Readonly<Record<string, unknown>>,
  ) => void;
  readonly getFogEnabled: () => boolean;
  readonly getTimeSpeed: () => CourtyardTimeSpeed;
  readonly getRenderPath: () => CourtyardRenderPath;
  readonly getHeroParams: () => CourtyardHeroParamsState;
  readonly getLightsState: () => CourtyardLightsState;
  readonly getAtlasTelemetry: () => CourtyardAtlasTelemetry;
  readonly dispose: () => void;
}

export async function installLightFunctionController(
  world: World,
  assets: AssetRegistry,
  host: GameHost | undefined,
  sceneRoot: EntityHandle,
  getRenderer?: () => Renderer | undefined,
): Promise<LightFunctionControllerHandle> {
  const disposers: (() => void)[] = [];
  const guidMeta = buildGuidMetaMap();
  const handleMeta = new Map<number, SlotMeta>();

  const envFog = tryResolveCourtyardEntity(world, sceneRoot, SCENE_ENTITY_KEYS.envFog);
  const lightLD1 = tryResolveCourtyardEntity(world, sceneRoot, SCENE_ENTITY_KEYS.lightLD1);
  const lightLA1 = tryResolveCourtyardEntity(world, sceneRoot, SCENE_ENTITY_KEYS.lightLA1);
  const lightLA2 = tryResolveCourtyardEntity(world, sceneRoot, SCENE_ENTITY_KEYS.lightLA2);
  const lightLA3 = tryResolveCourtyardEntity(world, sceneRoot, SCENE_ENTITY_KEYS.lightLA3);
  const lightLB1 = tryResolveCourtyardEntity(world, sceneRoot, SCENE_ENTITY_KEYS.lightLB1);
  const lightLC1 = tryResolveCourtyardEntity(world, sceneRoot, SCENE_ENTITY_KEYS.lightLC1);
  const lightLC2 = tryResolveCourtyardEntity(world, sceneRoot, SCENE_ENTITY_KEYS.lightLC2);
  const lightLC3 = tryResolveCourtyardEntity(world, sceneRoot, SCENE_ENTITY_KEYS.lightLC3);
  const lightLECorridor = [
    tryResolveCourtyardEntity(world, sceneRoot, SCENE_ENTITY_KEYS.lightLE1),
    tryResolveCourtyardEntity(world, sceneRoot, SCENE_ENTITY_KEYS.lightLE2),
    tryResolveCourtyardEntity(world, sceneRoot, SCENE_ENTITY_KEYS.lightLE3),
    tryResolveCourtyardEntity(world, sceneRoot, SCENE_ENTITY_KEYS.lightLE4),
    tryResolveCourtyardEntity(world, sceneRoot, SCENE_ENTITY_KEYS.lightLE5),
    tryResolveCourtyardEntity(world, sceneRoot, SCENE_ENTITY_KEYS.lightLE6),
  ].filter((e): e is EntityHandle => e !== undefined);
  const lightLE7 = tryResolveCourtyardEntity(world, sceneRoot, SCENE_ENTITY_KEYS.lightLE7);

  // Initialize default LightFunctionAtlasSettings explicitly so HUD & PiP layout stay aligned.
  setLightFunctionAtlasSettings(world, {
    enabled: true,
    format: 'rgba8unorm',
    edgeSize: 4,
    slotResolution: 128,
    debugPreview: false,
    debugPreviewLayout: DEFAULT_PIP_LAYOUT,
  });

  // Track TimeScale lease so UI pause / 0.25x / 1x / 2x controls simulation & LightFunction frameTime.
  let timeSpeed: CourtyardTimeSpeed = 1;
  let timeLease: TimeScaleLease | undefined;
  const applyTimeSpeed = (next: CourtyardTimeSpeed) => {
    timeSpeed = next;
    if (next === 1) {
      timeLease?.release();
      timeLease = undefined;
      return;
    }
    if (timeLease !== undefined && timeLease.active) {
      timeLease.set(next);
      return;
    }
    const acquired = world.acquireTimeScale(next);
    if (acquired.ok) {
      timeLease = acquired.value;
    }
  };
  disposers.push(() => {
    timeLease?.release();
    timeLease = undefined;
  });

  // Track renderPath ('deferred' | 'forward') via live Renderer.setProfile.
  const resolveRenderer = (): Renderer | undefined => getRenderer?.() ?? host?.renderer;
  let renderPath: CourtyardRenderPath = 'deferred';
  let renderPathSynced = false;
  const setRenderPath = (next: CourtyardRenderPath) => {
    const renderer = resolveRenderer();
    if (!renderer) {
      renderPath = next;
      return;
    }
    try {
      const currentProfile = renderer.inspect().profile;
      const nextProfile = {
        ...currentProfile,
        renderPath: next,
        ...(next === 'forward' ? { visibleSurface: false } : {}),
      };
      const applied = renderer.setProfile(nextProfile);
      if (!applied.ok) {
        console.warn('[courtyard] setProfile failed:', applied.error);
      } else {
        const resolved = renderer.inspect().profile.renderPath;
        if (resolved === 'deferred' || resolved === 'forward') {
          renderPath = resolved;
        }
        renderPathSynced = true;
      }
    } catch (error) {
      console.warn('[courtyard] setRenderPath skipped:', error);
    }
  };
  if (resolveRenderer() !== undefined) {
    setRenderPath('deferred');
  }

  // Track Fog toggle on env/height-fog.
  let fogEnabled = true;
  const setFogEnabled = (enabled: boolean) => {
    fogEnabled = enabled;
    if (envFog === undefined) return;
    if (world.get(envFog, Fog).ok) {
      world.set(envFog, Fog, { density: enabled ? DEFAULT_FOG_DENSITY : 0.0 }).unwrap();
    }
  };

  // Preload shared samplers, optional E7 profiles, and all 10 LightFunction material handles so runtime edits never stall.
  const loadedHandles: AssetHandle<any>[] = [];
  const loadAsset = async <K extends 'material' | 'texture' | 'sampler' | 'ies-profile' | 'video'>(
    guid: string,
    kind: K,
  ): Promise<AssetHandle<K> | undefined> => {
    const res = await assets.load(assets.parseGuid(guid), kind, { usage: 'render' });
    if (!res.ok) return undefined;
    loadedHandles.push(res.value);
    return res.value;
  };
  disposers.push(() => {
    for (const handle of loadedHandles.reverse()) {
      try {
        assets.release(handle);
      } catch {
        // Best-effort release during teardown.
      }
    }
  });

  const clampSamplerHandle = await loadAsset(guidText(SAMPLER_REFS.clampLinear), 'sampler');
  const e7IesHandle = await loadAsset(guidText(LF_TEXTURE_REFS.iesPedestal), 'ies-profile');
  const e7CookieHandle = await loadAsset(guidText(LF_TEXTURE_REFS.cookieVignette), 'texture');

  // Subtle midnight-sky equirect skybox matching Camera.clearColor [0.012, 0.022, 0.048].
  // Ensures the skybox raster pass always draws a fullscreen sky gradient (avoiding an empty
  // 0-draw clear-only pass that leaves Metal WebGPU end-of-pass timestamp queries unwritten).
  const installMidnightSkybox = () => {
    const f32 = new Float32Array(1);
    const u32 = new Uint32Array(f32.buffer);
    const toHalf = (val: number): number => {
      f32[0] = val;
      const bits = u32[0]!;
      const sign = (bits >>> 16) & 0x8000;
      const exp = ((bits >>> 23) & 0xff) - 112;
      const mant = bits & 0x7fffff;
      if (exp <= 0) return sign;
      if (exp >= 31) return sign | 0x7c00;
      return sign | (exp << 10) | (mant >>> 13);
    };
    const width = 32;
    const height = 16;
    const halfBuf = new Uint16Array(width * height * 4);
    const oneHalf = toHalf(1.0);
    for (let y = 0; y < height; y += 1) {
      const v = (y + 0.5) / height;
      const horizon = Math.exp(-Math.pow((v - 0.5) * 4.2, 2));
      const rH = toHalf(0.008 + 0.008 * horizon);
      const gH = toHalf(0.016 + 0.012 * horizon);
      const bH = toHalf(0.036 + 0.022 * horizon);
      for (let x = 0; x < width; x += 1) {
        const off = (y * width + x) * 4;
        halfBuf[off] = rH;
        halfBuf[off + 1] = gH;
        halfBuf[off + 2] = bH;
        halfBuf[off + 3] = oneHalf;
      }
    }
    const skyAsset = assets.create({
      kind: 'equirect',
      width,
      height,
      format: 'rgba16float',
      data: new Uint8Array(halfBuf.buffer),
      colorSpace: 'linear',
    } satisfies EquirectAsset);
    if (skyAsset.ok) {
      loadedHandles.push(skyAsset.value);
      const skyEntity = world.spawn({
        component: SkyboxBackground,
        data: { equirect: skyAsset.value, mode: SKYBOX_MODE_CUBEMAP },
      });
      if (skyEntity.ok) {
        const entity = skyEntity.value;
        disposers.push(() => {
          try {
            world.despawn(entity);
          } catch {
            // Best-effort cleanup.
          }
        });
      }
    }
  };
  installMidnightSkybox();

  const matD1 = await loadAsset(guidText(LF_MATERIAL_REFS.moonClouds), 'material');
  const matA1 = await loadAsset(guidText(LF_MATERIAL_REFS.radialFan), 'material');
  const matA2 = await loadAsset(guidText(LF_MATERIAL_REFS.videoWall), 'material');
  const matA3 = await loadAsset(guidText(LF_MATERIAL_REFS.sanhuLogo), 'material');
  const matB1 = await loadAsset(guidText(LF_MATERIAL_REFS.cubeLantern), 'material');
  const matC1 = await loadAsset(guidText(LF_MATERIAL_REFS.rectBlinds), 'material');
  const matC2Parent = await loadAsset(guidText(LF_MATERIAL_REFS.rt2dRipple), 'material');
  const matC3 = await loadAsset(guidText(LF_MATERIAL_REFS.volumeNoise3d), 'material');
  const matE16 = await loadAsset(guidText(LF_MATERIAL_REFS.corridorFlickerMic), 'material');
  const matE7 = await loadAsset(guidText(LF_MATERIAL_REFS.orthogonalGrid), 'material');

  // Bind live RT2D RenderFeature texture source onto L_C2 when L_C2 carries LightFunction.
  // Update the loaded cooked material handle in place so its cooked shader projection stays bound.
  const matC2Live: AssetHandle<'material'> | undefined = matC2Parent;
  if (
    lightLC2 !== undefined &&
    world.hasComponent(lightLC2, LightFunction) &&
    clampSamplerHandle !== undefined &&
    matC2Live !== undefined
  ) {
    const updated = assets.update(matC2Live, {
      values: {
        gain: DEFAULT_COURTYARD_LIGHTS_STATE.C2.gain,
        rippleTex: {
          source: renderFeatureTextureSource(RT2D_RIPPLE_TARGET_NAME),
          sampler: clampSamplerHandle,
        },
      },
    });
    if (updated.ok) {
      handleMeta.set(matC2Live, { label: 'C2 RT2D', groupId: 'C2' });
      world.set(lightLC2, LightFunction, { material: matC2Live }).unwrap();
    }
  }

  // Play the cooked video through its validated same-origin asset path.
  let wallVideoEl: HTMLVideoElement | undefined;
  const installWallVideo = async (lightLA2: EntityHandle) => {
    const videoHandle = await loadAsset(guidText(LF_MEDIA_REFS.wallWebm), 'video');
    if (videoHandle === undefined) return;
    const videoAsset = assets.read(videoHandle);
    if (!videoAsset.ok || typeof (videoAsset.value as VideoAsset).url !== 'string') return;

    const rawUrl = (videoAsset.value as VideoAsset).url;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl, document.baseURI);
    } catch {
      return;
    }
    if (
      !['http:', 'https:'].includes(parsed.protocol) ||
      parsed.origin !== new URL(document.baseURI).origin ||
      !/^\/[A-Za-z0-9/._-]+$/.test(parsed.pathname) ||
      parsed.pathname.startsWith('//') ||
      parsed.pathname.includes('..')
    ) return;

    const videoEl = document.createElement('video');
    videoEl.muted = true;
    videoEl.defaultMuted = true;
    videoEl.loop = true;
    videoEl.playsInline = true;
    videoEl.crossOrigin = 'anonymous';
    videoEl.preload = 'auto';
    videoEl.autoplay = true;
    const sourceEl = document.createElement('source');
    sourceEl.type = 'video/webm';
    sourceEl.src = parsed.pathname;
    videoEl.appendChild(sourceEl);
    videoEl.load();
    wallVideoEl = videoEl;

    const provider: VideoSourceProvider = {
      getSource: (entity, clip) =>
        entity === lightLA2 || clip === videoHandle ? videoEl : undefined,
    };
    const previousProvider = world.hasResource(VIDEO_SOURCE_PROVIDER_KEY)
      ? world.getResource(VIDEO_SOURCE_PROVIDER_KEY)
      : undefined;
    world.insertResource(VIDEO_SOURCE_PROVIDER_KEY, provider);
    if (!world.hasComponent(lightLA2, VideoPlayer)) {
      world
        .addComponent(lightLA2, {
          component: VideoPlayer,
          data: { clip: videoHandle, playing: true, loop: true, currentTime: 0 },
        })
        .unwrap();
    }

    const tryPlay = () => {
      if (wallVideoEl === videoEl && lights.A2.videoPlaying && videoEl.paused) {
        void videoEl.play().catch(() => undefined);
      }
    };
    const onUserGesture = () => tryPlay();
    const win = document.defaultView;
    win?.addEventListener('pointerdown', onUserGesture, { passive: true });
    win?.addEventListener('keydown', onUserGesture, { passive: true });

    // Wait briefly for the first decoded frame so frame 0 already projects wall-projection.webm.
    if (videoEl.readyState < 2) {
      await new Promise<void>((resolveReady) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          videoEl.removeEventListener('loadeddata', finish);
          videoEl.removeEventListener('canplay', finish);
          videoEl.removeEventListener('error', finish);
          clearTimeout(timer);
          resolveReady();
        };
        const timer = setTimeout(finish, 3000);
        videoEl.addEventListener('loadeddata', finish, { once: true });
        videoEl.addEventListener('canplay', finish, { once: true });
        videoEl.addEventListener('error', finish, { once: true });
      });
    }
    void videoEl.play().catch(() => undefined);

    disposers.push(() => {
      win?.removeEventListener('pointerdown', onUserGesture);
      win?.removeEventListener('keydown', onUserGesture);
      wallVideoEl = undefined;
      videoEl.pause();
      videoEl.replaceChildren();
      videoEl.removeAttribute('src');
      videoEl.load();
      world.removeResource(VIDEO_SOURCE_PROVIDER_KEY);
      if (previousProvider !== undefined) {
        world.insertResource(VIDEO_SOURCE_PROVIDER_KEY, previousProvider);
      }
    });
  };
  if (
    lightLA2 !== undefined &&
    world.hasComponent(lightLA2, LightFunction) &&
    typeof document !== 'undefined'
  ) {
    await installWallVideo(lightLA2);
  }

  const updateMatValues = (
    handle: AssetHandle<'material'> | undefined,
    values: Readonly<Record<string, MaterialValue | null>>,
  ) => {
    if (handle === undefined) return;
    const res = assets.update(handle, { values });
    if (!res.ok) {
      console.warn('[courtyard] material value update skipped:', res.error);
    }
  };

  // Sync calibrated C3 HDR boost onto the shared volume-noise material at startup.
  updateMatValues(matC3, {
    hdrBoost: DEFAULT_COURTYARD_LIGHTS_STATE.C3.hdrBoost,
  });

  // Clone mutable-free snapshot of all 10 light groups.
  const initialE7Spot = lightLE7 !== undefined ? world.get(lightLE7, SpotLight) : undefined;
  let lights: CourtyardLightsState = {
    D1: { ...DEFAULT_COURTYARD_LIGHTS_STATE.D1 },
    A1: { ...DEFAULT_COURTYARD_LIGHTS_STATE.A1 },
    A2: { ...DEFAULT_COURTYARD_LIGHTS_STATE.A2 },
    A3: { ...DEFAULT_COURTYARD_LIGHTS_STATE.A3 },
    B1: { ...DEFAULT_COURTYARD_LIGHTS_STATE.B1 },
    C1: { ...DEFAULT_COURTYARD_LIGHTS_STATE.C1 },
    C2: { ...DEFAULT_COURTYARD_LIGHTS_STATE.C2 },
    C3: { ...DEFAULT_COURTYARD_LIGHTS_STATE.C3 },
    E1_6: { ...DEFAULT_COURTYARD_LIGHTS_STATE.E1_6 },
    E7: {
      ...DEFAULT_COURTYARD_LIGHTS_STATE.E7,
      iesEnabled: initialE7Spot !== undefined && initialE7Spot.ok && Boolean(initialE7Spot.value.iesProfile),
      cookieEnabled: initialE7Spot !== undefined && initialE7Spot.ok && Boolean(initialE7Spot.value.cookie),
      lfEnabled: lightLE7 !== undefined && world.hasComponent(lightLE7, LightFunction),
    },
  };
  let stressTestEnabled = false;

  const deriveHeroParams = (): CourtyardHeroParamsState => ({
    logoUvMode: lights.A3.uvMode,
    logoScale: lights.A3.scale,
    logoRollDeg: lights.A3.rollDeg,
    rectConeAngleDeg: lights.C1.rectConeAngleDeg,
    moonFadeDistance: lights.D1.fadeDistance,
    moonDisabledBrightness: lights.D1.disabledBrightness,
    e7IesEnabled: lights.E7.iesEnabled,
    e7CookieEnabled: lights.E7.cookieEnabled,
    e7LfEnabled: lights.E7.lfEnabled,
    stressTestEnabled,
  });

  // Helper to attach/update or remove LightFunction component on an entity.
  const syncLightFunctionComponent = (
    entity: EntityHandle | undefined,
    enabled: boolean,
    material: AssetHandle<'material'> | undefined,
    data: {
      readonly scale: [number, number, number];
      readonly fadeDistance?: number;
      readonly disabledBrightness: number;
      readonly uvMode: number;
      readonly rollDeg: number;
      readonly rectConeAngleDeg: number;
      readonly anchor?: [number, number, number];
    },
  ) => {
    if (entity === undefined) return;
    const hasLf = world.hasComponent(entity, LightFunction);
    if (!enabled) {
      if (hasLf) {
        world.removeComponent(entity, LightFunction);
      }
      return;
    }
    const fadeDistance = data.fadeDistance ?? LOCAL_LIGHT_FUNCTION_FADE_DISTANCE;
    if (hasLf) {
      world.set(entity, LightFunction, {
        ...(material !== undefined ? { material } : {}),
        scale: data.scale,
        fadeDistance,
        disabledBrightness: data.disabledBrightness,
        uvMode: data.uvMode,
        rollDeg: data.rollDeg,
        rectConeAngleDeg: data.rectConeAngleDeg,
        ...(data.anchor !== undefined ? { anchor: data.anchor } : {}),
      });
    } else if (material !== undefined) {
      world.addComponent(entity, {
        component: LightFunction,
        data: {
          material,
          scale: data.scale,
          fadeDistance,
          disabledBrightness: data.disabledBrightness,
          uvMode: data.uvMode,
          rollDeg: data.rollDeg,
          rectConeAngleDeg: data.rectConeAngleDeg,
          ...(data.anchor !== undefined ? { anchor: data.anchor } : {}),
        },
      });
    }
  };

  // Preload the +10 unique stress MICs lazily on first stress test activation.
  let stressMaterialHandles: AssetHandle<'material'>[] | undefined;
  let stressEntities: EntityHandle[] = [];

  const despawnStressLights = () => {
    for (const entity of stressEntities) {
      try {
        world.despawn(entity);
      } catch {
        // Ignore already-despawned entity.
      }
    }
    stressEntities = [];
  };
  disposers.push(despawnStressLights);

  const ensureStressLights = async (enabled: boolean) => {
    if (!enabled) {
      despawnStressLights();
      return;
    }
    if (stressEntities.length > 0) return;

    if (stressMaterialHandles === undefined) {
      const loaded: AssetHandle<'material'>[] = [];
      for (let i = 0; i < LF_STRESS_LIGHT_COUNT; i += 1) {
        const h = await loadAsset(guidText(LF_MATERIAL_REFS.stressMics[i]!), 'material');
        if (h !== undefined) {
          handleMeta.set(h, { label: `压测${i + 1}` });
          loaded.push(h);
        }
      }
      stressMaterialHandles = loaded;
    }

    if (!stressTestEnabled) return;
    for (let i = 0; i < stressMaterialHandles.length; i += 1) {
      const spec = STRESS_LIGHT_SPOTS[i]!;
      const matHandle = stressMaterialHandles[i]!;
      const spawned = world.spawn(
        { component: Transform, data: { pos: [...spec.pos] } },
        {
          component: SpotLight,
          data: {
            direction: normalizeDir(spec.pos, spec.target),
            color: [...spec.color],
            intensity: 42,
            range: 9.0,
            innerConeDeg: 18,
            outerConeDeg: 42,
          },
        },
        {
          component: LightFunction,
          data: {
            material: matHandle,
            scale: [0.72, 0.72, 1.0],
            fadeDistance: LOCAL_LIGHT_FUNCTION_FADE_DISTANCE,
            disabledBrightness: 0.35,
            uvMode: LIGHT_FUNCTION_UV_MODE_VALUE.clamp,
            rollDeg: 0,
            rectConeAngleDeg: 0,
          },
        },
      );
      if (spawned.ok) {
        stressEntities.push(spawned.value);
      }
    }
  };

  const applyGroupD1 = (patch: Readonly<Record<string, unknown>>) => {
    const prev = lights.D1;
    const next = {
      lightEnabled:
        typeof patch.lightEnabled === 'boolean' ? patch.lightEnabled : prev.lightEnabled,
      lfEnabled: typeof patch.lfEnabled === 'boolean' ? patch.lfEnabled : prev.lfEnabled,
      intensity: clampNum(patch.intensity, prev.intensity, 0, 3.0),
      scale: clampNum(patch.scale, prev.scale, 6, 48),
      fadeDistance: clampNum(patch.fadeDistance, prev.fadeDistance, 5, 60),
      disabledBrightness: clampNum(patch.disabledBrightness, prev.disabledBrightness, 0, 1),
      driftSpeed: clampNum(patch.driftSpeed, prev.driftSpeed, 0, 4.0),
      minBrightness: clampNum(patch.minBrightness, prev.minBrightness, 0, 1),
    };
    lights = { ...lights, D1: next };
    if (lightLD1 !== undefined && world.get(lightLD1, DirectionalLight).ok) {
      world.set(lightLD1, DirectionalLight, {
        intensity: next.lightEnabled ? next.intensity : 0,
      });
    }
    syncLightFunctionComponent(lightLD1, next.lfEnabled, matD1, {
      scale: [next.scale, next.scale, next.scale],
      anchor: [0, 0, 0],
      fadeDistance: next.fadeDistance,
      disabledBrightness: next.disabledBrightness,
      uvMode: LIGHT_FUNCTION_UV_MODE_VALUE.repeat,
      rollDeg: 0,
      rectConeAngleDeg: 0,
    });
    if (
      patch.driftSpeed !== undefined ||
      patch.minBrightness !== undefined
    ) {
      updateMatValues(matD1, {
        driftSpeed: next.driftSpeed,
        minBrightness: next.minBrightness,
      });
    }
  };

  const applyGroupA1 = (patch: Readonly<Record<string, unknown>>) => {
    const prev = lights.A1;
    const next = {
      lightEnabled:
        typeof patch.lightEnabled === 'boolean' ? patch.lightEnabled : prev.lightEnabled,
      lfEnabled: typeof patch.lfEnabled === 'boolean' ? patch.lfEnabled : prev.lfEnabled,
      intensity: clampNum(patch.intensity, prev.intensity, 0, 500),
      uvMode: parseUvMode(patch.uvMode) ?? prev.uvMode,
      scale: clampNum(patch.scale, prev.scale, 0.25, 1.8),
      rollDeg: clampNum(patch.rollDeg, prev.rollDeg, -180, 180),
      spinSpeed: clampNum(patch.spinSpeed, prev.spinSpeed, 0, 3.0),
    };
    lights = { ...lights, A1: next };
    if (lightLA1 !== undefined && world.get(lightLA1, SpotLight).ok) {
      world.set(lightLA1, SpotLight, {
        intensity: next.lightEnabled ? next.intensity : 0,
      });
    }
    syncLightFunctionComponent(lightLA1, next.lfEnabled, matA1, {
      scale: [next.scale, next.scale, 1.0],
      disabledBrightness: 0.25,
      uvMode: uvModeValue(next.uvMode),
      rollDeg: next.rollDeg,
      rectConeAngleDeg: 0,
    });
    if (patch.spinSpeed !== undefined) {
      updateMatValues(matA1, { spinSpeed: next.spinSpeed });
    }
  };

  const applyGroupA2 = (patch: Readonly<Record<string, unknown>>) => {
    const prev = lights.A2;
    const next = {
      lightEnabled:
        typeof patch.lightEnabled === 'boolean' ? patch.lightEnabled : prev.lightEnabled,
      lfEnabled: typeof patch.lfEnabled === 'boolean' ? patch.lfEnabled : prev.lfEnabled,
      intensity: clampNum(patch.intensity, prev.intensity, 0, 500),
      videoPlaying:
        typeof patch.videoPlaying === 'boolean' ? patch.videoPlaying : prev.videoPlaying,
      uvMode: parseUvMode(patch.uvMode) ?? prev.uvMode,
      scale: clampNum(patch.scale, prev.scale, 0.25, 1.5),
      rollDeg: clampNum(patch.rollDeg, prev.rollDeg, -180, 180),
      gain: clampNum(patch.gain, prev.gain, 0.2, 2.5),
    };
    lights = { ...lights, A2: next };
    if (lightLA2 !== undefined && world.get(lightLA2, SpotLight).ok) {
      world.set(lightLA2, SpotLight, {
        intensity: next.lightEnabled ? next.intensity : 0,
      });
    }
    syncLightFunctionComponent(lightLA2, next.lfEnabled, matA2, {
      scale: [next.scale, next.scale * A2_SCALE_Y_RATIO, 1.0],
      disabledBrightness: 0.25,
      uvMode: uvModeValue(next.uvMode),
      rollDeg: next.rollDeg,
      rectConeAngleDeg: 0,
    });
    if (patch.videoPlaying !== undefined) {
      if (lightLA2 !== undefined && world.hasComponent(lightLA2, VideoPlayer)) {
        world.set(lightLA2, VideoPlayer, { playing: next.videoPlaying });
      }
      if (wallVideoEl) {
        if (next.videoPlaying) void wallVideoEl.play().catch(() => undefined);
        else wallVideoEl.pause();
      }
    }
    if (patch.gain !== undefined) {
      updateMatValues(matA2, { gain: next.gain });
    }
  };

  const applyGroupA3 = (patch: Readonly<Record<string, unknown>>) => {
    const prev = lights.A3;
    const next = {
      lightEnabled:
        typeof patch.lightEnabled === 'boolean' ? patch.lightEnabled : prev.lightEnabled,
      lfEnabled: typeof patch.lfEnabled === 'boolean' ? patch.lfEnabled : prev.lfEnabled,
      intensity: clampNum(patch.intensity, prev.intensity, 0, 500),
      uvMode: parseUvMode(patch.uvMode) ?? prev.uvMode,
      scale: clampNum(patch.scale, prev.scale, 0.2, 2.0),
      rollDeg: clampNum(patch.rollDeg, prev.rollDeg, -180, 180),
      gain: clampNum(patch.gain, prev.gain, 0.2, 2.5),
    };
    lights = { ...lights, A3: next };
    if (lightLA3 !== undefined && world.get(lightLA3, SpotLight).ok) {
      world.set(lightLA3, SpotLight, {
        intensity: next.lightEnabled ? next.intensity : 0,
      });
    }
    syncLightFunctionComponent(lightLA3, next.lfEnabled, matA3, {
      scale: [next.scale, next.scale, 1.0],
      disabledBrightness: 0.25,
      uvMode: uvModeValue(next.uvMode),
      rollDeg: next.rollDeg,
      rectConeAngleDeg: 0,
    });
    if (patch.gain !== undefined) {
      updateMatValues(matA3, { gain: next.gain });
    }
  };

  const applyGroupB1 = (patch: Readonly<Record<string, unknown>>) => {
    const prev = lights.B1;
    const next = {
      lightEnabled:
        typeof patch.lightEnabled === 'boolean' ? patch.lightEnabled : prev.lightEnabled,
      lfEnabled: typeof patch.lfEnabled === 'boolean' ? patch.lfEnabled : prev.lfEnabled,
      intensity: clampNum(patch.intensity, prev.intensity, 0, 160),
      spinSpeed: clampNum(patch.spinSpeed, prev.spinSpeed, 0, 2.0),
      gain: clampNum(patch.gain, prev.gain, 0.2, 2.5),
    };
    lights = { ...lights, B1: next };
    if (lightLB1 !== undefined && world.get(lightLB1, PointLight).ok) {
      world.set(lightLB1, PointLight, {
        intensity: next.lightEnabled ? next.intensity : 0,
      });
    }
    syncLightFunctionComponent(lightLB1, next.lfEnabled, matB1, {
      scale: [1.0, 1.0, 1.0],
      disabledBrightness: 0.25,
      uvMode: LIGHT_FUNCTION_UV_MODE_VALUE.repeat,
      rollDeg: 0,
      rectConeAngleDeg: 0,
    });
    if (patch.spinSpeed !== undefined || patch.gain !== undefined) {
      updateMatValues(matB1, {
        spinSpeed: next.spinSpeed,
        gain: next.gain,
      });
    }
  };

  const applyGroupC1 = (patch: Readonly<Record<string, unknown>>) => {
    const prev = lights.C1;
    const next = {
      lightEnabled:
        typeof patch.lightEnabled === 'boolean' ? patch.lightEnabled : prev.lightEnabled,
      lfEnabled: typeof patch.lfEnabled === 'boolean' ? patch.lfEnabled : prev.lfEnabled,
      intensity: clampNum(patch.intensity, prev.intensity, 0, 30),
      rectConeAngleDeg: clampNum(patch.rectConeAngleDeg, prev.rectConeAngleDeg, 0, 75),
      scale: clampNum(patch.scale, prev.scale, 0.35, 2.0),
      scanSpeed: clampNum(patch.scanSpeed, prev.scanSpeed, 0, 5.0),
    };
    lights = { ...lights, C1: next };
    if (lightLC1 !== undefined && world.get(lightLC1, RectAreaLight).ok) {
      world.set(lightLC1, RectAreaLight, {
        intensity: next.lightEnabled ? next.intensity : 0,
      });
    }
    syncLightFunctionComponent(lightLC1, next.lfEnabled, matC1, {
      scale: [3.2 * next.scale, 2.2 * next.scale, 1.0],
      disabledBrightness: 0.25,
      uvMode: LIGHT_FUNCTION_UV_MODE_VALUE.clamp,
      rollDeg: 0,
      rectConeAngleDeg: next.rectConeAngleDeg,
    });
    if (patch.scanSpeed !== undefined) {
      updateMatValues(matC1, { scanSpeed: next.scanSpeed });
    }
  };

  const applyGroupC2 = (patch: Readonly<Record<string, unknown>>) => {
    const prev = lights.C2;
    const next = {
      lightEnabled:
        typeof patch.lightEnabled === 'boolean' ? patch.lightEnabled : prev.lightEnabled,
      lfEnabled: typeof patch.lfEnabled === 'boolean' ? patch.lfEnabled : prev.lfEnabled,
      intensity: clampNum(patch.intensity, prev.intensity, 0, 220),
      uvMode: parseUvMode(patch.uvMode) ?? prev.uvMode,
      scale: clampNum(patch.scale, prev.scale, 0.25, 1.5),
      rollDeg: clampNum(patch.rollDeg, prev.rollDeg, -180, 180),
      gain: clampNum(patch.gain, prev.gain, 0.2, 2.5),
    };
    lights = { ...lights, C2: next };
    if (lightLC2 !== undefined && world.get(lightLC2, SpotLight).ok) {
      world.set(lightLC2, SpotLight, {
        intensity: next.lightEnabled ? next.intensity : 0,
      });
    }
    syncLightFunctionComponent(lightLC2, next.lfEnabled, matC2Live, {
      scale: [next.scale, next.scale, 1.0],
      disabledBrightness: 0.25,
      uvMode: uvModeValue(next.uvMode),
      rollDeg: next.rollDeg,
      rectConeAngleDeg: 0,
    });
    if (patch.gain !== undefined) {
      updateMatValues(matC2Live, { gain: next.gain });
    }
  };

  const applyGroupC3 = (patch: Readonly<Record<string, unknown>>) => {
    const prev = lights.C3;
    const next = {
      lightEnabled:
        typeof patch.lightEnabled === 'boolean' ? patch.lightEnabled : prev.lightEnabled,
      lfEnabled: typeof patch.lfEnabled === 'boolean' ? patch.lfEnabled : prev.lfEnabled,
      intensity: clampNum(patch.intensity, prev.intensity, 0, 45),
      flowSpeed: clampNum(patch.flowSpeed, prev.flowSpeed, 0, 3.0),
      hdrBoost: clampNum(patch.hdrBoost, prev.hdrBoost, 0.5, 5.0),
    };
    lights = { ...lights, C3: next };
    if (lightLC3 !== undefined && world.get(lightLC3, PointLight).ok) {
      world.set(lightLC3, PointLight, {
        intensity: next.lightEnabled ? next.intensity : 0,
      });
    }
    syncLightFunctionComponent(lightLC3, next.lfEnabled, matC3, {
      scale: [1.0, 1.0, 1.0],
      disabledBrightness: 0.25,
      uvMode: LIGHT_FUNCTION_UV_MODE_VALUE.repeat,
      rollDeg: 0,
      rectConeAngleDeg: 0,
    });
    if (patch.flowSpeed !== undefined || patch.hdrBoost !== undefined) {
      updateMatValues(matC3, {
        flowSpeed: next.flowSpeed,
        hdrBoost: next.hdrBoost,
      });
    }
  };

  const applyGroupE1_6 = (patch: Readonly<Record<string, unknown>>) => {
    const prev = lights.E1_6;
    const parsedPreset = parseCorridorCurvePreset(
      typeof patch.curvePreset === 'string' ? Number(patch.curvePreset) : patch.curvePreset,
    );
    const next = {
      lightEnabled:
        typeof patch.lightEnabled === 'boolean' ? patch.lightEnabled : prev.lightEnabled,
      lfEnabled: typeof patch.lfEnabled === 'boolean' ? patch.lfEnabled : prev.lfEnabled,
      intensity: clampNum(patch.intensity, prev.intensity, 0, 160),
      curvePreset: parsedPreset ?? prev.curvePreset,
      curveSpeed: clampNum(patch.curveSpeed, prev.curveSpeed, 0, 2.0),
      scale: clampNum(patch.scale, prev.scale, 0.35, 1.6),
    };
    lights = { ...lights, E1_6: next };
    for (const sconce of lightLECorridor) {
      if (world.get(sconce, SpotLight).ok) {
        world.set(sconce, SpotLight, {
          intensity: next.lightEnabled ? next.intensity : 0,
        });
      }
      syncLightFunctionComponent(sconce, next.lfEnabled, matE16, {
        scale: [next.scale, next.scale, 1.0],
        disabledBrightness: 0.3,
        uvMode: LIGHT_FUNCTION_UV_MODE_VALUE.clamp,
        rollDeg: 0,
        rectConeAngleDeg: 0,
      });
    }
    if (patch.curvePreset !== undefined || patch.curveSpeed !== undefined) {
      updateMatValues(matE16, {
        curveRowV: (next.curvePreset + 0.5) / 4,
        curveSpeed: next.curveSpeed,
      });
    }
  };

  const applyGroupE7 = (patch: Readonly<Record<string, unknown>>) => {
    const prev = lights.E7;
    const next = {
      lightEnabled:
        typeof patch.lightEnabled === 'boolean' ? patch.lightEnabled : prev.lightEnabled,
      lfEnabled: typeof patch.lfEnabled === 'boolean' ? patch.lfEnabled : prev.lfEnabled,
      intensity: clampNum(patch.intensity, prev.intensity, 0, 350),
      iesEnabled: typeof patch.iesEnabled === 'boolean' ? patch.iesEnabled : prev.iesEnabled,
      cookieEnabled:
        typeof patch.cookieEnabled === 'boolean' ? patch.cookieEnabled : prev.cookieEnabled,
      spinSpeed: clampNum(patch.spinSpeed, prev.spinSpeed, 0, 2.5),
      scale: clampNum(patch.scale, prev.scale, 0.25, 1.6),
      rollDeg: clampNum(patch.rollDeg, prev.rollDeg, -180, 180),
    };
    lights = { ...lights, E7: next };
    if (lightLE7 !== undefined && world.get(lightLE7, SpotLight).ok) {
      world.set(lightLE7, SpotLight, {
        intensity: next.lightEnabled ? next.intensity : 0,
        ...(patch.iesEnabled !== undefined
          ? { iesProfile: next.iesEnabled ? e7IesHandle : undefined }
          : {}),
        ...(patch.cookieEnabled !== undefined
          ? { cookie: next.cookieEnabled ? e7CookieHandle : undefined }
          : {}),
      });
    }
    syncLightFunctionComponent(lightLE7, next.lfEnabled, matE7, {
      scale: [next.scale, next.scale, 1.0],
      disabledBrightness: 0.3,
      uvMode: LIGHT_FUNCTION_UV_MODE_VALUE.clamp,
      rollDeg: next.rollDeg,
      rectConeAngleDeg: 0,
    });
    if (patch.spinSpeed !== undefined) {
      updateMatValues(matE7, { spinSpeed: next.spinSpeed });
    }
  };

  const applyLightGroup = (groupId: LightFunctionGroupId, patch: Readonly<Record<string, unknown>>) => {
    switch (groupId) {
      case 'D1':
        applyGroupD1(patch);
        break;
      case 'A1':
        applyGroupA1(patch);
        break;
      case 'A2':
        applyGroupA2(patch);
        break;
      case 'A3':
        applyGroupA3(patch);
        break;
      case 'B1':
        applyGroupB1(patch);
        break;
      case 'C1':
        applyGroupC1(patch);
        break;
      case 'C2':
        applyGroupC2(patch);
        break;
      case 'C3':
        applyGroupC3(patch);
        break;
      case 'E1_6':
        applyGroupE1_6(patch);
        break;
      case 'E7':
        applyGroupE7(patch);
        break;
    }
  };

  // Backwards-compatible Hero Params bridge.
  const applyHeroParams = (patch: Partial<CourtyardHeroParamsState>) => {
    if (
      patch.logoUvMode !== undefined ||
      patch.logoScale !== undefined ||
      patch.logoRollDeg !== undefined
    ) {
      applyLightGroup('A3', {
        ...(patch.logoUvMode !== undefined ? { uvMode: patch.logoUvMode } : {}),
        ...(patch.logoScale !== undefined ? { scale: patch.logoScale } : {}),
        ...(patch.logoRollDeg !== undefined ? { rollDeg: patch.logoRollDeg } : {}),
      });
    }
    if (patch.rectConeAngleDeg !== undefined) {
      applyLightGroup('C1', { rectConeAngleDeg: patch.rectConeAngleDeg });
    }
    if (patch.moonFadeDistance !== undefined || patch.moonDisabledBrightness !== undefined) {
      applyLightGroup('D1', {
        ...(patch.moonFadeDistance !== undefined ? { fadeDistance: patch.moonFadeDistance } : {}),
        ...(patch.moonDisabledBrightness !== undefined
          ? { disabledBrightness: patch.moonDisabledBrightness }
          : {}),
      });
    }
    if (
      patch.e7IesEnabled !== undefined ||
      patch.e7CookieEnabled !== undefined ||
      patch.e7LfEnabled !== undefined
    ) {
      applyLightGroup('E7', {
        ...(patch.e7IesEnabled !== undefined ? { iesEnabled: patch.e7IesEnabled } : {}),
        ...(patch.e7CookieEnabled !== undefined ? { cookieEnabled: patch.e7CookieEnabled } : {}),
        ...(patch.e7LfEnabled !== undefined ? { lfEnabled: patch.e7LfEnabled } : {}),
      });
    }
    if (patch.stressTestEnabled !== undefined) {
      stressTestEnabled = patch.stressTestEnabled;
      void ensureStressLights(stressTestEnabled);
    }
  };

  // Gentle dynamic roll animation on L_A1 (sway offset) & L_B1 (proportional to spinSpeed).
  let lanternAngleDeg = 0;
  let lastElapsed = 0;
  const animSystem = defineSystem({
    name: 'courtyard-lf-motion',
    queries: [],
    fn: () => {
      const elapsed = world.getResource(Time).elapsed;
      const dt = Math.max(0, Math.min(0.25, elapsed - lastElapsed));
      lastElapsed = elapsed;
      if (lightLB1 !== undefined && world.hasComponent(lightLB1, LightFunction)) {
        const spinRatio = lights.B1.spinSpeed / DEFAULT_COURTYARD_LIGHTS_STATE.B1.spinSpeed;
        lanternAngleDeg = (lanternAngleDeg + dt * 10.0 * spinRatio) % 360;
        world.set(lightLB1, LightFunction, { rollDeg: lanternAngleDeg });
      }
      if (lightLA1 !== undefined && world.hasComponent(lightLA1, LightFunction)) {
        const sway = lights.A1.spinSpeed > 0 ? Math.sin(elapsed * 0.35) * 8.0 : 0;
        world.set(lightLA1, LightFunction, { rollDeg: lights.A1.rollDeg + sway });
      }
    },
  });
  world.addSystem(Update, animSystem).unwrap();
  disposers.push(() => {
    world.removeSystem(Update, animSystem);
  });

  const getAtlasTelemetry = (): CourtyardAtlasTelemetry => {
    const settings = readLightFunctionAtlasSettings(world);
    const stats = readLightFunctionAtlasStats(world);
    const slotLabels: AtlasSlotLabelState[] = stats.slotAssignments.map((slot) => {
      const meta =
        (slot.materialGuid !== undefined ? guidMeta.get(slot.materialGuid) : undefined) ??
        handleMeta.get(slot.materialHandle);
      return {
        slotIndex: slot.slotIndex,
        gridX: slot.gridX,
        gridY: slot.gridY,
        label: meta?.label ?? `槽位 ${slot.slotIndex}`,
        ...(meta?.groupId !== undefined ? { groupId: meta.groupId } : {}),
        lightCount: slot.lightCount,
        primaryLightKind: slot.primaryLightKind,
      };
    });
    return {
      enabled: settings.enabled,
      format: settings.format,
      edgeSize: stats.edgeSize || settings.edgeSize,
      slotResolution: stats.slotResolution || settings.slotResolution,
      atlasResolution: stats.atlasResolution || settings.edgeSize * settings.slotResolution,
      atlasMemoryBytes: stats.atlasMemoryBytes,
      maxSlots: stats.maxSlots || settings.edgeSize * settings.edgeSize,
      activeLights: stats.activeLights,
      uniqueSlots: stats.uniqueSlots,
      deduplicatedCount: stats.deduplicatedCount,
      evictedCount: stats.evictedCount,
      screenSpaceCount: stats.screenSpaceCount,
      supersample: settings.supersample,
      deferredUsesAtlas: settings.deferredUsesAtlas,
      degraded: stats.degraded,
      debugPreview: settings.debugPreview,
      slotLabels,
    };
  };

  return {
    setAtlasSettings: (patch) => {
      setLightFunctionAtlasSettings(world, {
        ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
        ...(patch.format === undefined ? {} : { format: patch.format }),
        ...(patch.slotResolution === undefined ? {} : { slotResolution: patch.slotResolution }),
        ...(patch.supersample === undefined ? {} : { supersample: patch.supersample }),
        ...(patch.deferredUsesAtlas === undefined
          ? {}
          : { deferredUsesAtlas: patch.deferredUsesAtlas }),
        ...(patch.debugPreview === undefined ? {} : { debugPreview: patch.debugPreview }),
        debugPreviewLayout: DEFAULT_PIP_LAYOUT,
      });
    },
    setRenderPath,
    setTimeSpeed: applyTimeSpeed,
    setFogEnabled,
    setHeroParams: applyHeroParams,
    setLightGroup: applyLightGroup,
    getFogEnabled: () => fogEnabled,
    getTimeSpeed: () => timeSpeed,
    getRenderPath: () => {
      if (!renderPathSynced) {
        const renderer = resolveRenderer();
        if (renderer !== undefined) {
          const resolved = renderer.inspect().profile.renderPath;
          if (resolved === 'deferred' || resolved === 'forward') {
            renderPath = resolved;
          }
          renderPathSynced = true;
        }
      }
      return renderPath;
    },
    getHeroParams: deriveHeroParams,
    getLightsState: () => lights,
    getAtlasTelemetry,
    dispose: () => {
      for (const release of disposers.reverse()) {
        try {
          release();
        } catch {
          // Best-effort cleanup.
        }
      }
    },
  };
}
