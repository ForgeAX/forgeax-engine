import {
  ensureModelingKernelWasm,
  getModelingKernelWasm,
  type ModelingKernelWasmExports,
} from '@forgeax/modeling-kernel-wasm';
import type { RustEditMesh } from './edit-mesh';
import { err, KernelError, type KernelResult, ok, readKernelError } from './result';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const FMEX_MAGIC = 0x5845_4d46; // "FMEX" LE
const FMEX_VERSION = 1;

const SEC_REPORT_JSON = 1;
const SEC_POSITION = 2;
const SEC_NORMAL = 3;
const SEC_TANGENT = 4;
const SEC_INDICES = 5;
const SEC_INTERLEAVED = 6;
const SEC_AABB = 7;
const SEC_UV0 = 10;
const SEC_COLOR = 18;
const SEC_VERTEX_CORNER = 20;
const SEC_TRIANGLE_FACE = 21;
const SEC_TRIANGLE_EDGE = 22;
const SEC_FACE_MATERIAL = 23;
const SEC_FACE_LABEL = 24;
const SEC_FACE_ROLE = 25;
const SEC_FACE_FLAGS = 26;
const SEC_FACE_TAGS = 27;
const SEC_EDGE_FLAGS = 28;

function align8(n: number): number {
  return ((n + 7) & ~7) >>> 0;
}

function requireBundledWasm(): KernelResult<ModelingKernelWasmExports> {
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

function readLastBlobBytes(wasm: ModelingKernelWasmExports): Uint8Array {
  const len = wasm.mk_last_blob_len();
  const ptr = wasm.mk_last_blob_ptr();
  return new Uint8Array(wasm.memory.buffer, ptr, len).slice();
}

function readLastBlobText(wasm: ModelingKernelWasmExports): string {
  return textDecoder.decode(readLastBlobBytes(wasm));
}

function stageBytes(wasm: ModelingKernelWasmExports, bytes: Uint8Array): number {
  if (bytes.byteLength === 0) return 0;
  const ptr = align8(wasm.mk_scratch_ensure(bytes.byteLength + 8));
  new Uint8Array(wasm.memory.buffer, ptr, bytes.byteLength).set(bytes);
  return ptr;
}

export interface RustFxemNames {
  readonly tags: readonly string[];
  readonly labels: readonly string[];
  readonly roles: readonly string[];
  readonly materials: readonly string[];
  readonly tagWords: number;
}

export interface RustStructuredErrorPayload {
  readonly code: string;
  readonly message: string;
  readonly detail: Record<string, unknown>;
  readonly hint: string | null;
}

export type RustFxemDecodeOutcome =
  | { readonly ok: true; readonly names: RustFxemNames }
  | { readonly ok: false; readonly error: RustStructuredErrorPayload };

export type RustJsonQueryOutcome =
  | { readonly ok: true; readonly json: string }
  | { readonly ok: false; readonly errorText: string };

export interface RustExportPacket {
  readonly vertexCount: number;
  readonly indexCount: number;
  readonly useU16: boolean;
  readonly vertexStride: number;
  readonly reportJson: string;
  readonly position: Float32Array;
  readonly normal: Float32Array;
  readonly tangent: Float32Array;
  readonly indices: Uint16Array | Uint32Array;
  readonly interleaved?: Uint8Array;
  readonly aabb: Float32Array;
  readonly uvs: Readonly<Record<string, Float32Array>>;
  readonly color?: Float32Array;
  readonly vertexCorner: Int32Array;
  readonly triangleFace: Int32Array;
  readonly triangleEdge: Int32Array;
  readonly fMaterial: Int32Array;
  readonly fLabel: Int32Array;
  readonly fRole: Int32Array;
  readonly fFlags: Uint8Array;
  readonly fTags: Uint32Array;
  readonly eFlags: Uint8Array;
}

export type RustMeshExportOutcome =
  | { readonly ok: true; readonly packet: RustExportPacket }
  | { readonly ok: false; readonly error: RustStructuredErrorPayload };

export interface RustMeshExportWithSurfaceOptions {
  /** Optional raw FXEM snapshot bytes for `normals.mode === 'transfer'`. */
  readonly transferFrom?: Uint8Array;
  /** Optional live Rust transfer source mesh handle (bypasses FXEM decode). */
  readonly transferMesh?: RustEditMesh;
  /** Optional separate JSON array of recorded NURBS patches for `normals.mode === 'surface'`. */
  readonly surfacesJson?: string;
}

export type RustEdgeKindsOutcome =
  | { readonly ok: true; readonly kinds: Uint8Array }
  | { readonly ok: false; readonly error: RustStructuredErrorPayload };

type QueryExportExtendedWasm = ModelingKernelWasmExports & {
  mk_mesh_export_with_surface?: (
    handle: bigint,
    optionsJsonPtr: number,
    optionsJsonLen: number,
    transferPtr: number,
    transferLen: number,
    transferMeshHandle: bigint,
    surfacesJsonPtr: number,
    surfacesJsonLen: number,
  ) => number;
  mk_mesh_edge_kinds?: (handle: bigint, normalsJsonPtr: number, normalsJsonLen: number) => number;
};

/** Encode a live Rust EditMesh handle directly into FXEM v1 binary bytes. */
export function rustMeshEncodeFxem(
  mesh: RustEditMesh,
  names?: RustFxemNames,
): KernelResult<Uint8Array> {
  const loaded = requireBundledWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const namesBytes =
    names === undefined ? new Uint8Array(0) : textEncoder.encode(JSON.stringify(names));
  const ptr = stageBytes(wasm, namesBytes);
  const status = wasm.mk_mesh_encode_fxem(mesh.rawHandle, ptr, namesBytes.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  return ok(readLastBlobBytes(wasm));
}

/** Decode FXEM v1 binary bytes directly into an existing Rust EditMesh handle. */
export function rustMeshDecodeFxem(
  target: RustEditMesh,
  bytes: Uint8Array,
): KernelResult<RustFxemDecodeOutcome> {
  const loaded = requireBundledWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const ptr = stageBytes(wasm, bytes);
  const status = wasm.mk_mesh_decode_fxem(target.rawHandle, ptr, bytes.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  const text = readLastBlobText(wasm);
  if (status === 1) {
    return ok({ ok: false, error: JSON.parse(text) as RustStructuredErrorPayload });
  }
  return ok({ ok: true, names: JSON.parse(text) as RustFxemNames });
}

/** Compute full `meshQuality` report directly on a Rust EditMesh handle. */
export function rustMeshQualityReport(
  mesh: RustEditMesh,
  faces: readonly number[] | undefined,
  limitsJson: string,
): KernelResult<RustJsonQueryOutcome> {
  const loaded = requireBundledWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const limitsBytes = limitsJson.length === 0 ? new Uint8Array(0) : textEncoder.encode(limitsJson);
  const useAll = faces === undefined ? 1 : 0;
  const faceCount = faces?.length ?? 0;
  const faceBytes = faceCount * 4;
  const totalBytes = align8(faceBytes) + limitsBytes.byteLength + 16;
  const base = align8(wasm.mk_scratch_ensure(totalBytes));
  let facesPtr = 0;
  if (faces !== undefined && faceCount > 0) {
    facesPtr = base;
    const view = new Uint32Array(wasm.memory.buffer, facesPtr, faceCount);
    for (let i = 0; i < faceCount; i++) view[i] = faces[i] ?? 0;
  }
  let limitsPtr = 0;
  if (limitsBytes.byteLength > 0) {
    limitsPtr = base + align8(faceBytes);
    new Uint8Array(wasm.memory.buffer, limitsPtr, limitsBytes.byteLength).set(limitsBytes);
  }
  const status = wasm.mk_mesh_quality_report(
    mesh.rawHandle,
    facesPtr,
    faceCount,
    useAll,
    limitsPtr,
    limitsBytes.byteLength,
  );
  if (status < 0) return err(readKernelError(wasm));
  const text = readLastBlobText(wasm);
  return status === 0 ? ok({ ok: true, json: text }) : ok({ ok: false, errorText: text });
}

/** Run core `validateMesh` checks directly on a Rust EditMesh handle. */
export function rustMeshValidateCore(
  mesh: RustEditMesh,
  optionsJson: string,
): KernelResult<RustJsonQueryOutcome> {
  const loaded = requireBundledWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const optBytes = optionsJson.length === 0 ? new Uint8Array(0) : textEncoder.encode(optionsJson);
  const ptr = stageBytes(wasm, optBytes);
  const status = wasm.mk_mesh_validate_core(mesh.rawHandle, ptr, optBytes.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  const text = readLastBlobText(wasm);
  return status === 0 ? ok({ ok: true, json: text }) : ok({ ok: false, errorText: text });
}

/** Run `auditVisibility` directly on a Rust EditMesh handle. */
export function rustMeshAuditVisibility(
  mesh: RustEditMesh,
  optionsJson: string,
): KernelResult<RustJsonQueryOutcome> {
  const loaded = requireBundledWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const optBytes = optionsJson.length === 0 ? new Uint8Array(0) : textEncoder.encode(optionsJson);
  const ptr = stageBytes(wasm, optBytes);
  const status = wasm.mk_mesh_audit_visibility(mesh.rawHandle, ptr, optBytes.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  const text = readLastBlobText(wasm);
  return status === 0 ? ok({ ok: true, json: text }) : ok({ ok: false, errorText: text });
}

/** Run `seamVisibility` directly on a Rust EditMesh handle. */
export function rustMeshSeamVisibility(
  mesh: RustEditMesh,
  optionsJson: string,
): KernelResult<RustJsonQueryOutcome> {
  const loaded = requireBundledWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const optBytes = optionsJson.length === 0 ? new Uint8Array(0) : textEncoder.encode(optionsJson);
  const ptr = stageBytes(wasm, optBytes);
  const status = wasm.mk_mesh_seam_visibility(mesh.rawHandle, ptr, optBytes.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  const text = readLastBlobText(wasm);
  return status === 0 ? ok({ ok: true, json: text }) : ok({ ok: false, errorText: text });
}

interface MutableExportPacket {
  reportJson: string;
  position: Float32Array;
  normal: Float32Array;
  tangent: Float32Array;
  indices: Uint16Array | Uint32Array;
  interleaved?: Uint8Array;
  aabb: Float32Array;
  uvs: Record<string, Float32Array>;
  color?: Float32Array;
  vertexCorner: Int32Array;
  triangleFace: Int32Array;
  triangleEdge: Int32Array;
  fMaterial: Int32Array;
  fLabel: Int32Array;
  fRole: Int32Array;
  fFlags: Uint8Array;
  fTags: Uint32Array;
  eFlags: Uint8Array;
}

type SectionReader = (
  out: MutableExportPacket,
  raw: Uint8Array,
  off: number,
  byteLen: number,
  elemCount: number,
  useU16: boolean,
) => void;

const sliceF32 = (raw: Uint8Array, off: number, count: number) =>
  new Float32Array(raw.buffer, raw.byteOffset + off, count).slice();
const sliceI32 = (raw: Uint8Array, off: number, count: number) =>
  new Int32Array(raw.buffer, raw.byteOffset + off, count).slice();
const sliceU32 = (raw: Uint8Array, off: number, count: number) =>
  new Uint32Array(raw.buffer, raw.byteOffset + off, count).slice();
const sliceU16 = (raw: Uint8Array, off: number, count: number) =>
  new Uint16Array(raw.buffer, raw.byteOffset + off, count).slice();

const SECTION_READERS: Readonly<Record<number, SectionReader>> = {
  [SEC_REPORT_JSON]: (out, raw, off, len) => {
    out.reportJson = textDecoder.decode(raw.subarray(off, off + len));
  },
  [SEC_POSITION]: (out, raw, off, _l, n) => {
    out.position = sliceF32(raw, off, n);
  },
  [SEC_NORMAL]: (out, raw, off, _l, n) => {
    out.normal = sliceF32(raw, off, n);
  },
  [SEC_TANGENT]: (out, raw, off, _l, n) => {
    out.tangent = sliceF32(raw, off, n);
  },
  [SEC_INDICES]: (out, raw, off, _l, n, useU16) => {
    out.indices = useU16 ? sliceU16(raw, off, n) : sliceU32(raw, off, n);
  },
  [SEC_INTERLEAVED]: (out, raw, off, len) => {
    out.interleaved = raw.slice(off, off + len);
  },
  [SEC_AABB]: (out, raw, off, _l, n) => {
    out.aabb = sliceF32(raw, off, n);
  },
  [SEC_COLOR]: (out, raw, off, _l, n) => {
    out.color = sliceF32(raw, off, n);
  },
  [SEC_VERTEX_CORNER]: (out, raw, off, _l, n) => {
    out.vertexCorner = sliceI32(raw, off, n);
  },
  [SEC_TRIANGLE_FACE]: (out, raw, off, _l, n) => {
    out.triangleFace = sliceI32(raw, off, n);
  },
  [SEC_TRIANGLE_EDGE]: (out, raw, off, _l, n) => {
    out.triangleEdge = sliceI32(raw, off, n);
  },
  [SEC_FACE_MATERIAL]: (out, raw, off, _l, n) => {
    out.fMaterial = sliceI32(raw, off, n);
  },
  [SEC_FACE_LABEL]: (out, raw, off, _l, n) => {
    out.fLabel = sliceI32(raw, off, n);
  },
  [SEC_FACE_ROLE]: (out, raw, off, _l, n) => {
    out.fRole = sliceI32(raw, off, n);
  },
  [SEC_FACE_FLAGS]: (out, raw, off, len) => {
    out.fFlags = raw.slice(off, off + len);
  },
  [SEC_FACE_TAGS]: (out, raw, off, _l, n) => {
    out.fTags = sliceU32(raw, off, n);
  },
  [SEC_EDGE_FLAGS]: (out, raw, off, len) => {
    out.eFlags = raw.slice(off, off + len);
  },
};

function decodeExportPacket(raw: Uint8Array): KernelResult<RustExportPacket> {
  if (raw.byteLength < 32) {
    return err(new KernelError('kernel-invalid-value', 'packet', 'truncated FMEX header'));
  }
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  if (dv.getUint32(0, true) !== FMEX_MAGIC || dv.getUint32(4, true) !== FMEX_VERSION) {
    return err(new KernelError('kernel-invalid-value', 'packet', 'invalid FMEX magic or version'));
  }
  const vertexCount = dv.getUint32(8, true);
  const indexCount = dv.getUint32(12, true);
  const useU16 = (dv.getUint32(16, true) & 1) !== 0;
  const sectionCount = dv.getUint32(20, true);
  const vertexStride = dv.getUint32(24, true);

  const out: MutableExportPacket = {
    reportJson: '{}',
    position: new Float32Array(0),
    normal: new Float32Array(0),
    tangent: new Float32Array(0),
    indices: useU16 ? new Uint16Array(0) : new Uint32Array(0),
    aabb: new Float32Array(6),
    uvs: {},
    vertexCorner: new Int32Array(0),
    triangleFace: new Int32Array(0),
    triangleEdge: new Int32Array(0),
    fMaterial: new Int32Array(0),
    fLabel: new Int32Array(0),
    fRole: new Int32Array(0),
    fFlags: new Uint8Array(0),
    fTags: new Uint32Array(0),
    eFlags: new Uint8Array(0),
  };

  for (let i = 0; i < sectionCount; i++) {
    const dir = 32 + i * 16;
    const kind = dv.getUint32(dir, true);
    const off = dv.getUint32(dir + 4, true);
    const byteLen = dv.getUint32(dir + 8, true);
    const elemCount = dv.getUint32(dir + 12, true);
    if (kind >= SEC_UV0 && kind < SEC_UV0 + 8) {
      out.uvs[`uv${kind - SEC_UV0}`] = sliceF32(raw, off, elemCount);
    } else {
      SECTION_READERS[kind]?.(out, raw, off, byteLen, elemCount, useU16);
    }
  }

  return ok({
    vertexCount,
    indexCount,
    useU16,
    vertexStride,
    ...out,
  });
}

/** Run full `exportMesh` (`toMesh` / `finish`) directly on a Rust EditMesh handle. */
export function rustMeshExport(
  mesh: RustEditMesh,
  optionsJson: string,
  transferFrom?: Uint8Array,
): KernelResult<RustMeshExportOutcome> {
  const loaded = requireBundledWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const optBytes = optionsJson.length === 0 ? new Uint8Array(0) : textEncoder.encode(optionsJson);
  const transferLen = transferFrom?.byteLength ?? 0;
  const totalBytes = align8(optBytes.byteLength) + transferLen + 16;
  const base = align8(wasm.mk_scratch_ensure(totalBytes));
  let optPtr = 0;
  if (optBytes.byteLength > 0) {
    optPtr = base;
    new Uint8Array(wasm.memory.buffer, optPtr, optBytes.byteLength).set(optBytes);
  }
  let transferPtr = 0;
  if (transferFrom !== undefined && transferLen > 0) {
    transferPtr = base + align8(optBytes.byteLength);
    new Uint8Array(wasm.memory.buffer, transferPtr, transferLen).set(transferFrom);
  }
  const status = wasm.mk_mesh_export(
    mesh.rawHandle,
    optPtr,
    optBytes.byteLength,
    transferPtr,
    transferLen,
  );
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) {
    return ok({
      ok: false,
      error: JSON.parse(readLastBlobText(wasm)) as RustStructuredErrorPayload,
    });
  }
  const packet = decodeExportPacket(readLastBlobBytes(wasm));
  if (!packet.ok) return packet;
  return ok({ ok: true, packet: packet.value });
}

function encodeOptionalText(text: string | undefined): Uint8Array {
  return text === undefined || text.length === 0 ? new Uint8Array(0) : textEncoder.encode(text);
}

/**
 * Run full `exportMesh` (`toMesh` / `finish`) with optional live transfer source mesh handle
 * and/or separate recorded NURBS patches JSON (`surfacesJson`).
 */
export function rustMeshExportWithSurface(
  mesh: RustEditMesh,
  optionsJson: string,
  extra?: RustMeshExportWithSurfaceOptions,
): KernelResult<RustMeshExportOutcome> {
  const loaded = requireBundledWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value as QueryExportExtendedWasm;
  const fnExport = wasm.mk_mesh_export_with_surface;
  if (typeof fnExport !== 'function') {
    return err(
      new KernelError(
        'kernel-capability-unavailable',
        'mk_mesh_export_with_surface',
        'bundled WASM does not export mk_mesh_export_with_surface; rebuild WASM first',
      ),
    );
  }
  const optBytes = encodeOptionalText(optionsJson);
  const transferFrom = extra?.transferFrom;
  const transferLen = transferFrom?.byteLength ?? 0;
  const surfacesBytes = encodeOptionalText(extra?.surfacesJson);
  const totalBytes =
    align8(optBytes.byteLength) + align8(transferLen) + surfacesBytes.byteLength + 24;
  const base = align8(wasm.mk_scratch_ensure(totalBytes));
  let cursor = base;
  let optPtr = 0;
  if (optBytes.byteLength > 0) {
    optPtr = cursor;
    new Uint8Array(wasm.memory.buffer, optPtr, optBytes.byteLength).set(optBytes);
    cursor += align8(optBytes.byteLength);
  }
  let transferPtr = 0;
  if (transferFrom !== undefined && transferLen > 0) {
    transferPtr = cursor;
    new Uint8Array(wasm.memory.buffer, transferPtr, transferLen).set(transferFrom);
    cursor += align8(transferLen);
  }
  let surfacesPtr = 0;
  if (surfacesBytes.byteLength > 0) {
    surfacesPtr = cursor;
    new Uint8Array(wasm.memory.buffer, surfacesPtr, surfacesBytes.byteLength).set(surfacesBytes);
  }
  const transferHandle = extra?.transferMesh === undefined ? 0n : extra.transferMesh.rawHandle;
  const status = fnExport(
    mesh.rawHandle,
    optPtr,
    optBytes.byteLength,
    transferPtr,
    transferLen,
    transferHandle,
    surfacesPtr,
    surfacesBytes.byteLength,
  );
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) {
    return ok({
      ok: false,
      error: JSON.parse(readLastBlobText(wasm)) as RustStructuredErrorPayload,
    });
  }
  const packet = decodeExportPacket(readLastBlobBytes(wasm));
  if (!packet.ok) return packet;
  return ok({ ok: true, packet: packet.value });
}

/** Compute derived per-edge `EDGE_KIND` bitmask bytes (`edgeKinds` from `finish.ts`). */
export function rustMeshEdgeKinds(
  mesh: RustEditMesh,
  normalsJson: string,
): KernelResult<RustEdgeKindsOutcome> {
  const loaded = requireBundledWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value as QueryExportExtendedWasm;
  const fnEdgeKinds = wasm.mk_mesh_edge_kinds;
  if (typeof fnEdgeKinds !== 'function') {
    return err(
      new KernelError(
        'kernel-capability-unavailable',
        'mk_mesh_edge_kinds',
        'bundled WASM does not export mk_mesh_edge_kinds; rebuild WASM first',
      ),
    );
  }
  const normalsBytes = encodeOptionalText(normalsJson);
  const ptr = stageBytes(wasm, normalsBytes);
  const status = fnEdgeKinds(mesh.rawHandle, ptr, normalsBytes.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) {
    return ok({
      ok: false,
      error: JSON.parse(readLastBlobText(wasm)) as RustStructuredErrorPayload,
    });
  }
  return ok({ ok: true, kinds: readLastBlobBytes(wasm) });
}
