import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { ChildOf, Transform } from '@forgeax/engine-scene';
import type { AnimationClip } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import { AnimationPlayer } from '../animation-player';
import { AnimationTargetId, bindAnimationTargets } from '../animation-target';
import { advanceAnimationPlayer } from '../systems/advance-animation-player';
import { deriveAnimationTargetId } from '../target-id';
import { drainAnimationEvents } from '../timeline';

interface RecordedWrite {
  readonly via: 'set' | 'setArrayRange';
  readonly entity: unknown;
  readonly component: unknown;
  readonly fields: readonly string[];
  readonly offset?: number;
  readonly length?: number;
}

function fixture(values = [0.1, 0.2, 0.3]) {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const targetId = deriveAnimationTargetId(['Root', 'Joint']);
  const clip: AnimationClip = {
    kind: 'animation-clip',
    duration: 1,
    events: [{ time: 0.5, targetId, action: { kind: 'method', name: 'cue', args: [] } }],
    channels: [
      {
        targetId,
        property: 'translation',
        sampler: {
          input: new Float32Array([0, 1]),
          output: new Float32Array([...values, ...values]),
          interpolation: 'LINEAR',
        },
      },
    ],
  };
  const handle = assets.create(clip).unwrap();
  const player = world
    .spawn({
      component: AnimationPlayer,
      data: {
        clips: [handle],
        times: [0],
        speeds: [1],
        weights: [1],
        looping: false,
      },
    })
    .unwrap();
  const target = world
    .spawn(
      { component: Transform, data: {} },
      { component: AnimationTargetId, data: { value: targetId } },
      { component: ChildOf, data: { parent: player } },
    )
    .unwrap();
  bindAnimationTargets(world, player, [target]).unwrap();
  const recorded: RecordedWrite[] = [];
  const origSet = World.prototype.set;
  const origSetArrayRange = World.prototype.setArrayRange;
  const setWrites = vi.spyOn(world, 'set').mockImplementation((entity, component, value, mark) => {
    recorded.push({
      via: 'set',
      entity,
      component,
      fields: Object.keys(value as Record<string, unknown>),
    });
    return origSet.call(world, entity, component, value, mark);
  });
  const rangeWrites = vi
    .spyOn(world, 'setArrayRange')
    .mockImplementation((entity, component, fieldName, offset, vals) => {
      recorded.push({
        via: 'setArrayRange',
        entity,
        component,
        fields: [fieldName],
        offset,
        length: vals.length,
      });
      return origSetArrayRange.call(world, entity, component, fieldName, offset, vals);
    });
  const clearWrites = () => {
    recorded.length = 0;
    setWrites.mockClear();
    rangeWrites.mockClear();
  };
  const writesFor = (entity: unknown, component: unknown) =>
    recorded.filter((entry) => entry.entity === entity && entry.component === component);
  const fieldsFor = (entity: unknown, component: unknown) =>
    writesFor(entity, component).flatMap((entry) => entry.fields);
  const targetWrites = () => writesFor(target, Transform);
  const targetFields = () => fieldsFor(target, Transform);
  const playerWrites = () => writesFor(player, AnimationPlayer);
  const expectWholeFieldWrites = (entries: readonly RecordedWrite[]) => {
    const sizes: Record<string, number> = { pos: 3, quat: 4, scale: 3 };
    for (const entry of entries) {
      if (entry.via !== 'setArrayRange' || entry.component !== Transform) continue;
      expect(entry.offset).toBe(0);
      expect(entry.length).toBe(sizes[entry.fields[0] ?? '']);
    }
  };
  return {
    assets,
    world,
    player,
    target,
    targetId,
    setWrites,
    rangeWrites,
    clearWrites,
    writesFor,
    fieldsFor,
    targetWrites,
    targetFields,
    playerWrites,
    expectWholeFieldWrites,
    clip,
    handle,
  };
}

describe('animation owns only changed f32 Transform submissions', () => {
  it('samples externally timed zero-speed players without resubmitting their unchanged clock', () => {
    const { world, player, target, clearWrites, playerWrites, targetWrites } = fixture();
    world.set(player, AnimationPlayer, { times: [0.25], speeds: [0] }).unwrap();
    const clocks = world.query({ changed: [AnimationPlayer] }).unwrap();
    Array.from(clocks);
    clearWrites();
    advanceAnimationPlayer(world, 0.5);
    expect(playerWrites()).toHaveLength(0);
    expect(Array.from(clocks)).toHaveLength(0);
    expect(world.get(player, AnimationPlayer).unwrap().times[0]).toBe(0.25);
    expect(Array.from(world.get(target, Transform).unwrap().pos)).toEqual(
      [0.1, 0.2, 0.3].map(Math.fround),
    );
    world.set(target, Transform, { pos: [8, 9, 10] }).unwrap();
    clearWrites();
    advanceAnimationPlayer(world, 0.5);
    expect(playerWrites()).toHaveLength(0);
    expect(targetWrites()).toHaveLength(1);
    expect(targetWrites()[0]?.fields).toEqual(['pos']);
    expect(Array.from(world.get(target, Transform).unwrap().pos)).toEqual(
      [0.1, 0.2, 0.3].map(Math.fround),
    );
    world.set(player, AnimationPlayer, { times: [1.25], looping: true }).unwrap();
    clearWrites();
    advanceAnimationPlayer(world, 0.5);
    expect(playerWrites()).toHaveLength(1);
    expect(playerWrites()[0]?.fields).toEqual(['times']);
    expect(world.get(player, AnimationPlayer).unwrap().times[0]).toBe(0.25);
  });

  it('keeps clocks and timeline events advancing while a constant pose publishes no repeated writes', () => {
    const {
      world,
      player,
      target,
      clearWrites,
      targetWrites,
      targetFields,
      playerWrites,
      expectWholeFieldWrites,
    } = fixture();
    advanceAnimationPlayer(world, 0.25);
    expect(targetWrites()).toHaveLength(1);
    expect(targetFields()).toEqual(['pos']);
    expectWholeFieldWrites(targetWrites());
    expect(playerWrites()).toHaveLength(1);
    expect(playerWrites()[0]?.fields).toEqual(['times']);
    const changes = world.query({ changed: [Transform] }).unwrap();
    Array.from(changes);
    clearWrites();
    advanceAnimationPlayer(world, 0.5);
    expect(targetWrites()).toHaveLength(0);
    expect(Array.from(changes)).toHaveLength(0);
    expect(playerWrites()).toHaveLength(1);
    expect(playerWrites()[0]?.fields).toEqual(['times']);
    expect(world.get(player, AnimationPlayer).unwrap().times[0]).toBe(0.75);
    expect(drainAnimationEvents(world, player)).toHaveLength(1);
    expect(Array.from(world.get(target, Transform).unwrap().pos)).toEqual(
      [0.1, 0.2, 0.3].map(Math.fround),
    );
  });

  it('compares current destination columns and restores external writes without touching unauthored fields', () => {
    const {
      world,
      player,
      target,
      clearWrites,
      targetWrites,
      targetFields,
      playerWrites,
      expectWholeFieldWrites,
    } = fixture();
    advanceAnimationPlayer(world, 0.25);
    world.set(player, AnimationPlayer, { paused: true }).unwrap();
    world.set(target, Transform, { pos: [9, 8, 7], scale: [2, 3, 4] }).unwrap();
    clearWrites();
    advanceAnimationPlayer(world, 0.5);
    expect(targetWrites()).toHaveLength(1);
    expect(targetFields()).toEqual(['pos']);
    expectWholeFieldWrites(targetWrites());
    expect(playerWrites()).toHaveLength(0);
    const pose = world.get(target, Transform).unwrap();
    expect(Array.from(pose.pos)).toEqual([0.1, 0.2, 0.3].map(Math.fround));
    expect(Array.from(pose.scale)).toEqual([2, 3, 4]);
    expect(world.get(player, AnimationPlayer).unwrap().times[0]).toBe(0.25);
  });

  it('suppresses unchanged blended results after destination f32 rounding', () => {
    const { assets, world, player, clip, handle, targetWrites, targetFields, clearWrites } =
      fixture();
    const second = assets
      .create({
        ...clip,
        channels: clip.channels.map((channel) => ({
          ...channel,
          sampler: {
            ...channel.sampler,
            output: new Float32Array([0.3, 0.4, 0.5, 0.3, 0.4, 0.5]),
          },
        })),
      })
      .unwrap();
    world
      .set(player, AnimationPlayer, {
        clips: [handle, second],
        times: [0, 0],
        speeds: [0, 0],
        weights: [1, 1],
      })
      .unwrap();
    clearWrites();
    advanceAnimationPlayer(world, 0);
    expect(targetWrites()).toHaveLength(1);
    expect(targetFields()).toEqual(['pos']);
    clearWrites();
    advanceAnimationPlayer(world, 0);
    expect(targetWrites()).toHaveLength(0);
  });

  it('preserves the signed zero destination', () => {
    const { world, target, clearWrites, targetWrites, targetFields } = fixture([0, 0, 0]);
    world.set(target, Transform, { pos: [-0, 0, 0] }).unwrap();
    clearWrites();
    advanceAnimationPlayer(world, 0.25);
    expect(targetWrites()).toHaveLength(1);
    expect(targetFields()).toEqual(['pos']);
    expect(Object.is(world.get(target, Transform).unwrap().pos[0], 0)).toBe(true);
    clearWrites();
    advanceAnimationPlayer(world, 0.25);
    expect(targetWrites()).toHaveLength(0);
  });

  it('retains explicit writes for non-finite samples instead of treating NaN as an unchanged pose', () => {
    const { world, target, targetWrites, targetFields, playerWrites, expectWholeFieldWrites } =
      fixture([NaN, 0, 0]);
    advanceAnimationPlayer(world, 0.25);
    advanceAnimationPlayer(world, 0.25);
    expect(targetWrites()).toHaveLength(2);
    expect(targetFields()).toEqual(['pos', 'pos']);
    expectWholeFieldWrites(targetWrites());
    expect(playerWrites()).toHaveLength(2);
    expect(playerWrites().every((entry) => entry.fields.join(',') === 'times')).toBe(true);
    expect(Number.isNaN(world.get(target, Transform).unwrap().pos[0])).toBe(true);
  });

  it('keeps unauthored channels when the active clip switches between translation and rotation', () => {
    const { assets, world, player, target, clip, handle, clearWrites, targetFields } = fixture();
    advanceAnimationPlayer(world, 0.25);
    const rotation = assets
      .create({
        ...clip,
        channels: clip.channels.map((channel) => ({
          ...channel,
          property: 'rotation' as const,
          sampler: {
            ...channel.sampler,
            output: new Float32Array([0, 1, 0, 0, 0, 1, 0, 0]),
          },
        })),
      })
      .unwrap();
    world.set(player, AnimationPlayer, { clips: [rotation] }).unwrap();
    clearWrites();
    advanceAnimationPlayer(world, 0.25);
    expect(targetFields()).toEqual(['quat']);
    expect([...world.get(target, Transform).unwrap().pos]).toEqual(
      [0.1, 0.2, 0.3].map(Math.fround),
    );
    expect([...world.get(target, Transform).unwrap().quat]).toEqual([0, 1, 0, 0]);
    world.set(player, AnimationPlayer, { clips: [handle] }).unwrap();
    world.set(target, Transform, { pos: [8, 9, 10] }).unwrap();
    clearWrites();
    advanceAnimationPlayer(world, 0.25);
    expect(targetFields()).toEqual(['pos']);
    const pose = world.get(target, Transform).unwrap();
    expect([...pose.pos]).toEqual([0.1, 0.2, 0.3].map(Math.fround));
    expect([...pose.quat]).toEqual([0, 1, 0, 0]);
  });

  it('isolates an outer pose submission from a nested animation evaluation', () => {
    const { assets, world, player, target, clip, handle, setWrites, rangeWrites } = fixture();
    const output = clip.channels[0]?.sampler.output;
    if (!(output instanceof Float32Array)) throw Error('expected numeric animation output');
    output.set([0, 0, 0, 10, 0, 0]);
    assets.update(handle, { channels: clip.channels }).unwrap();
    advanceAnimationPlayer(world, 0);
    const origSet = World.prototype.set;
    const origSetArrayRange = World.prototype.setArrayRange;
    let nested = false;
    setWrites.mockImplementation((...args) => {
      if (!nested && args[0] === target && args[1] === Transform) {
        nested = true;
        origSet.call(world, player, AnimationPlayer, { times: [0.75] });
        advanceAnimationPlayer(world, 0);
      }
      return origSet.apply(world, args);
    });
    rangeWrites.mockImplementation((...args) => {
      if (!nested && args[0] === target && args[1] === Transform) {
        nested = true;
        origSet.call(world, player, AnimationPlayer, { times: [0.75] });
        advanceAnimationPlayer(world, 0);
      }
      return origSetArrayRange.apply(world, args);
    });
    advanceAnimationPlayer(world, 0.25);
    expect(nested).toBe(true);
    expect([...world.get(target, Transform).unwrap().pos]).toEqual([2.5, 0, 0]);
    expect(world.get(player, AnimationPlayer).unwrap().times[0]).toBe(0.75);
  });

  it('tracks changed fields independently across translation, rotation, and scale channels', () => {
    const {
      assets,
      world,
      player,
      target,
      targetId,
      handle,
      clearWrites,
      targetWrites,
      targetFields,
      playerWrites,
      expectWholeFieldWrites,
    } = fixture();
    const multi = assets
      .create({
        kind: 'animation-clip',
        duration: 1,
        channels: [
          {
            targetId,
            property: 'translation',
            sampler: {
              input: new Float32Array([0, 1]),
              output: new Float32Array([0, 0, 0, 10, 0, 0]),
              interpolation: 'LINEAR',
            },
          },
          {
            targetId,
            property: 'rotation',
            sampler: {
              input: new Float32Array([0, 1]),
              output: new Float32Array([0, 1, 0, 0, 0, 1, 0, 0]),
              interpolation: 'LINEAR',
            },
          },
          {
            targetId,
            property: 'scale',
            sampler: {
              input: new Float32Array([0, 1]),
              output: new Float32Array([1, 1, 1, 3, 1, 1]),
              interpolation: 'LINEAR',
            },
          },
        ],
      })
      .unwrap();
    world.set(player, AnimationPlayer, { clips: [multi], times: [0] }).unwrap();
    expect(handle).not.toBe(multi);
    const changes = world.query({ changed: [Transform] }).unwrap();
    Array.from(changes);
    clearWrites();

    advanceAnimationPlayer(world, 0.25);
    expect(targetFields().sort()).toEqual(['pos', 'quat', 'scale']);
    expectWholeFieldWrites(targetWrites());
    expect(playerWrites()).toHaveLength(1);
    expect(playerWrites()[0]?.fields).toEqual(['times']);
    expect(Array.from(changes)).toHaveLength(1);

    clearWrites();
    advanceAnimationPlayer(world, 0.25);
    expect(targetFields().sort()).toEqual(['pos', 'scale']);
    expectWholeFieldWrites(targetWrites());
    const mid = world.get(target, Transform).unwrap();
    expect([...mid.pos]).toEqual([5, 0, 0]);
    expect([...mid.quat]).toEqual([0, 1, 0, 0]);
    expect([...mid.scale]).toEqual([2, 1, 1]);

    world.set(player, AnimationPlayer, { paused: true }).unwrap();
    world.set(target, Transform, { quat: [0, 0, 0, 1] }).unwrap();
    clearWrites();
    advanceAnimationPlayer(world, 0.25);
    expect(targetFields()).toEqual(['quat']);
    expectWholeFieldWrites(targetWrites());
    expect(playerWrites()).toHaveLength(0);
    expect([...world.get(target, Transform).unwrap().quat]).toEqual([0, 1, 0, 0]);

    Array.from(changes);
    clearWrites();
    advanceAnimationPlayer(world, 0.25);
    expect(targetWrites()).toHaveLength(0);
    expect(Array.from(changes)).toHaveLength(0);
  });

  it('handles NaN and signed zero per channel without writing unchanged sibling channels', () => {
    const { assets, world, player, target, targetId, clearWrites, targetWrites, targetFields } =
      fixture();
    const multi = assets
      .create({
        kind: 'animation-clip',
        duration: 1,
        channels: [
          {
            targetId,
            property: 'translation',
            sampler: {
              input: new Float32Array([0, 1]),
              output: new Float32Array([NaN, 0, 0, NaN, 0, 0]),
              interpolation: 'LINEAR',
            },
          },
          {
            targetId,
            property: 'rotation',
            sampler: {
              input: new Float32Array([0, 1]),
              output: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1]),
              interpolation: 'LINEAR',
            },
          },
          {
            targetId,
            property: 'scale',
            sampler: {
              input: new Float32Array([0, 1]),
              output: new Float32Array([1, 1, 1, 1, 1, 1]),
              interpolation: 'LINEAR',
            },
          },
        ],
      })
      .unwrap();
    world.set(player, AnimationPlayer, { clips: [multi], times: [0] }).unwrap();
    world
      .set(target, Transform, { pos: [0, 0, 0], quat: [-0, 0, 0, 1], scale: [1, 1, 1] })
      .unwrap();
    clearWrites();

    advanceAnimationPlayer(world, 0.25);
    expect(targetFields().sort()).toEqual(['pos', 'quat']);
    expect(Number.isNaN(world.get(target, Transform).unwrap().pos[0])).toBe(true);
    expect(Object.is(world.get(target, Transform).unwrap().quat[0], 0)).toBe(true);

    clearWrites();
    advanceAnimationPlayer(world, 0.25);
    expect(targetFields()).toEqual(['pos']);
    expect(targetWrites()).toHaveLength(1);
  });

  it('isolates a multi-channel outer pose submission from a nested animation evaluation', () => {
    const { assets, world, player, target, targetId, setWrites, rangeWrites } = fixture();
    const multi = assets
      .create({
        kind: 'animation-clip',
        duration: 1,
        channels: [
          {
            targetId,
            property: 'translation',
            sampler: {
              input: new Float32Array([0, 1]),
              output: new Float32Array([0, 0, 0, 10, 0, 0]),
              interpolation: 'LINEAR',
            },
          },
          {
            targetId,
            property: 'rotation',
            sampler: {
              input: new Float32Array([0, 1]),
              output: new Float32Array([0, 0, 0, 1, 0, 1, 0, 0]),
              interpolation: 'LINEAR',
            },
          },
          {
            targetId,
            property: 'scale',
            sampler: {
              input: new Float32Array([0, 1]),
              output: new Float32Array([1, 1, 1, 5, 1, 1]),
              interpolation: 'LINEAR',
            },
          },
        ],
      })
      .unwrap();
    world.set(player, AnimationPlayer, { clips: [multi], times: [0] }).unwrap();
    advanceAnimationPlayer(world, 0);
    const origSet = World.prototype.set;
    const origSetArrayRange = World.prototype.setArrayRange;
    let nested = false;
    setWrites.mockImplementation((...args) => {
      if (!nested && args[0] === target && args[1] === Transform) {
        nested = true;
        origSet.call(world, player, AnimationPlayer, { times: [0.75] });
        advanceAnimationPlayer(world, 0);
      }
      return origSet.apply(world, args);
    });
    rangeWrites.mockImplementation((...args) => {
      if (!nested && args[0] === target && args[1] === Transform) {
        nested = true;
        origSet.call(world, player, AnimationPlayer, { times: [0.75] });
        advanceAnimationPlayer(world, 0);
      }
      return origSetArrayRange.apply(world, args);
    });

    advanceAnimationPlayer(world, 0.25);
    expect(nested).toBe(true);
    const pose = world.get(target, Transform).unwrap();
    expect([...pose.pos]).toEqual([2.5, 0, 0]);
    expect(pose.quat[1]).toBeCloseTo(Math.sin(Math.PI / 8), 5);
    expect(pose.quat[3]).toBeCloseTo(Math.cos(Math.PI / 8), 5);
    expect([...pose.scale]).toEqual([2, 1, 1]);
    expect(world.get(player, AnimationPlayer).unwrap().times[0]).toBe(0.75);
  });

  it('writes player clocks cleanly when scratch capacity exceeds the active clip count', () => {
    const { world, player, handle, clearWrites, playerWrites } = fixture();
    world
      .set(player, AnimationPlayer, {
        clips: [handle, handle],
        times: [0, 0],
        speeds: [1, 1],
        weights: [0.5, 0.5],
      })
      .unwrap();
    advanceAnimationPlayer(world, 0.1);
    world
      .set(player, AnimationPlayer, {
        clips: [handle],
        times: [0],
        speeds: [1],
        weights: [1],
      })
      .unwrap();
    clearWrites();
    advanceAnimationPlayer(world, 0.25);
    expect(playerWrites()).toHaveLength(1);
    expect(playerWrites()[0]?.via).toBe('set');
    expect(playerWrites()[0]?.fields).toEqual(['times']);
    expect(world.get(player, AnimationPlayer).unwrap().times[0]).toBe(0.25);
  });
});
