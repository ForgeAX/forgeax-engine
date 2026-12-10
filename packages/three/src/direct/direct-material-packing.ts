// Material property extraction, UV transforms, and dirty-state comparison for Direct-to-RenderKernel.

import type {
  BufferId,
  KernelDepthStencilDesc,
  KernelStandardMaterialCustomBinding,
  KernelStandardMaterialInput,
  MaterialId,
  SamplerId,
  TextureId,
} from '@forgeax/engine-render-kernel';
import {
  AdditiveBlending,
  BackSide,
  type BufferGeometry,
  Color,
  DoubleSide,
  type Material,
  NoBlending,
  NormalBlending,
  type Texture,
} from 'three/src/Three.Core.js';
import { resolveThreeMaterialBlend, resolveThreeMaterialStencil } from './direct-material-blend';
import type { DirectNodeSurfacePlan } from './direct-node-surface';
import {
  type DirectTextureEntry,
  packTextureUvTransform,
  type ResolvedDirectEnvCubemap,
} from './direct-texture-packing';

const tempColor = new Color();

export interface DirectMaterialEntry extends ExtractedMaterialProps {
  readonly key: string;
  materialId: MaterialId;
  skinned: boolean;
  queue: number;
  samplerKey?: string | undefined;
  canDiscard?: boolean | undefined;
  tslCanDiscard?: boolean | undefined;
  samplerId?: SamplerId | undefined;
  textures: MaterialTextures;
  flipYMap?: boolean | undefined;
  lastExternalTexVer: number;
  tslPlan?: DirectNodeSurfacePlan | undefined;
  tslShaderKey?: string | undefined;
  tslExtraParams?: Float32Array | undefined;
  tslExtraParamsRev?: number | undefined;
  tslTexRefs?: readonly (Texture | undefined)[] | undefined;
  tslTexVers?: readonly number[] | undefined;
  tslExternalTexIds?: readonly (TextureId | undefined)[] | undefined;
  tslStorageIds?: readonly (BufferId | undefined)[] | undefined;
  tslCustomAttrGeometry?: BufferGeometry | undefined;
  tslCustomBindings?: readonly KernelStandardMaterialCustomBinding[] | undefined;
  tslFailedRootsSnapshot?: readonly unknown[] | undefined;
  matEnvCubeShaderKey?: string | undefined;
  customShadowShaderKey?: string | undefined;
  matEnvCubeExtraParams?: Float32Array | undefined;
  matEnvCubeBindings?: readonly KernelStandardMaterialCustomBinding[] | undefined;
  matEnvMap?: Texture | null | undefined;
  matEnvMapVer?: number | undefined;
  specIntensityMap?: Texture | null | undefined;
  specIntensityMapVer?: number | undefined;
  specIntensityScalar?: number | undefined;
  alphaMap?: Texture | null | undefined;
  alphaMapVer?: number | undefined;
  matcapMap?: Texture | null | undefined;
  matcapMapVer?: number | undefined;
  lightMap?: Texture | null | undefined;
  lightMapVer?: number | undefined;
  lightMapIntensity?: number | undefined;
  bumpMap?: Texture | null | undefined;
  bumpMapVer?: number | undefined;
  bumpScale?: number | undefined;
  clearcoatMap?: Texture | null | undefined;
  clearcoatMapVer?: number | undefined;
  lastCheckedEpoch: number;
  lastValidatedGeometryRef?: WeakRef<BufferGeometry> | undefined;
  lastValidatedGeoEpoch?: number | undefined;
}

export interface ExtractedMaterialProps {
  transparent: boolean;
  additive: boolean;
  masked: boolean;
  unlit: boolean;
  doubleSided: boolean;
  cullMode: 'back' | 'front' | 'none';
  shadowCullMode: 'back' | 'front' | 'none';
  fog: boolean;
  vertexColors: boolean;
  flatShading: boolean;
  alphaHash: boolean;
  alphaToCoverage: boolean;
  premultipliedAlpha: boolean;
  noBlending: boolean;
  mirroredFrontFace: boolean;
  blendKey: string;
  blendState?: GPUBlendState | undefined;
  isNormalMaterial: boolean;
  colorWrite: boolean;
  stencilWrite: boolean;
  stencilRef: number;
  stencilKey: string;
  depthStencil?: KernelDepthStencilDesc | undefined;
  depthWrite: boolean;
  depthTest: boolean;
  depthBias?: number | undefined;
  depthBiasSlopeScale?: number | undefined;
  depthBiasClamp?: number | undefined;
  baseColor: [number, number, number, number];
  emissive: [number, number, number];
  roughness: number;
  metallic: number;
  clearcoat: number;
  clearcoatRoughness: number;
  sheen: number;
  sheenColor: [number, number, number];
  sheenRoughness: number;
  ior: number;
  transmission: number;
  anisotropy: number;
  anisotropyRotation: number;
  specularIntensity: number;
  specularColor: [number, number, number];
  alphaCutoff: number;
  normalScale: number;
  normalScaleY: number;
  occlusionStrength: number;
  envMapIntensity: number;
  uvTransform: [number, number, number, number, number, number];
}

export type MaterialTexture =
  | DirectTextureEntry
  | {
      readonly source: Texture;
      readonly version: number;
      readonly key?: undefined;
      readonly textureId?: undefined;
      readonly external?: false;
    }
  | undefined;

export interface MaterialTextures {
  readonly mapTex: MaterialTexture;
  readonly normTex: MaterialTexture;
  readonly mrTex: MaterialTexture;
  readonly emTex: MaterialTexture;
  readonly aoTex: MaterialTexture;
}

function resolveMaterialCullMode(
  material: Material,
  doubleSided: boolean,
  mirrored = false,
  cullOverride?: 'back' | 'front',
): 'back' | 'front' | 'none' {
  if (cullOverride !== undefined) {
    return mirrored ? (cullOverride === 'back' ? 'front' : 'back') : cullOverride;
  }
  if (doubleSided) return 'none';
  const back = material.side === BackSide;
  return back !== mirrored ? 'front' : 'back';
}

/**
 * Unified Three.js shadow-caster sidedness policy (#4869):
 * - Native ECS casters preserve authored culling for contact depth; Three.js owns its own default
 *   independently: `shadowSide == null` reverses single-sided culling (`FrontSide <-> BackSide`)
 *   while preserving `DoubleSide`, and an explicit `shadowSide` overrides that default.
 */
export function resolveMaterialShadowCullMode(
  material: Material,
  mirrored = false,
): 'back' | 'front' | 'none' {
  const sSide = material.shadowSide ?? null;
  if (sSide === DoubleSide || (sSide === null && material.side === DoubleSide)) return 'none';
  const drawBack = sSide !== null ? sSide === BackSide : material.side !== BackSide;
  return drawBack !== mirrored ? 'front' : 'back';
}

export function primaryMaterialTexture(m: ThreeMaterialLike): Texture | null | undefined {
  return (
    m.map ??
    m.alphaMap ??
    m.normalMap ??
    m.roughnessMap ??
    m.metalnessMap ??
    m.emissiveMap ??
    m.aoMap
  );
}

function extractMaterialUvTransform(
  m: ThreeMaterialLike,
): [number, number, number, number, number, number] {
  const transform: [number, number, number, number, number, number] = [1, 0, 0, 1, 0, 0];
  packTextureUvTransform(primaryMaterialTexture(m), transform);
  return transform;
}

function materialUvTransformMatches(
  prev: readonly [number, number, number, number, number, number],
  m: ThreeMaterialLike,
): boolean {
  const tex = primaryMaterialTexture(m);
  if (tex == null) {
    return (
      prev[0] === 1 &&
      prev[1] === 0 &&
      prev[2] === 0 &&
      prev[3] === 1 &&
      prev[4] === 0 &&
      prev[5] === 0
    );
  }
  if (tex.matrixAutoUpdate) tex.updateMatrix();
  const e = tex.matrix.elements;
  return (
    prev[0] === e[0] &&
    prev[1] === e[1] &&
    prev[2] === e[3] &&
    prev[3] === e[4] &&
    prev[4] === e[6] &&
    prev[5] === e[7]
  );
}

function isMaterialUnlit(m: ThreeMaterialLike): boolean {
  return (
    m.isMeshBasicMaterial === true ||
    m.isMeshBasicNodeMaterial === true ||
    m.isLineBasicMaterial === true ||
    m.isLineDashedMaterial === true ||
    m.isPointsMaterial === true ||
    m.isSpriteMaterial === true
  );
}

export function isTwoPassDoubleSideTransparentMaterial(material: Material): boolean {
  if (material.side !== DoubleSide) return false;
  const m = material as ThreeMaterialLike & { readonly forceSinglePass?: boolean };
  if (m.forceSinglePass === true) return false;
  const blend = resolveThreeMaterialBlend(material);
  return material.transparent === true || blend.usesBlending || (m.transmission ?? 0) > 0;
}

function resolveMaterialDepthBiasUnits(material: Material): number | undefined {
  if (material.polygonOffset !== true) return undefined;
  // Three.js polygonOffset follows Standard-Z; Reverse-Z negates hardware depthBias.
  const raw = Number.isFinite(material.polygonOffsetUnits)
    ? Math.round(material.polygonOffsetUnits)
    : 0;
  return raw !== 0 ? -raw : undefined;
}

function resolveMaterialDepthBiasSlopeScale(material: Material): number | undefined {
  if (material.polygonOffset !== true) return undefined;
  // Three.js polygonOffset follows Standard-Z; Reverse-Z negates hardware slope scale.
  const raw = Number.isFinite(material.polygonOffsetFactor) ? material.polygonOffsetFactor : 0;
  return raw !== 0 ? -raw : undefined;
}

function formatStencilKeyWithBias(
  stencilKey: string,
  stencilWrite: boolean,
  depthBias: number | undefined,
  depthBiasSlopeScale: number | undefined,
): string {
  if (!stencilWrite || (depthBias === undefined && depthBiasSlopeScale === undefined)) {
    return stencilKey;
  }
  return `${stencilKey}:db:${depthBias ?? 0}:${depthBiasSlopeScale ?? 0}`;
}

function applyDepthBiasToDepthStencil(
  depthStencil: KernelDepthStencilDesc | undefined,
  depthBias: number | undefined,
  depthBiasSlopeScale: number | undefined,
): KernelDepthStencilDesc | undefined {
  if (depthStencil === undefined) return undefined;
  if (depthBias === undefined && depthBiasSlopeScale === undefined) return depthStencil;
  return {
    ...depthStencil,
    ...(depthBias === undefined ? {} : { depthBias }),
    ...(depthBiasSlopeScale === undefined ? {} : { depthBiasSlopeScale }),
  };
}

function isMaterialDoubleSided(
  material: Material,
  m: ThreeMaterialLike,
  cullOverride: 'back' | 'front' | undefined,
): boolean {
  if (cullOverride !== undefined) return false;
  return (
    material.side === DoubleSide ||
    m.isSpriteMaterial === true ||
    m.isLineBasicMaterial === true ||
    m.isLineDashedMaterial === true ||
    m.isPointsMaterial === true
  );
}

function extractMaterialStateFlags(
  material: Material,
  m: ThreeMaterialLike,
  mirrored = false,
  cullOverride?: 'back' | 'front',
) {
  const blend = resolveThreeMaterialBlend(material);
  const stencil = resolveThreeMaterialStencil(material);
  const depthBias = resolveMaterialDepthBiasUnits(material);
  const depthBiasSlopeScale = resolveMaterialDepthBiasSlopeScale(material);
  const depthStencil = applyDepthBiasToDepthStencil(
    stencil.depthStencil,
    depthBias,
    depthBiasSlopeScale,
  );
  const stencilKey = formatStencilKeyWithBias(
    stencil.stencilKey,
    stencil.stencilWrite,
    depthBias,
    depthBiasSlopeScale,
  );
  const additive = material.blending === AdditiveBlending;
  const transmission = m.transmission ?? 0;
  const transparent = material.transparent === true || blend.usesBlending || transmission > 0;
  const alphaCutoff = material.alphaTest > 0 ? material.alphaTest : 0;
  const masked = !transparent && alphaCutoff > 0;
  const isNormalMaterial = m.isMeshNormalMaterial === true || m.isMeshNormalNodeMaterial === true;
  const unlit = isMaterialUnlit(m) || isNormalMaterial;
  const doubleSided = isMaterialDoubleSided(material, m, cullOverride);
  return {
    alphaCutoff,
    transparent,
    additive,
    masked,
    unlit,
    doubleSided,
    cullMode: resolveMaterialCullMode(material, doubleSided, mirrored, cullOverride),
    shadowCullMode: resolveMaterialShadowCullMode(material, mirrored),
    fog: m.fog !== false,
    vertexColors: material.vertexColors === true,
    flatShading: m.flatShading === true,
    alphaHash: material.alphaHash === true,
    alphaToCoverage: material.alphaToCoverage === true,
    premultipliedAlpha: material.premultipliedAlpha === true,
    noBlending:
      material.blending === NoBlending ||
      (transmission > 0 && material.transparent !== true && !blend.usesBlending),
    mirroredFrontFace: mirrored,
    blendKey: blend.blendKey,
    ...(blend.blendState === undefined ? {} : { blendState: blend.blendState }),
    isNormalMaterial,
    colorWrite: material.colorWrite !== false,
    stencilWrite: stencil.stencilWrite,
    stencilRef: stencil.stencilRef,
    stencilKey,
    ...(depthStencil === undefined ? {} : { depthStencil }),
    depthWrite: material.depthWrite,
    depthTest: material.depthTest,
    ...(depthBias === undefined ? {} : { depthBias }),
    ...(depthBiasSlopeScale === undefined ? {} : { depthBiasSlopeScale }),
  };
}

function isLambertMaterial(m: ThreeMaterialLike): boolean {
  return m.isMeshLambertMaterial === true || m.isMeshLambertNodeMaterial === true;
}

function extractPhysicalSurfaceProps(m: ThreeMaterialLike, isLambert: boolean) {
  const sheenCol = m.sheenColor;
  const specCol = m.specularColor;
  return {
    roughness: isLambert ? 1.0 : (m.roughness ?? 0.5),
    metallic: isLambert ? 0.0 : (m.metalness ?? 0.0),
    clearcoat: m.clearcoat ?? 0.0,
    clearcoatRoughness: m.clearcoatRoughness ?? 0.0,
    sheen: m.sheen ?? 0.0,
    sheenColor: (sheenCol !== undefined ? [sheenCol.r, sheenCol.g, sheenCol.b] : [0, 0, 0]) as [
      number,
      number,
      number,
    ],
    sheenRoughness: m.sheenRoughness ?? 1.0,
    ior: m.ior ?? 1.5,
    transmission: m.transmission ?? 0.0,
    anisotropy: m.anisotropy ?? 0.0,
    anisotropyRotation: m.anisotropyRotation ?? 0.0,
    specularIntensity: isLambert ? 0.0 : (m.specularIntensity ?? 1.0),
    specularColor: (specCol !== undefined ? [specCol.r, specCol.g, specCol.b] : [1, 1, 1]) as [
      number,
      number,
      number,
    ],
  };
}

const BUILTIN_ENV_NODE_MAT_CTORS = new Set([
  'NodeMaterial',
  'MeshStandardNodeMaterial',
  'MeshPhysicalNodeMaterial',
  'MeshLambertNodeMaterial',
  'MeshPhongNodeMaterial',
  'MeshBasicNodeMaterial',
  'MeshToonNodeMaterial',
]);

function materialDisablesSceneEnvironment(m: ThreeMaterialLike): boolean {
  // Three.js r187 MeshLambertNodeMaterial.setupEnvironment() inherits NodeMaterial.setupEnvironment(),
  // which reads only material.envNode / material.envMap and never falls back to scene.environment.
  // Likewise, MeshLambertMaterial has no diffuse IBL irradiance term in meshlambert.glsl.js.
  if (isLambertMaterial(m)) return true;
  // Honor custom NodeMaterial subclasses or instances (e.g. foliage/grass materials) that explicitly
  // override `setupEnvironment() { return null; }` to disable scene.environment IBL.
  let owner: object | null = m;
  while (owner !== null && owner !== Object.prototype) {
    if (Object.hasOwn(owner, 'setupEnvironment')) {
      const ctorName =
        owner === m
          ? undefined
          : (owner as { readonly constructor?: { readonly name?: string } }).constructor?.name;
      if (ctorName !== undefined && BUILTIN_ENV_NODE_MAT_CTORS.has(ctorName)) {
        return false;
      }
      const fn = (owner as { readonly setupEnvironment?: unknown }).setupEnvironment;
      if (typeof fn === 'function') {
        try {
          return (fn as (b: unknown) => unknown).call(m, { environmentNode: true }) === null;
        } catch {
          return false;
        }
      }
      return false;
    }
    owner = Object.getPrototypeOf(owner) as object | null;
  }
  return false;
}

/**
 * Resolve the effective IBL multiplier matching Three.js `MaterialProperties.materialEnvIntensity`
 * (`material.envMap ? material.envMapIntensity : scene.environmentIntensity`):
 * - When `material.envMap != null`, `u_mat.extra[0].x` is `1.0` and `normal_extra.z` carries
 *   `material.envMapIntensity` directly.
 * - When `material.envMap == null`, Lambert materials and subclasses that return `null` from
 *   `setupEnvironment()` do not consume `scene.environment` IBL (`0.0`); standard/physical
 *   materials are already scaled by `u_view.env_meta.x = scene.environmentIntensity` (`1.0`).
 */
export function resolveEffectiveEnvMapIntensity(m: ThreeMaterialLike): number {
  if (m.envMap != null) return m.envMapIntensity ?? 1.0;
  return materialDisablesSceneEnvironment(m) ? 0.0 : 1.0;
}

export function extractMaterialProps(
  material: Material,
  mirrored = false,
  cullOverride?: 'back' | 'front',
): ExtractedMaterialProps {
  const m = material as ThreeMaterialLike;
  const col = m.color !== undefined ? tempColor.copy(m.color) : tempColor.setRGB(1, 1, 1);
  const opacity = Number.isFinite(material.opacity)
    ? Math.max(0, Math.min(1, material.opacity))
    : 1;
  const emIntensity = m.emissiveIntensity ?? 1;
  const em = m.emissive;
  const flags = extractMaterialStateFlags(material, m, mirrored, cullOverride);
  const nsX = m.normalScale?.x ?? 1.0;
  const nsY = m.normalScale?.y ?? nsX;
  const isLambert = isLambertMaterial(m);
  return {
    baseColor: [col.r, col.g, col.b, opacity],
    emissive:
      em !== undefined ? [em.r * emIntensity, em.g * emIntensity, em.b * emIntensity] : [0, 0, 0],
    ...extractPhysicalSurfaceProps(m, isLambert),
    ...flags,
    normalScale: nsX,
    normalScaleY: nsY,
    occlusionStrength: m.aoMapIntensity ?? 1.0,
    envMapIntensity: resolveEffectiveEnvMapIntensity(m),
    uvTransform: extractMaterialUvTransform(m),
  };
}

export type ThreeMaterialLike = Material & {
  color?: Color;
  emissive?: Color;
  emissiveIntensity?: number;
  roughness?: number;
  metalness?: number;
  clearcoat?: number;
  clearcoatRoughness?: number;
  clearcoatMap?: Texture | null;
  bumpMap?: Texture | null;
  bumpScale?: number;
  sheen?: number;
  sheenColor?: Color;
  sheenRoughness?: number;
  ior?: number;
  transmission?: number;
  anisotropy?: number;
  anisotropyRotation?: number;
  specularIntensity?: number;
  specularColor?: Color;
  specularIntensityMap?: Texture | null;
  alphaMap?: Texture | null;
  matcap?: Texture | null;
  normalScale?: { x?: number; y?: number };
  aoMapIntensity?: number;
  lightMap?: Texture | null;
  lightMapIntensity?: number;
  envMapIntensity?: number;
  envMap?: Texture | null;
  fog?: boolean;
  flatShading?: boolean;
  map?: Texture | null;
  normalMap?: Texture | null;
  roughnessMap?: Texture | null;
  metalnessMap?: Texture | null;
  emissiveMap?: Texture | null;
  aoMap?: Texture | null;
  isMeshBasicMaterial?: boolean;
  isMeshBasicNodeMaterial?: boolean;
  isMeshLambertMaterial?: boolean;
  isMeshLambertNodeMaterial?: boolean;
  isMeshMatcapMaterial?: boolean;
  isMeshNormalMaterial?: boolean;
  isMeshNormalNodeMaterial?: boolean;
  isLineBasicMaterial?: boolean;
  isLineDashedMaterial?: boolean;
  isPointsMaterial?: boolean;
  isSpriteMaterial?: boolean;
};

function optionalTextureVersionMatches(
  prevTex: Texture | null | undefined,
  prevVer: number | undefined,
  nextTex: Texture | null | undefined,
): boolean {
  const next = nextTex ?? undefined;
  if (prevTex !== next) return false;
  return next === undefined || prevVer === next.version;
}

function existingSecondaryMapsMatch(existing: DirectMaterialEntry, m: ThreeMaterialLike): boolean {
  if (!optionalTextureVersionMatches(existing.lightMap, existing.lightMapVer, m.lightMap)) {
    return false;
  }
  const lmIntensity = m.lightMapIntensity ?? 1.0;
  if (existing.lightMap !== undefined && existing.lightMapIntensity !== lmIntensity) {
    return false;
  }
  const activeBumpMap = m.normalMap == null ? m.bumpMap : null;
  if (!optionalTextureVersionMatches(existing.bumpMap, existing.bumpMapVer, activeBumpMap)) {
    return false;
  }
  const rawBumpScale = m.bumpScale ?? 1.0;
  const bumpScale = Number.isFinite(rawBumpScale) ? rawBumpScale : 1.0;
  if (existing.bumpMap !== undefined && existing.bumpScale !== bumpScale) {
    return false;
  }
  const activeClearcoatMap = (m.clearcoat ?? 0) > 0 ? m.clearcoatMap : null;
  if (
    !optionalTextureVersionMatches(
      existing.clearcoatMap,
      existing.clearcoatMapVer,
      activeClearcoatMap,
    )
  ) {
    return false;
  }
  const specScalar = isLambertMaterial(m) ? 0.0 : (m.specularIntensity ?? 1.0);
  return existing.specIntensityMap === undefined || existing.specIntensityScalar === specScalar;
}

function existingMaterialTexturesMatch(
  existing: DirectMaterialEntry,
  m: ThreeMaterialLike,
  textures: MaterialTextures | undefined,
): boolean {
  if (existing.tslPlan === undefined) {
    if (!optionalTextureVersionMatches(existing.matEnvMap, existing.matEnvMapVer, m.envMap)) {
      return false;
    }
    if (
      !optionalTextureVersionMatches(
        existing.specIntensityMap,
        existing.specIntensityMapVer,
        m.specularIntensityMap,
      )
    ) {
      return false;
    }
    if (!optionalTextureVersionMatches(existing.alphaMap, existing.alphaMapVer, m.alphaMap)) {
      return false;
    }
    if (!optionalTextureVersionMatches(existing.matcapMap, existing.matcapMapVer, m.matcap)) {
      return false;
    }
    if (!existingSecondaryMapsMatch(existing, m)) return false;
  }
  if (textures === undefined) return true;
  return (
    existing.textures.mapTex?.textureId === textures.mapTex?.textureId &&
    existing.textures.normTex?.textureId === textures.normTex?.textureId &&
    existing.textures.mrTex?.textureId === textures.mrTex?.textureId &&
    existing.textures.emTex?.textureId === textures.emTex?.textureId &&
    existing.textures.aoTex?.textureId === textures.aoTex?.textureId
  );
}

function existingMaterialRasterStateMatches(
  existing: DirectMaterialEntry,
  m: ThreeMaterialLike,
  skinned: boolean,
  mirrored: boolean,
  cullOverride: 'back' | 'front' | undefined,
): boolean {
  if (
    existing.skinned !== skinned ||
    existing.depthWrite !== m.depthWrite ||
    existing.depthTest !== m.depthTest ||
    existing.depthBias !== resolveMaterialDepthBiasUnits(m) ||
    existing.depthBiasSlopeScale !== resolveMaterialDepthBiasSlopeScale(m) ||
    existing.alphaToCoverage !== (m.alphaToCoverage === true) ||
    existing.colorWrite !== (m.colorWrite !== false) ||
    existing.mirroredFrontFace !== mirrored
  ) {
    return false;
  }
  const doubleSided = isMaterialDoubleSided(m, m, cullOverride);
  return (
    existing.doubleSided === doubleSided &&
    existing.cullMode === resolveMaterialCullMode(m, doubleSided, mirrored, cullOverride) &&
    existing.shadowCullMode === resolveMaterialShadowCullMode(m, mirrored)
  );
}

function existingMaterialBlendFlagsMatch(
  existing: DirectMaterialEntry,
  m: ThreeMaterialLike,
  usesBlending: boolean,
  blendKey: string,
): boolean {
  const blending = m.blending;
  const transmission = m.transmission ?? 0;
  const transparent = m.transparent === true || usesBlending || transmission > 0;
  const masked = !transparent && m.alphaTest > 0;
  const noBlending =
    blending === NoBlending || (transmission > 0 && m.transparent !== true && !usesBlending);
  return (
    existing.transparent === transparent &&
    existing.additive === (blending === AdditiveBlending) &&
    existing.masked === masked &&
    existing.noBlending === noBlending &&
    existing.blendKey === blendKey
  );
}

function existingMaterialBlendStateMatches(
  existing: DirectMaterialEntry,
  m: ThreeMaterialLike,
): boolean {
  const blending = m.blending;
  if (blending === NoBlending || (blending === NormalBlending && m.transparent !== true)) {
    return existingMaterialBlendFlagsMatch(existing, m, false, 'none');
  }
  if (blending === NormalBlending && m.premultipliedAlpha !== true) {
    return existingMaterialBlendFlagsMatch(existing, m, true, 'normal');
  }
  if (blending === AdditiveBlending && m.premultipliedAlpha !== true) {
    return existingMaterialBlendFlagsMatch(existing, m, true, 'additive');
  }
  const resolved = resolveThreeMaterialBlend(m);
  return existingMaterialBlendFlagsMatch(existing, m, resolved.usesBlending, resolved.blendKey);
}

function existingMaterialStencilStateMatches(
  existing: DirectMaterialEntry,
  m: ThreeMaterialLike,
): boolean {
  if (m.stencilWrite !== true) {
    return (
      existing.stencilWrite === false && existing.stencilRef === 0 && existing.stencilKey === 'none'
    );
  }
  const stencil = resolveThreeMaterialStencil(m);
  return (
    existing.stencilWrite === stencil.stencilWrite &&
    existing.stencilRef === stencil.stencilRef &&
    existing.stencilKey ===
      formatStencilKeyWithBias(
        stencil.stencilKey,
        stencil.stencilWrite,
        existing.depthBias,
        existing.depthBiasSlopeScale,
      )
  );
}

export function existingMaterialStructureMatches(
  existing: DirectMaterialEntry,
  m: ThreeMaterialLike,
  skinned: boolean,
  textures: MaterialTextures | undefined,
  mirrored = false,
  cullOverride?: 'back' | 'front',
): boolean {
  if (!existingMaterialRasterStateMatches(existing, m, skinned, mirrored, cullOverride)) {
    return false;
  }
  const isNormalMaterial = m.isMeshNormalMaterial === true || m.isMeshNormalNodeMaterial === true;
  if (
    existing.isNormalMaterial !== isNormalMaterial ||
    existing.unlit !== (isMaterialUnlit(m) || isNormalMaterial)
  ) {
    return false;
  }
  if (!existingMaterialBlendStateMatches(existing, m)) return false;
  if (!existingMaterialStencilStateMatches(existing, m)) return false;
  if (existing.tslPlan !== undefined && textures === undefined) return true;
  return existingMaterialTexturesMatch(existing, m, textures);
}

function materialTextureRefClean(
  source: Texture | null | undefined,
  bound: MaterialTexture,
): boolean {
  if (source == null) return bound === undefined;
  return (
    bound !== undefined &&
    source === bound.source &&
    (bound.external === true || source.version === bound.version)
  );
}

export function materialTextureRefsClean(
  existing: DirectMaterialEntry,
  m: ThreeMaterialLike,
  externalTexVersion: number,
): boolean {
  if (
    externalTexVersion !== existing.lastExternalTexVer ||
    (m.map?.flipY === true) !== (existing.flipYMap === true)
  ) {
    return false;
  }
  const bound = existing.textures;
  return (
    materialTextureRefClean(m.map, bound.mapTex) &&
    materialTextureRefClean(m.normalMap, bound.normTex) &&
    materialTextureRefClean(m.roughnessMap ?? m.metalnessMap, bound.mrTex) &&
    materialTextureRefClean(m.emissiveMap, bound.emTex) &&
    materialTextureRefClean(m.aoMap, bound.aoTex)
  );
}

function rgbTripleMatches(
  arr: readonly number[],
  color: { readonly r: number; readonly g: number; readonly b: number } | undefined,
  fallback: number,
): boolean {
  if (color !== undefined) {
    return arr[0] === color.r && arr[1] === color.g && arr[2] === color.b;
  }
  return arr[0] === fallback && arr[1] === fallback && arr[2] === fallback;
}

function existingMaterialColorScalarsMatch(
  existing: DirectMaterialEntry,
  m: ThreeMaterialLike,
): boolean {
  if (!rgbTripleMatches(existing.baseColor, m.color, 1)) return false;
  const rawOp = m.opacity;
  if (rawOp !== existing.baseColor[3]) {
    const op = Number.isFinite(rawOp) ? Math.max(0, Math.min(1, rawOp)) : 1;
    if (existing.baseColor[3] !== op) return false;
  }
  const em = m.emissive;
  const ec = existing.emissive;
  if (em === undefined) {
    return ec[0] === 0 && ec[1] === 0 && ec[2] === 0;
  }
  const emI = m.emissiveIntensity ?? 1;
  return ec[0] === em.r * emI && ec[1] === em.g * emI && ec[2] === em.b * emI;
}

function existingMaterialCoreScalarsMatch(
  existing: DirectMaterialEntry,
  m: ThreeMaterialLike,
  isLambert: boolean,
): boolean {
  return (
    existing.roughness === (isLambert ? 1.0 : (m.roughness ?? 0.5)) &&
    existing.metallic === (isLambert ? 0.0 : (m.metalness ?? 0.0)) &&
    existing.alphaCutoff === (m.alphaTest > 0 ? m.alphaTest : 0) &&
    existing.occlusionStrength === (m.aoMapIntensity ?? 1.0)
  );
}

function existingMaterialFlagScalarsMatch(
  existing: DirectMaterialEntry,
  m: ThreeMaterialLike,
): boolean {
  return (
    existing.fog === (m.fog !== false) &&
    existing.vertexColors === (m.vertexColors === true) &&
    existing.flatShading === (m.flatShading === true) &&
    existing.alphaHash === (m.alphaHash === true) &&
    existing.premultipliedAlpha === (m.premultipliedAlpha === true) &&
    (m.map?.flipY === true) === (existing.flipYMap === true)
  );
}

function existingMaterialCoatSheenScalarsMatch(
  existing: DirectMaterialEntry,
  m: ThreeMaterialLike,
): boolean {
  if (!rgbTripleMatches(existing.sheenColor, m.sheenColor, 0)) return false;
  return (
    existing.clearcoat === (m.clearcoat ?? 0.0) &&
    existing.clearcoatRoughness === (m.clearcoatRoughness ?? 0.0) &&
    existing.sheen === (m.sheen ?? 0.0) &&
    existing.sheenRoughness === (m.sheenRoughness ?? 1.0) &&
    existing.ior === (m.ior ?? 1.5) &&
    existing.transmission === (m.transmission ?? 0.0)
  );
}

function existingMaterialSpecularAndNormalScalarsMatch(
  existing: DirectMaterialEntry,
  m: ThreeMaterialLike,
  isLambert: boolean,
): boolean {
  const spc = m.specularColor;
  const espc = existing.specularColor;
  if (spc !== undefined) {
    if (espc[0] !== spc.r || espc[1] !== spc.g || espc[2] !== spc.b) return false;
  } else if (espc[0] !== 1 || espc[1] !== 1 || espc[2] !== 1) {
    return false;
  }
  if (
    existing.anisotropy !== (m.anisotropy ?? 0.0) ||
    existing.anisotropyRotation !== (m.anisotropyRotation ?? 0.0) ||
    existing.specularIntensity !== (isLambert ? 0.0 : (m.specularIntensity ?? 1.0))
  ) {
    return false;
  }
  const nsX = m.normalScale?.x ?? 1.0;
  const nsY = m.normalScale?.y ?? nsX;
  if (existing.normalScale !== nsX || existing.normalScaleY !== nsY) return false;
  return existing.envMapIntensity === resolveEffectiveEnvMapIntensity(m);
}

export function packAlphaMapUvParams(alphaMap: Texture | undefined): Float32Array {
  const extraParams = new Float32Array(8);
  packTextureUvTransform(alphaMap, extraParams, 1);
  return extraParams;
}

export function packMaterialExtExtraParams(
  envCube: ResolvedDirectEnvCubemap | undefined,
  specMap: Texture | undefined,
  hasSpecTex: boolean,
  aoMap: Texture | null | undefined,
  specScalar: number,
  hasCustomAoUv: boolean,
): Float32Array {
  const extraParams = new Float32Array(hasCustomAoUv ? 20 : hasSpecTex ? 12 : 4);
  extraParams[0] = envCube !== undefined ? 1.0 : 0.0;
  extraParams[1] = envCube !== undefined ? Math.max(0, envCube.mipCount - 1) : 0.0;
  extraParams[2] = envCube?.prefiltered ? 1.0 : 0.0;
  extraParams[3] = specScalar;
  if (hasSpecTex) {
    packTextureUvTransform(specMap, extraParams, 4);
  }
  if (hasCustomAoUv) {
    packTextureUvTransform(aoMap, extraParams, 12);
  }
  return extraParams;
}

export function applyMaterialRasterOverridesToKernelInput(
  base: KernelStandardMaterialInput,
  props: ExtractedMaterialProps,
): KernelStandardMaterialInput {
  if (
    props.depthBias === undefined &&
    props.depthBiasSlopeScale === undefined &&
    props.depthBiasClamp === undefined &&
    !props.stencilWrite
  ) {
    return base;
  }
  return {
    ...base,
    ...(props.depthBias === undefined ? {} : { depthBias: props.depthBias }),
    ...(props.depthBiasSlopeScale === undefined
      ? {}
      : { depthBiasSlopeScale: props.depthBiasSlopeScale }),
    ...(props.depthBiasClamp === undefined ? {} : { depthBiasClamp: props.depthBiasClamp }),
    ...(props.stencilWrite ? { stencilRef: props.stencilRef } : {}),
  };
}

export function existingMaterialScalarsMatch(
  existing: DirectMaterialEntry,
  m: ThreeMaterialLike,
): boolean {
  if (!existingMaterialColorScalarsMatch(existing, m)) return false;
  const isLambert = m.isMeshLambertMaterial === true || m.isMeshLambertNodeMaterial === true;
  if (!existingMaterialCoreScalarsMatch(existing, m, isLambert)) return false;
  if (!existingMaterialFlagScalarsMatch(existing, m)) return false;
  if (!existingMaterialCoatSheenScalarsMatch(existing, m)) return false;
  if (!existingMaterialSpecularAndNormalScalarsMatch(existing, m, isLambert)) return false;
  return materialUvTransformMatches(existing.uvTransform, m);
}
