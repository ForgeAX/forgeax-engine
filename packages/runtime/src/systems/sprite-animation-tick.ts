import { type EntityHandle, Time, type World } from '@forgeax/engine-ecs';
import {
  SpriteAnimation,
  SpriteRegionOverride,
  spritePlaybackModeFromU32,
} from '@forgeax/engine-render/authoring';
import { err, ok, type Result } from '@forgeax/engine-types';
import { SpriteAnimationInvalidError } from '../errors/sprite-animation';

/** Advance every `SpriteAnimation` entity and write its current UV slice to `SpriteRegionOverride`. */
export function spriteAnimationTickSystem(world: World): Result<void, SpriteAnimationInvalidError> {
  const dt = world.getResource(Time).delta;
  // Two-pass so auto-adding `SpriteRegionOverride` cannot cause a single entity to tick twice.
  const entities = collectAnimEntities(world);

  let firstError: SpriteAnimationInvalidError | null = null;
  for (const entity of entities) {
    const entryError = tickEntity(world, entity, dt);
    if (entryError !== null && firstError === null) firstError = entryError;
  }
  return firstError !== null ? err(firstError) : ok(undefined);
}

function collectAnimEntities(world: World): EntityHandle[] {
  const queryResult = world.query({ with: [SpriteAnimation] });
  if (!queryResult.ok) return [];
  const entities: EntityHandle[] = [];
  for (const span of queryResult.value.spans().unwrap()) {
    for (let i = 0; i < span.length; i++) entities.push(span.entities[i] as EntityHandle);
  }
  return entities;
}

function tickEntity(
  world: World,
  entity: EntityHandle,
  dt: number,
): SpriteAnimationInvalidError | null {
  const snapRes = world.get(entity, SpriteAnimation);
  if (!snapRes.ok) return null;
  const { frameCount, frameDuration, regions, currentFrame, accumDt, playbackMode } = snapRes.value;

  if (regions.length !== frameCount * 4) {
    return new SpriteAnimationInvalidError({
      field: 'regions-length',
      regionsLength: regions.length,
      frameCount,
    });
  }
  if (!(frameDuration > 0)) {
    return new SpriteAnimationInvalidError({ field: 'frame-duration', frameDuration });
  }

  let nextFrame = currentFrame;
  let nextAccum = accumDt + dt;
  const playback = spritePlaybackModeFromU32(playbackMode);
  while (nextAccum >= frameDuration) {
    nextAccum -= frameDuration;
    if (playback === 'loop') {
      nextFrame = (nextFrame + 1) % frameCount;
    } else if (nextFrame < frameCount - 1) {
      nextFrame += 1;
    }
  }

  if (!world.set(entity, SpriteAnimation, { currentFrame: nextFrame, accumDt: nextAccum }).ok) {
    return null;
  }

  const base = nextFrame * 4;
  const region = new Float32Array([
    regions[base] ?? 0,
    regions[base + 1] ?? 0,
    regions[base + 2] ?? 0,
    regions[base + 3] ?? 0,
  ]);
  const added = world.addComponent(entity, { component: SpriteRegionOverride, data: { region } });
  if (!added.ok && added.error.code === 'component-already-present') {
    world.set(entity, SpriteRegionOverride, { region });
  }
  return null;
}
