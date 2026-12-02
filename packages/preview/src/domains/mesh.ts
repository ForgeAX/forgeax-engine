import { evaluateMeshOracle, type MeshOracleInput } from '../evidence/oracle.js';
import { isRecord } from '../host.js';
import {
  finishPreviewResult,
  finiteVector,
  invalidSubjectField,
  nonEmptyString,
  obsStrings,
  type ResourcePreviewArgs,
  type ResourcePreviewInput,
  type ResourceSubject,
  readResourceSubject,
  requireReadyRenderer,
  resolveOwnerFacts,
  subjectFailure,
  subjectKindMismatch,
} from './subject.js';

interface MeshSubjectInspection {
  readonly subjectDigest: string;
  readonly vertexDigest: string;
  readonly indexDigest: string;
  readonly submeshDigest: string;
  readonly aabbDigest: string;
  readonly aabb: readonly [number, number, number, number, number, number];
  readonly submeshCount: number;
  readonly materialSlotCount: number;
}

type InspectionResult =
  | { readonly ok: true; readonly value: MeshSubjectInspection }
  | ReturnType<typeof subjectFailure>;

function validAabb(
  raw: unknown,
): readonly [number, number, number, number, number, number] | undefined {
  const vec = finiteVector(raw instanceof Float32Array ? [...raw] : raw, 6);
  if (vec === undefined) return undefined;
  const [minX, minY, minZ, maxX, maxY, maxZ] = vec as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  return minX <= maxX && minY <= maxY && minZ <= maxZ
    ? [minX, minY, minZ, maxX, maxY, maxZ]
    : undefined;
}

export function inspectMeshSubject(input: ResourceSubject): InspectionResult {
  if (!isRecord(input.asset) || input.asset.kind !== 'mesh')
    return subjectKindMismatch(input, 'a MeshAsset with kind mesh');
  const rawAabb = input.asset.aabb;
  const aabbVec = finiteVector(rawAabb instanceof Float32Array ? [...rawAabb] : rawAabb, 6);
  if (aabbVec === undefined)
    return invalidSubjectField(input.guid, 'aabb', 'a finite six-value MeshAsset AABB');
  const aabb = validAabb(aabbVec);
  if (aabb === undefined)
    return invalidSubjectField(input.guid, 'aabb', 'a non-empty MeshAsset AABB');
  const { materialSlots: slots, submeshes } = input.asset;
  if (!Array.isArray(slots) || slots.length === 0)
    return invalidSubjectField(
      input.guid,
      'materialSlots',
      'every mesh submesh to have a material slot',
    );
  if (!Array.isArray(submeshes) || submeshes.length === 0)
    return invalidSubjectField(
      input.guid,
      'submeshes',
      'every MeshAsset to declare at least one submesh',
    );
  for (const submesh of submeshes) {
    if (!isRecord(submesh))
      return invalidSubjectField(input.guid, 'submeshes', 'each mesh submesh to be structured');
    const { materialSlot, indexOffset, indexCount } = submesh;
    if (
      typeof materialSlot !== 'number' ||
      materialSlot < 0 ||
      materialSlot >= slots.length ||
      typeof indexOffset !== 'number' ||
      typeof indexCount !== 'number' ||
      indexOffset < 0 ||
      indexCount <= 0
    )
      return invalidSubjectField(
        input.guid,
        'submeshes',
        'every submesh range and material slot to be valid',
      );
  }
  const asset = input.asset;
  const ownerFacts = resolveOwnerFacts(asset, input.ownerFacts);
  const str = (k: string) => nonEmptyString(asset[k] ?? ownerFacts?.[k]);
  const subjectDigest = nonEmptyString(asset.digest ?? input.digest ?? ownerFacts?.subjectDigest);
  const [vertexDigest, indexDigest, submeshDigest, aabbDigest] = [
    'vertexDigest',
    'indexDigest',
    'submeshDigest',
    'aabbDigest',
  ].map(str);
  if (!subjectDigest || !vertexDigest || !indexDigest || !submeshDigest || !aabbDigest)
    return invalidSubjectField(
      input.guid,
      'ownerFacts',
      'the MeshAsset owner to publish vertex, index, submesh, AABB, and subject digests',
    );
  return {
    ok: true,
    value: {
      subjectDigest,
      vertexDigest,
      indexDigest,
      submeshDigest,
      aabbDigest,
      aabb,
      submeshCount: submeshes.length,
      materialSlotCount: slots.length,
    },
  };
}

export async function executeMeshPreview(args: ResourcePreviewArgs, input: ResourcePreviewInput) {
  const loaded = readResourceSubject(args.guid, input, 'mesh');
  if (!loaded.ok) return loaded;
  const inspected = inspectMeshSubject(loaded.value);
  if (!inspected.ok) return inspected;
  const ready = requireReadyRenderer(input);
  if (!ready.ok) return ready;
  const { renderer, observation: obs } = ready;
  const aabb = validAabb(obs.aabb);
  const { submeshCount, materialSlotCount } = obs;
  if (
    aabb === undefined ||
    typeof submeshCount !== 'number' ||
    typeof materialSlotCount !== 'number'
  ) {
    return subjectFailure(
      'resource-preview-oracle-failed',
      'the rendered mesh observation to include AABB and material-slot facts',
      { phase: 'renderer-observation', runId: input.runId },
    );
  }
  const observed: MeshOracleInput['observed'] = {
    ...inspected.value,
    ...obsStrings(obs, [
      'subjectDigest',
      'vertexDigest',
      'indexDigest',
      'submeshDigest',
      'aabbDigest',
    ]),
    aabb,
    submeshCount,
    materialSlotCount,
    rendererHealthy: renderer.rendererReady && renderer.worldReady,
    drawCalls: renderer.drawCalls,
    nonBlackPixels: renderer.nonBlackPixels,
  };
  return finishPreviewResult(
    'mesh',
    args.guid,
    inspected.value.subjectDigest,
    input,
    evaluateMeshOracle({ requested: inspected.value, observed }),
    'the rendered mesh observation to match the loaded owner facts',
  );
}
