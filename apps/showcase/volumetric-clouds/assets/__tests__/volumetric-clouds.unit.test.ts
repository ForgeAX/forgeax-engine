import { describe, expect, it } from 'vitest';
import pack from '../clouds.pack.ts';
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

describe('Volume material inputs', () => {
  it('uses one interface for two cooked shadow paths and six GPU texture bindings', async () => {
    const built = (await pack.build({
      packageId: pack.packageId, readByGuid: async () => { throw new Error('unexpected read'); },
    })).unwrap();
    const ray = built['material/hero-clouds'];
    const beer = built['material/hero-clouds-beer'];
    if (ray?.kind !== 'cloud-material' || beer?.kind !== 'cloud-material') throw new Error('Missing Volume materials');
    const { settings, ...program } = ray.source as import('@forgeax/engine/render/authoring').CloudMaterialSource;
    expect(settings?.raymarchShadow).toBe(true);
    expect(beer.source).toEqual({ ...program, settings: { ...settings, raymarchShadow: false } });
    expect(Object.values(built).filter(output => output.kind === 'gpu-texture')).toHaveLength(6);
    for (const preset of SKY_PRESETS) {
      const instance = built[`instance/${preset.instanceKey}`];
      if (instance?.kind !== 'cloud-material-instance') throw new Error('Missing Volume instance');
      expect(instance.source).toMatchObject({
        material: CLOUD_GUIDS.material,
        overrides: { wind: preset.windVelocity, coverageBias: preset.layer.coverageBias },
      });
    }
  });
});
