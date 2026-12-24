export const SKIN_MATERIAL_SHADER_ID = 'forgeax::pbr-skin' as const;
export const isCanonicalStandardPbrMaterialShader = (shaderId: string | undefined): boolean =>
  shaderId === 'forgeax::default-standard-pbr' ||
  shaderId === SKIN_MATERIAL_SHADER_ID ||
  shaderId === 'forgeax::default-standard-pbr-skin';
