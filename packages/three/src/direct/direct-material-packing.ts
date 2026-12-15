// Material property extraction, UV transforms, and dirty-state comparison for Direct-to-RenderKernel.

import {
  type BufferId,
  type KernelDepthStencilDesc,
  type KernelStandardMaterialCustomBinding,
  type KernelStandardMaterialInput,
  type MaterialId,
  OBJ_FLAG_MASKED,
  OBJ_FLAG_TRANSPARENT,
  OBJ_FLAG_VISIBLE,
  type SamplerId,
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
import type { DirectNodeSurfacePlan, TrackedUniformNode } from './direct-node-surface';
import {
  type DirectTextureEntry,
  packTextureUvTransform,
  type ResolvedDirectEnvCubemap,
} from './direct-texture-packing';

const tempColor = new Color();

export interface DirectCachedStorageBufferRef {
  bufferId: BufferId;
  byteLength: number;
  version: number;
  lastCheckedEpoch: number;
}

export interface DirectCachedCustomAttrBufferRef {
  bufferId: BufferId;
  byteLength: number;
  readonly slotNames: readonly string[];
  versions: number[];
  lastCheckedEpoch: number;
}

export const MAT_CLASS_LAMBERT = 1;
export const MAT_CLASS_UNLIT = 2;
export const MAT_CLASS_NORMAL = 4;
export const MAT_CLASS_FORCE_DOUBLE_SIDE = 8;
export const MAT_CLASS_PHYSICAL = 16;
export const MAT_CLASS_STANDARD_NON_PHYSICAL = 32;

export const MAT_STEADY_STENCIL = 1;
export const MAT_STEADY_REFLECTORS = 2;
export const MAT_STEADY_TRANSPARENT = 4;
export const MAT_STEADY_CUSTOM_BLEND = 8;
export const MAT_STEADY_TRANSMISSION = 16;
export const MAT_STEADY_OBJ_REF = 32;

export interface BoundMaterialTexture {
  readonly tex: Texture;
  version: number;
  gpuGen: number;
  readonly isPrimaryMap: boolean;
  readonly flipY: boolean;
  readonly envSrc?: Texture | undefined;
  /**
   * Owner object + property key holding this already-bound non-null texture reference
   * (e.g. `(material, 'map')` or `(textureNode, 'value')`). Unbound null slots are never scanned.
   */
  readonly refOwner?: Record<string, unknown> | undefined;
  readonly refProp?: string | undefined;
}

export interface DirectMaterialEntry extends ExtractedMaterialProps {
  readonly key: string;
  materialId: MaterialId;
  skinned: boolean;
  cullOverride?: 'back' | 'front' | undefined;
  rawSide?: number | undefined;
  rawShadowSide?: number | null | undefined;
  /** Last observed `material.version` (`material.needsUpdate = true` contract). */
  lastMaterialVersion: number;
  queue: number;
  samplerKey?: string | undefined;
  canDiscard?: boolean | undefined;
  tslCanDiscard?: boolean | undefined;
  samplerId?: SamplerId | undefined;
  textures: MaterialTextures;
  flipYMap?: boolean | undefined;
  lastExternalTexVer: number;
  /** Deduplicated textures bound to this material (standard + TSL) for O(K) version/gen checks. */
  boundTextures?: readonly BoundMaterialTexture[] | undefined;
  tslPlan?: DirectNodeSurfacePlan | undefined;
  tslAttrSigId?: number | undefined;
  tslShaderKey?: string | undefined;
  tslExtraParams?: Float32Array | undefined;
  /** Scene-level deduplicated dynamic `UniformNode` trackers referenced by this entry. */
  trackedUniformNodes?: readonly TrackedUniformNode[] | undefined;
  /** Frame epoch when `tslExtraParams` was last synced with `trackedUniformNodes`. */
  lastTslUniformSyncEpoch?: number | undefined;
  /** Last `elapsedSeconds` packed when the plan references `frame-time`. */
  lastPackedElapsedSeconds?: number | undefined;
  /** True when `auxReaders` only read bound textures currently at default UV & initial `flipY`. */
  tslAuxTexDefaultOnly?: boolean | undefined;
  tslTexRefs?: readonly (Texture | undefined)[] | undefined;
  tslStorageIds?: readonly (BufferId | undefined)[] | undefined;
  tslCustomAttrGeometry?: BufferGeometry | undefined;
  tslCustomBindings?: readonly KernelStandardMaterialCustomBinding[] | undefined;
  tslFailedRootsSnapshot?: readonly unknown[] | undefined;
  matEnvCubeShaderKey?: string | undefined;
  customShadowShaderKey?: string | undefined;
  matEnvCubeExtraParams?: Float32Array | undefined;
  matEnvCubeBindings?: readonly KernelStandardMaterialCustomBinding[] | undefined;
  matEnvMap?: Texture | null | undefined;
  specIntensityMap?: Texture | null | undefined;
  specIntensityScalar?: number | undefined;
  alphaMap?: Texture | null | undefined;
  matcapMap?: Texture | null | undefined;
  lightMap?: Texture | null | undefined;
  lightMapIntensity?: number | undefined;
  bumpMap?: Texture | null | undefined;
  bumpScale?: number | undefined;
  clearcoatMap?: Texture | null | undefined;
  clearcoatMapVer?: number | undefined;
  customDepthPrepassShaderKey?: string | undefined;
  customScreenShadowShaderKey?: string | undefined;
  customDeferredGbufferShaderKey?: string | undefined;
  forwardOnlyInDeferred?: boolean | undefined;
  overridesTransmission?: boolean | undefined;
  waveESignature?: string | undefined;
  waveETexRefs?: readonly (Texture | undefined)[] | undefined;
  waveETexVers?: readonly number[] | undefined;
  lastCheckedEpoch: number;
  cachedSetupEnvFn: unknown;
  /** Bitfield: bit 0 = populated, bit 1 = hasEnvNode, bit 2 = disablesSceneEnv. */
  cachedSetupEnvFlags: number;
  uvSnapTex: Texture | null | undefined;
  uvSnapNums: Float64Array | undefined;
  /** Immutable Three.js material class bitmask (`MAT_CLASS_*`). */
  matClassBits: number;
  /** Cached primary UV channel (`0..3`), refreshed once per material per frame. */
  uvChannel: number;
  /** Cached two-pass double-side transparent flag, refreshed once per material per frame. */
  twoPassDoubleSide: boolean;
  /** Precomputed `OBJ_FLAG_VISIBLE | TRANSPARENT | MASKED` flags for steady mesh sync. */
  steadyBaseFlags: number;
  /** Precomputed bitmask of special steady-path hooks (`MAT_STEADY_*`). */
  steadySpecialMask: number;
  /**
   * Cached classification for static-retention contract:
   * - `0` / `undefined`: unknown
   * - `1`: static-safe (any version-tracked DataTexture/CanvasTexture lives in `staticMonitoredTextures`)
   * - `2`: uniform-only dynamic (`uniform-node` / `frame-time` / `camera-matrix`, fast extra-param refresh)
   * - `3`: full dynamic (viewport depth/color, lightsOverride, reflectors, storage buffers, updateNodes, or video/RT textures)
   */
  staticDynamicFlag?: 0 | 1 | 2 | 3 | undefined;
  /** Deduplicated version-tracked textures (`DataTexture` / `CanvasTexture`) bound by this material entry. */
  staticMonitoredTextures?:
    | readonly { readonly tex: Texture; version: number; gpuGen: number }[]
    | undefined;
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
  toneMapped: boolean;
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
  rawTransmission: number;
  thickness: number;
  attenuationColor: [number, number, number];
  attenuationDistance: number;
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
    m.aoMap ??
    m.gradientMap ??
    m.specularMap ??
    m.clearcoatMap ??
    m.sheenColorMap ??
    m.iridescenceMap ??
    m.anisotropyMap ??
    m.transmissionMap ??
    m.bumpMap ??
    m.displacementMap
  );
}

function extractMaterialUvTransform(
  m: ThreeMaterialLike,
): [number, number, number, number, number, number] {
  const transform: [number, number, number, number, number, number] = [1, 0, 0, 1, 0, 0];
  packTextureUvTransform(primaryMaterialTexture(m), transform);
  return transform;
}

function hasIdentityAutoUvInputs(tex: Texture): boolean {
  return (
    tex.offset.x === 0 &&
    tex.offset.y === 0 &&
    tex.repeat.x === 1 &&
    tex.repeat.y === 1 &&
    tex.rotation === 0 &&
    tex.center.x === 0 &&
    tex.center.y === 0
  );
}

function identityUvMatrix(elements: ArrayLike<number>): boolean {
  return (
    elements[0] === 1 &&
    elements[4] === 1 &&
    elements[8] === 1 &&
    elements[1] === 0 &&
    elements[2] === 0 &&
    elements[3] === 0 &&
    elements[5] === 0 &&
    elements[6] === 0 &&
    elements[7] === 0
  );
}

function storedUvMatrixMatches(prev: ArrayLike<number>, matrix: ArrayLike<number>): boolean {
  return (
    prev[0] === matrix[0] &&
    prev[1] === matrix[1] &&
    prev[2] === matrix[3] &&
    prev[3] === matrix[4] &&
    prev[4] === matrix[6] &&
    prev[5] === matrix[7]
  );
}

function hasIdentityStoredUvMatrix(prev: ArrayLike<number>): boolean {
  return (
    prev[0] === 1 &&
    prev[1] === 0 &&
    prev[2] === 0 &&
    prev[3] === 1 &&
    prev[4] === 0 &&
    prev[5] === 0
  );
}

function snapshotUvInputsMatch(existing: DirectMaterialEntry, tex: Texture): boolean {
  const inputs = existing.uvSnapNums;
  return (
    existing.uvSnapTex === tex &&
    inputs !== undefined &&
    inputs[0] === tex.offset.x &&
    inputs[1] === tex.offset.y &&
    inputs[2] === tex.repeat.x &&
    inputs[3] === tex.repeat.y &&
    inputs[4] === tex.rotation &&
    inputs[5] === tex.center.x &&
    inputs[6] === tex.center.y
  );
}

export function snapshotMaterialUvTransformInputs(
  existing: DirectMaterialEntry,
  material: ThreeMaterialLike,
): void {
  const tex = primaryMaterialTexture(material);
  if (tex == null || !tex.matrixAutoUpdate || hasIdentityAutoUvInputs(tex)) {
    existing.uvSnapTex = null;
    return;
  }
  existing.uvSnapNums ??= new Float64Array(7);
  const inputs = existing.uvSnapNums;
  existing.uvSnapTex = tex;
  inputs[0] = tex.offset.x;
  inputs[1] = tex.offset.y;
  inputs[2] = tex.repeat.x;
  inputs[3] = tex.repeat.y;
  inputs[4] = tex.rotation;
  inputs[5] = tex.center.x;
  inputs[6] = tex.center.y;
}

function materialUvTransformMatches(
  existing: DirectMaterialEntry,
  material: ThreeMaterialLike,
): boolean {
  const prev = existing.uvTransform;
  const tex = primaryMaterialTexture(material);
  if (tex == null) {
    existing.uvSnapTex = null;
    return hasIdentityStoredUvMatrix(prev);
  }
  const matrix = tex.matrix.elements;
  if (!tex.matrixAutoUpdate) return storedUvMatrixMatches(prev, matrix);
  if (
    storedUvMatrixMatches(prev, matrix) &&
    (snapshotUvInputsMatch(existing, tex) ||
      (hasIdentityAutoUvInputs(tex) && identityUvMatrix(matrix)))
  ) {
    return true;
  }
  tex.updateMatrix();
  if (!storedUvMatrixMatches(prev, matrix)) return false;
  snapshotMaterialUvTransformInputs(existing, material);
  return true;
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
  preserveOpaqueAlpha = false,
) {
  const blend = resolveThreeMaterialBlend(material, preserveOpaqueAlpha);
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
  const rawTrans = m.transmission ?? 0;
  const hasNodeTrans = m.transmissionNode != null || m.backdropNode != null;
  const hasEffTrans = rawTrans > 0 || hasNodeTrans;
  const isShadowCatcher = m.isShadowMaterial === true;
  const transparent =
    material.transparent === true || blend.usesBlending || hasEffTrans || isShadowCatcher;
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
    toneMapped: material.toneMapped !== false,
    vertexColors: material.vertexColors === true,
    flatShading: m.flatShading === true,
    alphaHash: material.alphaHash === true,
    alphaToCoverage: material.alphaToCoverage === true,
    premultipliedAlpha: material.premultipliedAlpha === true,
    noBlending:
      material.blending === NoBlending ||
      (hasEffTrans && material.transparent !== true && !blend.usesBlending && !isShadowCatcher),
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

function extractTransmissionSurfaceProps(m: ThreeMaterialLike) {
  const rawTransmission = m.transmission ?? 0.0;
  const hasNodeTrans = m.transmissionNode != null || m.backdropNode != null;
  const attenuationColor: [number, number, number] =
    m.attenuationColor !== undefined
      ? [m.attenuationColor.r, m.attenuationColor.g, m.attenuationColor.b]
      : [1, 1, 1];
  const rawDist = m.attenuationDistance;
  return {
    rawTransmission,
    transmission: rawTransmission > 0 ? rawTransmission : hasNodeTrans ? 1.0 : 0.0,
    thickness: m.thickness ?? 0.0,
    attenuationColor,
    attenuationDistance: rawDist !== undefined && Number.isFinite(rawDist) ? rawDist : 1e6,
  };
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
    ...extractTransmissionSurfaceProps(m),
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
  preserveOpaqueAlpha = false,
): ExtractedMaterialProps {
  const m = material as ThreeMaterialLike;
  const col = m.color !== undefined ? tempColor.copy(m.color) : tempColor.setRGB(1, 1, 1);
  const opacity = Number.isFinite(material.opacity)
    ? Math.max(0, Math.min(1, material.opacity))
    : 1;
  const emIntensity = m.emissiveIntensity ?? 1;
  const em = m.emissive;
  const flags = extractMaterialStateFlags(material, m, mirrored, cullOverride, preserveOpaqueAlpha);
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
  toneMapped?: boolean;
  flatShading?: boolean;
  map?: Texture | null;
  normalMap?: Texture | null;
  roughnessMap?: Texture | null;
  metalnessMap?: Texture | null;
  emissiveMap?: Texture | null;
  aoMap?: Texture | null;
  isMeshPhysicalMaterial?: boolean;
  isMeshPhysicalNodeMaterial?: boolean;
  isMeshStandardMaterial?: boolean;
  isMeshStandardNodeMaterial?: boolean;
  isMeshBasicMaterial?: boolean;
  isMeshBasicNodeMaterial?: boolean;
  isMeshLambertMaterial?: boolean;
  isMeshLambertNodeMaterial?: boolean;
  isMeshMatcapMaterial?: boolean;
  isMeshNormalMaterial?: boolean;
  isMeshNormalNodeMaterial?: boolean;
  gradientMap?: Texture | null;
  specularMap?: Texture | null;
  sheenColorMap?: Texture | null;
  iridescenceMap?: Texture | null;
  anisotropyMap?: Texture | null;
  transmissionMap?: Texture | null;
  displacementMap?: Texture | null;
  thickness?: number;
  attenuationColor?: Color;
  attenuationDistance?: number;
  transmissionNode?: unknown;
  backdropNode?: unknown;
  isShadowMaterial?: boolean;
  isMeshPhongMaterial?: boolean;
  isMeshToonMaterial?: boolean;
  isMeshDepthMaterial?: boolean;
  isMeshDistanceMaterial?: boolean;
  isLineBasicMaterial?: boolean;
  isLineDashedMaterial?: boolean;
  isPointsMaterial?: boolean;
  isSpriteMaterial?: boolean;
};

function canUseStandardNonPhysicalMaterialClass(
  m: ThreeMaterialLike,
  props: ExtractedMaterialProps,
  isLambert: boolean,
): boolean {
  const standard =
    m.isMeshStandardMaterial === true ||
    m.isMeshStandardNodeMaterial === true ||
    m.isMeshBasicMaterial === true ||
    m.isMeshBasicNodeMaterial === true ||
    isLambert;
  return standard && hasDefaultPhysicalMaterialParams(m, props, isLambert);
}

function hasDefaultPhysicalMaterialParams(
  m: ThreeMaterialLike,
  props: ExtractedMaterialProps,
  isLambert: boolean,
): boolean {
  return (
    props.clearcoat === 0 &&
    props.clearcoatRoughness === 0 &&
    props.sheen === 0 &&
    props.sheenColor[0] === 0 &&
    props.sheenColor[1] === 0 &&
    props.sheenColor[2] === 0 &&
    props.sheenRoughness === 1.0 &&
    props.ior === 1.5 &&
    props.transmission === 0 &&
    props.anisotropy === 0 &&
    props.anisotropyRotation === 0 &&
    props.specularIntensity === (isLambert ? 0.0 : 1.0) &&
    m.specularIntensityMap == null &&
    m.clearcoatMap == null
  );
}

export function computeMaterialClassBits(
  m: ThreeMaterialLike,
  props: ExtractedMaterialProps,
): number {
  let bits = 0;
  const isLambert = m.isMeshLambertMaterial === true || m.isMeshLambertNodeMaterial === true;
  if (isLambert) bits |= MAT_CLASS_LAMBERT;
  const isNormal = m.isMeshNormalMaterial === true || m.isMeshNormalNodeMaterial === true;
  if (isNormal) bits |= MAT_CLASS_NORMAL;
  const forceDouble =
    m.isSpriteMaterial === true ||
    m.isLineBasicMaterial === true ||
    m.isLineDashedMaterial === true ||
    m.isPointsMaterial === true;
  if (forceDouble) bits |= MAT_CLASS_FORCE_DOUBLE_SIDE;
  if (
    isNormal ||
    forceDouble ||
    m.isMeshBasicMaterial === true ||
    m.isMeshBasicNodeMaterial === true
  ) {
    bits |= MAT_CLASS_UNLIT;
  }
  const isPhysical = m.isMeshPhysicalMaterial === true || m.isMeshPhysicalNodeMaterial === true;
  if (isPhysical) {
    bits |= MAT_CLASS_PHYSICAL;
  } else if (canUseStandardNonPhysicalMaterialClass(m, props, isLambert)) {
    bits |= MAT_CLASS_STANDARD_NON_PHYSICAL;
  }
  return bits;
}

export function computeMaterialUvChannelFast(m: ThreeMaterialLike): number {
  const map = m.map;
  if (map != null) {
    const ch = (map as Texture & { readonly channel?: number }).channel ?? 0;
    return ch > 0 && ch <= 3 ? ch : 0;
  }
  const ch =
    (m.alphaMap as (Texture & { readonly channel?: number }) | null | undefined)?.channel ??
    (m.normalMap as (Texture & { readonly channel?: number }) | null | undefined)?.channel ??
    (m.roughnessMap as (Texture & { readonly channel?: number }) | null | undefined)?.channel ??
    (m.metalnessMap as (Texture & { readonly channel?: number }) | null | undefined)?.channel ??
    (m.emissiveMap as (Texture & { readonly channel?: number }) | null | undefined)?.channel ??
    (m.aoMap as (Texture & { readonly channel?: number }) | null | undefined)?.channel ??
    0;
  return ch > 0 && ch <= 3 ? ch : 0;
}

export function syncMaterialDerivedSteadyFields(
  entry: DirectMaterialEntry,
  m: ThreeMaterialLike,
): void {
  entry.uvChannel = computeMaterialUvChannelFast(m);
  entry.twoPassDoubleSide =
    m.side === DoubleSide && entry.transparent && m.forceSinglePass !== true;
  const discardMasked = !entry.transparent && (entry.masked || entry.alphaHash);
  entry.steadyBaseFlags =
    OBJ_FLAG_VISIBLE |
    (entry.transparent ? OBJ_FLAG_TRANSPARENT : 0) |
    (discardMasked ? OBJ_FLAG_MASKED : 0);
  const plan = entry.tslPlan;
  entry.steadySpecialMask =
    (entry.stencilWrite ? MAT_STEADY_STENCIL : 0) |
    (plan !== undefined && plan.reflectors.length > 0 ? MAT_STEADY_REFLECTORS : 0) |
    (entry.transparent ? MAT_STEADY_TRANSPARENT : 0) |
    (entry.blendState !== undefined ? MAT_STEADY_CUSTOM_BLEND : 0) |
    (entry.transmission > 0 ||
    (m as { readonly transmissionNode?: unknown }).transmissionNode != null
      ? MAT_STEADY_TRANSMISSION
      : 0) |
    (plan?.objectRefProp !== undefined ? MAT_STEADY_OBJ_REF : 0);
}

function hasAllExistingAuxiliaryBindings(
  existing: DirectMaterialEntry,
  m: ThreeMaterialLike,
): boolean {
  if (existing.matEnvMap == null && m.envMap != null) return false;
  if (existing.alphaMap == null && m.alphaMap != null) return false;
  if (existing.matcapMap == null && m.matcap != null) return false;
  if (existing.specIntensityMap == null && m.specularIntensityMap != null) return false;
  if (existing.lightMap == null && m.lightMap != null) return false;
  if (existing.bumpMap == null && m.normalMap == null && m.bumpMap != null) return false;
  if (existing.clearcoatMap == null && (m.clearcoat ?? 0) > 0 && m.clearcoatMap != null)
    return false;
  return true;
}

function existingMaterialTexturesMatch(
  existing: DirectMaterialEntry,
  m: ThreeMaterialLike,
  textures: MaterialTextures | undefined,
): boolean {
  if (
    existing.tslPlan === undefined &&
    existing.waveESignature === undefined &&
    !hasAllExistingAuxiliaryBindings(existing, m)
  ) {
    return false;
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

export function materialTextureSourcesMatch(
  bound: MaterialTextures,
  m: ThreeMaterialLike,
): boolean {
  return (
    (m.map ?? undefined) === bound.mapTex?.source &&
    (m.normalMap ?? undefined) === bound.normTex?.source &&
    (m.roughnessMap ?? m.metalnessMap ?? undefined) === bound.mrTex?.source &&
    (m.emissiveMap ?? undefined) === bound.emTex?.source &&
    (m.aoMap ?? undefined) === bound.aoTex?.source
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
    (m.polygonOffset === true
      ? existing.depthBias !== resolveMaterialDepthBiasUnits(m) ||
        existing.depthBiasSlopeScale !== resolveMaterialDepthBiasSlopeScale(m)
      : existing.depthBias !== undefined || existing.depthBiasSlopeScale !== undefined) ||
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
  const rawTrans = m.transmission ?? 0;
  const hasEffTrans = rawTrans > 0 || m.transmissionNode != null || m.backdropNode != null;
  const isShadowCatcher = m.isShadowMaterial === true;
  const transparent = m.transparent === true || usesBlending || hasEffTrans || isShadowCatcher;
  const masked = !transparent && m.alphaTest > 0;
  const noBlending =
    blending === NoBlending ||
    (hasEffTrans && m.transparent !== true && !usesBlending && !isShadowCatcher);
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
  preserveOpaqueAlpha: boolean,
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
  const resolved = resolveThreeMaterialBlend(m, preserveOpaqueAlpha);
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
  preserveOpaqueAlpha = false,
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
  if (!existingMaterialBlendStateMatches(existing, m, preserveOpaqueAlpha)) return false;
  if (existing.alphaCutoff > 0 !== m.alphaTest > 0) return false;
  if (!existingMaterialStencilStateMatches(existing, m)) return false;
  if (existing.tslPlan !== undefined && textures === undefined) return true;
  return existingMaterialTexturesMatch(existing, m, textures);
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
    existing.rawTransmission === (m.transmission ?? 0.0) &&
    existing.thickness === (m.thickness ?? 0.0)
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

export function existingMaterialScalarsMatch(
  existing: DirectMaterialEntry,
  m: ThreeMaterialLike,
): boolean {
  if (!existingMaterialColorScalarsMatch(existing, m)) return false;
  const isLambert = m.isMeshLambertMaterial === true || m.isMeshLambertNodeMaterial === true;
  if (!existingMaterialCoreScalarsMatch(existing, m, isLambert)) return false;
  if (existing.toneMapped !== (m.toneMapped !== false)) return false;
  if (!existingMaterialFlagScalarsMatch(existing, m)) return false;
  if (!existingMaterialCoatSheenScalarsMatch(existing, m)) return false;
  if (!existingMaterialSpecularAndNormalScalarsMatch(existing, m, isLambert)) return false;
  if (
    existing.tslPlan !== undefined &&
    (!existing.masked || existing.tslPlan.shadowWgsl !== undefined)
  ) {
    return true;
  }
  return materialUvTransformMatches(existing, m);
}

export function collectUnboundMaterialTextures(
  bound: MaterialTextures,
  material: ThreeMaterialLike,
  reasons: string[],
): void {
  if (bound.mapTex === undefined && material.map != null) reasons.push('map added (null -> tex)');
  if (bound.normTex === undefined && material.normalMap != null) {
    reasons.push('normalMap added (null -> tex)');
  }
  if (bound.mrTex === undefined && (material.roughnessMap ?? material.metalnessMap) != null) {
    reasons.push('roughnessMap/metalnessMap added (null -> tex)');
  }
  if (bound.emTex === undefined && material.emissiveMap != null) {
    reasons.push('emissiveMap added (null -> tex)');
  }
  if (bound.aoTex === undefined && material.aoMap != null)
    reasons.push('aoMap added (null -> tex)');
}
