// Non-TSL material shader extensions (Wave E Tier-1 multi-map / multi-UV / specialized shading,
// Matcap / alphaMap, per-material envMap / specularIntensityMap, legacy secondary UV, bump /
// clearcoat maps, built-in pipeline variants, and custom shadow-cull shaders) extracted from
// ThreeDirectAssetCache so direct-asset-cache.ts stays well under the 3,800-line ceiling.

import {
  type BufferId,
  buildKernel4BglCustomSurfaceWgsl,
  type KernelPrimitiveTopology,
  type KernelStandardMaterialCustomBinding,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import type { BufferGeometry, Texture } from 'three/src/Three.Core.js';

import {
  buildMatcapOrAlphaWgsl,
  buildMaterialExtBindings,
  type DirectMatEnvSetupLike,
} from './direct-asset-cache-gc';
import { resolveBumpClearcoatMapSetup } from './direct-bump-clearcoat-maps';
import {
  type ExtendedMaterialCacheHost,
  resolveWaveEExtendedMaterialSetup,
} from './direct-extended-materials';
import { NORMAL_MATERIAL_SURFACE_WGSL } from './direct-material-blend';
import {
  type ExtractedMaterialProps,
  type MaterialTextures,
  packAlphaMapUvParams,
  packMaterialExtExtraParams,
  primaryMaterialTexture,
  type ThreeMaterialLike,
} from './direct-material-packing';
import {
  buildAlphaMapShadowWgsl,
  buildMultiUvMapCustomBindings,
  buildMultiUvMapShaderKey,
  buildMultiUvMapShaderSpec,
  buildStandardShadowCullWgsl,
  EXTRA_TANGENT_BINDING,
  hasDistinctTextureUvTransform,
  MAT_ALPHA_CUSTOM_LAYOUT,
  MAT_ENV_AND_SPEC_CUSTOM_LAYOUT,
  MAT_ENV_CUSTOM_LAYOUT,
  MAT_MATCAP_ALPHA_CUSTOM_LAYOUT,
  MAT_SPEC_INTENSITY_CUSTOM_LAYOUT,
  MULTI_UV_AO_BINDINGS,
  MULTI_UV_LM_BINDINGS,
  needsExtraTangentBinding,
  packMultiUvMapExtraParams,
  pipelineStateShaderSuffix,
  resolveMeshPrimaryUvChannel,
  resolveTextureSecUvAttr,
  UNBIASED_SHADOW_DEPTH_STENCIL,
} from './direct-multi-uv-maps';
import {
  buildSamplerSpecForTexture,
  type DirectTextureEntry,
  type ResolvedDirectEnvCubemap,
} from './direct-texture-packing';

export type NonTslExtensionCacheHost = ExtendedMaterialCacheHost;

const EMPTY_WARM_TEXTURES: MaterialTextures = {
  mapTex: undefined,
  normTex: undefined,
  mrTex: undefined,
  emTex: undefined,
  aoTex: undefined,
};

function buildMaterialExtShaderSpec(
  skinned: boolean,
  hasEnv: boolean,
  hasSpec: boolean,
  hasCustomAoUv: boolean,
): {
  readonly baseKey: string;
  readonly layout: typeof MAT_ENV_AND_SPEC_CUSTOM_LAYOUT;
  readonly wgsl: string;
} {
  const suffix = skinned ? 'skinned' : 'rigid';
  const aoSuffix = hasCustomAoUv ? '-ao0' : '';
  const baseKey =
    hasEnv && hasSpec
      ? `three-mat-env-spec-${suffix}${aoSuffix}`
      : hasEnv
        ? `three-mat-env-${suffix}${aoSuffix}`
        : `three-mat-spec-${suffix}${aoSuffix}`;
  const extraBindingsWgsl =
    hasEnv && hasSpec
      ? '@group(1) @binding(7) var t_mat_env_cube: texture_cube<f32>;\n@group(1) @binding(8) var t_spec_intensity: texture_2d<f32>;'
      : hasEnv
        ? '@group(1) @binding(7) var t_mat_env_cube: texture_cube<f32>;'
        : '@group(1) @binding(7) var t_spec_intensity: texture_2d<f32>;';
  const layout =
    hasEnv && hasSpec
      ? MAT_ENV_AND_SPEC_CUSTOM_LAYOUT
      : hasEnv
        ? MAT_ENV_CUSTOM_LAYOUT
        : MAT_SPEC_INTENSITY_CUSTOM_LAYOUT;
  const surfaceParts: string[] = [];
  if (hasSpec) {
    surfaceParts.push(`  let spec_uv = vec2<f32>(
    u_mat.extra[1].x * in.uv.x + u_mat.extra[1].z * in.uv.y + u_mat.extra[2].x,
    u_mat.extra[1].y * in.uv.x + u_mat.extra[1].w * in.uv.y + u_mat.extra[2].y,
  );
  specular_intensity = max(u_mat.extra[0].w, 0.0) * textureSample(t_spec_intensity, s_albedo, spec_uv).a;`);
  }
  if (hasCustomAoUv) {
    surfaceParts.push(`  let ao_uv = vec2<f32>(
    u_mat.extra[3].x * in.uv.x + u_mat.extra[3].z * in.uv.y + u_mat.extra[4].x,
    u_mat.extra[3].y * in.uv.x + u_mat.extra[3].w * in.uv.y + u_mat.extra[4].y,
  );
  ao = mix(1.0, textureSample(t_occlusion, s_albedo, ao_uv).r, clamp(u_mat.emissive_occ.w, 0.0, 1.0));`);
  }
  const wgsl = buildKernel4BglCustomSurfaceWgsl({
    skinned,
    extraVec4Count: hasCustomAoUv ? 5 : hasSpec ? 3 : 1,
    extraGroup1BindingsWgsl: extraBindingsWgsl,
    fsSurfaceWgsl: surfaceParts.join('\n'),
    useMaterialEnvCube: hasEnv,
  });
  return { baseKey, layout, wgsl };
}

function ensureMaterialExtShader(
  host: NonTslExtensionCacheHost,
  skinned: boolean,
  hasEnv: boolean,
  hasSpec: boolean,
  props?: ExtractedMaterialProps,
  hasCustomAoUv = false,
): string | undefined {
  const { baseKey, layout, wgsl } = buildMaterialExtShaderSpec(
    skinned,
    hasEnv,
    hasSpec,
    hasCustomAoUv,
  );
  const pipeSuffix = props !== undefined ? pipelineStateShaderSuffix(props) : '';
  const shaderKey = pipeSuffix.length > 0 ? `${baseKey}${pipeSuffix}` : baseKey;
  if (host.registeredShaders.has(shaderKey)) return shaderKey;
  const reg = host.renderer.registerCustomShader(shaderKey, wgsl, {
    skinned,
    customMaterialLayout: layout,
    ...(props?.blendState === undefined ? {} : { blendState: props.blendState }),
    ...(props?.alphaToCoverage ? { alphaToCoverage: true } : {}),
    ...(props?.colorWrite === false ? { colorWrite: false } : {}),
    ...(props?.depthStencil === undefined ? {} : { depthStencil: props.depthStencil }),
    label: shaderKey,
  });
  if (!reg.ok) return undefined;
  host.registeredShaders.add(shaderKey);
  return shaderKey;
}

function ensureMultiUvMapShader(
  host: NonTslExtensionCacheHost,
  secAttrName: string | undefined,
  useSecAo: boolean,
  hasLightMap: boolean,
  useSecLightMap: boolean,
  skinned: boolean,
  props: ExtractedMaterialProps,
  useSecMr = false,
  useExtraTangent = false,
  useCustomAoUv0 = false,
): string | undefined {
  const shaderKey = buildMultiUvMapShaderKey(
    secAttrName,
    useSecAo,
    hasLightMap,
    useSecLightMap,
    skinned,
    props,
    useSecMr,
    useExtraTangent,
    useCustomAoUv0,
  );
  if (host.registeredShaders.has(shaderKey)) return shaderKey;
  const spec = buildMultiUvMapShaderSpec(
    secAttrName !== undefined,
    useSecAo,
    hasLightMap,
    useSecLightMap,
    skinned,
    useSecMr,
    useExtraTangent,
    useCustomAoUv0,
  );
  const reg = host.renderer.registerCustomShader(shaderKey, spec.wgsl, {
    skinned,
    customMaterialLayout: spec.customMaterialLayout,
    ...(props.blendState === undefined ? {} : { blendState: props.blendState }),
    ...(props.alphaToCoverage ? { alphaToCoverage: true } : {}),
    ...(!props.colorWrite ? { colorWrite: false } : {}),
    ...(props.depthStencil === undefined ? {} : { depthStencil: props.depthStencil }),
    label: shaderKey,
  });
  if (!reg.ok) return undefined;
  host.registeredShaders.add(shaderKey);
  return shaderKey;
}

function resolveSecUvBuffer(
  host: NonTslExtensionCacheHost,
  secAttr: string | undefined,
  hasLightMap: boolean,
  geometry?: BufferGeometry,
): BufferId | undefined {
  if (secAttr === undefined || geometry === undefined) return undefined;
  const binding = hasLightMap ? MULTI_UV_LM_BINDINGS[secAttr] : MULTI_UV_AO_BINDINGS[secAttr];
  return binding !== undefined ? host.ensureCustomAttrBuffer(geometry, binding) : undefined;
}

function resolveMultiUvCandidateChannels(
  host: NonTslExtensionCacheHost,
  m: ThreeMaterialLike,
  props: ExtractedMaterialProps,
  geometry?: BufferGeometry,
) {
  const primaryCh = resolveMeshPrimaryUvChannel(m);
  const aoAttr = resolveTextureSecUvAttr(m.aoMap, primaryCh, geometry);
  const mrAttr =
    resolveTextureSecUvAttr(m.roughnessMap, primaryCh, geometry) ??
    resolveTextureSecUvAttr(m.metalnessMap, primaryCh, geometry);
  const lmTex = m.lightMap ?? undefined;
  const lmEntry = lmTex !== undefined ? host.ensureTexture(lmTex) : undefined;
  const hasLightMap = lmEntry !== undefined;
  const lmAttr = hasLightMap ? resolveTextureSecUvAttr(lmTex, primaryCh, geometry) : undefined;
  const secAttr = aoAttr ?? lmAttr ?? mrAttr;
  const wantsExtraTangent = needsExtraTangentBinding(m, geometry);
  const useCustomAoUv0 =
    aoAttr === undefined && hasDistinctTextureUvTransform(m.aoMap, props.uvTransform);
  if (!hasLightMap && secAttr === undefined && !wantsExtraTangent && !useCustomAoUv0) {
    return undefined;
  }
  return {
    aoAttr,
    mrAttr,
    lmTex,
    lmEntryKey: lmEntry?.key,
    hasLightMap,
    lmAttr,
    secAttr,
    wantsExtraTangent,
    useCustomAoUv0,
  };
}

function resolveMultiUvMapSetup(
  host: NonTslExtensionCacheHost,
  m: ThreeMaterialLike,
  props: ExtractedMaterialProps,
  skinned: boolean,
  primitiveTopology: KernelPrimitiveTopology,
  effectiveTextures: MaterialTextures,
  samplerKey: string | undefined,
  geometry?: BufferGeometry,
): DirectMatEnvSetupLike | undefined {
  if (primitiveTopology !== 'triangle-list' || !host.renderer.supportsScene4Bgl) {
    return undefined;
  }
  const cand = resolveMultiUvCandidateChannels(host, m, props, geometry);
  if (cand === undefined) return undefined;
  const secBufferId = resolveSecUvBuffer(host, cand.secAttr, cand.hasLightMap, geometry);
  const activeSecAttr = secBufferId !== undefined ? cand.secAttr : undefined;
  const tanBufferId = cand.wantsExtraTangent
    ? host.ensureCustomAttrBuffer(geometry, EXTRA_TANGENT_BINDING)
    : undefined;
  const useExtraTangent = tanBufferId !== undefined;
  const useSecAo = activeSecAttr !== undefined && cand.aoAttr === activeSecAttr;
  const useSecMr = activeSecAttr !== undefined && cand.mrAttr === activeSecAttr;
  const useSecLightMap =
    cand.hasLightMap && activeSecAttr !== undefined && cand.lmAttr === activeSecAttr;
  if (!cand.hasLightMap && !useSecAo && !useSecMr && !useExtraTangent && !cand.useCustomAoUv0) {
    return undefined;
  }
  const shaderKey = ensureMultiUvMapShader(
    host,
    activeSecAttr,
    useSecAo,
    cand.hasLightMap,
    useSecLightMap,
    skinned,
    props,
    useSecMr,
    useExtraTangent,
    cand.useCustomAoUv0,
  );
  if (shaderKey === undefined) return undefined;
  const { extraParams, lightMapIntensity } = packMultiUvMapExtraParams(
    m,
    useSecAo,
    cand.hasLightMap,
    cand.lmTex,
    useSecMr,
    cand.useCustomAoUv0,
  );
  const lmSamplerKey =
    cand.hasLightMap && cand.lmTex !== undefined
      ? host.ensureSamplerKeyForTexture(cand.lmTex)
      : undefined;
  const customBindings = buildMultiUvMapCustomBindings(
    effectiveTextures,
    samplerKey,
    cand.lmEntryKey,
    lmSamplerKey,
    secBufferId,
    tanBufferId,
  );
  return {
    shaderKey,
    extraParams,
    customBindings,
    ...(cand.hasLightMap && cand.lmTex !== undefined
      ? { lightMap: cand.lmTex, lightMapVer: cand.lmTex.version, lightMapIntensity }
      : {}),
  };
}

function ensureShadowCullShader(
  host: NonTslExtensionCacheHost,
  cullMode: 'back' | 'front' | 'none',
  skinned = false,
): string | undefined {
  const key = skinned
    ? `three-mat-shadow-cull-skinned-${cullMode}`
    : `three-mat-shadow-cull-${cullMode}`;
  if (host.registeredShaders.has(key)) return key;
  const reg = host.renderer.registerCustomShader(key, buildStandardShadowCullWgsl(skinned), {
    skinned,
    vertexEntryPoint: 'vs_shadow',
    fragmentEntryPoint: 'fs_shadow',
    colorFormats: [],
    cullMode,
    depthStencil: UNBIASED_SHADOW_DEPTH_STENCIL,
    label: key,
  });
  if (!reg.ok) return undefined;
  host.registeredShaders.add(key);
  return key;
}

function ensureAlphaMapShadowShader(
  host: NonTslExtensionCacheHost,
  hasMatcapTex: boolean,
  cullMode: 'back' | 'front' | 'none',
): string | undefined {
  const key = hasMatcapTex
    ? `three-mat-matcap-alpha-shadow-${cullMode}`
    : `three-mat-alpha-shadow-${cullMode}`;
  if (host.registeredShaders.has(key)) return key;
  const reg = host.renderer.registerCustomShader(key, buildAlphaMapShadowWgsl(), {
    vertexEntryPoint: 'vs_shadow',
    fragmentEntryPoint: 'fs_shadow',
    colorFormats: [],
    cullMode,
    customMaterialLayout: hasMatcapTex ? MAT_MATCAP_ALPHA_CUSTOM_LAYOUT : MAT_ALPHA_CUSTOM_LAYOUT,
    label: key,
  });
  if (!reg.ok) return undefined;
  host.registeredShaders.add(key);
  return key;
}

function ensureMatcapOrAlphaShader(
  host: NonTslExtensionCacheHost,
  skinned: boolean,
  isMatcap: boolean,
  hasMatcapTex: boolean,
  hasAlpha: boolean,
  props: ExtractedMaterialProps,
): string | undefined {
  const suffix = `${skinned ? 's' : 'r'}:${props.blendKey}:${props.alphaToCoverage ? 'a2c' : 'no'}`;
  const mcTag = isMatcap ? (hasMatcapTex ? 'matcap-tex' : 'matcap-def') : '';
  const kind = mcTag.length > 0 ? (hasAlpha ? `${mcTag}-alpha` : mcTag) : 'alpha';
  const shaderKey = `three-mat-${kind}-${suffix}`;
  if (host.registeredShaders.has(shaderKey)) return shaderKey;
  const { wgsl, layout } = buildMatcapOrAlphaWgsl(skinned, isMatcap, hasMatcapTex, hasAlpha);
  const reg = host.renderer.registerCustomShader(shaderKey, wgsl, {
    skinned,
    ...(layout === undefined ? {} : { customMaterialLayout: layout }),
    ...(props.blendState === undefined ? {} : { blendState: props.blendState }),
    ...(props.alphaToCoverage ? { alphaToCoverage: true } : {}),
    label: shaderKey,
  });
  if (!reg.ok) return undefined;
  host.registeredShaders.add(shaderKey);
  return shaderKey;
}

function buildMatcapOrAlphaBindings(
  host: NonTslExtensionCacheHost,
  effectiveTextures: MaterialTextures,
  samplerKey: string | undefined,
  alphaMap: Texture | undefined,
  alphaTexKey: string | undefined,
  matcapMap: Texture | undefined,
  matcapTexKey: string | undefined,
): KernelStandardMaterialCustomBinding[] | undefined {
  if (alphaTexKey === undefined && matcapTexKey === undefined) return undefined;
  const bindings: KernelStandardMaterialCustomBinding[] = [
    { binding: 1, kind: 'texture', textureKey: effectiveTextures.mapTex?.key },
    { binding: 2, kind: 'sampler', samplerKey },
    { binding: 3, kind: 'texture', textureKey: effectiveTextures.normTex?.key },
    { binding: 4, kind: 'texture', textureKey: effectiveTextures.mrTex?.key },
    { binding: 5, kind: 'texture', textureKey: effectiveTextures.emTex?.key },
    { binding: 6, kind: 'texture', textureKey: effectiveTextures.aoTex?.key },
  ];
  if (alphaTexKey !== undefined) {
    bindings.push(
      { binding: 7, kind: 'texture', textureKey: alphaTexKey },
      {
        binding: 8,
        kind: 'sampler',
        samplerKey: host.ensureSamplerKeyForTexture(alphaMap) ?? samplerKey,
      },
    );
  }
  if (matcapTexKey !== undefined) {
    const slot = alphaTexKey !== undefined ? 9 : 7;
    bindings.push(
      { binding: slot, kind: 'texture', textureKey: matcapTexKey },
      {
        binding: slot + 1,
        kind: 'sampler',
        samplerKey: host.ensureSamplerKeyForTexture(matcapMap) ?? samplerKey,
      },
    );
  }
  return bindings;
}

function resolveMatcapOrAlphaSetup(
  host: NonTslExtensionCacheHost,
  m: ThreeMaterialLike,
  props: ExtractedMaterialProps,
  skinned: boolean,
  primitiveTopology: KernelPrimitiveTopology,
  effectiveTextures: MaterialTextures,
  samplerKey: string | undefined,
): (DirectMatEnvSetupLike & { readonly shadowShaderKey?: string | undefined }) | undefined {
  const isMatcap = m.isMeshMatcapMaterial === true;
  const alphaMap = m.alphaMap ?? undefined;
  if (
    (!isMatcap && alphaMap === undefined) ||
    primitiveTopology !== 'triangle-list' ||
    !host.renderer.supportsScene4Bgl
  ) {
    return undefined;
  }
  const matcapMap = isMatcap ? (m.matcap ?? undefined) : undefined;
  const matcapTex = matcapMap !== undefined ? host.ensureTexture(matcapMap) : undefined;
  const alphaTex = alphaMap !== undefined ? host.ensureTexture(alphaMap) : undefined;
  const hasAlpha = alphaTex !== undefined;
  const hasMatcapTex = matcapTex !== undefined;
  const shaderKey = ensureMatcapOrAlphaShader(
    host,
    skinned,
    isMatcap,
    hasMatcapTex,
    hasAlpha,
    props,
  );
  if (shaderKey === undefined) return undefined;
  const shadowShaderKey = hasAlpha
    ? ensureAlphaMapShadowShader(host, hasMatcapTex, props.shadowCullMode)
    : undefined;
  const extraParams = packAlphaMapUvParams(alphaMap);
  const customBindings = buildMatcapOrAlphaBindings(
    host,
    effectiveTextures,
    samplerKey,
    alphaMap,
    alphaTex?.key,
    matcapMap,
    matcapTex?.key,
  );
  return {
    shaderKey,
    ...(shadowShaderKey === undefined ? {} : { shadowShaderKey }),
    extraParams,
    ...(customBindings === undefined ? {} : { customBindings }),
    ...(alphaMap !== undefined ? { alphaMap, alphaMapVer: alphaMap.version } : {}),
    ...(matcapMap !== undefined ? { matcapMap, matcapMapVer: matcapMap.version } : {}),
  };
}

function resolveMaterialEnvCubeSetup(
  host: NonTslExtensionCacheHost,
  m: ThreeMaterialLike,
  props: ExtractedMaterialProps,
  skinned: boolean,
  primitiveTopology: KernelPrimitiveTopology,
  effectiveTextures: MaterialTextures,
  samplerKey: string | undefined,
): DirectMatEnvSetupLike | undefined {
  const envMap = m.envMap ?? undefined;
  const specMap = m.specularIntensityMap ?? undefined;
  if (
    (envMap === undefined && specMap === undefined) ||
    primitiveTopology !== 'triangle-list' ||
    !host.renderer.supportsScene4Bgl
  ) {
    return undefined;
  }
  const envCube = envMap !== undefined ? host.ensureEnvironmentCubemap(envMap) : undefined;
  const specTex = specMap !== undefined ? host.ensureTexture(specMap) : undefined;
  if (envCube === undefined && specTex === undefined) return undefined;

  const hasCustomAoUv = hasDistinctTextureUvTransform(m.aoMap, props.uvTransform);
  const shaderKey = ensureMaterialExtShader(
    host,
    skinned,
    envCube !== undefined,
    specTex !== undefined,
    props,
    hasCustomAoUv,
  );
  if (shaderKey === undefined) return undefined;

  const customBindings = buildMaterialExtBindings(effectiveTextures, samplerKey, envCube, specTex);
  const specScalar = m.specularIntensity ?? 1.0;
  const extraParams = packMaterialExtExtraParams(
    envCube,
    specMap,
    specTex !== undefined,
    m.aoMap,
    specScalar,
    hasCustomAoUv,
  );
  return {
    shaderKey,
    extraParams,
    customBindings,
    ...(envCube !== undefined && envMap !== undefined ? { envMap, envMapVer: envMap.version } : {}),
    ...(specTex !== undefined && specMap !== undefined
      ? {
          specIntensityMap: specMap,
          specIntensityMapVer: specMap.version,
          specIntensityScalar: specScalar,
        }
      : {}),
  };
}

function resolveBuiltInPipelineShader(
  host: NonTslExtensionCacheHost,
  props: ExtractedMaterialProps,
  skinned: boolean,
  primitiveTopology: KernelPrimitiveTopology,
): DirectMatEnvSetupLike | undefined {
  if (primitiveTopology !== 'triangle-list' || !host.renderer.supportsScene4Bgl) {
    return undefined;
  }
  const needsCustom =
    props.isNormalMaterial ||
    props.blendState !== undefined ||
    props.alphaToCoverage ||
    !props.colorWrite ||
    props.depthStencil !== undefined;
  if (!needsCustom) return undefined;
  const shaderKey = `three-mat-pipe:${skinned ? 's' : 'r'}:${props.isNormalMaterial ? 'n' : 'p'}:${props.blendKey}:${props.alphaToCoverage ? 'a2c' : 'no'}:${props.colorWrite ? 'cw' : 'ncw'}:${props.stencilKey}`;
  if (!host.registeredShaders.has(shaderKey)) {
    const wgsl = buildKernel4BglCustomSurfaceWgsl({
      skinned,
      extraVec4Count: 0,
      fsSurfaceWgsl: props.isNormalMaterial ? NORMAL_MATERIAL_SURFACE_WGSL : '',
      ...(props.isNormalMaterial ? { unlit: true } : {}),
    });
    const reg = host.renderer.registerCustomShader(shaderKey, wgsl, {
      skinned,
      ...(props.blendState === undefined ? {} : { blendState: props.blendState }),
      ...(props.alphaToCoverage ? { alphaToCoverage: true } : {}),
      ...(!props.colorWrite ? { colorWrite: false } : {}),
      ...(props.depthStencil === undefined ? {} : { depthStencil: props.depthStencil }),
      label: shaderKey,
    });
    if (!reg.ok) return undefined;
    host.registeredShaders.add(shaderKey);
  }
  return { shaderKey, extraParams: new Float32Array(0) };
}

export function resolveNonTslMaterialExtensions(
  host: NonTslExtensionCacheHost,
  m: ThreeMaterialLike,
  props: ExtractedMaterialProps,
  skinned: boolean,
  primitiveTopology: KernelPrimitiveTopology,
  effectiveTextures: MaterialTextures,
  samplerKey: string | undefined,
  geometry?: BufferGeometry,
): {
  readonly extMat: DirectMatEnvSetupLike | undefined;
  readonly shadowKey: string | undefined;
} {
  const waveE = resolveWaveEExtendedMaterialSetup(
    host,
    m,
    props,
    skinned,
    primitiveTopology,
    effectiveTextures,
    samplerKey,
    geometry,
  );
  if (waveE !== undefined) {
    return { extMat: waveE, shadowKey: waveE.shadowShaderKey };
  }
  const matcapAlpha = resolveMatcapOrAlphaSetup(
    host,
    m,
    props,
    skinned,
    primitiveTopology,
    effectiveTextures,
    samplerKey,
  );
  if (matcapAlpha !== undefined) {
    return { extMat: matcapAlpha, shadowKey: matcapAlpha.shadowShaderKey };
  }
  const matEnv = resolveMaterialEnvCubeSetup(
    host,
    m,
    props,
    skinned,
    primitiveTopology,
    effectiveTextures,
    samplerKey,
  );
  if (matEnv !== undefined) return { extMat: matEnv, shadowKey: undefined };
  const multiUvMap = resolveMultiUvMapSetup(
    host,
    m,
    props,
    skinned,
    primitiveTopology,
    effectiveTextures,
    samplerKey,
    geometry,
  );
  if (multiUvMap !== undefined) return { extMat: multiUvMap, shadowKey: undefined };
  const bumpCc = resolveBumpClearcoatMapSetup(
    host,
    m,
    props,
    skinned,
    primitiveTopology,
    effectiveTextures,
    samplerKey,
  );
  if (bumpCc !== undefined) return { extMat: bumpCc, shadowKey: undefined };
  const pipeShader = resolveBuiltInPipelineShader(host, props, skinned, primitiveTopology);
  return { extMat: pipeShader, shadowKey: undefined };
}

export function resolveCustomShadowShaderKey(
  host: NonTslExtensionCacheHost,
  m: ThreeMaterialLike,
  props: ExtractedMaterialProps,
  skinned: boolean,
  primitiveTopology: KernelPrimitiveTopology,
  tslShadowKey: string | undefined,
  extShadowKey: string | undefined,
): string | undefined {
  const explicit = tslShadowKey ?? extShadowKey;
  if (explicit !== undefined) return explicit;
  if (primitiveTopology !== 'triangle-list' || !host.renderer.supportsScene4Bgl) {
    return undefined;
  }
  if (m.shadowSide == null && props.shadowCullMode === props.cullMode) {
    return undefined;
  }
  return ensureShadowCullShader(host, props.shadowCullMode, skinned);
}

export function warmNonTslMaterialShaders(
  host: NonTslExtensionCacheHost,
  m: ThreeMaterialLike,
  props: ExtractedMaterialProps,
  skinned: boolean,
  primitiveTopology: KernelPrimitiveTopology,
  geometry?: BufferGeometry,
): void {
  const warmHost: NonTslExtensionCacheHost = {
    renderer: host.renderer,
    registeredShaders: host.registeredShaders,
    ensureTexture: (tex): DirectTextureEntry | undefined =>
      tex == null
        ? undefined
        : {
            source: tex,
            key: `warm-${tex.uuid}`,
            textureId: 0 as TextureId,
            version: tex.version,
            external: false,
            isDepthTexture: false,
            lastCheckedEpoch: 0,
            gpuGeneration: 0,
          },
    ensureSamplerKeyForTexture: (tex): string | undefined =>
      tex == null ? undefined : buildSamplerSpecForTexture(tex).key,
    ensureEnvironmentCubemap: (): ResolvedDirectEnvCubemap => ({
      textureId: 0 as TextureId,
      mipCount: 1,
      prefiltered: false,
    }),
    ensureCustomAttrBuffer: (): BufferId => 0 as BufferId,
  };
  const primaryTex = primaryMaterialTexture(m);
  const primarySamplerKey =
    primaryTex == null ? undefined : buildSamplerSpecForTexture(primaryTex).key;
  const waveE = resolveWaveEExtendedMaterialSetup(
    warmHost,
    m,
    props,
    skinned,
    primitiveTopology,
    EMPTY_WARM_TEXTURES,
    primarySamplerKey,
    geometry,
  );
  if (waveE !== undefined) {
    resolveCustomShadowShaderKey(
      host,
      m,
      props,
      skinned,
      primitiveTopology,
      undefined,
      waveE.shadowShaderKey,
    );
    return;
  }
  const isMatcap = m.isMeshMatcapMaterial === true;
  const hasMatcapTex = isMatcap && m.matcap != null;
  const hasAlpha = m.alphaMap != null;
  if (isMatcap || hasAlpha) {
    ensureMatcapOrAlphaShader(host, skinned, isMatcap, hasMatcapTex, hasAlpha, props);
    if (hasAlpha) {
      ensureAlphaMapShadowShader(host, hasMatcapTex, props.shadowCullMode);
    }
    return;
  }
  const hasEnv = m.envMap != null;
  const hasSpec = m.specularIntensityMap != null;
  if (hasEnv || hasSpec) {
    const hasCustomAoUv = hasDistinctTextureUvTransform(m.aoMap, props.uvTransform);
    ensureMaterialExtShader(host, skinned, hasEnv, hasSpec, props, hasCustomAoUv);
  } else {
    resolveBuiltInPipelineShader(host, props, skinned, primitiveTopology);
  }
  resolveCustomShadowShaderKey(host, m, props, skinned, primitiveTopology, undefined, undefined);
}
