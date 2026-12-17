import {
  defineSystem,
  Time,
  Update,
  type EntityHandle,
  type World,
} from '@forgeax/engine/ecs';
import { createMeshBuilder } from '@forgeax/engine/geometry';
import { quat } from '@forgeax/engine/math';
import { definePack } from '@forgeax/engine/pack/source';
import type { Plugin } from '@forgeax/engine/plugin';
import {
  Fog,
  FogModeValue,
  Materials,
  PointLight,
  Visibility,
  VisibilityStateValue,
} from '@forgeax/engine/render';
import { Name, Transform } from '@forgeax/engine/scene';
import {
  ok,
  RenderQueue,
  type MaterialRootAsset,
  type MeshAsset,
  type SamplerAsset,
  type TextureAsset,
} from '@forgeax/engine/types';
import {
  assetGuid,
  ATMOSPHERE_GUIDS,
  guidText,
  MATERIAL_SLOTS,
  PACKAGE_IDS,
} from '../shared/asset-refs.ts';
import {
  CANDLE_LIGHT_GROUPS,
  ROSE_WINDOW_LAYOUT,
  SHALLOW_WATER_Y,
  degToRad,
  type CandleLightGroupSpec,
  type Vec3,
} from '../shared/hall-layout.ts';
import { DEFAULT_LOOKDEV_STATE } from '../shared/lookdev-contract.ts';
import { ROSE_RADIUS_M, ROSE_SHATTERED_GAPS } from '../shared/rose-window-pattern.ts';
import { PRIMARY_ROSE_WINDOW_SPOT_CONFIG } from './light-function.pack.ts';

export type QuatTuple = readonly [number, number, number, number];

const GOD_RAY_BEAM_TEXTURE_KEY = 'texture/window-god-ray-beam';
const GOD_RAY_BEAM_SAMPLER_KEY = 'sampler/window-god-ray-beam';
const GOD_RAY_BEAM_TEXTURE_GUID = assetGuid(PACKAGE_IDS.atmosphere, GOD_RAY_BEAM_TEXTURE_KEY);
const GOD_RAY_BEAM_SAMPLER_GUID = assetGuid(PACKAGE_IDS.atmosphere, GOD_RAY_BEAM_SAMPLER_KEY);
const GOD_RAY_MATERIAL_GUID_TEXT = guidText(ATMOSPHERE_GUIDS.godRayMaterial);

/** Canonical entity naming prefixes shared between `scene.pack.ts`, `atmosphere.pack.ts`, and viewer HUD. */
export const SANCTUARY_ATMOSPHERE_ENTITY_NAMES = Object.freeze({
  fog: 'env/sanctuary-fog',
  godRayPrefix: 'fx/god-ray-',
  candleLightPrefix: 'candle-light-',
  candleFlamePrefix: 'candle-flame-',
});

/**
 * Cool slate mist sits low in the aisles and leaves the moon and stars clear.
 */
export const DEFAULT_SANCTUARY_FOG_CONFIG = Object.freeze({
  mode: FogModeValue.exp,
  color: Object.freeze([0.050, 0.068, 0.105] as const),
  density: 0.011,
  heightFalloff: 0.34,
  maxOpacity: 0.62,
  skyOpacity: 0.0,
  sunScatter: 0.0,
});

function lookAtQuat(from: Vec3, to: Vec3): QuatTuple {
  const q = quat.fromLookAt(quat.create(), from, to, [0, 1, 0]);
  return Object.freeze([
    Number((q[0] ?? 0).toFixed(6)),
    Number((q[1] ?? 0).toFixed(6)),
    Number((q[2] ?? 0).toFixed(6)),
    Number((q[3] ?? 1).toFixed(6)),
  ] as const);
}

export interface GodRayShaftPlacement {
  readonly id: string;
  readonly entityName: string;
  readonly label: string;
  readonly pos: Vec3;
  readonly target: Vec3;
  readonly quat: QuatTuple;
  readonly widthM: number;
  readonly lengthM: number;
  readonly scale: Vec3;
  readonly meshGuid: string;
  readonly materialGuid: string;
  readonly components: {
    readonly Name: { readonly value: string };
    readonly Transform: { readonly pos: Vec3; readonly quat: QuatTuple; readonly scale: Vec3 };
    readonly MeshFilter: { readonly assetHandle: string };
    readonly MeshRenderer: { readonly materials: readonly string[]; readonly frustumCulled: boolean };
    readonly ShadowParticipation: { readonly cast: false; readonly receive: false };
    readonly Visibility: { readonly state: number };
  };
}

interface ShaftRay {
  readonly pos: Vec3;
  readonly target: Vec3;
  readonly lengthM: number;
}

function unitDirection(from: Vec3, to: Vec3): Vec3 {
  const x = to[0] - from[0];
  const y = to[1] - from[1];
  const z = to[2] - from[2];
  const length = Math.hypot(x, y, z);
  return [x / length, y / length, z / length];
}

function pointAlong(pos: Vec3, dir: Vec3, distance: number): Vec3 {
  return [pos[0] + dir[0] * distance, pos[1] + dir[1] * distance, pos[2] + dir[2] * distance];
}

function traceShaft(pos: Vec3, dir: Vec3, floorY: number): ShaftRay {
  const floorDistance = (floorY - pos[1]) / dir[1];
  const entranceDistance = (18.8 - pos[2]) / dir[2];
  const hitFloor = floorDistance <= entranceDistance;
  const hit = pointAlong(pos, dir, Math.min(floorDistance, entranceDistance));
  const target: Vec3 = [hit[0], hitFloor ? floorY : hit[1], hitFloor ? hit[2] : 18.8];
  return {
    pos: Object.freeze(pos),
    target: Object.freeze(target),
    lengthM: Math.hypot(target[0] - pos[0], target[1] - pos[1], target[2] - pos[2]),
  };
}

export function computePerspectiveShaftFromSpot(
  spotPos: Vec3,
  windowPoint: Vec3,
  startZ: number,
  floorY: number,
): ShaftRay {
  const dir = unitDirection(spotPos, windowPoint);
  const [x, y] = pointAlong(spotPos, dir, (startZ - spotPos[2]) / dir[2]);
  return traceShaft([x, y, startZ], dir, floorY);
}

const ROSE_SHAFT_START_Z = -17.95; // Just inside the hall, in front of the clockwork.
const ROSE_SPOT_POS = PRIMARY_ROSE_WINDOW_SPOT_CONFIG.pos;
const [roseX, roseY, roseZ] = ROSE_WINDOW_LAYOUT.center;
const GOD_RAY_MESH_GUID_TEXT = guidText(ATMOSPHERE_GUIDS.godRayMesh);

function makeShaft(
  id: string,
  label: string,
  { pos, target, lengthM }: ShaftRay,
  widthM: number,
  materialGuid: string,
): GodRayShaftPlacement {
  const rotation = lookAtQuat(pos, target);
  const scale: Vec3 = Object.freeze([widthM, widthM, lengthM]);
  const entityName = `${SANCTUARY_ATMOSPHERE_ENTITY_NAMES.godRayPrefix}${id}`;
  return Object.freeze({
    id,
    entityName,
    label,
    pos,
    target,
    quat: rotation,
    widthM,
    lengthM,
    scale,
    meshGuid: GOD_RAY_MESH_GUID_TEXT,
    materialGuid,
    components: Object.freeze({
      Name: Object.freeze({ value: entityName }),
      Transform: Object.freeze({ pos, quat: rotation, scale }),
      MeshFilter: Object.freeze({ assetHandle: GOD_RAY_MESH_GUID_TEXT }),
      MeshRenderer: Object.freeze({ materials: Object.freeze([materialGuid]), frustumCulled: false }),
      ShadowParticipation: Object.freeze({ cast: false as const, receive: false as const }),
      Visibility: Object.freeze({ state: VisibilityStateValue.visible }),
    }),
  });
}

function makeShatteredShaft(
  gapId: string,
  shaftId: string,
  label: string,
  widthM: number,
): GodRayShaftPlacement {
  const gap = ROSE_SHATTERED_GAPS.find(({ id }) => id === gapId);
  if (!gap) throw new Error(`Missing rose window gap: ${gapId}`);
  const { startAngleDeg: start, endAngleDeg: end, minRadiusNorm, maxRadiusNorm } = gap;
  const span = end >= start ? end - start : 360 - start + end;
  const midAngle = degToRad((start + span * 0.5) % 360);
  const midRadius = ROSE_RADIUS_M * (minRadiusNorm + maxRadiusNorm) * 0.5;
  const windowPoint: Vec3 = [
    roseX + midRadius * Math.cos(midAngle),
    roseY + midRadius * Math.sin(midAngle),
    roseZ,
  ];
  const ray = computePerspectiveShaftFromSpot(
    ROSE_SPOT_POS, windowPoint, ROSE_SHAFT_START_Z, SHALLOW_WATER_Y,
  );
  return makeShaft(shaftId, label, ray, widthM, GOD_RAY_MATERIAL_GUID_TEXT);
}

const shatteredEast = makeShatteredShaft(
  'gap-right-primary', 'shattered-east', 'Rose Window God-Ray (Shattered East Gap)', 3.6,
);
const shatteredSouthwest = makeShatteredShaft(
  'gap-lower-right-secondary', 'shattered-southwest', 'Rose Window God-Ray (Shattered Southwest Gap)', 2.1,
);

/**
 * Only the two shattered rose-window gaps emit unlit volumetric moonlight shafts,
 * perspective-aligned from `PRIMARY_ROSE_WINDOW_SPOT_CONFIG` straight onto their
 * floor LightFunction cutouts while minimizing transparent 4x MSAA overdraw for 60 FPS.
 */
export const GOD_RAY_SHAFT_PLACEMENTS: readonly GodRayShaftPlacement[] = Object.freeze([
  shatteredEast,
  shatteredSouthwest,
]);

/**
 * Deterministic 64x64 linear RGBA8 soft beam-falloff texture:
 * smooth fade-in near the broken rose window, readable upper/mid cathedral mist,
 * and gentle fade-out toward the lower combat eye-line so it never obscures gameplay.
 */
export function buildWindowGodRayTexture(): TextureAsset {
  const width = 64;
  const height = 64;
  const peakV = 0.24;
  const data = new Uint8Array(width * height * 4);

  for (let y = 0; y < height; y += 1) {
    const v = y / (height - 1); // 0 = broken glass aperture, 1 = floor cutout
    const fadeIn = v < peakV ? v / peakV : 1;
    const fadeOut = v < peakV ? 1 : Math.pow(Math.max(0, (1 - v) / (1 - peakV)), 1.65);
    const smoothIn = fadeIn * fadeIn * (3 - 2 * fadeIn);
    const vMask = smoothIn * fadeOut;

    for (let x = 0; x < width; x += 1) {
      const u = x / (width - 1);
      const horiz = Math.sin(u * Math.PI) ** 2.6;
      const striations =
        0.96 +
        0.025 * Math.sin((u * 2.4 + v * 0.15) * Math.PI + 0.5) +
        0.015 * Math.cos((u * 3.8 - v * 0.22) * Math.PI - 0.7);
      const intensity = Math.max(0, Math.min(1, vMask * horiz * striations));
      const byte = Math.round(intensity * 255);
      const idx = (y * width + x) * 4;
      data[idx] = byte;
      data[idx + 1] = byte;
      data[idx + 2] = byte;
      data[idx + 3] = byte;
    }
  }

  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width, height } },
    format: 'rgba8unorm',
    colorSpace: 'linear',
    mips: { kind: 'none' },
    data,
  };
}

const windowGodRaySampler: SamplerAsset = {
  kind: 'sampler',
  addressModeU: 'clamp-to-edge',
  addressModeV: 'clamp-to-edge',
  addressModeW: 'clamp-to-edge',
  magFilter: 'linear',
  minFilter: 'linear',
  mipmapFilter: 'linear',
  maxAnisotropy: 1,
};

/**
 * Lean unit-length tapered crossed double-quad god-ray card (4 triangles total)
 * extending from `z = 0` (window aperture) to `z = -1` along local `-Z`.
 * Keeps 4x MSAA transparent overdraw tiny while staying readable from all nave angles.
 */
export function buildWindowGodRayCardMesh(): MeshAsset {
  const halfTop = 0.34;
  const halfBot = 0.68;
  const invSqrt2 = Math.SQRT1_2;

  const planes: readonly (readonly [readonly [number, number], readonly [number, number]])[] = [
    [
      [invSqrt2, invSqrt2],
      [-invSqrt2, invSqrt2],
    ],
    [
      [-invSqrt2, invSqrt2],
      [-invSqrt2, -invSqrt2],
    ],
  ];

  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  for (let p = 0; p < planes.length; p += 1) {
    const [[sx, sy], [nx, ny]] = planes[p]!;
    const base = p * 4;

    positions.push(
      -sx * halfTop, -sy * halfTop, 0,
      sx * halfTop, sy * halfTop, 0,
      sx * halfBot, sy * halfBot, -1,
      -sx * halfBot, -sy * halfBot, -1,
    );
    for (let k = 0; k < 4; k += 1) {
      normals.push(nx, ny, 0);
    }
    uvs.push(0, 0, 1, 0, 1, 1, 0, 1);
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }

  return createMeshBuilder({
    attributes: {
      position: new Float32Array(positions),
      normal: new Float32Array(normals),
      uv: new Float32Array(uvs),
    },
    indices,
    materialSlots: [{ slotName: MATERIAL_SLOTS.godRay, defaultMaterial: ATMOSPHERE_GUIDS.godRayMaterial }],
  }).build().unwrap();
}

export const GOD_RAY_BASE_VALUES = Object.freeze({
  main: Object.freeze({
    baseColor: [0.52, 0.65, 0.86, 0.19] as const,
    opacity: 0.19,
  }),
});

/**
 * Unlit additive cold slate-blue mist (`Materials.unlit` -> `forgeax::default-unlit`),
 * bypassing the multi-light PBR/shadow/IBL fragment loop completely (< 0.3 ms GPU cost
 * instead of ~11 ms on `surface_v1` PBR) with zero per-frame material updates.
 */
export function buildWindowGodRayMaterial(): MaterialRootAsset {
  const beamMap = {
    texture: GOD_RAY_BEAM_TEXTURE_GUID,
    sampler: GOD_RAY_BEAM_SAMPLER_GUID,
  };
  return Materials.unlit([...GOD_RAY_BASE_VALUES.main.baseColor], {
    baseColorTexture: beamMap,
    blendMode: 'additive',
    queue: RenderQueue.Transparent,
    renderState: {
      cullMode: 'none',
      depthWriteEnabled: false,
    },
  });
}

// ---------------------------------------------------------------------------
// Deterministic Candle Flicker Math & Runtime Atmosphere Plugin
// ---------------------------------------------------------------------------

/**
 * Deterministic multi-harmonic candle flicker multiplier centered at `1.0`.
 * Pure deterministic function of `(timeSec, seed, freqHz, amplitude)`.
 */
export function evaluateCandleFlickerFactor(
  timeSec: number,
  seed: number,
  freqHz: number,
  amplitude: number,
): number {
  const safeT = Number.isFinite(timeSec) ? timeSec : 0;
  const safeAmp = Number.isFinite(amplitude) ? Math.max(0, Math.min(0.45, amplitude)) : 0.08;
  const safeFreq = Number.isFinite(freqHz) ? Math.max(0.2, freqHz) : 2.4;
  const phase1 = ((seed * 1.6180339887) % 1) * Math.PI * 2;
  const phase2 = ((seed * 2.7182818284) % 1) * Math.PI * 2;
  const phase3 = ((seed * 0.7320508075) % 1) * Math.PI * 2;

  const w1 = Math.sin(safeT * safeFreq * Math.PI * 2 + phase1);
  const w2 = Math.sin(safeT * safeFreq * 1.73 * Math.PI * 2 + phase2);
  const w3 = Math.sin(safeT * safeFreq * 2.67 * Math.PI * 2 + phase3);
  const wave = 0.56 * w1 + 0.29 * w2 + 0.15 * w3;
  return Math.max(0.5, 1.0 + safeAmp * wave);
}

export const SANCTUARY_ATMOSPHERE_SERVICE_KEY = 'sanctuaryAtmosphere' as const;
export const SANCTUARY_ATMOSPHERE_GLOBAL_SYMBOL = Symbol.for('astral-clocktower/atmosphere');

export interface SanctuaryAtmosphereConfig {
  readonly fogEnabled?: boolean;
  readonly godRaysEnabled?: boolean;
  readonly candleFlickerEnabled?: boolean;
  readonly fogDensity?: number;
  readonly fogHeightFalloff?: number;
  readonly candleIntensityScale?: number;
}

export interface SanctuaryAtmosphereState {
  readonly fogEnabled: boolean;
  readonly godRaysEnabled: boolean;
  readonly candleFlickerEnabled: boolean;
  readonly fogDensity: number;
  readonly fogHeightFalloff: number;
  readonly candleIntensityScale: number;
  readonly godRayCount: number;
  readonly candleLightCount: number;
  readonly candleFlameCount: number;
}

export interface SanctuaryAtmosphereController {
  setFogEnabled(enabled: boolean): void;
  setFogParams(patch: {
    readonly enabled?: boolean;
    readonly density?: number;
    readonly heightFalloff?: number;
  }): void;
  setGodRaysEnabled(enabled: boolean): void;
  setAtmosphereEnabled(enabled: boolean): void;
  setCandleFlickerEnabled(enabled: boolean): void;
  setCandleIntensityScale(scale: number): void;
  getState(): SanctuaryAtmosphereState;
}

declare module '@forgeax/engine/plugin' {
  interface EngineContextServices {
    sanctuaryAtmosphere: SanctuaryAtmosphereController;
  }
}

let activeAtmosphereController: SanctuaryAtmosphereController | undefined;

/** Direct accessor for sibling viewer/HUD plugins when not injecting `sanctuaryAtmosphere`. */
export function getActiveSanctuaryAtmosphereController():
  | SanctuaryAtmosphereController
  | undefined {
  return (
    activeAtmosphereController ??
    ((globalThis as Record<symbol, unknown>)[SANCTUARY_ATMOSPHERE_GLOBAL_SYMBOL] as
      | SanctuaryAtmosphereController
      | undefined)
  );
}

interface TrackedCandleLight {
  readonly entity: EntityHandle;
  readonly baseIntensity: number;
  readonly seed: number;
  readonly freqHz: number;
  readonly amplitude: number;
}

interface TrackedCandleFlame {
  readonly entity: EntityHandle;
  readonly baseScale: readonly [number, number, number];
  readonly seed: number;
  readonly freqHz: number;
}

const CANDLE_SPEC_BY_ID: ReadonlyMap<string, CandleLightGroupSpec> = new Map(
  CANDLE_LIGHT_GROUPS.map((spec) => [spec.id, spec]),
);

function hashStringSeed(text: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return (h % 997) + 13;
}

function matchCandleSpec(entityName: string): CandleLightGroupSpec | undefined {
  const direct = CANDLE_SPEC_BY_ID.get(entityName);
  if (direct !== undefined) return direct;
  if (entityName.startsWith('light/')) {
    return CANDLE_SPEC_BY_ID.get(entityName.slice('light/'.length));
  }
  return undefined;
}

export const sanctuaryAtmospherePlugin: Plugin.Object<SanctuaryAtmosphereConfig> = {
  name: 'astral-clocktower/atmosphere',
  inject: ['world'],
  provide: [SANCTUARY_ATMOSPHERE_SERVICE_KEY],
  apply(ctx, config) {
    const world = ctx.world;

    let baseFogDensity =
      typeof config?.fogDensity === 'number' && Number.isFinite(config.fogDensity)
        ? Math.max(0, config.fogDensity)
        : DEFAULT_SANCTUARY_FOG_CONFIG.density;
    let baseFogHeightFalloff =
      typeof config?.fogHeightFalloff === 'number' && Number.isFinite(config.fogHeightFalloff)
        ? Math.max(0.01, config.fogHeightFalloff)
        : DEFAULT_SANCTUARY_FOG_CONFIG.heightFalloff;
    let candleIntensityScale =
      typeof config?.candleIntensityScale === 'number' &&
      Number.isFinite(config.candleIntensityScale)
        ? Math.max(0, Math.min(2.5, config.candleIntensityScale))
        : DEFAULT_LOOKDEV_STATE.candleIntensityScale;

    const explicitFogConfig = config?.fogEnabled !== undefined;
    const explicitGodRaysConfig = config?.godRaysEnabled !== undefined;
    let fogEnabled = config?.fogEnabled ?? true;
    let godRaysEnabled = config?.godRaysEnabled ?? true;
    let candleFlickerEnabled = config?.candleFlickerEnabled ?? true;
    let adoptedInitialState = false;

    const fogEntities: EntityHandle[] = [];
    const godRayEntities: EntityHandle[] = [];
    const candleLights: TrackedCandleLight[] = [];
    const candleFlames: TrackedCandleFlame[] = [];
    const seenEntities = new Set<EntityHandle>();

    const fogQuery = world.query({ read: [Fog] }).unwrap();
    const nameQuery = world.query({ read: [Name] }).unwrap();

    const applyFogToEntity = (entity: EntityHandle) => {
      if (!world.hasComponent(entity, Fog)) return;
      world.set(entity, Fog, {
        density: fogEnabled ? baseFogDensity : 0.0,
        heightFalloff: baseFogHeightFalloff,
      });
    };

    const applyGodRayVisibility = (entity: EntityHandle) => {
      if (!world.hasComponent(entity, Visibility)) return;
      world.set(entity, Visibility, {
        state: godRaysEnabled ? VisibilityStateValue.visible : VisibilityStateValue.hidden,
      });
    };

    const trackCandle = (w: World, entity: EntityHandle, entityName: string) => {
      if (w.hasComponent(entity, PointLight)) {
        const spec = matchCandleSpec(entityName);
        if (
          spec !== undefined ||
          entityName.startsWith(SANCTUARY_ATMOSPHERE_ENTITY_NAMES.candleLightPrefix) ||
          entityName.startsWith('light/candle-')
        ) {
          const lightRes = w.get(entity, PointLight);
          if (lightRes.ok) {
            seenEntities.add(entity);
            candleLights.push({
              entity,
              baseIntensity: spec?.intensity ?? lightRes.value.intensity,
              seed: spec?.flickerSeed ?? hashStringSeed(entityName),
              freqHz: spec?.flickerFreqHz ?? 2.45,
              amplitude: spec?.flickerAmplitude ?? 0.09,
            });
          }
        }
        return;
      }

      if (
        w.hasComponent(entity, Transform) &&
        (entityName.startsWith(SANCTUARY_ATMOSPHERE_ENTITY_NAMES.candleFlamePrefix) ||
          entityName.includes('candle-flame'))
      ) {
        const txRes = w.get(entity, Transform);
        if (txRes.ok) {
          seenEntities.add(entity);
          const s = txRes.value.scale;
          const seed = hashStringSeed(entityName);
          candleFlames.push({
            entity,
            baseScale: [s[0] ?? 1, s[1] ?? 1, s[2] ?? 1],
            seed,
            freqHz: 2.2 + (seed % 9) * 0.14,
          });
        }
      }
    };

    const scanWorldEntities = (w: World) => {
      for (const row of fogQuery) {
        const entity = row.entity;
        if (seenEntities.has(entity)) continue;
        seenEntities.add(entity);
        fogEntities.push(entity);
        if (!explicitFogConfig && !adoptedInitialState) {
          const fogRes = w.get(entity, Fog);
          if (fogRes.ok && fogRes.value.density <= 1e-6) {
            fogEnabled = false;
            if (!explicitGodRaysConfig) godRaysEnabled = false;
          }
          adoptedInitialState = true;
        }
        applyFogToEntity(entity);
      }

      for (const row of nameQuery) {
        const entity = row.entity;
        if (seenEntities.has(entity)) continue;
        const nameRes = w.get(entity, Name);
        if (!nameRes.ok) continue;
        const entityName = nameRes.value.value;
        if (!entityName) continue;

        if (
          entityName.startsWith(SANCTUARY_ATMOSPHERE_ENTITY_NAMES.godRayPrefix) ||
          entityName.startsWith('god-ray-')
        ) {
          seenEntities.add(entity);
          godRayEntities.push(entity);
          applyGodRayVisibility(entity);
          continue;
        }

        trackCandle(w, entity, entityName);
      }
    };

    const syncFogAll = () => {
      for (const entity of fogEntities) {
        applyFogToEntity(entity);
      }
    };

    const syncGodRaysAll = () => {
      for (const entity of godRayEntities) {
        applyGodRayVisibility(entity);
      }
    };

    const resetCandlesToBaseline = () => {
      for (const item of candleLights) {
        if (world.hasComponent(item.entity, PointLight)) {
          world.set(item.entity, PointLight, {
            intensity: item.baseIntensity * candleIntensityScale,
          });
        }
      }
      for (const flame of candleFlames) {
        if (world.hasComponent(flame.entity, Transform)) {
          world.set(flame.entity, Transform, {
            scale: [flame.baseScale[0], flame.baseScale[1], flame.baseScale[2]],
          });
        }
      }
    };

    ctx.effect(function* () {
      let scanCountdown = 0;
      const candleLightPatch = { intensity: 0 };
      const candleFlamePatch = { scale: [1, 1, 1] };

      const atmosphereSystem = defineSystem({
        name: 'astral-clocktower-atmosphere',
        queries: [],
        fn: (world) => {
          if (scanCountdown <= 0) {
            scanWorldEntities(world);
            scanCountdown = 30;
          } else {
            scanCountdown -= 1;
          }

          if (!candleFlickerEnabled) return;
          const elapsed = world.hasResource(Time) ? world.getResource(Time).elapsed : 0;

          for (let i = 0; i < candleLights.length; i += 1) {
            const item = candleLights[i]!;
            if (!world.hasComponent(item.entity, PointLight)) continue;
            const factor = evaluateCandleFlickerFactor(
              elapsed,
              item.seed,
              item.freqHz,
              item.amplitude,
            );
            candleLightPatch.intensity = item.baseIntensity * candleIntensityScale * factor;
            world.set(item.entity, PointLight, candleLightPatch);
          }

          for (let i = 0; i < candleFlames.length; i += 1) {
            const flame = candleFlames[i]!;
            if (!world.hasComponent(flame.entity, Transform)) continue;
            const yFactor = evaluateCandleFlickerFactor(elapsed, flame.seed, flame.freqHz, 0.085);
            const xzFactor = evaluateCandleFlickerFactor(
              elapsed,
              flame.seed + 37,
              flame.freqHz * 1.15,
              0.045,
            );
            candleFlamePatch.scale[0] = flame.baseScale[0] * xzFactor;
            candleFlamePatch.scale[1] = flame.baseScale[1] * yFactor;
            candleFlamePatch.scale[2] = flame.baseScale[2] * xzFactor;
            world.set(flame.entity, Transform, candleFlamePatch);
          }
        },
      });

      world.addSystem(Update, atmosphereSystem).unwrap();
      yield () => {
        world.removeSystem(Update, atmosphereSystem).unwrap();
      };

      const controller: SanctuaryAtmosphereController = {
        setFogEnabled(enabled: boolean) {
          fogEnabled = enabled;
          scanWorldEntities(world);
          syncFogAll();
        },
        setFogParams(patch) {
          if (patch.enabled !== undefined) fogEnabled = Boolean(patch.enabled);
          if (typeof patch.density === 'number' && Number.isFinite(patch.density)) {
            baseFogDensity = Math.max(0, Math.min(0.08, patch.density));
          }
          if (typeof patch.heightFalloff === 'number' && Number.isFinite(patch.heightFalloff)) {
            baseFogHeightFalloff = Math.max(0.02, Math.min(1.0, patch.heightFalloff));
          }
          scanWorldEntities(world);
          syncFogAll();
        },
        setGodRaysEnabled(enabled: boolean) {
          godRaysEnabled = enabled;
          scanWorldEntities(world);
          syncGodRaysAll();
        },
        setAtmosphereEnabled(enabled: boolean) {
          fogEnabled = enabled;
          godRaysEnabled = enabled;
          scanWorldEntities(world);
          syncFogAll();
          syncGodRaysAll();
        },
        setCandleFlickerEnabled(enabled: boolean) {
          candleFlickerEnabled = enabled;
          if (!enabled) {
            resetCandlesToBaseline();
          }
        },
        setCandleIntensityScale(scale: number) {
          if (!Number.isFinite(scale)) return;
          candleIntensityScale = Math.max(0, Math.min(2.5, scale));
          scanWorldEntities(world);
          if (!candleFlickerEnabled) {
            resetCandlesToBaseline();
          }
        },
        getState(): SanctuaryAtmosphereState {
          return {
            fogEnabled,
            godRaysEnabled,
            candleFlickerEnabled,
            fogDensity: fogEnabled ? baseFogDensity : 0.0,
            fogHeightFalloff: baseFogHeightFalloff,
            candleIntensityScale,
            godRayCount: godRayEntities.length,
            candleLightCount: candleLights.length,
            candleFlameCount: candleFlames.length,
          };
        },
      };

      activeAtmosphereController = controller;
      (globalThis as Record<symbol, unknown>)[SANCTUARY_ATMOSPHERE_GLOBAL_SYMBOL] = controller;
      ctx.provide(SANCTUARY_ATMOSPHERE_SERVICE_KEY, controller);
      yield () => {
        if (activeAtmosphereController === controller) {
          activeAtmosphereController = undefined;
        }
        const g = globalThis as Record<symbol, unknown>;
        if (g[SANCTUARY_ATMOSPHERE_GLOBAL_SYMBOL] === controller) {
          delete g[SANCTUARY_ATMOSPHERE_GLOBAL_SYMBOL];
        }
      };
    }, 'astral-clocktower/atmosphere-runtime');
  },
};

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId: PACKAGE_IDS.atmosphere,
  name: 'Astral Clocktower / Interior Atmosphere, God-Rays & Candle Flicker',
  build: () =>
    ok({
      [GOD_RAY_BEAM_TEXTURE_KEY]: buildWindowGodRayTexture(),
      [GOD_RAY_BEAM_SAMPLER_KEY]: windowGodRaySampler,
      'mesh/window-god-ray-card': buildWindowGodRayCardMesh(),
      'material/window-god-ray': buildWindowGodRayMaterial(),
      'plugin/atmosphere': {
        kind: 'plugin',
        module: {
          specifier: './atmosphere.pack.ts',
          export: 'sanctuaryAtmospherePlugin',
        },
      },
    }),
});
