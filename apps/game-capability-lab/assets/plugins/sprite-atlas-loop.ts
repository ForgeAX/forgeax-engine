import { defineSystem, Time, Update, type EntityHandle, type World } from '@forgeax/engine-ecs';
import type { AssetHandle } from '@forgeax/engine-types';
import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import { AssetGuid } from '@forgeax/engine-pack/guid';

/** GUID emitted by the atlas PNG sidecar. */
export const GAME_DEFAULT_SPRITE_ATLAS_GUID = '0e8657b1-c0ab-4940-a4f6-27fcd976823c';

/** Four UV sub-regions [u0, v0, uWidth, vHeight] stepped onto an ordinary 3D quad mesh. */
export const GAME_DEFAULT_SPRITE_ATLAS_REGIONS = new Float32Array([
  0, 0, 0.5, 0.5,
  0.5, 0, 0.5, 0.5,
  0, 0.5, 0.5, 0.5,
  0.5, 0.5, 0.5, 0.5,
]);

const FRAME_COUNT = 4;
const FRAME_DURATION = 0.12;

export type SpriteAtlasSnapshot = {
  readonly available: boolean;
  readonly active: boolean;
  readonly frame: number;
  readonly frameCount: number;
  readonly frameDuration: number;
  readonly trackedEntities: number;
  readonly animatedShots: number;
  readonly animatedHits: number;
  readonly swaps: number;
  readonly guid: string | null;
  readonly name: string | null;
  readonly kind: 'texture' | null;
  readonly width: number;
  readonly height: number;
  readonly format: string | null;
  readonly colorSpace: string | null;
  readonly errorCode: string | null;
};

export type SpriteAtlasLoop = {
  dispose(): void;
  readonly available: true;
  readonly meshHandle: AssetHandle<'mesh'>;
  readonly spriteMaterialHandle: AssetHandle<'material'>;
  readonly spriteLitMaterialHandle: AssetHandle<'material'>;
  readonly frameCount: number;
  readonly frameDuration: number;
  readonly regions: Float32Array;
  readonly snapshot: () => SpriteAtlasSnapshot;
  readonly toggle: () => boolean;
  readonly recordHit: (entity: EntityHandle) => boolean;
  readonly reset: () => void;
  readonly track: (entity: EntityHandle) => void;
  readonly untrack: (entity: EntityHandle) => void;
  readonly active: boolean;
};

function unavailable(errorCode: string | null = null): SpriteAtlasSnapshot {
  return {
    available: false,
    active: false,
    frame: 0,
    frameCount: FRAME_COUNT,
    frameDuration: FRAME_DURATION,
    trackedEntities: 0,
    animatedShots: 0,
    animatedHits: 0,
    swaps: 0,
    guid: null,
    name: null,
    kind: null,
    width: 0,
    height: 0,
    format: null,
    colorSpace: null,
    errorCode,
  };
}

function cloneWithTexture(
  assets: AssetRegistry,
  source: AssetHandle<'material'>,
  texture: AssetHandle<'texture'>,
): AssetHandle<'material'> | undefined {
  const copied = assets.copy(source);
  if (!copied.ok) return undefined;
  const updated = assets.update(copied.value, { values: { baseColorTexture: texture } });
  if (updated.ok) return copied.value;
  assets.release(copied.value).unwrap();
  return undefined;
}

function frameUvs(frame: number): Float32Array {
  const base = (frame % FRAME_COUNT) * 4;
  const u0 = GAME_DEFAULT_SPRITE_ATLAS_REGIONS[base] ?? 0;
  const v0 = GAME_DEFAULT_SPRITE_ATLAS_REGIONS[base + 1] ?? 0;
  const u1 = u0 + (GAME_DEFAULT_SPRITE_ATLAS_REGIONS[base + 2] ?? 0.5);
  const v1 = v0 + (GAME_DEFAULT_SPRITE_ATLAS_REGIONS[base + 3] ?? 0.5);
  return new Float32Array([u0, v0, u1, v0, u1, v1, u0, v1]);
}

/**
 * Load the licensed atlas through the host Pack/GUID surface and drive a 4-frame
 * UV-animated ordinary 3D quad mesh without retired 2D sprite components (D46).
 */
export async function createSpriteAtlasLoop(
  world: World,
  assets: AssetRegistry | undefined,
  spriteMaterial: AssetHandle<'material'> | undefined,
  spriteLitMaterial: AssetHandle<'material'> | undefined,
): Promise<SpriteAtlasLoop | undefined> {
  if (assets === undefined || spriteMaterial === undefined || spriteLitMaterial === undefined) return undefined;
  const guid = AssetGuid.parse(GAME_DEFAULT_SPRITE_ATLAS_GUID);
  if (!guid.ok) {
    console.warn(`[game] atlas GUID invalid: ${guid.error.code}`);
    return undefined;
  }
  const loaded = await assets.load(guid.value, 'texture');
  if (!loaded.ok) {
    console.warn(`[game] atlas unavailable: ${loaded.error.code} — ${loaded.error.hint}`);
    return undefined;
  }
  const texture = loaded.value;
  const texturePayload = assets.read(texture).unwrap();
  const spriteMaterialHandle = cloneWithTexture(assets, spriteMaterial, texture);
  const spriteLitMaterialHandle = cloneWithTexture(assets, spriteLitMaterial, texture);
  if (spriteMaterialHandle === undefined || spriteLitMaterialHandle === undefined) {
    if (spriteMaterialHandle !== undefined) assets.release(spriteMaterialHandle).unwrap();
    if (spriteLitMaterialHandle !== undefined) assets.release(spriteLitMaterialHandle).unwrap();
    assets.release(texture).unwrap();
    console.warn('[game] atlas material clone failed; retaining the original projectile materials');
    return undefined;
  }
  const meshHandle = assets.create(createPrimitiveMesh('quad').unwrap()).unwrap();
  const prebuiltFrameUvs = Array.from({ length: FRAME_COUNT }, (_, index) => frameUvs(index));
  assets.writeRange(meshHandle, { attribute: 'uv', first: 0, values: prebuiltFrameUvs[0]! }).unwrap();

  let active = false;
  let swaps = 0;
  let errorCode: string | null = null;
  let elapsed = 0;
  let currentFrame = 0;
  const tracked = new Set<EntityHandle>();
  const hitEntities = new Set<EntityHandle>();
  let animatedShots = 0;
  let animatedHits = 0;
  const systemToken1 = defineSystem({
    name: 'game-default-atlas-uv-animation',
    queries: [],
    fn: () => {
      if (tracked.size === 0) return;
      const dt = world.getResource(Time).delta;
      elapsed += dt;
      const nextFrame = Math.floor(elapsed / FRAME_DURATION) % FRAME_COUNT;
      if (nextFrame !== currentFrame) {
        currentFrame = nextFrame;
        const written = assets.writeRange(meshHandle, {
          attribute: 'uv',
          first: 0,
          values: prebuiltFrameUvs[currentFrame]!,
        });
        if (!written.ok) errorCode = written.error.code;
      }
    },
  });
  world.addSystem(Update, systemToken1).unwrap();

  const snapshot = (): SpriteAtlasSnapshot => ({
    available: true,
    active,
    frame: tracked.size > 0 ? currentFrame : 0,
    frameCount: FRAME_COUNT,
    frameDuration: FRAME_DURATION,
    trackedEntities: tracked.size,
    animatedShots,
    animatedHits,
    swaps,
    guid: GAME_DEFAULT_SPRITE_ATLAS_GUID,
    name: assets.catalogEntry(GAME_DEFAULT_SPRITE_ATLAS_GUID)?.name ?? GAME_DEFAULT_SPRITE_ATLAS_GUID,
    kind: texturePayload.kind,
    width: texturePayload.shape.extent.width,
    height: texturePayload.shape.extent.height,
    format: texturePayload.format,
    colorSpace: texturePayload.colorSpace,
    errorCode,
  });

  return {
    dispose() {
      world.removeSystem(Update, systemToken1);
      assets.release(meshHandle).unwrap();
      assets.release(spriteMaterialHandle).unwrap();
      assets.release(spriteLitMaterialHandle).unwrap();
      assets.release(texture).unwrap();
    },
    available: true,
    meshHandle,
    spriteMaterialHandle,
    spriteLitMaterialHandle,
    frameCount: FRAME_COUNT,
    frameDuration: FRAME_DURATION,
    regions: new Float32Array(GAME_DEFAULT_SPRITE_ATLAS_REGIONS),
    snapshot,
    toggle: () => {
      active = !active;
      swaps += 1;
      return active;
    },
    recordHit: (entity) => {
      if (!tracked.has(entity) || hitEntities.has(entity)) return false;
      hitEntities.add(entity);
      animatedHits += 1;
      return true;
    },
    reset: () => {
      active = false;
      swaps = 0;
      errorCode = null;
      elapsed = 0;
      currentFrame = 0;
      tracked.clear();
      hitEntities.clear();
      animatedShots = 0;
      animatedHits = 0;
      assets.writeRange(meshHandle, { attribute: 'uv', first: 0, values: prebuiltFrameUvs[0]! });
    },
    track: (entity) => {
      if (tracked.has(entity)) return;
      tracked.add(entity);
      animatedShots += 1;
    },
    untrack: (entity) => { tracked.delete(entity); },
    get active() { return active; },
  };
}

export function spriteAtlasSnapshot(state: SpriteAtlasLoop | undefined): SpriteAtlasSnapshot {
  return state?.snapshot() ?? unavailable();
}

/** Keep the initial POD shape discoverable in hosts that cannot load Pack. */
export const EMPTY_SPRITE_ATLAS_SNAPSHOT = unavailable();
