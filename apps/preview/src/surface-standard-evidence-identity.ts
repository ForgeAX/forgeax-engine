import { AssetGuid, PackageId } from '@forgeax/engine/pack/guid';

/** One identity authority shared by the Preview evidence producer and reader. */
export const SURFACE_EVIDENCE_PACKAGE_ID = '019fb7ce-3f00-7000-8000-000000000000';

const parsedNamespace = PackageId.parse(SURFACE_EVIDENCE_PACKAGE_ID);
if (!parsedNamespace.ok) throw new Error('surface evidence packageId is invalid');
export const SURFACE_EVIDENCE_PACKAGE_NAMESPACE = parsedNamespace.value;

// The Preview fixtures exercise both custom Surface adapters independently of
// how the game template shades its sphere.
export const RUSTED_IRON_EVIDENCE = {
  base: 'material/rusted-iron-custom-base',
  physical: 'material/rusted-iron-custom-physical',
  module: 'preview::rusted_iron_surface',
  sources: [
    'apps/preview/assets/surface-standard-evidence.pack.ts',
    'apps/preview/assets/shaders/rusted-iron-surface.wgsl',
  ],
} as const;

export const WATER_R0_RECIPE_PACKAGE_ID = '01a1d65d-c6aa-7861-8018-efe0e3b473e3';
export const WATER_R0_TERRAIN_PACKAGE_ID = '01a1d659-3cab-7d64-9aa1-11061ff197bf';

const waterRecipeNamespace = PackageId.parse(WATER_R0_RECIPE_PACKAGE_ID);
const waterTerrainNamespace = PackageId.parse(WATER_R0_TERRAIN_PACKAGE_ID);
if (!waterRecipeNamespace.ok || !waterTerrainNamespace.ok)
  throw new Error('Water R0 package identity is invalid');
export const WATER_R0_RECIPE_PACKAGE_NAMESPACE = waterRecipeNamespace.value;
export const WATER_R0_TERRAIN_PACKAGE_NAMESPACE = waterTerrainNamespace.value;

export function surfaceEvidenceGuid(sourceKey: string): string {
  return AssetGuid.format(AssetGuid.derive(SURFACE_EVIDENCE_PACKAGE_NAMESPACE, sourceKey));
}

export function waterR0RecipeGuid(sourceKey: string): string {
  return AssetGuid.format(AssetGuid.derive(WATER_R0_RECIPE_PACKAGE_NAMESPACE, sourceKey));
}

export function waterR0TerrainGuid(sourceKey: string): string {
  return AssetGuid.format(AssetGuid.derive(WATER_R0_TERRAIN_PACKAGE_NAMESPACE, sourceKey));
}

const studioNamespace = PackageId.parse('01a1d7f3-4713-7041-8430-23753c744076');
if (!studioNamespace.ok) throw new Error('Invalid shading model studio package ID');
export const STUDIO_PACKAGE_ID = studioNamespace.value;
export function studioMaterialGuid(sample: string): string {
  return AssetGuid.format(AssetGuid.derive(STUDIO_PACKAGE_ID, `material/studio-${sample}`));
}

const headNamespace = PackageId.parse('01a22423-e50a-72bc-96dc-bdd410f38bbb');
if (!headNamespace.ok) throw new Error('Invalid head study package ID');
export const HEAD_STUDY_PACKAGE_ID = headNamespace.value;

export function headStudyGuid(sourceKey: string): string {
  return AssetGuid.format(AssetGuid.derive(HEAD_STUDY_PACKAGE_ID, sourceKey));
}

const hairNamespace = PackageId.parse('019fc58b-70f9-7b9e-9fa9-550f74cd6036');
if (!hairNamespace.ok) throw new Error('Invalid wWavy study package ID');
export const HAIR_STUDY_PACKAGE_ID = hairNamespace.value;
export function hairStudyGuid(key: string): string {
  return AssetGuid.format(AssetGuid.derive(HAIR_STUDY_PACKAGE_ID, key));
}

const eyeNamespace = PackageId.parse('019fc58b-70f9-7b9e-9fa9-550f74cd6037');
if (!eyeNamespace.ok) throw new Error('Invalid U2Eyes study package ID');
export const EYE_STUDY_PACKAGE_ID = eyeNamespace.value;
export function eyeStudyGuid(key: string): string {
  return AssetGuid.format(AssetGuid.derive(EYE_STUDY_PACKAGE_ID, key));
}
