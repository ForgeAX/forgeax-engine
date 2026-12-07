// Lightweight GC cleanup tokens and custom-shader ref-count tracking for ThreeDirectAssetCache.
// Keeps FinalizationRegistry heldValues free of references to Three.js objects, BufferAttributes,
// or Float32Arrays so attribute callbacks (e.g. onUploadCallback) cannot form uncollectable cycles.

import type {
  BufferId,
  KernelStandardMaterialCustomBinding,
  TextureId,
} from '@forgeax/engine-render-kernel';
import type { BufferGeometry, Material, Texture } from 'three/src/Three.Core.js';
import { ThreeCompatibilityError } from '../compatibility-error';
import { extractDirectLightsNodeSkylight } from './direct-camera-env';
import { type DirectCompatibilityLedger, describeThreeOwner } from './direct-compat-ledger';
import type { ThreeAttribute } from './direct-geometry-packing';
import type { DirectMaterialEntry, MaterialTextures } from './direct-material-packing';
import type { DirectNodeSurfacePlan } from './direct-node-surface';
import type { DirectTextureEntry } from './direct-texture-packing';

export interface CachedGeometryAttrSig {
  readonly keys: readonly string[];
  readonly values: readonly unknown[];
  readonly sig: string;
}

export function geoAttrsMatchCache(
  attrs: Record<string, unknown>,
  cached: CachedGeometryAttrSig,
): boolean {
  const keys = cached.keys;
  const values = cached.values;
  let i = 0;
  for (const k in attrs) {
    if (i >= keys.length || keys[i] !== k || values[i] !== attrs[k]) return false;
    i++;
  }
  return i === keys.length;
}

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
  const mainKey = entry.tslShaderKey ?? entry.tslPlan?.shaderKey ?? entry.matEnvCubeShaderKey;
  const shadowKey = entry.customShadowShaderKey ?? entry.tslPlan?.shadowShaderKey;
  if (mainKey === undefined && shadowKey === undefined) return undefined;
  if (mainKey !== undefined && shadowKey !== undefined && mainKey !== shadowKey) {
    return [mainKey, shadowKey];
  }
  return [mainKey ?? (shadowKey as string)];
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
  existing: DirectTextureEntry | undefined,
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
