import { runtimeMaterialShaderId } from '@forgeax/engine-assets-runtime';
import { isCanonicalStandardPbrMaterialShader } from '@forgeax/engine-render-kernel';
import type { MaterialAsset } from '@forgeax/engine-types';

type StreamingMaterialRejectionU0 = 'blended-material' | 'transmission-material';
type StreamingMaterialRejectionU1 = 'medium-material';
export type StreamingMaterialRejection =
  | StreamingMaterialRejectionU0
  | StreamingMaterialRejectionU1;
export function streamingMaterialRejection(
  material: MaterialAsset,
): StreamingMaterialRejection | undefined {
  const passes = material.passes ?? [];
  const main =
    passes.find(
      (p) =>
        !/shadow|depth/i.test(
          String((p.renderState?.tags as Record<string, unknown> | undefined)?.LightMode ?? p.name),
        ),
    ) ?? passes[0];
  const shader = main ? runtimeMaterialShaderId(main.program.module, main.name) : undefined;
  const fullCustom = passes.some(
    (p) =>
      (p.renderState?.tags as Record<string, unknown> | undefined)?.SurfaceKind === 'full-custom',
  );
  const surfaceModel =
    material.surface?.model ??
    (isCanonicalStandardPbrMaterialShader(shader) && !fullCustom ? 'standard' : undefined);
  if (
    surfaceModel === 'single-layer-medium' ||
    surfaceModel === 'single-layer-water' ||
    shader === 'forgeax::single-layer-medium'
  ) {
    return 'medium-material';
  }
  if (
    (surfaceModel === 'standard' || shader === 'forgeax::default-standard-pbr') &&
    typeof material.values?.transmission === 'number' &&
    material.values.transmission > 0
  ) {
    return 'transmission-material';
  }
  if (passes.some((p) => p.renderState?.blend !== undefined)) return 'blended-material';
  return undefined;
}
