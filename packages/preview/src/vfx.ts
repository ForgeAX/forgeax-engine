import type { SnapshotRef, ToolContribution, ToolSubjectRef } from '@forgeax/engine-tool-runtime';
import { nativePreviewPlugin, nativePreviewTool } from './domains/subject.js';
import { executeVfxPreview } from './domains/vfx.js';
import {
  createPreviewContribution,
  enginePreviewDescriptor,
  isNonemptyString,
  isRecord,
  isSafeInteger,
  type PreviewDomainRunner,
  previewArgsSchema,
} from './host.js';

export interface VfxBinding {
  readonly guid: string;
  readonly effectDigest: string;
}

export interface VfxSimulationInput {
  readonly seed: number;
  readonly deltaSeconds: number;
  readonly frames: number;
}

export interface VfxPreviewRequest {
  readonly subject: ToolSubjectRef;
  readonly snapshot: SnapshotRef;
  readonly binding: VfxBinding;
  readonly simulation: VfxSimulationInput;
}

export interface VfxPreviewReport {
  readonly kind: 'vfx';
  readonly bindingGuid: string;
  readonly seed: number;
  readonly deltaSeconds: number;
  readonly frames: number;
  readonly computeSteps: number;
  readonly drawCalls: number;
  readonly subjectOutputDigest: string;
  readonly deterministicDigest: string;
  readonly captureNonBlackPixels: number;
}

const vfxPreviewArgsSchema = previewArgsSchema<VfxPreviewRequest>(
  'ParticleEffectAsset',
  ['guid', 'effectDigest'],
  (request) => {
    const { effectDigest } = request.binding;
    const sim = request.simulation;
    if (
      !isNonemptyString(effectDigest) ||
      !isRecord(sim) ||
      !isSafeInteger(sim.seed) ||
      typeof sim.deltaSeconds !== 'number' ||
      sim.deltaSeconds <= 0 ||
      !Number.isFinite(sim.deltaSeconds) ||
      !isSafeInteger(sim.frames) ||
      sim.frames < 1 ||
      sim.frames > 240
    )
      return { ok: false, error: 'expected a bound effect and bounded deterministic timeline' };
    return {
      ok: true,
      value: {
        ...request,
        binding: { guid: request.subject.guid, effectDigest },
        simulation: { seed: sim.seed, deltaSeconds: sim.deltaSeconds, frames: sim.frames },
      },
    };
  },
  { simulation: ['seed', 'deltaSeconds', 'frames'] },
);

export const vfxPreviewDescriptor = enginePreviewDescriptor(
  'vfx',
  'Preview particle effect asset',
  'ParticleEffectAsset',
  'Runs a fixed-seed particle compute/draw timeline and captures its subject output.',
  vfxPreviewArgsSchema,
);

export function vfxDeterministicDigest(request: VfxPreviewRequest): string {
  return `sha256:vfx:${request.binding.effectDigest}:${request.simulation.seed}:${request.simulation.deltaSeconds}:${request.simulation.frames}`;
}

export function createVfxPreviewContribution(
  runner?: PreviewDomainRunner<VfxPreviewRequest, VfxPreviewReport>,
): ToolContribution<VfxPreviewRequest, unknown> {
  return createPreviewContribution('vfx', vfxPreviewDescriptor, runner, (request, report) => {
    const expectedDigest = vfxDeterministicDigest(request);
    const sim = request.simulation;
    return report.bindingGuid !== request.subject.guid ||
      report.seed !== sim.seed ||
      report.deltaSeconds !== sim.deltaSeconds ||
      report.frames !== sim.frames ||
      report.computeSteps !== sim.frames ||
      report.drawCalls !== sim.frames ||
      report.subjectOutputDigest.length === 0 ||
      report.deterministicDigest !== expectedDigest ||
      report.captureNonBlackPixels <= 0
      ? {
          expected:
            'the effect binding, fixed simulation input, compute/draw steps, and subject output to agree',
          hint: 'Reject stale seed/delta reports and captures without a subject output.',
          detail: {
            requestGuid: request.subject.guid,
            reportBindingGuid: report.bindingGuid,
            expectedDigest,
            actualDigest: report.deterministicDigest,
            computeSteps: report.computeSteps,
            drawCalls: report.drawCalls,
          },
        }
      : undefined;
  });
}

export const vfxPreview = nativePreviewTool('vfx', executeVfxPreview);
export const vfxPreviewPlugin = nativePreviewPlugin('vfx', vfxPreview);
export default vfxPreviewPlugin;
