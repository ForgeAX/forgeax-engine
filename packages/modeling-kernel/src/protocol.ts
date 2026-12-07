import {
  ensureModelingKernelWasm,
  type ModelingKernelWasmExports,
} from '@forgeax/modeling-kernel-wasm';
import { getNativeModelingExtensionRegistry } from './native-host';
import { err, KernelError, type KernelResult, ok, readKernelError } from './result';

/** Extension name registered in ForgeAX `NativeExtensionRegistry` (`forgeax_ext_abi.h`). */
export const MODELING_EXTENSION_NAME = 'forgeax.modeling';

export const FXM1_MAGIC = 0x314d_5846;
export const FXR1_MAGIC = 0x3152_5846;
export const FXP1_MAGIC = 0x3150_5846;
export const FXM1_VERSION = 1;

export const FXM1_BLOB_FMEX = 1;
export const FXM1_BLOB_FXEM = 2;
export const FXM1_BLOB_STATS_JSON = 3;
export const FXM1_BLOB_RGBA8_ALBEDO = 10;
export const FXM1_BLOB_RGBA8_NORMAL = 11;
export const FXM1_BLOB_RGBA8_ROUGHNESS = 12;
export const FXM1_BLOB_RGBA8_METALLIC = 13;

export type ProceduralSurfaceGeneratorName = 'fbm' | 'brick' | 'wood' | 'worley' | 'brushed';

export interface ProceduralPbrSurfaceOptions {
  readonly width: number;
  readonly height: number;
  readonly generator?: ProceduralSurfaceGeneratorName;
  readonly seed?: number;
  readonly scale?: number;
  readonly octaves?: number;
  readonly baseRgb?: readonly [number, number, number];
  readonly accentRgb?: readonly [number, number, number];
  readonly roughnessRange?: readonly [number, number];
  readonly metallic?: number;
  readonly normalStrength?: number;
}

export interface ProceduralPbrSurfaceResult {
  readonly width: number;
  readonly height: number;
  readonly albedoRgba8: Uint8Array;
  readonly normalRgba8: Uint8Array;
  readonly roughnessRgba8: Uint8Array;
  readonly metallicRgba8: Uint8Array;
}

export interface DecodedFmexRenderMesh {
  readonly vertexCount: number;
  readonly indexCount: number;
  readonly vertexStride: number;
  readonly useU16Indices: boolean;
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly tangents: Float32Array;
  readonly indices: Uint16Array | Uint32Array;
  readonly uv0?: Float32Array;
  readonly color?: Float32Array;
  readonly interleaved?: Uint8Array;
  readonly aabb: Float32Array;
  readonly reportJson: string;
}

export const FXM1_OP = {
  LOAD_FXEM: 1,
  BOX: 2,
  PLANE: 3,
  SPHERE: 4,
  CYLINDER: 5,
  TORUS: 6,
  SELECT_ALL_FACES: 10,
  SELECT_FXSL_FACES: 11,
  SELECT_FXSL_EDGES: 12,
  SELECT_ALL_EDGES: 13,
  TAG_FACES: 14,
  SET_MATERIAL: 15,
  MARK_EDGE_FLAGS: 16,
  TRANSLATE: 20,
  ROTATE: 21,
  SCALE: 22,
  EXTRUDE: 30,
  INSET: 31,
  BEVEL: 32,
  MIRROR: 33,
  SUBDIVIDE: 34,
  OFFSET: 35,
  WELD: 36,
  FLIP_FACES: 37,
  DELETE_FACES: 38,
  BOOLEAN_FXEM: 39,
  REMESH: 40,
  SIMPLIFY: 41,
  UV_PROJECT: 50,
  UV_UNWRAP: 51,
  UV_PACK: 52,
  UV_AUTO: 53,
  EXPORT_FMEX: 60,
  EXPORT_FXEM: 61,
  MESH_STATS: 62,
} as const;

export type ModelingProtocolMethod =
  | 'info'
  | 'session.create'
  | 'session.destroy'
  | 'fxm1.exec'
  | 'fxm1.exec_parallel'
  | 'surface.generate_pbr'
  | 'fxm1.reset'
  | `rpc.${string}`;

export interface ModelingProtocolInfo {
  readonly protocol: 'FXM1';
  readonly version: number;
  readonly features: number;
  readonly liveSessions: number;
  readonly parallel: boolean;
}

export interface Fxm1ReceiptBlob {
  readonly kind: number;
  readonly bytes: Uint8Array;
}

export interface Fxm1Receipt {
  readonly sessionHandle: bigint;
  readonly faceCount: number;
  readonly vertexCount: number;
  readonly blobs: readonly Fxm1ReceiptBlob[];
}

/**
 * Minimal structural contract matching `@forgeax/engine-native-runtime`'s
 * `NativeExtensionRegistry` and `@forgeax/engine-platform-native`'s `NativeHostSpi.extensions`.
 */
export interface NativeExtensionRegistryLike {
  has(name: string): boolean;
  invoke(name: string, method: string, payload?: ArrayBufferView | ArrayBuffer): Uint8Array;
}

/** Platform-agnostic binary transport for `FXM1` (Native Extension SPI or WASM). */
export interface ModelingProtocolTransport {
  readonly kind: 'native-extension' | 'wasm';
  invoke(method: ModelingProtocolMethod, payload?: Uint8Array): Uint8Array;
}

const UTF8_ENC = new TextEncoder();
const UTF8_DEC = new TextDecoder();
const EMPTY_BYTES = new Uint8Array(0);

export class WireEncoder {
  private buf: Uint8Array;
  private view: DataView;
  private len = 0;

  constructor(initialCapacity = 128) {
    this.buf = new Uint8Array(initialCapacity);
    this.view = new DataView(this.buf.buffer);
  }

  private ensure(extra: number): void {
    const need = this.len + extra;
    if (need <= this.buf.byteLength) return;
    let next = this.buf.byteLength * 2;
    while (next < need) next *= 2;
    const grown = new Uint8Array(next);
    grown.set(this.buf.subarray(0, this.len), 0);
    this.buf = grown;
    this.view = new DataView(this.buf.buffer);
  }

  u8(v: number): this {
    this.ensure(1);
    this.buf[this.len++] = v & 0xff;
    return this;
  }

  u16(v: number): this {
    this.ensure(2);
    this.view.setUint16(this.len, v, true);
    this.len += 2;
    return this;
  }

  u32(v: number): this {
    this.ensure(4);
    this.view.setUint32(this.len, v >>> 0, true);
    this.len += 4;
    return this;
  }

  i32(v: number): this {
    this.ensure(4);
    this.view.setInt32(this.len, v | 0, true);
    this.len += 4;
    return this;
  }

  u64(v: bigint): this {
    this.ensure(8);
    this.view.setBigUint64(this.len, v, true);
    this.len += 8;
    return this;
  }

  f32(v: number): this {
    this.ensure(4);
    this.view.setFloat32(this.len, v, true);
    this.len += 4;
    return this;
  }

  f64(v: number): this {
    this.ensure(8);
    this.view.setFloat64(this.len, v, true);
    this.len += 8;
    return this;
  }

  vec3(v: readonly [number, number, number]): this {
    return this.f64(v[0]).f64(v[1]).f64(v[2]);
  }

  bytes(data: Uint8Array): this {
    this.ensure(data.byteLength);
    this.buf.set(data, this.len);
    this.len += data.byteLength;
    return this;
  }

  typedArray(view: ArrayBufferView): this {
    return this.bytes(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
  }

  typedBlob(view: ArrayBufferView): this {
    return this.u32(view.byteLength).typedArray(view);
  }

  str(text: string): this {
    const encoded = text.length === 0 ? EMPTY_BYTES : UTF8_ENC.encode(text);
    return this.u32(encoded.byteLength).bytes(encoded);
  }

  blob(data: Uint8Array): this {
    return this.u32(data.byteLength).bytes(data);
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

/**
 * Fluent builder encoding a sequence of modeling operations into a single `FXM1` binary batch
 * executed in one cross-boundary round-trip on either Native Extension SPI or WASM.
 */
export class Fxm1BatchBuilder {
  private readonly sessionHandle: bigint;
  private readonly ops: { opcode: number; payload: Uint8Array }[] = [];

  constructor(sessionHandle = 0n) {
    this.sessionHandle = sessionHandle;
  }

  private push(opcode: number, payload: Uint8Array = EMPTY_BYTES): this {
    this.ops.push({ opcode, payload });
    return this;
  }

  loadFxem(bytes: Uint8Array): this {
    return this.push(FXM1_OP.LOAD_FXEM, bytes);
  }

  box(options: {
    size: readonly [number, number, number];
    segments?: readonly [number, number, number];
    center?: readonly [number, number, number];
    tag?: string;
    material?: string;
  }): this {
    const segs = options.segments ?? [1, 1, 1];
    const center = options.center ?? [0, 0, 0];
    const enc = new WireEncoder(96)
      .vec3(options.size)
      .u32(segs[0])
      .u32(segs[1])
      .u32(segs[2])
      .vec3(center)
      .str(options.tag ?? '')
      .str(options.material ?? '');
    return this.push(FXM1_OP.BOX, enc.finish());
  }

  plane(options: {
    width: number;
    height: number;
    nx?: number;
    ny?: number;
    center?: readonly [number, number, number];
    tag?: string;
    material?: string;
  }): this {
    const center = options.center ?? [0, 0, 0];
    const enc = new WireEncoder(80)
      .f64(options.width)
      .f64(options.height)
      .u32(options.nx ?? 1)
      .u32(options.ny ?? 1)
      .vec3(center)
      .str(options.tag ?? '')
      .str(options.material ?? '');
    return this.push(FXM1_OP.PLANE, enc.finish());
  }

  sphere(options: {
    radius: number;
    widthSegments?: number;
    heightSegments?: number;
    center?: readonly [number, number, number];
    tag?: string;
    material?: string;
  }): this {
    const center = options.center ?? [0, 0, 0];
    const enc = new WireEncoder(72)
      .f64(options.radius)
      .u32(options.widthSegments ?? 16)
      .u32(options.heightSegments ?? 12)
      .vec3(center)
      .str(options.tag ?? '')
      .str(options.material ?? '');
    return this.push(FXM1_OP.SPHERE, enc.finish());
  }

  cylinder(options: {
    radiusTop: number;
    radiusBottom: number;
    height: number;
    radialSegments?: number;
    heightSegments?: number;
    openEnded?: boolean;
    center?: readonly [number, number, number];
    tag?: string;
    material?: string;
  }): this {
    const center = options.center ?? [0, 0, 0];
    const enc = new WireEncoder(96)
      .f64(options.radiusTop)
      .f64(options.radiusBottom)
      .f64(options.height)
      .u32(options.radialSegments ?? 16)
      .u32(options.heightSegments ?? 1)
      .u8(options.openEnded ? 1 : 0)
      .vec3(center)
      .str(options.tag ?? '')
      .str(options.material ?? '');
    return this.push(FXM1_OP.CYLINDER, enc.finish());
  }

  selectAllFaces(): this {
    return this.push(FXM1_OP.SELECT_ALL_FACES);
  }

  selectAllEdges(): this {
    return this.push(FXM1_OP.SELECT_ALL_EDGES);
  }

  selectFxslFaces(fxsl: Uint8Array): this {
    return this.push(FXM1_OP.SELECT_FXSL_FACES, fxsl);
  }

  selectFxslEdges(fxsl: Uint8Array): this {
    return this.push(FXM1_OP.SELECT_FXSL_EDGES, fxsl);
  }

  tagFaces(name: string): this {
    return this.push(FXM1_OP.TAG_FACES, new WireEncoder(32).str(name).finish());
  }

  setMaterial(slot: string): this {
    return this.push(FXM1_OP.SET_MATERIAL, new WireEncoder(32).str(slot).finish());
  }

  translate(delta: readonly [number, number, number]): this {
    return this.push(FXM1_OP.TRANSLATE, new WireEncoder(24).vec3(delta).finish());
  }

  extrude(distance: number, mode: 0 | 1 | 2 = 0, label = ''): this {
    const enc = new WireEncoder(32).f64(distance).u8(mode).str(label);
    return this.push(FXM1_OP.EXTRUDE, enc.finish());
  }

  inset(thickness: number, mode: 0 | 1 | 2 = 1, label = ''): this {
    const enc = new WireEncoder(32).f64(thickness).u8(mode).str(label);
    return this.push(FXM1_OP.INSET, enc.finish());
  }

  bevel(options: {
    width: number;
    segments?: number;
    tolerance?: number;
    material?: string;
    tag?: string;
  }): this {
    const enc = new WireEncoder(48)
      .f64(options.width)
      .u32(options.segments ?? 1)
      .f64(options.tolerance ?? 1e-6)
      .str(options.material ?? '')
      .str(options.tag ?? '');
    return this.push(FXM1_OP.BEVEL, enc.finish());
  }

  mirror(axis: 0 | 1 | 2, weldDistance = 1e-5): this {
    const enc = new WireEncoder(16).u8(axis).f64(weldDistance);
    return this.push(FXM1_OP.MIRROR, enc.finish());
  }

  subdivide(
    options: {
      levels?: number;
      scheme?: 0 | 1;
      boundary?: 0 | 1;
      creaseSharpness?: number;
      faceBudget?: number;
    } = {},
  ): this {
    const enc = new WireEncoder(32)
      .u32(options.levels ?? 1)
      .u8(options.scheme ?? 0)
      .u8(options.boundary ?? 0)
      .f64(options.creaseSharpness ?? Number.POSITIVE_INFINITY)
      .u32(options.faceBudget ?? 200_000);
    return this.push(FXM1_OP.SUBDIVIDE, enc.finish());
  }

  uvProject(
    options: { mode?: 0 | 1 | 2; axis?: 0 | 1 | 2; scale?: number; channel?: number } = {},
  ): this {
    const enc = new WireEncoder(16)
      .u8(options.mode ?? 0)
      .u8(options.axis ?? 2)
      .f64(options.scale ?? 1.0)
      .u8(options.channel ?? 0);
    return this.push(FXM1_OP.UV_PROJECT, enc.finish());
  }

  uvAuto(
    options: {
      maxNormalDevDeg?: number;
      respectSharp?: boolean;
      resolution?: number;
      paddingTexels?: number;
      allowRotate?: boolean;
      channel?: number;
    } = {},
  ): this {
    const enc = new WireEncoder(32)
      .f64(options.maxNormalDevDeg ?? 45)
      .u8(options.respectSharp === false ? 0 : 1)
      .u32(options.resolution ?? 1024)
      .f64(options.paddingTexels ?? 2)
      .u8(options.allowRotate === false ? 0 : 1)
      .u8(options.channel ?? 0);
    return this.push(FXM1_OP.UV_AUTO, enc.finish());
  }

  exportFmex(optionsJson = '{"normals":{"mode":"weighted"}}'): this {
    return this.push(FXM1_OP.EXPORT_FMEX, UTF8_ENC.encode(optionsJson));
  }

  exportFxem(): this {
    return this.push(FXM1_OP.EXPORT_FXEM);
  }

  meshStats(): this {
    return this.push(FXM1_OP.MESH_STATS);
  }

  finish(): Uint8Array {
    let total = 20;
    for (const op of this.ops) total += 8 + op.payload.byteLength;
    const enc = new WireEncoder(total)
      .u32(FXM1_MAGIC)
      .u32(FXM1_VERSION)
      .u64(this.sessionHandle)
      .u32(this.ops.length);
    for (const op of this.ops) {
      enc.u16(op.opcode).u16(0).u32(op.payload.byteLength).bytes(op.payload);
    }
    return enc.finish();
  }
}

/** Encode multiple independent ephemeral `FXM1` batches into a single `FXP1` parallel envelope. */
export function encodeFxp1ParallelEnvelope(batches: readonly Uint8Array[]): Uint8Array {
  let total = 12;
  for (const b of batches) total += 4 + b.byteLength;
  const enc = new WireEncoder(total).u32(FXP1_MAGIC).u32(FXM1_VERSION).u32(batches.length);
  for (const b of batches) enc.blob(b);
  return enc.finish();
}

/** Decode an `FXR1` receipt with zero-copy `Uint8Array` slices into the returned buffer. */
export function decodeFxm1Receipt(bytes: Uint8Array): Fxm1Receipt {
  if (bytes.byteLength < 28) {
    throw new Error(`FXR1 receipt truncated (${bytes.byteLength} bytes)`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== FXR1_MAGIC) {
    throw new Error(`Invalid FXR1 receipt magic: 0x${magic.toString(16)}`);
  }
  const version = view.getUint32(4, true);
  if (version !== FXM1_VERSION) {
    throw new Error(`Unsupported FXR1 receipt version: ${version}`);
  }
  const sessionHandle = view.getBigUint64(8, true);
  const faceCount = view.getUint32(16, true);
  const vertexCount = view.getUint32(20, true);
  const blobCount = view.getUint32(24, true);

  const blobs: Fxm1ReceiptBlob[] = [];
  let offset = 28;
  for (let i = 0; i < blobCount; i += 1) {
    if (offset + 8 > bytes.byteLength) {
      throw new Error('FXR1 receipt blob header truncated');
    }
    const kind = view.getUint32(offset, true);
    const len = view.getUint32(offset + 4, true);
    offset += 8;
    if (offset + len > bytes.byteLength) {
      throw new Error('FXR1 receipt blob payload truncated');
    }
    blobs.push({ kind, bytes: bytes.subarray(offset, offset + len) });
    offset += len;
  }
  return { sessionHandle, faceCount, vertexCount, blobs };
}

/** Decode an `FXP1` parallel receipt envelope into ordered `Fxm1Receipt` results. */
export function decodeFxp1Receipts(bytes: Uint8Array): Fxm1Receipt[] {
  if (bytes.byteLength < 12) {
    throw new Error(`FXP1 envelope truncated (${bytes.byteLength} bytes)`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== FXP1_MAGIC) {
    throw new Error('Invalid FXP1 parallel envelope magic');
  }
  if (view.getUint32(4, true) !== FXM1_VERSION) {
    throw new Error('Unsupported FXP1 parallel envelope version');
  }
  const count = view.getUint32(8, true);
  const receipts: Fxm1Receipt[] = [];
  let offset = 12;
  for (let i = 0; i < count; i += 1) {
    if (offset + 4 > bytes.byteLength) {
      throw new Error('FXP1 receipt length truncated');
    }
    const len = view.getUint32(offset, true);
    offset += 4;
    if (offset + len > bytes.byteLength) {
      throw new Error('FXP1 receipt payload truncated');
    }
    receipts.push(decodeFxm1Receipt(bytes.subarray(offset, offset + len)));
    offset += len;
  }
  return receipts;
}

/** Create a WASM-backed `ModelingProtocolTransport` using `mk_protocol_invoke`. */
export function createWasmModelingProtocolTransport(
  wasmOverride?: ModelingKernelWasmExports,
): ModelingProtocolTransport {
  return {
    kind: 'wasm',
    invoke(method, payload = EMPTY_BYTES) {
      const wasm = wasmOverride ?? ensureModelingKernelWasm();
      if (!wasm) {
        throw new KernelError(
          'kernel-capability-unavailable',
          'wasm',
          'modeling kernel WASM is not initialized; call loadModelingKernel() first',
        );
      }
      const methodBytes = UTF8_ENC.encode(method);
      const total = methodBytes.byteLength + payload.byteLength;
      const base = wasm.mk_scratch_ensure(total);
      const mem = new Uint8Array(wasm.memory.buffer);
      mem.set(methodBytes, base);
      if (payload.byteLength > 0) {
        mem.set(payload, base + methodBytes.byteLength);
      }
      const rc = wasm.mk_protocol_invoke(
        base,
        methodBytes.byteLength,
        payload.byteLength > 0 ? base + methodBytes.byteLength : 0,
        payload.byteLength,
      );
      if (rc !== 0) {
        throw readKernelError(wasm);
      }
      const outPtr = wasm.mk_last_blob_ptr();
      const outLen = wasm.mk_last_blob_len();
      if (outLen === 0) return EMPTY_BYTES;
      return new Uint8Array(wasm.memory.buffer, outPtr, outLen).slice();
    },
  };
}

/** Create a zero-copy Native Extension SPI transport over `forgeax_ext_abi.h`. */
export function createNativeExtensionModelingProtocolTransport(
  registry: NativeExtensionRegistryLike,
  extensionName = MODELING_EXTENSION_NAME,
): ModelingProtocolTransport {
  return {
    kind: 'native-extension',
    invoke(method, payload = EMPTY_BYTES) {
      return registry.invoke(extensionName, method, payload);
    },
  };
}

/** High-level typed client speaking `FXM1` over either Native Extension SPI or WASM. */
export class ModelingProtocolClient {
  readonly transport: ModelingProtocolTransport;

  constructor(transport: ModelingProtocolTransport) {
    this.transport = transport;
  }

  info(): ModelingProtocolInfo {
    const raw = this.transport.invoke('info');
    return JSON.parse(UTF8_DEC.decode(raw)) as ModelingProtocolInfo;
  }

  createSession(): bigint {
    const raw = this.transport.invoke('session.create');
    return new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getBigUint64(0, true);
  }

  destroySession(handle: bigint): boolean {
    const buf = new Uint8Array(8);
    new DataView(buf.buffer).setBigUint64(0, handle, true);
    const raw = this.transport.invoke('session.destroy', buf);
    return new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(0, true) !== 0;
  }

  exec(batch: Fxm1BatchBuilder | Uint8Array): Fxm1Receipt {
    const payload = batch instanceof Fxm1BatchBuilder ? batch.finish() : batch;
    return decodeFxm1Receipt(this.transport.invoke('fxm1.exec', payload));
  }

  execParallel(batches: readonly (Fxm1BatchBuilder | Uint8Array)[]): Fxm1Receipt[] {
    const encoded = batches.map((b) => (b instanceof Fxm1BatchBuilder ? b.finish() : b));
    const envelope = encodeFxp1ParallelEnvelope(encoded);
    return decodeFxp1Receipts(this.transport.invoke('fxm1.exec_parallel', envelope));
  }

  reset(): void {
    this.transport.invoke('fxm1.reset');
  }

  generateProceduralPbrSurface(options: ProceduralPbrSurfaceOptions): ProceduralPbrSurfaceResult {
    const genMap: Record<ProceduralSurfaceGeneratorName, number> = {
      fbm: 0,
      brick: 1,
      wood: 2,
      worley: 3,
      brushed: 4,
    };
    const enc = new WireEncoder(112)
      .u32(options.width)
      .u32(options.height)
      .u8(genMap[options.generator ?? 'fbm'])
      .u32(options.seed ?? 1)
      .f64(options.scale ?? 8)
      .u32(options.octaves ?? 4)
      .vec3(options.baseRgb ?? [0.45, 0.45, 0.45])
      .vec3(options.accentRgb ?? [0.75, 0.75, 0.75])
      .f64(options.roughnessRange?.[0] ?? 0.35)
      .f64(options.roughnessRange?.[1] ?? 0.75)
      .f64(options.metallic ?? 0.0)
      .f64(options.normalStrength ?? 2.0);
    const receipt = decodeFxm1Receipt(this.transport.invoke('surface.generate_pbr', enc.finish()));
    const find = (kind: number): Uint8Array => {
      const hit = receipt.blobs.find((b) => b.kind === kind);
      if (!hit) throw new Error(`surface.generate_pbr receipt missing blob kind ${kind}`);
      return hit.bytes;
    };
    return {
      width: receipt.faceCount,
      height: receipt.vertexCount,
      albedoRgba8: find(FXM1_BLOB_RGBA8_ALBEDO),
      normalRgba8: find(FXM1_BLOB_RGBA8_NORMAL),
      roughnessRgba8: find(FXM1_BLOB_RGBA8_ROUGHNESS),
      metallicRgba8: find(FXM1_BLOB_RGBA8_METALLIC),
    };
  }
}

/**
 * Create a `ModelingProtocolClient` that prefers the Native Extension SPI (`"forgeax.modeling"`)
 * when mounted on `options.registry` or auto-detected via `globalThis.__forgeaxNative`, falling
 * back seamlessly to WASM otherwise.
 */
export function createModelingProtocolClient(options?: {
  readonly registry?: NativeExtensionRegistryLike;
  readonly extensionName?: string;
  readonly wasm?: ModelingKernelWasmExports;
}): ModelingProtocolClient {
  const extName = options?.extensionName ?? MODELING_EXTENSION_NAME;
  const registry = options?.registry ?? getNativeModelingExtensionRegistry();
  if (registry?.has(extName)) {
    return new ModelingProtocolClient(
      createNativeExtensionModelingProtocolTransport(registry, extName),
    );
  }
  return new ModelingProtocolClient(createWasmModelingProtocolTransport(options?.wasm));
}

/** Prepend a little-endian `u32` opcode/header to a binary payload. */
export function prependU32(value: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + payload.byteLength);
  new DataView(out.buffer).setUint32(0, value >>> 0, true);
  if (payload.byteLength > 0) out.set(payload, 4);
  return out;
}

/** Prepend a little-endian `u64` arena handle to a binary payload. */
export function prependU64(handle: bigint, payload: Uint8Array = EMPTY_BYTES): Uint8Array {
  const out = new Uint8Array(8 + payload.byteLength);
  new DataView(out.buffer).setBigUint64(0, handle, true);
  if (payload.byteLength > 0) out.set(payload, 8);
  return out;
}

/**
 * Invoke a unified `rpc.*` domain method and return its raw response bytes without
 * stripping a status byte (for scalar/handle/raw-blob RPC methods).
 */
export function invokeModelingRpcRaw(
  method: `rpc.${string}`,
  payload: Uint8Array = EMPTY_BYTES,
  wasmOverride?: ModelingKernelWasmExports,
): KernelResult<Uint8Array> {
  try {
    const transport =
      wasmOverride !== undefined
        ? createWasmModelingProtocolTransport(wasmOverride)
        : createModelingProtocolClient().transport;
    return ok(transport.invoke(method, payload));
  } catch (cause) {
    if (cause instanceof KernelError) return err(cause);
    return err(new KernelError('kernel-internal', method, String(cause)));
  }
}

/**
 * Invoke a unified `rpc.*` domain method over either the mounted `"forgeax.modeling"` Native
 * Extension SPI or the WASM `mk_protocol_invoke` bridge, unpacking `[status: u8, ...payload]`.
 */
export function invokeModelingRpc(
  method: `rpc.${string}`,
  payload: Uint8Array = EMPTY_BYTES,
  wasmOverride?: ModelingKernelWasmExports,
): KernelResult<{ readonly status: number; readonly bytes: Uint8Array }> {
  try {
    const transport =
      wasmOverride !== undefined
        ? createWasmModelingProtocolTransport(wasmOverride)
        : createModelingProtocolClient().transport;
    const raw = transport.invoke(method, payload);
    if (raw.byteLength < 1) {
      return err(
        new KernelError('kernel-internal', method, 'protocol RPC returned empty status envelope'),
      );
    }
    return ok({ status: raw[0] ?? 0, bytes: raw.slice(1) });
  } catch (cause) {
    if (cause instanceof KernelError) return err(cause);
    return err(new KernelError('kernel-internal', method, String(cause)));
  }
}

function f32Section(bytes: Uint8Array, offset: number, byteLen: number): Float32Array {
  const slice = bytes.subarray(offset, offset + byteLen);
  if ((slice.byteOffset & 3) === 0) {
    return new Float32Array(slice.buffer, slice.byteOffset, byteLen >> 2);
  }
  const copy = slice.slice();
  return new Float32Array(copy.buffer, 0, byteLen >> 2);
}

/** Decode an `FMEX` binary export packet into ready-to-upload typed render mesh arrays. */
export function decodeFmexRenderMesh(bytes: Uint8Array): DecodedFmexRenderMesh {
  if (bytes.byteLength < 32) {
    throw new Error(`FMEX packet truncated (${bytes.byteLength} bytes)`);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== 0x5845_4d46) {
    throw new Error('Invalid FMEX magic header');
  }
  const vertexCount = dv.getUint32(8, true);
  const indexCount = dv.getUint32(12, true);
  const flags = dv.getUint32(16, true);
  const sectionCount = dv.getUint32(20, true);
  const vertexStride = dv.getUint32(24, true);
  const useU16Indices = (flags & 1) !== 0;

  let positions: Float32Array = new Float32Array(0);
  let normals: Float32Array = new Float32Array(0);
  let tangents: Float32Array = new Float32Array(0);
  let indices: Uint16Array | Uint32Array = useU16Indices ? new Uint16Array(0) : new Uint32Array(0);
  let aabb: Float32Array = new Float32Array(6);
  let uv0: Float32Array | undefined;
  let color: Float32Array | undefined;
  let interleaved: Uint8Array | undefined;
  let reportJson = '{}';

  for (let i = 0; i < sectionCount; i += 1) {
    const dirOff = 32 + i * 16;
    const kind = dv.getUint32(dirOff, true);
    const secOff = dv.getUint32(dirOff + 4, true);
    const secLen = dv.getUint32(dirOff + 8, true);
    if (kind === 1) reportJson = UTF8_DEC.decode(bytes.subarray(secOff, secOff + secLen));
    else if (kind === 2) positions = f32Section(bytes, secOff, secLen);
    else if (kind === 3) normals = f32Section(bytes, secOff, secLen);
    else if (kind === 4) tangents = f32Section(bytes, secOff, secLen);
    else if (kind === 5) {
      const slice = bytes.subarray(secOff, secOff + secLen);
      const aligned = (slice.byteOffset & 3) === 0 ? slice : slice.slice();
      indices = useU16Indices
        ? new Uint16Array(aligned.buffer, aligned.byteOffset, secLen >> 1)
        : new Uint32Array(aligned.buffer, aligned.byteOffset, secLen >> 2);
    } else if (kind === 6) interleaved = bytes.subarray(secOff, secOff + secLen);
    else if (kind === 7) aabb = f32Section(bytes, secOff, secLen);
    else if (kind === 10) uv0 = f32Section(bytes, secOff, secLen);
    else if (kind === 18) color = f32Section(bytes, secOff, secLen);
  }

  return {
    vertexCount,
    indexCount,
    vertexStride,
    useU16Indices,
    positions,
    normals,
    tangents,
    indices,
    ...(uv0 !== undefined ? { uv0 } : {}),
    ...(color !== undefined ? { color } : {}),
    ...(interleaved !== undefined ? { interleaved } : {}),
    aabb,
    reportJson,
  };
}
