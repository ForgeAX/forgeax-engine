import { World } from '@forgeax/engine-ecs';
import { PostProcessParams } from '@forgeax/engine-render';
import { describe, expect, it } from 'vitest';

function collectPostProcessParams(world: World): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  const q = world.query({ read: [PostProcessParams] });
  if (q.ok) {
    q.value.forEach((row) => {
      const p = row.get(PostProcessParams);
      if (p.shader.length > 0) out.set(p.shader, new Uint8Array(p.data));
    });
  }
  return out;
}

describe('PostProcessParams World collection', () => {
  it('returns empty map when no PostProcessParams exists', () => {
    expect(collectPostProcessParams(new World()).size).toBe(0);
  });

  it('collects multiple independent shaders and uses last-one-wins on duplicate shader ids', () => {
    const world = new World();
    world
      .spawn({
        component: PostProcessParams,
        data: { shader: 'forgeax::tonemap', data: new Uint8Array([1, 2]) },
      })
      .unwrap();
    world
      .spawn({
        component: PostProcessParams,
        data: { shader: 'mypkg::vignette', data: new Uint8Array([30, 40]) },
      })
      .unwrap();
    world
      .spawn({
        component: PostProcessParams,
        data: { shader: 'forgeax::tonemap', data: new Uint8Array([3, 4, 5]) },
      })
      .unwrap();
    const collected = collectPostProcessParams(world);
    expect(collected.size).toBe(2);
    expect([...(collected.get('forgeax::tonemap') ?? [])]).toEqual([3, 4, 5]);
    expect([...(collected.get('mypkg::vignette') ?? [])]).toEqual([30, 40]);
  });
});
