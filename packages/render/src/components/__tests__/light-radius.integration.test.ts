import { createWorldContext, World } from '@forgeax/engine-ecs';
import { validateDirectionalLightData } from '@forgeax/engine-render-kernel';
import { describe, expect, it } from 'vitest';
import { renderComponentsPlugin } from '../../plugin';
import { DirectionalLight, DirectionalShadowFilterValue } from '../index';

function adjacentFloat32(value: number, direction: -1 | 1): number {
  const floats = new Float32Array([value]);
  const bits = new Uint32Array(floats.buffer);
  bits[0] = (bits[0] ?? 0) + direction;
  return floats[0] ?? NaN;
}

describe('PCSS source angle storage boundary', () => {
  const maxDegrees = (2 * 0.05 * 180) / Math.PI;
  for (const shadowFilter of [
    DirectionalShadowFilterValue.pcssMedium,
    DirectionalShadowFilterValue.pcssHigh,
  ]) {
    it(`accepts authored sourceAngle endpoints after World spawn and set (${shadowFilter})`, async () => {
      const world = new World();
      const context = await createWorldContext(world, [renderComponentsPlugin()]);
      try {
        for (const sourceAngle of [0, 0.5357, maxDegrees]) {
          const data = {
            castShadow: true,
            direction: [0, -1, 0],
            shadowFilter,
            sourceAngle,
          };
          expect(validateDirectionalLightData(data).ok).toBe(true);
          const entity = world.spawn({ component: DirectionalLight, data }).unwrap();
          const stored = world.get(entity, DirectionalLight).unwrap();
          expect(stored.sourceAngle).toBe(Math.fround(sourceAngle));
          expect(validateDirectionalLightData(stored).ok).toBe(true);
          world.set(entity, DirectionalLight, { sourceAngle: 2.0 }).unwrap();
          world.set(entity, DirectionalLight, { sourceAngle }).unwrap();
          expect(
            validateDirectionalLightData(world.get(entity, DirectionalLight).unwrap()).ok,
          ).toBe(true);
        }
      } finally {
        await context.fiber.dispose();
      }
    });
  }

  it.each([
    adjacentFloat32(maxDegrees, 1),
    -0.01,
    -1,
    NaN,
    Infinity,
    -Infinity,
  ])('rejects a sourceAngle outside [0, maxDegrees]: %s', (sourceAngle) => {
    const result = validateDirectionalLightData({
      castShadow: true,
      direction: [0, -1, 0],
      shadowFilter: DirectionalShadowFilterValue.pcssHigh,
      sourceAngle,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('shadow-invalid-config');
  });
});
