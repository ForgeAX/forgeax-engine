import type {} from '@forgeax/engine/app';
import {
  defineResource,
  defineSystem,
  type EntityHandle,
  Time,
  Update,
  type World,
} from '@forgeax/engine/ecs';
import type { Plugin } from '@forgeax/engine/plugin';
import {
  Camera,
  MeshFilter,
  MeshRenderer,
  ShadowParticipation,
  Visibility,
  VisibilityStateValue,
} from '@forgeax/engine/render';
import { SPRITE_PREMULTIPLIED_ALPHA_BLEND } from '@forgeax/engine/render/authoring';
import { Name, PropagateTransforms, Transform } from '@forgeax/engine/scene';
import {
  type AssetHandle,
  type MaterialRootAsset,
  RenderQueue,
} from '@forgeax/engine/types';
import type {
  PlayerAudioEvent,
  PlayerVfxEvent,
  PlayerVfxEventKind,
} from '../contracts/combat-contract.ts';
import {
  KIT_MATERIAL_GUIDS,
  KIT_SHADER_MODULES,
  type Vec3,
} from '../contracts/package-guids.ts';
import {
  AUDIO_QUEUE_DEFAULT_CAPACITY,
  BoundedAudioEventQueue,
  createWebAudioSoulsSynth,
  type WebAudioSoulsSynth,
} from './audio-hooks.ts';
import {
  GreatswordRibbonTrail,
  RIBBON_CHARGED_EDGE_LINEAR,
  RIBBON_DEFAULT_CAPACITY,
  RIBBON_SILVER_CORE_LINEAR,
} from './ribbon-trail.ts';
import {
  CombatSparkPool,
  SPARK_POOL_DEFAULT_MAX_PARTICLES,
} from './spark-pool.ts';

/** EngineContextServices key for the combat VFX & audio runtime service. */
export const SOULS_PLAYER_VFX_SERVICE_KEY = 'soulsPlayerVfx' as const;

/** Cross-bundle global lookup symbol for sibling runtime plugins. */
export const SOULS_PLAYER_VFX_GLOBAL_SYMBOL = Symbol.for('souls-greatsword-player/vfx-service');

/** World resource token exposing the active `SoulsPlayerVfxService`. */
export const SoulsPlayerVfxServiceResource = defineResource<SoulsPlayerVfxService>(
  'souls-greatsword-player/vfx-service',
);

// ---------------------------------------------------------------------------
// Material Builders (`KIT_MATERIAL_GUIDS.slashRibbon` & `sparkParticle`)
// ---------------------------------------------------------------------------

/**
 * Authors the procedural greatsword slash ribbon material (`KIT_MATERIAL_GUIDS.slashRibbon`):
 * - Uses `souls_player::slash_ribbon` WGSL shader (zero external textures).
 * - Cold silver-white default tint with warm amber-gold edge accent driven by `chargeMix`.
 * - Premultiplied alpha blending, double-sided, depth-write disabled, transparent queue.
 */
export function buildSlashRibbonMaterial(): MaterialRootAsset {
  return {
    kind: 'material',
    domain: 'surface',
    colorSpace: 'linear',
    passes: [
      {
        name: 'forward',
        program: {
          module: KIT_SHADER_MODULES.slashRibbon,
          vertexEntry: 'vs_main',
          fragmentEntry: 'fs_main',
        },
        renderState: {
          blend: SPRITE_PREMULTIPLIED_ALPHA_BLEND,
          depthWriteEnabled: false,
          cullMode: 'none',
          queue: RenderQueue.Transparent,
          tags: { LightMode: 'Forward' },
        },
      },
    ],
    parameters: [
      {
        name: 'baseColor',
        type: 'vec4',
        default: [
          RIBBON_SILVER_CORE_LINEAR[0],
          RIBBON_SILVER_CORE_LINEAR[1],
          RIBBON_SILVER_CORE_LINEAR[2],
          0.86,
        ],
      },
      {
        name: 'chargeColor',
        type: 'vec4',
        default: [
          RIBBON_CHARGED_EDGE_LINEAR[0],
          RIBBON_CHARGED_EDGE_LINEAR[1],
          RIBBON_CHARGED_EDGE_LINEAR[2],
          1.0,
        ],
      },
      {
        name: 'chargeMix',
        type: 'f32',
        default: 0.0,
      },
      {
        name: 'emissiveGain',
        type: 'f32',
        default: 1.65,
      },
    ],
    values: {
      baseColor: [
        RIBBON_SILVER_CORE_LINEAR[0],
        RIBBON_SILVER_CORE_LINEAR[1],
        RIBBON_SILVER_CORE_LINEAR[2],
        0.86,
      ],
      chargeColor: [
        RIBBON_CHARGED_EDGE_LINEAR[0],
        RIBBON_CHARGED_EDGE_LINEAR[1],
        RIBBON_CHARGED_EDGE_LINEAR[2],
        1.0,
      ],
      chargeMix: 0.0,
      emissiveGain: 1.65,
    },
  };
}

/**
 * Authors the procedural combat particle material (`KIT_MATERIAL_GUIDS.sparkParticle`):
 * - Uses `souls_player::spark_particle` WGSL shader (zero external textures).
 * - Renders metallic sparks, shockwave rings, dark crimson hit droplets, and golden hilt glints
 *   in one batched premultiplied-alpha draw call.
 */
export function buildSparkParticleMaterial(): MaterialRootAsset {
  return {
    kind: 'material',
    domain: 'surface',
    colorSpace: 'linear',
    passes: [
      {
        name: 'forward',
        program: {
          module: KIT_SHADER_MODULES.sparkParticle,
          vertexEntry: 'vs_main',
          fragmentEntry: 'fs_main',
        },
        renderState: {
          blend: SPRITE_PREMULTIPLIED_ALPHA_BLEND,
          depthWriteEnabled: false,
          cullMode: 'none',
          queue: RenderQueue.Transparent,
          tags: { LightMode: 'Forward' },
        },
      },
    ],
    parameters: [
      {
        name: 'tint',
        type: 'vec4',
        default: [1.0, 1.0, 1.0, 1.0],
      },
      {
        name: 'emissiveScale',
        type: 'f32',
        default: 1.0,
      },
      {
        name: 'ringThickness',
        type: 'f32',
        default: 0.11,
      },
    ],
    values: {
      tint: [1.0, 1.0, 1.0, 1.0],
      emissiveScale: 1.0,
      ringThickness: 0.11,
    },
  };
}

// ---------------------------------------------------------------------------
// Runtime Service & Cordis Plugin (`KIT_PLUGIN_GUIDS.playerVfx`)
// ---------------------------------------------------------------------------

export interface SoulsPlayerVfxPluginConfig {
  /** Ring-buffer capacity for greatsword slash ribbon frames. Default: `10`. */
  readonly ribbonCapacity?: number;
  /** Fixed maximum concurrent particle count. Default: `96`. */
  readonly maxParticles?: number;
  /** Deterministic PRNG seed for particle bursts. Default: `0x534f554c`. */
  readonly particleSeed?: number;
  /** Floor Y plane (meters) for metallic spark bounce damping. Default: `0`. */
  readonly floorY?: number;
  /** Fixed audio event queue capacity. Default: `64`. */
  readonly audioQueueCapacity?: number;
  /** Enable procedural WebAudio synth fallback when running in a browser. Default: `true`. */
  readonly enableWebAudioFallback?: boolean;
  /** Initial WebAudio synth master volume in `[0, 1]`. Default: `0.38`. */
  readonly webAudioVolume?: number;
}

export interface SoulsPlayerVfxState {
  readonly ribbonVisible: boolean;
  readonly ribbonSampleCount: number;
  readonly ribbonChargeFactor: number;
  readonly sparksVisible: boolean;
  readonly activeParticleCount: number;
  readonly maxParticles: number;
  readonly queuedAudioCount: number;
  readonly totalVfxEvents: number;
  readonly totalAudioEvents: number;
  readonly webAudioEnabled: boolean;
  readonly webAudioAvailable: boolean;
}

export interface SoulsPlayerVfxService {
  /** Begins a fresh greatsword slash ribbon window. */
  beginSlash(charged?: boolean): void;
  /** Ends active blade sampling so the ribbon tail decays smoothly. */
  endSlash(): void;
  /** Appends one `(bladeBase, bladeTip)` world-space sample to the ribbon ring buffer. */
  pushRibbonSample(bladeBase: Vec3, bladeTip: Vec3, charged?: boolean): void;
  /** Allocation-free numeric overload for sampling `(bladeBase, bladeTip)`. */
  pushRibbonSampleXYZ(
    bx: number,
    by: number,
    bz: number,
    tx: number,
    ty: number,
    tz: number,
    charged?: boolean,
  ): void;
  /** Consumes a single `PlayerVfxEvent` and spawns its deterministic particle burst. */
  emitVfxEvent(event: PlayerVfxEvent): number;
  /** Consumes a batch of `PlayerVfxEvent` items. */
  emitVfxEvents(events: readonly PlayerVfxEvent[]): number;
  /** Allocation-free numeric burst emitter. */
  emitVfxBurst(
    kind: PlayerVfxEventKind,
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    intensity?: number,
  ): number;
  /** Enqueues a `PlayerAudioEvent` into the bounded deterministic queue. */
  enqueueAudioEvent(event: PlayerAudioEvent): boolean;
  /** Enqueues a batch of `PlayerAudioEvent` items. */
  enqueueAudioEvents(events: readonly PlayerAudioEvent[]): number;
  /** Drains pending audio events to a caller-provided consumer. */
  drainAudioEvents(consumer: (event: PlayerAudioEvent) => void): number;
  /** Registers or clears a host audio listener invoked automatically each frame on queued events. */
  setAudioListener(listener: ((event: PlayerAudioEvent) => void) | undefined): void;
  /** Enables or disables the optional procedural WebAudio synth adapter. */
  setWebAudioEnabled(enabled: boolean): void;
  /** Attempts to unlock/resume the browser WebAudio context on user gesture. */
  unlockWebAudio(): boolean;
  /** Manually advances VFX simulation by `dtSec` (also invoked automatically in `Update`). */
  step(dtSec: number, cameraRight?: Vec3, cameraUp?: Vec3): void;
  /** Clears all live ribbons, particles, and pending audio events. */
  clear(): void;
  getRibbonTrail(): GreatswordRibbonTrail;
  getSparkPool(): CombatSparkPool;
  getAudioQueue(): BoundedAudioEventQueue;
  getState(): SoulsPlayerVfxState;
}

declare module '@forgeax/engine/plugin' {
  interface EngineContextServices {
    soulsPlayerVfx: SoulsPlayerVfxService;
  }
}

let activeVfxService: SoulsPlayerVfxService | undefined;

/** Sibling lookup helper across isolated plugin bundles when not injecting `soulsPlayerVfx`. */
export function getActiveSoulsPlayerVfxService(): SoulsPlayerVfxService | undefined {
  return (
    activeVfxService ??
    ((globalThis as Record<symbol, unknown>)[SOULS_PLAYER_VFX_GLOBAL_SYMBOL] as
      | SoulsPlayerVfxService
      | undefined)
  );
}

function setEntityVisibility(world: World, entity: EntityHandle, visible: boolean): void {
  world
    .set(entity, Visibility, {
      state: visible ? VisibilityStateValue.visible : VisibilityStateValue.hidden,
    })
    .unwrap();
}

function extractCameraBasisFromQuat(
  q: ArrayLike<number>,
  outRight: [number, number, number],
  outUp: [number, number, number],
): void {
  const qx = q[0] ?? 0;
  const qy = q[1] ?? 0;
  const qz = q[2] ?? 0;
  const qw = q[3] ?? 1;

  const xx = qx * qx;
  const yy = qy * qy;
  const zz = qz * qz;
  const xy = qx * qy;
  const xz = qx * qz;
  const yz = qy * qz;
  const wx = qw * qx;
  const wy = qw * qy;
  const wz = qw * qz;

  // Local +X rotated by quaternion -> camera right in world space.
  outRight[0] = 1 - 2 * (yy + zz);
  outRight[1] = 2 * (xy + wz);
  outRight[2] = 2 * (xz - wy);

  // Local +Y rotated by quaternion -> camera up in world space.
  outUp[0] = 2 * (xy - wz);
  outUp[1] = 1 - 2 * (xx + zz);
  outUp[2] = 2 * (yz + wx);
}

/**
 * Cordis runtime plugin (`KIT_PLUGIN_GUIDS.playerVfx`) providing the `soulsPlayerVfx`
 * service and driving zero-allocation dynamic ribbon & particle mesh updates every frame.
 */
export const playerVfxPlugin: Plugin.Object<SoulsPlayerVfxPluginConfig> = {
  name: 'souls-greatsword-player/vfx',
  inject: ['world', 'assets'],
  provide: [SOULS_PLAYER_VFX_SERVICE_KEY],
  apply(ctx, config) {
    const world = ctx.world;
    const assets = ctx.assets;
    if (!assets) {
      throw new Error('souls-greatsword-player/vfx requires the App-owned AssetRegistry');
    }

    ctx.effect(function* () {
      const ribbonTrail = new GreatswordRibbonTrail({
        capacity: config?.ribbonCapacity ?? RIBBON_DEFAULT_CAPACITY,
      });
      const sparkPool = new CombatSparkPool({
        maxParticles: config?.maxParticles ?? SPARK_POOL_DEFAULT_MAX_PARTICLES,
        seed: config?.particleSeed,
        floorY: config?.floorY ?? 0,
      });
      const audioQueue = new BoundedAudioEventQueue(
        config?.audioQueueCapacity ?? AUDIO_QUEUE_DEFAULT_CAPACITY,
      );

      let webAudioEnabled = config?.enableWebAudioFallback ?? true;
      const webAudioSynth: WebAudioSoulsSynth = createWebAudioSoulsSynth({
        masterVolume: config?.webAudioVolume ?? 0.38,
      });
      yield () => {
        webAudioSynth.dispose();
      };

      let hostAudioListener: ((event: PlayerAudioEvent) => void) | undefined;
      let totalVfxEvents = 0;
      let totalAudioEvents = 0;
      let lastAppliedChargeMix = -1;
      let ribbonEntityVisible = false;
      let sparkEntityVisible = false;

      // Create runtime-owned fallback/direct material handles immediately so VFX entities
      // are ready on frame 0; upgrade asynchronously to pack-cooked GUIDs if present.
      const fallbackRibbonMat = assets.create(buildSlashRibbonMaterial()).unwrap();
      let activeRibbonMat: AssetHandle<'material'> = fallbackRibbonMat;
      let loadedRibbonMat: AssetHandle<'material'> | undefined;

      const fallbackSparkMat = assets.create(buildSparkParticleMaterial()).unwrap();
      let activeSparkMat: AssetHandle<'material'> = fallbackSparkMat;
      let loadedSparkMat: AssetHandle<'material'> | undefined;

      const ribbonMeshHandle = assets.create(ribbonTrail.createMeshAsset()).unwrap();
      const sparkMeshHandle = assets.create(sparkPool.createMeshAsset()).unwrap();

      let tornDown = false;

      const ribbonEntity = world
        .spawn(
          { component: Name, data: { value: 'souls-player/slash-ribbon' } },
          { component: Transform, data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
          { component: MeshFilter, data: { assetHandle: ribbonMeshHandle } },
          {
            component: MeshRenderer,
            data: { materials: [activeRibbonMat], frustumCulled: false },
          },
          { component: ShadowParticipation, data: { cast: false, receive: false } },
          { component: Visibility, data: { state: VisibilityStateValue.hidden } },
        )
        .unwrap();

      const sparkEntity = world
        .spawn(
          { component: Name, data: { value: 'souls-player/spark-particles' } },
          { component: Transform, data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
          { component: MeshFilter, data: { assetHandle: sparkMeshHandle } },
          {
            component: MeshRenderer,
            data: { materials: [activeSparkMat], frustumCulled: false },
          },
          { component: ShadowParticipation, data: { cast: false, receive: false } },
          { component: Visibility, data: { state: VisibilityStateValue.hidden } },
        )
        .unwrap();

      yield () => {
        tornDown = true;
        if (world.hasComponent(ribbonEntity, MeshFilter)) {
          world.despawn(ribbonEntity).unwrap();
        }
        if (world.hasComponent(sparkEntity, MeshFilter)) {
          world.despawn(sparkEntity).unwrap();
        }
        assets.release(ribbonMeshHandle).unwrap();
        assets.release(sparkMeshHandle).unwrap();
        assets.release(fallbackRibbonMat).unwrap();
        assets.release(fallbackSparkMat).unwrap();
        if (loadedRibbonMat !== undefined) {
          assets.release(loadedRibbonMat).unwrap();
          loadedRibbonMat = undefined;
        }
        if (loadedSparkMat !== undefined) {
          assets.release(loadedSparkMat).unwrap();
          loadedSparkMat = undefined;
        }
      };

      // Adopt pack-cooked materials when registered in the active AssetRegistry pack index.
      void assets
        .load(KIT_MATERIAL_GUIDS.slashRibbon, 'material')
        .then((res) => {
          if (!res.ok) return;
          if (tornDown) {
            assets.release(res.value).unwrap();
            return;
          }
          loadedRibbonMat = res.value;
          activeRibbonMat = res.value;
          lastAppliedChargeMix = -1;
          if (world.hasComponent(ribbonEntity, MeshRenderer)) {
            world.set(ribbonEntity, MeshRenderer, { materials: [activeRibbonMat] }).unwrap();
          }
        })
        .catch(() => undefined);

      void assets
        .load(KIT_MATERIAL_GUIDS.sparkParticle, 'material')
        .then((res) => {
          if (!res.ok) return;
          if (tornDown) {
            assets.release(res.value).unwrap();
            return;
          }
          loadedSparkMat = res.value;
          activeSparkMat = res.value;
          if (world.hasComponent(sparkEntity, MeshRenderer)) {
            world.set(sparkEntity, MeshRenderer, { materials: [activeSparkMat] }).unwrap();
          }
        })
        .catch(() => undefined);

      // Preallocated scratch buffers & update patches (strictly zero per-frame heap allocations).
      const camRight: [number, number, number] = [1, 0, 0];
      const camUp: [number, number, number] = [0, 1, 0];

      const ribbonSubmesh = {
        indexOffset: 0,
        indexCount: 3,
        vertexCount: ribbonTrail.maxVertices,
        topology: 'triangle-list' as const,
        materialSlot: 0,
      };
      const ribbonSubmeshes = [ribbonSubmesh];
      const ribbonMeshPatch = {
        vertices: ribbonTrail.vertices,
        aabb: ribbonTrail.aabb,
        submeshes: ribbonSubmeshes,
      };
      const ribbonMatValuesPatch = { chargeMix: 0 };
      const ribbonMatPatch = { values: ribbonMatValuesPatch };

      const sparkSubmesh = {
        indexOffset: 0,
        indexCount: 6,
        vertexCount: sparkPool.maxVertices,
        topology: 'triangle-list' as const,
        materialSlot: 0,
      };
      const sparkSubmeshes = [sparkSubmesh];
      const sparkMeshPatch = {
        vertices: sparkPool.vertices,
        aabb: sparkPool.aabb,
        submeshes: sparkSubmeshes,
      };

      const dispatchAudioEvent = (event: PlayerAudioEvent): void => {
        if (hostAudioListener !== undefined) {
          hostAudioListener(event);
        }
        if (webAudioEnabled) {
          webAudioSynth.play(event);
        }
      };

      const syncGpuVisuals = (): void => {
        const ribbonSnap = ribbonTrail.getMeshSnapshot();
        if (ribbonSnap.visible) {
          ribbonSubmesh.indexCount = Math.max(3, ribbonSnap.activeIndexCount);
          assets.update(ribbonMeshHandle, ribbonMeshPatch);
          if (!ribbonEntityVisible) {
            setEntityVisibility(world, ribbonEntity, true);
            ribbonEntityVisible = true;
          }
          const charge = ribbonSnap.chargeFactor;
          if (Math.abs(charge - lastAppliedChargeMix) > 1e-3) {
            ribbonMatValuesPatch.chargeMix = charge;
            assets.update(activeRibbonMat, ribbonMatPatch);
            lastAppliedChargeMix = charge;
          }
        } else if (ribbonEntityVisible) {
          setEntityVisibility(world, ribbonEntity, false);
          ribbonEntityVisible = false;
        }

        const sparkSnap = sparkPool.getMeshSnapshot();
        if (sparkSnap.visible) {
          sparkSubmesh.indexCount = Math.max(6, sparkSnap.activeIndexCount);
          assets.update(sparkMeshHandle, sparkMeshPatch);
          if (!sparkEntityVisible) {
            setEntityVisibility(world, sparkEntity, true);
            sparkEntityVisible = true;
          }
        } else if (sparkEntityVisible) {
          setEntityVisibility(world, sparkEntity, false);
          sparkEntityVisible = false;
        }
      };

      const service: SoulsPlayerVfxService = {
        beginSlash(charged = false): void {
          ribbonTrail.beginSlash(charged);
        },
        endSlash(): void {
          ribbonTrail.endSlash();
        },
        pushRibbonSample(bladeBase: Vec3, bladeTip: Vec3, charged?: boolean): void {
          ribbonTrail.pushSample(bladeBase, bladeTip, charged);
        },
        pushRibbonSampleXYZ(
          bx: number,
          by: number,
          bz: number,
          tx: number,
          ty: number,
          tz: number,
          charged?: boolean,
        ): void {
          ribbonTrail.pushSampleXYZ(bx, by, bz, tx, ty, tz, charged);
        },
        emitVfxEvent(event: PlayerVfxEvent): number {
          totalVfxEvents += 1;
          return sparkPool.emit(event);
        },
        emitVfxEvents(events: readonly PlayerVfxEvent[]): number {
          let spawned = 0;
          for (let i = 0; i < events.length; i += 1) {
            totalVfxEvents += 1;
            spawned += sparkPool.emit(events[i]!);
          }
          return spawned;
        },
        emitVfxBurst(
          kind: PlayerVfxEventKind,
          x: number,
          y: number,
          z: number,
          nx: number,
          ny: number,
          nz: number,
          intensity = 1,
        ): number {
          totalVfxEvents += 1;
          return sparkPool.emitBurst(kind, x, y, z, nx, ny, nz, intensity);
        },
        enqueueAudioEvent(event: PlayerAudioEvent): boolean {
          totalAudioEvents += 1;
          return audioQueue.enqueue(event);
        },
        enqueueAudioEvents(events: readonly PlayerAudioEvent[]): number {
          let accepted = 0;
          for (let i = 0; i < events.length; i += 1) {
            totalAudioEvents += 1;
            if (audioQueue.enqueue(events[i]!)) accepted += 1;
          }
          return accepted;
        },
        drainAudioEvents(consumer: (event: PlayerAudioEvent) => void): number {
          return audioQueue.drain(consumer);
        },
        setAudioListener(listener: ((event: PlayerAudioEvent) => void) | undefined): void {
          hostAudioListener = listener;
        },
        setWebAudioEnabled(enabled: boolean): void {
          webAudioEnabled = Boolean(enabled);
          webAudioSynth.setMuted(!webAudioEnabled);
        },
        unlockWebAudio(): boolean {
          return webAudioEnabled ? webAudioSynth.unlock() : false;
        },
        step(dtSec: number, right?: Vec3, up?: Vec3): void {
          ribbonTrail.step(dtSec);
          sparkPool.step(dtSec, right ?? camRight, up ?? camUp);
          syncGpuVisuals();
          if (audioQueue.size() > 0 && (hostAudioListener !== undefined || webAudioEnabled)) {
            audioQueue.drain(dispatchAudioEvent);
          }
        },
        clear(): void {
          ribbonTrail.clear();
          sparkPool.clear();
          audioQueue.clear();
          syncGpuVisuals();
        },
        getRibbonTrail: () => ribbonTrail,
        getSparkPool: () => sparkPool,
        getAudioQueue: () => audioQueue,
        getState(): SoulsPlayerVfxState {
          const ribbonSnap = ribbonTrail.getMeshSnapshot();
          return {
            ribbonVisible: ribbonSnap.visible,
            ribbonSampleCount: ribbonSnap.activeSampleCount,
            ribbonChargeFactor: ribbonSnap.chargeFactor,
            sparksVisible: sparkPool.isVisible(),
            activeParticleCount: sparkPool.getActiveCount(),
            maxParticles: sparkPool.getCapacity(),
            queuedAudioCount: audioQueue.size(),
            totalVfxEvents,
            totalAudioEvents,
            webAudioEnabled,
            webAudioAvailable: webAudioSynth.isAvailable(),
          };
        },
      };

      activeVfxService = service;
      (globalThis as Record<symbol, unknown>)[SOULS_PLAYER_VFX_GLOBAL_SYMBOL] = service;
      yield () => {
        if (activeVfxService === service) {
          activeVfxService = undefined;
        }
        if ((globalThis as Record<symbol, unknown>)[SOULS_PLAYER_VFX_GLOBAL_SYMBOL] === service) {
          delete (globalThis as Record<symbol, unknown>)[SOULS_PLAYER_VFX_GLOBAL_SYMBOL];
        }
      };

      world.insertResource(SoulsPlayerVfxServiceResource, service);
      yield () => {
        if (world.hasResource(SoulsPlayerVfxServiceResource)) {
          world.removeResource(SoulsPlayerVfxServiceResource);
        }
      };

      yield ctx.provide(SOULS_PLAYER_VFX_SERVICE_KEY, service);

      const vfxUpdateSystem = defineSystem({
        name: 'souls-greatsword-player/vfx-update',
        before: [PropagateTransforms],
        queries: [{ read: [Camera, Transform] }],
        fn: (world, [cameras]) => {
          const dt = world.hasResource(Time) ? world.getResource(Time).delta : 1 / 60;

          // Resolve active display camera orientation into preallocated scratch basis.
          let foundCamera = false;
          cameras.forEach((row) => {
            if (foundCamera) return;
            const tx = row.get(Transform);
            extractCameraBasisFromQuat(tx.quat, camRight, camUp);
            foundCamera = true;
          });

          service.step(dt, camRight, camUp);
        },
      });

      world.addSystem(Update, vfxUpdateSystem).unwrap();
      yield () => {
        world.removeSystem(Update, vfxUpdateSystem).unwrap();
      };
    }, 'souls-greatsword-player/vfx-runtime');
  },
};
