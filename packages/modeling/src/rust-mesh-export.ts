import { meshAttributeLayout } from '@forgeax/engine-geometry';
import {
  err,
  type MeshAsset,
  type MeshMaterialSlot,
  ok,
  type Result,
  type Submesh,
  type VertexAttributeMap,
} from '@forgeax/engine-types';
import {
  type RustEditMesh,
  type RustExportPacket,
  type RustMeshExportWithSurfaceOptions,
  rustMeshExportWithSurface,
} from '@forgeax/modeling-kernel/poly';
import {
  degenerateGeometry,
  MODELING_ERROR_HINTS,
  type ModelingError,
  type ModelingErrorCode,
  modelingError,
} from './errors';
import type {
  ExportOptions,
  ExportReport,
  ExportResult,
  ExportSidecar,
  NormalMode,
} from './finish';
import type { CornerChannelName } from './mesh';
import { kernelErrorToModelingError, type RustEditMeshStore } from './mesh-store-rust';
import type { ExportTopology } from './mesh-topology';
import type { OpDiagnostic } from './ops';

const VALID_ERROR_CODES = new Set<string>(Object.keys(MODELING_ERROR_HINTS));
const EXPORTED_VERTEX_DOMAIN = new WeakMap<MeshAsset, Float32Array>();

/** @internal Retrieve tracked `[patchId, u, v]` per render vertex without polluting MeshAsset.attributes. */
export function getExportedVertexDomain(mesh: MeshAsset): Float32Array | undefined {
  return EXPORTED_VERTEX_DOMAIN.get(mesh);
}

interface RawRustErrorPayload {
  readonly code?: string;
  readonly expected?: string;
  readonly message?: string;
  readonly detail?: Readonly<Record<string, unknown>>;
  readonly hint?: string | null;
}

interface RawExportSubmesh {
  readonly indexOffset: number;
  readonly indexCount: number;
  readonly materialSlot: number;
}

interface RawExportReportJson {
  readonly faces: number;
  readonly triangles: number;
  readonly gpuVertices: number;
  readonly slivers: number;
  readonly materialSlots: readonly string[];
  readonly aabb: readonly [number, number, number, number, number, number];
  readonly submeshes: readonly RawExportSubmesh[];
  readonly topology?: ExportTopology;
  readonly exactNormals?: readonly [number, number];
  readonly normalDomain?: CornerChannelName;
  readonly sidecar: {
    readonly tagWords: number;
    readonly tagNames: readonly string[];
    readonly labelNames: readonly string[];
    readonly roleNames: readonly string[];
    readonly materialNames: readonly string[];
  };
  readonly diagnostics?: readonly OpDiagnostic[];
}

function toModelingErrorCode(code: string | undefined): ModelingErrorCode {
  if (code !== undefined && VALID_ERROR_CODES.has(code)) {
    return code as ModelingErrorCode;
  }
  return 'model-invalid-argument';
}

function structuredRustErrorToModelingError(payload: RawRustErrorPayload): ModelingError {
  const code = toModelingErrorCode(payload.code);
  const expected = payload.expected ?? payload.message ?? 'modeling kernel operation succeeded';
  return modelingError(code, expected, payload.detail, payload.hint ?? undefined);
}

function serializeNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function canExportInRust(_options: ExportOptions | undefined): boolean {
  return true;
}

interface SnapshotLike {
  snapshot(): Uint8Array;
}

interface LiveRustStoreLike {
  /** @internal */
  _liveRustStore(): RustEditMeshStore | undefined;
}

interface TransferSource {
  readonly transferFrom?: Uint8Array;
  readonly transferMesh?: RustEditMesh;
}

function extractTransferSource(from: unknown): TransferSource {
  if (from instanceof Uint8Array) return { transferFrom: from };
  if (from !== null && typeof from === 'object') {
    const live = (from as Partial<LiveRustStoreLike>)._liveRustStore;
    if (typeof live === 'function') {
      const store = live.call(from);
      if (store !== undefined) return { transferMesh: store.rustMesh };
    }
    const snap = (from as Partial<SnapshotLike>).snapshot;
    if (typeof snap === 'function') {
      return { transferFrom: snap.call(from) };
    }
  }
  return {};
}

function serializeFaceWeight(
  faceWeight: Readonly<Record<string, number>>,
): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const [tag, weight] of Object.entries(faceWeight)) {
    if (weight === undefined) continue;
    out[tag] = serializeNumberOrNull(weight);
  }
  return out;
}

interface SerializedNormalMode {
  readonly json: Record<string, unknown>;
  readonly transferFrom?: Uint8Array;
  readonly transferMesh?: RustEditMesh;
}

function serializeNormalMode(
  normals: NormalMode,
  allowTransferSource: boolean,
): SerializedNormalMode {
  const out: Record<string, unknown> = { mode: normals.mode };
  if (normals.split !== undefined) {
    out.split = typeof normals.split === 'string' ? normals.split : String(normals.split);
  }
  if (normals.mode === 'autoSmooth') {
    out.angle = serializeNumberOrNull(normals.angle);
  } else if (normals.mode === 'weighted') {
    if (normals.bevelBorrow !== undefined) {
      out.bevelBorrow = serializeNumberOrNull(normals.bevelBorrow);
    }
    if (normals.faceWeight !== undefined) {
      out.faceWeight = serializeFaceWeight(normals.faceWeight);
    }
  } else if (normals.mode === 'transfer') {
    if (normals.sourceNormals !== undefined) {
      out.sourceNormals = serializeNormalMode(normals.sourceNormals, false).json;
    }
    if (allowTransferSource) {
      const source = extractTransferSource(normals.from);
      return {
        json: out,
        ...(source.transferFrom === undefined ? {} : { transferFrom: source.transferFrom }),
        ...(source.transferMesh === undefined ? {} : { transferMesh: source.transferMesh }),
      };
    }
  }
  return { json: out };
}

function validateMaterialSlotNames(slotNames: readonly string[]): Result<void, ModelingError> {
  if (slotNames.length === 0) {
    return degenerateGeometry('the exported buffers form a valid MeshAsset', {
      cause: 'asset-invalid-value',
      detail: {
        field: 'materialSlots',
        value: 0,
        reason: 'at least one material slot is required',
      },
    });
  }
  const seen = new Set<string>();
  for (let i = 0; i < slotNames.length; i++) {
    const trimmed = (slotNames[i] ?? '').trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      return degenerateGeometry('the exported buffers form a valid MeshAsset', {
        cause: 'asset-invalid-value',
        detail: {
          field: `materialSlots[${i}].slotName`,
          value: trimmed,
          reason: 'must be non-empty and unique',
        },
      });
    }
    seen.add(trimmed);
  }
  return ok(undefined);
}

function buildMeshAssetFromPacket(
  packet: RustExportPacket,
  meta: RawExportReportJson,
  attributeStorage?: 'interleaved',
): MeshAsset {
  const vertices =
    packet.interleaved !== undefined && packet.interleaved.byteLength > 0
      ? new Float32Array(
          packet.interleaved.buffer,
          packet.interleaved.byteOffset,
          packet.interleaved.byteLength / 4,
        )
      : new Float32Array(0);

  const attributes: Record<string, Float32Array> = {
    position: packet.position,
    normal: packet.normal,
  };
  if (packet.uvs.uv0 !== undefined) attributes.uv = packet.uvs.uv0;
  attributes.tangent = packet.tangent;
  for (let i = 1; i < 8; i++) {
    const uv = packet.uvs[`uv${i}`];
    if (uv !== undefined) attributes[`uv${i}`] = uv;
  }
  if (packet.color !== undefined) attributes.color = packet.color;

  const finalAttributes =
    attributeStorage === 'interleaved'
      ? meshAttributeLayout(attributes as VertexAttributeMap)
      : (attributes as VertexAttributeMap);

  const submeshes: readonly Submesh[] = Object.freeze(
    meta.submeshes.map((sm) =>
      Object.freeze({
        indexOffset: sm.indexOffset,
        indexCount: sm.indexCount,
        vertexCount: packet.vertexCount,
        topology: 'triangle-list' as const,
        materialSlot: sm.materialSlot,
      }),
    ),
  );
  const materialSlots: readonly MeshMaterialSlot[] = Object.freeze(
    meta.materialSlots.map((slotName) => ({ slotName })),
  );

  return Object.freeze({
    kind: 'mesh' as const,
    vertices,
    ...(packet.indexCount === 0 ? {} : { indices: packet.indices }),
    attributes: finalAttributes,
    ...(attributeStorage === 'interleaved' ? { attributeStorage: 'interleaved' as const } : {}),
    aabb: packet.aabb,
    submeshes,
    materialSlots,
  });
}

function buildExportResultFromPacket(
  packet: RustExportPacket,
  attributeStorage?: 'interleaved',
): Result<ExportResult, ModelingError> {
  const meta = JSON.parse(packet.reportJson) as RawExportReportJson;
  const slotsOk = validateMaterialSlotNames(meta.materialSlots);
  if (!slotsOk.ok) return slotsOk;

  const mesh = buildMeshAssetFromPacket(packet, meta, attributeStorage);
  if (packet.vertexDomain !== undefined) {
    EXPORTED_VERTEX_DOMAIN.set(mesh, packet.vertexDomain);
  }
  const aabb: readonly [number, number, number, number, number, number] =
    packet.aabb.length >= 6
      ? [
          packet.aabb[0] as number,
          packet.aabb[1] as number,
          packet.aabb[2] as number,
          packet.aabb[3] as number,
          packet.aabb[4] as number,
          packet.aabb[5] as number,
        ]
      : [0, 0, 0, 0, 0, 0];
  const diagnostics = meta.diagnostics ?? [];

  const report: ExportReport = {
    faces: meta.faces,
    triangles: meta.triangles,
    gpuVertices: meta.gpuVertices,
    slivers: meta.slivers,
    ...(meta.topology === undefined ? {} : { topology: meta.topology }),
    ...(meta.exactNormals === undefined ? {} : { exactNormals: meta.exactNormals }),
    ...(meta.normalDomain === undefined ? {} : { normalDomain: meta.normalDomain }),
    ...(diagnostics.length > 0 ? { diagnostics } : {}),
    materialSlots: meta.materialSlots,
    aabb,
  };

  const sidecar: ExportSidecar = {
    vertexCorner: packet.vertexCorner,
    triangleFace: packet.triangleFace,
    triangleEdge: packet.triangleEdge,
    faceLabel: packet.fLabel,
    faceRole: packet.fRole,
    faceFlags: packet.fFlags,
    faceTags: packet.fTags,
    tagWords: meta.sidecar.tagWords,
    edgeFlags: packet.eFlags,
    tagNames: [...meta.sidecar.tagNames],
    labelNames: [...meta.sidecar.labelNames],
    roleNames: [...meta.sidecar.roleNames],
    ...(packet.vertexDomain === undefined ? {} : { vertexDomain: packet.vertexDomain }),
    ...(packet.cornerDomain === undefined ? {} : { cornerDomain: packet.cornerDomain }),
  };

  return ok({ mesh, report, sidecar });
}

/** Run full `exportMesh` (`toMesh` / `finish`) directly on a `RustEditMeshStore`. */
export function rustStoreExportMesh(
  store: RustEditMeshStore,
  options: ExportOptions | undefined,
  compact: boolean,
): Result<ExportResult, ModelingError> {
  const normalSpec =
    options?.normals === undefined ? undefined : serializeNormalMode(options.normals, true);
  const payload: Record<string, unknown> = {
    checkTopology: options?.checkTopology === true,
    compact,
    interleaved: true,
    ...(normalSpec === undefined ? {} : { normals: normalSpec.json }),
    ...(options?.surface === undefined ? {} : { surface: options.surface }),
    ...(options?.domain === undefined ? {} : { domain: options.domain }),
  };
  const extra: RustMeshExportWithSurfaceOptions = {
    ...(normalSpec?.transferFrom === undefined ? {} : { transferFrom: normalSpec.transferFrom }),
    ...(normalSpec?.transferMesh === undefined ? {} : { transferMesh: normalSpec.transferMesh }),
    ...(options?.surfaces !== undefined && options.surfaces.length > 0
      ? { surfacesJson: JSON.stringify(options.surfaces) }
      : {}),
  };

  const res = rustMeshExportWithSurface(store.rustMesh, JSON.stringify(payload), extra);
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(structuredRustErrorToModelingError(res.value.error));
  return buildExportResultFromPacket(res.value.packet, options?.attributeStorage);
}
