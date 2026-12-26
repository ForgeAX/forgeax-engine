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
  ])('keeps desktop device-default (%j) on high deferred with capacity 3 and 2048/4-cascade shadows', (facts, expectedProfileId) => {
    const plan = resolveEngineStartup({}, facts).unwrap();
    expect(plan.profileId).toBe(expectedProfileId);
    expect(plan.preset).toBe('high');
    expect(plan.rendering.profile.renderPath).toBe('deferred');
    expect(plan.sources['rendering.renderPath']).toBe('default-render-path.high');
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
    expect(projected.standardProfile?.renderPath).toBe('deferred');

    expect(
      resolveEngineStartup(
        { quality: { base: { kind: 'preset', preset: 'medium' } } },
        facts,
      ).unwrap().rendering.profile.renderPath,
    ).toBe('forward');
    expect(
      resolveEngineStartup({ quality: { base: { kind: 'preset', preset: 'low' } } }, facts).unwrap()
        .rendering.profile.renderPath,
    ).toBe('forward');
    expect(
      resolveEngineStartup(
        { quality: { base: { kind: 'preset', preset: 'epic' } } },
        facts,
      ).unwrap().rendering.profile.renderPath,
    ).toBe('deferred');
    expect(
      resolveEngineStartup(
        { quality: { base: { kind: 'preset', preset: 'cinematic' } } },
        facts,
      ).unwrap().rendering.profile.renderPath,
    ).toBe('deferred');
    expect(
      resolveEngineStartup({ renderPathByPreset: { high: 'forward' } }, facts).unwrap().rendering
        .profile.renderPath,
    ).toBe('forward');
    expect(
      resolveEngineStartup({}, { ...facts, runtime: 'wechat' }).unwrap().rendering.profile
        .renderPath,
    ).toBe('forward');
  });

  it.each([
    [{ platform: 'android' as const, runtime: 'browser' as const }, 'Android'],
    [{ platform: 'ios' as const, runtime: 'browser' as const }, 'IOS'],
    [{ platform: 'android' as const, runtime: 'native' as const }, 'Android'],
    [{ platform: 'ios' as const, runtime: 'native' as const }, 'IOS'],
  ])('defaults mobile device-default (%j) to medium (mobile table: 720px, 1024/1-cascade, AO off, capacity 2) while separating mobile high/epic from desktop', (facts, expectedProfileId) => {
    const plan = resolveEngineStartup({}, facts).unwrap();
    expect(plan.profileId).toBe(expectedProfileId);
    expect(plan.preset).toBe('medium');
    expect(plan.rendering.profile.forwardPrepass).toBe('auto');
    expect(plan.rendering.textureMipSkip).toBe(1);
    expect(plan.rendering.profile.directOutput).toBe(false);
    expect(plan.rendering.profile.ambientOcclusion).toMatchObject({
      enabled: false,
      method: 'ssao',
      levels: 0,
      maxQuality: 0,
    });
    expect(plan.rendering.profile.quality).toMatchObject({
      resolutionScale: 1,
      sceneShortSide: 720,
      defaultDirectionalShadowFilter: 'pcfMobile3',
      shadowMapSize: 1024,
      shadowCascades: 1,
      renderPipelineCapacity: 2,
      ambientOcclusion: { quality: 'medium', resolutionScale: 0.5 },
      postProcess: {
        eyeAdaptationQuality: 1,
        bloomQuality: 1,
        ambientOcclusionLevels: 0,
        lightShaftQuality: facts.platform === 'ios' ? 0 : 1,
      },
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
    expect(authored.rendering.profile.ambientOcclusion.enabled).toBe(false);
    expect(authored.rendering.profile.quality?.defaultDirectionalShadowFilter).toBeUndefined();
    expect(projectEngineStartup(authored).standardProfile).toMatchObject({
      renderPath: 'deferred',
      quality: { sceneShortSide: 720 },
    });

    // Mobile High != PC High (2 cascades, single-level 0.5x AO, bloom 2, forward)
    const explicitHigh = resolveEngineStartup(
      { quality: { base: { kind: 'preset', preset: 'high' } } },
      facts,
    ).unwrap();
    expect(explicitHigh.preset).toBe('high');
    expect(explicitHigh.rendering.profile.renderPath).toBe('forward');
    expect(explicitHigh.rendering.profile.ambientOcclusion).toMatchObject({
      enabled: true,
      levels: 1,
      maxQuality: 100,
    });
    expect(explicitHigh.rendering.textureMipSkip).toBe(0);
    expect(explicitHigh.rendering.profile.quality).toMatchObject({
      resolutionScale: 1,
      shadowMapSize: 2048,
      shadowCascades: 2,
      renderPipelineCapacity: 3,
      ambientOcclusion: { quality: 'high', resolutionScale: 0.5 },
      postProcess: {
        bloomQuality: 2,
        ambientOcclusionLevels: 1,
        lightShaftQuality: facts.platform === 'ios' ? 0 : 1,
      },
    });
    const projectedHigh = projectEngineStartup(explicitHigh, {
      execution: { bootstrap: 'https://example.test/bootstrap.js' },
    });
    expect(projectedHigh.execution?.diagnostics?.renderPipelineCapacity).toBe(3);

    // Mobile Epic != PC Epic (3 cascades, single-level 1.0x AO, bloom 3, forward)
    const explicitEpic = resolveEngineStartup(
      { quality: { base: { kind: 'preset', preset: 'epic' } } },
      facts,
    ).unwrap();
    expect(explicitEpic.preset).toBe('epic');
    expect(explicitEpic.rendering.profile.renderPath).toBe('forward');
    expect(explicitEpic.rendering.profile.quality).toMatchObject({
      shadowMapSize: 2048,
      shadowCascades: 3,
      ambientOcclusion: { quality: 'epic', resolutionScale: 1 },
      postProcess: {
        bloomQuality: 3,
        ambientOcclusionLevels: 1,
        lightShaftQuality: 1,
      },
    });
  });

  it.each([
    'low',
    'medium',
    'high',
    'epic',
    'cinematic',
  ] as const)('applies the mobile Forward AO ceiling at %s', (preset) => {
    const facts = { platform: 'android', runtime: 'native' } as const;
    const quality = { base: { kind: 'preset', preset } } as const;
    const mobileAoActive = preset === 'high' || preset === 'epic' || preset === 'cinematic';
    for (const rendering of [
      { ambientOcclusion: { enabled: true } },
      { ambientOcclusion: { method: 'ssao' as const, radius: 1 } },
      { profile: DEFAULT_STANDARD_PROFILE },
    ]) {
      const plan = resolveEngineStartup({ quality, settings: { rendering } }, facts).unwrap();
      const profile = plan.rendering.profile;
      expect(profile.ambientOcclusion.enabled).toBe(mobileAoActive);
      expect(profile.forwardPrepass).toBe('profile' in rendering ? true : 'auto');
      expect(profile.quality?.ambientOcclusion.resolutionScale).toBe(
        preset === 'epic' || preset === 'cinematic' ? 1 : 0.5,
      );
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

  it.each([
    ['android', 'browser'],
    ['android', 'native'],
    ['ios', 'browser'],
    ['ios', 'native'],
  ] as const)('limits requested screen effects by the effective groups on %s %s', (platform, runtime) => {
    const facts = { platform, runtime };
    const rendering = { ambientOcclusion: { enabled: true, radius: 1.5 }, contactShadows: true };
    const settings = { rendering };
    const base = { kind: 'preset', preset: 'low' } as const;
    const low = resolveEngineStartup({ quality: { base }, settings }, facts).unwrap();
    expect(low.settings.rendering).toMatchObject(rendering);
    expect(projectEngineStartup(low).standardProfile).toMatchObject({
      ambientOcclusion: { enabled: false },
      contactShadows: false,
      forwardPrepass: 'auto',
    });
    const custom = (groups: Record<string, string>) =>
      resolveEngineStartup({ settings, quality: { base, groups } }, facts).unwrap().rendering
        .profile;
    expect(custom({ shadows: 'low', ambientOcclusion: 'high' })).toMatchObject({
      quality: { shadowCascades: 1, shadowMapSize: 512 },
      contactShadows: false,
      ambientOcclusion: { enabled: true, radius: 1.5, levels: 1 },
    });
    expect(custom({ shadows: 'medium' })).toMatchObject({
      ambientOcclusion: { enabled: false },
      contactShadows: true,
    });
  });

  it('restores authored screen effects on a live return from Low without editing the scene', async () => {
    const config = {
      settings: {
        rendering: { ambientOcclusion: { enabled: true, radius: 1.5 }, contactShadows: true },
      },
    };
    const initial = resolveEngineStartup(config, { platform: 'ios', runtime: 'native' }).unwrap();
    const control = createEngineConfigurationControl(config, initial, {
      apply: async () => ok(undefined),
    });
    for (const preset of ['low', 'high', 'low'] as const) {
      const plan = (
        await control.setQuality({
          base: { kind: 'preset', preset },
          groups: { textures: 'medium' },
        })
      ).unwrap();
      expect(plan.rendering.profile).toMatchObject({
        ambientOcclusion: { enabled: preset === 'high', radius: 1.5 },
        contactShadows: preset === 'high',
      });
    }
  });

  it('propagates low -> high -> medium live quality transitions ( keeping textures fixed for hot apply )', async () => {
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
      shadowMapSize: 0,
      shadowCascades: 0,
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
    expect(high.rendering.profile.ambientOcclusion.enabled).toBe(true);
    expect(high.rendering.profile.quality).toMatchObject({
      resolutionScale: 1,
      shadowMapSize: 2048,
      shadowCascades: 2,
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
      shadowCascades: 1,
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
  it.each([
    'native',
    'browser',
  ] as const)('disables maps on Android Low until the shadows group opts in (%s)', (runtime) => {
    const device = { ...facts, runtime };
    const automatic = resolveEngineStartup({}, device).unwrap();
    expect(automatic.preset).toBe('low');
    expect(automatic.effectiveGroups.shadows).toBe('off');
    expect(automatic.rendering.profile.quality).toMatchObject({
      shadowMapSize: 0,
      shadowCascades: 0,
      sceneShortSide: 540,
    });
    const base = { kind: 'preset', preset: 'low' } as const;
    const requested = resolveEngineStartup(
      { quality: { base, groups: { shadows: 'low' } } },
      device,
    ).unwrap();
    expect(requested.preset).toBe('custom');
    expect(requested.effectiveGroups.shadows).toBe('low');
    expect(requested.rendering.profile.quality).toMatchObject({
      shadowMapSize: 512,
      shadowCascades: 1,
      defaultDirectionalShadowFilter: 'pcfMobile3',
    });
    expect(
      resolveEngineStartup({}, device, { base, groups: { shadows: 'low' } }).unwrap()
        .effectiveGroups.shadows,
    ).toBe('low');
    for (const other of [
      { platform: 'ios' },
      { platform: 'windows' },
      { platform: 'android', runtime: 'wechat' },
    ] as const) {
      expect(
        resolveEngineStartup({ quality: { base } }, other).unwrap().rendering.profile.quality
          ?.shadowCascades,
      ).toBe(1);
    }
  });
  it('honors project overrides, device ceilings and a live reset without reusing previous shadow settings', async () => {
    const definition = {
      deviceProfiles: [
        { id: 'android-game', extends: 'Android', defaults: { groups: { shadows: 'low' } } },
      ],
      deviceProfile: 'android-game',
    } as const;
    expect(resolveEngineStartup(definition, facts).unwrap().effectiveGroups.shadows).toBe('low');
    const plan = resolveEngineStartup({}, facts).unwrap();
    const control = createEngineConfigurationControl({}, plan, {
      apply: async () => ok(undefined),
    });
    const base = { kind: 'device-default' } as const;
    for (const shadows of ['low', 'off', 'low'] as const) {
      const change = (await control.setQuality({ base, groups: { shadows } })).unwrap();
      expect(change.rendering.profile.quality?.shadowCascades).toBe(shadows === 'off' ? 0 : 1);
    }
    expect((await control.setQuality({ base })).unwrap().effectiveGroups.shadows).toBe('off');
    const cap = resolveEngineStartup(
      {
        ...definition,
        deviceProfiles: [
          { ...definition.deviceProfiles[0], constraints: { maximumQuality: { shadows: 'off' } } },
        ],
        quality: { base, groups: { shadows: 'high' } },
      },
      facts,
    ).unwrap();
    expect(cap.requestedGroups.shadows).toBe('high');
    expect(cap.effectiveGroups.shadows).toBe('off');
    expect(cap.rendering.profile.quality?.shadowMapSize).toBe(0);
  });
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
