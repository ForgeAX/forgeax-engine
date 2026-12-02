import {
  decodeMeshBinHeader,
  decodeMeshBinMorphs,
  MESH_BIN_HEADER_BYTES,
  type MeshBinHeader,
} from '@forgeax/engine-pack/mesh-bin-contract';
import {
  AssetError,
  type AssetErrorDetail,
  type AssetMeshBinContractFacts,
  type AssetMeshBinContractViolationReason,
  err,
  ok,
  type Result,
  type ResultErr,
  type VertexAttributeMap,
} from '@forgeax/engine-types';
import { validateMeshCardLayout } from '../mesh-card-artifact';
import type { MeshCardLayout } from '../mesh-card-layout';
import { isValidLodHysteresis } from '../mesh-data';
import {
  interleavedMeshFiniteFailure,
  meshAttributeLayout,
  staticMeshStreamsFiniteFailure,
} from '../mesh-storage';
import {
  deriveVertexLayoutProjectionFromMask,
  interleaveStaticMeshVertexStreams,
  nonFiniteKind,
  projectStaticMeshVertexStreams,
  unpackInterleavedVertexAttributes,
  type VertexLayoutProjection,
  vertexAttributeArrayType,
} from '../vertex-attribute-layout';

export class MeshBinAssetError extends AssetError {
  readonly subject = 'mesh-bin' as const;
  readonly sourceKey: string;
  readonly actual: string;
  readonly recovery = 're-cook the source with its Meta sidecar through the build-time importer';

  constructor(args: {
    readonly sourceKey: string;
    readonly expected: string;
    readonly actual: string;
    readonly header?: Partial<MeshBinHeader> & { readonly byteLength?: number };
    readonly reason?: AssetMeshBinContractViolationReason;
    readonly expectedFacts?: AssetMeshBinContractFacts;
    readonly actualFacts?: AssetMeshBinContractFacts;
  }) {
    const detail: AssetErrorDetail = {
      code: 'mesh-bin-contract-violation',
      sourceKey: args.sourceKey,
      reason: args.reason ?? 'header-invalid',
      expected: args.expectedFacts ?? { version: args.header?.version ?? 5, projectionVersion: 1 },
      actual: { ...(args.header ?? {}), ...(args.actualFacts ?? {}) },
    };
    super({
      code: 'mesh-bin-contract-violation',
      expected: args.expected,
      hint: 're-cook the source with its Meta sidecar through the build-time importer',
      detail,
    });
    this.sourceKey = args.sourceKey;
    this.actual = args.actual;
  }
}

export interface UnpackedMeshBin {
  readonly version: MeshBinHeader['version'];
  readonly projection: VertexLayoutProjection;
  readonly vertices: Float32Array;
  readonly attributes: VertexAttributeMap;
  readonly attributeStorage?: 'interleaved' | 'static-streams';
  readonly indices?: Uint16Array | Uint32Array;
  readonly submeshes: ReadonlyArray<Record<string, unknown>>;
  readonly cardLayout?: MeshCardLayout;
  /** Raw attachment; the ordinary Mesh loader validates it against decoded geometry. */
  readonly collision?: unknown;
  readonly materialSlots: readonly {
    readonly slotName: string;
    readonly sourceKey?: string;
    readonly defaultMaterialRef?: number;
  }[];
  readonly aabb?: Float32Array;
  readonly morphTargets?: ReadonlyArray<Record<string, Float32Array>>;
  readonly morphWeights?: Float32Array;
  /** Lower-detail mesh references encoded as indexes into the enclosing pack refs table. */
  readonly lods?: readonly MeshBinLod[];
  readonly lodHysteresis?: number;
}

interface MeshBinLod {
  readonly meshRef: number;
  readonly screenSize: number;
}

type MeshBinFailure = ResultErr<MeshBinAssetError>;

function fail(
  sourceKey: string,
  expected: string,
  actual: string,
  header?: Partial<MeshBinHeader>,
  reason: import('@forgeax/engine-types').AssetMeshBinContractViolationReason = 'header-invalid',
  expectedFacts?: import('@forgeax/engine-types').AssetMeshBinContractFacts,
  actualFacts?: import('@forgeax/engine-types').AssetMeshBinContractFacts,
): MeshBinFailure {
  return err(
    new MeshBinAssetError({
      sourceKey,
      expected,
      actual,
      ...(header === undefined ? {} : { header }),
      reason,
      ...(expectedFacts === undefined ? {} : { expectedFacts }),
      ...(actualFacts === undefined ? {} : { actualFacts }),
    }),
  );
}

function metadataFailure(
  sourceKey: string,
  expected: string,
  actual: string,
  header: MeshBinHeader,
): MeshBinFailure {
  return fail(
    sourceKey,
    expected,
    actual,
    header,
    'metadata-invalid',
    { field: 'metadata' },
    { field: 'metadata' },
  );
}

interface MeshBinMetadata {
  submeshes?: ReadonlyArray<Record<string, unknown>>;
  cardLayout?: MeshCardLayout;
  collision?: unknown;
  materialSlots?: UnpackedMeshBin['materialSlots'];
  aabb?: readonly number[];
  morphTargets?: ReadonlyArray<Record<string, readonly number[]>>;
  morphWeights?: readonly number[];
  morphTargetMasks?: unknown;
  lods?: readonly {
    readonly meshRef?: unknown;
    readonly screenSize?: unknown;
    /** Artifacts cooked before `screenSize`: twice the screen size. */
    readonly screenCoverage?: unknown;
  }[];
  lodHysteresis?: unknown;
}

interface MeshBinTables extends MeshBinMetadata {
  submeshes: ReadonlyArray<Record<string, unknown>>;
  materialSlots: UnpackedMeshBin['materialSlots'];
}

interface MeshBinPayload {
  readonly vertices: Float32Array;
  readonly morphBytes: Uint8Array;
  readonly indices: Uint16Array | Uint32Array | undefined;
  readonly jsonBytes: Uint8Array;
}

function headerFailure(
  bytes: Uint8Array,
  sourceKey: string,
  error: { readonly code: string; readonly expected: string; readonly actual: string },
): MeshBinFailure {
  const reason =
    error.code === 'mesh-bin-header-truncated'
      ? 'header-truncated'
      : error.code === 'mesh-bin-version-unsupported'
        ? 'version-unsupported'
        : 'header-invalid';
  const actualFacts = {
    byteLength: bytes.byteLength,
    ...(bytes.byteLength >= 4
      ? {
          version: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
            0,
            true,
          ),
        }
      : {}),
  };
  return fail(
    sourceKey,
    error.expected,
    error.actual,
    undefined,
    reason,
    reason === 'header-truncated'
      ? { field: 'byteLength', byteLength: MESH_BIN_HEADER_BYTES }
      : reason === 'version-unsupported'
        ? { field: 'version', version: 5 }
        : undefined,
    actualFacts,
  );
}

/** The header's vertex projection must be the one geometry derives from its mask. */
function projectionFor(
  header: MeshBinHeader,
  sourceKey: string,
): Result<VertexLayoutProjection, MeshBinAssetError> {
  const projectionResult = deriveVertexLayoutProjectionFromMask(header.mask);
  if (!projectionResult.ok) {
    return fail(
      sourceKey,
      projectionResult.error.expected,
      `mask=${header.mask}`,
      header,
      'projection-mismatch',
      {
        field: 'mask',
        mask: projectionResult.error.detail.knownMask,
      },
      {
        field: 'mask',
        mask: header.mask,
        projectionVersion: header.projectionVersion,
        stride: header.stride,
        digest: header.digest,
      },
    );
  }
  const projection = projectionResult.value;
  const digest =
    header.version === 7
      ? projectStaticMeshVertexStreams(projection, header.vertexCount)?.layout.digest
      : projection.digest;
  if (
    digest === undefined ||
    projection.schemaVersion !== header.projectionVersion ||
    projection.arrayStride !== header.stride ||
    digest !== header.digest
  ) {
    return fail(
      sourceKey,
      'wire projection version, mask, stride, and digest to match geometry projection',
      `projection=${projection.schemaVersion}/${projection.arrayStride}/${projection.digest}; wire=${header.projectionVersion}/${header.stride}/${header.digest}`,
      header,
      'projection-mismatch',
      {
        field: 'projectionVersion',
        projectionVersion: projection.schemaVersion,
        mask: projection.mask,
        stride: projection.arrayStride,
        digest: projection.digest,
      },
    );
  }
  return ok(projection);
}

function payloadLengthFailure(
  bytes: Uint8Array,
  header: MeshBinHeader,
  sourceKey: string,
): MeshBinFailure | undefined {
  const payloadBytes =
    header.vertexBytes + header.morphBytes + header.indexBytes + header.jsonBytes;
  if (MESH_BIN_HEADER_BYTES + payloadBytes === bytes.byteLength) return undefined;
  return fail(
    sourceKey,
    `exactly ${MESH_BIN_HEADER_BYTES + payloadBytes} bytes`,
    `${bytes.byteLength} bytes`,
    header,
    'payload-length-mismatch',
    { field: 'byteLength', byteLength: MESH_BIN_HEADER_BYTES + payloadBytes },
    {
      field: 'byteLength',
      byteLength: bytes.byteLength,
      vertexBytes: header.vertexBytes,
      indexBytes: header.indexBytes,
      jsonBytes: header.jsonBytes,
    },
  );
}

function copySection<T extends ArrayBufferView>(bytes: Uint8Array, offset: number, out: T): T {
  new Uint8Array(out.buffer, out.byteOffset, out.byteLength).set(
    bytes.subarray(offset, offset + out.byteLength),
  );
  return out;
}

/** Copies the length-checked vertex, morph, index and JSON sections out of the container. */
function splitPayload(bytes: Uint8Array, header: MeshBinHeader): MeshBinPayload {
  let offset = MESH_BIN_HEADER_BYTES;
  const vertices = copySection(bytes, offset, new Float32Array(header.vertexBytes / 4));
  offset += header.vertexBytes;
  const morphBytes = bytes.subarray(offset, offset + header.morphBytes);
  offset += header.morphBytes;
  const indices =
    header.indexCount > 0
      ? copySection(
          bytes,
          offset,
          header.indexWidth === 2
            ? new Uint16Array(header.indexCount)
            : new Uint32Array(header.indexCount),
        )
      : undefined;
  offset += header.indexBytes;
  return {
    vertices,
    morphBytes,
    indices,
    jsonBytes: bytes.subarray(offset, offset + header.jsonBytes),
  };
}

function hasMeshBinTables(meta: MeshBinMetadata): meta is MeshBinTables {
  return (
    meta !== null &&
    typeof meta === 'object' &&
    !Array.isArray(meta) &&
    Array.isArray(meta.submeshes) &&
    meta.submeshes.length > 0 &&
    Array.isArray(meta.materialSlots)
  );
}

function parseMetadata(
  jsonBytes: Uint8Array,
  header: MeshBinHeader,
  sourceKey: string,
): Result<MeshBinTables, MeshBinAssetError> {
  let meta: MeshBinMetadata;
  try {
    meta = JSON.parse(new TextDecoder().decode(jsonBytes)) as MeshBinMetadata;
  } catch (error) {
    return metadataFailure(
      sourceKey,
      'valid mesh-bin JSON metadata',
      error instanceof Error ? error.message : String(error),
      header,
    );
  }
  if (!hasMeshBinTables(meta)) {
    return metadataFailure(
      sourceKey,
      'non-empty submeshes and materialSlots metadata',
      'metadata table missing',
      header,
    );
  }
  return ok(meta);
}

function isScreenSizeBelow(value: unknown, previous: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value < previous;
}

/**
 * Artifacts cooked before the `screenSize` contract stored `screenCoverage`, the
 * sphere diameter over half the view height; it reads as exactly half of it.
 */
export function binLodScreenSize(raw: {
  readonly screenSize?: unknown;
  readonly screenCoverage?: unknown;
}): unknown {
  if (raw.screenSize !== undefined || typeof raw.screenCoverage !== 'number') return raw.screenSize;
  return raw.screenCoverage / 2;
}
function decodeLods(
  raw: MeshBinMetadata['lods'],
  header: MeshBinHeader,
  sourceKey: string,
): Result<readonly MeshBinLod[] | undefined, MeshBinAssetError> {
  if (raw === undefined) return ok(undefined);
  const metaFail = (expected: string, actual: string) =>
    metadataFailure(sourceKey, expected, actual, header);
  if (!Array.isArray(raw) || raw.length > 7)
    return metaFail(
      'LOD metadata to contain at most seven lower-detail levels',
      'lods is not an array or exceeds the level limit',
    );
  let previousSize = Number.POSITIVE_INFINITY;
  const decodedLods: MeshBinLod[] = [];
  for (const [lodIndex, rawLod] of raw.entries()) {
    if (rawLod === null || typeof rawLod !== 'object')
      return metaFail(`LOD ${lodIndex} metadata object`, 'LOD entry is not an object');
    const meshRef = rawLod.meshRef;
    const screenSize = binLodScreenSize(rawLod);
    if (!Number.isInteger(meshRef) || (meshRef as number) < 0)
      return metaFail(
        `LOD ${lodIndex} meshRef to be a non-negative integer`,
        `meshRef=${String(meshRef)}`,
      );
    if (!isScreenSizeBelow(screenSize, previousSize))
      return metaFail(
        `LOD ${lodIndex} screenSize to be finite, positive and strictly decreasing`,
        `screenSize=${String(screenSize)}`,
      );
    decodedLods.push({ meshRef: meshRef as number, screenSize });
    previousSize = screenSize;
  }
  return ok(decodedLods);
}

function decodeLodHysteresis(
  value: unknown,
  header: MeshBinHeader,
  sourceKey: string,
): Result<number | undefined, MeshBinAssetError> {
  if (value === undefined) return ok(undefined);
  return isValidLodHysteresis(value)
    ? ok(value)
    : metadataFailure(
        sourceKey,
        'lodHysteresis to be finite and in [0, 1)',
        `lodHysteresis=${String(value)}`,
        header,
      );
}

/** Every projected attribute must decode, and every numeric component must be finite. */
function decodeAttributes(
  vertices: Float32Array,
  projection: VertexLayoutProjection,
  header: MeshBinHeader,
  sourceKey: string,
  storage: 'channels' | 'interleaved' | 'static-streams',
  validateInterleaved: boolean,
): Result<VertexAttributeMap, MeshBinAssetError> {
  if (storage !== 'channels') {
    const declaration: VertexAttributeMap = {};
    const nonfinite = validateInterleaved
      ? storage === 'static-streams'
        ? staticMeshStreamsFiniteFailure(vertices, projection)
        : interleavedMeshFiniteFailure(vertices, projection)
      : undefined;
    if (nonfinite !== undefined)
      return fail(
        sourceKey,
        `finite ${nonfinite}`,
        'non-finite vertex lane',
        header,
        'payload-non-finite',
      );
    for (const attribute of projection.attributes)
      Reflect.set(declaration, attribute.key, new (vertexAttributeArrayType(attribute.format))(0));
    return ok(meshAttributeLayout(declaration));
  }
  const attributes = unpackInterleavedVertexAttributes(vertices, projection);
  if (attributes === undefined)
    return fail(
      sourceKey,
      'whole canonical vertices',
      'vertex stride mismatch',
      header,
      'attribute-invalid',
    );
  for (const attribute of projection.attributes) {
    const value = attributes[attribute.key];
    const attrRef = { field: 'attribute' as const, attribute: attribute.key };
    const attrActual = {
      ...attrRef,
      mask: header.mask,
      stride: header.stride,
      vertexCount: header.vertexCount,
    };
    if (value === undefined)
      return fail(
        sourceKey,
        `decoded ${attribute.key} attribute`,
        'attribute missing',
        header,
        'attribute-invalid',
        {
          ...attrRef,
          expectedLength:
            header.vertexCount *
            (attribute.byteLength / vertexAttributeArrayType(attribute.format).BYTES_PER_ELEMENT),
        },
        attrActual,
      );
    if (value instanceof ArrayBuffer) continue;
    for (let elementIndex = 0; elementIndex < value.length; elementIndex++) {
      const component = value[elementIndex] as number;
      if (!Number.isFinite(component))
        return fail(
          sourceKey,
          'finite vertex payload',
          `non-finite ${attribute.key}`,
          header,
          'payload-non-finite',
          attrRef,
          { ...attrActual, elementIndex, actualValue: nonFiniteKind(component) },
        );
    }
  }
  return ok(attributes);
}

/** v5 carries morphs in binary lanes; v4 carries them as JSON number arrays. */
function decodeMorphTargets(
  meta: MeshBinMetadata,
  morphBytes: Uint8Array,
  header: MeshBinHeader,
  sourceKey: string,
): Result<ReadonlyArray<Record<string, Float32Array>> | undefined, MeshBinAssetError> {
  try {
    if (header.version >= 5) {
      if (meta.morphTargets !== undefined)
        throw new TypeError('v5 morph targets must use binary lanes');
      return ok(decodeMeshBinMorphs(morphBytes, header.vertexCount, meta.morphTargetMasks));
    }
    if (meta.morphTargetMasks !== undefined)
      throw new TypeError('v4 cannot declare binary morph lanes');
    return ok(
      meta.morphTargets?.map((target) =>
        Object.fromEntries(
          Object.entries(target).map(([key, value]) => [key, new Float32Array(value)]),
        ),
      ),
    );
  } catch (error) {
    return metadataFailure(
      sourceKey,
      'valid morph lane metadata and finite values',
      String(error),
      header,
    );
  }
}

function morphWeightsMatch(
  weights: MeshBinMetadata['morphWeights'],
  morphTargets: ReadonlyArray<Record<string, Float32Array>> | undefined,
): boolean {
  return (
    weights === undefined ||
    (Array.isArray(weights) &&
      weights.every((value) => typeof value === 'number' && Number.isFinite(Math.fround(value))) &&
      (morphTargets === undefined || weights.length === morphTargets.length))
  );
}

function decodeLodPolicy(
  meta: MeshBinMetadata,
  header: MeshBinHeader,
  sourceKey: string,
): Result<Pick<UnpackedMeshBin, 'lods' | 'lodHysteresis'>, MeshBinAssetError> {
  const lods = decodeLods(meta.lods, header, sourceKey);
  if (!lods.ok) return lods;
  const lodHysteresis = decodeLodHysteresis(meta.lodHysteresis, header, sourceKey);
  if (!lodHysteresis.ok) return lodHysteresis;
  return ok({
    ...(lods.value === undefined ? {} : { lods: lods.value }),
    ...(lodHysteresis.value === undefined ? {} : { lodHysteresis: lodHysteresis.value }),
  });
}

export function unpackMeshBin(
  bytes: Uint8Array,
  sourceKey = '<unknown mesh source>',
  storage: 'channels' | 'interleaved' = 'channels',
): Result<UnpackedMeshBin, MeshBinAssetError> {
  return unpackMeshBinBody(bytes, sourceKey, storage, true);
}

/** Mesh assembly runs prepareMeshData before exposing any unpacked vertex lanes. */
export function unpackMeshBinForAsset(
  bytes: Uint8Array,
  sourceKey: string,
  storage: 'channels' | 'interleaved' | 'native',
): Result<UnpackedMeshBin, MeshBinAssetError> {
  return unpackMeshBinBody(bytes, sourceKey, storage, false);
}

function admitsStaticStreamMetadata(meta: MeshBinTables): boolean {
  return (
    meta.morphTargets === undefined &&
    meta.morphWeights === undefined &&
    meta.morphTargetMasks === undefined &&
    meta.collision === undefined &&
    meta.cardLayout === undefined &&
    meta.submeshes.every(
      ({ topology }) => topology === 'triangle-list' || topology === 'triangle-strip',
    )
  );
}

function decodeVertexStorage(
  stored: Float32Array,
  projection: VertexLayoutProjection,
  storage: 'channels' | 'interleaved' | 'native',
  split: boolean,
): { physical: 'channels' | 'interleaved' | 'static-streams'; vertices: Float32Array } {
  const physical = storage === 'native' ? (split ? 'static-streams' : 'interleaved') : storage;
  const vertices =
    split && physical !== 'static-streams'
      ? interleaveStaticMeshVertexStreams(stored, projection)
      : stored;
  return { physical, vertices };
}

function unpackMeshBinBody(
  bytes: Uint8Array,
  sourceKey: string,
  storage: 'channels' | 'interleaved' | 'native',
  validateInterleaved: boolean,
): Result<UnpackedMeshBin, MeshBinAssetError> {
  const headerResult = decodeMeshBinHeader(bytes, sourceKey);
  if (!headerResult.ok) return headerFailure(bytes, sourceKey, headerResult.error);
  const header = headerResult.value;
  const projection = projectionFor(header, sourceKey);
  if (!projection.ok) return projection;
  const lengthFailure = payloadLengthFailure(bytes, header, sourceKey);
  if (lengthFailure !== undefined) return lengthFailure;
  const { vertices: storedVertices, morphBytes, indices, jsonBytes } = splitPayload(bytes, header);
  const metaResult = parseMetadata(jsonBytes, header, sourceKey);
  if (!metaResult.ok) return metaResult;
  const meta = metaResult.value;
  const metaFail = (expected: string, actual: string) =>
    metadataFailure(sourceKey, expected, actual, header);
  const split = header.version === 7;
  if (split && !admitsStaticStreamMetadata(meta))
    return metaFail('standalone rigid triangle metadata', 'incompatible static stream metadata');
  const { physical: physicalStorage, vertices } = decodeVertexStorage(
    storedVertices,
    projection.value,
    storage,
    split,
  );
  const lodPolicy = decodeLodPolicy(meta, header, sourceKey);
  if (!lodPolicy.ok) return lodPolicy;
  const attributes = decodeAttributes(
    vertices,
    projection.value,
    header,
    sourceKey,
    physicalStorage,
    validateInterleaved,
  );
  if (!attributes.ok) return attributes;
  const morphTargets = decodeMorphTargets(meta, morphBytes, header, sourceKey);
  if (!morphTargets.ok) return morphTargets;
  if (!morphWeightsMatch(meta.morphWeights, morphTargets.value))
    return metaFail('finite morph weights matching the target count', 'invalid morph weights');
  if (meta.cardLayout !== undefined && !validateMeshCardLayout(meta.cardLayout).ok)
    return metaFail('valid whole-mesh card layout', 'invalid card metadata');
  return ok({
    version: header.version,
    projection: projection.value,
    vertices,
    attributes: attributes.value,
    ...(physicalStorage === 'channels' ? {} : { attributeStorage: physicalStorage }),
    ...(indices === undefined ? {} : { indices }),
    submeshes: meta.submeshes,
    ...(meta.cardLayout === undefined ? {} : { cardLayout: meta.cardLayout }),
    ...(meta.collision === undefined ? {} : { collision: meta.collision }),
    materialSlots: meta.materialSlots,
    ...(meta.aabb === undefined ? {} : { aabb: new Float32Array(meta.aabb) }),
    ...(morphTargets.value === undefined ? {} : { morphTargets: morphTargets.value }),
    ...(meta.morphWeights === undefined
      ? {}
      : { morphWeights: new Float32Array(meta.morphWeights) }),
    ...lodPolicy.value,
  });
}
