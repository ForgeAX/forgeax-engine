import { evaluateTsrCiExecutionLedger } from '@forgeax/engine-rhi-debug';
import { afterAll, describe, expect, it } from 'vitest';
import {
  getTsrCoreDegradationLedger,
  registerTsrCoreDegradationCases,
  registerTsrFeedbackCases,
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

describe('TSR CI execution ledger verification', () => {
  afterAll(() => {
    const ledger = [
      ...getTsrCoreDegradationLedger(),
      ...(isCoreProfile
        ? [
            {
              id: 'tsr-extended-compute-matrix',
              execution: 'compute' as const,
              required: false,
              status: 'skipped' as const,
              antialiasMode: 'tsr' as const,
              expectedFrames: 0,
              completedFrames: 0,
              reason:
                'Deferred extended compute permutations under FORGEAX_CI_CORE_VALIDATION=1 while executing mandatory core compute+raster degradation gates',
            },
          ]
        : []),
    ];
    const check = evaluateTsrCiExecutionLedger(ledger);
    if (!check.passed) {
      throw new Error(`TSR CI execution ledger failed: ${check.failures.join('; ')}`);
    }
  });

  it('records executed status for mandatory compute and raster degradation gates', () => {
    const executedIds = new Set(
      getTsrCoreDegradationLedger()
        .filter((e) => e.status === 'executed')
        .map((e) => e.id),
    );
    expect(executedIds.has('tsr-core-motion-sign-compute')).toBe(true);
    expect(executedIds.has('tsr-core-disocclusion-pixel-anim-compute')).toBe(true);
    expect(executedIds.has('tsr-core-motion-sign-raster')).toBe(true);
    expect(executedIds.has('tsr-core-disocclusion-pixel-anim-raster')).toBe(true);
  });
});
