import { describe, expect, it } from 'vitest';
import {
  CAMERA_PRESETS,
  CLOUD_GUIDS,
  ROOT_GUIDS,
  SKY_PRESETS,
  sunDirectionFromAngles,
} from '../shared/presets.ts';

describe('Volumetric Clouds Showcase presets and GUIDs', () => {
  it('defines normalized downward sun directions and valid GUIDs for all sky presets', () => {
    for (const preset of SKY_PRESETS) {
      const dir = sunDirectionFromAngles(preset.sunElevationDeg, preset.sunAzimuthDeg);
      const len = Math.hypot(dir[0], dir[1], dir[2]);
      expect(len).toBeCloseTo(1, 5);
      expect(dir[1]).toBeLessThan(0);
      expect(CLOUD_GUIDS.instances[preset.instanceKey]).toMatch(/^[0-9a-f-]{36}$/);
    }
    expect(ROOT_GUIDS.build).toMatch(/^[0-9a-f-]{36}$/);
    expect(ROOT_GUIDS.engine).toMatch(/^[0-9a-f-]{36}$/);
    expect(ROOT_GUIDS.frontend).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('keeps all camera viewpoints finite and above the horizon', () => {
    for (const cam of CAMERA_PRESETS) {
      expect(cam.position.every(Number.isFinite)).toBe(true);
      expect(cam.position[1]).toBeGreaterThan(10);
      expect(cam.fovDeg).toBeGreaterThanOrEqual(40);
      expect(cam.fovDeg).toBeLessThanOrEqual(80);
    }
  });
});
