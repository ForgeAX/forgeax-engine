import { evaluateTsrCiExecutionLedger } from '@forgeax/engine-rhi-debug';
import { err } from '@forgeax/engine-types';
import { afterAll, describe, expect, it } from 'vitest';
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';
import { tsrFeedback } from './tsr-feedback';
import {
  buildObservedTsrCiLaneRecord,
  describeAdapterGpuBackend,
  getTsrCoreDegradationLedger,
  registerTsrCoreDegradationCases,
  registerTsrFeedbackCases,
  resolveCiJobName,
  resolveTsrProductSha,
  TSR_EXPECTED_COMPUTE_ENTRY_POINTS,
  TSR_EXPECTED_RASTER_ENTRY_POINTS,
} from './tsr-feedback-cases.fixture';

const isCoreProfile = process.env.FORGEAX_CI_CORE_VALIDATION === '1';

// Core motion & disocclusion degradation witnesses execute unconditionally in regular PR CI
// across BOTH compute and raster lanes so regressions cannot hide behind profile deferral.
describe('core compute TSR degradation gate', () =>
  registerTsrCoreDegradationCases(undefined, 'compute', isCoreProfile));

describe('core raster TSR degradation gate', () =>
  registerTsrCoreDegradationCases(undefined, 'raster', isCoreProfile));

if (!isCoreProfile) {
  registerTsrFeedbackCases();
}

describe('raster TSR', () => registerTsrFeedbackCases(undefined, 'raster'));

function assembleCurrentFeedbackLedger() {
  const core = getTsrCoreDegradationLedger();
  const observedGpuBackend = core[0]?.gpuBackend ?? 'webgpu:unknown-adapter';
  return [
    ...core,
    ...(isCoreProfile
      ? [
          {
            id: 'tsr-extended-compute-matrix',
            execution: 'compute' as const,
            executionChannel: 'compute' as const,
            required: false,
            status: 'skipped' as const,
            antialiasMode: 'tsr' as const,
            expectedFrames: 0,
            completedFrames: 0,
            gpuSubmissions: 0,
            drawSubmissions: 0,
            readbackSubmissions: 0,
            completedReadbacks: 0,
            jobName: resolveCiJobName(isCoreProfile),
            commitSha: resolveTsrProductSha(),
            deviceBackend: observedGpuBackend,
            gpuBackend: observedGpuBackend,
            expectedEntryPoints: TSR_EXPECTED_COMPUTE_ENTRY_POINTS,
            shaderEntryPoints: [],
            bindingSummary: 'compute:deferred-under-core-profile(0-draws)',
            requireStructuredMetadata: false,
            reason:
              'Deferred extended compute permutations under FORGEAX_CI_CORE_VALIDATION=1 while executing mandatory core compute+raster degradation gates',
          },
        ]
      : []),
  ];
}

describe('TSR CI execution ledger verification', () => {
  afterAll(() => {
    const ledger = assembleCurrentFeedbackLedger();
    const check = evaluateTsrCiExecutionLedger(ledger);
    const summary = {
      passed: check.passed,
      coreProfile: isCoreProfile,
      commitSha: resolveTsrProductSha(),
      workflowSha: process.env.GITHUB_SHA,
      jobName: resolveCiJobName(isCoreProfile),
      executedCount: check.executedCount,
      skippedCount: check.skippedCount,
      fallbackCount: check.fallbackCount,
      lanes: ledger.map((lane) => ({
        id: lane.id,
        status: lane.status,
        executionChannel: lane.executionChannel ?? lane.execution,
        gpuBackend: lane.gpuBackend ?? lane.deviceBackend,
        expectedFrames: lane.expectedFrames,
        completedFrames: lane.completedFrames,
        drawSubmissions: lane.drawSubmissions ?? lane.gpuSubmissions ?? 0,
        readbackSubmissions: lane.readbackSubmissions ?? 0,
        completedReadbacks: lane.completedReadbacks ?? 0,
        observedEntryPointCount: lane.shaderEntryPoints?.length ?? 0,
        shaderEntryPoints: lane.shaderEntryPoints,
        reason: lane.reason,
        bindingSummary: lane.bindingSummary,
      })),
    };
    process.stdout.write(`[tsr-feedback-ci-ledger] ${JSON.stringify(summary)}\n`);
    if (!check.passed) {
      throw new Error(`TSR CI execution ledger failed: ${check.failures.join('; ')}`);
    }
  });

  it('records observed telemetry for mandatory compute and raster degradation gates and rejects real-path execution faults', async () => {
    const ledger = getTsrCoreDegradationLedger();
    const byId = new Map(ledger.map((e) => [e.id, e]));
    for (const id of [
      'tsr-core-motion-sign-compute',
      'tsr-core-disocclusion-pixel-anim-compute',
      'tsr-core-motion-sign-raster',
      'tsr-core-disocclusion-pixel-anim-raster',
    ] as const) {
      const entry = byId.get(id);
      if (!entry) throw new Error(`missing required ledger entry: ${id}`);
      expect(entry.status).toBe('executed');
      expect(entry.completedFrames).toBe(entry.expectedFrames);
      expect(entry.drawSubmissions).toBe(entry.expectedDrawSubmissions);
      expect(entry.readbackSubmissions).toBeGreaterThanOrEqual(entry.expectedReadbacks ?? 1);
      expect(entry.completedReadbacks).toBeGreaterThanOrEqual(entry.expectedReadbacks ?? 1);
      expect(entry.gpuBackend).not.toBe(`dawn-${entry.execution}`);
      const expectedEntries =
        entry.execution === 'compute'
          ? TSR_EXPECTED_COMPUTE_ENTRY_POINTS
          : TSR_EXPECTED_RASTER_ENTRY_POINTS;
      for (const ep of expectedEntries) {
        expect(entry.shaderEntryPoints).toContain(ep);
      }
      expect(entry.bindingSummary).toContain('bg=');
    }

    // Real-path negative controls using live Dawn GPU rigs:
    const adapter = (await webgpu.rhi.requestAdapter()).unwrap();
    const gpuBackend = describeAdapterGpuBackend(adapter.info);
    const device = (await adapter.requestDevice()).unwrap();
    const pixels = Array.from({ length: 4 }, () => [0.5, 0.5, 0.5, 1]).flat();
    try {
      // Negative 1: Missing execution (rig created, 0 draw calls) -> ledger fails with 0 frames & 0 submissions
      const unexecutedRig = tsrFeedback(
        device,
        (d) => webgpu.createShaderModuleImmediate(device, d),
        4,
        4,
        'compact',
        'compute',
      );
      try {
        const unexecLane = buildObservedTsrCiLaneRecord({
          id: 'neg-missing-execution',
          executionChannel: 'compute',
          required: true,
          expectedFrames: 2,
          expectedDrawSubmissions: 2,
          expectedReadbacks: 1,
          expectedEntryPoints: TSR_EXPECTED_COMPUTE_ENTRY_POINTS,
          gpuBackend,
          coreProfile: isCoreProfile,
          rigs: [unexecutedRig.telemetry()],
          reason: 'Real-path negative: rig never executed draw()',
        });
        expect(unexecLane.completedFrames).toBe(0);
        expect(unexecLane.drawSubmissions).toBe(0);
        const res = evaluateTsrCiExecutionLedger([unexecLane]);
        expect(res.passed).toBe(false);
        expect(res.failures.some((f) => f.includes('required-lane-not-executed'))).toBe(true);
      } finally {
        unexecutedRig.dispose();
      }

      // Negative 2: Failed/missing GPU submission (queue.submit returns Err on real rig draw())
      const failingDevice = new Proxy(device, {
        get(target, key) {
          if (key === 'queue') {
            return new Proxy(target.queue, {
              get(qTarget, qKey) {
                if (qKey === 'submit') {
                  return () =>
                    err({
                      code: 'submit-failed',
                      message: 'injected submit failure for ledger gate test',
                    });
                }
                const val = Reflect.get(qTarget, qKey, qTarget);
                return typeof val === 'function' ? val.bind(qTarget) : val;
              },
            });
          }
          const val = Reflect.get(target, key, target);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
      const failedSubRig = tsrFeedback(
        failingDevice,
        (d) => webgpu.createShaderModuleImmediate(device, d),
        4,
        4,
        'compact',
        'compute',
      );
      try {
        expect(() => failedSubRig.draw(pixels)).toThrow();
        const tel = failedSubRig.telemetry();
        expect(tel.failedDrawSubmissions).toBe(1);
        expect(tel.drawSubmissions).toBe(0);
        expect(tel.completedFrames).toBe(0);
        const failLane = buildObservedTsrCiLaneRecord({
          id: 'neg-missing-submission',
          executionChannel: 'compute',
          required: true,
          expectedFrames: 1,
          expectedDrawSubmissions: 1,
          expectedReadbacks: 0,
          expectedEntryPoints: TSR_EXPECTED_COMPUTE_ENTRY_POINTS,
          gpuBackend,
          coreProfile: isCoreProfile,
          rigs: [tel],
          reason: 'Real-path negative: queue.submit failed',
        });
        const res = evaluateTsrCiExecutionLedger([failLane]);
        expect(res.passed).toBe(false);
        expect(res.failures.some((f) => f.includes('required-lane-frame-mismatch'))).toBe(true);
      } finally {
        failedSubRig.dispose();
      }

      // Negative 3: Wrong entry point compiled & executed on real Dawn GPU (`tsr_reconstruct_wrong_entry`)
      const wrongEntryRig = tsrFeedback(
        device,
        (d) => webgpu.createShaderModuleImmediate(device, d),
        4,
        4,
        'compact',
        'compute',
        'rgba8unorm',
        { reconstruct: 'tsr_reconstruct_wrong_entry' },
      );
      try {
        const frame = wrongEntryRig.draw(pixels);
        await wrongEntryRig.read(frame.color);
        const tel = wrongEntryRig.telemetry();
        expect(tel.drawSubmissions).toBe(1);
        expect(tel.completedReadbacks).toBe(1);
        expect(tel.observedEntryPoints).toContain('tsr_reconstruct_wrong_entry');
        expect(tel.observedEntryPoints).not.toContain('tsr_reconstruct');
        const wrongLane = buildObservedTsrCiLaneRecord({
          id: 'neg-wrong-entry-point',
          executionChannel: 'compute',
          required: true,
          expectedFrames: 1,
          expectedDrawSubmissions: 1,
          expectedReadbacks: 1,
          expectedEntryPoints: TSR_EXPECTED_COMPUTE_ENTRY_POINTS,
          gpuBackend,
          coreProfile: isCoreProfile,
          rigs: [tel],
          reason: 'Real-path negative: wrong reconstruct shader entry point executed',
        });
        const res = evaluateTsrCiExecutionLedger([wrongLane]);
        expect(res.passed).toBe(false);
        expect(
          res.failures.some((f) =>
            f.includes(
              'missing-expected-entry-point:lane=neg-wrong-entry-point,expected=tsr_reconstruct',
            ),
          ),
        ).toBe(true);
      } finally {
        wrongEntryRig.dispose();
      }

      // Red-line enforcement: accidental TAA/TAAU fallback must fail immediately
      const sampleCore = ledger[0];
      if (!sampleCore) throw new Error('expected at least one core ledger lane');
      expect(evaluateTsrCiExecutionLedger([{ ...sampleCore, antialiasMode: 'taa' }]).passed).toBe(
        false,
      );
      expect(evaluateTsrCiExecutionLedger([{ ...sampleCore, antialiasMode: 'taau' }]).passed).toBe(
        false,
      );
    } finally {
      webgpu.disposeDevice(device);
    }
  });
});
