import { DEFAULT_STANDARD_PROFILE } from '@forgeax/engine-render';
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
    expect(plan.rendering.profile.quality?.defaultDirectionalShadowFilter).toBeUndefined();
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
    [{ platform: 'android' as const, runtime: 'native' as const }, 'Android'],
    [{ platform: 'ios' as const, runtime: 'native' as const }, 'IOS'],
  ])('defaults mobile device-default (%j) to medium (720px, 1024/2-cascade shadows, opt-in AO, capacity 2) while allowing explicit high override', (facts, expectedProfileId) => {
    const plan = resolveEngineStartup({}, facts).unwrap();
    expect(plan.profileId).toBe(expectedProfileId);
    expect(plan.preset).toBe('medium');
    expect(plan.rendering.profile.forwardPrepass).toBe('auto');
    expect(plan.rendering.textureMipSkip).toBe(1);
    expect(plan.rendering.profile.directOutput).toBe(false);
    expect(plan.rendering.profile.ambientOcclusion).toMatchObject({
      enabled: false,
      method: 'ssao',
    });
    expect(plan.rendering.profile.quality).toMatchObject({
      resolutionScale: 1,
      sceneShortSide: 720,
      defaultDirectionalShadowFilter: 'pcfMobile3',
      shadowMapSize: 1024,
      shadowCascades: 2,
      renderPipelineCapacity: 2,
      ambientOcclusion: { quality: 'medium', resolutionScale: 0.5 },
    });
    const projected = projectEngineStartup(plan, {
      execution: { bootstrap: 'https://example.test/bootstrap.js' },
    });
    expect(projected.execution?.diagnostics?.renderPipelineCapacity).toBe(2);
    expect(projected.standardProfile?.renderPath).toBe('forward');

    const medium = { base: { kind: 'preset', preset: 'medium' } } as const;
    const selected = resolveEngineStartup({ quality: medium }, facts).unwrap();
    expect(projectEngineStartup(selected).standardProfile?.renderPath).toBe('forward');
    const authored = resolveEngineStartup(
      { quality: medium, settings: { rendering: { renderPath: 'deferred' } } },
      facts,
    ).unwrap();
    expect(authored.rendering.profile.ambientOcclusion.enabled).toBe(true);
    expect(authored.rendering.profile.quality?.defaultDirectionalShadowFilter).toBeUndefined();
    expect(projectEngineStartup(authored).standardProfile).toMatchObject({
      renderPath: 'deferred',
      quality: { sceneShortSide: 720 },
    });

    const explicitHigh = resolveEngineStartup(
      { quality: { base: { kind: 'preset', preset: 'high' } } },
      facts,
    ).unwrap();
    expect(explicitHigh.preset).toBe('high');
    expect(explicitHigh.rendering.profile.ambientOcclusion.enabled).toBe(false);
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

  it.each([
    'low',
    'medium',
    'high',
  ] as const)('honors explicit mobile Forward AO at %s', (preset) => {
    const facts = { platform: 'android', runtime: 'native' } as const;
    const quality = { base: { kind: 'preset', preset } } as const;
    for (const rendering of [
      { ambientOcclusion: { enabled: true } },
      { ambientOcclusion: { method: 'ssao' as const, radius: 1 } },
      { profile: DEFAULT_STANDARD_PROFILE },
    ]) {
      const plan = resolveEngineStartup({ quality, settings: { rendering } }, facts).unwrap();
      const profile = plan.rendering.profile;
      expect(profile.ambientOcclusion.enabled).toBe(true);
      expect(profile.forwardPrepass).toBe('profile' in rendering ? true : 'auto');
      expect(profile.quality?.ambientOcclusion.resolutionScale).toBe(preset === 'high' ? 1 : 0.5);
    }
    const disabled = resolveEngineStartup(
      {
        quality,
        settings: { rendering: { ambientOcclusion: { enabled: false } } },
      },
      facts,
    ).unwrap();
    expect(disabled.rendering.profile.ambientOcclusion.enabled).toBe(false);
  });

  it.each([
    'low',
    'medium',
    'high',
  ] as const)('keeps explicit PrePass policy across mobile %s budgets', (preset) => {
    const quality = { base: { kind: 'preset', preset } } as const;
    const facts = { platform: 'android', runtime: 'native' } as const;
    for (const forwardPrepass of [true, false, 'auto'] as const) {
      const plan = resolveEngineStartup(
        {
          quality,
          settings: { rendering: { forwardPrepass } },
        },
        facts,
      ).unwrap();
      expect(projectEngineStartup(plan).standardProfile?.forwardPrepass).toBe(forwardPrepass);
    }
    const off = resolveEngineStartup(
      {
        quality,
        settings: { rendering: { forwardPrepass: false, ambientOcclusion: { enabled: true } } },
      },
      facts,
    ).unwrap();
    expect(off.rendering.profile.ambientOcclusion.enabled).toBe(false);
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
    expect(low.rendering.profile.directOutput).toBe(false);
    expect(low.rendering.profile.forwardPrepass).toBe('auto');
    expect(low.rendering.profile.ambientOcclusion.enabled).toBe(false);
    expect(low.rendering.profile.quality).toMatchObject({
      resolutionScale: 1,
      sceneShortSide: 540,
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
    expect(high.rendering.profile.forwardPrepass).toBe('auto');
    expect(high.rendering.profile.ambientOcclusion.enabled).toBe(false);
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
    expect(restoredMedium.rendering.profile.renderPath).toBe('forward');
    expect(restoredMedium.rendering.profile.directOutput).toBe(false);
    expect(restoredMedium.rendering.profile.quality).toMatchObject({
      resolutionScale: 1,
      sceneShortSide: 720,
      shadowMapSize: 1024,
      shadowCascades: 2,
      renderPipelineCapacity: 2,
    });
    expect(appliedPlans).toHaveLength(3);
  });
});

describe('hardware recommendations are defaults only', () => {
  const facts = {
    platform: 'android',
    runtime: 'native',
    gpuFamily: 'Adreno (TM) 613',
    memoryGiB: 6,
    logicalCores: 8,
    graphicsBackend: 'gles',
  } as const;
  it('uses hardware, not model or FPS, and preserves desktop and unknown defaults', () => {
    expect(resolveEngineStartup({}, facts).unwrap().preset).toBe('low');
    expect(resolveEngineStartup({}, { ...facts, platform: 'windows' }).unwrap().preset).toBe(
      'high',
    );
    expect(
      resolveEngineStartup({}, { platform: 'android', model: 'Adreno 613' }).unwrap().preset,
    ).toBe('medium');
    expect(resolveEngineStartup({}, { platform: 'ios', memoryGiB: 2 }).unwrap().preset).toBe('low');
    expect(
      resolveEngineStartup(
        {},
        { platform: 'android', graphicsBackend: 'webgl2', logicalCores: 4 },
      ).unwrap().preset,
    ).toBe('low');
    expect(
      resolveEngineStartup(
        {},
        { platform: 'android', graphicsBackend: 'webgl2', logicalCores: 8 },
      ).unwrap().preset,
    ).toBe('medium');
  });
  it('prioritizes explicit startup code, then saved preferences, and supports later explicit changes', async () => {
    const high = { base: { kind: 'preset', preset: 'high' } } as const;
    const medium = { base: { kind: 'preset', preset: 'medium' } } as const;
    expect(resolveEngineStartup({}, facts, medium).unwrap().preset).toBe('medium');
    const definition = { quality: high };
    const plan = resolveEngineStartup(definition, facts, medium).unwrap();
    expect(plan.preset).toBe('high');
    const control = createEngineConfigurationControl(definition, plan, {
      apply: async () => ok(undefined),
    });
    expect(
      (await control.setQuality({ ...medium, groups: { textures: 'high' } })).unwrap()
        .effectiveGroups.shadows,
    ).toBe('medium');
  });
});

it('merges only explicit project groups over a saved selection', () => {
  const plan = resolveEngineStartup(
    { quality: { base: { kind: 'device-default' }, groups: { shadows: 'high' } } },
    { platform: 'android', memoryGiB: 2 },
    { base: { kind: 'preset', preset: 'medium' }, groups: { shadows: 'low', textures: 'high' } },
  ).unwrap();
  expect(plan.effectiveGroups).toMatchObject({
    shadows: 'high',
    textures: 'high',
    resolution: 'medium',
  });
  expect(plan.sources['quality.shadows']).toBe('project-group');
  expect(plan.sources['quality.textures']).toBe('user-group');
});

it('does not replace custom device defaults or classify unknown hardware by backend alone', () => {
  const facts = { platform: 'android', graphicsBackend: 'gles' } as const;
  expect(resolveEngineStartup({}, facts).unwrap().preset).toBe('medium');
  expect(
    resolveEngineStartup(
      {
        deviceProfiles: [
          {
            id: 'custom',
            extends: 'Android',
            priority: 1,
            match: { graphicsBackend: 'gles' },
            defaults: { preset: 'high' },
          },
        ],
      },
      { ...facts, memoryGiB: 2 },
    ).unwrap().preset,
  ).toBe('high');
  expect(resolveEngineStartup({}, { ...facts, logicalCores: 0 }).ok).toBe(false);
});

it('preserves final composition on Android Low and retains authored direct output', () => {
  const facts = { platform: 'android', runtime: 'native', gpuFamily: 'Adreno (TM) 613' } as const;
  const plan = resolveEngineStartup({}, facts).unwrap();
  expect(plan.rendering.profile).toMatchObject({
    directOutput: false,
    quality: { resolutionScale: 1, sceneShortSide: 540 },
  });
  const authored = {
    ...DEFAULT_STANDARD_PROFILE,
    renderPath: 'forward' as const,
    directOutput: true,
  };
  expect(
    resolveEngineStartup({ settings: { rendering: { profile: authored } } }, facts).unwrap()
      .rendering.profile.directOutput,
  ).toBe(true);
});

it('keeps an authored scene size ahead of mobile defaults, including explicit zero', () => {
  for (const cap of [0, 600]) {
    const p = resolveEngineStartup(
      { settings: { rendering: { view: { maxRenderShortSide: cap } } } },
      { platform: 'android', runtime: 'browser', memoryGiB: 2 },
    ).unwrap();
    expect(p.rendering.profile.quality?.sceneShortSide).toBe(cap || undefined);
    expect(p.rendering.profile.quality?.resolutionScale).toBe(1);
  }
});
