import {
  ANTIALIAS_FXAA,
  ANTIALIAS_MSAA,
  ANTIALIAS_MSAA_FXAA,
  ANTIALIAS_TEMPORAL_UPSCALER,
  DEFAULT_STANDARD_PROFILE,
  type Renderer,
  type RenderProfile,
} from '@forgeax/engine-render';
import { ok } from '@forgeax/engine-types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { detectBrowserHostPlatform, isMobileBrowserHost } from '../browser-platform';
import { measureCanvasDrawingBuffer } from '../canvas-sizing';
import {
  applyRenderConfiguration,
  resolveRenderProfileForRenderer,
  syncRendererStartupProfileForBackend,
} from '../configuration-apply';
import {
  type EngineConfigurationDefinition,
  type HostDeviceFacts,
  resolveEngineStartup,
} from '../configuration-core';

const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

function stubNavigator(value: { readonly userAgent: string; readonly maxTouchPoints?: number }) {
  Object.defineProperty(globalThis, 'navigator', {
    value,
    configurable: true,
    writable: true,
  });
}

afterEach(() => {
  if (originalNavigatorDescriptor === undefined) {
    delete (globalThis as { navigator?: unknown }).navigator;
  } else {
    Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
  }
});

function makeStartupPlan(
  facts: HostDeviceFacts,
  definition: EngineConfigurationDefinition = {
    quality: { base: { kind: 'preset', preset: 'medium' } },
  },
) {
  return resolveEngineStartup(definition, facts).unwrap();
}

function makeMockRenderer(backendKind: 'webgpu' | 'wgpu-webgl2') {
  const setProfile = vi.fn((_profile: RenderProfile) => ok(undefined));
  const renderer = {
    inspect: () => ({ capabilities: { backendKind } }),
    setProfile,
  } as unknown as Renderer;
  return { renderer, setProfile };
}

describe('Browser host platform detection & mobile WebGL2 default antialias policy', () => {
  it('classifies iOS, iPadOS desktop Safari, HarmonyOS/OpenHarmony/ArkWeb, Android, and desktop hosts accurately', () => {
    expect(
      detectBrowserHostPlatform({
        userAgent:
          'Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Mobile/15E148 Safari/604.1',
        maxTouchPoints: 5,
      }),
    ).toBe('ios');

    // iPadOS 13+ desktop Safari reports Macintosh with multi-touch and Safari token.
    expect(
      detectBrowserHostPlatform({
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Safari/605.1.15',
        maxTouchPoints: 5,
      }),
    ).toBe('ios');
    expect(
      isMobileBrowserHost({
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Safari/605.1.15',
        maxTouchPoints: 5,
      }),
    ).toBe(true);

    // Desktop macOS running Chrome/Firefox/Edge with an external touch display must NOT be classified as iOS.
    expect(
      detectBrowserHostPlatform({
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
        maxTouchPoints: 5,
      }),
    ).toBe('macos');
    expect(
      detectBrowserHostPlatform({
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:134.0) Gecko/20100101 Firefox/134.0',
        maxTouchPoints: 2,
      }),
    ).toBe('macos');

    // HarmonyOS / OpenHarmony / ArkWeb hosts classify as mobile ('android' host tier).
    expect(
      detectBrowserHostPlatform({
        userAgent:
          'Mozilla/5.0 (Phone; OpenHarmony 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Safari/537.36 ArkWeb/4.1.6.1 Mobile',
        maxTouchPoints: 5,
      }),
    ).toBe('android');
    expect(
      isMobileBrowserHost({
        userAgent: 'Mozilla/5.0 (Linux; HarmonyOS 4.2) AppleWebKit/537.36 Mobile',
      }),
    ).toBe(true);

    expect(
      detectBrowserHostPlatform({
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/133.0.0.0',
        maxTouchPoints: 10,
      }),
    ).toBe('windows');
    expect(
      detectBrowserHostPlatform({
        userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/133.0.0.0',
      }),
    ).toBe('linux');
  });

  it('caps default mobile drawing buffer to 720p short-side on HarmonyOS/ArkWeb and iPadOS desktop Safari', () => {
    const makeCanvas = () => ({
      clientWidth: 1000,
      clientHeight: 1600,
      width: 300,
      height: 150,
      style: { width: '100%', height: '100%' },
    });

    stubNavigator({
      userAgent: 'Mozilla/5.0 (Phone; OpenHarmony 5.0) AppleWebKit/537.36 ArkWeb/4.1.6.1 Mobile',
      maxTouchPoints: 5,
    });
    expect(measureCanvasDrawingBuffer(makeCanvas())).toEqual({ width: 720, height: 1152 });

    stubNavigator({
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.3 Safari/605.1.15',
      maxTouchPoints: 5,
    });
    expect(measureCanvasDrawingBuffer(makeCanvas())).toEqual({ width: 720, height: 1152 });

    stubNavigator({
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/133.0.0.0 Safari/537.36',
      maxTouchPoints: 5,
    });
    expect(measureCanvasDrawingBuffer(makeCanvas())).toEqual({ width: 1000, height: 1600 });
  });

  it('degrades inherited mobile WebGL2 default MSAA/MSAA_FXAA to FXAA while preserving desktop, WebGPU, and explicit overrides', () => {
    // Medium preset on mobile Forward defaults to ANTIALIAS_MSAA_FXAA.
    const iosPlan = makeStartupPlan({ platform: 'ios', runtime: 'browser' });
    expect(iosPlan.rendering.profile.defaultAntialias).toBe(ANTIALIAS_MSAA_FXAA);

    const webgl2 = makeMockRenderer('wgpu-webgl2');
    const resolvedIosWebgl2 = resolveRenderProfileForRenderer(webgl2.renderer, iosPlan);
    expect(resolvedIosWebgl2?.defaultAntialias).toBe(ANTIALIAS_FXAA);
    syncRendererStartupProfileForBackend(webgl2.renderer, iosPlan);
    expect(webgl2.setProfile).toHaveBeenCalledTimes(1);
    expect(webgl2.setProfile.mock.calls[0]?.[0]?.defaultAntialias).toBe(ANTIALIAS_FXAA);

    // Same plan on mobile WebGPU preserves default MSAA_FXAA and avoids extra startup setProfile.
    const webgpu = makeMockRenderer('webgpu');
    expect(resolveRenderProfileForRenderer(webgpu.renderer, iosPlan)?.defaultAntialias).toBe(
      ANTIALIAS_MSAA_FXAA,
    );
    syncRendererStartupProfileForBackend(webgpu.renderer, iosPlan);
    expect(webgpu.setProfile).not.toHaveBeenCalled();

    // Desktop WebGL2 preserves default MSAA_FXAA.
    const desktopPlan = makeStartupPlan(
      { platform: 'macos', runtime: 'browser' },
      {
        settings: { rendering: { renderPath: 'forward' } },
        quality: { base: { kind: 'preset', preset: 'medium' } },
      },
    );
    expect(desktopPlan.rendering.profile.defaultAntialias).toBe(ANTIALIAS_MSAA_FXAA);
    const desktopWebgl2 = makeMockRenderer('wgpu-webgl2');
    expect(
      resolveRenderProfileForRenderer(desktopWebgl2.renderer, desktopPlan)?.defaultAntialias,
    ).toBe(ANTIALIAS_MSAA_FXAA);
    syncRendererStartupProfileForBackend(desktopWebgl2.renderer, desktopPlan);
    expect(desktopWebgl2.setProfile).not.toHaveBeenCalled();

    // Explicit author settings.rendering.profile.defaultAntialias is preserved even on mobile WebGL2.
    const explicitPlan = makeStartupPlan(
      { platform: 'android', runtime: 'browser' },
      {
        settings: {
          rendering: {
            profile: {
              ...DEFAULT_STANDARD_PROFILE,
              renderPath: 'forward',
              defaultAntialias: ANTIALIAS_MSAA,
            },
          },
        },
        quality: { base: { kind: 'preset', preset: 'medium' } },
      },
    );
    const explicitWebgl2 = makeMockRenderer('wgpu-webgl2');
    expect(applyRenderConfiguration(explicitWebgl2.renderer, explicitPlan).ok).toBe(true);
    expect(explicitWebgl2.setProfile.mock.calls[0]?.[0]?.defaultAntialias).toBe(ANTIALIAS_MSAA);
  });

  it('degrades inherited desktop deferred and multi-mip SSAO on software WebGPU adapters while preserving hardware GPUs and explicit overrides', () => {
    const makeAdapterRenderer = (adapterInfo: {
      readonly isFallbackAdapter: boolean | null;
      readonly vendor?: string;
      readonly description?: string;
    }) => {
      const setProfile = vi.fn(() => ok(undefined));
      const renderer = {
        inspect: () => ({
          capabilities: { backendKind: 'webgpu' },
          deviceInfo: {
            deviceGeneration: 0,
            adapterInfo: {
              vendor: adapterInfo.vendor ?? '',
              architecture: '',
              device: '',
              description: adapterInfo.description ?? '',
              isFallbackAdapter: adapterInfo.isFallbackAdapter,
            },
          },
        }),
        setProfile,
      } as unknown as Renderer;
      return { renderer, setProfile };
    };

    const desktopHigh = makeStartupPlan({ platform: 'linux', runtime: 'browser' }, {});
    expect(desktopHigh.rendering.profile.renderPath).toBe('deferred');
    expect(desktopHigh.sources['rendering.renderPath']).toBe('default-render-path.high');

    // Hardware WebGPU preserves desktop high deferred and full multi-mip SSAO.
    const hardware = makeAdapterRenderer({ isFallbackAdapter: false, vendor: 'nvidia' });
    const resolvedHw = resolveRenderProfileForRenderer(hardware.renderer, desktopHigh);
    expect(resolvedHw?.renderPath).toBe('deferred');
    expect(resolvedHw?.ambientOcclusion?.maxQuality).toBe(100);
    syncRendererStartupProfileForBackend(hardware.renderer, desktopHigh);
    expect(hardware.setProfile).not.toHaveBeenCalled();

    // Software WebGPU (SwiftShader/llvmpipe) degrades inherited default deferred -> forward
    // and disables inherited profile SSAO while keeping explicit overrides intact.
    const software = makeAdapterRenderer({
      isFallbackAdapter: true,
      vendor: 'google',
      description: 'SwiftShader Device (Subzero)',
    });
    const resolvedSw = resolveRenderProfileForRenderer(software.renderer, desktopHigh);
    expect(resolvedSw?.renderPath).toBe('forward');
    expect(resolvedSw?.ambientOcclusion?.enabled).toBe(false);
    syncRendererStartupProfileForBackend(software.renderer, desktopHigh);
    expect(software.setProfile).toHaveBeenCalledTimes(1);

    // Explicit author renderPath and ambientOcclusion are preserved even on software adapters.
    const explicitRenderPath = makeStartupPlan(
      { platform: 'linux', runtime: 'browser' },
      { settings: { rendering: { renderPath: 'deferred' } } },
    );
    expect(resolveRenderProfileForRenderer(software.renderer, explicitRenderPath)?.renderPath).toBe(
      'deferred',
    );
    const explicitProfile = makeStartupPlan(
      { platform: 'linux', runtime: 'browser' },
      {
        settings: {
          rendering: {
            profile: {
              ...DEFAULT_STANDARD_PROFILE,
              renderPath: 'deferred',
              ambientOcclusion: { enabled: true, method: 'ssao', maxQuality: 100 },
            },
          },
        },
      },
    );
    const resolvedExplicit = resolveRenderProfileForRenderer(software.renderer, explicitProfile);
    expect(resolvedExplicit?.renderPath).toBe('deferred');
    expect(resolvedExplicit?.ambientOcclusion?.enabled).toBe(true);
    expect(resolvedExplicit?.ambientOcclusion?.maxQuality).toBe(100);
  });

  it('degrades inherited desktop defaults on hardware WebGPU when optional render plugins are absent while preserving explicit author requests', () => {
    const makeHardwareRenderer = (installedPluginSlots: readonly string[]) => {
      const setProfile = vi.fn(() => ok(undefined));
      const renderer = {
        inspect: () => ({
          capabilities: { backendKind: 'webgpu' },
          installedPluginSlots,
          deviceInfo: {
            deviceGeneration: 0,
            adapterInfo: {
              vendor: 'apple',
              architecture: 'metal-3',
              device: 'Apple M4 Pro',
              description: 'Apple M4 Pro',
              isFallbackAdapter: false,
            },
          },
        }),
        setProfile,
      } as unknown as Renderer;
      return { renderer, setProfile };
    };

    const desktopHigh = makeStartupPlan({ platform: 'macos', runtime: 'browser' }, {});
    expect(desktopHigh.rendering.profile.renderPath).toBe('deferred');
    expect(desktopHigh.rendering.profile.ambientOcclusion.enabled).toBe(true);
    expect(desktopHigh.rendering.profile.defaultAntialias).toBe(ANTIALIAS_TEMPORAL_UPSCALER);
    expect(desktopHigh.sources['rendering.renderPath']).toBe('default-render-path.high');

    // Empty-like hardware WebGPU host (only debug-draw, no deferred/ssao/hzb/temporalUpscaler/taa):
    // inherited defaults degrade cleanly without crashing frame 0.
    const emptyHw = makeHardwareRenderer(['debug-draw']);
    const resolvedEmpty = resolveRenderProfileForRenderer(emptyHw.renderer, desktopHigh);
    expect(resolvedEmpty?.renderPath).toBe('forward');
    expect(resolvedEmpty?.ambientOcclusion.enabled).toBe(false);
    expect(resolvedEmpty?.defaultAntialias).toBe(ANTIALIAS_FXAA);
    syncRendererStartupProfileForBackend(emptyHw.renderer, desktopHigh);
    expect(emptyHw.setProfile).toHaveBeenCalledTimes(1);

    // Full-plugin hardware WebGPU host keeps desktop high deferred + SSAO + TemporalUpscaler untouched.
    const fullHw = makeHardwareRenderer(['deferred', 'hzb', 'ssao', 'temporal-upscaler']);
    const resolvedFull = resolveRenderProfileForRenderer(fullHw.renderer, desktopHigh);
    expect(resolvedFull?.renderPath).toBe('deferred');
    expect(resolvedFull?.ambientOcclusion.enabled).toBe(true);
    expect(resolvedFull?.defaultAntialias).toBe(ANTIALIAS_TEMPORAL_UPSCALER);
    syncRendererStartupProfileForBackend(fullHw.renderer, desktopHigh);
    expect(fullHw.setProfile).not.toHaveBeenCalled();

    // Missing hzb disables inherited SSAO even when ssao slot alone is present;
    // taa slot preserves inherited TemporalUpscaler fallback path.
    const partialHw = makeHardwareRenderer(['deferred', 'ssao', 'taa']);
    const resolvedPartial = resolveRenderProfileForRenderer(partialHw.renderer, desktopHigh);
    expect(resolvedPartial?.renderPath).toBe('deferred');
    expect(resolvedPartial?.ambientOcclusion.enabled).toBe(false);
    expect(resolvedPartial?.defaultAntialias).toBe(ANTIALIAS_TEMPORAL_UPSCALER);

    // Explicit author renderPath, renderPathByPreset, ambientOcclusion, and defaultAntialias
    // are NEVER silently downgraded even when their plugins are absent, so the kernel
    // surfaces an explicit capability diagnostic.
    const explicitRenderPath = makeStartupPlan(
      { platform: 'macos', runtime: 'browser' },
      { settings: { rendering: { renderPath: 'deferred' } } },
    );
    expect(resolveRenderProfileForRenderer(emptyHw.renderer, explicitRenderPath)?.renderPath).toBe(
      'deferred',
    );

    const explicitPresetPath = makeStartupPlan(
      { platform: 'macos', runtime: 'browser' },
      { renderPathByPreset: { high: 'deferred' } },
    );
    expect(resolveRenderProfileForRenderer(emptyHw.renderer, explicitPresetPath)?.renderPath).toBe(
      'deferred',
    );

    const explicitRequirements = makeStartupPlan(
      { platform: 'macos', runtime: 'browser' },
      {
        settings: {
          rendering: {
            ambientOcclusion: { enabled: true },
            defaultAntialias: ANTIALIAS_TEMPORAL_UPSCALER,
          },
        },
      },
    );
    const resolvedExplicitReq = resolveRenderProfileForRenderer(
      emptyHw.renderer,
      explicitRequirements,
    );
    expect(resolvedExplicitReq?.renderPath).toBe('forward');
    expect(resolvedExplicitReq?.ambientOcclusion.enabled).toBe(true);
    expect(resolvedExplicitReq?.defaultAntialias).toBe(ANTIALIAS_TEMPORAL_UPSCALER);
  });
});
