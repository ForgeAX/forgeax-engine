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

interface VfxSubjectInspection {
  readonly subjectDigest: string;
  readonly programFingerprint: string;
  readonly emitterDigest: string;
  readonly sampleDigest: string;
  readonly boundsDigest: string;
  readonly computeDigest: string;
  readonly indirectDigest: string;
  readonly contactSheetDigest?: string;
  readonly authoredBounds: readonly [number, number, number, number, number, number];
}

type InspectionResult =
  | { readonly ok: true; readonly value: VfxSubjectInspection }
  | ReturnType<typeof subjectFailure>;

function authoredBounds(
  emitters: readonly Record<string, unknown>[],
): readonly [number, number, number, number, number, number] | undefined {
  let min = [Infinity, Infinity, Infinity];
  let max = [-Infinity, -Infinity, -Infinity];
  for (const emitter of emitters) {
    const bounds = emitter.bounds;
    if (!isRecord(bounds) || typeof bounds.kind !== 'string') return undefined;
    let lo: number[] | undefined;
    let hi: number[] | undefined;
    if (bounds.kind === 'sphere') {
      const center = finiteVector(bounds.center, 3);
      const radius = bounds.radius;
      if (
        center === undefined ||
        typeof radius !== 'number' ||
        !Number.isFinite(radius) ||
        radius < 0
      )
        return undefined;
      lo = center.map((v) => v - radius);
      hi = center.map((v) => v + radius);
    } else if (bounds.kind === 'aabb') {
      lo = finiteVector(bounds.min, 3);
      hi = finiteVector(bounds.max, 3);
      if (lo === undefined || hi === undefined || lo.some((v, i) => v > (hi?.[i] ?? v)))
        return undefined;
    } else {
      return undefined;
    }
    min = min.map((v, i) => Math.min(v, lo[i] as number));
    max = max.map((v, i) => Math.max(v, hi[i] as number));
  }
  const result = [...min, ...max];
  return result.every(Number.isFinite)
    ? (result as unknown as readonly [number, number, number, number, number, number])
    : undefined;
}

function jsonDigest(value: unknown): string | undefined {
  const encoded = JSON.stringify(value);
  return typeof encoded === 'string' && encoded.length > 0 ? encoded : undefined;
}

export function inspectVfxSubject(input: ResourceSubject): InspectionResult {
  if (!isRecord(input.asset) || input.asset.kind !== 'particle-effect')
    return subjectKindMismatch(input, 'a ParticleEffectAsset with kind particle-effect');
  if (input.asset.schemaVersion !== 3)
    return invalidSubjectField(input.guid, 'schemaVersion', 'a schema-v3 ParticleEffectAsset');
  const program = input.asset.program;
  const programFingerprint = nonEmptyString(input.asset.programFingerprint);
  if (!isRecord(program) || program.format !== 'forgeax-vfx-program-5')
    return invalidSubjectField(input.guid, 'program', 'a cooked forgeax-vfx-program-5 payload');
  if (
    programFingerprint === undefined ||
    nonEmptyString(program.fingerprint) !== programFingerprint
  )
    return invalidSubjectField(input.guid, 'programFingerprint', 'non-empty authored VFX bounds');
  const rawEmitters = Array.isArray(program.emitters) ? program.emitters : [];
  const emitters = rawEmitters.filter(isRecord);
  const definitions = Array.isArray(input.asset.emitters)
    ? input.asset.emitters.filter(isRecord)
    : [];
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
  for (const [index, emitter] of emitters.entries()) {
    const id = nonEmptyString(emitter.id);
    const capacity = emitter.capacity;
    if (
      id === undefined ||
      nonEmptyString(emitter.module) === undefined ||
      typeof capacity !== 'number' ||
      !Number.isSafeInteger(capacity) ||
      capacity <= 0 ||
      !isRecord(emitter.backend) ||
      emitter.backend.required !== 'gpu' ||
      !isRecord(emitter.schedule) ||
      !Array.isArray(emitter.renderers) ||
      !isRecord(definitions[index]) ||
      definitions[index].id !== id ||
      definitions[index].capacity !== capacity
    )
      return invalidSubjectField(
        input.guid,
        `emitters[${index}]`,
        'each cooked emitter to match its ParticleEffectAsset definition',
      );
  }
  const bounds = authoredBounds(emitters);
  if (bounds === undefined)
    return invalidSubjectField(
      input.guid,
      'program.emitters[].bounds',
      'finite authored VFX emitter bounds',
    );
  const [emitterDigest, sampleDigest, boundsDigest, indirectDigest] = [
    emitters.map(({ id, module, capacity }) => ({ id, module, capacity })),
    emitters.map(({ id, schedule }) => ({ id, schedule })),
    emitters.map(({ id, bounds: emitterBounds }) => ({ id, bounds: emitterBounds })),
    emitters.map(({ id, renderers }) => ({
      id,
      renderers: (renderers as readonly unknown[])
        .filter(isRecord)
        .map((r) => ({ kind: r.kind, enabled: r.enabled ?? true })),
    })),
  ].map(jsonDigest);
  if (!emitterDigest || !sampleDigest || !boundsDigest || !indirectDigest)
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
    programFingerprint;
  const contactSheetDigest = nonEmptyString(ownerFacts?.contactSheetDigest);
  return {
    ok: true,
    value: {
      subjectDigest,
      programFingerprint,
      emitterDigest,
      sampleDigest,
      boundsDigest,
      computeDigest: programFingerprint,
      indirectDigest,
      ...(contactSheetDigest === undefined ? {} : { contactSheetDigest }),
      authoredBounds: bounds,
    },
  };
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
  const runtime = renderer.vfx;
  if (runtime === undefined) {
    return subjectFailure(
      'resource-preview-oracle-failed',
      'shared World, Renderer, and VFX compute runtime',
      { phase: 'renderer', runId: input.runId },
    );
  }
  const bounds = finiteVector(observation.authoredBounds, 6);
  const { seed, delta, timelineFrames } = observation;
  if (
    bounds === undefined ||
    typeof seed !== 'number' ||
    typeof delta !== 'number' ||
    typeof timelineFrames !== 'number' ||
    !Number.isInteger(timelineFrames) ||
    timelineFrames <= 0 ||
    !Number.isFinite(seed) ||
    !Number.isFinite(delta) ||
    delta <= 0
  ) {
    return subjectFailure(
      'resource-preview-oracle-failed',
      'the VFX render observation to include authored bounds and timeline facts',
      { phase: 'renderer-observation', runId: input.runId },
    );
  }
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
    authoredBounds: bounds as unknown as readonly [number, number, number, number, number, number],
    seed,
    delta,
    timelineFrames,
    rendererHealthy: renderer.rendererReady && renderer.worldReady,
    dispatches: runtime.dispatches,
    indirectDraws: runtime.indirectDraws,
    subjectOutputs: runtime.subjectOutputs,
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
      timeline: { seed, delta, frames: timelineFrames },
    },
  );
}
