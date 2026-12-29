import { DEFAULT_STANDARD_PROFILE } from '@forgeax/engine-render';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { QUALITY_LEVELS, resolveEngineStartup } from '../configuration';
import { createEngineConfigurationControl } from '../configuration-control';
import {
  createEngineConfigurationStore,
  GLOBAL_ILLUMINATION_QUALITY_LEVELS,
} from '../configuration-core';

const ios = { platform: 'ios', model: 'ExamplePhone' } as const;
const definition = {
  settings: { simulation: { time: { fixedDeltaSeconds: 1 / 60 } } },
  deviceProfiles: [
    {
      id: 'game-ios',
      extends: 'IOS',
      defaults: { preset: 'high', groups: { reflections: 'medium' } },
      settings: { audio: { host: { maxCachedBytes: 16 * 1024 * 1024 } } },
    },
    {
      id: 'example-phone',
      extends: 'game-ios',
      match: { platform: 'ios', model: 'ExamplePhone' },
      priority: 10,
      defaults: { groups: { shadows: 'low' } },
      settings: { assets: { assetBudgetBytes: 64 * 1024 * 1024 } },
    },
  ],
} as const;

describe('engine startup configuration', () => {
  it('follows live shading changes for local exposure without changing the render path', async () => {
    const config = { quality: { base: { kind: 'device-default' } } } as const;
    const initial = resolveEngineStartup(config, {
      platform: 'macos',
      runtime: 'browser',
    }).unwrap();
    expect(initial.rendering.profile.quality?.postProcess?.defaultLocalExposureContrastScale).toBe(
      0.8,
    );
    const values: Array<number | undefined> = [];
    const control = createEngineConfigurationControl(config, initial, {
      apply: async (next) => {
        expect(next.rendering.profile.renderPath).toBe(initial.rendering.profile.renderPath);
        values.push(next.rendering.profile.quality?.postProcess?.defaultLocalExposureContrastScale);
        return ok(undefined);
      },
    });
    for (const groups of [
      { shadows: 'low' },
      { shading: 'low' },
      { shading: 'high' },
      { shading: 'medium' },
    ] as const) {
      (await control.setQuality({ base: config.quality.base, groups })).unwrap();
    }
    expect(values).toEqual([0.8, undefined, 0.8, undefined]);
    control.dispose();
  });

  it('keeps local exposure opt-in on mobile, WeChat and unidentified hosts at every shading level', () => {
    for (const facts of [
      ios,
      { platform: 'android' },
      { ...ios, runtime: 'wechat' },
      { platform: 'unknown' },
    ] as const) {
      for (const shading of QUALITY_LEVELS) {
        const plan = resolveEngineStartup(
          { quality: { base: { kind: 'device-default' }, groups: { shading } } },
          facts,
        ).unwrap();
        expect(
          plan.rendering.profile.quality?.postProcess?.defaultLocalExposureContrastScale,
        ).toBeUndefined();
      }
    }
  });

  it('resolves the preset path before mobile defaults and does not couple it to individual groups', () => {
    const config = {
      renderPathByPreset: { low: 'forward', medium: 'forward', high: 'deferred' },
    } as const;
    const choose = (preset: 'low' | 'medium' | 'high') =>
      resolveEngineStartup(config, ios, {
        base: { kind: 'preset', preset },
        groups: { shading: 'high' },
      }).unwrap().rendering.profile;
    expect(choose('low')).toMatchObject({ renderPath: 'forward', forwardPrepass: 'auto' });
    expect(choose('medium').renderPath).toBe('forward');
    expect(choose('high').renderPath).toBe('deferred');
    expect(choose('high').forwardPrepass).toBe(DEFAULT_STANDARD_PROFILE.forwardPrepass);
    expect(resolveEngineStartup({ renderPathByPreset: { high: 'auto' } }, ios).ok).toBe(false);
    expect(resolveEngineStartup({ renderPathByPreset: { ultra: 'forward' } }, ios).ok).toBe(false);
    const forced = { settings: { rendering: { renderPath: 'deferred' } } };
    expect(
      resolveEngineStartup({ ...config, ...forced }, ios).unwrap().rendering.profile.renderPath,
    ).toBe('deferred');
  });

  it('persists a path switch for recreation even when texture budgets match', async () => {
    const config = { renderPathByPreset: { high: 'deferred' } } as const;
    const initial = resolveEngineStartup(config, ios).unwrap();
    let stored: string | undefined;
    const store = createEngineConfigurationStore({
      read: () => stored,
      write: (bytes) => {
        stored = bytes;
      },
    });
    let calls = 0;
    const control = createEngineConfigurationControl(config, initial, {
      store,
      apply: async () => {
        calls++;
        return ok(undefined);
      },
    });
    const change = await control.setQuality({
      base: { kind: 'preset', preset: 'high' },
      groups: { textures: initial.effectiveGroups.textures },
    });
    expect(change.ok ? undefined : change.error.code).toBe('configuration-recreate-required');
    expect(calls).toBe(0);
    expect(control.inspect().applied).toBe(initial);
    expect(control.inspect().pendingRestart?.rendering.profile.renderPath).toBe('deferred');
    const next = resolveEngineStartup(
      config,
      ios,
      await store.read(),
      initial.revision + 1,
    ).unwrap();
    expect(next.rendering.profile.renderPath).toBe('deferred');
    control.adoptStartupPlan(next);
    expect(control.inspect().pendingRestart).toBeUndefined();
    control.dispose();
  });

  it('resolves the named project AO settings independently from quality', () => {
    const defaultPlan = resolveEngineStartup({}, ios).unwrap();
    expect(defaultPlan.rendering.profile.ambientOcclusion).toMatchObject({
      enabled: false,
      method: 'ssao',
    });
    // On iOS, Mobile scalability enables single-level AO from High upward (IOSScalability.ini @2/@3).
    const enabled = resolveEngineStartup(
      {
        quality: { base: { kind: 'preset', preset: 'high' } },
        settings: { rendering: { ambientOcclusion: { method: 'gtao' } } },
      },
      ios,
    ).unwrap();
    expect(enabled.rendering.profile.ambientOcclusion).toMatchObject({
      enabled: true,
      method: 'gtao',
    });
  });

  it('projects atmosphere, subsurface, output, and volumetric fog policies from settings.rendering', () => {
    const startup = resolveEngineStartup(
      {
        settings: {
          rendering: {
            renderPath: 'forward',
            atmosphereLutModel: 'ue5-desktop',
            outputContract: 'standard-output-v2',
            subsurfaceQuality: 'low',
            volumetricFog: { quality: 'low', depth: 48, tileSize: 16 },
          },
        },
        quality: { base: { kind: 'device-default' } },
      },
      ios,
    ).unwrap();
    expect(startup.rendering.profile).toMatchObject({
      renderPath: 'forward',
      atmosphereLutModel: 'ue5-desktop',
      outputContract: 'standard-output-v2',
      subsurfaceQuality: 'low',
      volumetricFog: { quality: 'low', depth: 48, tileSize: 16 },
    });
    const badAtmosphere = resolveEngineStartup(
      { settings: { rendering: { atmosphereLutModel: 'invalid' as never } } },
      ios,
    );
    expect(badAtmosphere.ok).toBe(false);
  });

  it('carries the project contact-shadow switch to the runtime profile', () => {
    const startup = resolveEngineStartup(
      { settings: { rendering: { contactShadows: false } } },
      ios,
    ).unwrap();
    expect(startup.rendering.profile.contactShadows).toBe(false);
  });

  it('migrates a saved legacy profile without changing its selected AO method', () => {
    const { ambientOcclusion: _ambientOcclusion, ...profile } = DEFAULT_STANDARD_PROFILE;
    const legacy = { ...profile, ssao: true };
    const startup = resolveEngineStartup(
      {
        schemaVersion: 1,
        quality: { base: { kind: 'preset', preset: 'high' } },
        settings: { rendering: { profile: legacy } },
      },
      ios,
    ).unwrap();
    expect(startup.rendering.profile.ambientOcclusion).toMatchObject({
      enabled: true,
      method: 'gtao',
    });
    expect(startup.rendering.profile).not.toHaveProperty('ssao');
    expect(legacy.ssao).toBe(true);
  });

  it('inherits the WeChat baseline through a custom device family while leaving Browser output native', () => {
    const native = resolveEngineStartup(definition, { ...ios, runtime: 'wechat' });
    const browser = resolveEngineStartup(definition, { ...ios, runtime: 'browser' });
    expect(native.ok && native.value.settings.rendering?.view?.maxRenderShortSide).toBe(720);
    expect(native.ok && native.value.profileChain).toEqual([
      'Default',
      'IOS',
      'game-ios',
      'example-phone',
    ]);
    expect(browser.ok && browser.value.settings.rendering?.view).toBeUndefined();
  });

  it('retains exact budget limits and their domain source in the immutable constructor plan', () => {
    const result = resolveEngineStartup(
      {
        settings: {
          rendering: {
            qualityLimits: { ambientOcclusion: { resolutionScale: 0.25 }, textureMipSkip: 3 },
          },
        },
      },
      ios,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.rendering.profile.quality?.ambientOcclusion.resolutionScale).toBe(0.25);
    expect(result.value.rendering.textureMipSkip).toBe(3);
    expect(
      result.value.sources['settings.rendering.qualityLimits.ambientOcclusion.resolutionScale'],
    ).toBe('project');
  });

  it.each([
    'constructor',
    'toString',
    'hasOwnProperty',
  ])('rejects an inherited schema name as an unknown field: %s', (key) => {
    const result = resolveEngineStartup({ settings: { [key]: {} } }, ios);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.detail.path).toBe(`configuration.settings.${key}`);
  });

  it('composes one device chain across audio, assets, simulation and quality', () => {
    const result = resolveEngineStartup(definition, ios);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const plan = result.value;
    expect(plan.profileChain).toEqual(['Default', 'IOS', 'game-ios', 'example-phone']);
    expect(plan.settings.audio?.host?.maxCachedBytes).toBe(16 * 1024 * 1024);
    expect(plan.settings.assets?.assetBudgetBytes).toBe(64 * 1024 * 1024);
    expect(plan.settings.simulation?.time?.fixedDeltaSeconds).toBe(1 / 60);
    expect(plan.requestedGroups).toMatchObject({ reflections: 'medium', shadows: 'low' });
    expect(plan.preset).toBe('custom');
    expect(Object.isFrozen(plan)).toBe(true);
    expect(Object.isFrozen(plan.settings.audio?.host)).toBe(true);
  });

  it('replaces device quality defaults with a user preset while retaining device settings', () => {
    const result = resolveEngineStartup(definition, ios, {
      base: { kind: 'preset', preset: 'medium' },
      groups: { ambientOcclusion: 'high' },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.requestedGroups).toMatchObject({
      reflections: 'medium',
      shadows: 'medium',
      ambientOcclusion: 'high',
    });
    expect(result.value.settings.audio?.host?.maxCachedBytes).toBe(16 * 1024 * 1024);
  });

  it('keeps explicit project values above device baselines', () => {
    const result = resolveEngineStartup(
      {
        ...definition,
        settings: { audio: { host: { maxCachedBytes: 8 * 1024 * 1024 } } },
      },
      ios,
    );
    expect(result.ok && result.value.settings.audio?.host?.maxCachedBytes).toBe(8 * 1024 * 1024);
  });

  it('does not guess an unavailable model', () => {
    const result = resolveEngineStartup(definition, { platform: 'ios' });
    expect(result.ok && result.value.profileId).toBe('IOS');
  });

  it.each([
    [
      {
        deviceProfiles: [
          { id: 'a', extends: 'b' },
          { id: 'b', extends: 'a' },
        ],
      },
      'configuration-inheritance-cycle',
    ],
    [{ deviceProfiles: [{ id: 'a', extends: 'missing' }] }, 'configuration-profile-missing'],
    [{ settings: { audio: { host: { maxCachedBytes: -1 } } } }, 'configuration-invalid'],
    [{ settings: { simulation: { time: { fixedDeltaSeconds: 0 } } } }, 'configuration-invalid'],
    [{ settings: { nonexistent: true } }, 'configuration-invalid'],
  ] as const)('rejects invalid definitions before any construction', (input, code) => {
    const result = resolveEngineStartup(input, ios);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(code);
  });

  it('rejects ambiguous matches instead of depending on insertion order', () => {
    const result = resolveEngineStartup(
      {
        deviceProfiles: [
          { id: 'one', match: { platform: 'ios' }, priority: 1 },
          { id: 'two', match: { platform: 'ios' }, priority: 1 },
        ],
      },
      ios,
    );
    expect(!result.ok && result.error.code).toBe('configuration-match-ambiguous');
  });

  it('retains requested quality when inherited constraints bound the effective level', () => {
    const result = resolveEngineStartup(
      {
        deviceProfiles: [
          {
            id: 'limited',
            match: { platform: 'ios' },
            priority: 1,
            constraints: { maximumQuality: { reflections: 'low' } },
          },
        ],
        quality: { base: { kind: 'preset', preset: 'high' } },
      },
      ios,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.preset).toBe('high');
    expect(result.value.requestedGroups.reflections).toBe('high');
    expect(result.value.effectiveGroups.reflections).toBe('low');
    expect(result.value.constraints).toContainEqual({
      group: 'reflections',
      requested: 'high',
      effective: 'low',
      profile: 'limited',
    });
  });

  it('snapshots definitions and restores A after B without accumulating overrides', () => {
    const first = resolveEngineStartup(definition, ios);
    const middle = resolveEngineStartup(definition, ios, {
      base: { kind: 'preset', preset: 'low' },
    });
    const last = resolveEngineStartup(definition, ios);
    expect(first).toEqual(last);
    expect(first).not.toEqual(middle);
    expect(definition.deviceProfiles[0].defaults.groups.reflections).toBe('medium');
  });

  it('toggles globalIllumination between lumen-hwrt and off without breaking QUALITY_LEVELS presets', async () => {
    expect(QUALITY_LEVELS).toEqual(['low', 'medium', 'high', 'epic', 'cinematic']);
    expect(GLOBAL_ILLUMINATION_QUALITY_LEVELS).toEqual([
      'off',
      'low',
      'medium',
      'high',
      'epic',
      'cinematic',
    ]);

    const giConfig = {
      schemaVersion: 1 as const,
      quality: { base: { kind: 'preset' as const, preset: 'high' as const } },
      settings: {
        rendering: {
          renderPath: 'deferred' as const,
          pbr: true,
          gi: {
            mode: 'lumen-hwrt' as const,
            gather: 'screen-probe' as const,
            raysPerProbe: 2 as const,
          },
        },
      },
    };

    const initial = resolveEngineStartup(giConfig, {
      platform: 'macos',
      runtime: 'browser',
    }).unwrap();
    expect(initial.rendering.profile.gi).toMatchObject({
      mode: 'lumen-hwrt',
      gather: 'screen-probe',
      raysPerProbe: 2,
    });

    let stored: string | undefined;
    const store = createEngineConfigurationStore({
      read: () => stored,
      write: (bytes) => {
        stored = bytes;
      },
    });
    const appliedProfiles: unknown[] = [];
    const control = createEngineConfigurationControl(giConfig, initial, {
      store,
      apply: async (plan) => {
        appliedProfiles.push(plan.rendering.profile.gi);
        return ok(undefined);
      },
    });

    const offPlan = (
      await control.setQuality({
        base: { kind: 'preset', preset: 'high' },
        groups: { globalIllumination: 'off' },
      })
    ).unwrap();
    expect(offPlan.effectiveGroups.globalIllumination).toBe('off');
    expect(offPlan.rendering.profile.gi).toEqual({ mode: 'off' });
    expect(await store.read()).toEqual({
      base: { kind: 'preset', preset: 'high' },
      groups: { globalIllumination: 'off' },
    });

    const onPlan = (
      await control.setQuality({
        base: { kind: 'preset', preset: 'high' },
        groups: { globalIllumination: 'high' },
      })
    ).unwrap();
    expect(onPlan.effectiveGroups.globalIllumination).toBe('high');
    expect(onPlan.rendering.profile.gi).toMatchObject({
      mode: 'lumen-hwrt',
      gather: 'screen-probe',
      raysPerProbe: 2,
    });
    expect(appliedProfiles).toEqual([
      { mode: 'off' },
      expect.objectContaining({ mode: 'lumen-hwrt', gather: 'screen-probe', raysPerProbe: 2 }),
    ]);

    const capped = resolveEngineStartup(
      {
        ...giConfig,
        deviceProfiles: [
          {
            id: 'mobile-no-gi',
            match: { platform: 'ios' },
            priority: 5,
            constraints: { maximumQuality: { globalIllumination: 'off' } },
          },
        ],
      },
      ios,
    ).unwrap();
    expect(capped.effectiveGroups.globalIllumination).toBe('off');
    expect(capped.rendering.profile.gi).toEqual({ mode: 'off' });

    const invalidResolutionOff = resolveEngineStartup(
      {
        quality: {
          base: { kind: 'preset', preset: 'high' },
          groups: { resolution: 'off' as never },
        },
      },
      ios,
    );
    expect(invalidResolutionOff.ok).toBe(false);
  });
});
