// @ts-nocheck — remaining legacy assertions are migrated separately.
// biome-ignore-all lint/complexity/noUselessLoneBlockStatements: source test block isolation
import {
  ANTIALIAS_FXAA,
  ANTIALIAS_INHERIT,
  ANTIALIAS_MSAA,
  ANTIALIAS_MSAA_FXAA,
  ANTIALIAS_NONE,
  ANTIALIAS_SMAA,
  ANTIALIAS_TAA,
  ANTIALIAS_TEMPORAL_UPSCALER,
  Camera,
} from '@forgeax/engine-render';
import { afterEach, describe, expect, it, vi } from 'vitest';

function componentFieldType(component: { fields: Record<string, { type: string }> }, name: string) {
  return component.fields[name]?.type;
}
function componentFieldDefault(
  component: { fields: Record<string, { default?: unknown }> },
  name: string,
) {
  return component.fields[name]?.default;
}
afterEach(() => vi.restoreAllMocks());
{
  // --- from camera-antialias.test.ts ---

  describe('Camera antialias schema', () => {
    it('Camera schema includes antialias: f32 field', () => {
      expect(componentFieldType(Camera, 'antialias')).toBe('f32');
    });

    it('Camera defaults antialias to -1 (ANTIALIAS_INHERIT)', () => {
      expect(componentFieldDefault(Camera, 'antialias')).toBe(ANTIALIAS_INHERIT);
    });
  });

  describe('ANTIALIAS constants', () => {
    it('matches EAntiAliasingMethod codes', () => {
      expect(ANTIALIAS_INHERIT).toBe(-1);
      expect(ANTIALIAS_NONE).toBe(0);
      expect(ANTIALIAS_FXAA).toBe(1);
      expect(ANTIALIAS_TAA).toBe(2);
      expect(ANTIALIAS_MSAA).toBe(3);
      expect(ANTIALIAS_TEMPORAL_UPSCALER).toBe(4);
      expect(ANTIALIAS_SMAA).toBe(5);
      expect(ANTIALIAS_MSAA_FXAA).toBe(6);
    });
  });
}
