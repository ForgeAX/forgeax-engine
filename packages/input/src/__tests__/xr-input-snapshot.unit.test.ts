import { describe, expect, it } from 'vitest';
import {
  createEmptyInputBackendSample,
  createInputSnapshot,
  snapshotFromSample,
} from '../input-snapshot';

describe('InputSnapshot.xr device cluster', () => {
  it('returns frozen neutral defaults when no XR session is connected', () => {
    const snap = createInputSnapshot();
    expect(snap.xr.connected).toBe(false);
    expect(snap.xr.head.valid).toBe(false);
    expect(snap.xr.head.position).toEqual([0, 0, 0]);
    expect(snap.xr.head.quaternion).toEqual([0, 0, 0, 1]);
    expect(snap.xr.controller('left').connected).toBe(false);
    expect(snap.xr.controller('right').trigger).toBe(0);
    expect(snap.xr.hand('left').tracked).toBe(false);
    expect(snap.xr.hand('right').pinchStrength).toBe(0);
  });

  it('freezes connected 6DoF head, controller, and hand tracking samples per frame', () => {
    const base = createEmptyInputBackendSample();
    const snap = snapshotFromSample({
      ...base,
      focused: true,
      xr: {
        connected: true,
        head: { valid: true, position: [0.1, 1.65, -0.2], quaternion: [0, 0, 0, 1] },
        controllers: {
          right: {
            connected: true,
            grip: { valid: true, position: [0.25, 1.2, -0.35], quaternion: [0, 0, 0, 1] },
            aim: { valid: true, position: [0.25, 1.2, -0.4], quaternion: [0, 0, 0, 1] },
            trigger: 0.85,
            squeeze: 0.4,
            thumbstick: [0.5, -0.25],
            buttonsPressed: 0b01,
            buttonsTouched: 0b11,
          },
        },
        hands: {
          left: {
            tracked: true,
            pinchStrength: 0.92,
            pinchPosition: [-0.2, 1.3, -0.3],
          },
        },
      },
    });

    expect(snap.xr.connected).toBe(true);
    expect(snap.xr.head.position).toEqual([0.1, 1.65, -0.2]);
    expect(snap.xr.controller('right').connected).toBe(true);
    expect(snap.xr.controller('right').trigger).toBeCloseTo(0.85, 5);
    expect(snap.xr.controller('right').thumbstick).toEqual([0.5, -0.25]);
    expect(snap.xr.controller('left').connected).toBe(false);
    expect(snap.xr.hand('left').tracked).toBe(true);
    expect(snap.xr.hand('left').pinchStrength).toBeCloseTo(0.92, 5);
    expect(snap.xr.hand('right').tracked).toBe(false);
    expect(Object.isFrozen(snap.xr)).toBe(true);
  });
});
