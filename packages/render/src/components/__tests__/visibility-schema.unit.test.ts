import { World } from '@forgeax/engine-ecs';
import { ChildOf } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import {
  resolveVisibility,
  Visibility,
  VisibilityStateValue,
  visibilityStateFromU32,
} from '../visibility';

describe('M1 Visibility schema', () => {
  it('uses inherited as the default and decodes the closed three-state set', () => {
    const world = new World();
    const entity = world.spawn({ component: Visibility, data: {} }).unwrap();

    expect(world.get(entity, Visibility).unwrap().state).toBe(VisibilityStateValue.inherited);
    expect(Visibility.fields.state.labels).toEqual(VisibilityStateValue);
    expect(Object.isFrozen(Visibility.fields.state.labels)).toBe(true);
    expect(JSON.parse(JSON.stringify(Visibility.fields.state.labels))).toEqual(
      VisibilityStateValue,
    );
    expect(Visibility.fields.state.default).toBe(VisibilityStateValue.inherited);
    expect(visibilityStateFromU32(VisibilityStateValue.inherited)).toBe('inherited');
    expect(visibilityStateFromU32(VisibilityStateValue.hidden)).toBe('hidden');
    expect(visibilityStateFromU32(VisibilityStateValue.visible)).toBe('visible');
    expect(visibilityStateFromU32(3)).toBeUndefined();
  });

  it('supports real World.set and Query consumption without a cast', () => {
    const world = new World();
    const entity = world.spawn({ component: Visibility, data: {} }).unwrap();

    expect(world.set(entity, Visibility, { state: VisibilityStateValue.hidden }).ok).toBe(true);

    const query = world.query({ read: [Visibility] }).unwrap();
    let stateFromQuery: number | undefined;
    for (const row of query) stateFromQuery = row.get(Visibility).state;

    expect(stateFromQuery).toBe(VisibilityStateValue.hidden);
  });

  it('handles empty, visible-only, inherited-hidden, and override visibility snapshots lazily', () => {
    const emptyWorld = new World();
    const plain = emptyWorld.spawn().unwrap();
    const emptySnap = resolveVisibility(emptyWorld);
    expect(emptySnap.hasAnyIntent).toBe(false);
    expect(emptySnap.hasAnyHiddenIntent).toBe(false);
    expect(emptySnap.get(plain)).toBeUndefined();
    expect(emptySnap.effective(plain)).toBe('visible');
    expect(emptySnap.diagnostics).toEqual([]);

    const world = new World();
    const parent = world
      .spawn({ component: Visibility, data: { state: VisibilityStateValue.visible } })
      .unwrap();
    const child = world.spawn({ component: ChildOf, data: { parent } }).unwrap();
    const grand = world
      .spawn(
        { component: ChildOf, data: { parent: child } },
        { component: Visibility, data: { state: VisibilityStateValue.visible } },
      )
      .unwrap();

    const visibleOnly = resolveVisibility(world);
    expect(visibleOnly.hasAnyIntent).toBe(true);
    expect(visibleOnly.hasAnyHiddenIntent).toBe(false);
    expect(visibleOnly.effective(child)).toBe('visible');
    expect(visibleOnly.get(parent)).toEqual({
      intent: 'visible',
      effective: 'visible',
      source: 'self',
    });

    world.set(parent, Visibility, { state: VisibilityStateValue.hidden }).unwrap();
    const hiddenSnap = resolveVisibility(world);
    expect(hiddenSnap.hasAnyHiddenIntent).toBe(true);
    expect(hiddenSnap.effective(parent)).toBe('hidden');
    expect(hiddenSnap.effective(child)).toBe('hidden');
    expect(hiddenSnap.effective(grand)).toBe('visible');
    expect(hiddenSnap.get(grand)?.source).toBe('self');
  });
});
