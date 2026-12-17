import { evaluateVfxOracle, type VfxOracleInput } from '../evidence/oracle.js';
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

type Bounds6 = readonly [number, number, number, number, number, number];

interface VfxSubjectInspection {
  readonly subjectDigest: string;
  readonly programFingerprint: string;
  readonly emitterDigest: string;
  readonly sampleDigest: string;
  readonly boundsDigest: string;
  readonly computeDigest: string;
  readonly indirectDigest: string;
  readonly contactSheetDigest?: string;
  readonly authoredBounds: Bounds6;
}

type InspectionResult =
  | { readonly ok: true; readonly value: VfxSubjectInspection }
  | ReturnType<typeof subjectFailure>;

function emitterBoundsRange(bounds: unknown): readonly [number[], number[]] | undefined {
  if (!isRecord(bounds)) return undefined;
  if (bounds.kind === 'sphere') {
    const center = finiteVector(bounds.center, 3);
    const radius = bounds.radius;
    if (!center || typeof radius !== 'number' || !Number.isFinite(radius) || radius < 0)
      return undefined;
    return [center.map((v) => v - radius), center.map((v) => v + radius)];
  }
  if (bounds.kind !== 'aabb') return undefined;
  const lo = finiteVector(bounds.min, 3);
  const hi = finiteVector(bounds.max, 3);
  return lo && hi && lo.every((v, i) => v <= (hi[i] ?? v)) ? [lo, hi] : undefined;
}

function authoredBounds(emitters: readonly Record<string, unknown>[]): Bounds6 | undefined {
  let min = [Infinity, Infinity, Infinity];
  let max = [-Infinity, -Infinity, -Infinity];
  for (const emitter of emitters) {
    const range = emitterBoundsRange(emitter.bounds);
    if (range === undefined) return undefined;
    min = min.map((v, i) => Math.min(v, range[0][i] as number));
    max = max.map((v, i) => Math.max(v, range[1][i] as number));
  }
  const result = [...min, ...max];
  return result.every(Number.isFinite) ? (result as unknown as Bounds6) : undefined;
}

function matchesEmitterDefinition(emitter: Record<string, unknown>, definition: unknown): boolean {
  const id = nonEmptyString(emitter.id);
  const capacity = emitter.capacity;
  return (
    id !== undefined &&
    nonEmptyString(emitter.module) !== undefined &&
    typeof capacity === 'number' &&
    Number.isSafeInteger(capacity) &&
    capacity > 0 &&
    isRecord(emitter.backend) &&
    emitter.backend.required === 'gpu' &&
    isRecord(emitter.schedule) &&
    Array.isArray(emitter.renderers) &&
    isRecord(definition) &&
    definition.id === id &&
    definition.capacity === capacity
  );
}

function emitterDigests(emitters: readonly Record<string, unknown>[]) {
  const encode = (value: unknown) => {
    const json = JSON.stringify(value);
    return typeof json === 'string' && json.length > 0 ? json : undefined;
  };
  const emitterDigest = encode(
    emitters.map(({ id, module, capacity }) => ({ id, module, capacity })),
  );
  const sampleDigest = encode(emitters.map(({ id, schedule }) => ({ id, schedule })));
  const boundsDigest = encode(emitters.map(({ id, bounds }) => ({ id, bounds })));
  const indirectDigest = encode(
    emitters.map(({ id, renderers }) => ({
      id,
      renderers: (renderers as readonly unknown[])
        .filter(isRecord)
        .map((r) => ({ kind: r.kind, enabled: r.enabled ?? true })),
    })),
  );
  if (!emitterDigest || !sampleDigest || !boundsDigest || !indirectDigest) return undefined;
  return { emitterDigest, sampleDigest, boundsDigest, indirectDigest };
}

function validCookedProgram(asset: Record<string, unknown>) {
  const program = asset.program;
  const fingerprint = nonEmptyString(asset.programFingerprint);
  if (!isRecord(program) || program.format !== 'forgeax-vfx-program-5')
    return {
      ok: false as const,
      field: 'program',
      expected: 'a cooked forgeax-vfx-program-5 payload',
    };
  if (fingerprint === undefined || nonEmptyString(program.fingerprint) !== fingerprint)
    return {
      ok: false as const,
      field: 'programFingerprint',
      expected: 'non-empty authored VFX bounds',
    };
  return { ok: true as const, program, fingerprint };
}

export function inspectVfxSubject(input: ResourceSubject): InspectionResult {
  if (!isRecord(input.asset) || input.asset.kind !== 'particle-effect')
    return subjectKindMismatch(input, 'a ParticleEffectAsset with kind particle-effect');
  if (input.asset.schemaVersion !== 3)
    return invalidSubjectField(input.guid, 'schemaVersion', 'a schema-v3 ParticleEffectAsset');
  const cooked = validCookedProgram(input.asset);
  if (!cooked.ok) return invalidSubjectField(input.guid, cooked.field, cooked.expected);
  const rawEmitters = Array.isArray(cooked.program.emitters) ? cooked.program.emitters : [];
  const emitters = rawEmitters.filter(isRecord);
  const definitions = Array.isArray(input.asset.emitters) ? input.asset.emitters : [];
  if (
    emitters.length === 0 ||
    emitters.length !== rawEmitters.length ||
    definitions.length !== emitters.length
  )
    return invalidSubjectField(
      input.guid,
      'emitters',
      'the ParticleEffectAsset to publish matching cooked emitter definitions',
    );
  const badIndex = emitters.findIndex(
    (e, index) => !matchesEmitterDefinition(e, definitions[index]),
  );
  if (badIndex !== -1)
    return invalidSubjectField(
      input.guid,
      `emitters[${badIndex}]`,
      'each cooked emitter to match its ParticleEffectAsset definition',
    );
  const bounds = authoredBounds(emitters);
  if (bounds === undefined)
    return invalidSubjectField(
      input.guid,
      'program.emitters[].bounds',
      'finite authored VFX emitter bounds',
    );
  const digests = emitterDigests(emitters);
  if (digests === undefined)
    return invalidSubjectField(
      input.guid,
      'program.emitters',
      'the cooked VFX program to publish stable emitter, schedule, bounds, and renderer facts',
    );
  const ownerFacts = resolveOwnerFacts(input.asset, input.ownerFacts);
  const subjectDigest =
    nonEmptyString(input.asset.digest) ??
    nonEmptyString(input.digest) ??
    nonEmptyString(ownerFacts?.subjectDigest) ??
    cooked.fingerprint;
  const contactSheetDigest = nonEmptyString(ownerFacts?.contactSheetDigest);
  return {
    ok: true,
    value: {
      subjectDigest,
      programFingerprint: cooked.fingerprint,
      ...digests,
      computeDigest: cooked.fingerprint,
      ...(contactSheetDigest === undefined ? {} : { contactSheetDigest }),
      authoredBounds: bounds,
    },
  };
}

function validVfxTimeline(
  observation: NonNullable<ResourcePreviewInput['renderer']>['observation'],
) {
  if (observation === undefined) return undefined;
  const bounds = finiteVector(observation.authoredBounds, 6);
  const { seed, delta, timelineFrames } = observation;
  if (
    bounds === undefined ||
    typeof seed !== 'number' ||
    !Number.isFinite(seed) ||
    typeof delta !== 'number' ||
    !Number.isFinite(delta) ||
    delta <= 0 ||
    typeof timelineFrames !== 'number' ||
    !Number.isInteger(timelineFrames) ||
    timelineFrames <= 0
  )
    return undefined;
  return { bounds: bounds as unknown as Bounds6, seed, delta, timelineFrames };
}

export async function executeVfxPreview(args: ResourcePreviewArgs, input: ResourcePreviewInput) {
  const loaded = readResourceSubject(args.guid, input, 'vfx');
  if (!loaded.ok) return loaded;
  const inspected = inspectVfxSubject(loaded.value);
  if (!inspected.ok) return inspected;
  const ready = requireReadyRenderer(
    input,
    'shared World, Renderer, and VFX compute runtime',
    false,
  );
  if (!ready.ok) return ready;
  const { renderer, observation } = ready;
  if (renderer.vfx === undefined)
    return subjectFailure(
      'resource-preview-oracle-failed',
      'shared World, Renderer, and VFX compute runtime',
      { phase: 'renderer', runId: input.runId },
    );
  const timeline = validVfxTimeline(observation);
  if (timeline === undefined)
    return subjectFailure(
      'resource-preview-oracle-failed',
      'the VFX render observation to include authored bounds and timeline facts',
      { phase: 'renderer-observation', runId: input.runId },
    );
  const contactSheetDigest = nonEmptyString(observation.contactSheetDigest);
  const observed: VfxOracleInput['observed'] = {
    ...inspected.value,
    ...obsStrings(observation, [
      'subjectDigest',
      'programFingerprint',
      'emitterDigest',
      'sampleDigest',
      'boundsDigest',
      'computeDigest',
      'indirectDigest',
    ]),
    ...(contactSheetDigest === undefined ? {} : { contactSheetDigest }),
    authoredBounds: timeline.bounds,
    seed: timeline.seed,
    delta: timeline.delta,
    timelineFrames: timeline.timelineFrames,
    rendererHealthy: renderer.rendererReady && renderer.worldReady,
    dispatches: renderer.vfx.dispatches,
    indirectDraws: renderer.vfx.indirectDraws,
    subjectOutputs: renderer.vfx.subjectOutputs,
    nonBlackPixels: renderer.nonBlackPixels,
  };
  return finishPreviewResult(
    'vfx',
    args.guid,
    inspected.value.subjectDigest,
    input,
    evaluateVfxOracle({ requested: inspected.value, observed }),
    'the VFX compute and indirect observation to match the loaded owner facts',
    {
      authoredBounds: inspected.value.authoredBounds,
      timeline: { seed: timeline.seed, delta: timeline.delta, frames: timeline.timelineFrames },
    },
  );
}
