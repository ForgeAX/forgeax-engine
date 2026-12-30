import { evaluateTemporalUpscalerCiExecutionLedger } from '@forgeax/engine-rhi-debug';
import { err } from '@forgeax/engine-types';
import { afterAll, describe, expect, it } from 'vitest';
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';
import { temporalUpscalerFeedback } from './temporal-upscaler-feedback';
import {
  buildObservedTemporalUpscalerCiLaneRecord,
  describeAdapterGpuBackend,
  getTemporalUpscalerCoreDegradationLedger,
  registerTemporalUpscalerCoreDegradationCases,
  registerTemporalUpscalerFeedbackCases,
  resolveCiJobName,
  resolveTemporalUpscalerProductSha,
  TEMPORAL_UPSCALER_EXPECTED_COMPUTE_ENTRY_POINTS,
  TEMPORAL_UPSCALER_EXPECTED_RASTER_ENTRY_POINTS,
} from './temporal-upscaler-feedback-cases.fixture';

const isCoreProfile = process.env.FORGEAX_CI_CORE_VALIDATION === '1';

// Core motion & disocclusion degradation witnesses execute unconditionally in regular PR CI
// across BOTH compute and raster lanes so regressions cannot hide behind profile deferral.
describe('core compute TemporalUpscaler degradation gate', () =>
  registerTemporalUpscalerCoreDegradationCases(undefined, 'compute', isCoreProfile));

describe('core raster TemporalUpscaler degradation gate', () =>
  registerTemporalUpscalerCoreDegradationCases(undefined, 'raster', isCoreProfile));

if (!isCoreProfile) {
  registerTemporalUpscalerFeedbackCases();
}

describe('raster TemporalUpscaler', () =>
  registerTemporalUpscalerFeedbackCases(undefined, 'raster'));

function assembleCurrentFeedbackLedger() {
  const core = getTemporalUpscalerCoreDegradationLedger();
  const observedGpuBackend = core[0]?.gpuBackend ?? 'webgpu:unknown-adapter';
  return [
    ...core,
    ...(isCoreProfile
      ? [
          {
            id: 'temporal-upscaler-extended-compute-matrix',
            execution: 'compute' as const,
            executionChannel: 'compute' as const,
            required: false,
            status: 'skipped' as const,
            antialiasMode: 'temporal-upscaler' as const,
            expectedFrames: 0,
            completedFrames: 0,
            gpuSubmissions: 0,
            drawSubmissions: 0,
            readbackSubmissions: 0,
            completedReadbacks: 0,
            jobName: resolveCiJobName(isCoreProfile),
            commitSha: resolveTemporalUpscalerProductSha(),
            deviceBackend: observedGpuBackend,
            gpuBackend: observedGpuBackend,
            expectedEntryPoints: TEMPORAL_UPSCALER_EXPECTED_COMPUTE_ENTRY_POINTS,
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

describe('TemporalUpscaler CI execution ledger verification', () => {
  afterAll(() => {
    const ledger = assembleCurrentFeedbackLedger();
    const check = evaluateTemporalUpscalerCiExecutionLedger(ledger);
    const summary = {
      passed: check.passed,
      coreProfile: isCoreProfile,
      commitSha: resolveTemporalUpscalerProductSha(),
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
    process.stdout.write(`[temporal-upscaler-feedback-ci-ledger] ${JSON.stringify(summary)}\n`);
    if (!check.passed) {
      throw new Error(`TemporalUpscaler CI execution ledger failed: ${check.failures.join('; ')}`);
    }
  });

  it('records observed telemetry for mandatory compute and raster degradation gates and rejects real-path execution faults', async () => {
    const ledger = getTemporalUpscalerCoreDegradationLedger();
    const byId = new Map(ledger.map((e) => [e.id, e]));
    for (const id of [
      'temporal-upscaler-core-motion-sign-compute',
      'temporal-upscaler-core-disocclusion-pixel-anim-compute',
      'temporal-upscaler-core-motion-sign-raster',
      'temporal-upscaler-core-disocclusion-pixel-anim-raster',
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
          ? TEMPORAL_UPSCALER_EXPECTED_COMPUTE_ENTRY_POINTS
          : TEMPORAL_UPSCALER_EXPECTED_RASTER_ENTRY_POINTS;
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
      const unexecutedRig = temporalUpscalerFeedback(
        device,
        (d) => webgpu.createShaderModuleImmediate(device, d),
        4,
        4,
        'compact',
        'compute',
      );
      try {
        const unexecLane = buildObservedTemporalUpscalerCiLaneRecord({
          id: 'neg-missing-execution',
          executionChannel: 'compute',
          required: true,
          expectedFrames: 2,
          expectedDrawSubmissions: 2,
          expectedReadbacks: 1,
          expectedEntryPoints: TEMPORAL_UPSCALER_EXPECTED_COMPUTE_ENTRY_POINTS,
          gpuBackend,
          coreProfile: isCoreProfile,
          rigs: [unexecutedRig.telemetry()],
          reason: 'Real-path negative: rig never executed draw()',
        });
        expect(unexecLane.completedFrames).toBe(0);
        expect(unexecLane.drawSubmissions).toBe(0);
        const res = evaluateTemporalUpscalerCiExecutionLedger([unexecLane]);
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
      const failedSubRig = temporalUpscalerFeedback(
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
        const failLane = buildObservedTemporalUpscalerCiLaneRecord({
          id: 'neg-missing-submission',
          executionChannel: 'compute',
          required: true,
          expectedFrames: 1,
          expectedDrawSubmissions: 1,
          expectedReadbacks: 0,
          expectedEntryPoints: TEMPORAL_UPSCALER_EXPECTED_COMPUTE_ENTRY_POINTS,
          gpuBackend,
          coreProfile: isCoreProfile,
          rigs: [tel],
          reason: 'Real-path negative: queue.submit failed',
        });
        const res = evaluateTemporalUpscalerCiExecutionLedger([failLane]);
        expect(res.passed).toBe(false);
        expect(res.failures.some((f) => f.includes('required-lane-frame-mismatch'))).toBe(true);
      } finally {
        failedSubRig.dispose();
      }

      // Negative 3: Wrong entry point compiled & executed on real Dawn GPU (`temporal_upscaler_reconstruct_wrong_entry`)
      const wrongEntryRig = temporalUpscalerFeedback(
        device,
        (d) => webgpu.createShaderModuleImmediate(device, d),
        4,
        4,
        'compact',
        'compute',
        'rgba8unorm',
        { reconstruct: 'temporal_upscaler_reconstruct_wrong_entry' },
      );
      try {
        const frame = wrongEntryRig.draw(pixels);
        await wrongEntryRig.read(frame.color);
        const tel = wrongEntryRig.telemetry();
        expect(tel.drawSubmissions).toBe(1);
        expect(tel.completedReadbacks).toBe(1);
        expect(tel.observedEntryPoints).toContain('temporal_upscaler_reconstruct_wrong_entry');
        expect(tel.observedEntryPoints).not.toContain('temporal_upscaler_reconstruct');
        const wrongLane = buildObservedTemporalUpscalerCiLaneRecord({
          id: 'neg-wrong-entry-point',
          executionChannel: 'compute',
          required: true,
          expectedFrames: 1,
          expectedDrawSubmissions: 1,
          expectedReadbacks: 1,
          expectedEntryPoints: TEMPORAL_UPSCALER_EXPECTED_COMPUTE_ENTRY_POINTS,
          gpuBackend,
          coreProfile: isCoreProfile,
          rigs: [tel],
          reason: 'Real-path negative: wrong reconstruct shader entry point executed',
        });
        const res = evaluateTemporalUpscalerCiExecutionLedger([wrongLane]);
        expect(res.passed).toBe(false);
        expect(
          res.failures.some((f) =>
            f.includes(
              'missing-expected-entry-point:lane=neg-wrong-entry-point,expected=temporal_upscaler_reconstruct',
            ),
          ),
        ).toBe(true);
      } finally {
        wrongEntryRig.dispose();
      }

      // Red-line enforcement: accidental TAA/TAAU fallback must fail immediately
      const sampleCore = ledger[0];
      if (!sampleCore) throw new Error('expected at least one core ledger lane');
      expect(
        evaluateTemporalUpscalerCiExecutionLedger([{ ...sampleCore, antialiasMode: 'taa' }]).passed,
      ).toBe(false);
      expect(
        evaluateTemporalUpscalerCiExecutionLedger([{ ...sampleCore, antialiasMode: 'taau' }])
          .passed,
      ).toBe(false);
    } finally {
      webgpu.disposeDevice(device);
    }
  });
});
