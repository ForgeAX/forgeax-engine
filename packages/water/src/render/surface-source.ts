import type {
  RenderError,
  RenderFeatureMaterialShaderContract,
  RenderFeatureResourceDeclaration,
} from '@forgeax/engine-render';
import { RenderFeaturePreparationFailedError } from '@forgeax/engine-render/internal';
import { err, ok, type Result } from '@forgeax/engine-types';
import type { WaterGerstnerSurfaceSource } from '../index.js';

/** Public declarative binding: the receiver supplies current resources and time. */
export function waterGerstnerSurfaceBindings(options: {
  readonly name: string;
  readonly program: string;
  readonly viewIdentity: string;
  readonly source: WaterGerstnerSurfaceSource;
  readonly contract: RenderFeatureMaterialShaderContract;
}): Result<Extract<RenderFeatureResourceDeclaration, { kind: 'graphics-bindings' }>, RenderError> {
  const { source, contract } = options;
  if (
    !options.viewIdentity ||
    contract.systemInputs?.water !== 'water-frame/3' ||
    contract.entryPoints === undefined ||
    contract.entryPoints.some((point) =>
      point.bindings.some((read) => read.group === 2 && read.binding < 16),
    )
  )
    return err(
      new RenderFeaturePreparationFailedError(
        'water-surface-source',
        -1,
        'bind-surface',
        'bindings',
        options.name,
        'a cooked water-frame/3 program with certified resource reads and no scene geometry in group 2',
        'next-frame',
      ),
    );
  return ok({
    kind: 'graphics-bindings',
    name: options.name,
    program: options.program,
    values: {
      group: 2,
      waterMaterial: {
        bodyKey: source.bodyKey,
        bodyGeneration: source.bodyGeneration,
        zoneGeneration: source.zoneGeneration,
        viewIdentity: options.viewIdentity,
        surfaceSource: { model: source.model, waveSetDigest: source.waveSetDigest },
        programInputs: {
          systemInputs: { water: 'water-frame/3' },
          entryPoints: contract.entryPoints.map((point) => ({
            ...point,
            bindings: point.bindings.map((binding) => ({ ...binding })),
          })),
        },
      },
    },
  });
}
