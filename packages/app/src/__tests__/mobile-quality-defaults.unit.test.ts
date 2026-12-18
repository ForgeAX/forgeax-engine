import { ok } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { resolveEngineStartup } from '../configuration';
import { createEngineConfigurationControl } from '../configuration-control';
import { projectEngineStartup } from '../configuration-core';

describe('mobile vs desktop device-default quality and preset propagation', () => {
  it.each([
    [{ platform: 'macos' as const, runtime: 'browser' as const }, 'Mac'],
    [{ platform: 'windows' as const, runtime: 'browser' as const }, 'Windows'],
    [{ platform: 'linux' as const, runtime: 'browser' as const }, 'Linux'],
    [{ platform: 'unknown' as const, runtime: 'browser' as const }, 'Default'],
  ])('keeps desktop device-default (%j) on high with capacity 3 and 2048/4-cascade shadows', (facts, expectedProfileId) => {
    const plan = resolveEngineStartup({}, facts).unwrap();
    expect(plan.profileId).toBe(expectedProfileId);
    expect(plan.preset).toBe('high');
    expect(plan.rendering.textureMipSkip).toBe(0);
    expect(plan.rendering.profile.directOutput).toBe(false);
    expect(plan.rendering.profile.forwardPrepass).toBe(true);
    expect(plan.rendering.profile.ambientOcclusion).toMatchObject({
      enabled: true,
      maxQuality: 100,
    });
    expect(plan.rendering.profile.quality).toMatchObject({
      resolutionScale: 1,
      shadowMapSize: 2048,
      shadowCascades: 4,
      renderPipelineCapacity: 3,
      ambientOcclusion: { quality: 'high', resolutionScale: 1 },
    });
    const projected = projectEngineStartup(plan, {
      execution: { bootstrap: 'https://example.test/bootstrap.js' },
    });
    expect(projected.execution?.diagnostics?.renderPipelineCapacity).toBe(3);
  });

  it.each([
    [{ platform: 'android' as const, runtime: 'browser' as const }, 'Android'],
    [{ platform: 'ios' as const, runtime: 'browser' as const }, 'IOS'],
  ])('defaults mobile device-default (%j) to medium (0.75x, 1024/2-cascade shadows, half-res AO, capacity 2) while allowing explicit high override', (facts, expectedProfileId) => {
    const plan = resolveEngineStartup({}, facts).unwrap();
    expect(plan.profileId).toBe(expectedProfileId);
    expect(plan.preset).toBe('medium');
    expect(plan.rendering.textureMipSkip).toBe(1);
    expect(plan.rendering.profile.directOutput).toBe(false);
    expect(plan.rendering.profile.ambientOcclusion).toMatchObject({
      enabled: true,
      maxQuality: 55,
    });
    expect(plan.rendering.profile.quality).toMatchObject({
      resolutionScale: 0.75,
      shadowMapSize: 1024,
      shadowCascades: 2,
      renderPipelineCapacity: 2,
      ambientOcclusion: { quality: 'medium', resolutionScale: 0.5 },
    });
    const projected = projectEngineStartup(plan, {
      execution: { bootstrap: 'https://example.test/bootstrap.js' },
    });
    expect(projected.execution?.diagnostics?.renderPipelineCapacity).toBe(2);

    const explicitHigh = resolveEngineStartup(
      { quality: { base: { kind: 'preset', preset: 'high' } } },
      facts,
    ).unwrap();
    expect(explicitHigh.preset).toBe('high');
    expect(explicitHigh.rendering.textureMipSkip).toBe(0);
    expect(explicitHigh.rendering.profile.quality).toMatchObject({
      resolutionScale: 1,
      shadowMapSize: 2048,
      shadowCascades: 4,
      renderPipelineCapacity: 3,
    });
    const projectedHigh = projectEngineStartup(explicitHigh, {
      execution: { bootstrap: 'https://example.test/bootstrap.js' },
    });
    expect(projectedHigh.execution?.diagnostics?.renderPipelineCapacity).toBe(3);
  });

  it('propagates low -> medium -> high live quality transitions ( keeping textures fixed for hot apply )', async () => {
    const initial = resolveEngineStartup({}, { platform: 'android', runtime: 'browser' }).unwrap();
    const appliedPlans: Array<
      ReturnType<typeof resolveEngineStartup> extends { ok: true; value: infer V } ? V : never
    > = [];
    const control = createEngineConfigurationControl({}, initial, {
      apply: async (plan) => {
        appliedPlans.push(plan as never);
        return ok(undefined);
      },
    });

    const low = (
      await control.setQuality({
        base: { kind: 'preset', preset: 'low' },
        groups: { textures: 'medium' },
      })
    ).unwrap();
    expect(low.rendering.profile.directOutput).toBe(true);
    expect(low.rendering.profile.forwardPrepass).toBe(false);
    expect(low.rendering.profile.ambientOcclusion.enabled).toBe(false);
    expect(low.rendering.profile.quality).toMatchObject({
      resolutionScale: 0.5,
      shadowMapSize: 512,
      shadowCascades: 1,
      renderPipelineCapacity: 2,
    });

    const high = (
      await control.setQuality({
        base: { kind: 'preset', preset: 'high' },
        groups: { textures: 'medium' },
      })
    ).unwrap();
    expect(high.rendering.profile.directOutput).toBe(false);
    expect(high.rendering.profile.forwardPrepass).toBe(true);
    expect(high.rendering.profile.ambientOcclusion).toMatchObject({
      enabled: true,
      maxQuality: 100,
    });
    expect(high.rendering.profile.quality).toMatchObject({
      resolutionScale: 1,
      shadowMapSize: 2048,
      shadowCascades: 4,
      renderPipelineCapacity: 3,
    });

    const restoredMedium = (
      await control.setQuality({ base: { kind: 'device-default' } })
    ).unwrap();
    expect(restoredMedium.preset).toBe('medium');
    expect(restoredMedium.rendering.profile.directOutput).toBe(false);
    expect(restoredMedium.rendering.profile.quality).toMatchObject({
      resolutionScale: 0.75,
      shadowMapSize: 1024,
      shadowCascades: 2,
      renderPipelineCapacity: 2,
    });
    expect(appliedPlans).toHaveLength(3);
  });
});
