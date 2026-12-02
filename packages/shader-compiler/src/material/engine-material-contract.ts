import type { MaterialGBufferLayout, MaterialProgram } from '@forgeax/engine-types';

/** Legacy Engine identifiers publish the same Engine source as their canonical module. */
export const ENGINE_MODULE_ALIASES: Readonly<Record<string, string>> = {
  'forgeax_material::standard': 'forgeax::default-standard-pbr',
  'forgeax_material::unlit': 'forgeax::default-unlit',
  'forgeax_material::pbr-skin': 'forgeax::pbr-skin',
  'forgeax_material::sprite': 'forgeax::sprite',
  'forgeax_material::sprite-lit': 'forgeax::sprite-lit',
};

/** Certification belongs to the source producer, never to a runtime name guess. */
export function engineMaterialGBuffer(file: {
  readonly reservedIdentifier?: string | undefined;
  readonly program?: Pick<MaterialProgram, 'gbuffer'> | undefined;
}): MaterialGBufferLayout | undefined {
  if (file.program?.gbuffer !== undefined) return file.program.gbuffer;
  return stockGBuffer(file.reservedIdentifier);
}

function stockGBuffer(identifier: string | undefined) {
  switch (identifier) {
    case 'forgeax::default-standard-pbr':
    case 'forgeax::pbr-skin':
    case 'forgeax::default-standard-pbr-skin':
    case 'forgeax::standard-terrain-detail':
    case 'forgeax::standard-terrain':
    case 'forgeax::standard-terrain-ids':
      return 'standard-gbuffer/2';
    default:
      return undefined;
  }
}

/** Engine source ownership certifies stock writers; raw programs declare their own contract. */
export function engineMaterialForwardFog(file: {
  readonly reservedIdentifier?: string | undefined;
  readonly program?: Pick<MaterialProgram, 'forwardFog'> | undefined;
}): 'height-vertex/1' | undefined {
  if (file.program?.forwardFog !== undefined) return file.program.forwardFog;
  switch (file.reservedIdentifier) {
    case 'forgeax::default-unlit':
    case 'forgeax::sprite':
    case 'forgeax::sprite-lit':
    case 'forgeax::msdf-text':
    case 'forgeax::points-lines':
    case 'forgeax::single-layer-medium':
    case 'forgeax::single-layer-water':
      return 'height-vertex/1';
    default:
      return stockGBuffer(file.reservedIdentifier) === undefined ? undefined : 'height-vertex/1';
  }
}
