import type { WaterBodySnapshot, WaterZoneGroundSnapshot } from '@forgeax/engine-water';
import { expect, it } from 'vitest';
import { isWaterInfoBodyGeometryAccepted, isWaterInfoGroundCurrent } from '../water-info-feature';

function bodyGeometryState(overrides: Record<string, unknown> = {}) {
  return {
    dirty: new Set(),
    outputs: { geometry: 'ready' },
    outputGenerations: { geometry: 4 },
    outputReceipts: { geometry: { outputGeneration: 4 } },
    ...overrides,
  } as unknown as Pick<
    WaterBodySnapshot,
    'dirty' | 'outputs' | 'outputGenerations' | 'outputReceipts'
  >;
}

it('defers a Zone while the participating Body geometry is dirty or not accepted', () => {
  expect(isWaterInfoBodyGeometryAccepted(bodyGeometryState({ dirty: new Set(['geometry']) }))).toBe(
    false,
  );
  expect(
    isWaterInfoBodyGeometryAccepted(bodyGeometryState({ outputs: { geometry: 'unsupported' } })),
  ).toBe(false);
  expect(isWaterInfoBodyGeometryAccepted(bodyGeometryState({ outputReceipts: {} }))).toBe(false);
  expect(
    isWaterInfoBodyGeometryAccepted(
      bodyGeometryState({ outputReceipts: { geometry: { outputGeneration: 3 } } }),
    ),
  ).toBe(false);
});

it('accepts only the current Body geometry receipt', () => {
  expect(isWaterInfoBodyGeometryAccepted(bodyGeometryState())).toBe(true);
});

it('accepts dirty Zone ground input from the matching Zone generation', () => {
  expect(isWaterInfoGroundCurrent(undefined, 7)).toBe(true);
  expect(
    isWaterInfoGroundCurrent({ dirty: false, zoneGeneration: 7 } as WaterZoneGroundSnapshot, 7),
  ).toBe(true);
  expect(
    isWaterInfoGroundCurrent({ dirty: true, zoneGeneration: 7 } as WaterZoneGroundSnapshot, 7),
  ).toBe(true);
  expect(
    isWaterInfoGroundCurrent({ dirty: false, zoneGeneration: 6 } as WaterZoneGroundSnapshot, 7),
  ).toBe(false);
});
