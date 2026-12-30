import type { MaterialAsset } from '@forgeax/engine-types';

export const BUILTIN_MATERIAL_MODULES = {
  standard: 'forgeax_material::standard',
  unlit: 'forgeax_material::unlit',
} as const;

/**
 * The engine-owned Standard Surface selected by a built-in Standard material.
 * Keep this explicit in the authored pass so the build-time cooker sees the
 * same slot contract as Materials.standard().
 */
export const DEFAULT_STANDARD_SURFACE_MODULE =
  'forgeax_material::default_standard_surface' as const;

/**
 * Material modules whose shader source and parameter contract are owned by
 * the Engine. They live in the runtime ShaderRegistry, so a Pack containing
 * one of these materials carries authored values only and does not require a
 * project material-cook artifact. A Standard pass with a project Surface slot
 * is deliberately excluded: its root composition is project-owned and must
 * arrive with a cooked material publication.
 */
export const ENGINE_MATERIAL_MODULES = [
  'forgeax::default-standard-pbr',
  'forgeax::standard-terrain',
  'forgeax::standard-terrain-ids',
  'forgeax::standard-terrain-detail',
  'forgeax::standard-terrain-detail-shadow',
  'forgeax::standard-terrain-shadow',
  'forgeax::standard-terrain-ids-shadow',
  'forgeax::single-layer-medium',
  'forgeax::pbr-skin',
  'forgeax::default-standard-pbr-skin',
  'forgeax::default-unlit',
  'forgeax::default-shadow-caster',
  'forgeax::msdf-text',
  BUILTIN_MATERIAL_MODULES.standard,
  BUILTIN_MATERIAL_MODULES.unlit,
] as const;

export function isEngineMaterialModule(module: string): boolean {
  return (ENGINE_MATERIAL_MODULES as readonly string[]).includes(module);
}

export function isEngineMaterial(
  material: Pick<MaterialAsset, 'passes'> &
    Partial<Pick<MaterialAsset, 'surface' | 'parameters' | 'staticSwitches'>>,
): boolean {
  const passes = material.passes ?? [];
  return (
    passes.length > 0 &&
    // A declared Surface or Light Function is project-owned content and therefore needs the
    // material cooker even when its template module is Engine-shipped.
    material.surface === undefined &&
    (!('lightFunction' in material) ||
      (material as { readonly lightFunction?: unknown }).lightFunction === undefined) &&
    // Explicit static choices need their own admitted specialization, even false.
    (material.staticSwitches === undefined || Object.keys(material.staticSwitches).length === 0) &&
    // Local clipping extends the material ABI and needs a cooked program.
    !material.parameters?.some((parameter) => parameter.name === 'clippingControl') &&
    passes.every(
      (pass) =>
        isEngineMaterialModule(pass.program.module) &&
        (pass.program.moduleSlots?.surface === undefined ||
          pass.program.moduleSlots.surface === DEFAULT_STANDARD_SURFACE_MODULE),
    )
  );
}
