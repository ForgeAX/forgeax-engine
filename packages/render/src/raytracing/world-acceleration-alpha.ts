import type { RhiDevice, RhiError, Texture, TextureView } from '@forgeax/engine-rhi';
import { ok, type Result, type TextureAsset } from '@forgeax/engine-types';
import { type RayReferenceError, rayReferenceFailure } from './scene';

/** Magic header written to `alphaMeta` texel 0 when any MASK alpha-test material is active. */
export const WORLD_ALPHA_TEST_MAGIC = 0x4d41534b;
/** Fixed texel width of the packed `rgba32uint` alpha-test metadata texture. */
export const WORLD_ALPHA_META_WIDTH = 1024;
/** Maximum shelf-atlas dimension (2048x2048 r8unorm = 4 MiB). */
export const WORLD_ALPHA_ATLAS_MAX_DIM = 2048;

export type WorldAlphaWrapMode = 'repeat' | 'clamp' | 'mirror';

export interface WorldAlphaTexture {
  readonly width: number;
  readonly height: number;
  /** Single-channel alpha bytes (`width * height`, row-major, 0..255). */
  readonly alpha: Uint8Array;
}

export interface WorldAccelerationAlphaMaterial {
  /** Raster-matched alpha cutoff in `(0, 1]`; `alpha <= alphaCutoff` discards. */
  readonly alphaCutoff: number;
  /** Base color alpha multiplier in `[0, 1]` (defaults to 1). */
  readonly alphaFactor?: number | undefined;
  /** Optional single-channel alpha map; omitted evaluates constant `alphaFactor`. */
  readonly texture?: WorldAlphaTexture | undefined;
  readonly uvOffset?: readonly [number, number] | undefined;
  readonly uvScale?: readonly [number, number] | undefined;
  readonly uvRotation?: number | undefined;
  readonly wrapU?: WorldAlphaWrapMode | undefined;
  readonly wrapV?: WorldAlphaWrapMode | undefined;
}

export interface WorldAccelerationAlphaMask {
  readonly materials: readonly WorldAccelerationAlphaMaterial[];
  /** Optional per-triangle index into `materials` (`0xffffffff` = no alpha test); omitted uses `materials[0]`. */
  readonly primitiveMaterials?: Uint32Array | undefined;
}

export interface PackedWorldAlphaData {
  readonly active: boolean;
  readonly hasUnprovedUnknown: boolean;
  readonly metaWidth: number;
  readonly metaHeight: number;
  readonly metaWords: Uint32Array;
  readonly atlasWidth: number;
  readonly atlasHeight: number;
  readonly atlasBytes: Uint8Array;
}

export interface WorldAlphaGpuResources {
  readonly metaTexture: Texture;
  readonly metaView: TextureView;
  readonly atlasTexture: Texture;
  readonly atlasView: TextureView;
  readonly metaWidth: number;
  readonly metaHeight: number;
  readonly atlasWidth: number;
  readonly atlasHeight: number;
  readonly metaBytes: number;
  readonly atlasBytes: number;
  dispose(): void;
}

export interface WorldAlphaPackInstance {
  readonly row: number;
  readonly geometryId: number;
  readonly primitiveCount: number;
  readonly opaqueMode: 0 | 1 | 2;
  readonly mask: WorldAccelerationAlphaMask | undefined;
  readonly uvs: Float32Array | undefined;
  readonly indices: Uint32Array | undefined;
}

const wrapCode = (mode: WorldAlphaWrapMode | undefined): number =>
  mode === 'clamp' ? 1 : mode === 'mirror' ? 2 : 0;

function packFloat16(value: number): number {
  const scratch = new DataView(new ArrayBuffer(4));
  scratch.setFloat32(0, value, true);
  const bits = scratch.getUint32(0, true);
  const sign = (bits >>> 16) & 0x8000;
  const exp = ((bits >>> 23) & 0xff) - 112;
  const mant = bits & 0x7fffff;
  if (exp <= 0) {
    if (exp < -10) return sign;
    const shifted = (mant | 0x800000) >>> (1 - exp);
    return sign | ((shifted + 0x1000) >>> 13);
  }
  if (exp >= 31) return sign | 0x7bff;
  return sign | (exp << 10) | ((mant + 0x1000) >>> 13);
}

function pack2x16Float(a: number, b: number): number {
  return ((packFloat16(a) & 0xffff) | ((packFloat16(b) & 0xffff) << 16)) >>> 0;
}

const F32_SCRATCH = new Float32Array(1);
const U32_SCRATCH = new Uint32Array(F32_SCRATCH.buffer);
function f32Bits(value: number): number {
  F32_SCRATCH[0] = value;
  return U32_SCRATCH[0] as number;
}

/** Extract single-channel 8-bit alpha from an uncompressed 2D `TextureAsset` (mip 0). */
export function extractTextureAlphaChannel(
  asset: Pick<TextureAsset, 'shape' | 'format' | 'data' | 'encoding'>,
): WorldAlphaTexture | undefined {
  if (asset.encoding !== undefined || asset.shape.viewDimension !== '2d') return undefined;
  const { width, height } = asset.shape.extent;
  if (
    width < 1 ||
    height < 1 ||
    width > WORLD_ALPHA_ATLAS_MAX_DIM ||
    height > WORLD_ALPHA_ATLAS_MAX_DIM
  )
    return undefined;
  const pixelCount = width * height;
  if (asset.format === 'r8unorm') {
    if (asset.data.byteLength < pixelCount) return undefined;
    return { width, height, alpha: asset.data.subarray(0, pixelCount) };
  }
  if (
    asset.format === 'rgba8unorm' ||
    asset.format === 'rgba8unorm-srgb' ||
    asset.format === 'bgra8unorm' ||
    asset.format === 'bgra8unorm-srgb'
  ) {
    if (asset.data.byteLength < pixelCount * 4) return undefined;
    const alpha = new Uint8Array(pixelCount);
    for (let i = 0; i < pixelCount; i++) alpha[i] = asset.data[i * 4 + 3] as number;
    return { width, height, alpha };
  }
  return undefined;
}

interface AtlasPlacement {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

function shelfPackAlphaTextures(
  textures: readonly WorldAlphaTexture[],
): Result<
  { width: number; height: number; bytes: Uint8Array; rects: AtlasPlacement[] },
  RayReferenceError
> {
  if (textures.length === 0) {
    return ok({ width: 1, height: 1, bytes: new Uint8Array([255]), rects: [] });
  }
  const order = textures
    .map((tex, index) => ({ tex, index }))
    .sort((a, b) => b.tex.height - a.tex.height);
  // Start at 256 so r8unorm bytesPerRow is always 256-byte aligned for multi-row uploads.
  let width = 256;
  for (const { tex } of order)
    while (width < tex.width && width < WORLD_ALPHA_ATLAS_MAX_DIM) width *= 2;
  const tryPack = (atlasW: number): { height: number; rects: AtlasPlacement[] } | undefined => {
    const rects = new Array<AtlasPlacement>(textures.length);
    let cursorX = 0;
    let cursorY = 0;
    let shelfH = 0;
    for (const { tex, index } of order) {
      if (tex.width > atlasW) return undefined;
      if (cursorX + tex.width > atlasW) {
        cursorX = 0;
        cursorY += shelfH;
        shelfH = 0;
      }
      if (cursorY + tex.height > WORLD_ALPHA_ATLAS_MAX_DIM) return undefined;
      rects[index] = { x: cursorX, y: cursorY, width: tex.width, height: tex.height };
      cursorX += tex.width;
      if (tex.height > shelfH) shelfH = tex.height;
    }
    return { height: Math.max(1, cursorY + shelfH), rects };
  };
  let packed = tryPack(width);
  while (packed === undefined && width < WORLD_ALPHA_ATLAS_MAX_DIM) {
    width = Math.min(WORLD_ALPHA_ATLAS_MAX_DIM, width * 2);
    packed = tryPack(width);
  }
  if (packed === undefined)
    return rayReferenceFailure(
      'world acceleration MASK alpha textures exceed 2048x2048 atlas budget',
      true,
    );
  const bytes = new Uint8Array(width * packed.height);
  for (const [index, tex] of textures.entries()) {
    const rect = packed.rects[index] as AtlasPlacement;
    for (let row = 0; row < tex.height; row++) {
      bytes.set(
        tex.alpha.subarray(row * tex.width, (row + 1) * tex.width),
        (rect.y + row) * width + rect.x,
      );
    }
  }
  return ok({ width, height: packed.height, bytes, rects: packed.rects });
}

interface ResolvedInstanceMask {
  readonly row: number;
  readonly geometryId: number;
  readonly primitiveCount: number;
  readonly defaultMaterial: number;
  readonly perPrimitiveOffset: number;
  readonly materialBase: number;
  readonly primitiveMaterials: Uint32Array | undefined;
  readonly uvs: Float32Array | undefined;
  readonly indices: Uint32Array | undefined;
}

function writeAlphaMaterialTexels(
  words: Uint32Array,
  texelBase: number,
  mat: WorldAccelerationAlphaMaterial,
  rect: AtlasPlacement | undefined,
): void {
  const w0 = texelBase * 4;
  words[w0] = f32Bits(mat.uvOffset?.[0] ?? 0);
  words[w0 + 1] = f32Bits(mat.uvOffset?.[1] ?? 0);
  words[w0 + 2] = f32Bits(mat.uvScale?.[0] ?? 1);
  words[w0 + 3] = f32Bits(mat.uvScale?.[1] ?? 1);
  const w1 = (texelBase + 1) * 4;
  words[w1] = f32Bits(rect?.x ?? 0);
  words[w1 + 1] = f32Bits(rect?.y ?? 0);
  words[w1 + 2] = f32Bits(rect?.width ?? 0);
  words[w1 + 3] = f32Bits(rect?.height ?? 0);
  const rot = mat.uvRotation ?? 0;
  const w2 = (texelBase + 2) * 4;
  words[w2] = f32Bits(mat.alphaCutoff);
  words[w2 + 1] = f32Bits(mat.alphaFactor ?? 1);
  words[w2 + 2] = (wrapCode(mat.wrapU) | (wrapCode(mat.wrapV) << 2)) >>> 0;
  words[w2 + 3] = pack2x16Float(Math.cos(rot), Math.sin(rot));
}

function writeTriangleUvTexels(
  words: Uint32Array,
  texelBase: number,
  inst: ResolvedInstanceMask,
): void {
  const { uvs, indices, primitiveCount, primitiveMaterials, materialBase } = inst;
  for (let p = 0; p < primitiveCount; p++) {
    const i0 = indices !== undefined ? (indices[p * 3] as number) : p * 3;
    const i1 = indices !== undefined ? (indices[p * 3 + 1] as number) : p * 3 + 1;
    const i2 = indices !== undefined ? (indices[p * 3 + 2] as number) : p * 3 + 2;
    const w0 = (texelBase + p * 2) * 4;
    if (
      uvs !== undefined &&
      i2 * 2 + 1 < uvs.length &&
      i1 * 2 + 1 < uvs.length &&
      i0 * 2 + 1 < uvs.length
    ) {
      words[w0] = f32Bits(uvs[i0 * 2] as number);
      words[w0 + 1] = f32Bits(uvs[i0 * 2 + 1] as number);
      words[w0 + 2] = f32Bits(uvs[i1 * 2] as number);
      words[w0 + 3] = f32Bits(uvs[i1 * 2 + 1] as number);
      words[w0 + 4] = f32Bits(uvs[i2 * 2] as number);
      words[w0 + 5] = f32Bits(uvs[i2 * 2 + 1] as number);
    }
    const localMat = primitiveMaterials?.[p];
    words[w0 + 6] =
      localMat === undefined || localMat === 0xffffffff
        ? 0xffffffff
        : (materialBase + localMat) >>> 0;
    words[w0 + 7] = 0;
  }
}

function collectResolvedAlphaMasks(instances: readonly WorldAlphaPackInstance[]) {
  const materials: WorldAccelerationAlphaMaterial[] = [];
  const uniqueTextures: WorldAlphaTexture[] = [];
  const textureIndex = new Map<Uint8Array, number>();
  const matTextureIdx: number[] = [];
  const resolved: ResolvedInstanceMask[] = [];
  let hasUnprovedUnknown = false;

  for (const inst of instances) {
    if (inst.opaqueMode === 0) continue;
    const mask = inst.mask;
    if (mask === undefined || mask.materials.length === 0) {
      hasUnprovedUnknown = true;
      continue;
    }
    const needsUv = mask.materials.some((m) => m.texture !== undefined);
    if (needsUv && inst.uvs === undefined) {
      hasUnprovedUnknown = true;
      continue;
    }
    const materialBase = materials.length;
    for (const mat of mask.materials) {
      materials.push(mat);
      if (mat.texture === undefined) {
        matTextureIdx.push(-1);
        continue;
      }
      let idx = textureIndex.get(mat.texture.alpha);
      if (idx === undefined) {
        idx = uniqueTextures.length;
        uniqueTextures.push(mat.texture);
        textureIndex.set(mat.texture.alpha, idx);
      }
      matTextureIdx.push(idx);
    }
    resolved.push({
      row: inst.row,
      geometryId: inst.geometryId,
      primitiveCount: inst.primitiveCount,
      defaultMaterial: mask.primitiveMaterials === undefined ? materialBase : 0xffffffff,
      perPrimitiveOffset: mask.primitiveMaterials === undefined ? 0 : 1,
      materialBase,
      primitiveMaterials: mask.primitiveMaterials,
      uvs: inst.uvs,
      indices: inst.indices,
    });
  }
  return { materials, uniqueTextures, matTextureIdx, resolved, hasUnprovedUnknown };
}

/** Pack all active MASK alpha-test materials, atlas rects, and triangle UVs into GPU textures. */
export function packWorldAlphaTestData(
  maxInstances: number,
  instances: readonly WorldAlphaPackInstance[],
): Result<PackedWorldAlphaData, RayReferenceError> {
  const { materials, uniqueTextures, matTextureIdx, resolved, hasUnprovedUnknown } =
    collectResolvedAlphaMasks(instances);
  if (resolved.length === 0) {
    return ok({
      active: false,
      hasUnprovedUnknown,
      metaWidth: 1,
      metaHeight: 1,
      metaWords: new Uint32Array(4),
      atlasWidth: 1,
      atlasHeight: 1,
      atlasBytes: new Uint8Array([255]),
    });
  }
  const atlas = shelfPackAlphaTextures(uniqueTextures);
  if (!atlas.ok) return atlas;
  const instanceTableBase = 1;
  const materialTableBase = instanceTableBase + maxInstances + 1;
  let triCursor = materialTableBase + materials.length * 3;
  const triBases = new Map<string, number>();
  const instanceTriBases: number[] = [];
  for (const [index, inst] of resolved.entries()) {
    const shareKey = inst.perPrimitiveOffset === 0 ? `g:${inst.geometryId}` : `i:${index}`;
    let base = triBases.get(shareKey);
    if (base === undefined) {
      base = triCursor;
      triBases.set(shareKey, base);
      triCursor += inst.primitiveCount * 2;
    }
    instanceTriBases.push(base);
  }
  const metaWidth = WORLD_ALPHA_META_WIDTH;
  const metaHeight = Math.max(1, Math.ceil(triCursor / metaWidth));
  const metaWords = new Uint32Array(metaWidth * metaHeight * 4);
  metaWords[0] = WORLD_ALPHA_TEST_MAGIC;
  metaWords[1] = instanceTableBase;
  metaWords[2] = materialTableBase;
  metaWords[3] = hasUnprovedUnknown ? 1 : 0;
  for (let row = 0; row <= maxInstances; row++) {
    const w = (instanceTableBase + row) * 4;
    metaWords[w] = 0xffffffff;
    metaWords[w + 1] = 0xffffffff;
  }
  for (const [mIdx, mat] of materials.entries()) {
    const tIdx = matTextureIdx[mIdx] as number;
    writeAlphaMaterialTexels(
      metaWords,
      materialTableBase + mIdx * 3,
      mat,
      tIdx >= 0 ? atlas.value.rects[tIdx] : undefined,
    );
  }
  const writtenShared = new Set<number>();
  for (const [index, inst] of resolved.entries()) {
    const triBase = instanceTriBases[index] as number;
    if (inst.row > 0 && inst.row <= maxInstances) {
      const w = (instanceTableBase + inst.row) * 4;
      metaWords[w] = triBase;
      metaWords[w + 1] = inst.defaultMaterial;
      metaWords[w + 2] = inst.primitiveCount;
      metaWords[w + 3] = inst.perPrimitiveOffset;
    }
    if (!writtenShared.has(triBase)) {
      writtenShared.add(triBase);
      writeTriangleUvTexels(metaWords, triBase, inst);
    }
  }
  return ok({
    active: true,
    hasUnprovedUnknown,
    metaWidth,
    metaHeight,
    metaWords,
    atlasWidth: atlas.value.width,
    atlasHeight: atlas.value.height,
    atlasBytes: atlas.value.bytes,
  });
}

/** Upload packed MASK alpha-test metadata and atlas into GPU textures. */
export function uploadWorldAlphaGpuResources(
  device: RhiDevice,
  packed: PackedWorldAlphaData,
): Result<WorldAlphaGpuResources, RhiError> {
  const metaTexture = device.createTexture({
    label: 'world.alpha.meta',
    size: { width: packed.metaWidth, height: packed.metaHeight, depthOrArrayLayers: 1 },
    format: 'rgba32uint',
    usage: 4 | 2, // TEXTURE_BINDING | COPY_DST
  });
  if (!metaTexture.ok) return metaTexture;
  const atlasTexture = device.createTexture({
    label: 'world.alpha.atlas',
    size: { width: packed.atlasWidth, height: packed.atlasHeight, depthOrArrayLayers: 1 },
    format: 'r8unorm',
    usage: 4 | 2, // TEXTURE_BINDING | COPY_DST
  });
  if (!atlasTexture.ok) {
    device.destroyTexture(metaTexture.value);
    return atlasTexture;
  }
  const cleanup = () => {
    device.destroyTexture(metaTexture.value);
    device.destroyTexture(atlasTexture.value);
  };
  const metaView = device.createTextureView(metaTexture.value, {});
  if (!metaView.ok) {
    cleanup();
    return metaView;
  }
  const atlasView = device.createTextureView(atlasTexture.value, {});
  if (!atlasView.ok) {
    cleanup();
    return atlasView;
  }
  const wroteMeta = device.queue.writeTexture(
    { texture: metaTexture.value },
    packed.metaWords,
    { bytesPerRow: packed.metaWidth * 16, rowsPerImage: packed.metaHeight },
    { width: packed.metaWidth, height: packed.metaHeight, depthOrArrayLayers: 1 },
  );
  if (!wroteMeta.ok) {
    cleanup();
    return wroteMeta;
  }
  const wroteAtlas = device.queue.writeTexture(
    { texture: atlasTexture.value },
    packed.atlasBytes,
    { bytesPerRow: packed.atlasWidth, rowsPerImage: packed.atlasHeight },
    { width: packed.atlasWidth, height: packed.atlasHeight, depthOrArrayLayers: 1 },
  );
  if (!wroteAtlas.ok) {
    cleanup();
    return wroteAtlas;
  }
  return ok({
    metaTexture: metaTexture.value,
    metaView: metaView.value,
    atlasTexture: atlasTexture.value,
    atlasView: atlasView.value,
    metaWidth: packed.metaWidth,
    metaHeight: packed.metaHeight,
    atlasWidth: packed.atlasWidth,
    atlasHeight: packed.atlasHeight,
    metaBytes: packed.metaWords.byteLength,
    atlasBytes: packed.atlasBytes.byteLength,
    dispose: cleanup,
  });
}

/** Write packed alpha data into existing GPU textures in place when dimensions match. */
export function writeWorldAlphaGpuInPlace(
  device: RhiDevice,
  existing: WorldAlphaGpuResources,
  packed: PackedWorldAlphaData,
): Result<boolean, RhiError> {
  if (
    existing.metaWidth !== packed.metaWidth ||
    existing.metaHeight !== packed.metaHeight ||
    existing.atlasWidth !== packed.atlasWidth ||
    existing.atlasHeight !== packed.atlasHeight
  )
    return ok(false);
  const wroteMeta = device.queue.writeTexture(
    { texture: existing.metaTexture },
    packed.metaWords,
    { bytesPerRow: packed.metaWidth * 16, rowsPerImage: packed.metaHeight },
    { width: packed.metaWidth, height: packed.metaHeight, depthOrArrayLayers: 1 },
  );
  if (!wroteMeta.ok) return wroteMeta;
  const wroteAtlas = device.queue.writeTexture(
    { texture: existing.atlasTexture },
    packed.atlasBytes,
    { bytesPerRow: packed.atlasWidth, rowsPerImage: packed.atlasHeight },
    { width: packed.atlasWidth, height: packed.atlasHeight, depthOrArrayLayers: 1 },
  );
  if (!wroteAtlas.ok) return wroteAtlas;
  return ok(true);
}

/** Inactive 1x1 dummy alpha data used on all-opaque scenes (zero overhead). */
export const EMPTY_WORLD_ALPHA_DATA: PackedWorldAlphaData = {
  active: false,
  hasUnprovedUnknown: false,
  metaWidth: 1,
  metaHeight: 1,
  metaWords: new Uint32Array(4),
  atlasWidth: 1,
  atlasHeight: 1,
  atlasBytes: new Uint8Array([255]),
};

/** WGSL any-hit alpha-test evaluator bound at traversal slots 1 (`alphaMeta`) and 4 (`alphaAtlas`). */
export const WORLD_RAY_QUERY_ALPHA_WGSL = `
@group(0) @binding(1) var alphaMeta: texture_2d<u32>;
@group(0) @binding(4) var alphaAtlas: texture_2d<f32>;
fn worldAlphaMetaLoad(index: u32) -> vec4u {
 let dims=textureDimensions(alphaMeta);
 let x=index%dims.x;let y=index/dims.x;
 if(y>=dims.y){return vec4u(0u);}
 return textureLoad(alphaMeta,vec2i(i32(x),i32(y)),0);
}
fn worldAlphaWrap(v: f32, mode: u32) -> f32 {
 if(mode==1u){return clamp(v,0.0,1.0);}
 if(mode==2u){let t=fract(v*0.5)*2.0;return select(t,2.0-t,t>1.0);}
 return fract(v);
}
fn worldRayQueryHasUnprovedUnknown() -> bool {
 let header=worldAlphaMetaLoad(0u);
 if(header.x!=${WORLD_ALPHA_TEST_MAGIC}u){return true;}
 return header.w!=0u;
}
// Returns 1u (solid/confirmed hit), 0u (MASK cutout miss), or 2u (unproved unknown).
fn worldRayQueryCandidateCoverage(instance: u32, primitive: u32, bary: vec2f) -> u32 {
 if(worldRayQueryOpaque(instance,primitive)){return 1u;}
 let header=worldAlphaMetaLoad(0u);
 if(header.x!=${WORLD_ALPHA_TEST_MAGIC}u){return 2u;}
 let inst=worldAlphaMetaLoad(header.y+instance);
 if(inst.x==0xffffffffu || primitive>=inst.z){return 2u;}
 let triBase=inst.x+primitive*2u;
 let t0=worldAlphaMetaLoad(triBase);
 let t1=worldAlphaMetaLoad(triBase+1u);
 let matIdx=select(inst.y,t1.z,(inst.w&1u)!=0u);
 if(matIdx==0xffffffffu){return 2u;}
 let matBase=header.z+matIdx*3u;
 let m0=bitcast<vec4f>(worldAlphaMetaLoad(matBase));
 let m1=bitcast<vec4f>(worldAlphaMetaLoad(matBase+1u));
 let m2=worldAlphaMetaLoad(matBase+2u);
 let cutoff=bitcast<f32>(m2.x);
 let alphaFactor=bitcast<f32>(m2.y);
 var alpha=alphaFactor;
 if(m1.z>0.0 && m1.w>0.0){
  let w1=bary.x;let w2=bary.y;let w0=1.0-w1-w2;
  let uv=bitcast<vec2f>(t0.xy)*w0+bitcast<vec2f>(t0.zw)*w1+bitcast<vec2f>(t1.xy)*w2;
  let scaled=uv*m0.zw;
  let cs=unpack2x16float(m2.w);
  let xform=vec2f(scaled.x*cs.x-scaled.y*cs.y,scaled.x*cs.y+scaled.y*cs.x)+m0.xy;
  let wrapped=vec2f(worldAlphaWrap(xform.x,m2.z&3u),worldAlphaWrap(xform.y,(m2.z>>2u)&3u));
  let local=clamp(wrapped*m1.zw-vec2f(0.5),vec2f(0.0),m1.zw-vec2f(1.0));
  let lo=vec2i(floor(local));let hi=min(lo+vec2i(1),vec2i(m1.zw)-vec2i(1));
  let f=fract(local);let origin=vec2i(m1.xy);
  let a00=textureLoad(alphaAtlas,origin+lo,0).r;
  let a10=textureLoad(alphaAtlas,origin+vec2i(hi.x,lo.y),0).r;
  let a01=textureLoad(alphaAtlas,origin+vec2i(lo.x,hi.y),0).r;
  let a11=textureLoad(alphaAtlas,origin+hi,0).r;
  let texAlpha=mix(mix(a00,a10,f.x),mix(a01,a11,f.x),f.y);
  alpha*=texAlpha;
 }
 return select(0u,1u,alpha>cutoff);
}
`;
