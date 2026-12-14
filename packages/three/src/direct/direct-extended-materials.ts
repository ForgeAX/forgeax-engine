// Wave E unified Tier-1 physical multi-map, multi-UV (uv0..uv7), deduplicated per-slot sampler,
// iridescence, and specialized Three.js material shader compiler (MeshPhongMaterial,
// MeshToonMaterial, standalone MeshDepthMaterial, MeshDistanceMaterial, ShadowMaterial,
// and WGSL ShaderMaterial / RawShaderMaterial) for Direct-to-RenderKernel 4-BGL execution.

import {
  type BufferId,
  buildForwardDepthPrepassCustomWgsl,
  buildKernel4BglCustomShadowWgsl,
  buildKernel4BglCustomSurfaceWgsl,
  type Kernel4BglCustomSurfaceOptions,
  type Kernel4BglCustomVarying,
  type KernelCustomMaterialLayoutEntry,
  type KernelPrimitiveTopology,
  type KernelStandardCustomShaderOptions,
  type KernelStandardMaterialCustomBinding,
  packTier1UvTransformSlot,
  resolveStandardMaterialTextureTier,
  STANDARD_UV_TRANSFORM_STRIDE_FLOATS,
  StandardMaterialTextureSlot,
} from '@forgeax/engine-render-kernel';
import type { BufferGeometry, Color, Texture } from 'three/src/Three.Core.js';
import { isWgslShaderMaterial } from './direct-compat-ledger';
import type {
  ExtractedMaterialProps,
  MaterialTextures,
  ThreeMaterialLike,
} from './direct-material-packing';
import { pipelineStateShaderSuffix } from './direct-multi-uv-maps';
import type { DirectCustomAttrBinding } from './direct-node-surface';
import { FORGEAX_IRIDESCENCE_HELPER_WGSL } from './direct-node-surface-slots';
import type { DirectTextureEntry, ResolvedDirectEnvCubemap } from './direct-texture-packing';

export interface ExtendedMaterialCacheHost {
  readonly renderer: {
    readonly supportsScene4Bgl: boolean;
    registerCustomShader(
      key: string,
      wgsl: string,
      options: KernelStandardCustomShaderOptions,
    ): { readonly ok: boolean };
  };
  readonly registeredShaders: Set<string>;
  ensureTexture(texture: Texture | null | undefined): DirectTextureEntry | undefined;
  ensureSamplerKeyForTexture(texture: Texture | null | undefined): string | undefined;
  ensureEnvironmentCubemap(texture: Texture): ResolvedDirectEnvCubemap | undefined;
  ensureCustomAttrBuffer(
    geometry: BufferGeometry | undefined,
    binding: DirectCustomAttrBinding,
  ): BufferId | undefined;
}

export interface WaveEExtendedMaterialSetup {
  readonly shaderKey: string;
  readonly shadowShaderKey?: string | undefined;
  readonly depthPrepassShaderKey?: string | undefined;
  readonly forwardOnlyInDeferred: boolean;
  readonly overridesTransmission?: boolean | undefined;
  readonly extraParams: Float32Array;
  readonly customBindings: readonly KernelStandardMaterialCustomBinding[];
  readonly waveESignature: string;
  readonly waveETexRefs: readonly (Texture | undefined)[];
  readonly waveETexVers: readonly number[];
}

type ShadingKind =
  | 'physical'
  | 'phong'
  | 'toon'
  | 'depth'
  | 'distance'
  | 'shadow-catcher'
  | 'wgsl-shader';

interface ActiveExtSlot {
  readonly id: string;
  readonly contractSlot: number;
  readonly tex: Texture;
  readonly texKey: string;
  readonly samplerKey: string | undefined;
  readonly uvChannel: number;
  readonly vertexVisible: boolean;
}

type ExtThreeMat = ThreeMaterialLike & {
  readonly isMeshPhongMaterial?: boolean;
  readonly isMeshToonMaterial?: boolean;
  readonly isMeshDepthMaterial?: boolean;
  readonly isMeshDistanceMaterial?: boolean;
  readonly isShadowMaterial?: boolean;
  readonly isShaderMaterial?: boolean;
  readonly isRawShaderMaterial?: boolean;
  readonly specular?: Color;
  readonly shininess?: number;
  readonly specularMap?: Texture | null;
  readonly gradientMap?: Texture | null;
  readonly depthPacking?: number;
  readonly referencePosition?: { readonly x: number; readonly y: number; readonly z: number };
  readonly nearDistance?: number;
  readonly farDistance?: number;
  readonly iridescence?: number;
  readonly iridescenceIOR?: number;
  readonly iridescenceThicknessMinimum?: number;
  readonly iridescenceThicknessMaximum?: number;
  readonly iridescenceThicknessRange?: readonly [number, number];
  readonly iridescenceMap?: Texture | null;
  readonly iridescenceThicknessMap?: Texture | null;
  readonly clearcoatRoughnessMap?: Texture | null;
  readonly clearcoatNormalMap?: Texture | null;
  readonly clearcoatNormalScale?: { readonly x?: number; readonly y?: number };
  readonly sheenColorMap?: Texture | null;
  readonly sheenRoughnessMap?: Texture | null;
  readonly anisotropyMap?: Texture | null;
  readonly specularColorMap?: Texture | null;
  readonly transmissionMap?: Texture | null;
  readonly thicknessMap?: Texture | null;
  readonly thickness?: number;
  readonly attenuationColor?: Color;
  readonly attenuationDistance?: number;
  readonly displacementMap?: Texture | null;
  readonly displacementScale?: number;
  readonly displacementBias?: number;
  readonly vertexShader?: string;
  readonly fragmentShader?: string;
  readonly uniforms?: Readonly<Record<string, { value: unknown } | undefined>>;
};

function hashExtKey(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

function classifyShadingKind(m: ExtThreeMat): ShadingKind | undefined {
  if (isWgslShaderMaterial(m as unknown as Readonly<Record<string, unknown>>)) return 'wgsl-shader';
  if (m.isMeshPhongMaterial === true) return 'phong';
  if (m.isMeshToonMaterial === true) return 'toon';
  if (m.isMeshDepthMaterial === true) return 'depth';
  if (m.isMeshDistanceMaterial === true) return 'distance';
  if (m.isShadowMaterial === true) return 'shadow-catcher';
  if (needsWaveEPhysicalTier1(m)) return 'physical';
  return undefined;
}

function hasAnyTier1PhysicalMap(m: ExtThreeMat): boolean {
  return (
    m.clearcoatRoughnessMap != null ||
    m.clearcoatNormalMap != null ||
    m.sheenColorMap != null ||
    m.sheenRoughnessMap != null ||
    m.iridescenceMap != null ||
    m.iridescenceThicknessMap != null ||
    m.anisotropyMap != null ||
    m.specularColorMap != null ||
    m.transmissionMap != null ||
    m.thicknessMap != null ||
    m.displacementMap != null ||
    (m.roughnessMap != null && m.metalnessMap != null && m.roughnessMap !== m.metalnessMap)
  );
}

function countLegacyAuxFeatures(m: ExtThreeMat): number {
  let n = 0;
  if (m.alphaMap != null) n++;
  if (m.envMap != null || m.specularIntensityMap != null) n++;
  if (m.lightMap != null) n++;
  if (m.bumpMap != null || m.clearcoatMap != null) n++;
  return n;
}

function hasHighUvChannel(m: ExtThreeMat): boolean {
  const candidates = [
    m.map,
    m.normalMap,
    m.roughnessMap,
    m.metalnessMap,
    m.emissiveMap,
    m.aoMap,
    m.alphaMap,
    m.bumpMap,
    m.clearcoatMap,
    m.lightMap,
    m.specularIntensityMap,
  ];
  for (let i = 0; i < candidates.length; i++) {
    const ch = candidates[i]?.channel ?? 0;
    if (ch >= 2) return true;
  }
  return false;
}

export function needsWaveEPhysicalTier1(raw: ThreeMaterialLike): boolean {
  const m = raw as ExtThreeMat;
  if ((m.iridescence ?? 0) > 0) return true;
  if (hasAnyTier1PhysicalMap(m)) return true;
  if (countLegacyAuxFeatures(m) > 1) return true;
  return hasHighUvChannel(m);
}

function readTexMatrixAndOffset(tex: Texture | null | undefined): {
  readonly mat2: readonly [number, number, number, number];
  readonly off: readonly [number, number];
  readonly channel: number;
  readonly flipY: boolean;
} {
  if (tex == null) {
    return { mat2: [1, 0, 0, 1], off: [0, 0], channel: 0, flipY: false };
  }
  if (tex.matrixAutoUpdate) tex.updateMatrix();
  const e = tex.matrix.elements;
  return {
    mat2: [e[0] ?? 1, e[1] ?? 0, e[3] ?? 0, e[4] ?? 1],
    off: [e[6] ?? 0, e[7] ?? 0],
    channel: Math.max(0, Math.min(7, tex.channel ?? 0)),
    flipY: tex.flipY === true,
  };
}

function resolveAvailableUvChannel(ch: number, geometry?: BufferGeometry): number {
  if (ch <= 0) return 0;
  if (geometry === undefined) return ch;
  return geometry.getAttribute(`uv${ch}`) !== undefined ? ch : 0;
}

const EXT_SLOT_CANDIDATES: readonly {
  readonly id: string;
  readonly prop: keyof ExtThreeMat;
  readonly slot: number;
  readonly vertexVisible?: boolean;
}[] = [
  { id: 'alpha', prop: 'alphaMap', slot: StandardMaterialTextureSlot.alpha },
  { id: 'bump', prop: 'bumpMap', slot: StandardMaterialTextureSlot.bump },
  {
    id: 'disp',
    prop: 'displacementMap',
    slot: StandardMaterialTextureSlot.displacement,
    vertexVisible: true,
  },
  { id: 'light', prop: 'lightMap', slot: StandardMaterialTextureSlot.lightMap },
  { id: 'cc', prop: 'clearcoatMap', slot: StandardMaterialTextureSlot.clearcoat },
  {
    id: 'ccr',
    prop: 'clearcoatRoughnessMap',
    slot: StandardMaterialTextureSlot.clearcoatRoughness,
  },
  { id: 'ccn', prop: 'clearcoatNormalMap', slot: StandardMaterialTextureSlot.clearcoatNormal },
  { id: 'shc', prop: 'sheenColorMap', slot: StandardMaterialTextureSlot.sheenColor },
  { id: 'shr', prop: 'sheenRoughnessMap', slot: StandardMaterialTextureSlot.sheenRoughness },
  { id: 'irid', prop: 'iridescenceMap', slot: StandardMaterialTextureSlot.iridescence },
  {
    id: 'iridt',
    prop: 'iridescenceThicknessMap',
    slot: StandardMaterialTextureSlot.iridescenceThickness,
  },
  { id: 'aniso', prop: 'anisotropyMap', slot: StandardMaterialTextureSlot.anisotropy },
  {
    id: 'speci',
    prop: 'specularIntensityMap',
    slot: StandardMaterialTextureSlot.specularIntensity,
  },
  { id: 'specc', prop: 'specularColorMap', slot: StandardMaterialTextureSlot.specularColor },
  { id: 'trans', prop: 'transmissionMap', slot: StandardMaterialTextureSlot.transmission },
  { id: 'thick', prop: 'thicknessMap', slot: StandardMaterialTextureSlot.thickness },
  { id: 'phongspec', prop: 'specularMap', slot: StandardMaterialTextureSlot.specularColor },
  { id: 'toongrad', prop: 'gradientMap', slot: StandardMaterialTextureSlot.toonGradient },
];

function computeCoreSlotMask(m: ExtThreeMat): number {
  let mask = 0;
  if (m.map != null) mask |= 1 << StandardMaterialTextureSlot.baseColor;
  if (m.normalMap != null) mask |= 1 << StandardMaterialTextureSlot.normal;
  if (m.roughnessMap != null || m.metalnessMap != null) {
    mask |= 1 << StandardMaterialTextureSlot.metallicRoughness;
  }
  if (m.emissiveMap != null) mask |= 1 << StandardMaterialTextureSlot.emissive;
  if (m.aoMap != null) mask |= 1 << StandardMaterialTextureSlot.occlusion;
  return mask;
}

function collectActiveExtSlots(
  host: ExtendedMaterialCacheHost,
  m: ExtThreeMat,
  kind: ShadingKind,
  geometry?: BufferGeometry,
): { readonly slots: readonly ActiveExtSlot[]; readonly mask: number } {
  const slots: ActiveExtSlot[] = [];
  let mask = computeCoreSlotMask(m);
  if (m.roughnessMap != null && m.metalnessMap != null && m.roughnessMap !== m.metalnessMap) {
    const entry = host.ensureTexture(m.metalnessMap);
    if (entry !== undefined) {
      slots.push({
        id: 'metal_sep',
        contractSlot: StandardMaterialTextureSlot.metallicRoughness,
        tex: m.metalnessMap,
        texKey: entry.key,
        samplerKey: host.ensureSamplerKeyForTexture(m.metalnessMap),
        uvChannel: resolveAvailableUvChannel(m.metalnessMap.channel ?? 0, geometry),
        vertexVisible: false,
      });
    }
  }
  for (let i = 0; i < EXT_SLOT_CANDIDATES.length; i++) {
    const cand = EXT_SLOT_CANDIDATES[i];
    if (cand === undefined) continue;
    if (cand.id === 'phongspec' && kind !== 'phong') continue;
    if (cand.id === 'toongrad' && kind !== 'toon') continue;
    const rawTex = m[cand.prop] as Texture | null | undefined;
    if (rawTex == null) continue;
    const entry = host.ensureTexture(rawTex);
    if (entry === undefined) continue;
    mask |= 1 << cand.slot;
    slots.push({
      id: cand.id,
      contractSlot: cand.slot,
      tex: rawTex,
      texKey: entry.key,
      samplerKey: host.ensureSamplerKeyForTexture(rawTex),
      uvChannel: resolveAvailableUvChannel(rawTex.channel ?? 0, geometry),
      vertexVisible: cand.vertexVisible === true,
    });
  }
  return { slots, mask };
}

export function hasWaveESecondaryUvChannel(
  raw: ThreeMaterialLike,
  geometry?: BufferGeometry,
): boolean {
  const m = raw as ExtThreeMat;
  if (classifyShadingKind(m) === undefined) return false;
  const coreTexs = [m.map, m.normalMap, m.roughnessMap, m.metalnessMap, m.emissiveMap, m.aoMap];
  for (let i = 0; i < coreTexs.length; i++) {
    if (resolveAvailableUvChannel(coreTexs[i]?.channel ?? 0, geometry) > 0) return true;
  }
  for (let i = 0; i < EXT_SLOT_CANDIDATES.length; i++) {
    const cand = EXT_SLOT_CANDIDATES[i];
    if (cand === undefined) continue;
    const rawTex = m[cand.prop] as Texture | null | undefined;
    if (rawTex != null && resolveAvailableUvChannel(rawTex.channel ?? 0, geometry) > 0) {
      return true;
    }
  }
  return false;
}

function collectUsedSecondaryUvChannels(
  m: ExtThreeMat,
  extSlots: readonly ActiveExtSlot[],
  geometry?: BufferGeometry,
): readonly number[] {
  const set = new Set<number>();
  const coreTexs = [m.map, m.normalMap, m.roughnessMap ?? m.metalnessMap, m.emissiveMap, m.aoMap];
  for (let i = 0; i < coreTexs.length; i++) {
    const ch = resolveAvailableUvChannel(coreTexs[i]?.channel ?? 0, geometry);
    if (ch > 0) set.add(ch);
  }
  for (let i = 0; i < extSlots.length; i++) {
    const slotItem = extSlots[i];
    if (slotItem === undefined) continue;
    const ch = slotItem.uvChannel;
    if (ch > 0) set.add(ch);
  }
  return Array.from(set).sort((a, b) => a - b);
}

interface CompiledGroup1Plan {
  readonly layout: readonly KernelCustomMaterialLayoutEntry[];
  readonly extraBindingsWgsl: string;
  readonly bindings: readonly KernelStandardMaterialCustomBinding[];
  readonly slotTexIdent: ReadonlyMap<string, string>;
  readonly slotSamplerIdent: ReadonlyMap<string, string>;
  readonly coreSamplerIdent: readonly [string, string, string, string, string];
  readonly secUvChannels: readonly number[];
  readonly hasEnvCube: boolean;
}

function buildDeduplicatedGroup1Plan(
  host: ExtendedMaterialCacheHost,
  m: ExtThreeMat,
  effectiveTextures: MaterialTextures,
  primarySamplerKey: string | undefined,
  extSlots: readonly ActiveExtSlot[],
  secUvChannels: readonly number[],
  geometry?: BufferGeometry,
): CompiledGroup1Plan {
  const layout: KernelCustomMaterialLayoutEntry[] = [
    { binding: 1, visibility: 'fragment', kind: 'texture-2d' },
    { binding: 2, visibility: 'fragment', kind: 'sampler-filtering' },
    { binding: 3, visibility: 'fragment', kind: 'texture-2d' },
    { binding: 4, visibility: 'fragment', kind: 'texture-2d' },
    { binding: 5, visibility: 'fragment', kind: 'texture-2d' },
    { binding: 6, visibility: 'fragment', kind: 'texture-2d' },
  ];
  const bindings: KernelStandardMaterialCustomBinding[] = [];
  if (effectiveTextures.mapTex?.key !== undefined) {
    bindings.push({ binding: 1, kind: 'texture', textureKey: effectiveTextures.mapTex.key });
  }
  if (primarySamplerKey !== undefined) {
    bindings.push({ binding: 2, kind: 'sampler', samplerKey: primarySamplerKey });
  }
  if (effectiveTextures.normTex?.key !== undefined) {
    bindings.push({ binding: 3, kind: 'texture', textureKey: effectiveTextures.normTex.key });
  }
  if (effectiveTextures.mrTex?.key !== undefined) {
    bindings.push({ binding: 4, kind: 'texture', textureKey: effectiveTextures.mrTex.key });
  }
  if (effectiveTextures.emTex?.key !== undefined) {
    bindings.push({ binding: 5, kind: 'texture', textureKey: effectiveTextures.emTex.key });
  }
  if (effectiveTextures.aoTex?.key !== undefined) {
    bindings.push({ binding: 6, kind: 'texture', textureKey: effectiveTextures.aoTex.key });
  }

  const wgslDecls: string[] = [];
  let nextBinding = 7;
  const envCube = m.envMap != null ? host.ensureEnvironmentCubemap(m.envMap) : undefined;
  const hasEnvCube = envCube !== undefined;
  if (envCube !== undefined) {
    layout.push({ binding: nextBinding, visibility: 'fragment', kind: 'texture-cube' });
    bindings.push({
      binding: nextBinding,
      kind: 'texture',
      textureId: envCube.textureId,
      cubeView: true,
    });
    wgslDecls.push(`@group(1) @binding(${nextBinding}) var t_mat_env_cube: texture_cube<f32>;`);
    nextBinding++;
  }

  const samplerIdentByKey = new Map<string, { ident: string; binding: number; vertex: boolean }>();
  if (primarySamplerKey !== undefined) {
    samplerIdentByKey.set(primarySamplerKey, { ident: 's_albedo', binding: 2, vertex: false });
  }

  const acquireSamplerIdent = (sKey: string | undefined, needVertex: boolean): string => {
    if (sKey === undefined || (sKey === primarySamplerKey && !needVertex)) return 's_albedo';
    const existing = samplerIdentByKey.get(sKey);
    if (existing !== undefined && (!needVertex || existing.vertex)) return existing.ident;
    if (samplerIdentByKey.size >= 11) return 's_albedo';
    const b = nextBinding++;
    const ident = `s_ext_${b}`;
    const vis = needVertex ? 'vertex-fragment' : 'fragment';
    layout.push({ binding: b, visibility: vis, kind: 'sampler-filtering' });
    bindings.push({ binding: b, kind: 'sampler', samplerKey: sKey });
    wgslDecls.push(`@group(1) @binding(${b}) var ${ident}: sampler;`);
    samplerIdentByKey.set(sKey, { ident, binding: b, vertex: needVertex });
    return ident;
  };

  const coreTexSrc = [m.map, m.normalMap, m.roughnessMap ?? m.metalnessMap, m.emissiveMap, m.aoMap];
  const coreSamplerIdent = coreTexSrc.map((t) =>
    t != null ? acquireSamplerIdent(host.ensureSamplerKeyForTexture(t), false) : 's_albedo',
  ) as unknown as readonly [string, string, string, string, string];

  const slotTexIdent = new Map<string, string>();
  const slotSamplerIdent = new Map<string, string>();
  for (let i = 0; i < extSlots.length; i++) {
    const slot = extSlots[i];
    if (slot === undefined) continue;
    const b = nextBinding++;
    const tIdent = `t_ext_${slot.id}`;
    const vis = slot.vertexVisible ? 'vertex-fragment' : 'fragment';
    layout.push({ binding: b, visibility: vis, kind: 'texture-2d' });
    bindings.push({ binding: b, kind: 'texture', textureKey: slot.texKey });
    wgslDecls.push(`@group(1) @binding(${b}) var ${tIdent}: texture_2d<f32>;`);
    slotTexIdent.set(slot.id, tIdent);
    slotSamplerIdent.set(slot.id, acquireSamplerIdent(slot.samplerKey, slot.vertexVisible));
  }

  let activeSecUvs = secUvChannels;
  if (secUvChannels.length > 0 && geometry !== undefined) {
    const attrBinding: DirectCustomAttrBinding = {
      group1Binding: nextBinding,
      slots: secUvChannels.map((ch) => ({ name: `uv${ch}`, wgslType: 'vec2<f32>' as const })),
    };
    const bufId = host.ensureCustomAttrBuffer(geometry, attrBinding);
    if (bufId !== undefined) {
      layout.push({ binding: nextBinding, visibility: 'vertex', kind: 'read-only-storage-buffer' });
      bindings.push({ binding: nextBinding, kind: 'buffer', bufferId: bufId });
      wgslDecls.push(
        `@group(1) @binding(${nextBinding}) var<storage, read> s_wave_e_sec_uvs: array<vec4<f32>>;`,
      );
      nextBinding++;
    } else {
      activeSecUvs = [];
    }
  } else {
    activeSecUvs = [];
  }

  return {
    layout,
    extraBindingsWgsl: wgslDecls.join('\n'),
    bindings,
    slotTexIdent,
    slotSamplerIdent,
    coreSamplerIdent,
    secUvChannels: activeSecUvs,
    hasEnvCube,
  };
}

function buildSecUvVaryingsAndWgsl(secUvChannels: readonly number[]): {
  readonly extraVaryings: readonly Kernel4BglCustomVarying[];
  readonly vsExtraVaryingsWgsl: string | undefined;
  readonly uvChannelExpr: (ch: number) => string;
} {
  if (secUvChannels.length === 0) {
    return { extraVaryings: [], vsExtraVaryingsWgsl: undefined, uvChannelExpr: () => 'in.uv' };
  }
  const extraVaryings: Kernel4BglCustomVarying[] = [];
  const vsLines: string[] = [];
  const exprByCh = new Map<number, string>();
  const stride = secUvChannels.length;
  for (let i = 0; i < secUvChannels.length; i += 2) {
    const ch0 = secUvChannels[i];
    if (ch0 === undefined) continue;
    const vName = `v_we_uv_${i >> 1}`;
    const ch1 = secUvChannels[i + 1];
    if (ch1 !== undefined) {
      extraVaryings.push({ name: vName, type: 'vec4<f32>' });
      vsLines.push(
        `  let _we_u0_${i} = s_wave_e_sec_uvs[vertex_idx * ${stride}u + ${i}u].xy;`,
        `  let _we_u1_${i} = s_wave_e_sec_uvs[vertex_idx * ${stride}u + ${i + 1}u].xy;`,
        `  out.${vName} = vec4<f32>(_we_u0_${i}, _we_u1_${i});`,
      );
      exprByCh.set(ch0, `in.${vName}.xy`);
      exprByCh.set(ch1, `in.${vName}.zw`);
    } else {
      extraVaryings.push({ name: vName, type: 'vec2<f32>' });
      vsLines.push(`  out.${vName} = s_wave_e_sec_uvs[vertex_idx * ${stride}u + ${i}u].xy;`);
      exprByCh.set(ch0, `in.${vName}`);
    }
  }
  return {
    extraVaryings,
    vsExtraVaryingsWgsl: vsLines.join('\n'),
    uvChannelExpr: (ch) => (ch <= 0 ? 'in.uv' : (exprByCh.get(ch) ?? 'in.uv')),
  };
}

const TIER1_UV_HELPER_WGSL = /* wgsl */ `
fn forgeaxEvalTier1Uv(raw_uv: vec2<f32>, m0: vec4<f32>, m1: vec4<f32>, m2: vec4<f32>) -> vec2<f32> {
  let u = vec2<f32>(
    m0.x * raw_uv.x + m0.z * raw_uv.y + m1.x,
    m0.y * raw_uv.x + m0.w * raw_uv.y + m1.y,
  );
  return select(u, vec2<f32>(u.x, 1.0 - u.y), m2.y > 0.5);
}
`;

const DEPTH_RGBA_PACK_WGSL = /* wgsl */ `
fn forgeaxPackDepthToRgba(v: f32) -> vec4<f32> {
  var r = vec4<f32>(fract(v * vec3<f32>(16777216.0, 65536.0, 256.0)), v);
  r = vec4<f32>(r.x, r.yzw - r.xyz * (1.0 / 256.0));
  return r;
}
`;

// Header vec4 layout in `u_mat.extra`:
// [0]: envMeta (intensity, maxMip, isPmrem, lightMapIntensity)
// [1]: (iridescence, iridescenceIOR, iridescenceThkMin, iridescenceThkMax)
// [2]: (phongSpecR, phongSpecG, phongSpecB, phongShininess)
// [3]: (dispScale, dispBias, bumpScale, ccNormalScaleX)
// [4]: (ccNormalScaleY, depthPackingCode, nearDist, farDist)
// [5]: (refPosX, refPosY, refPosZ, hasExplicitRef)
// [6..]: 3 vec4s (12 floats = 48B) per UV slot via `packTier1UvTransformSlot` (core 5 + active extSlots)!
const HEADER_VEC4_COUNT = 6;

function slotUvExpr(vec4Base: number, rawUvExpr: string): string {
  return `forgeaxEvalTier1Uv(${rawUvExpr}, u_mat.extra[${vec4Base}], u_mat.extra[${vec4Base + 1}], u_mat.extra[${vec4Base + 2}])`;
}

function buildCoreOverrideLines(
  m: ExtThreeMat,
  g1: CompiledGroup1Plan,
  uvChannelExpr: (ch: number) => string,
  geometry?: BufferGeometry,
): string[] {
  const lines: string[] = [];
  const coreVecBase = (idx: number) => HEADER_VEC4_COUNT + idx * 3;
  if (m.map != null) {
    const ch = resolveAvailableUvChannel(m.map.channel ?? 0, geometry);
    const uvE = slotUvExpr(coreVecBase(0), uvChannelExpr(ch));
    lines.push(
      `  let _we_map = sample_material_tex_biased(t_albedo, ${g1.coreSamplerIdent[0]}, ${uvE}, surface_mip_bias);`,
      '  base = _we_map.rgb * u_mat.albedo.rgb * in.tint.rgb * v_col;',
      '  alpha = clamp(_we_map.a * u_mat.albedo.a * in.tint.a * v_a, 0.0, 1.0);',
    );
  }
  if (m.normalMap != null) {
    const ch = resolveAvailableUvChannel(m.normalMap.channel ?? 0, geometry);
    const uvE = slotUvExpr(coreVecBase(1), uvChannelExpr(ch));
    lines.push(
      `  let _we_duv_dx = dpdx(${uvE});`,
      `  let _we_duv_dy = dpdy(${uvE});`,
      `  let _we_nsmp = sample_material_tex_biased(t_normal, ${g1.coreSamplerIdent[1]}, ${uvE}, surface_mip_bias).xyz;`,
      '  n = decode_tangent_normal(_we_nsmp, u_mat.normal_extra.xy, geom_n, in.world_t, in.world_b, dpos_dx, dpos_dy, _we_duv_dx, _we_duv_dy, eff_front);',
    );
  }
  const mrSrc = m.roughnessMap ?? m.metalnessMap;
  if (mrSrc != null) {
    const ch = resolveAvailableUvChannel(mrSrc.channel ?? 0, geometry);
    const uvE = slotUvExpr(coreVecBase(2), uvChannelExpr(ch));
    lines.push(
      `  let _we_mr = sample_material_tex_biased(t_metallic_roughness, ${g1.coreSamplerIdent[2]}, ${uvE}, surface_mip_bias);`,
      '  roughness = clamp(specularAntiAliasedRoughness(max(u_mat.pbr_params.x * select(1.0, _we_mr.g, ' +
        `${m.roughnessMap != null}), 0.045), normal_spread), 0.045, 1.0);`,
    );
    if (m.metalnessMap != null && (m.roughnessMap == null || m.roughnessMap === m.metalnessMap)) {
      lines.push('  metallic = clamp(u_mat.pbr_params.y * _we_mr.b, 0.0, 1.0);');
    }
  }
  if (m.emissiveMap != null) {
    const ch = resolveAvailableUvChannel(m.emissiveMap.channel ?? 0, geometry);
    const uvE = slotUvExpr(coreVecBase(3), uvChannelExpr(ch));
    lines.push(
      `  emissive = u_mat.emissive_occ.rgb * sample_material_tex_biased(t_emissive, ${g1.coreSamplerIdent[3]}, ${uvE}, surface_mip_bias).rgb;`,
    );
  }
  if (m.aoMap != null) {
    const ch = resolveAvailableUvChannel(m.aoMap.channel ?? 0, geometry);
    const uvE = slotUvExpr(coreVecBase(4), uvChannelExpr(ch));
    lines.push(
      `  ao = mix(1.0, sample_material_tex_biased(t_occlusion, ${g1.coreSamplerIdent[4]}, ${uvE}, surface_mip_bias).r, clamp(u_mat.emissive_occ.w, 0.0, 1.0));`,
    );
  }
  return lines;
}

function buildExtSlotSamplesWgsl(
  extSlots: readonly ActiveExtSlot[],
  g1: CompiledGroup1Plan,
  uvChannelExpr: (ch: number) => string,
): {
  readonly surfaceLines: readonly string[];
  readonly specularLines: readonly string[];
  readonly indirectLines: readonly string[];
  readonly finishLines: readonly string[];
  readonly vsDeformWgsl: string | undefined;
} {
  const surfaceLines: string[] = [];
  const specularLines: string[] = [];
  const indirectLines: string[] = [];
  const finishLines: string[] = [];
  let vsDeformWgsl: string | undefined;

  for (let i = 0; i < extSlots.length; i++) {
    const slot = extSlots[i];
    if (slot === undefined) continue;
    const vecBase = HEADER_VEC4_COUNT + (5 + i) * 3;
    const tId = g1.slotTexIdent.get(slot.id);
    if (tId === undefined) continue;
    const sId = g1.slotSamplerIdent.get(slot.id) ?? 's_albedo';
    const uvE = slotUvExpr(vecBase, uvChannelExpr(slot.uvChannel));

    if (slot.id === 'disp') {
      const vsUvE = slotUvExpr(vecBase, 'uv');
      vsDeformWgsl = [
        `  let _we_disp_h = textureSampleLevel(${tId}, ${sId}, ${vsUvE}, 0.0).r;`,
        '  let _we_disp_n = select(vec3<f32>(0.0, 0.0, 1.0), normalize(local_n), dot(local_n, local_n) > 1e-8);',
        '  local_pos = local_pos + _we_disp_n * (_we_disp_h * u_mat.extra[3].x + u_mat.extra[3].y);',
      ].join('\n');
      continue;
    }
    surfaceLines.push(
      `  let _we_uv_${slot.id} = ${uvE};`,
      `  let _we_s_${slot.id} = sample_material_tex_biased(${tId}, ${sId}, _we_uv_${slot.id}, surface_mip_bias);`,
    );
    appendExtSlotSemanticLines(
      slot.id,
      tId,
      sId,
      surfaceLines,
      specularLines,
      indirectLines,
      finishLines,
    );
  }
  return { surfaceLines, specularLines, indirectLines, finishLines, vsDeformWgsl };
}

function appendExtSlotSemanticLines(
  id: string,
  tId: string,
  sId: string,
  surfaceLines: string[],
  specularLines: string[],
  indirectLines: string[],
  finishLines: string[],
): void {
  const s = `_we_s_${id}`;
  if (id === 'metal_sep') {
    surfaceLines.push(`  metallic = clamp(u_mat.pbr_params.y * ${s}.b, 0.0, 1.0);`);
  } else if (id === 'alpha') {
    surfaceLines.push(
      `  alpha = clamp(alpha * select(${s}.r, ${s}.g, ${s}.g > 0.0 || ${s}.r == 0.0), 0.0, 1.0);`,
    );
  } else if (id === 'bump') {
    surfaceLines.push(
      `  let _we_bdx = dpdx(_we_uv_${id});`,
      `  let _we_bdy = dpdy(_we_uv_${id});`,
      `  let _we_bh0 = textureSampleGrad(${tId}, ${sId}, _we_uv_${id}, _we_bdx, _we_bdy).r;`,
      `  let _we_bhx = textureSampleGrad(${tId}, ${sId}, _we_uv_${id} + _we_bdx, _we_bdx, _we_bdy).r;`,
      `  let _we_bhy = textureSampleGrad(${tId}, ${sId}, _we_uv_${id} + _we_bdy, _we_bdx, _we_bdy).r;`,
      '  n = perturbBumpNormal(in.world_pos, n, u_mat.extra[3].z * vec2<f32>(_we_bhx - _we_bh0, _we_bhy - _we_bh0), select(-1.0, 1.0, eff_front));',
    );
  } else if (id === 'light') {
    indirectLines.push(
      `    indirect_diffuse = indirect_diffuse + base_diff * ${s}.rgb * u_mat.extra[0].w;`,
    );
  } else if (id === 'cc') {
    specularLines.push(`  clearcoat = clamp(clearcoat * ${s}.r, 0.0, 1.0);`);
  } else if (id === 'ccr') {
    specularLines.push(`  cc_rough = clamp(u_mat.physical0.y * ${s}.g, 0.045, 1.0);`);
  } else if (id === 'ccn') {
    specularLines.push(
      `  let _we_ccn = decode_tangent_normal(${s}.xyz, vec2<f32>(u_mat.extra[3].w, u_mat.extra[4].x), geom_n, in.world_t, in.world_b, dpos_dx, dpos_dy, dpdx(_we_uv_${id}), dpdy(_we_uv_${id}), eff_front);`,
      '  cc_rough = clamp(cc_rough + clamp(1.0 - max(dot(_we_ccn, n), 0.0), 0.0, 0.35), 0.045, 1.0);',
    );
  } else if (id === 'shc') {
    specularLines.push(`  sheen_color = sheen_color * ${s}.rgb;`);
  } else if (id === 'shr') {
    specularLines.push(
      `  sheen_rough = clamp(u_mat.physical0.z * select(${s}.g, ${s}.a, ${s}.a < 0.999), 0.07, 1.0);`,
    );
  } else if (id === 'aniso') {
    specularLines.push(
      `  anisotropy = clamp(u_mat.physical2.x * ${s}.b, 0.0, 1.0);`,
      `  let _we_adir = ${s}.rg * 2.0 - vec2<f32>(1.0, 1.0);`,
      '  let _we_alen = length(_we_adir);',
      '  if (_we_alen > 1e-4) {',
      '    let _we_au = _we_adir / _we_alen;',
      '    let _we_at = normalize(aniso_t * _we_au.x + aniso_b * _we_au.y);',
      '    aniso_b = normalize(cross(n, _we_at));',
      '    aniso_t = _we_at;',
      '  }',
    );
  } else if (id === 'speci') {
    surfaceLines.push(`  specular_intensity = max(specular_intensity * ${s}.a, 0.0);`);
  } else if (id === 'specc') {
    specularLines.push(
      `  f0_dielectric = min(vec3<f32>(ior_r * ior_r) * max(u_mat.physical3.rgb * ${s}.rgb, vec3<f32>(0.0)), vec3<f32>(1.0)) * clamp(specular_intensity, 0.0, 2.0);`,
      '  f0 = mix(f0_dielectric, base, metallic);',
    );
  } else if (id === 'trans' || id === 'thick') {
    // Handled jointly in buildPhysicalTransmissionOverrideLines when transmission > 0.
    void finishLines;
  }
}

function appendIridescenceSpecularLines(
  m: ExtThreeMat,
  slotIds: ReadonlySet<string>,
  specularLines: string[],
): boolean {
  if ((m.iridescence ?? 0) <= 0 && !slotIds.has('irid')) return false;
  const facExpr = slotIds.has('irid') ? 'u_mat.extra[1].x * _we_s_irid.r' : 'u_mat.extra[1].x';
  const thkExpr = slotIds.has('iridt')
    ? 'mix(u_mat.extra[1].z, u_mat.extra[1].w, _we_s_iridt.g)'
    : 'u_mat.extra[1].w';
  specularLines.push(
    `  let _we_irid_f = clamp(${facExpr}, 0.0, 1.0);`,
    '  if (_we_irid_f > 0.001) {',
    `    let _we_irid_t = ${thkExpr};`,
    '    f0_dielectric = forgeaxEvalIridescenceFresnel(f0_dielectric, _we_irid_f, u_mat.extra[1].y, _we_irid_t);',
    '    let _we_irid_m = forgeaxEvalIridescenceFresnel(base, _we_irid_f, u_mat.extra[1].y, _we_irid_t);',
    '    f0 = mix(f0_dielectric, _we_irid_m, metallic);',
    '  }',
  );
  return true;
}

function appendTransmissionMapLines(
  m: ExtThreeMat,
  slotIds: ReadonlySet<string>,
  finishLines: string[],
): boolean {
  if ((m.transmission ?? 0) <= 0 || (!slotIds.has('trans') && !slotIds.has('thick'))) {
    return false;
  }
  const trExpr = slotIds.has('trans')
    ? 'clamp(u_mat.extra[4].y * _we_s_trans.r, 0.0, 1.0)'
    : 'clamp(u_mat.extra[4].y, 0.0, 1.0)';
  const thkExpr = slotIds.has('thick')
    ? 'max(u_mat.transmission0.x * _we_s_thick.g, 0.0)'
    : 'max(u_mat.transmission0.x, 0.0)';
  finishLines.push(
    `  let _we_tr = ${trExpr};`,
    '  if (_we_tr > 0.0) {',
    '    let _tr_dim = max(vec2<f32>(textureDimensions(t_scene_backdrop, 0)), vec2<f32>(1.0));',
    '    let _tr_uv = clamp(in.pos.xy / _tr_dim, vec2<f32>(0.0), vec2<f32>(1.0));',
    '    let _tr_un = select(-n, n, eff_front);',
    '    let _tr_f0s = clamp(ior_r * ior_r, 0.0, 1.0);',
    '    let _tr_ray = standardRefraction(_tr_un, v, dot(_tr_un, v), ior, _tr_f0s, roughness, _we_tr, metallic);',
    '    let _tr_ow = s_objects[in.obj_meta.w].world;',
    '    let _tr_o2w = mat3x3<f32>(_tr_ow[0].xyz, _tr_ow[1].xyz, _tr_ow[2].xyz);',
    `    let _tr_wt = standardTransmissionThickness(_tr_o2w, _tr_ray.direction, ${thkExpr}, max(u_mat.transmission0.w, 0.0));`,
    '    let _tr_ml = max(f32(textureNumLevels(t_scene_backdrop)) - 1.0, 0.0);',
    '    let _tr_bg = sampleStandardTransmissionBackdrop(t_scene_backdrop, s_env_cube, _tr_uv, in.world_pos, u_view.view_proj, _tr_ray, _tr_wt, roughness, _tr_ml);',
    '    let _tr_beer = standardBeerAttenuation(clamp(u_mat.transmission1.rgb, vec3<f32>(0.0), vec3<f32>(1.0)), max(u_mat.transmission0.y, 0.0), _tr_wt);',
    '    let _tr_en = select(_tr_ray.energy, _we_tr * (1.0 - metallic), _tr_f0s <= 1e-6 && _tr_ray.lengthSquared > 1e-6);',
    '    outgoing_lit = outgoing_lit * (1.0 - _we_tr * (1.0 - metallic)) + max(_tr_bg, vec3<f32>(0.0)) * _tr_en * base * _tr_beer / max(u_view.camera_pos_exposure.w, 1e-4);',
    '  }',
  );
  return true;
}

function buildSpecializedModelHooks(
  kind: ShadingKind,
  slotIds: ReadonlySet<string>,
  toonSamplerIdent: string,
): {
  readonly unlit: boolean;
  readonly surfaceTail: readonly string[];
  readonly preLoopWgsl?: string;
  readonly deltaWgsl?: string;
  readonly finishWgsl?: string;
  readonly postProcessShadowCatcher: boolean;
} {
  if (kind === 'phong') {
    const specMod = slotIds.has('phongspec') ? ' * _we_s_phongspec.rgb' : '';
    return {
      unlit: false,
      surfaceTail: [],
      preLoopWgsl: [
        '  var _ph_diff = vec3<f32>(0.0);',
        '  var _ph_spec = vec3<f32>(0.0);',
        `  let _ph_scol = max(u_mat.extra[2].rgb${specMod}, vec3<f32>(0.0));`,
        '  let _ph_shin = max(u_mat.extra[2].w, 1e-4);',
      ].join('\n'),
      deltaWgsl: [
        '      let _ph_nl = max(dot(n, l), 0.0);',
        '      if (_ph_nl > 0.0) {',
        '        let _ph_h = normalize(l + v);',
        '        let _ph_nh = max(dot(n, _ph_h), 0.0);',
        '        let _ph_vh = max(dot(v, _ph_h), 0.0);',
        '        let _ph_f = _ph_scol + (vec3<f32>(1.0) - _ph_scol) * pow(clamp(1.0 - _ph_vh, 0.0, 1.0), 5.0);',
        '        let _ph_norm = 0.25 * ((_ph_shin * 0.5 + 1.0) / PI);',
        '        _ph_diff = _ph_diff + (base / PI) * _ph_nl * radiance;',
        '        _ph_spec = _ph_spec + _ph_norm * _ph_f * pow(_ph_nh, _ph_shin) * _ph_nl * radiance;',
        '      }',
      ].join('\n'),
      finishWgsl: [
        '  outgoing_lit = base * base_hemi_irr * ao + _ph_diff + _ph_spec;',
        '  sheen_direct = vec3<f32>(0.0);',
        '  sheen_indirect = vec3<f32>(0.0);',
      ].join('\n'),
      postProcessShadowCatcher: false,
    };
  }
  if (kind === 'toon') {
    const rampExpr = slotIds.has('toongrad')
      ? `textureSampleLevel(t_ext_toongrad, ${toonSamplerIdent}, vec2<f32>(_tn_u, 0.5), 0.0).r`
      : 'select(0.7, 1.0, _tn_u > 0.7)';
    return {
      unlit: false,
      surfaceTail: [],
      preLoopWgsl: '  var _tn_diff = vec3<f32>(0.0);',
      deltaWgsl: [
        '      let _tn_u = clamp(dot(n, l) * 0.5 + 0.5, 0.0, 1.0);',
        `      let _tn_ramp = ${rampExpr};`,
        '      _tn_diff = _tn_diff + (base / PI) * _tn_ramp * radiance;',
      ].join('\n'),
      finishWgsl: [
        '  outgoing_lit = base * base_hemi_irr * ao + _tn_diff;',
        '  sheen_direct = vec3<f32>(0.0);',
        '  sheen_indirect = vec3<f32>(0.0);',
      ].join('\n'),
      postProcessShadowCatcher: false,
    };
  }
  if (kind === 'depth') {
    return {
      unlit: true,
      surfaceTail: [
        '  let _dp_inv_exp = 1.0 / max(u_view.camera_pos_exposure.w, 1e-4);',
        '  let _dp_rev_z = clamp(in.pos.z, 0.0, 1.0);',
        '  if (u_mat.extra[4].y > 0.5) {',
        '    let _dp_rgba = forgeaxPackDepthToRgba(1.0 - _dp_rev_z);',
        '    base = _dp_rgba.rgb * _dp_inv_exp;',
        '    alpha = _dp_rgba.a;',
        '  } else {',
        '    base = vec3<f32>(_dp_rev_z) * _dp_inv_exp;',
        '  }',
      ],
      postProcessShadowCatcher: false,
    };
  }
  if (kind === 'distance') {
    return {
      unlit: true,
      surfaceTail: [
        '  var _ds_ref = u_mat.extra[5].xyz;',
        '  var _ds_near = u_mat.extra[4].z;',
        '  var _ds_far = u_mat.extra[4].w;',
        '  if (u_mat.extra[5].w < 0.5) {',
        '    _ds_ref = u_view.camera_pos_exposure.xyz;',
        '    for (var _li: u32 = 0u; _li < min(u_view.light_meta.x, 32u); _li = _li + 1u) {',
        '      let _lt = s_lights[_li];',
        '      if (_lt.flags_meta.x == 1u) {',
        '        _ds_ref = _lt.position_range.xyz;',
        '        _ds_near = 0.0;',
        '        _ds_far = select(_ds_far, _lt.position_range.w, _lt.position_range.w > 0.0);',
        '        break;',
        '      }',
        '    }',
        '  }',
        '  let _ds_norm = clamp((length(in.world_pos - _ds_ref) - _ds_near) / max(_ds_far - _ds_near, 1e-5), 0.0, 1.0);',
        '  base = vec3<f32>(1.0 - _ds_norm) / max(u_view.camera_pos_exposure.w, 1e-4);',
      ],
      postProcessShadowCatcher: false,
    };
  }
  if (kind === 'shadow-catcher') {
    return {
      unlit: false,
      surfaceTail: [],
      preLoopWgsl: '  var _sc_min_vis = 1.0;',
      finishWgsl: [
        '  outgoing_lit = base / max(u_view.camera_pos_exposure.w, 1e-4);',
        '  sheen_direct = vec3<f32>(0.0);',
        '  sheen_indirect = vec3<f32>(0.0);',
        '  emissive_out = vec3<f32>(0.0);',
        '  alpha = clamp(alpha * (1.0 - _sc_min_vis), 0.0, 1.0);',
      ].join('\n'),
      postProcessShadowCatcher: true,
    };
  }
  return { unlit: false, surfaceTail: [], postProcessShadowCatcher: false };
}

function applyShadowCatcherVisHook(wgsl: string): string {
  return wgsl
    .replace(
      '          atten = mix(1.0, d_vis, dir_sh.x);',
      '          let _sc_dvis = mix(1.0, d_vis, dir_sh.x);\n          _sc_min_vis = min(_sc_min_vis, _sc_dvis);\n          atten = _sc_dvis;',
    )
    .replace(
      '            atten = atten * mix(1.0, p_sh, p_sh_int);',
      '            let _sc_pvis = mix(1.0, p_sh, p_sh_int);\n            _sc_min_vis = min(_sc_min_vis, _sc_pvis);\n            atten = atten * _sc_pvis;',
    )
    .replace(
      '              atten = atten * mix(1.0, sp.x, sp_sh.x);',
      '              let _sc_svis = mix(1.0, sp.x, sp_sh.x);\n              _sc_min_vis = min(_sc_min_vis, _sc_svis);\n              atten = atten * _sc_svis;',
    );
}

function writeExtendedHeaderEnvAndIrid(
  out: Float32Array,
  host: ExtendedMaterialCacheHost,
  m: ExtThreeMat,
): void {
  const envCube = m.envMap != null ? host.ensureEnvironmentCubemap(m.envMap) : undefined;
  out[0] = envCube !== undefined ? 1.0 : 0.0;
  out[1] = envCube !== undefined ? Math.max(0, envCube.mipCount - 1) : 0.0;
  out[2] = envCube?.prefiltered === true ? 1.0 : 0.0;
  out[3] = m.lightMapIntensity ?? 1.0;
  const ownRange = Object.hasOwn(m, 'iridescenceThicknessRange')
    ? m.iridescenceThicknessRange
    : undefined;
  out[4] = m.iridescence ?? 0.0;
  out[5] = m.iridescenceIOR ?? 1.3;
  out[6] = m.iridescenceThicknessMinimum ?? ownRange?.[0] ?? 100.0;
  out[7] = m.iridescenceThicknessMaximum ?? ownRange?.[1] ?? 400.0;
}

function writeExtendedHeaderSurface(out: Float32Array, m: ExtThreeMat): void {
  const sp = m.specular;
  out[8] = sp?.r ?? 0.0667;
  out[9] = sp?.g ?? 0.0667;
  out[10] = sp?.b ?? 0.0667;
  out[11] = m.shininess ?? 30.0;
  out[12] = m.displacementScale ?? 1.0;
  out[13] = m.displacementBias ?? 0.0;
  out[14] = Number.isFinite(m.bumpScale) ? (m.bumpScale ?? 1.0) : 1.0;
  out[15] = m.clearcoatNormalScale?.x ?? 1.0;
}

function writeExtendedHeaderSurfaceAndDist(
  out: Float32Array,
  m: ExtThreeMat,
  overridesTransmissionInFinish: boolean,
): void {
  writeExtendedHeaderSurface(out, m);
  out[16] = m.clearcoatNormalScale?.y ?? out[15] ?? 1.0;
  out[17] = overridesTransmissionInFinish
    ? (m.transmission ?? 0.0)
    : m.depthPacking === 3201
      ? 1.0
      : 0.0;
  const nearD = m.nearDistance ?? 1.0;
  const farD = m.farDistance ?? 1000.0;
  out[18] = nearD;
  out[19] = farD;
  const refP = m.referencePosition;
  const rx = refP?.x ?? 0.0;
  const ry = refP?.y ?? 0.0;
  const rz = refP?.z ?? 0.0;
  out[20] = rx;
  out[21] = ry;
  out[22] = rz;
  out[23] = rx !== 0 || ry !== 0 || rz !== 0 || nearD !== 1 || farD !== 1000 ? 1.0 : 0.0;
}

function packExtendedExtraParams(
  host: ExtendedMaterialCacheHost,
  m: ExtThreeMat,
  extSlots: readonly ActiveExtSlot[],
  overridesTransmissionInFinish: boolean,
  geometry?: BufferGeometry,
): Float32Array {
  const totalSlots = 5 + extSlots.length;
  const out = new Float32Array(
    HEADER_VEC4_COUNT * 4 + totalSlots * STANDARD_UV_TRANSFORM_STRIDE_FLOATS,
  );
  writeExtendedHeaderEnvAndIrid(out, host, m);
  writeExtendedHeaderSurfaceAndDist(out, m, overridesTransmissionInFinish);
  const coreTexs = [m.map, m.normalMap, m.roughnessMap ?? m.metalnessMap, m.emissiveMap, m.aoMap];
  let offset = HEADER_VEC4_COUNT * 4;
  for (let i = 0; i < 5; i++) {
    const info = readTexMatrixAndOffset(coreTexs[i]);
    const ch = resolveAvailableUvChannel(info.channel, geometry);
    packTier1UvTransformSlot(out, offset, info.mat2, info.off, [0, 0], ch, info.flipY);
    offset += STANDARD_UV_TRANSFORM_STRIDE_FLOATS;
  }
  for (let i = 0; i < extSlots.length; i++) {
    const slot = extSlots[i];
    if (slot === undefined) continue;
    const info = readTexMatrixAndOffset(slot.tex);
    packTier1UvTransformSlot(out, offset, info.mat2, info.off, [0, 0], slot.uvChannel, info.flipY);
    offset += STANDARD_UV_TRANSFORM_STRIDE_FLOATS;
  }
  return out;
}

function packWgslShaderUniforms(
  host: ExtendedMaterialCacheHost,
  m: ExtThreeMat,
  effectiveTextures: MaterialTextures,
  primarySamplerKey: string | undefined,
): {
  readonly extraParams: Float32Array;
  readonly layout: readonly KernelCustomMaterialLayoutEntry[];
  readonly bindings: readonly KernelStandardMaterialCustomBinding[];
  readonly extraBindingsWgsl: string;
  readonly texRefs: readonly Texture[];
  readonly sig: string;
} {
  const uniforms = m.uniforms ?? {};
  const keys = Object.keys(uniforms).sort();
  const floats: number[] = [];
  const texUniforms: Array<{ name: string; tex: Texture; key: string; sKey: string | undefined }> =
    [];
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (k === undefined) continue;
    const val = uniforms[k]?.value;
    if (val != null && typeof val === 'object' && (val as Texture).isTexture === true) {
      const tex = val as Texture;
      const entry = host.ensureTexture(tex);
      if (entry !== undefined) {
        texUniforms.push({
          name: k,
          tex,
          key: entry.key,
          sKey: host.ensureSamplerKeyForTexture(tex),
        });
      }
      continue;
    }
    appendUniformValueFloats(val, floats);
  }
  while ((floats.length & 3) !== 0) floats.push(0);
  if (floats.length === 0) floats.push(0, 0, 0, 0);

  const layout: KernelCustomMaterialLayoutEntry[] = [
    { binding: 1, visibility: 'fragment', kind: 'texture-2d' },
    { binding: 2, visibility: 'fragment', kind: 'sampler-filtering' },
    { binding: 3, visibility: 'fragment', kind: 'texture-2d' },
    { binding: 4, visibility: 'fragment', kind: 'texture-2d' },
    { binding: 5, visibility: 'fragment', kind: 'texture-2d' },
    { binding: 6, visibility: 'fragment', kind: 'texture-2d' },
  ];
  const bindings: KernelStandardMaterialCustomBinding[] = [];
  if (effectiveTextures.mapTex?.key !== undefined) {
    bindings.push({ binding: 1, kind: 'texture', textureKey: effectiveTextures.mapTex.key });
  }
  if (primarySamplerKey !== undefined) {
    bindings.push({ binding: 2, kind: 'sampler', samplerKey: primarySamplerKey });
  }
  let nextB = 7;
  const decls: string[] = [];
  for (let i = 0; i < texUniforms.length; i++) {
    const tu = texUniforms[i];
    if (tu === undefined) continue;
    const tb = nextB++;
    layout.push({ binding: tb, visibility: 'fragment', kind: 'texture-2d' });
    bindings.push({ binding: tb, kind: 'texture', textureKey: tu.key });
    decls.push(`@group(1) @binding(${tb}) var t_u_${tu.name}: texture_2d<f32>;`);
    if (tu.sKey !== undefined && tu.sKey !== primarySamplerKey) {
      const sb = nextB++;
      layout.push({ binding: sb, visibility: 'fragment', kind: 'sampler-filtering' });
      bindings.push({ binding: sb, kind: 'sampler', samplerKey: tu.sKey });
      decls.push(`@group(1) @binding(${sb}) var s_u_${tu.name}: sampler;`);
    }
  }
  const extraParams = new Float32Array(floats);
  const sig = `wgsl:${floats.map((v) => v.toFixed(5)).join(',')}:${texUniforms.map((t) => `${t.name}=${t.key}`).join(',')}`;
  return {
    extraParams,
    layout,
    bindings,
    extraBindingsWgsl: decls.join('\n'),
    texRefs: texUniforms.map((t) => t.tex),
    sig,
  };
}

function appendUniformValueFloats(val: unknown, out: number[]): void {
  if (typeof val === 'number') {
    out.push(val, 0, 0, 0);
  } else if (typeof val === 'boolean') {
    out.push(val ? 1 : 0, 0, 0, 0);
  } else if (val != null && typeof val === 'object') {
    const rec = val as Record<string, unknown>;
    if (Array.isArray(rec.elements)) {
      for (let i = 0; i < rec.elements.length; i++) out.push(Number(rec.elements[i] ?? 0));
    } else if (
      typeof rec.r === 'number' &&
      typeof rec.g === 'number' &&
      typeof rec.b === 'number'
    ) {
      out.push(rec.r, rec.g, rec.b, 1);
    } else if (typeof rec.x === 'number' && typeof rec.y === 'number') {
      out.push(
        rec.x,
        rec.y,
        typeof rec.z === 'number' ? rec.z : 0,
        typeof rec.w === 'number' ? rec.w : 0,
      );
    }
  }
}

function compileWgslMaterialSource(
  m: ExtThreeMat,
  skinned: boolean,
  packed: ReturnType<typeof packWgslShaderUniforms>,
):
  | {
      readonly wgsl: string;
      readonly vsEntry?: string | undefined;
      readonly fsEntry?: string | undefined;
    }
  | undefined {
  const userData = (m.userData ?? {}) as Record<string, unknown>;
  const hook = userData.forgeaxWgsl as
    | string
    | {
        readonly fsSurfaceWgsl?: string;
        readonly vsDeformWgsl?: string;
        readonly vsClipOverrideWgsl?: string;
        readonly helperWgsl?: string;
        readonly unlit?: boolean;
      }
    | undefined;
  const extraVec4Count = Math.max(1, packed.extraParams.length >>> 2);
  const extraGroup1 =
    packed.extraBindingsWgsl.length > 0
      ? { extraGroup1BindingsWgsl: packed.extraBindingsWgsl }
      : {};
  if (hook !== undefined) {
    const hookObj = typeof hook === 'string' ? { fsSurfaceWgsl: hook, unlit: true } : hook;
    return {
      wgsl: buildKernel4BglCustomSurfaceWgsl({
        skinned,
        extraVec4Count,
        ...extraGroup1,
        ...(hookObj.helperWgsl === undefined ? {} : { helperWgsl: hookObj.helperWgsl }),
        ...(hookObj.vsDeformWgsl === undefined ? {} : { vsDeformWgsl: hookObj.vsDeformWgsl }),
        ...(hookObj.vsClipOverrideWgsl === undefined
          ? {}
          : { vsClipOverrideWgsl: hookObj.vsClipOverrideWgsl }),
        fsSurfaceWgsl: hookObj.fsSurfaceWgsl ?? '',
        unlit: hookObj.unlit !== false,
      }),
    };
  }
  const rawVs = typeof m.vertexShader === 'string' ? m.vertexShader : '';
  const rawFs = typeof m.fragmentShader === 'string' ? m.fragmentShader : '';
  if (rawFs.includes('@group(0)')) {
    const wgsl =
      rawVs.includes('@vertex') && !rawFs.includes('@vertex') ? `${rawVs}\n${rawFs}` : rawFs;
    return {
      wgsl,
      vsEntry: /@vertex\s+fn\s+(\w+)/.exec(wgsl)?.[1],
      fsEntry: /@fragment\s+fn\s+(\w+)/.exec(wgsl)?.[1],
    };
  }
  const fsMatch = /@fragment\s+fn\s+(\w+)\s*\(([^)]*)\)/.exec(rawFs);
  if (fsMatch === null) return undefined;
  const fnName = fsMatch[1] ?? 'fs_main';
  const callArg = (fsMatch[2] ?? '').trim().length === 0 ? '' : 'in.uv';
  return {
    wgsl: buildKernel4BglCustomSurfaceWgsl({
      skinned,
      extraVec4Count,
      ...extraGroup1,
      helperWgsl: rawFs.replace(/@fragment\s+fn\s+/, 'fn ').replace(/@location\(\s*0\s*\)\s*/g, ''),
      fsSurfaceWgsl: `  let _wgsl_c = ${fnName}(${callArg});\n  base = _wgsl_c.rgb / max(u_view.camera_pos_exposure.w, 1e-4);\n  alpha = clamp(_wgsl_c.a, 0.0, 1.0);`,
      unlit: true,
    }),
  };
}

function registerThreeCustomShaderWithProps(
  host: ExtendedMaterialCacheHost,
  shaderKey: string,
  wgsl: string,
  skinned: boolean,
  layout: readonly KernelCustomMaterialLayoutEntry[],
  props: ExtractedMaterialProps,
  vsEntry?: string,
  fsEntry?: string,
): boolean {
  if (host.registeredShaders.has(shaderKey)) return true;
  const reg = host.renderer.registerCustomShader(shaderKey, wgsl, {
    skinned,
    customMaterialLayout: layout,
    ...(vsEntry === undefined ? {} : { vertexEntryPoint: vsEntry }),
    ...(fsEntry === undefined ? {} : { fragmentEntryPoint: fsEntry }),
    ...(props.blendState === undefined ? {} : { blendState: props.blendState }),
    ...(props.alphaToCoverage ? { alphaToCoverage: true } : {}),
    ...(!props.colorWrite ? { colorWrite: false } : {}),
    ...(props.depthStencil === undefined ? {} : { depthStencil: props.depthStencil }),
    label: shaderKey,
  });
  if (reg.ok) host.registeredShaders.add(shaderKey);
  return reg.ok;
}

function resolveWgslShaderMaterialSetup(
  host: ExtendedMaterialCacheHost,
  m: ExtThreeMat,
  props: ExtractedMaterialProps,
  skinned: boolean,
  effectiveTextures: MaterialTextures,
  samplerKey: string | undefined,
): WaveEExtendedMaterialSetup | undefined {
  const packed = packWgslShaderUniforms(host, m, effectiveTextures, samplerKey);
  const compiled = compileWgslMaterialSource(m, skinned, packed);
  if (compiled === undefined) return undefined;
  const shaderKey = `three-wave-e-wgsl:${skinned ? 's' : 'r'}:${hashExtKey(compiled.wgsl)}${pipelineStateShaderSuffix(props)}`;
  if (
    !registerThreeCustomShaderWithProps(
      host,
      shaderKey,
      compiled.wgsl,
      skinned,
      packed.layout,
      props,
      compiled.vsEntry,
      compiled.fsEntry,
    )
  ) {
    return undefined;
  }
  return {
    shaderKey,
    forwardOnlyInDeferred: true,
    extraParams: packed.extraParams,
    customBindings: packed.bindings,
    waveESignature: formatWgslWaveESignature(m, packed.sig),
    waveETexRefs: packed.texRefs,
    waveETexVers: packed.texRefs.map((t) => t.version),
  };
}

function buildExtendedSurfaceOptions(
  skinned: boolean,
  kind: ShadingKind,
  g1: ReturnType<typeof buildDeduplicatedGroup1Plan>,
  secUvWgsl: ReturnType<typeof buildSecUvVaryingsAndWgsl>,
  coreLines: readonly string[],
  extWgsl: ReturnType<typeof buildExtSlotSamplesWgsl>,
  modelHooks: ReturnType<typeof buildSpecializedModelHooks>,
  specularLines: readonly string[],
  indirectLines: readonly string[],
  finishLines: readonly string[],
  needsIridHelper: boolean,
  extraVec4Count: number,
): Kernel4BglCustomSurfaceOptions {
  const helperParts = [TIER1_UV_HELPER_WGSL];
  if (needsIridHelper) helperParts.push(FORGEAX_IRIDESCENCE_HELPER_WGSL);
  if (kind === 'depth') helperParts.push(DEPTH_RGBA_PACK_WGSL);
  return {
    skinned,
    extraVec4Count,
    ...(g1.extraBindingsWgsl.length > 0 ? { extraGroup1BindingsWgsl: g1.extraBindingsWgsl } : {}),
    helperWgsl: helperParts.join('\n'),
    ...(extWgsl.vsDeformWgsl === undefined ? {} : { vsDeformWgsl: extWgsl.vsDeformWgsl }),
    ...(secUvWgsl.extraVaryings.length === 0 ? {} : { extraVaryings: secUvWgsl.extraVaryings }),
    ...(secUvWgsl.vsExtraVaryingsWgsl === undefined
      ? {}
      : { vsExtraVaryingsWgsl: secUvWgsl.vsExtraVaryingsWgsl }),
    fsSurfaceWgsl: [...coreLines, ...extWgsl.surfaceLines, ...modelHooks.surfaceTail].join('\n'),
    ...(specularLines.length === 0 ? {} : { fsSpecularOverrideWgsl: specularLines.join('\n') }),
    ...(modelHooks.preLoopWgsl === undefined
      ? {}
      : { fsDirectLightingPreLoopWgsl: modelHooks.preLoopWgsl }),
    ...(modelHooks.deltaWgsl === undefined
      ? {}
      : { fsDirectLightingDeltaWgsl: modelHooks.deltaWgsl }),
    ...(indirectLines.length === 0 ? {} : { fsIndirectLightingWgsl: indirectLines.join('\n') }),
    ...(finishLines.length === 0 ? {} : { fsFinishLightingWgsl: finishLines.join('\n') }),
    ...(modelHooks.unlit ? { unlit: true } : {}),
    ...(g1.secUvChannels.length > 0 ? { passVertexIndex: true } : {}),
    ...(g1.hasEnvCube ? { useMaterialEnvCube: true } : {}),
  };
}

function registerExtendedShadowAndPrepass(
  host: ExtendedMaterialCacheHost,
  shaderKey: string,
  skinned: boolean,
  props: ExtractedMaterialProps,
  surfaceOptions: Kernel4BglCustomSurfaceOptions,
  g1: ReturnType<typeof buildDeduplicatedGroup1Plan>,
  vsDeformWgsl: string | undefined,
  hasAlphaSlot: boolean,
  extraVec4Count: number,
): { readonly shadowShaderKey?: string; readonly depthPrepassShaderKey?: string } {
  const hasShadowDeformOrCutout = vsDeformWgsl !== undefined || (hasAlphaSlot && props.masked);
  if (!hasShadowDeformOrCutout || props.transparent) return {};
  let shadowShaderKey: string | undefined;
  const shKey = `${shaderKey}:sh:${props.shadowCullMode}`;
  if (!host.registeredShaders.has(shKey)) {
    const shWgsl = buildKernel4BglCustomShadowWgsl({
      ...surfaceOptions,
      alphaTest: props.masked,
      fsShadowWgsl: surfaceOptions.fsSurfaceWgsl,
    });
    const shReg = host.renderer.registerCustomShader(shKey, shWgsl, {
      skinned,
      colorFormats: [],
      cullMode: props.shadowCullMode,
      vertexEntryPoint: 'vs_shadow',
      ...(props.masked ? { fragmentEntryPoint: 'fs_shadow' } : {}),
      customMaterialLayout: g1.layout,
      label: shKey,
    });
    if (shReg.ok) host.registeredShaders.add(shKey);
  }
  if (host.registeredShaders.has(shKey)) shadowShaderKey = shKey;

  let depthPrepassShaderKey: string | undefined;
  if (vsDeformWgsl !== undefined && !props.masked && g1.secUvChannels.length === 0) {
    const preKey = `${shaderKey}:pre`;
    if (!host.registeredShaders.has(preKey)) {
      const preWgsl = buildForwardDepthPrepassCustomWgsl({
        skinned,
        extraVec4Count,
        ...(g1.extraBindingsWgsl.length > 0
          ? { extraGroup1BindingsWgsl: g1.extraBindingsWgsl }
          : {}),
        helperWgsl: TIER1_UV_HELPER_WGSL,
        vsDeformWgsl,
      });
      const preReg = host.renderer.registerCustomShader(preKey, preWgsl, {
        skinned,
        vertexEntryPoint: 'vs_depth_masked',
        fragmentEntryPoint: 'fs_depth_masked',
        colorFormats: [],
        customMaterialLayout: g1.layout,
        depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' },
        label: preKey,
      });
      if (preReg.ok) host.registeredShaders.add(preKey);
    }
    if (host.registeredShaders.has(preKey)) depthPrepassShaderKey = preKey;
  }
  return {
    ...(shadowShaderKey === undefined ? {} : { shadowShaderKey }),
    ...(depthPrepassShaderKey === undefined ? {} : { depthPrepassShaderKey }),
  };
}

function collectExtendedMaterialTexRefs(
  m: ExtThreeMat,
  extSlots: readonly ActiveExtSlot[],
): (Texture | undefined)[] {
  return [
    m.map ?? undefined,
    m.normalMap ?? undefined,
    m.roughnessMap ?? m.metalnessMap ?? undefined,
    m.emissiveMap ?? undefined,
    m.aoMap ?? undefined,
    m.envMap ?? undefined,
    ...extSlots.map((s) => s.tex),
  ];
}

export function resolveWaveEExtendedMaterialSetup(
  host: ExtendedMaterialCacheHost,
  rawMat: ThreeMaterialLike,
  props: ExtractedMaterialProps,
  skinned: boolean,
  primitiveTopology: KernelPrimitiveTopology,
  effectiveTextures: MaterialTextures,
  samplerKey: string | undefined,
  geometry?: BufferGeometry,
): WaveEExtendedMaterialSetup | undefined {
  if (primitiveTopology !== 'triangle-list' || !host.renderer.supportsScene4Bgl) return undefined;
  const m = rawMat as ExtThreeMat;
  const kind = classifyShadingKind(m);
  if (kind === undefined) return undefined;
  if (kind === 'wgsl-shader') {
    return resolveWgslShaderMaterialSetup(host, m, props, skinned, effectiveTextures, samplerKey);
  }
  const { slots: extSlots, mask } = collectActiveExtSlots(host, m, kind, geometry);
  const reuseAo = m.aoMap != null && (m.aoMap === m.roughnessMap || m.aoMap === m.metalnessMap);
  const tierInfo = resolveStandardMaterialTextureTier(mask, reuseAo);
  const secUvChannels = collectUsedSecondaryUvChannels(m, extSlots, geometry);
  const g1 = buildDeduplicatedGroup1Plan(
    host,
    m,
    effectiveTextures,
    samplerKey,
    extSlots,
    secUvChannels,
    geometry,
  );
  const secUvWgsl = buildSecUvVaryingsAndWgsl(g1.secUvChannels);
  const coreLines = buildCoreOverrideLines(m, g1, secUvWgsl.uvChannelExpr, geometry);
  const extWgsl = buildExtSlotSamplesWgsl(extSlots, g1, secUvWgsl.uvChannelExpr);
  const slotIds = new Set(extSlots.map((s) => s.id));
  const specularLines = [...extWgsl.specularLines];
  const finishLines = [...extWgsl.finishLines];
  const needsIrid = appendIridescenceSpecularLines(m, slotIds, specularLines);
  const overridesTrans = appendTransmissionMapLines(m, slotIds, finishLines);
  const modelHooks = buildSpecializedModelHooks(
    kind,
    slotIds,
    g1.slotSamplerIdent.get('toongrad') ?? 's_albedo',
  );
  if (modelHooks.finishWgsl !== undefined) finishLines.push(modelHooks.finishWgsl);
  const extraParams = packExtendedExtraParams(host, m, extSlots, overridesTrans, geometry);
  const extraVec4Count = extraParams.length >>> 2;
  const surfaceOptions = buildExtendedSurfaceOptions(
    skinned,
    kind,
    g1,
    secUvWgsl,
    coreLines,
    extWgsl,
    modelHooks,
    specularLines,
    extWgsl.indirectLines,
    finishLines,
    needsIrid,
    extraVec4Count,
  );
  let wgsl = buildKernel4BglCustomSurfaceWgsl(surfaceOptions);
  if (modelHooks.postProcessShadowCatcher) {
    wgsl = applyShadowCatcherVisHook(wgsl);
  } else if (kind === 'toon') {
    wgsl = wgsl.replaceAll('      if (dot(n, l) <= 0.0) {\n        continue;\n      }\n', '');
  }
  const shaderKey = `three-wave-e-${kind}-${tierInfo.tier}:${skinned ? 's' : 'r'}:${hashExtKey(wgsl)}${pipelineStateShaderSuffix(props)}`;
  if (!registerThreeCustomShaderWithProps(host, shaderKey, wgsl, skinned, g1.layout, props)) {
    return undefined;
  }
  const companions = registerExtendedShadowAndPrepass(
    host,
    shaderKey,
    skinned,
    props,
    surfaceOptions,
    g1,
    extWgsl.vsDeformWgsl,
    slotIds.has('alpha'),
    extraVec4Count,
  );
  const allTexRefs = collectExtendedMaterialTexRefs(m, extSlots);
  return {
    shaderKey,
    ...companions,
    forwardOnlyInDeferred: true,
    ...(overridesTrans ? { overridesTransmission: true } : {}),
    extraParams,
    customBindings: g1.bindings,
    waveESignature: formatStandardWaveESignature(kind, m, extSlots, extraParams),
    waveETexRefs: allTexRefs,
    waveETexVers: allTexRefs.map((t) => (t !== undefined ? t.version : -1)),
  };
}

function formatWgslWaveESignature(m: ExtThreeMat, packedSig: string): string {
  const hook = (m.userData as Record<string, unknown> | undefined)?.forgeaxWgsl;
  const hookStr = typeof hook === 'string' ? hook : hook !== undefined ? JSON.stringify(hook) : '';
  const vs = typeof m.vertexShader === 'string' ? m.vertexShader : '';
  const fs = typeof m.fragmentShader === 'string' ? m.fragmentShader : '';
  return `wgsl:${hashExtKey(`${hookStr}|${vs}|${fs}`)}:${packedSig}`;
}

function formatStandardWaveESignature(
  kind: ShadingKind,
  m: ExtThreeMat,
  extSlots: readonly ActiveExtSlot[],
  extraParams: Float32Array,
): string {
  const slotPart = extSlots
    .map((s) => `${s.id}=${s.texKey}@${s.samplerKey ?? ''}:ch${s.uvChannel}:v${s.tex.version}`)
    .join(';');
  const envPart = m.envMap != null ? `env=${m.envMap.uuid}:v${m.envMap.version}` : '';
  const depthPack = kind === 'depth' ? `dp=${m.depthPacking ?? 3200}` : '';
  const paramDigest = hashExtKey(
    Array.from(extraParams)
      .map((v) => v.toFixed(5))
      .join(','),
  );
  return `we:${kind}:${depthPack}:${envPart}:${slotPart}:${paramDigest}`;
}

export function computeWaveEMaterialSignature(
  host: ExtendedMaterialCacheHost,
  rawMat: ThreeMaterialLike,
  geometry?: BufferGeometry,
): string | undefined {
  const m = rawMat as ExtThreeMat;
  const kind = classifyShadingKind(m);
  if (kind === undefined) return undefined;
  if (kind === 'wgsl-shader') {
    const uniforms = m.uniforms ?? {};
    const keys = Object.keys(uniforms).sort();
    const floats: number[] = [];
    const texKeys: string[] = [];
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k === undefined) continue;
      const val = uniforms[k]?.value;
      if (val != null && typeof val === 'object' && (val as Texture).isTexture === true) {
        const entry = host.ensureTexture(val as Texture);
        if (entry !== undefined) texKeys.push(`${k}=${entry.key}`);
      } else {
        appendUniformValueFloats(val, floats);
      }
    }
    while ((floats.length & 3) !== 0) floats.push(0);
    if (floats.length === 0) floats.push(0, 0, 0, 0);
    const packedSig = `wgsl:${floats.map((v) => v.toFixed(5)).join(',')}:${texKeys.join(',')}`;
    return formatWgslWaveESignature(m, packedSig);
  }
  const { slots: extSlots } = collectActiveExtSlots(host, m, kind, geometry);
  const slotIds = new Set(extSlots.map((s) => s.id));
  const overridesTrans =
    (m.transmission ?? 0) > 0 && (slotIds.has('trans') || slotIds.has('thick'));
  const extra = packExtendedExtraParams(host, m, extSlots, overridesTrans, geometry);
  return formatStandardWaveESignature(kind, m, extSlots, extra);
}
