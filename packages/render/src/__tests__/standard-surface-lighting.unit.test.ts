// Restored from 9f09ae2490~1 & adapted to Wave E surface_v1 finish_surface(SurfaceInput, SurfaceData, SurfaceLighting)

import { buildStandardMaterial4BglWgsl } from '@forgeax/engine-render-kernel';
import { buildSurfaceV1PreambleWgsl } from '@forgeax/engine-shader';
import { expect, it } from 'vitest';

it('exposes SurfaceLighting (direct + indirect + occlusion) to custom surface_v1 finish_surface hooks alongside clustered lighting', () => {
  const preamble = buildSurfaceV1PreambleWgsl({ hair: true, eye: true, subsurface: true });
  expect(preamble).toContain('struct SurfaceLighting');
  expect(preamble).toContain('hairTangentWS');
  expect(preamble).toContain('iris');
  const built = buildStandardMaterial4BglWgsl({
    pass: 'forward',
    shadingModel: 'default-lit',
    surfaceModuleWgsl: `
      fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
        return default_surface_data(input);
      }
      fn finish_surface(input: SurfaceInput, surface: SurfaceData, lighting: SurfaceLighting) -> vec4<f32> {
        return vec4<f32>(lighting.direct + lighting.indirect, surface.opacity);
      }
    `,
  });
  expect(built.wgsl).toContain('finish_surface');
});
