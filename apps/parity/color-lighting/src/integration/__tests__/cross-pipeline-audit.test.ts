import { describe, expect, it } from 'vitest';
import type { ObservationCapture } from '../../capture/attachment-readback';
import type { CrossPipelineAuditInput, PipelineAuditObservation } from '../../report/status';
import { auditCrossPipelineEvidence } from '../../report/status';

const REQUIRED_SIZE = { width: 1, height: 1 } as const;

function capture(kind: ObservationCapture['kind'], seed: number, pipelineId: PipelineAuditObservation['pipelineId']): ObservationCapture {
  return {
    kind,
    status: 'ready',
    bytes: new Uint8Array([seed, seed + 1]),
    format: kind === 'linearHdr' ? 'rgba16float' : 'rgba8unorm',
    size: REQUIRED_SIZE,
    rawHash: `${kind}-${pipelineId}-${seed}`,
    frameId: 3,
    pipelineId,
    backendId: 'dawn',
  };
}

function makeObservation(
  pipelineId: PipelineAuditObservation['pipelineId'],
  seed: number,
): PipelineAuditObservation {
  return {
    caseId: 'direct-directional',
    pipelineId,
    evidence: {
      linearHdr: capture('linearHdr', seed, pipelineId),
      finalDisplay: capture('finalDisplay', seed + 2, pipelineId),
    },
    semantic: 'linear-hdr',
    source: 'live-producer',
    copySrc: true,
    lifetime: 'active',
    size: REQUIRED_SIZE,
    normalization: {
      authorityId: 'threeR184SquaredWindow',
      intensityScale: 1,
      rangeModel: 'squared-finite',
      coneModel: 'radians-to-degrees',
    },
  };
}

function makeAuditInput(): CrossPipelineAuditInput {
  return {
    caseId: 'direct-directional',
    size: REQUIRED_SIZE,
    missingPipelineIds: [],
    forward: makeObservation('forgeax::standard', 1),
    deferred: makeObservation('forgeax::standard', 11),
  };
}

describe('cross-pipeline evidence audit', () => {
  it('accepts independent live forward and deferred producer evidence', () => {
    expect(auditCrossPipelineEvidence(makeAuditInput())).toMatchObject({
      ok: true,
      missingPipelineIds: [],
      firstDivergence: { owner: 'cross-pipeline', metric: 'linearHdr.rawHash' },
    });
  });

  it.each([
    ['missing pipeline', (input: CrossPipelineAuditInput) => ({ ...input, missingPipelineIds: ['forgeax::standard'] })],
    ['COPY_SRC removal', (input: CrossPipelineAuditInput) => ({ ...input, forward: { ...input.forward, copySrc: false } })],
    ['stale lifetime', (input: CrossPipelineAuditInput) => ({ ...input, deferred: { ...input.deferred, lifetime: 'retired' as const } })],
    ['replay substitution', (input: CrossPipelineAuditInput) => ({ ...input, deferred: { ...input.deferred, source: 'replay' as const } })],
    ['same producer evidence', (input: CrossPipelineAuditInput) => ({ ...input, deferred: input.forward })],
    ['guessed multiplier', (input: CrossPipelineAuditInput) => ({ ...input, forward: { ...input.forward, normalization: { ...input.forward.normalization, intensityScale: 2 } } })],
    ['unsquared curve', (input: CrossPipelineAuditInput) => ({ ...input, deferred: { ...input.deferred, normalization: { ...input.deferred.normalization, rangeModel: 'unsquared' as const } } })],
    ['bad format', (input: CrossPipelineAuditInput) => ({ ...input, forward: { ...input.forward, evidence: { ...input.forward.evidence, linearHdr: { ...input.forward.evidence.linearHdr, format: 'rgba8unorm' } } } })],
    ['bad size', (input: CrossPipelineAuditInput) => ({ ...input, deferred: { ...input.deferred, size: { width: 2, height: 1 } } })],
    ['self comparison', (input: CrossPipelineAuditInput) => ({ ...input, deferred: input.forward })],
  ])('%s fails closed', (_name, mutate) => {
    const result = auditCrossPipelineEvidence(mutate(makeAuditInput()));
    expect(result.ok).toBe(false);
    expect(result.reasons.length).toBeGreaterThan(0);
  });
});
