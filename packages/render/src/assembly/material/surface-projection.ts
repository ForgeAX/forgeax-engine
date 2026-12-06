import { DEFAULT_STANDARD_SURFACE_MODULE } from '@forgeax/engine-shader';
import type {
  MaterialPass,
  MaterialRenderState,
  MaterialSceneDepth,
  MaterialValue,
  StandardLayerPlan,
} from '@forgeax/engine-types';
import { shadowCasterRenderState } from '../../material-render-state';

const STANDARD_MATERIAL_MODULE = 'forgeax_material::standard';
const STANDARD_SKIN_MATERIAL_MODULE = 'forgeax::pbr-skin';

export { DEFAULT_STANDARD_SURFACE_MODULE };

type StandardSurfacePassName = 'forward' | 'deferred' | 'shadow-caster';
type StandardSurfaceGeometryVariant = 'rigid' | 'skinned' | 'instanced';
type StandardSurfaceLightingLane = 'direct' | 'clustered';
type StandardSurfaceKind = 'standard' | 'full-custom';

export interface StandardSurfaceProjectionOptions {
  /** Scene-depth Surfaces have a forward color pass, never a shadow/deferred depth dependency. */
  readonly sceneDepth?: MaterialSceneDepth;
  readonly surfaceModule: string;
  readonly values: Readonly<Record<string, MaterialValue | null>>;
  readonly renderState?: MaterialRenderState;
  readonly queue?: number;
  readonly geometryVariant?: StandardSurfaceGeometryVariant;
  readonly lightingLane?: StandardSurfaceLightingLane;
  readonly surfaceKind?: StandardSurfaceKind;
  readonly declaredPasses?: readonly StandardSurfacePassName[];
  readonly layerPlan?: StandardLayerPlan;
}

function pass(
  name: StandardSurfacePassName,
  options: StandardSurfaceProjectionOptions,
  fragmentEntry: string,
): MaterialPass {
  const authoredState = options.renderState ?? {};
  const authoredRecord = authoredState as Readonly<Record<string, unknown>>;
  const tags = (authoredRecord.tags ?? {}) as Readonly<Record<string, string>>;
  const lightMode =
    name === 'shadow-caster' ? 'ShadowCaster' : name === 'forward' ? 'Forward' : 'Deferred';
  return {
    name,
    program: {
      module:
        name === 'shadow-caster'
          ? 'forgeax::default-shadow-caster'
          : options.geometryVariant === 'skinned'
            ? STANDARD_SKIN_MATERIAL_MODULE
            : STANDARD_MATERIAL_MODULE,
      fragmentEntry,
      ...(options.sceneDepth === undefined
        ? {}
        : { bindings: 'render-material-and-scene-depth' as const, sceneDepth: options.sceneDepth }),
      moduleSlots: { surface: options.surfaceModule },
    },
    renderState: {
      ...(name === 'shadow-caster' ? shadowCasterRenderState(authoredState) : authoredState),
      tags:
        options.surfaceModule === DEFAULT_STANDARD_SURFACE_MODULE
          ? { LightMode: lightMode, ...tags }
          : {
              ...tags,
              LightMode: lightMode,
              SurfaceModule: options.surfaceModule,
              SurfaceKind: options.surfaceKind ?? 'standard',
              GeometryVariant: options.geometryVariant ?? 'rigid',
              LightingLane: options.lightingLane ?? 'direct',
            },
      ...(options.queue === undefined ? {} : { queue: options.queue }),
    },
  };
}

/** Project one custom or default Surface into the existing Standard pass family. */
export function projectStandardSurfacePasses(
  options: StandardSurfaceProjectionOptions,
): [MaterialPass, ...MaterialPass[]] {
  if (options.sceneDepth !== undefined) {
    if (options.sceneDepth !== 'before-pass' && options.sceneDepth !== 'read-only')
      throw Error('Invalid Standard Surface scene depth version');
    if (options.declaredPasses?.some((name) => name !== 'forward'))
      throw Error('Scene-depth Standard Surface only supports the forward color pass');
    return [pass('forward', options, 'fs_main')];
  }
  const authoredPasses = options.declaredPasses;
  const passNames: StandardSurfacePassName[] =
    options.surfaceKind === 'full-custom' && authoredPasses !== undefined
      ? [...authoredPasses]
      : (['forward'] as StandardSurfacePassName[]);
  if (authoredPasses === undefined || options.surfaceKind !== 'full-custom') {
    const blended = options.renderState?.blend !== undefined;
    if (!blended && (options.layerPlan?.passFamily.includes('deferred') ?? true))
      passNames.push('deferred');
    passNames.push('shadow-caster');
  }
  const entries = passNames.map((name) =>
    pass(
      name,
      options,
      name === 'forward' ? 'fs_main' : name === 'deferred' ? 'fs_gbuffer' : 'fs_shadow',
    ),
  );
  const passes = entries as [MaterialPass, ...MaterialPass[]];
  return passes;
}
