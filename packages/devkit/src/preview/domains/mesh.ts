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

type Aabb6 = readonly [number, number, number, number, number, number];

interface MeshSubjectInspection {
  readonly subjectDigest: string;
  readonly vertexDigest: string;
  readonly indexDigest: string;
  readonly submeshDigest: string;
  readonly aabbDigest: string;
  readonly aabb: Aabb6;
  readonly submeshCount: number;
  readonly materialSlotCount: number;
}

type InspectionResult =
  | { readonly ok: true; readonly value: MeshSubjectInspection }
  | ReturnType<typeof subjectFailure>;

function validAabb(raw: unknown): Aabb6 | undefined {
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

function isValidSubmesh(submesh: unknown, slotCount: number): boolean {
  if (!isRecord(submesh)) return false;
  const { materialSlot, indexOffset, indexCount } = submesh;
  return (
    typeof materialSlot === 'number' &&
    materialSlot >= 0 &&
    materialSlot < slotCount &&
    typeof indexOffset === 'number' &&
    indexOffset >= 0 &&
    typeof indexCount === 'number' &&
    indexCount > 0
  );
}

function readMeshDigests(asset: Record<string, unknown>, input: ResourceSubject) {
  const ownerFacts = resolveOwnerFacts(asset, input.ownerFacts);
  const str = (key: string) => nonEmptyString(asset[key] ?? ownerFacts?.[key]);
  const subjectDigest = nonEmptyString(asset.digest ?? input.digest ?? ownerFacts?.subjectDigest);
  const [vertexDigest, indexDigest, submeshDigest, aabbDigest] = [
    'vertexDigest',
    'indexDigest',
    'submeshDigest',
    'aabbDigest',
  ].map(str);
  if (!subjectDigest || !vertexDigest || !indexDigest || !submeshDigest || !aabbDigest)
    return undefined;
  return { subjectDigest, vertexDigest, indexDigest, submeshDigest, aabbDigest };
}

export function inspectMeshSubject(input: ResourceSubject): InspectionResult {
  if (!isRecord(input.asset) || input.asset.kind !== 'mesh')
    return subjectKindMismatch(input, 'a MeshAsset with kind mesh');
  const aabb = validAabb(input.asset.aabb);
  if (aabb === undefined)
    return invalidSubjectField(input.guid, 'aabb', 'a finite non-empty six-value MeshAsset AABB');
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
  if (!submeshes.every((submesh) => isValidSubmesh(submesh, slots.length)))
    return invalidSubjectField(
      input.guid,
      'submeshes',
      'every submesh range and material slot to be valid',
    );
  const digests = readMeshDigests(input.asset, input);
  if (digests === undefined)
    return invalidSubjectField(
      input.guid,
      'ownerFacts',
      'the MeshAsset owner to publish vertex, index, submesh, AABB, and subject digests',
    );
  return {
    ok: true,
    value: {
      ...digests,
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
  )
    return subjectFailure(
      'resource-preview-oracle-failed',
      'the rendered mesh observation to include AABB and material-slot facts',
      { phase: 'renderer-observation', runId: input.runId },
    );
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
