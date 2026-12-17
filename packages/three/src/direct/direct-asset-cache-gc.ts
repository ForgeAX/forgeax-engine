// Lightweight GC cleanup tokens and custom-shader ref-count tracking for ThreeDirectAssetCache.
// Keeps FinalizationRegistry heldValues free of references to Three.js objects, BufferAttributes,
// or Float32Arrays so attribute callbacks (e.g. onUploadCallback) cannot form uncollectable cycles.

import {
  type BufferId,
  buildKernel4BglCustomSurfaceWgsl,
  FORWARD_SHADOW_COLOR_ENTRY,
  type KernelCustomMaterialLayoutEntry,
  type KernelPrimitiveTopology,
  type KernelStandardCustomShaderOptions,
  type KernelStandardMaterialCustomBinding,
  type KernelStandardMaterialInput,
  LAYOUT_FAMILY_FORWARD_SCREEN_SHADOW,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import type { BufferGeometry, Material, Texture } from 'three/src/Three.Core.js';
import { ThreeCompatibilityError } from '../compatibility-error';
import { extractDirectLightsNodeSkylight } from './direct-camera-env';
import { type DirectCompatibilityLedger, describeThreeOwner } from './direct-compat-ledger';
import type { ThreeAttribute } from './direct-geometry-packing';
import {
  applyMaterialRasterOverridesToKernelInput,
  type DirectMaterialEntry,
  type ExtractedMaterialProps,
  type MaterialTextures,
} from './direct-material-packing';
import {
  ALPHA_MAP_SURFACE_WGSL,
  MAT_ALPHA_CUSTOM_LAYOUT,
  MAT_MATCAP_ALPHA_CUSTOM_LAYOUT,
  MATCAP_DEFAULT_SURFACE_WGSL,
  MATCAP_TEX_SURFACE_WGSL,
} from './direct-multi-uv-maps';
import type { DirectNodeSurfacePlan } from './direct-node-surface';
import type { DirectTextureEntry } from './direct-texture-packing';

export function buildMaterialExtBindings(
  effectiveTextures: MaterialTextures,
  samplerKey: string | undefined,
  envCube: { readonly textureId: TextureId } | undefined,
  specTex: DirectTextureEntry | undefined,
): KernelStandardMaterialCustomBinding[] {
  const bindings: KernelStandardMaterialCustomBinding[] = [
    { binding: 1, kind: 'texture', textureKey: effectiveTextures.mapTex?.key },
    { binding: 2, kind: 'sampler', samplerKey },
    { binding: 3, kind: 'texture', textureKey: effectiveTextures.normTex?.key },
    { binding: 4, kind: 'texture', textureKey: effectiveTextures.mrTex?.key },
    { binding: 5, kind: 'texture', textureKey: effectiveTextures.emTex?.key },
    { binding: 6, kind: 'texture', textureKey: effectiveTextures.aoTex?.key },
  ];
  if (envCube !== undefined) {
    bindings.push({
      binding: 7,
      kind: 'texture',
      textureId: envCube.textureId,
      cubeView: true,
    });
  }
  if (specTex !== undefined) {
    bindings.push({
      binding: envCube !== undefined ? 8 : 7,
      kind: 'texture',
      textureKey: specTex.key,
    });
  }
  return bindings;
}

export function invokeAttrUploadCallback(
  attr: ThreeAttribute | null | undefined,
  seenInterleaved?: Set<object>,
): void {
  if (attr === null || attr === undefined) return;
  const raw = attr as unknown as {
    onUploadCallback?: () => void;
    data?: { onUploadCallback?: () => void };
  };
  if (typeof raw.onUploadCallback === 'function') {
    raw.onUploadCallback();
  } else if (raw.data !== undefined && typeof raw.data.onUploadCallback === 'function') {
    if (seenInterleaved !== undefined) {
      if (seenInterleaved.has(raw.data)) return;
      seenInterleaved.add(raw.data);
    }
    raw.data.onUploadCallback();
  }
}

export function invokePackedMeshUploadCallbacks(
  geometry: BufferGeometry,
  skinned: boolean,
  uvChannel: number,
  includeIndex: boolean,
): void {
  const attrs = geometry.attributes as Record<string, ThreeAttribute | undefined>;
  let seenInterleaved: Set<object> | undefined;
  const fire = (attr: ThreeAttribute | null | undefined): void => {
    if (attr === null || attr === undefined) return;
    if (seenInterleaved === undefined && 'data' in attr) {
      seenInterleaved = new Set<object>();
    }
    invokeAttrUploadCallback(attr, seenInterleaved);
  };
  fire(attrs.position);
  fire(attrs.normal);
  fire(uvChannel > 0 ? attrs[`uv${uvChannel}`] : attrs.uv);
  fire(attrs.color);
  fire(attrs.tangent);
  if (skinned) {
    fire(attrs.skinIndex);
    fire(attrs.skinWeight);
  }
  if (includeIndex) {
    fire(geometry.index as ThreeAttribute | null);
  }
}

/**
 * Lightweight ref-counted GPU mesh key token shared across BufferGeometries that alias the same
 * packed GPU mesh. Holds ZERO references to Three.js objects or typed arrays.
 */
export interface DirectMeshRefToken {
  readonly key: string;
  refCount: number;
}

export type DirectGcCleanupRecord =
  | { readonly kind: 'texture'; readonly key: string }
  | {
      readonly kind: 'material';
      readonly key: string;
      readonly shaderKeys?: readonly string[] | undefined;
    }
  | { readonly kind: 'mesh-ref'; readonly token: DirectMeshRefToken }
  | { readonly kind: 'mesh-key'; readonly key: string }
  | { readonly kind: 'buffer'; readonly bufferId: BufferId };

/** Collects the distinct custom shader keys referenced by a `DirectMaterialEntry`. */
export function collectMaterialCustomShaderKeys(
  entry: DirectMaterialEntry,
): readonly string[] | undefined {
  const candidates = [
    entry.tslShaderKey ?? entry.tslPlan?.shaderKey ?? entry.matEnvCubeShaderKey,
    entry.customShadowShaderKey ?? entry.tslPlan?.shadowShaderKey,
    entry.tslPlan?.gbufferShaderKey,
    entry.customDeferredGbufferShaderKey ?? entry.tslPlan?.deferredGbufferShaderKey,
    entry.customScreenShadowShaderKey ?? entry.tslPlan?.screenShadowShaderKey,
    entry.customDepthPrepassShaderKey ?? entry.tslPlan?.depthPrepassShaderKey,
  ];
  const out: string[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const k = candidates[i];
    if (k !== undefined && !out.includes(k)) out.push(k);
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Tracks active material-entry references to registered custom shaders so unused TSL /
 * specialized WGSL shaders are destroyed once their last owning material is disposed or GC'd.
 */
export class CustomShaderRefTracker {
  private readonly counts = new Map<string, number>();

  acquire(keys: readonly string[] | undefined): void {
    if (keys === undefined) return;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i] as string;
      this.counts.set(k, (this.counts.get(k) ?? 0) + 1);
    }
  }

  release(keys: readonly string[] | undefined, onZero: (key: string) => void): void {
    if (keys === undefined) return;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i] as string;
      const cur = this.counts.get(k);
      if (cur === undefined) continue;
      if (cur <= 1) {
        this.counts.delete(k);
        onZero(k);
      } else {
        this.counts.set(k, cur - 1);
      }
    }
  }

  get size(): number {
    return this.counts.size;
  }

  clear(): void {
    this.counts.clear();
  }
}

/** Evicts weak-referenced per-owner mesh entries associated with a disposed BufferGeometry. */
export function evictWeakRefOwnerEntries<
  TKey extends object,
  TState extends { readonly entry: { readonly key: string } },
>(
  refsByGeometry: WeakMap<BufferGeometry, Set<WeakRef<object>>>,
  ownerMap: WeakMap<TKey, TState>,
  geometry: BufferGeometry,
  shouldEvict: (state: TState) => boolean,
  onEvict: (owner: TKey, meshKey: string) => void,
): void {
  const refs = refsByGeometry.get(geometry);
  if (refs === undefined) return;
  refsByGeometry.delete(geometry);
  for (const ref of refs) {
    const owner = ref.deref() as TKey | undefined;
    if (owner === undefined) continue;
    const state = ownerMap.get(owner);
    if (state !== undefined && shouldEvict(state)) {
      ownerMap.delete(owner);
      onEvict(owner, state.entry.key);
    }
  }
}

/** Destroys custom-attribute and storage GPU buffers bound to a disposed BufferGeometry. */
export function evictGeometryGpuBuffers(
  geometry: BufferGeometry,
  customAttrBuffers: WeakMap<object, Map<string, { readonly bufferId: BufferId }>>,
  storageBuffers: WeakMap<object, { readonly bufferId: BufferId }>,
  destroyBuffer: ((bufferId: BufferId) => void) | undefined,
  untrackStorageSlot: (attr: object) => void,
): void {
  const customBufs = customAttrBuffers.get(geometry);
  if (customBufs !== undefined) {
    customAttrBuffers.delete(geometry);
    if (destroyBuffer !== undefined) {
      for (const buf of customBufs.values()) destroyBuffer(buf.bufferId);
    }
  }
  const attrs = geometry.attributes as Record<string, unknown> | undefined;
  if (attrs === undefined || destroyBuffer === undefined) return;
  for (const attr of Object.values(attrs)) {
    if (attr === null || typeof attr !== 'object') continue;
    const sb = storageBuffers.get(attr);
    if (sb !== undefined) {
      untrackStorageSlot(attr);
      storageBuffers.delete(attr);
      destroyBuffer(sb.bufferId);
    }
  }
}

/** Tracks active `NodeMaterial.lightsNode` subsets and packs per-material channel/skylight overrides. */
export class DirectLightsNodeOverrideTracker {
  private readonly bitByObj = new Map<object, number>();
  private nextBit = 1;
  private readonly active = new Set<object>();
  private readonly channelScratch = new Map<object, number>();
  private readonly maskScratchBuf = new ArrayBuffer(4);
  private readonly maskScratchU32 = new Uint32Array(this.maskScratchBuf);
  private readonly maskScratchF32 = new Float32Array(this.maskScratchBuf);

  beginFrame(): void {
    this.active.clear();
  }

  clearFrameScratch(): void {
    this.active.clear();
    this.channelScratch.clear();
  }

  clear(): void {
    this.bitByObj.clear();
    this.active.clear();
    this.channelScratch.clear();
    this.nextBit = 1;
  }

  private getOrAssignBit(lightsNode: object): number {
    const existing = this.bitByObj.get(lightsNode);
    if (existing !== undefined) return existing;
    if (this.nextBit > 22) {
      this.bitByObj.clear();
      this.nextBit = 1;
    }
    const bit = this.nextBit++;
    this.bitByObj.set(lightsNode, bit);
    return bit;
  }

  recordActive(material: Material, plan: DirectNodeSurfacePlan | undefined): void {
    if (plan?.lightsOverrideExtraSlot === undefined) return;
    const ln = (
      material as unknown as {
        readonly lightsNode?: { readonly getLights?: () => readonly unknown[] } | null;
      }
    ).lightsNode;
    if (ln != null && typeof ln.getLights === 'function') {
      this.getOrAssignBit(ln);
      this.active.add(ln);
    }
  }

  packOverrideInto(material: Material, plan: DirectNodeSurfacePlan, out: Float32Array): boolean {
    const slot = plan.lightsOverrideExtraSlot;
    if (slot === undefined) return false;
    const base = slot * 4;
    if (base + 12 > out.length) return false;
    const ln = (
      material as unknown as {
        readonly lightsNode?: { readonly getLights?: () => readonly unknown[] } | null;
      }
    ).lightsNode;
    let maskBits = 0;
    let skyR = 0;
    let skyG = 0;
    let skyB = 0;
    let skyI = 0;
    let gndR = 0;
    let gndG = 0;
    let gndB = 0;
    let dirX = 0;
    let dirY = 1;
    let dirZ = 0;
    if (ln != null && typeof ln.getLights === 'function') {
      const bit = this.getOrAssignBit(ln);
      this.active.add(ln);
      maskBits = (1 << bit) >>> 0;
      const sky = extractDirectLightsNodeSkylight(ln.getLights());
      skyR = sky.skyColor[0];
      skyG = sky.skyColor[1];
      skyB = sky.skyColor[2];
      skyI = sky.intensity ?? 1;
      gndR = sky.groundColor?.[0] ?? 0;
      gndG = sky.groundColor?.[1] ?? 0;
      gndB = sky.groundColor?.[2] ?? 0;
      if (sky.direction !== undefined) {
        dirX = sky.direction[0];
        dirY = sky.direction[1];
        dirZ = sky.direction[2];
      }
    }
    this.maskScratchU32[0] = (0x3f800000 | (maskBits & 0x007fffff)) >>> 0;
    const encodedMask = this.maskScratchF32[0] as number;
    let changed = false;
    const write = (idx: number, val: number): void => {
      if (out[idx] !== val) {
        out[idx] = val;
        changed = true;
      }
    };
    write(base, skyR);
    write(base + 1, skyG);
    write(base + 2, skyB);
    write(base + 3, skyI);
    write(base + 4, gndR);
    write(base + 5, gndG);
    write(base + 6, gndB);
    write(base + 7, encodedMask);
    write(base + 8, dirX);
    write(base + 9, dirY);
    write(base + 10, dirZ);
    write(base + 11, 0);
    return changed;
  }

  buildChannelMap(): ReadonlyMap<object, number> | undefined {
    if (this.active.size === 0) return undefined;
    const out = this.channelScratch;
    out.clear();
    for (const ln of this.active) {
      const bit = this.bitByObj.get(ln);
      if (bit === undefined) continue;
      const mask = (1 << bit) >>> 0;
      const list = (ln as { readonly getLights?: () => readonly unknown[] }).getLights?.();
      if (list === undefined) continue;
      for (let i = 0; i < list.length; i++) {
        const l = list[i];
        if (l == null || typeof l !== 'object') continue;
        out.set(l, ((out.get(l) ?? 0) | mask) >>> 0);
      }
    }
    return out;
  }
}

export function recordDirectTextureUploadFailure(
  ledger: DirectCompatibilityLedger | undefined,
  texture: Texture,
  res: { readonly ok: false; readonly error: { readonly message: string } } | undefined,
): void {
  if (ledger === undefined) return;
  const texRec = texture as unknown as Record<string, unknown>;
  const unsupportedKind =
    texRec.isData3DTexture === true ||
    texRec.isDataArrayTexture === true ||
    texRec.isCompressedArrayTexture === true ||
    texRec.isVideoTexture === true ||
    texRec.isCompressedTexture === true;
  if (!unsupportedKind) return;
  const owner = describeThreeOwner(texture);
  ledger.recordOnce(texture, {
    severity: 'dropped',
    subsystem: 'texture',
    code: 'unsupported-texture-upload',
    detail:
      res !== undefined
        ? `${owner}: ${res.error.message}`
        : `${owner} format/image unsupported by direct-kernel`,
    owner,
  });
}

export function validateDirectSampledTextureContract(
  texture: Texture,
  existing:
    | { readonly external?: boolean | undefined; readonly mipLevelCount?: number | undefined }
    | undefined,
): void {
  if (
    (texture as { readonly isFramebufferTexture?: boolean }).isFramebufferTexture === true &&
    existing?.external !== true
  ) {
    throw new ThreeCompatibilityError(
      'three-unsupported',
      'Texture shape/source kind is unsupported: FramebufferTexture cannot be sampled directly',
      'Render to an offscreen RenderTarget instead of sampling CanvasTarget.colorTexture.',
    );
  }
  if (
    texture.isRenderTargetTexture === true &&
    existing !== undefined &&
    existing.external &&
    (existing.mipLevelCount ?? 1) <= 1
  ) {
    const f = Number(texture.minFilter);
    if (f === 1004 || f === 1005 || f === 1007 || f === 1008) {
      throw new ThreeCompatibilityError(
        'three-unsupported',
        'Mipmap filtering on a RenderTarget texture requires generateMipmaps: true',
        'Create the RenderTarget with generateMipmaps: true or use LinearFilter/NearestFilter.',
      );
    }
  }
}

export class DirectViewportSnapshotTracker {
  private depthProvider: (() => TextureId | undefined) | undefined;
  private colorProvider: (() => TextureId | undefined) | undefined;
  private usedDepth = false;
  private usedColor = false;
  private readonly depthProxies = new Set<Texture>();
  private readonly colorProxies = new Set<Texture>();

  setDepthProvider(provider: (() => TextureId | undefined) | undefined): void {
    this.depthProvider = provider;
  }

  setColorProvider(provider: (() => TextureId | undefined) | undefined): void {
    this.colorProvider = provider;
  }

  get usedDepthThisFrame(): boolean {
    return this.usedDepth;
  }

  get usedColorThisFrame(): boolean {
    return this.usedColor;
  }

  beginFrame(): void {
    this.usedDepth = false;
    this.usedColor = false;
  }

  clear(): void {
    this.depthProxies.clear();
    this.colorProxies.clear();
  }

  clearBindings(unbind: (tex: Texture) => void): void {
    for (const tex of this.depthProxies) unbind(tex);
    this.depthProxies.clear();
    for (const tex of this.colorProxies) unbind(tex);
    this.colorProxies.clear();
  }

  ensureBound(
    plan: DirectNodeSurfacePlan | undefined,
    textures: WeakMap<Texture, DirectTextureEntry>,
    bindTexture: (tex: Texture, id: TextureId, isDepth: boolean) => void,
  ): void {
    if (plan === undefined) return;
    const needDepth = plan.usesViewportDepth === true;
    const needColor = plan.usesViewportColor === true;
    if (!needDepth && !needColor) return;
    let depthSnapId: TextureId | undefined;
    let colorSnapId: TextureId | undefined;
    if (needDepth) {
      this.usedDepth = true;
      depthSnapId = this.depthProvider?.();
    }
    if (needColor) {
      this.usedColor = true;
      colorSnapId = this.colorProvider?.();
    }
    for (let i = 0; i < plan.textureBindings.length; i++) {
      const tb = plan.textureBindings[i];
      if (tb === undefined || tb.viewportKind === undefined) continue;
      const isDepth = tb.viewportKind === 'depth';
      const snapId = isDepth ? depthSnapId : colorSnapId;
      if (snapId === undefined) continue;
      const liveTex =
        ((tb.textureNode as { readonly value?: unknown } | undefined)?.value as
          | Texture
          | undefined) ?? tb.texture;
      if (liveTex === undefined) continue;
      const existing = textures.get(liveTex);
      if (existing?.external === true && existing.textureId === snapId) continue;
      bindTexture(liveTex, snapId, isDepth);
      (isDepth ? this.depthProxies : this.colorProxies).add(liveTex);
    }
  }
}

export interface DirectMatEnvSetupLike {
  readonly shaderKey: string;
  readonly extraParams: Float32Array;
  readonly customBindings?: readonly KernelStandardMaterialCustomBinding[] | undefined;
  readonly envMap?: Texture | undefined;
  readonly specIntensityMap?: Texture | undefined;
  readonly specIntensityScalar?: number | undefined;
  readonly alphaMap?: Texture | undefined;
  readonly matcapMap?: Texture | undefined;
  readonly lightMap?: Texture | undefined;
  readonly lightMapIntensity?: number | undefined;
  readonly bumpMap?: Texture | undefined;
  readonly bumpScale?: number | undefined;
  readonly clearcoatMap?: Texture | undefined;
  readonly clearcoatMapVer?: number | undefined;
  readonly shadowShaderKey?: string | undefined;
  readonly depthPrepassShaderKey?: string | undefined;
  readonly screenShadowShaderKey?: string | undefined;
  readonly forwardOnlyInDeferred?: boolean | undefined;
  readonly overridesTransmission?: boolean | undefined;
  readonly waveESignature?: string | undefined;
  readonly waveETexRefs?: readonly (Texture | undefined)[] | undefined;
  readonly waveETexVers?: readonly number[] | undefined;
}

export function buildMatcapOrAlphaWgsl(
  skinned: boolean,
  isMatcap: boolean,
  hasMatcapTex: boolean,
  hasAlpha: boolean,
): {
  readonly wgsl: string;
  readonly layout: readonly KernelCustomMaterialLayoutEntry[] | undefined;
} {
  const bindings: string[] = [];
  if (hasAlpha) {
    bindings.push(
      '@group(1) @binding(7) var t_alpha_map: texture_2d<f32>;',
      '@group(1) @binding(8) var s_alpha_map: sampler;',
    );
  }
  if (hasMatcapTex) {
    const bTex = hasAlpha ? 9 : 7;
    const bSmp = hasAlpha ? 10 : 8;
    bindings.push(
      `@group(1) @binding(${bTex}) var t_matcap: texture_2d<f32>;`,
      `@group(1) @binding(${bSmp}) var s_matcap: sampler;`,
    );
  }
  const parts: string[] = [];
  if (isMatcap) {
    parts.push(hasMatcapTex ? MATCAP_TEX_SURFACE_WGSL : MATCAP_DEFAULT_SURFACE_WGSL);
  }
  if (hasAlpha) parts.push(ALPHA_MAP_SURFACE_WGSL);
  const layout =
    hasAlpha && hasMatcapTex
      ? MAT_MATCAP_ALPHA_CUSTOM_LAYOUT
      : hasAlpha || hasMatcapTex
        ? MAT_ALPHA_CUSTOM_LAYOUT
        : undefined;
  const wgsl = buildKernel4BglCustomSurfaceWgsl({
    skinned,
    extraVec4Count: 2,
    ...(bindings.length > 0 ? { extraGroup1BindingsWgsl: bindings.join('\n') } : {}),
    fsSurfaceWgsl: parts.join('\n'),
    ...(isMatcap ? { unlit: true } : {}),
  });
  return { wgsl, layout };
}

export function buildMatEnvEntryFields(
  matEnv: DirectMatEnvSetupLike | undefined,
): Partial<DirectMaterialEntry> {
  if (matEnv === undefined) return {};
  return {
    matEnvCubeShaderKey: matEnv.shaderKey,
    matEnvCubeExtraParams: matEnv.extraParams,
    ...(matEnv.customBindings === undefined ? {} : { matEnvCubeBindings: matEnv.customBindings }),
    ...(matEnv.envMap === undefined ? {} : { matEnvMap: matEnv.envMap }),
    ...(matEnv.specIntensityMap === undefined
      ? {}
      : {
          specIntensityMap: matEnv.specIntensityMap,
          specIntensityScalar: matEnv.specIntensityScalar,
        }),
    ...(matEnv.alphaMap === undefined ? {} : { alphaMap: matEnv.alphaMap }),
    ...(matEnv.matcapMap === undefined ? {} : { matcapMap: matEnv.matcapMap }),
    ...(matEnv.lightMap === undefined
      ? {}
      : { lightMap: matEnv.lightMap, lightMapIntensity: matEnv.lightMapIntensity }),
    ...(matEnv.bumpMap === undefined
      ? {}
      : { bumpMap: matEnv.bumpMap, bumpScale: matEnv.bumpScale }),
    ...(matEnv.clearcoatMap === undefined
      ? {}
      : { clearcoatMap: matEnv.clearcoatMap, clearcoatMapVer: matEnv.clearcoatMapVer }),
    ...(matEnv.depthPrepassShaderKey === undefined
      ? {}
      : { customDepthPrepassShaderKey: matEnv.depthPrepassShaderKey }),
    ...(matEnv.screenShadowShaderKey === undefined
      ? {}
      : { customScreenShadowShaderKey: matEnv.screenShadowShaderKey }),
    ...(matEnv.forwardOnlyInDeferred ? { forwardOnlyInDeferred: true } : {}),
    ...(matEnv.overridesTransmission ? { overridesTransmission: true } : {}),
    ...(matEnv.waveESignature === undefined ? {} : { waveESignature: matEnv.waveESignature }),
    ...(matEnv.waveETexRefs === undefined
      ? {}
      : { waveETexRefs: matEnv.waveETexRefs, waveETexVers: matEnv.waveETexVers }),
  };
}

export function applyExtractedMaterialPropsToEntry(
  existing: DirectMaterialEntry,
  props: ExtractedMaterialProps,
  flipYMap: boolean,
): void {
  existing.baseColor[0] = props.baseColor[0];
  existing.baseColor[1] = props.baseColor[1];
  existing.baseColor[2] = props.baseColor[2];
  existing.baseColor[3] = props.baseColor[3];
  existing.emissive[0] = props.emissive[0];
  existing.emissive[1] = props.emissive[1];
  existing.emissive[2] = props.emissive[2];
  existing.roughness = props.roughness;
  existing.metallic = props.metallic;
  existing.clearcoat = props.clearcoat;
  existing.clearcoatRoughness = props.clearcoatRoughness;
  existing.sheen = props.sheen;
  existing.sheenColor[0] = props.sheenColor[0];
  existing.sheenColor[1] = props.sheenColor[1];
  existing.sheenColor[2] = props.sheenColor[2];
  existing.sheenRoughness = props.sheenRoughness;
  existing.ior = props.ior;
  existing.rawTransmission = props.rawTransmission;
  existing.transmission = props.transmission;
  existing.thickness = props.thickness;
  existing.attenuationColor[0] = props.attenuationColor[0];
  existing.attenuationColor[1] = props.attenuationColor[1];
  existing.attenuationColor[2] = props.attenuationColor[2];
  existing.attenuationDistance = props.attenuationDistance;
  existing.anisotropy = props.anisotropy;
  existing.anisotropyRotation = props.anisotropyRotation;
  existing.specularIntensity = props.specularIntensity;
  existing.specularColor[0] = props.specularColor[0];
  existing.specularColor[1] = props.specularColor[1];
  existing.specularColor[2] = props.specularColor[2];
  existing.alphaCutoff = props.alphaCutoff;
  existing.normalScale = props.normalScale;
  existing.normalScaleY = props.normalScaleY;
  existing.occlusionStrength = props.occlusionStrength;
  existing.envMapIntensity = props.envMapIntensity;
  existing.fog = props.fog;
  existing.vertexColors = props.vertexColors;
  existing.flatShading = props.flatShading;
  existing.alphaHash = props.alphaHash;
  existing.canDiscard = props.masked || props.alphaHash || existing.tslCanDiscard === true;
  existing.alphaToCoverage = props.alphaToCoverage;
  existing.premultipliedAlpha = props.premultipliedAlpha;
  existing.noBlending = props.noBlending;
  existing.uvTransform[0] = props.uvTransform[0];
  existing.uvTransform[1] = props.uvTransform[1];
  existing.uvTransform[2] = props.uvTransform[2];
  existing.uvTransform[3] = props.uvTransform[3];
  existing.uvTransform[4] = props.uvTransform[4];
  existing.uvTransform[5] = props.uvTransform[5];
  existing.flipYMap = flipYMap;
}

function buildOptionalCustomShaderInputFields(
  transparent: boolean,
  customShaderKey: string | undefined,
  customShadowShaderKey: string | undefined,
  customGBufferShaderKey: string | undefined,
  extraParams: Float32Array | undefined,
  customBindings: readonly KernelStandardMaterialCustomBinding[] | undefined,
  companion:
    | {
        readonly customDeferredGbufferShaderKey?: string | undefined;
        readonly customDepthPrepassShaderKey?: string | undefined;
        readonly customScreenShadowShaderKey?: string | undefined;
        readonly forwardOnlyInDeferred?: boolean | undefined;
      }
    | undefined,
): Partial<KernelStandardMaterialInput> {
  const opaqueCompanion = transparent
    ? {}
    : {
        ...(customGBufferShaderKey === undefined ? {} : { customGBufferShaderKey }),
        ...(companion?.customDeferredGbufferShaderKey === undefined
          ? {}
          : { customDeferredGbufferShaderKey: companion.customDeferredGbufferShaderKey }),
        ...(companion?.customDepthPrepassShaderKey === undefined
          ? {}
          : { customDepthPrepassShaderKey: companion.customDepthPrepassShaderKey }),
        ...(companion?.customScreenShadowShaderKey === undefined
          ? {}
          : { customScreenShadowShaderKey: companion.customScreenShadowShaderKey }),
      };
  return {
    ...(customShaderKey === undefined ? {} : { customShaderKey }),
    ...(customShadowShaderKey === undefined ? {} : { customShadowShaderKey }),
    ...opaqueCompanion,
    ...(companion?.forwardOnlyInDeferred === true ? { forwardOnlyInDeferred: true } : {}),
    ...(extraParams === undefined ? {} : { extraParams }),
    ...(customBindings === undefined ? {} : { customBindings }),
  };
}

export function buildKernelMaterialInput(
  key: string,
  material: Material,
  props: ExtractedMaterialProps,
  skinned: boolean,
  primitiveTopology: KernelPrimitiveTopology,
  samplerKey: string | undefined,
  tex: MaterialTextures,
  flipYBaseColor: boolean,
  customShaderKey?: string,
  extraParams?: Float32Array,
  customBindings?: readonly KernelStandardMaterialCustomBinding[],
  customShadowShaderKey?: string,
  customGBufferShaderKey?: string,
  companion?: {
    readonly customDeferredGbufferShaderKey?: string | undefined;
    readonly customDepthPrepassShaderKey?: string | undefined;
    readonly customScreenShadowShaderKey?: string | undefined;
    readonly forwardOnlyInDeferred?: boolean | undefined;
    readonly suppressBuiltInTransmission?: boolean | undefined;
  },
): KernelStandardMaterialInput {
  const base: KernelStandardMaterialInput = {
    key,
    baseColor: props.baseColor,
    emissive: props.emissive,
    roughness: props.roughness,
    metallic: props.metallic,
    clearcoat: props.clearcoat,
    clearcoatRoughness: props.clearcoatRoughness,
    sheen: props.sheen,
    sheenColor: props.sheenColor,
    sheenRoughness: props.sheenRoughness,
    ior: props.ior,
    transmission: companion?.suppressBuiltInTransmission ? 0 : props.rawTransmission,
    thickness: props.thickness,
    attenuationColor: props.attenuationColor,
    attenuationDistance: props.attenuationDistance,
    anisotropy: props.anisotropy,
    anisotropyRotation: props.anisotropyRotation,
    specularIntensity: props.specularIntensity,
    specularColor: props.specularColor,
    normalScale: props.normalScale,
    normalScaleY: props.normalScaleY,
    occlusionStrength: props.occlusionStrength,
    envMapIntensity: props.envMapIntensity,
    // Three retains these material IDs across scene/camera changes, including clipping edits.
    preserveFragmentDiscard: true,
    alphaMode: props.transparent ? 'blend' : props.masked ? 'mask' : 'opaque',
    alphaCutoff: props.alphaCutoff,
    ...(!props.transparent && props.stencilWrite && !props.colorWrite ? { queue: 1900 } : {}),
    transparent: props.transparent,
    additive: props.additive,
    unlit: props.unlit,
    fog: props.fog,
    toneMapped: props.toneMapped,
    vertexColors: props.vertexColors,
    flatShading: props.flatShading,
    alphaHash: props.alphaHash,
    alphaToCoverage: props.alphaToCoverage,
    premultipliedAlpha: props.premultipliedAlpha,
    noBlending: props.noBlending,
    mirroredFrontFace: props.mirroredFrontFace,
    depthWrite: props.depthWrite,
    depthTest: props.depthTest,
    doubleSided: props.doubleSided,
    cullMode: props.cullMode,
    uvTransform: props.uvTransform,
    skinned,
    ...buildOptionalCustomShaderInputFields(
      props.transparent,
      customShaderKey,
      customShadowShaderKey,
      customGBufferShaderKey,
      extraParams,
      customBindings,
      companion,
    ),
    ...(primitiveTopology === 'triangle-list' ? {} : { primitiveTopology }),
    ...(samplerKey === undefined ? {} : { samplerKey }),
    ...(flipYBaseColor ? { flipYBaseColor: true } : {}),
    baseColorTextureKey: tex.mapTex?.key,
    normalTextureKey: tex.normTex?.key,
    metallicRoughnessTextureKey: tex.mrTex?.key,
    emissiveTextureKey: tex.emTex?.key,
    occlusionTextureKey: tex.aoTex?.key,
    label: material.name || `three.mat.${material.id}`,
  };
  return applyMaterialRasterOverridesToKernelInput(base, props);
}

export function registerTslGBufferShaderIfNeeded(
  renderer: {
    registerCustomShader(
      key: string,
      code: string,
      options: KernelStandardCustomShaderOptions,
    ): { readonly ok: boolean };
  },
  registeredTslShaders: Set<string>,
  skinned: boolean,
  plan: DirectNodeSurfacePlan,
  props?: ExtractedMaterialProps,
): void {
  if (props?.transparent === true) return;
  if (
    plan.gbufferShaderKey !== undefined &&
    plan.gbufferWgsl !== undefined &&
    !registeredTslShaders.has(plan.gbufferShaderKey)
  ) {
    const gbReg = renderer.registerCustomShader(plan.gbufferShaderKey, plan.gbufferWgsl, {
      skinned,
      colorFormats: ['rgba16float', 'rgba8unorm', 'rgba8unorm', 'rgba8unorm'],
      sampleCount: 1,
      ...(plan.customMaterialLayout === undefined
        ? {}
        : { customMaterialLayout: plan.customMaterialLayout }),
      label: plan.gbufferShaderKey,
    });
    if (gbReg.ok) {
      registeredTslShaders.add(plan.gbufferShaderKey);
    }
  }
  if (
    plan.deferredGbufferShaderKey !== undefined &&
    plan.deferredGbufferWgsl !== undefined &&
    !registeredTslShaders.has(plan.deferredGbufferShaderKey)
  ) {
    const dgbReg = renderer.registerCustomShader(
      plan.deferredGbufferShaderKey,
      plan.deferredGbufferWgsl,
      {
        skinned,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_gbuffer',
        colorFormats: ['rgba16float', 'rg32uint', 'r32uint', 'r32uint', 'r32uint', 'rg32uint'],
        ...(plan.customMaterialLayout === undefined
          ? {}
          : { customMaterialLayout: plan.customMaterialLayout }),
        label: plan.deferredGbufferShaderKey,
      },
    );
    if (dgbReg.ok) registeredTslShaders.add(plan.deferredGbufferShaderKey);
  }
  registerTslForwardCompanionShaders(renderer, registeredTslShaders, skinned, plan);
}

function registerTslForwardCompanionShaders(
  renderer: {
    registerCustomShader(
      key: string,
      code: string,
      options: KernelStandardCustomShaderOptions,
    ): { readonly ok: boolean };
  },
  registeredTslShaders: Set<string>,
  skinned: boolean,
  plan: DirectNodeSurfacePlan,
): void {
  if (
    !skinned &&
    plan.screenShadowShaderKey !== undefined &&
    plan.screenShadowWgsl !== undefined &&
    !registeredTslShaders.has(plan.screenShadowShaderKey)
  ) {
    const fssReg = renderer.registerCustomShader(
      plan.screenShadowShaderKey,
      plan.screenShadowWgsl,
      {
        vertexEntryPoint: 'vs_scene_index',
        fragmentEntryPoint: FORWARD_SHADOW_COLOR_ENTRY,
        layoutFamilyId: LAYOUT_FAMILY_FORWARD_SCREEN_SHADOW,
        ...(plan.customMaterialLayout === undefined
          ? {}
          : { customMaterialLayout: plan.customMaterialLayout }),
        depthStencil: {
          format: 'depth32float',
          depthWriteEnabled: false,
          depthCompare: 'greater-equal',
        },
        label: plan.screenShadowShaderKey,
      },
    );
    if (fssReg.ok) registeredTslShaders.add(plan.screenShadowShaderKey);
  }
  if (
    plan.depthPrepassShaderKey !== undefined &&
    plan.depthPrepassWgsl !== undefined &&
    !registeredTslShaders.has(plan.depthPrepassShaderKey)
  ) {
    const preReg = renderer.registerCustomShader(
      plan.depthPrepassShaderKey,
      plan.depthPrepassWgsl,
      {
        skinned,
        vertexEntryPoint: 'vs_depth_masked',
        fragmentEntryPoint: 'fs_depth_masked',
        colorFormats: [],
        ...(plan.customMaterialLayout === undefined
          ? {}
          : { customMaterialLayout: plan.customMaterialLayout }),
        depthStencil: {
          format: 'depth32float',
          depthWriteEnabled: true,
          depthCompare: 'greater',
        },
        label: plan.depthPrepassShaderKey,
      },
    );
    if (preReg.ok) registeredTslShaders.add(plan.depthPrepassShaderKey);
  }
}

export function buildNewEntryCompanionOptions(
  plan: DirectNodeSurfacePlan | undefined,
  extMat: DirectMatEnvSetupLike | undefined,
): Parameters<typeof buildKernelMaterialInput>[13] {
  return {
    customDeferredGbufferShaderKey: plan?.deferredGbufferShaderKey,
    customDepthPrepassShaderKey: plan?.depthPrepassShaderKey ?? extMat?.depthPrepassShaderKey,
    customScreenShadowShaderKey: plan?.screenShadowShaderKey ?? extMat?.screenShadowShaderKey,
    forwardOnlyInDeferred:
      plan?.forwardOnlyInDeferred === true || extMat?.forwardOnlyInDeferred === true,
    suppressBuiltInTransmission:
      plan?.hasNodeTransmission === true || extMat?.overridesTransmission === true,
  };
}
