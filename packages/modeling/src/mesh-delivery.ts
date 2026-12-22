// Deterministic static material-grouped mesh batching for finished `MeshAsset` parts.
// Preserves input slot bindings and supported attribute channels, enforces local index bounds
// and `triangle-list` topology, and explicitly rejects unsupported auxiliary payloads or invalid
// target slot/range combinations.
import {
  copyMeshAttribute,
  packInterleavedVertexAttributes,
  validateMeshPayload,
  withMeshAabb,
} from '@forgeax/engine-geometry';
import { AssetGuid } from '@forgeax/engine-pack/guid';
import {
  type AssetGuid as AssetGuidType,
  err,
  type MeshAsset,
  type MeshMaterialSlot,
  ok,
  type Result,
  type Submesh,
  type VertexAttributeMap,
} from '@forgeax/engine-types';
import { type ModelingError, modelingError } from './errors';

export interface MeshPartRange {
  readonly part: string;
  readonly segment?: string;
  readonly indexOffset: number;
  readonly indexCount: number;
}

export interface MeshDeliveryPartInput {
  readonly part: string;
  readonly mesh: MeshAsset;
  readonly ranges?: readonly Omit<MeshPartRange, 'part'>[];
}

export interface MeshBatchRangeMapping {
  readonly part: string;
  readonly segment?: string;
  readonly material: string;
  readonly preIndexRange: readonly [number, number];
  readonly postIndexRange: readonly [number, number];
}

export interface BatchedMeshDelivery {
  readonly mesh: MeshAsset;
  readonly preBatchRanges: readonly MeshPartRange[];
  readonly partRanges: readonly MeshPartRange[];
  readonly rangeMap: readonly MeshBatchRangeMapping[];
}

interface DrawSubmeshInterval {
  readonly submeshIndex: number;
  readonly submesh: Submesh;
  readonly start: number;
  readonly end: number;
  readonly count: number;
}

type TypedStream = Float32Array | Uint8Array | Uint16Array | Uint32Array;
type ChannelKey = keyof VertexAttributeMap;

interface BatchChunk {
  readonly part: string;
  readonly segment: string | undefined;
  readonly slot: MeshMaterialSlot;
  readonly bindingSignature: string;
  readonly vertexOffset: number;
  readonly sourceMesh: MeshAsset;
  readonly sourceStart: number;
  readonly sourceCount: number;
  readonly preStart: number;
}

function stripMeshPrefix(key: string): string {
  return key.startsWith('mesh/') ? key.slice(5) : key;
}

function formatGuidValue(ref: AssetGuidType | number | string | undefined): string {
  if (ref === undefined) return '';
  if (typeof ref === 'string') return ref.trim().toLowerCase();
  if (typeof ref === 'number') return `handle:${ref}`;
  return AssetGuid.format(ref).toLowerCase();
}

function formatSlotBindingSignature(slot: MeshMaterialSlot): string {
  const sourceKey = slot.sourceKey?.trim() ?? '';
  const defaultGuid = formatGuidValue(slot.defaultMaterial);
  return `${slot.slotName.trim()}\u0000${sourceKey}\u0000${defaultGuid}`;
}

function defaultMeshRanges(part: string, mesh: MeshAsset): MeshPartRange[] {
  if (mesh.submeshes.length === 0) {
    return [{ part, indexOffset: 0, indexCount: 0 }];
  }
  const indexed = mesh.indices !== undefined;
  let runningOffset = 0;
  return mesh.submeshes.map((sub) => {
    const count = indexed ? sub.indexCount : sub.vertexCount;
    const offset = indexed ? sub.indexOffset : runningOffset;
    runningOffset += count;
    return { part, indexOffset: offset, indexCount: count };
  });
}

function allFiniteFloats(data: Float32Array): boolean {
  for (let i = 0; i < data.length; i++) {
    if (!Number.isFinite(data[i])) return false;
  }
  return true;
}

function checkUnsupportedBatchPayloads(mesh: MeshAsset, part: string): Result<void, ModelingError> {
  if (mesh.morphTargets !== undefined && mesh.morphTargets.length > 0) {
    return err(
      modelingError(
        'model-precondition',
        'static mesh batching does not support morphTargets; strip morph payloads explicitly before batching',
        { part, field: 'morphTargets', morphTargets: mesh.morphTargets.length },
      ),
    );
  }
  if (mesh.morphWeights !== undefined && mesh.morphWeights.length > 0) {
    return err(
      modelingError(
        'model-precondition',
        'static mesh batching does not support morphWeights; strip morph payloads explicitly before batching',
        { part, field: 'morphWeights', morphWeights: mesh.morphWeights.length },
      ),
    );
  }
  if (mesh.attributes.skinIndex !== undefined) {
    return err(
      modelingError(
        'model-precondition',
        'static mesh batching does not support skinned meshes (skinIndex); export rigged assemblies directly or strip skin streams explicitly',
        { part, field: 'skinIndex' },
      ),
    );
  }
  if (mesh.attributes.skinWeight !== undefined) {
    return err(
      modelingError(
        'model-precondition',
        'static mesh batching does not support skinned meshes (skinWeight); export rigged assemblies directly or strip skin streams explicitly',
        { part, field: 'skinWeight' },
      ),
    );
  }
  if (mesh.collision !== undefined) {
    return err(
      modelingError(
        'model-precondition',
        'static mesh batching does not support attached collision payloads',
        { part, field: 'collision' },
      ),
    );
  }
  if (mesh.clusterLod !== undefined) {
    return err(
      modelingError(
        'model-precondition',
        'static mesh batching does not support attached clusterLod payloads',
        { part, field: 'clusterLod' },
      ),
    );
  }
  if (mesh.lods !== undefined && mesh.lods.length > 0) {
    return err(
      modelingError(
        'model-precondition',
        'static mesh batching does not support nested lods payloads',
        { part, field: 'lods', lods: mesh.lods.length },
      ),
    );
  }
  if (mesh.cardLayout !== undefined) {
    return err(
      modelingError(
        'model-precondition',
        'static mesh batching does not support geometry-dependent cardLayout attachments; rebuild after batching or omit before batching',
        { part, field: 'cardLayout' },
      ),
    );
  }
  if (mesh.distanceField !== undefined) {
    return err(
      modelingError(
        'model-precondition',
        'static mesh batching does not support geometry-dependent distanceField attachments; rebuild after batching or omit before batching',
        { part, field: 'distanceField' },
      ),
    );
  }
  return ok(undefined);
}

/**
 * Extracts every declared vertex attribute channel through `@forgeax/engine-geometry`'s
 * authoritative storage reader (`copyMeshAttribute`), supporting typed arrays, raw `ArrayBuffer`
 * streams, packed `interleaved` / `static-streams` storage, and decoded `tangentFrame`.
 * Never silently drops any declared channel.
 */
function extractSupportedBatchChannels(
  mesh: MeshAsset,
  part: string,
): Result<
  { readonly streams: ReadonlyMap<ChannelKey, TypedStream>; readonly vertexCount: number },
  ModelingError
> {
  const streams = new Map<ChannelKey, TypedStream>();
  const declaredKeys = (Object.keys(mesh.attributes) as ChannelKey[]).filter(
    (k) => mesh.attributes[k] !== undefined,
  );

  for (const key of declaredKeys) {
    if (key === 'tangentFrame') {
      let normal: Float32Array | undefined;
      let tangent: Float32Array | undefined;
      try {
        normal = copyMeshAttribute(mesh, 'normal');
        tangent = copyMeshAttribute(mesh, 'tangent');
      } catch (cause) {
        return err(
          modelingError(
            'model-precondition',
            'source part tangentFrame decodes cleanly to normal and tangent channels',
            { part, field: 'tangentFrame', reason: String(cause) },
          ),
        );
      }
      if (normal === undefined || tangent === undefined) {
        return err(
          modelingError(
            'model-precondition',
            'source part tangentFrame decodes cleanly to normal and tangent channels',
            { part, field: 'tangentFrame' },
          ),
        );
      }
      streams.set('normal', normal);
      streams.set('tangent', tangent);
      continue;
    }

    let copied: TypedStream | undefined;
    try {
      copied = copyMeshAttribute(mesh, key);
    } catch (cause) {
      return err(
        modelingError(
          'model-precondition',
          `source part vertex attribute '${key}' uses a supported lossless channel representation`,
          { part, field: key, reason: String(cause) },
        ),
      );
    }
    if (copied === undefined) {
      return err(
        modelingError(
          'model-precondition',
          `source part vertex attribute '${key}' uses a supported lossless channel representation`,
          { part, field: key },
        ),
      );
    }
    streams.set(key, copied);
  }

  const pos = streams.get('position');
  if (
    !(pos instanceof Float32Array) ||
    pos.length === 0 ||
    pos.length % 3 !== 0 ||
    !allFiniteFloats(pos)
  ) {
    return err(
      modelingError(
        'model-precondition',
        'every batched part mesh carries a finite position stream',
        { part, field: 'position' },
      ),
    );
  }
  const vertexCount = pos.length / 3;
  for (const [key, stream] of streams.entries()) {
    if (stream.length === 0 || stream.length % vertexCount !== 0) {
      return err(
        modelingError(
          'model-precondition',
          `source part vertex attribute '${key}' matches vertex count ${vertexCount}`,
          { part, field: key, length: stream.length, vertexCount },
        ),
      );
    }
    if (stream instanceof Float32Array && !allFiniteFloats(stream)) {
      return err(
        modelingError('model-precondition', 'source part vertex attributes are finite', {
          part,
          field: key,
        }),
      );
    }
  }
  return ok({ streams, vertexCount });
}

function collectNonOverlappingDrawSubmeshes(
  mesh: MeshAsset,
  vertexCount: number,
  totalSpan: number,
  part: string,
): Result<readonly DrawSubmeshInterval[], ModelingError> {
  const indexed = mesh.indices !== undefined;
  const intervals: DrawSubmeshInterval[] = [];
  let running = 0;
  for (let s = 0; s < mesh.submeshes.length; s++) {
    const sub = mesh.submeshes[s];
    if (sub === undefined) continue;
    const start = indexed ? sub.indexOffset : running;
    const count = indexed ? sub.indexCount : sub.vertexCount;
    running += count;
    const end = start + count;
    if (sub.topology !== 'triangle-list') {
      return err(
        modelingError(
          'model-precondition',
          "static mesh batching requires 'triangle-list' submesh topology on every source part",
          { part, submeshIndex: s, topology: sub.topology },
        ),
      );
    }
    if (!Number.isInteger(start) || !Number.isInteger(count) || count <= 0 || count % 3 !== 0) {
      return err(
        modelingError('model-precondition', 'source part submeshes are valid and non-overlapping', {
          part,
          submeshIndex: s,
          indexRange: [start, end],
        }),
      );
    }
    if (start < 0 || end > totalSpan || sub.vertexCount > vertexCount) {
      return err(
        modelingError('model-precondition', 'source part submeshes are valid and non-overlapping', {
          part,
          submeshIndex: s,
          indexRange: [start, end],
          totalSpan,
        }),
      );
    }
    intervals.push({ submeshIndex: s, submesh: sub, start, end, count });
  }
  const sorted = [...intervals].sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1] as DrawSubmeshInterval;
    const cur = sorted[i] as DrawSubmeshInterval;
    if (cur.start < prev.end) {
      return err(
        modelingError('model-precondition', 'source part submeshes are valid and non-overlapping', {
          part,
          previousRange: [prev.start, prev.end],
          currentRange: [cur.start, cur.end],
        }),
      );
    }
  }
  return ok(intervals);
}

function findCoveringDrawSubmesh(
  drawSubmeshes: readonly DrawSubmeshInterval[],
  start: number,
  end: number,
): DrawSubmeshInterval | undefined {
  for (const sub of drawSubmeshes) {
    if (sub.start <= start && end <= sub.end && (start - sub.start) % 3 === 0) {
      return sub;
    }
  }
  return undefined;
}

function concatTypedStreams(streams: readonly TypedStream[]): TypedStream {
  const first = streams[0];
  const totalLength = streams.reduce((sum, s) => sum + s.length, 0);
  const Ctor =
    first instanceof Uint8Array
      ? Uint8Array
      : first instanceof Uint16Array
        ? Uint16Array
        : first instanceof Uint32Array
          ? Uint32Array
          : Float32Array;
  const merged = new Ctor(totalLength);
  let cursor = 0;
  for (const s of streams) {
    merged.set(s, cursor);
    cursor += s.length;
  }
  return merged;
}

function validateSourceBatchRange(
  mesh: MeshAsset,
  drawSubmeshes: readonly DrawSubmeshInterval[],
  part: string,
  r: MeshPartRange,
  vertexCount: number,
  totalSpan: number,
): Result<MeshMaterialSlot, ModelingError> {
  const start = r.indexOffset;
  const count = r.indexCount;
  const end = start + count;
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(count) ||
    count <= 0 ||
    count % 3 !== 0 ||
    start < 0 ||
    end > totalSpan
  ) {
    return err(
      modelingError('model-precondition', 'every batched part range covers in-bounds triangles', {
        part,
        indexOffset: start,
        indexCount: count,
        totalSpan,
      }),
    );
  }
  const covering = findCoveringDrawSubmesh(drawSubmeshes, start, end);
  if (covering === undefined) {
    return err(
      modelingError(
        'model-precondition',
        'every batched part range lies within a valid triangle-list submesh',
        { part, indexRange: [start, end] },
      ),
    );
  }
  const slot = mesh.materialSlots[covering.submesh.materialSlot];
  if (slot === undefined || slot.slotName.trim().length === 0) {
    return err(
      modelingError(
        'model-precondition',
        'every batched part range resolves to a named material slot',
        { part, indexRange: [start, end] },
      ),
    );
  }
  const srcIndices = mesh.indices;
  for (let k = start; k < end; k++) {
    const localIdx = srcIndices === undefined ? k : (srcIndices[k] ?? -1);
    if (!Number.isInteger(localIdx) || localIdx < 0 || localIdx >= vertexCount) {
      return err(
        modelingError(
          'model-precondition',
          'source part vertex index lies within its own local vertex count before batching',
          { part, indexRange: [start, end], localIndex: localIdx, vertexCount },
        ),
      );
    }
  }
  return ok(slot);
}

function validateSourcePartForBatch(
  item: MeshDeliveryPartInput,
  part: string,
): Result<
  {
    readonly streams: ReadonlyMap<ChannelKey, TypedStream>;
    readonly vertexCount: number;
    readonly totalSpan: number;
    readonly drawSubmeshes: readonly DrawSubmeshInterval[];
  },
  ModelingError
> {
  const payloadErr = validateMeshPayload(item.mesh, item.mesh.vertices);
  if (payloadErr !== null) {
    return err(
      modelingError('model-precondition', 'source part mesh passes structural payload validation', {
        part,
        assetCode: payloadErr.code,
        reason: payloadErr.message,
      }),
    );
  }
  if (item.mesh.submeshes.some((sm) => sm.topology !== 'triangle-list')) {
    const bad = item.mesh.submeshes.find((sm) => sm.topology !== 'triangle-list');
    return err(
      modelingError(
        'model-precondition',
        "static mesh batching requires 'triangle-list' submesh topology on every source part",
        { part, topology: bad?.topology },
      ),
    );
  }
  const unsupported = checkUnsupportedBatchPayloads(item.mesh, part);
  if (!unsupported.ok) return unsupported;

  const extracted = extractSupportedBatchChannels(item.mesh, part);
  if (!extracted.ok) return extracted;
  const { streams, vertexCount } = extracted.value;

  const totalSpan = item.mesh.indices !== undefined ? item.mesh.indices.length : vertexCount;
  const drawSubmeshes = collectNonOverlappingDrawSubmeshes(item.mesh, vertexCount, totalSpan, part);
  if (!drawSubmeshes.ok) return drawSubmeshes;
  return ok({ streams, vertexCount, totalSpan, drawSubmeshes: drawSubmeshes.value });
}

interface ExpectedChannelShape {
  readonly key: ChannelKey;
  readonly components: number;
  readonly ctorName: string;
}

function collectBatchChunks(parts: readonly MeshDeliveryPartInput[]): Result<
  {
    readonly chunks: readonly BatchChunk[];
    readonly preBatchRanges: readonly MeshPartRange[];
    readonly channelStreams: ReadonlyMap<ChannelKey, TypedStream[]>;
    readonly totalVertices: number;
  },
  ModelingError
> {
  let expectedShape: readonly ExpectedChannelShape[] | undefined;
  const channelStreams = new Map<ChannelKey, TypedStream[]>();
  const chunks: BatchChunk[] = [];
  const preBatchRanges: MeshPartRange[] = [];
  let totalVertices = 0;
  let preCursor = 0;

  for (const item of parts) {
    const part = stripMeshPrefix(item.part);
    const checked = validateSourcePartForBatch(item, part);
    if (!checked.ok) return checked;
    const { streams, vertexCount, totalSpan, drawSubmeshes } = checked.value;

    const actualShape: ExpectedChannelShape[] = [...streams.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, stream]) => ({
        key,
        components: stream.length / vertexCount,
        ctorName: stream.constructor.name,
      }));
    if (expectedShape === undefined) {
      expectedShape = actualShape;
      for (const entry of actualShape) channelStreams.set(entry.key, []);
    } else if (
      actualShape.length !== expectedShape.length ||
      actualShape.some(
        (entry, i) =>
          entry.key !== expectedShape?.[i]?.key ||
          entry.components !== expectedShape[i]?.components ||
          entry.ctorName !== expectedShape[i]?.ctorName,
      )
    ) {
      return err(
        modelingError(
          'model-precondition',
          'all batched parts share identical vertex attribute channels and component layouts',
          {
            part,
            expected: expectedShape.map((e) => `${e.key}:${e.ctorName}x${e.components}`),
            actual: actualShape.map((e) => `${e.key}:${e.ctorName}x${e.components}`),
          },
        ),
      );
    }
    for (const entry of expectedShape) {
      const stream = streams.get(entry.key);
      if (stream !== undefined) channelStreams.get(entry.key)?.push(stream);
    }

    if (item.ranges !== undefined && item.ranges.length === 0) {
      return err(
        modelingError(
          'model-invalid-argument',
          'every batched part declares at least one triangle range',
          { part, ranges: 0 },
        ),
      );
    }
    const ranges =
      item.ranges === undefined
        ? defaultMeshRanges(part, item.mesh)
        : item.ranges.map((r) => ({ part, ...r }));
    for (const r of ranges) {
      const slotCheck = validateSourceBatchRange(
        item.mesh,
        drawSubmeshes,
        part,
        r,
        vertexCount,
        totalSpan,
      );
      if (!slotCheck.ok) return slotCheck;
      const slot = slotCheck.value;
      preBatchRanges.push({
        part,
        ...(r.segment === undefined ? {} : { segment: r.segment }),
        indexOffset: preCursor,
        indexCount: r.indexCount,
      });
      chunks.push({
        part,
        segment: r.segment,
        slot,
        bindingSignature: formatSlotBindingSignature(slot),
        vertexOffset: totalVertices,
        sourceMesh: item.mesh,
        sourceStart: r.indexOffset,
        sourceCount: r.indexCount,
        preStart: preCursor,
      });
      preCursor += r.indexCount;
    }
    totalVertices += vertexCount;
  }

  if (chunks.length === 0) {
    return err(
      modelingError('model-invalid-argument', 'batched parts contain at least one triangle range'),
    );
  }

  return ok({ chunks, preBatchRanges, channelStreams, totalVertices });
}

function groupBatchChunksBySlot(chunks: readonly BatchChunk[]): Result<
  {
    readonly groups: readonly (readonly BatchChunk[])[];
    readonly materialSlots: readonly MeshMaterialSlot[];
  },
  ModelingError
> {
  const groupedBySlotName = new Map<
    string,
    { readonly signature: string; readonly chunks: BatchChunk[] }
  >();
  const seenSourceKeys = new Map<string, { readonly slotName: string; readonly part: string }>();
  const materialSlots: MeshMaterialSlot[] = [];

  for (const chunk of chunks) {
    const slotName = chunk.slot.slotName.trim();
    const existing = groupedBySlotName.get(slotName);
    if (existing === undefined) {
      const sourceKey = chunk.slot.sourceKey?.trim();
      if (sourceKey !== undefined && sourceKey.length > 0) {
        const conflict = seenSourceKeys.get(sourceKey);
        if (conflict !== undefined) {
          return err(
            modelingError(
              'model-precondition',
              `material slot sourceKey '${sourceKey}' is unique across distinct target material slots`,
              {
                part: chunk.part,
                slotName,
                sourceKey,
                conflictPart: conflict.part,
                conflictSlot: conflict.slotName,
              },
            ),
          );
        }
        seenSourceKeys.set(sourceKey, { slotName, part: chunk.part });
      }
      groupedBySlotName.set(slotName, { signature: chunk.bindingSignature, chunks: [chunk] });
      materialSlots.push({
        slotName,
        ...(chunk.slot.sourceKey === undefined ? {} : { sourceKey: chunk.slot.sourceKey }),
        ...(chunk.slot.defaultMaterial === undefined
          ? {}
          : { defaultMaterial: chunk.slot.defaultMaterial }),
      });
    } else if (existing.signature !== chunk.bindingSignature) {
      return err(
        modelingError(
          'model-precondition',
          `material slot '${slotName}' carries identical defaultMaterial and sourceKey across batched parts`,
          {
            part: chunk.part,
            slotName,
          },
        ),
      );
    } else {
      existing.chunks.push(chunk);
    }
  }

  return ok({
    groups: [...groupedBySlotName.values()].map((entry) => entry.chunks),
    materialSlots,
  });
}

/**
 * Batches multiple validated static part `MeshAsset`s into one material-grouped `MeshAsset`,
 * verifying local source indices, `triangle-list` topology, slot binding compatibility and
 * sourceKey uniqueness, channel parity (including ArrayBuffer and packed storages), and
 * absence of unsupported geometry-dependent attachments before merging.
 */
export function batchMeshDeliveryParts(
  parts: readonly MeshDeliveryPartInput[],
): Result<BatchedMeshDelivery, ModelingError> {
  if (parts.length === 0) {
    return err(modelingError('model-invalid-argument', 'parts must be non-empty'));
  }
  const collected = collectBatchChunks(parts);
  if (!collected.ok) return collected;
  const { chunks, preBatchRanges, channelStreams, totalVertices } = collected.value;

  const grouped = groupBatchChunksBySlot(chunks);
  if (!grouped.ok) return grouped;
  const { groups, materialSlots } = grouped.value;

  const totalIndices = chunks.reduce((sum, c) => sum + c.sourceCount, 0);
  const indices =
    totalVertices <= 65_535 ? new Uint16Array(totalIndices) : new Uint32Array(totalIndices);
  const submeshes: Submesh[] = [];
  const postByChunk = new Map<BatchChunk, readonly [number, number]>();
  let writeCursor = 0;
  let slotIndex = 0;

  for (const group of groups) {
    const subStart = writeCursor;
    for (const chunk of group) {
      const chunkPostStart = writeCursor;
      const srcIndices = chunk.sourceMesh.indices;
      for (let k = 0; k < chunk.sourceCount; k++) {
        const localIdx =
          srcIndices === undefined
            ? chunk.sourceStart + k
            : (srcIndices[chunk.sourceStart + k] as number);
        indices[writeCursor++] = chunk.vertexOffset + localIdx;
      }
      postByChunk.set(chunk, [chunkPostStart, writeCursor]);
    }
    submeshes.push({
      indexOffset: subStart,
      indexCount: writeCursor - subStart,
      vertexCount: totalVertices,
      topology: 'triangle-list',
      materialSlot: slotIndex++,
    });
  }

  const attributes: VertexAttributeMap = {};
  for (const [key, streams] of channelStreams.entries()) {
    Reflect.set(attributes, key, concatTypedStreams(streams));
  }
  const packed = packInterleavedVertexAttributes(attributes, totalVertices);
  if (!packed.ok) {
    return err(
      modelingError('model-degenerate', 'batched vertex attributes pack cleanly', {
        reason: packed.error.message,
      }),
    );
  }

  const partRanges: MeshPartRange[] = [];
  const rangeMap: MeshBatchRangeMapping[] = [];
  for (const chunk of chunks) {
    const postRange = postByChunk.get(chunk) ?? [0, 0];
    const slotName = chunk.slot.slotName.trim();
    partRanges.push({
      part: chunk.part,
      ...(chunk.segment === undefined ? {} : { segment: chunk.segment }),
      indexOffset: postRange[0],
      indexCount: postRange[1] - postRange[0],
    });
    rangeMap.push({
      part: chunk.part,
      ...(chunk.segment === undefined ? {} : { segment: chunk.segment }),
      material: slotName,
      preIndexRange: [chunk.preStart, chunk.preStart + chunk.sourceCount],
      postIndexRange: postRange,
    });
  }

  const mesh = withMeshAabb({
    kind: 'mesh',
    vertices: packed.value.vertices,
    indices,
    attributes,
    submeshes: [...submeshes],
    materialSlots: [...materialSlots],
  });

  return ok({ mesh, preBatchRanges, partRanges, rangeMap });
}
