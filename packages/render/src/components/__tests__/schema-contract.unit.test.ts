import { describe, expect, it } from 'vitest';
import {
  ANTIALIAS_FXAA,
  ANTIALIAS_INHERIT,
  ANTIALIAS_MSAA,
  ANTIALIAS_MSAA_FXAA,
  ANTIALIAS_NONE,
  ANTIALIAS_SMAA,
  ANTIALIAS_TAA,
  ANTIALIAS_TSR,
  Atmosphere,
  Camera,
  DirectionalLight,
  Fog,
  MeshFilter,
} from '../index';

describe('canonical render schema owners', () => {
  it('keeps mesh, light, and camera facts on their component owners', () => {
    expect(MeshFilter.fields.assetHandle.type).toBe('asset<mesh>');
    expect(DirectionalLight.fields.direction.type).toBe('array<f32, 3>');
    expect(DirectionalLight.fields.shadowFilter.type).toBe('enum');
    expect(DirectionalLight.fields.shadowFilter.default).toBe(255);
    expect(DirectionalLight.fields.shadowFilter.labels).toEqual({
      pcf1: 1,
      pcf3: 2,
      pcf5: 3,
      pcssMedium: 4,
      pcssHigh: 5,
      pcfVogel: 6,
      pcfSoft: 7,
      pcfMobile3: 8,
      auto: 255,
    });
    expect(DirectionalLight.fields.shadowAngularRadius.default).toBeCloseTo(0.00465, 8);
    expect(DirectionalLight.fields.maxPenumbraTexels.default).toBe(32);
    expect('pcfKernelSize' in DirectionalLight.fields).toBe(false);
    expect(Camera.fields.projection.default).toBe(0);
    expect(Camera.fields.antialias.default).toBe(ANTIALIAS_INHERIT);
    expect(Camera.fields.historyVersion.default).toBe(0);
    // UE 5.9 EAntiAliasingMethod 1:1 alignment (+ ForgeAX inherit & MSAA_FXAA extensions)
    expect(ANTIALIAS_INHERIT).toBe(-1);
    expect(ANTIALIAS_NONE).toBe(0);
    expect(ANTIALIAS_FXAA).toBe(1);
    expect(ANTIALIAS_TAA).toBe(2);
    expect(ANTIALIAS_MSAA).toBe(3);
    expect(ANTIALIAS_TSR).toBe(4);
    expect(ANTIALIAS_SMAA).toBe(5);
    expect(ANTIALIAS_MSAA_FXAA).toBe(6);
    expect(Atmosphere.fields.planetRadius.type).toBe('f32');
    expect(Fog.fields.density.type).toBe('f32');
  });
});
