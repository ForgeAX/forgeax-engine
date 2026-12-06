export const SKIN_MATERIAL_SHADER_ID = 'forgeax::pbr-skin' as const;
export const SHADOW_CASTER_SHADER_ID = 'forgeax::default-shadow-caster' as const;

const AUTHORED_STANDARD_ID_RE = /::(?:standard|pbr-skin)(?:-|$)/;

export const isStandardPbrMaterialShader = (shaderId: string | undefined): boolean =>
  shaderId === 'forgeax::default-standard-pbr' ||
  shaderId === SKIN_MATERIAL_SHADER_ID ||
  shaderId === 'forgeax::default-standard-pbr-skin' ||
  (shaderId !== undefined && AUTHORED_STANDARD_ID_RE.test(shaderId));

export const isStandardPbrSkinMaterialShader = (shaderId: string | undefined): boolean =>
  shaderId === SKIN_MATERIAL_SHADER_ID ||
  shaderId === 'forgeax::default-standard-pbr-skin' ||
  (shaderId !== undefined && /::pbr-skin(?:-|$)/.test(shaderId));

export const isCanonicalStandardPbrMaterialShader = (shaderId: string | undefined): boolean =>
  shaderId === 'forgeax::default-standard-pbr' ||
  shaderId === SKIN_MATERIAL_SHADER_ID ||
  shaderId === 'forgeax::default-standard-pbr-skin';
