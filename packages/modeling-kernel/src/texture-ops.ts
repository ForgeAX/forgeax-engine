import {
  ensureModelingKernelWasm,
  getModelingKernelWasm,
  type ModelingKernelWasmExports,
} from '@forgeax/modeling-kernel-wasm';
import { err, KernelError, type KernelResult, ok, readKernelError } from './result';

const TEX_PACK_FLAG_SRGB = 1 << 0;
const TEX_PACK_FLAG_WANT_MIPS = 1 << 1;
const TEX_PACK_CONTENT_SHIFT = 2;
const TEX_MIP_FLAG_SRGB = 1 << 0;

/** Content classification for `rustTexPackFloat32`. */
export type RustTexContentKind = 'color' | 'normal' | 'id';

/** Delivery mip-chain layout matching `texture.ts` `DeliveryLayout`. */
export type RustTexMipLayout = 'color' | 'normal' | 'ormh' | 'mask';

/** Options for `rustTexPackFloat32`. */
export interface RustTexPackFloat32Options {
  readonly srgb?: boolean;
  readonly wantMips?: boolean;
  readonly content?: RustTexContentKind;
}

/** Packed texture bytes and mip level count. */
export interface RustTexPackResult {
  readonly data: Uint8Array;
  readonly levelCount: number;
}

/** Options for `rustTexMipChain`. */
export interface RustTexMipChainOptions {
  readonly layout: RustTexMipLayout;
  readonly srgb?: boolean;
  readonly alphaCutoff?: number;
  readonly normalLevel0?: Uint8Array;
}

/** Decoded mip-chain payload: tightly concatenated bytes, per-level views, and sizes. */
export interface RustTexMipChainResult {
  readonly data: Uint8Array;
  readonly levels: readonly Uint8Array[];
  readonly sizes: readonly (readonly [number, number])[];
}

/** Options for `rustTexStudioEnvF16`. */
export interface RustTexStudioEnvOptions {
  readonly width?: number;
  readonly softbox?: number;
  readonly wall?: number;
  readonly floor?: number;
}

/** Synthesized `rgba16float` equirectangular studio environment. */
export interface RustTexStudioEnvResult {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

/** Input geometry and sampling domain for `rustTexCoverage`. */
export interface RustTexCoverageInput {
  readonly ringOffsets: Uint32Array | readonly number[];
  readonly pointsXy: Float64Array | readonly number[];
  readonly rect: readonly [number, number, number, number];
  readonly supersample?: number;
}

function align8(n: number): number {
  return ((n + 7) & ~7) >>> 0;
}

function requireWasm(): KernelResult<ModelingKernelWasmExports> {
  try {
    ensureModelingKernelWasm();
  } catch (cause) {
    return err(new KernelError('kernel-capability-unavailable', 'backend', String(cause)));
  }
  const wasm = getModelingKernelWasm();
  if (wasm === undefined) {
    return err(
      new KernelError(
        'kernel-capability-unavailable',
        'backend',
        'Rust WASM modeling kernel is not initialized; call initModelingKernelWasmSync() first',
      ),
    );
  }
  return ok(wasm);
}

function stageBytes(wasm: ModelingKernelWasmExports, bytes: Uint8Array): number {
  if (bytes.byteLength === 0) return 0;
  const ptr = align8(wasm.mk_scratch_ensure(bytes.byteLength + 8));
  new Uint8Array(wasm.memory.buffer, ptr, bytes.byteLength).set(bytes);
  return ptr;
}

function readLastBlobBytes(wasm: ModelingKernelWasmExports): Uint8Array {
  const len = wasm.mk_last_blob_len();
  const ptr = wasm.mk_last_blob_ptr();
  return new Uint8Array(wasm.memory.buffer, ptr, len).slice();
}

function countMipLevels(width: number, height: number, wantMips: boolean): number {
  if (!wantMips) return 1;
  let w = width;
  let h = height;
  let count = 1;
  while (w > 1 || h > 1) {
    w = Math.max(1, w >> 1);
    h = Math.max(1, h >> 1);
    count += 1;
  }
  return count;
}

function contentKindId(content: RustTexContentKind): number {
  if (content === 'normal') return 1;
  if (content === 'id') return 2;
  return 0;
}

function mipLayoutId(layout: RustTexMipLayout): number {
  if (layout === 'normal') return 1;
  if (layout === 'ormh') return 2;
  if (layout === 'mask') return 3;
  return 0;
}

function decodeMipChainBlob(blob: Uint8Array): KernelResult<RustTexMipChainResult> {
  if (blob.byteLength < 4) {
    return err(new KernelError('kernel-internal', 'mipChain', 'truncated mip-chain header'));
  }
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const levelCount = view.getUint32(0, true);
  const dataStart = 4 + levelCount * 16;
  if (blob.byteLength < dataStart) {
    return err(new KernelError('kernel-internal', 'mipChain', 'truncated mip-chain table'));
  }
  const data = blob.subarray(dataStart);
  const levels: Uint8Array[] = [];
  const sizes: [number, number][] = [];
  for (let i = 0; i < levelCount; i++) {
    const base = 4 + i * 16;
    const w = view.getUint32(base, true);
    const h = view.getUint32(base + 4, true);
    const off = view.getUint32(base + 8, true);
    const len = view.getUint32(base + 12, true);
    sizes.push([w, h]);
    levels.push(data.subarray(off, off + len));
  }
  return ok({ data, levels, sizes });
}

function encodeCoveragePayload(input: RustTexCoverageInput): Uint8Array {
  const ringCount = input.ringOffsets.length;
  const ptFloatCount = input.pointsXy.length;
  const pointCount = Math.floor(ptFloatCount / 2);
  const totalBytes = 32 + 8 + ringCount * 4 + pointCount * 16;
  const buf = new Uint8Array(totalBytes);
  const view = new DataView(buf.buffer);
  view.setFloat64(0, input.rect[0], true);
  view.setFloat64(8, input.rect[1], true);
  view.setFloat64(16, input.rect[2], true);
  view.setFloat64(24, input.rect[3], true);
  view.setUint32(32, ringCount >>> 0, true);
  view.setUint32(36, pointCount >>> 0, true);
  let pos = 40;
  for (let i = 0; i < ringCount; i++) {
    view.setUint32(pos, (input.ringOffsets[i] ?? 0) >>> 0, true);
    pos += 4;
  }
  for (let i = 0; i < pointCount * 2; i++) {
    view.setFloat64(pos, input.pointsXy[i] ?? 0, true);
    pos += 8;
  }
  return buf;
}

/** Pack flat linear RGBA `Float32Array` texels into RGBA8 bytes with optional mips. */
export function rustTexPackFloat32(
  width: number,
  height: number,
  values: Float32Array,
  options: RustTexPackFloat32Options = {},
): KernelResult<RustTexPackResult> {
  const wasmRes = requireWasm();
  if (!wasmRes.ok) return wasmRes;
  const wasm = wasmRes.value;
  const srgb = options.srgb ?? false;
  const wantMips = options.wantMips ?? true;
  const content = options.content ?? 'color';
  const flags =
    (srgb ? TEX_PACK_FLAG_SRGB : 0) |
    (wantMips ? TEX_PACK_FLAG_WANT_MIPS : 0) |
    (contentKindId(content) << TEX_PACK_CONTENT_SHIFT);
  const raw = new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
  const ptr = stageBytes(wasm, raw);
  const status = wasm.mk_tex_pack_f32(width >>> 0, height >>> 0, ptr, raw.byteLength, flags >>> 0);
  if (status < 0) return err(readKernelError(wasm, 'mk_tex_pack_f32 failed'));
  return ok({
    data: readLastBlobBytes(wasm),
    levelCount: countMipLevels(width, height, wantMips),
  });
}

/** Generate a full delivery RGBA8 mip chain from level 0 (`color`, `normal`, `ormh`, `mask`). */
export function rustTexMipChain(
  width: number,
  height: number,
  level0Rgba8: Uint8Array,
  options: RustTexMipChainOptions,
): KernelResult<RustTexMipChainResult> {
  const wasmRes = requireWasm();
  if (!wasmRes.ok) return wasmRes;
  const wasm = wasmRes.value;
  const norm = options.normalLevel0;
  const rgbaLen = level0Rgba8.byteLength;
  const normLen = norm?.byteLength ?? 0;
  const totalStage = align8(rgbaLen) + normLen + 16;
  const basePtr = align8(wasm.mk_scratch_ensure(totalStage));
  const mem = new Uint8Array(wasm.memory.buffer);
  const rgbaPtr = rgbaLen > 0 ? basePtr : 0;
  if (rgbaLen > 0) mem.set(level0Rgba8, rgbaPtr);
  const normPtr = normLen > 0 ? basePtr + align8(rgbaLen) : 0;
  if (norm !== undefined && normLen > 0) mem.set(norm, normPtr);

  const flags = options.srgb ? TEX_MIP_FLAG_SRGB : 0;
  const cutoff = options.alphaCutoff ?? 0.5;
  const status = wasm.mk_tex_mip_chain(
    width >>> 0,
    height >>> 0,
    mipLayoutId(options.layout),
    flags,
    cutoff,
    rgbaPtr,
    rgbaLen,
    normPtr,
    normLen,
  );
  if (status < 0) return err(readKernelError(wasm, 'mk_tex_mip_chain failed'));
  return decodeMipChainBlob(readLastBlobBytes(wasm));
}

/** Pack single-channel `Float32Array` values into little-endian `r16unorm` bytes with optional mips. */
export function rustTexR16Mips(
  width: number,
  height: number,
  values: Float32Array,
  wantMips = true,
): KernelResult<RustTexPackResult> {
  const wasmRes = requireWasm();
  if (!wasmRes.ok) return wasmRes;
  const wasm = wasmRes.value;
  const raw = new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
  const ptr = stageBytes(wasm, raw);
  const status = wasm.mk_tex_r16_mips(
    width >>> 0,
    height >>> 0,
    ptr,
    raw.byteLength,
    wantMips ? 1 : 0,
  );
  if (status < 0) return err(readKernelError(wasm, 'mk_tex_r16_mips failed'));
  return ok({
    data: readLastBlobBytes(wasm),
    levelCount: countMipLevels(width, height, wantMips),
  });
}

/** Compute a tileable tangent-space RGBA8 normal map from a height field (`Float64Array`). */
export function rustTexNormalFromHeight(
  width: number,
  height: number,
  heights: Float64Array,
  strength: number,
  wantMips = true,
): KernelResult<RustTexPackResult> {
  const wasmRes = requireWasm();
  if (!wasmRes.ok) return wasmRes;
  const wasm = wasmRes.value;
  const raw = new Uint8Array(heights.buffer, heights.byteOffset, heights.byteLength);
  const ptr = stageBytes(wasm, raw);
  const status = wasm.mk_tex_normal_from_height(
    width >>> 0,
    height >>> 0,
    ptr,
    raw.byteLength,
    strength,
    wantMips ? 1 : 0,
  );
  if (status < 0) return err(readKernelError(wasm, 'mk_tex_normal_from_height failed'));
  return ok({
    data: readLastBlobBytes(wasm),
    levelCount: countMipLevels(width, height, wantMips),
  });
}

/** Synthesize the procedural HDR studio equirect environment (`rgba16float`). */
export function rustTexStudioEnvF16(
  options: RustTexStudioEnvOptions = {},
): KernelResult<RustTexStudioEnvResult> {
  const wasmRes = requireWasm();
  if (!wasmRes.ok) return wasmRes;
  const wasm = wasmRes.value;
  const width = options.width ?? 256;
  const height = Math.max(1, Math.floor(width / 2));
  const payload = new Uint8Array(28);
  const view = new DataView(payload.buffer);
  view.setUint32(0, width >>> 0, true);
  view.setFloat64(4, options.softbox ?? 6, true);
  view.setFloat64(12, options.wall ?? 0.35, true);
  view.setFloat64(20, options.floor ?? 0.06, true);
  const ptr = stageBytes(wasm, payload);
  const status = wasm.mk_tex_studio_env_f16(ptr, payload.byteLength);
  if (status < 0) return err(readKernelError(wasm, 'mk_tex_studio_env_f16 failed'));
  return ok({ width, height, data: readLastBlobBytes(wasm) });
}

/** Supersampled scanline even-odd coverage rasterizer returning `Float32Array` per texel. */
export function rustTexCoverage(
  width: number,
  height: number,
  input: RustTexCoverageInput,
): KernelResult<Float32Array> {
  const wasmRes = requireWasm();
  if (!wasmRes.ok) return wasmRes;
  const wasm = wasmRes.value;
  const payload = encodeCoveragePayload(input);
  const ptr = stageBytes(wasm, payload);
  const supersample = Math.max(1, Math.floor(input.supersample ?? 4));
  const status = wasm.mk_tex_coverage(
    width >>> 0,
    height >>> 0,
    supersample >>> 0,
    ptr,
    payload.byteLength,
  );
  if (status < 0) return err(readKernelError(wasm, 'mk_tex_coverage failed'));
  const bytes = readLastBlobBytes(wasm);
  return ok(new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4));
}

/** O(W * H) separable prefix-sum centered box blur on a `Float32Array` raster. */
export function rustTexBoxBlur(
  width: number,
  height: number,
  radius: number,
  src: Float32Array,
): KernelResult<Float32Array> {
  const wasmRes = requireWasm();
  if (!wasmRes.ok) return wasmRes;
  const wasm = wasmRes.value;
  const raw = new Uint8Array(src.buffer, src.byteOffset, src.byteLength);
  const ptr = stageBytes(wasm, raw);
  const status = wasm.mk_tex_box_blur(width >>> 0, height >>> 0, radius >>> 0, ptr, raw.byteLength);
  if (status < 0) return err(readKernelError(wasm, 'mk_tex_box_blur failed'));
  const bytes = readLastBlobBytes(wasm);
  return ok(new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4));
}
