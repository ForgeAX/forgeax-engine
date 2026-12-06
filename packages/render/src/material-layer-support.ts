import type { World } from '@forgeax/engine-ecs';
import { routeWorldError } from '@forgeax/engine-ecs/projection';
import {
  createMaterialError,
  type MaterialAsset,
  type MaterialLayerUnsupportedDetail,
  type MaterialPhysicalLayer,
  STANDARD_PHYSICAL_TEXTURE_FIELDS,
  standardMaterialParameterEnabled,
} from '@forgeax/engine-types';
import { isCanonicalStandardPbrMaterialShader } from './pbr-shader-ids';

/**
 * Parameter families the engine-owned Standard root compiles without. Its fixed
 * row carries their scalars, but only a cooked Standard alias evaluates them.
 * The scalar diffuse-transmission pair is evaluated by every Standard root.
 */
const LAYER_FREE_ROOT_FAMILIES: readonly (readonly [MaterialPhysicalLayer, string])[] = [
  ['clearcoat', 'clearcoat'],
  ['anisotropy', 'anisotropy'],
  ['sheen', 'sheen'],
  ['iridescence', 'iridescence'],
];
const PHYSICAL_TEXTURES: ReadonlySet<string> = new Set(STANDARD_PHYSICAL_TEXTURE_FIELDS);

function textureLayer(name: string): MaterialPhysicalLayer {
  for (const [layer, prefix] of LAYER_FREE_ROOT_FAMILIES) if (name.startsWith(prefix)) return layer;
  return name.startsWith('specular') ? 'specular' : 'diffuseTransmission';
}

function rootLayer(name: string): MaterialPhysicalLayer | undefined {
  if (PHYSICAL_TEXTURES.has(name)) return textureLayer(name);
  for (const [layer, prefix] of LAYER_FREE_ROOT_FAMILIES) if (name.startsWith(prefix)) return layer;
  return undefined;
}

function positive(value: unknown): boolean {
  return typeof value === 'number' && value > 0;
}

/**
 * Authored layers the selected program drops, one entry per layer. Explicitly
 * disabled static switches are an author choice and are not reported.
 */
export function unsupportedStandardLayers(
  material: Pick<MaterialAsset, 'parameters' | 'values' | 'staticSwitches'>,
  shader: string | undefined,
  deferredPass: boolean,
  label: string,
): readonly MaterialLayerUnsupportedDetail[] {
  const program = shader ?? '<unselected>';
  const found: MaterialLayerUnsupportedDetail[] = [];
  if (isCanonicalStandardPbrMaterialShader(shader)) {
    const dropped = new Map<MaterialPhysicalLayer, string[]>();
    for (const parameter of material.parameters ?? []) {
      if (!standardMaterialParameterEnabled(parameter, material.staticSwitches)) continue;
      const layer = rootLayer(parameter.name);
      if (layer === undefined) continue;
      const names = dropped.get(layer) ?? [];
      names.push(parameter.name);
      dropped.set(layer, names);
    }
    for (const [layer, parameters] of dropped)
      found.push({
        code: 'material-layer-unsupported',
        material: label,
        layer,
        parameters,
        program,
        path: 'forward-and-deferred',
        reason: 'layer-free-root',
      });
  }
  // One custom-data word per G-buffer pixel, as in Unreal: a Subsurface Profile
  // or the ordinary Subsurface shading model owns it, so the Deferred resolve
  // cannot also read the foliage tint.
  const values = material.values ?? {};
  const switches = material.staticSwitches;
  const owner =
    switches?.subsurface === true
      ? 'subsurfaceOpacity'
      : switches?.subsurfaceDiffusion !== false && positive(values.scatterMask)
        ? 'scatterMask'
        : undefined;
  if (deferredPass && owner !== undefined && positive(values.diffuseTransmission))
    found.push({
      code: 'material-layer-unsupported',
      material: label,
      layer: 'diffuseTransmission',
      parameters: ['diffuseTransmission', owner],
      program,
      path: 'deferred',
      reason: 'custom-data-owned-by-subsurface',
    });
  return found;
}

const reported = new WeakMap<World, WeakSet<object>>();

/** Route each dropped layer once per World and accepted material publication. */
export function reportUnsupportedStandardLayers(
  world: World | undefined,
  material: MaterialAsset,
  shader: string | undefined,
  deferredPass: boolean,
  label: () => string,
): void {
  if (world === undefined) return;
  let seen = reported.get(world);
  if (seen?.has(material) === true) return;
  if (seen === undefined) {
    seen = new WeakSet();
    reported.set(world, seen);
  }
  seen.add(material);
  for (const detail of unsupportedStandardLayers(material, shader, deferredPass, label())) {
    const error = createMaterialError(
      'material-layer-unsupported',
      detail,
      `material-layer-unsupported: ${detail.material} ${detail.layer} (${detail.reason}) is not evaluated on ${detail.path}`,
    );
    routeWorldError(world, Object.assign(new Error(error.message), error), {
      systemName: 'RenderSystem.extract (material-layer-unsupported)',
    });
  }
}
