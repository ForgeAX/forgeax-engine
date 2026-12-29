import { AssetError, err, ok, srgbToLinear } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { defineComponent } from '../component';
import { World } from '../world';

const TestRenderer = defineComponent('TestRenderer', {
  materials: { type: 'array<asset<material>>', default: [] },
});

describe('asset binding diagnostics & srgbToLinear explicit-alpha overload', () => {
  it('reports exact slot index and received value for invalid array<asset<kind>> entries', () => {
    const checkHandle = (handle: number) =>
      handle === 1
        ? ok(undefined)
        : err(new AssetError({ code: 'asset-reference-invalid', expected: 'a live reference' }));
    const assets = {
      identity: 'test-owner',
      attach: () => ok(undefined),
      read: () => ok({} as never),
      validate: checkHandle,
      retain: checkHandle,
      release: () => ok(undefined),
    };
    const world = new World({ assets });
    world.components.register(TestRenderer).unwrap();

    const undefRes = world.spawn({
      component: TestRenderer,
      data: { materials: [1 as never, undefined as never] },
    });
    expect(undefRes.ok).toBe(false);
    if (!undefRes.ok && undefRes.error instanceof AssetError) {
      expect(undefRes.error.code).toBe('asset-reference-invalid');
      expect(undefRes.error.expected).toContain('TestRenderer.materials[1]');
      expect(undefRes.error.expected).toContain('received undefined');
    } else {
      throw new Error('expected AssetError for undefined material slot');
    }

    const deadRes = world.spawn({
      component: TestRenderer,
      data: { materials: [1 as never, 999 as never] },
    });
    expect(deadRes.ok).toBe(false);
    if (!deadRes.ok && deadRes.error instanceof AssetError) {
      expect(deadRes.error.code).toBe('asset-reference-invalid');
      expect(deadRes.error.expected).toContain('TestRenderer.materials[1]');
      expect(deadRes.error.expected).toContain('handle=999');
    } else {
      throw new Error('expected AssetError for stale material handle');
    }
  });

  it('srgbToLinear(dynamicHex, alpha) always returns a 4-tuple linear RGBA', () => {
    const dynHex: string = '#ff8040';
    const rgba: [number, number, number, number] = srgbToLinear(dynHex, 0.75);
    expect(rgba).toHaveLength(4);
    expect(rgba[0]).toBeCloseTo(1, 4);
    expect(rgba[3]).toBe(0.75);
  });
});
