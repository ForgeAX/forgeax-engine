import { World } from '@forgeax/engine-ecs';
import type { RhiCaps } from '@forgeax/engine-rhi';
import { err, ok } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { RenderFeatureStageFailedError } from '../errors/render';
import { createRenderFeatureHost } from '../features/host';
import type { RenderFeature } from '../features/types';
import { runSingleViewFeatureFrame } from './single-view-feature-fixture';

const caps = (compute: boolean): Readonly<RhiCaps> => ({ compute }) as unknown as RhiCaps;

function gatedFeature(): RenderFeature<{ readonly frame: number }> {
  return {
    identity: 'synthetic.gated',
    requiredCapabilities: ['compute'],
    extract: ({ frameNumber }) => ok({ frame: frameNumber }),
    plan: () =>
      ok({
        work: [
          {
            scope: { view: 'main' },
            resources: [
              {
                kind: 'fullscreen-program' as const,
                name: 'synthetic.gated.program',
                source: 'synthetic',
              },
            ],
            passes: [],
          },
        ],
      }),
  };
}

describe('render feature diagnostics and capability gate', () => {
  it('notifies only lifecycle projection changes and stops after unsubscribe', () => {
    const host = createRenderFeatureHost([gatedFeature()]).unwrap();
    let notifications = 0;
    const unsubscribe = host.subscribeDiagnostics(() => {
      notifications += 1;
    });

    expect(host.setStatus('synthetic.gated', 'active')).toEqual(ok(undefined));
    expect(notifications).toBe(0);

    expect(host.setStatus('synthetic.gated', 'disabled')).toEqual(ok(undefined));
    expect(notifications).toBe(1);
    expect(host.setStatus('synthetic.gated', 'active')).toEqual(ok(undefined));
    expect(notifications).toBe(2);

    unsubscribe();
    expect(host.setStatus('synthetic.gated', 'disabled')).toEqual(ok(undefined));
    expect(notifications).toBe(2);
  });

  it('isolates a throwing diagnostics observer from renderer lifecycle changes', () => {
    const host = createRenderFeatureHost([gatedFeature()]).unwrap();
    let healthyNotifications = 0;
    host.subscribeDiagnostics(() => {
      throw new Error('observer failed');
    });
    host.subscribeDiagnostics(() => {
      healthyNotifications += 1;
    });

    expect(host.setStatus('synthetic.gated', 'disabled')).toEqual(ok(undefined));
    expect(host.diagnostics()[0]?.status).toBe('disabled');
    expect(healthyNotifications).toBe(1);
    expect(() => host.dispose()).not.toThrow();
  });

  it('installs a late feature once and keeps identity conflicts explicit', () => {
    const host = createRenderFeatureHost([]).unwrap();
    const feature = gatedFeature();
    expect(host.install(feature)).toEqual(ok(undefined));
    expect(host.install(feature)).toEqual(ok(undefined));
    expect(host.size).toBe(1);
    expect(host.install(gatedFeature())).toMatchObject({
      ok: false,
      error: { code: 'render-feature-registration-conflict' },
    });
    expect(
      runSingleViewFeatureFrame(host, {
        world: new World(),
        frameNumber: 1,
        caps: caps(true),
      }).stageEvents,
    ).toHaveLength(2);
  });

  it('disables without a capability and re-enables only after recover re-evaluation', () => {
    const host = createRenderFeatureHost([gatedFeature()]).unwrap();
    const first = runSingleViewFeatureFrame(host, {
      world: new World(),
      frameNumber: 1,
      caps: caps(false),
    });

    expect(first.stageEvents).toEqual([
      { featureIdentity: 'synthetic.gated', order: 0, stage: 'extract' },
      { featureIdentity: 'synthetic.gated', order: 0, stage: 'plan' },
    ]);
    expect(first.errors).toHaveLength(1);
    expect(first.errors[0]?.code).toBe('render-feature-capability-missing');
    expect(host.diagnostics()[0]?.status).toBe('disabled');

    const stillDisabled = runSingleViewFeatureFrame(host, {
      world: new World(),
      frameNumber: 2,
      caps: caps(true),
    });
    expect(stillDisabled.stageEvents).toEqual([]);

    expect(host.recover({ frameNumber: 3, caps: caps(true) })).toEqual(ok(undefined));
    expect(host.diagnostics()[0]?.status).toBe('active');
    expect(
      runSingleViewFeatureFrame(host, {
        world: new World(),
        frameNumber: 3,
        caps: caps(true),
      }).stageEvents,
    ).toHaveLength(2);
  });

  it('detaches retained cleanup failures while preserving the original stage exception', () => {
    const host = createRenderFeatureHost([gatedFeature()]).unwrap();
    const cause = new Error('prepare failed');
    const cleanup = { featureIdentity: 'synthetic.gated', order: 0, code: 'retire-failed' };
    const cleanupFailures = [cleanup];
    host
      .setStatus(cleanup.featureIdentity, 'failed', {
        code: 'render-feature-stage-failed',
        expected: 'prepare succeeds',
        hint: 'retry',
        detail: {
          featureIdentity: cleanup.featureIdentity,
          order: 0,
          stage: 'plan',
          recovery: 'next-frame',
          cause,
          cleanupFailures,
        },
      })
      .unwrap();
    const latest = host.diagnostics()[0]?.latestError;
    cleanup.code = 'changed-after-publication';
    cleanupFailures.length = 0;
    expect(latest?.code).toBe('render-feature-stage-failed');
    if (latest?.code !== 'render-feature-stage-failed') throw Error('stage failure missing');
    expect(latest.detail.cause).toBe(cause);
    expect(latest.detail.cleanupFailures?.[0]?.code).toBe('retire-failed');
    expect(Object.isFrozen(latest.detail.cleanupFailures?.[0])).toBe(true);
    expect(host.diagnostics()[0]?.latestError).toEqual(latest);
    host.dispose();
  });

  it('replaces the latest stage failure after retry and returns deep readonly snapshots', () => {
    let shouldFail = true;
    const feature: RenderFeature<{ readonly ready: true }> = {
      identity: 'synthetic.latest-error',
      extract: () => ok({ ready: true }),
      plan: () => {
        if (shouldFail) {
          return err(
            new RenderFeatureStageFailedError('synthetic.latest-error', 0, 'plan', 'next-frame'),
          );
        }
        return ok({ work: [{ scope: { view: 'main' }, resources: [], passes: [] }] });
      },
    };
    const host = createRenderFeatureHost([feature]).unwrap();

    runSingleViewFeatureFrame(host, {
      world: new World(),
      frameNumber: 1,
      caps: caps(true),
    });
    const failed = host.diagnostics();
    expect(failed[0]?.latestError?.code).toBe('render-feature-stage-failed');
    expect(Object.isFrozen(failed)).toBe(true);
    expect(Object.isFrozen(failed[0])).toBe(true);
    expect(Object.isFrozen(failed[0]?.latestError)).toBe(true);
    expect(Object.isFrozen(failed[0]?.latestError?.detail)).toBe(true);

    shouldFail = false;
    runSingleViewFeatureFrame(host, {
      world: new World(),
      frameNumber: 2,
      caps: caps(true),
    });
    expect(host.diagnostics()[0]?.status).toBe('active');
    expect(host.diagnostics()[0]?.latestError).toBeUndefined();
  });
});
