import { quat } from '@forgeax/engine/math';
import { definePack } from '@forgeax/engine/pack/source';
import type { Plugin } from '@forgeax/engine/plugin';
import {
  DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS,
  LIGHT_FUNCTION_UV_MODE_VALUE,
  LightFunctionAtlasSettings,
  Materials,
  readLightFunctionAtlasSettings,
  readLightFunctionAtlasStats,
  setLightFunctionAtlasSettings,
  type LightFunctionAtlasSettingsData,
  type LightFunctionAtlasStatsData,
} from '@forgeax/engine/render';
import {
  ok,
  type AssetHandle,
  type MaterialRootAsset,
} from '@forgeax/engine/types';
import {
  guidText,
  LIGHT_FUNCTION_GUIDS,
  PACKAGE_IDS,
  SHADER_MODULES,
} from '../shared/asset-refs.ts';
import {
  degToRad,
  LANCET_WINDOW_PLACEMENTS,
  MOON_LIGHT_OUTGOING_DIR,
  MOON_LIGHT_TOWARD_DIR,
  ROSE_WINDOW_LAYOUT,
  type HallSide,
  type Vec3,
} from '../shared/hall-layout.ts';
import {
  ROSE_DEFAULT_SATURATION,
  ROSE_TEST_SATURATION,
} from '../shared/rose-window-pattern.ts';

export type QuatTuple = readonly [number, number, number, number];

function normalize3(from: Vec3, to: Vec3): Vec3 {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const dz = to[2] - from[2];
  const len = Math.max(1e-6, Math.hypot(dx, dy, dz));
  return Object.freeze([dx / len, dy / len, dz / len] as const);
}

function lookAtQuat(from: Vec3, to: Vec3): QuatTuple {
  const q = quat.fromLookAt(quat.create(), from, to, [0, 1, 0]);
  return Object.freeze([
    Number((q[0] ?? 0).toFixed(6)),
    Number((q[1] ?? 0).toFixed(6)),
    Number((q[2] ?? 0).toFixed(6)),
    Number((q[3] ?? 1).toFixed(6)),
  ] as const);
}

/**
 * Default World-level Light Function Atlas settings for Astral Clocktower.
 * - `rgba8unorm`: engine built-in sqrt gamma-2.0 encoding preserving dark stained-glass chroma.
 * - `edgeSize: 2`, `slotResolution: 256`: 2x2 = 4 high-resolution 256x256 slots (512x512 = 1 MB VRAM).
 *   Slot allocation in the sanctuary:
 *     Slot 1: `material/lf-rose-window` (one rose and its shattered moonlit gaps).
 *     Slot 2: `material/lf-side-lancet` (one bake shared by all three east lancets).
 */
export const DEFAULT_SANCTUARY_LF_ATLAS_SETTINGS: LightFunctionAtlasSettingsData = Object.freeze({
  enabled: true,
  format: 'rgba8unorm',
  edgeSize: 2,
  slotResolution: 256,
  debugPreview: false,
  debugPreviewLayout: DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS.debugPreviewLayout,
});

/** Canonical entity keys/names shared between `scene.pack.ts` and viewer/LF controllers. */
export const SANCTUARY_LF_ENTITY_NAMES = Object.freeze({
  roseWindowSpot: 'light/rose-window-spot',
  sideLancetSpot: (lancetId: string) => `light/${lancetId}`,
});

export interface LightFunctionComponentSpec {
  readonly material: string;
  readonly scale: Vec3;
  readonly fadeDistance: number;
  readonly disabledBrightness: number;
  readonly uvMode: (typeof LIGHT_FUNCTION_UV_MODE_VALUE)[keyof typeof LIGHT_FUNCTION_UV_MODE_VALUE];
  readonly rollDeg: number;
  readonly rectConeAngleDeg: number;
}

export interface SanctuarySpotLightConfig {
  readonly id: string;
  readonly entityName: string;
  readonly label: string;
  readonly pos: Vec3;
  readonly target: Vec3;
  readonly direction: Vec3;
  readonly quat: QuatTuple;
  readonly color: Vec3;
  readonly intensity: number;
  readonly range: number;
  readonly decay: number;
  readonly innerConeDeg: number;
  readonly outerConeDeg: number;
  /** Convenience radians mirror of `innerConeDeg`. */
  readonly innerConeAngle: number;
  /** Convenience radians mirror of `outerConeDeg`. */
  readonly outerConeAngle: number;
  readonly castShadow: boolean;
  readonly mapSize?: number;
  readonly depthBias?: number;
  readonly normalBias?: number;
  readonly nearPlane?: number;
  readonly farPlane?: number;
  readonly pcfKernelSize?: number;
  readonly shadowIntensity?: number;
  readonly lightFunction: LightFunctionComponentSpec;
  /** Ready-to-spread SceneEntity component blocks (`Transform`, `SpotLight`, `LightFunction`). */
  readonly components: {
    readonly Transform: { readonly pos: Vec3; readonly quat: QuatTuple; readonly scale: Vec3 };
    readonly SpotLight: Readonly<Record<string, unknown>>;
    readonly LightFunction: LightFunctionComponentSpec;
  };
}

export interface SideLancetSpotLightConfig extends SanctuarySpotLightConfig {
  readonly bayIndex: number;
  readonly side: HallSide;
  readonly lancetId: string;
}

// Put each projector behind its own window on the same line as the incoming moonlight.
function moonSourceAt(windowCenter: Vec3, distance: number): Vec3 {
  const [x, y, z] = MOON_LIGHT_TOWARD_DIR;
  return Object.freeze([
    windowCenter[0] + distance * x,
    windowCenter[1] + distance * y,
    windowCenter[2] + distance * z,
  ] as const);
}

const PRIMARY_ROSE_TARGET: Vec3 = ROSE_WINDOW_LAYOUT.center;
const PRIMARY_ROSE_POS: Vec3 = moonSourceAt(PRIMARY_ROSE_TARGET, 58.0);
const PRIMARY_ROSE_DIR: Vec3 = normalize3(PRIMARY_ROSE_POS, PRIMARY_ROSE_TARGET);
const PRIMARY_ROSE_QUAT: QuatTuple = lookAtQuat(PRIMARY_ROSE_POS, PRIMARY_ROSE_TARGET);
const PRIMARY_ROSE_INNER_DEG = 10.5;
const PRIMARY_ROSE_OUTER_DEG = 13.5;

// In lighting-light-function.wgsl, 2 * abs(uv - 0.5) is the transverse offset
// divided by (scale * forwardDepth * tan(outerCone)). At the rose, D = 58 m.
// X: 8 * cos(yaw) / (58 * tan(13.5 deg)) = 7.702 / 13.925 = 0.553.
// Y: 8 * cos(pitch) / (58 * tan(13.5 deg)) = 7.104 / 13.925 = 0.510.
// Use 0.56 and 0.53 for the oblique wall; glass stops at r = 0.93, below the vault.
const PRIMARY_ROSE_LF_SPEC: LightFunctionComponentSpec = Object.freeze({
  material: guidText(LIGHT_FUNCTION_GUIDS.roseWindowMaterial),
  scale: Object.freeze([0.56, 0.53, 1.0] as const),
  fadeDistance: 0.0,
  disabledBrightness: 0.0,
  uvMode: LIGHT_FUNCTION_UV_MODE_VALUE.clamp,
  rollDeg: 0.0,
  rectConeAngleDeg: 0.0,
});

const PRIMARY_ROSE_SPOT_DATA = Object.freeze({
  direction: PRIMARY_ROSE_DIR,
  color: Object.freeze([0.80, 0.89, 1.0] as const),
  intensity: 340.0,
  range: 105.0,
  decay: 0.6,
  innerConeDeg: PRIMARY_ROSE_INNER_DEG,
  outerConeDeg: PRIMARY_ROSE_OUTER_DEG,
  castShadow: true,
  mapSize: 2048,
  depthBias: 0.000025,
  normalBias: 0.018,
  nearPlane: 44.0,
  farPlane: 98.0,
  pcfKernelSize: 3,
  shadowIntensity: 1.0,
});

/**
 * Primary Rose Window SpotLight + RGB LightFunction + real 3D Clockwork SpotShadow descriptor.
 * Zero double-occlusion: `rose-window-lf.wgsl` draws only static tracery/glass/shattered gaps,
 * while `castShadow: true` casts real dynamic shadows from the rotating 3D clockwork meshes.
 */
export const PRIMARY_ROSE_WINDOW_SPOT_CONFIG: SanctuarySpotLightConfig = Object.freeze({
  id: 'rose-window-spot',
  entityName: SANCTUARY_LF_ENTITY_NAMES.roseWindowSpot,
  label: 'Primary Rose Window SpotLight',
  pos: PRIMARY_ROSE_POS,
  target: PRIMARY_ROSE_TARGET,
  direction: PRIMARY_ROSE_DIR,
  quat: PRIMARY_ROSE_QUAT,
  color: PRIMARY_ROSE_SPOT_DATA.color,
  intensity: PRIMARY_ROSE_SPOT_DATA.intensity,
  range: PRIMARY_ROSE_SPOT_DATA.range,
  decay: PRIMARY_ROSE_SPOT_DATA.decay,
  innerConeDeg: PRIMARY_ROSE_INNER_DEG,
  outerConeDeg: PRIMARY_ROSE_OUTER_DEG,
  innerConeAngle: Number(degToRad(PRIMARY_ROSE_INNER_DEG).toFixed(6)),
  outerConeAngle: Number(degToRad(PRIMARY_ROSE_OUTER_DEG).toFixed(6)),
  castShadow: true,
  mapSize: PRIMARY_ROSE_SPOT_DATA.mapSize,
  depthBias: PRIMARY_ROSE_SPOT_DATA.depthBias,
  normalBias: PRIMARY_ROSE_SPOT_DATA.normalBias,
  nearPlane: PRIMARY_ROSE_SPOT_DATA.nearPlane,
  farPlane: PRIMARY_ROSE_SPOT_DATA.farPlane,
  pcfKernelSize: PRIMARY_ROSE_SPOT_DATA.pcfKernelSize,
  shadowIntensity: PRIMARY_ROSE_SPOT_DATA.shadowIntensity,
  lightFunction: PRIMARY_ROSE_LF_SPEC,
  components: Object.freeze({
    Transform: Object.freeze({
      pos: PRIMARY_ROSE_POS,
      quat: PRIMARY_ROSE_QUAT,
      scale: Object.freeze([1, 1, 1] as const),
    }),
    SpotLight: PRIMARY_ROSE_SPOT_DATA,
    LightFunction: PRIMARY_ROSE_LF_SPEC,
  }),
});

const SIDE_LANCET_INNER_DEG = 11.0;
const SIDE_LANCET_OUTER_DEG = 15.0;
const SIDE_LANCET_COLOR: Vec3 = Object.freeze([0.76, 0.86, 1.0] as const);

// D * tan(15 deg) = 6.967 m. Half-width 1.10 / 6.967 = 0.158; projected
// half-height 4.75 * 0.8879 / 6.967 = 0.605, trimmed to 0.58.
// These sizes are in the projector plane. On the oblique east wall the physical
// jambs at mid-height sample U = 0.377 and 0.632, not the edges of the atlas.
const SHARED_SIDE_LANCET_LF_SPEC: LightFunctionComponentSpec = Object.freeze({
  material: guidText(LIGHT_FUNCTION_GUIDS.sideLancetMaterial),
  scale: Object.freeze([0.16, 0.58, 1.0] as const),
  fadeDistance: 0.0,
  disabledBrightness: 0.0,
  uvMode: LIGHT_FUNCTION_UV_MODE_VALUE.clamp,
  rollDeg: 0.0,
  rectConeAngleDeg: 0.0,
});

/**
 * Three east lancets (bays 1, 3 and 5) share one material and one atlas slot.
 */
export const SIDE_LANCET_SPOT_CONFIGS: readonly SideLancetSpotLightConfig[] = Object.freeze(
  LANCET_WINDOW_PLACEMENTS.filter((w) => w.hasLightFunctionSpot).map((lancet) => {
    const target = lancet.pos;
    const pos = moonSourceAt(target, 26.0);
    const direction = MOON_LIGHT_OUTGOING_DIR;
    const rotation = lookAtQuat(pos, target);
    const spotData = Object.freeze({
      direction,
      color: SIDE_LANCET_COLOR,
      intensity: 135.0,
      range: 56.0,
      decay: 0.7,
      innerConeDeg: SIDE_LANCET_INNER_DEG,
      outerConeDeg: SIDE_LANCET_OUTER_DEG,
      castShadow: false,
    });
    const entityName = SANCTUARY_LF_ENTITY_NAMES.sideLancetSpot(lancet.id);
    return Object.freeze({
      id: lancet.id,
      entityName,
      label: `Side Lancet SpotLight (${lancet.id})`,
      bayIndex: lancet.bayIndex,
      side: lancet.side,
      lancetId: lancet.id,
      pos,
      target,
      direction,
      quat: rotation,
      color: SIDE_LANCET_COLOR,
      intensity: spotData.intensity,
      range: spotData.range,
      decay: spotData.decay,
      innerConeDeg: SIDE_LANCET_INNER_DEG,
      outerConeDeg: SIDE_LANCET_OUTER_DEG,
      innerConeAngle: Number(degToRad(SIDE_LANCET_INNER_DEG).toFixed(6)),
      outerConeAngle: Number(degToRad(SIDE_LANCET_OUTER_DEG).toFixed(6)),
      castShadow: false,
      lightFunction: SHARED_SIDE_LANCET_LF_SPEC,
      components: Object.freeze({
        Transform: Object.freeze({
          pos,
          quat: rotation,
          scale: Object.freeze([1, 1, 1] as const),
        }),
        SpotLight: spotData,
        LightFunction: SHARED_SIDE_LANCET_LF_SPEC,
      }),
    });
  }),
);

/** Four lights occupy two slots, saving two duplicate lancet bakes. */
export const SANCTUARY_LF_ATLAS_PLAN = Object.freeze({
  format: DEFAULT_SANCTUARY_LF_ATLAS_SETTINGS.format,
  edgeSize: DEFAULT_SANCTUARY_LF_ATLAS_SETTINGS.edgeSize,
  slotResolution: DEFAULT_SANCTUARY_LF_ATLAS_SETTINGS.slotResolution,
  maxSlots:
    DEFAULT_SANCTUARY_LF_ATLAS_SETTINGS.edgeSize * DEFAULT_SANCTUARY_LF_ATLAS_SETTINGS.edgeSize,
  totalLights: 1 + SIDE_LANCET_SPOT_CONFIGS.length,
  uniqueSlots: 2,
  deduplicatedCount: Math.max(0, SIDE_LANCET_SPOT_CONFIGS.length - 1),
  atlasMemoryBytes:
    DEFAULT_SANCTUARY_LF_ATLAS_SETTINGS.edgeSize *
    DEFAULT_SANCTUARY_LF_ATLAS_SETTINGS.slotResolution *
    DEFAULT_SANCTUARY_LF_ATLAS_SETTINGS.edgeSize *
    DEFAULT_SANCTUARY_LF_ATLAS_SETTINGS.slotResolution *
    4,
});

// ---------------------------------------------------------------------------
// Light Function Material Builders (`domain: 'light-function'`)
// ---------------------------------------------------------------------------

export function buildRoseWindowLightFunctionMaterial(
  defaultSaturation = ROSE_DEFAULT_SATURATION,
): MaterialRootAsset {
  return Materials.lightFunction({
    module: SHADER_MODULES.roseWindowLf,
    parameters: [
      { name: 'uSaturation', type: 'f32', default: defaultSaturation },
      { name: 'uGain', type: 'f32', default: 1.0 },
    ],
    values: {
      uSaturation: defaultSaturation,
      uGain: 1.0,
    },
  });
}

export function buildSideLancetLightFunctionMaterial(
  defaultSaturation = ROSE_DEFAULT_SATURATION,
): MaterialRootAsset {
  return Materials.lightFunction({
    module: SHADER_MODULES.sideLancetLf,
    parameters: [
      { name: 'uSaturation', type: 'f32', default: defaultSaturation },
      { name: 'uGain', type: 'f32', default: 1.0 },
    ],
    values: {
      uSaturation: defaultSaturation,
      uGain: 1.0,
    },
  });
}

// ---------------------------------------------------------------------------
// Runtime Light Function Controller Plugin (`PLUGIN_GUIDS.lightFunction`)
// ---------------------------------------------------------------------------

export const SANCTUARY_LIGHT_FUNCTION_SERVICE_KEY = 'sanctuaryLightFunction' as const;

export interface SanctuaryLightFunctionConfig {
  readonly enabled?: boolean;
  readonly debugPreview?: boolean;
  readonly saturation?: number;
  readonly gain?: number;
}

export interface SanctuaryLightFunctionState {
  readonly enabled: boolean;
  readonly debugPreview: boolean;
  readonly saturation: number;
  readonly gain: number;
  readonly atlasStats: LightFunctionAtlasStatsData;
}

export interface SanctuaryLightFunctionController {
  setEnabled(enabled: boolean): void;
  setDebugPreview(debugPreview: boolean): void;
  setSaturation(saturation: number): void;
  setGain(gain: number): void;
  resetDefaults(): void;
  getState(): SanctuaryLightFunctionState;
}

declare module '@forgeax/engine/plugin' {
  interface EngineContextServices {
    sanctuaryLightFunction: SanctuaryLightFunctionController;
  }
}

let activeLightFunctionController: SanctuaryLightFunctionController | undefined;

/** Direct accessor for sibling viewer/HUD plugins when not injecting `sanctuaryLightFunction`. */
export function getActiveSanctuaryLightFunctionController():
  | SanctuaryLightFunctionController
  | undefined {
  return activeLightFunctionController;
}

function clampFinite(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

export const sanctuaryLightFunctionPlugin: Plugin.Object<SanctuaryLightFunctionConfig> = {
  name: 'astral-clocktower/light-function',
  inject: ['world', 'assets'],
  provide: [SANCTUARY_LIGHT_FUNCTION_SERVICE_KEY],
  async apply(ctx, config) {
    const world = ctx.world;
    const assets = ctx.assets;
    if (!assets) {
      throw new Error('astral-clocktower/light-function requires the App-owned AssetRegistry');
    }

    const existingAtlas = world.hasResource(LightFunctionAtlasSettings)
      ? readLightFunctionAtlasSettings(world)
      : undefined;
    const initialEnabled =
      config?.enabled ?? existingAtlas?.enabled ?? DEFAULT_SANCTUARY_LF_ATLAS_SETTINGS.enabled;
    const initialDebugPreview =
      config?.debugPreview ??
      existingAtlas?.debugPreview ??
      DEFAULT_SANCTUARY_LF_ATLAS_SETTINGS.debugPreview;
    let saturation = clampFinite(
      config?.saturation ?? ROSE_DEFAULT_SATURATION,
      0,
      1.5,
      ROSE_DEFAULT_SATURATION,
    );
    let gain = clampFinite(config?.gain ?? 1.0, 0, 3.0, 1.0);

    setLightFunctionAtlasSettings(world, {
      ...DEFAULT_SANCTUARY_LF_ATLAS_SETTINGS,
      enabled: initialEnabled,
      debugPreview: initialDebugPreview,
    });

    const loading = new AbortController();
    ctx.effect(() => () => loading.abort(), 'astral-clocktower/lf-abort');

    const loadLfMaterial = async (guid: string): Promise<AssetHandle<'material'> | undefined> => {
      const res = await assets.load(assets.parseGuid(guid), 'material', {
        usage: 'render',
        signal: loading.signal,
      });
      return res.ok ? res.value : undefined;
    };

    const roseMatHandle = await loadLfMaterial(guidText(LIGHT_FUNCTION_GUIDS.roseWindowMaterial));
    const lancetMatHandle = await loadLfMaterial(guidText(LIGHT_FUNCTION_GUIDS.sideLancetMaterial));
    if (loading.signal.aborted) {
      if (roseMatHandle !== undefined) assets.release(roseMatHandle);
      if (lancetMatHandle !== undefined) assets.release(lancetMatHandle);
      return;
    }

    const pushMaterialParams = () => {
      if (roseMatHandle !== undefined) {
        assets.update(roseMatHandle, { values: { uSaturation: saturation, uGain: gain } });
      }
      if (lancetMatHandle !== undefined) {
        assets.update(lancetMatHandle, { values: { uSaturation: saturation, uGain: gain } });
      }
    };
    pushMaterialParams();

    ctx.effect(function* () {
      yield () => {
        if (roseMatHandle !== undefined) assets.release(roseMatHandle);
        if (lancetMatHandle !== undefined) assets.release(lancetMatHandle);
      };

      const controller: SanctuaryLightFunctionController = {
        setEnabled(enabled: boolean) {
          setLightFunctionAtlasSettings(world, { enabled });
        },
        setDebugPreview(debugPreview: boolean) {
          setLightFunctionAtlasSettings(world, { debugPreview });
        },
        setSaturation(nextSaturation: number) {
          saturation = clampFinite(nextSaturation, 0, 1.5, ROSE_DEFAULT_SATURATION);
          pushMaterialParams();
        },
        setGain(nextGain: number) {
          gain = clampFinite(nextGain, 0, 3.0, 1.0);
          pushMaterialParams();
        },
        resetDefaults() {
          saturation = ROSE_DEFAULT_SATURATION;
          gain = 1.0;
          setLightFunctionAtlasSettings(world, DEFAULT_SANCTUARY_LF_ATLAS_SETTINGS);
          pushMaterialParams();
        },
        getState(): SanctuaryLightFunctionState {
          const settings = readLightFunctionAtlasSettings(world);
          return {
            enabled: settings.enabled,
            debugPreview: settings.debugPreview,
            saturation,
            gain,
            atlasStats: readLightFunctionAtlasStats(world),
          };
        },
      };

      activeLightFunctionController = controller;
      ctx.provide(SANCTUARY_LIGHT_FUNCTION_SERVICE_KEY, controller);
      yield () => {
        if (activeLightFunctionController === controller) {
          activeLightFunctionController = undefined;
        }
      };
    }, 'astral-clocktower/light-function-runtime');
  },
};

export { ROSE_DEFAULT_SATURATION, ROSE_TEST_SATURATION };

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId: PACKAGE_IDS.lightFunction,
  name: 'Astral Clocktower / Light Function Materials & Controller',
  build: () =>
    ok({
      'material/lf-rose-window': buildRoseWindowLightFunctionMaterial(ROSE_DEFAULT_SATURATION),
      'material/lf-side-lancet': buildSideLancetLightFunctionMaterial(ROSE_DEFAULT_SATURATION),
      'plugin/light-function': {
        kind: 'plugin',
        module: {
          specifier: './light-function.pack.ts',
          export: 'sanctuaryLightFunctionPlugin',
        },
      },
    }),
});
