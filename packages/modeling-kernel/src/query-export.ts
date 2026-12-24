import type { RustEditMesh } from './edit-mesh';
import { BinReader, textDecoder, textEncoder } from './ffi-codec';
import { invokeModelingRpc, invokeModelingRpcRaw, prependU64, WireEncoder } from './protocol';
import { err, KernelError, type KernelResult, ok } from './result';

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
const SEC_VERTEX_DOMAIN = 29;
const SEC_CORNER_DOMAIN = 30;

export interface RustFxemNames {
  readonly tags: readonly string[];
  readonly labels: readonly string[];
  readonly roles: readonly string[];
  readonly materials: readonly string[];
  readonly tagWords: number;
  readonly patchCount?: number;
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
  readonly vertexDomain?: Float32Array;
  cornerDomain?: Float32Array;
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

/** Encode a live Rust EditMesh handle directly into FXEM v1 binary bytes. */
export function rustMeshEncodeFxem(
  mesh: RustEditMesh,
  names?: RustFxemNames,
): KernelResult<Uint8Array> {
  const namesBytes =
    names === undefined ? new Uint8Array(0) : textEncoder.encode(JSON.stringify(names));
  return invokeModelingRpcRaw(
    'rpc.query.encode_fxem',
    prependU64(mesh.rawHandle, namesBytes),
    mesh.wasm,
  );
}

/** Decode FXEM v1 binary bytes directly into an existing Rust EditMesh handle. */
export function rustMeshDecodeFxem(
  target: RustEditMesh,
  bytes: Uint8Array,
): KernelResult<RustFxemDecodeOutcome> {
  const res = invokeModelingRpc(
    'rpc.query.decode_fxem',
    prependU64(target.rawHandle, bytes),
    target.wasm,
  );
  if (!res.ok) return res;
  const text = textDecoder.decode(res.value.bytes);
  if (res.value.status === 1) {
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
  const limitsBytes = limitsJson.length === 0 ? new Uint8Array(0) : textEncoder.encode(limitsJson);
  const useAll = faces === undefined ? 1 : 0;
  const faceCount = faces?.length ?? 0;
  const enc = new WireEncoder(13 + faceCount * 4 + limitsBytes.byteLength)
    .u64(mesh.rawHandle)
    .u8(useAll)
    .u32(faceCount);
  if (faces !== undefined) {
    for (let i = 0; i < faceCount; i++) enc.u32((faces[i] ?? 0) >>> 0);
  }
  enc.bytes(limitsBytes);
  const res = invokeModelingRpc('rpc.query.quality_report', enc.finish(), mesh.wasm);
  if (!res.ok) return res;
  const text = textDecoder.decode(res.value.bytes);
  return res.value.status === 0 ? ok({ ok: true, json: text }) : ok({ ok: false, errorText: text });
}

/** Run core `validateMesh` checks directly on a Rust EditMesh handle. */
export function rustMeshValidateCore(
  mesh: RustEditMesh,
  optionsJson: string,
): KernelResult<RustJsonQueryOutcome> {
  const optBytes = optionsJson.length === 0 ? new Uint8Array(0) : textEncoder.encode(optionsJson);
  const res = invokeModelingRpc(
    'rpc.query.validate_core',
    prependU64(mesh.rawHandle, optBytes),
    mesh.wasm,
  );
  if (!res.ok) return res;
  const text = textDecoder.decode(res.value.bytes);
  return res.value.status === 0 ? ok({ ok: true, json: text }) : ok({ ok: false, errorText: text });
}

/** Run `auditVisibility` directly on a Rust EditMesh handle. */
export function rustMeshAuditVisibility(
  mesh: RustEditMesh,
  optionsJson: string,
): KernelResult<RustJsonQueryOutcome> {
  const optBytes = optionsJson.length === 0 ? new Uint8Array(0) : textEncoder.encode(optionsJson);
  const res = invokeModelingRpc(
    'rpc.query.audit_visibility',
    prependU64(mesh.rawHandle, optBytes),
    mesh.wasm,
  );
  if (!res.ok) return res;
  const text = textDecoder.decode(res.value.bytes);
  return res.value.status === 0 ? ok({ ok: true, json: text }) : ok({ ok: false, errorText: text });
}

/** Run `seamVisibility` directly on a Rust EditMesh handle. */
export function rustMeshSeamVisibility(
  mesh: RustEditMesh,
  optionsJson: string,
): KernelResult<RustJsonQueryOutcome> {
  const optBytes = optionsJson.length === 0 ? new Uint8Array(0) : textEncoder.encode(optionsJson);
  const res = invokeModelingRpc(
    'rpc.query.seam_visibility',
    prependU64(mesh.rawHandle, optBytes),
    mesh.wasm,
  );
  if (!res.ok) return res;
  const text = textDecoder.decode(res.value.bytes);
  return res.value.status === 0 ? ok({ ok: true, json: text }) : ok({ ok: false, errorText: text });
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
  vertexDomain?: Float32Array;
  cornerDomain?: Float32Array;
}

type SectionReader = (
  out: MutableExportPacket,
  raw: Uint8Array,
  off: number,
  byteLen: number,
  elemCount: number,
  useU16: boolean,
) => void;

const sliceF32 = (raw: Uint8Array, off: number, count: number) => {
  const copy = raw.slice(off, off + count * 4);
  return new Float32Array(copy.buffer, 0, count);
};
const sliceI32 = (raw: Uint8Array, off: number, count: number) => {
  const copy = raw.slice(off, off + count * 4);
  return new Int32Array(copy.buffer, 0, count);
};
const sliceU32 = (raw: Uint8Array, off: number, count: number) => {
  const copy = raw.slice(off, off + count * 4);
  return new Uint32Array(copy.buffer, 0, count);
};
const sliceU16 = (raw: Uint8Array, off: number, count: number) => {
  const copy = raw.slice(off, off + count * 2);
  return new Uint16Array(copy.buffer, 0, count);
};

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
  [SEC_VERTEX_DOMAIN]: (out, raw, off, _l, n) => {
    out.vertexDomain = sliceF32(raw, off, n);
  },
  [SEC_CORNER_DOMAIN]: (out, raw, off, _l, n) => {
    out.cornerDomain = sliceF32(raw, off, n);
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
  const optBytes = optionsJson.length === 0 ? new Uint8Array(0) : textEncoder.encode(optionsJson);
  const hasTransfer = transferFrom !== undefined && transferFrom.byteLength > 0;
  const enc = new WireEncoder(16 + optBytes.byteLength + (transferFrom?.byteLength ?? 0))
    .u64(mesh.rawHandle)
    .blob(optBytes)
    .u8(hasTransfer ? 1 : 0);
  if (hasTransfer) enc.bytes(transferFrom);
  const res = invokeModelingRpc('rpc.query.export', enc.finish(), mesh.wasm);
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({
      ok: false,
      error: JSON.parse(textDecoder.decode(res.value.bytes)) as RustStructuredErrorPayload,
    });
  }
  const packet = decodeExportPacket(res.value.bytes);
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
  const optBytes = encodeOptionalText(optionsJson);
  const transferFrom = extra?.transferFrom;
  const hasTransfer = transferFrom !== undefined && transferFrom.byteLength > 0;
  const surfacesBytes = encodeOptionalText(extra?.surfacesJson);
  const hasSurfaces = surfacesBytes.byteLength > 0;
  const transferHandle = extra?.transferMesh === undefined ? 0n : extra.transferMesh.rawHandle;
  const enc = new WireEncoder(
    32 + optBytes.byteLength + (transferFrom?.byteLength ?? 0) + surfacesBytes.byteLength,
  )
    .u64(mesh.rawHandle)
    .u64(transferHandle)
    .blob(optBytes)
    .u8(hasTransfer ? 1 : 0);
  if (hasTransfer) enc.blob(transferFrom);
  enc.u8(hasSurfaces ? 1 : 0);
  if (hasSurfaces) enc.blob(surfacesBytes);

  const res = invokeModelingRpc('rpc.query.export_with_surface', enc.finish(), mesh.wasm);
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({
      ok: false,
      error: JSON.parse(textDecoder.decode(res.value.bytes)) as RustStructuredErrorPayload,
    });
  }
  const packet = decodeExportPacket(res.value.bytes);
  if (!packet.ok) return packet;
  return ok({ ok: true, packet: packet.value });
}

/** Compute derived per-edge `EDGE_KIND` bitmask bytes (`edgeKinds` from `finish.ts`). */
export function rustMeshEdgeKinds(
  mesh: RustEditMesh,
  normalsJson: string,
): KernelResult<RustEdgeKindsOutcome> {
  const normalsBytes = encodeOptionalText(normalsJson);
  const res = invokeModelingRpc(
    'rpc.query.edge_kinds',
    prependU64(mesh.rawHandle, normalsBytes),
    mesh.wasm,
  );
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({
      ok: false,
      error: JSON.parse(textDecoder.decode(res.value.bytes)) as RustStructuredErrorPayload,
    });
  }
  return ok({ ok: true, kinds: res.value.bytes });
}

/**
 * Compute exact wall thickness `(face -> distance)` within `(minimum, maxWidth]`
 * on a live `RustEditMesh`.
 */
export function rustMeshFaceThickness(
  mesh: RustEditMesh,
  maxWidth: number,
  minimum = 1e-12,
): KernelResult<Map<number, number>> {
  const req = new WireEncoder(24).u64(mesh.rawHandle).f64(maxWidth).f64(minimum).finish();
  const res = invokeModelingRpcRaw('rpc.query.face_thickness', req, mesh.wasm);
  if (!res.ok) return res;
  const reader = new BinReader(res.value);
  const count = reader.u32();
  reader.skip(4);
  const out = new Map<number, number>();
  for (let i = 0; i < count; i++) {
    const face = reader.i32();
    reader.skip(4);
    out.set(face, reader.f64());
  }
  return ok(out);
}

/**
 * Compute exact 2D UV triangle interior overlap pairs `[loFace, hiFace]`
 * on a live `RustEditMesh`.
 */
export function rustMeshUvOverlapPairs(
  mesh: RustEditMesh,
  faces: readonly number[] | undefined,
  channelId: number,
): KernelResult<[number, number][]> {
  const useAll = faces === undefined ? 1 : 0;
  const faceCount = faces?.length ?? 0;
  const enc = new WireEncoder(14 + faceCount * 4)
    .u64(mesh.rawHandle)
    .u8(useAll)
    .u8(channelId & 0xff)
    .u32(faceCount);
  if (faces !== undefined) {
    for (let i = 0; i < faceCount; i++) enc.i32((faces[i] ?? 0) | 0);
  }
  const res = invokeModelingRpcRaw('rpc.query.uv_overlap_pairs', enc.finish(), mesh.wasm);
  if (!res.ok) return res;
  const reader = new BinReader(res.value);
  const count = reader.u32();
  const pairs: [number, number][] = new Array(count);
  for (let i = 0; i < count; i++) {
    pairs[i] = [reader.i32(), reader.i32()];
  }
  return ok(pairs);
}
