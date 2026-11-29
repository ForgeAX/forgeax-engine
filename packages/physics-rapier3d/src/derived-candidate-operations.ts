import type {
  DerivedPhysicsCandidate,
  DerivedPhysicsError,
  PhysicsWorld,
} from '@forgeax/engine-physics';
import { err } from '@forgeax/engine-types';
import type { DerivedBodySource, DerivedCandidateRecord } from './derived-candidate-records.js';

export function resolveAdmissionCredentials(
  derivedCandidates: Map<string, import('./derived-candidate-records.js').DerivedCandidateRecord>,
  physicsOwner: object,
  readBackendGeneration: () => number,
  candidates: readonly DerivedPhysicsCandidate[],
  records: DerivedCandidateRecord[],
  sources: Map<number, DerivedBodySource>,
  constraints: Set<string>,
  invalid: (reason: string) => DerivedPhysicsError,
): ReturnType<NonNullable<PhysicsWorld['admitDerivedShapeCandidates']>> | undefined {
  for (const candidate of candidates) {
    const record = derivedCandidates.get(candidate.candidateId);
    if (
      record === undefined ||
      candidate.owner !== physicsOwner ||
      candidate.generation !== readBackendGeneration() ||
      record.state !== 'ready'
    )
      return err(invalid('batch member is not a current prepared candidate'));
    if (sources.has(record.input.entity)) return err(invalid('duplicate body'));
    for (const constraint of record.input.constraints ?? []) {
      if (constraints.has(constraint.id)) return err(invalid('duplicate constraint update'));
      constraints.add(constraint.id);
    }
    records.push(record);
    sources.set(record.input.entity, {
      sourceKey: record.input.sourceKey,
      revision: record.input.revision,
    });
  }

  return undefined;
}
