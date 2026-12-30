import { describe, expect, it } from 'vitest';
import { RenderPluginSlotRegistry } from '../graph/render-plugin-host.js';
import type {
  KernelGraphTextureHandle,
  KernelRenderGraphBuilderLike,
  StandardGraphTargets,
} from '../graph/types.js';
import { computeOitAndSubsurfaceSyncState } from '../host-bridge/scene-helpers.js';
import { addRenderPathMidAndTransparentPhase } from '../render-paths/stages/common-passes.js';

function makeRecordingBuilder() {
  let nextTexId = 10;
  const recordedPasses: Array<{
    readonly name: string;
    readonly drawCalls: Array<{ readonly queueMin?: number; readonly queueMax?: number }>;
  }> = [];
  const makeTex = (name: string): KernelGraphTextureHandle =>
    ({ id: nextTexId++, name, format: 'rgba16float' }) as unknown as KernelGraphTextureHandle;

  const builder = {
    createTexture: (name: string) => ({ ok: true as const, value: makeTex(name) }),
    importTexture: (name: string) => ({ ok: true as const, value: makeTex(name) }),
    importBuffer: (name: string) => ({
      ok: true as const,
      value: { id: nextTexId++, name } as never,
    }),
    view: (h: KernelGraphTextureHandle) => h,
    textureWriteRevision: () => 0,
    installFeatures: () => ({ ok: true as const, value: undefined }),
    addCopyTexturePass: (name: string) => {
      recordedPasses.push({ name, drawCalls: [] });
      return { ok: true as const, value: undefined };
    },
    addComputePass: (name: string) => {
      recordedPasses.push({ name, drawCalls: [] });
      return { ok: true as const, value: undefined };
    },
    addRasterPass: (
      name: string,
      desc: { encode?: (pass: unknown, frame: unknown, res: unknown) => void },
    ) => {
      const drawCalls: Array<{ readonly queueMin?: number; readonly queueMax?: number }> = [];
      recordedPasses.push({ name, drawCalls });
      desc.encode?.(
        {
          setViewport() {},
          setScissor() {},
          setStencilReference() {},
          drawFullscreen() {},
          drawRenderers(args: { queueMin?: number; queueMax?: number }) {
            drawCalls.push({ queueMin: args.queueMin, queueMax: args.queueMax });
          },
        },
        {
          camera: { cullMask: 0xffffffff },
          mainCullId: 1,
          viewUniformOffset: 0,
          viewUniformLength: 0,
          shadowBindSet: 0,
          skinnedObjectCount: 0,
          hasTransparent: true,
          oitEnabled: true,
          compositeOnly: false,
          supportsScene4Bgl: true,
          customOpaqueDraws: [],
          customTransparentDraws: [],
          customShadowQueues: [],
          customOpaqueQueues: [],
          customTransparentQueues: [],
          shaders: {},
        },
        {},
      );
      return { ok: true as const, value: undefined };
    },
  } as unknown as KernelRenderGraphBuilderLike<never>;

  const hdr = makeTex('hdr');
  const depth = makeTex('depth');
  const extras: Record<string, KernelGraphTextureHandle | undefined> = {};
  const allocated = {
    hdrColor: hdr,
    mainDepth: depth,
    sceneColorTargets: [hdr],
    resolveColorTargets: undefined,
    outputTarget: hdr,
    directUsesTransientSceneColor: false,
    targets: {
      currentColor: hdr,
      extras,
      extraMeta: {},
      setCurrentColor() {},
      setExtra(k: string, v: KernelGraphTextureHandle) {
        extras[k] = v;
      },
      setExtraMeta() {},
    },
  } as unknown as StandardGraphTargets;

  return { builder, allocated, recordedPasses };
}

describe('missing OIT/SSS plugin safety (Bug 2 Layer 2)', () => {
  it('reports oitActive=false and subsurfaceActive=false when handlers are absent', () => {
    const state = computeOitAndSubsurfaceSyncState({
      profiles: [
        {
          key: 1,
          radiusPx: 4,
          profileRgb: [1, 0.4, 0.2],
          strength: 1,
        } as never,
      ],
      transparentFacts: [
        {
          count: 1,
          oitEligible: true,
          oitIneligibleReason: undefined,
          asset: { domain: 'surface', passes: [] } as never,
        },
      ],
      wantsOit: true,
      r16: true,
      setSubsurface: undefined,
      setOit: undefined,
    });
    expect(state.oitActive).toBe(false);
    expect(state.subsurfaceActive).toBe(false);
    expect(state.oitAccumulatedDrawCount).toBe(0);
    expect(state.oitSortedDrawCount).toBe(1);
  });

  it('keeps full transparent queue range when oitEnabled=true but oit slot is missing', () => {
    const { builder, allocated, recordedPasses } = makeRecordingBuilder();
    const emptySlots = new RenderPluginSlotRegistry();
    const res = addRenderPathMidAndTransparentPhase({
      builder: builder as never,
      topology: {
        hasTransparent: true,
        oitEnabled: true,
        directTargetOutput: false,
        supportsScene4Bgl: true,
        hdrFormat: 'rgba16float',
        outputFormat: 'rgba8unorm',
        hasSkybox: false,
        hasReadback: false,
        hasDebugLines: false,
        hasUiOverlay: false,
      } as never,
      features: [],
      excludedFeatures: [],
      allocated,
      isMsaa: false,
      compositeOnly: false,
      deps: { slots: emptySlots },
    });
    expect(res.ok).toBe(true);
    const transpPass = recordedPasses.find((p) => p.name === 'standard-forward-transparent');
    expect(transpPass).toBeDefined();
    expect(transpPass?.drawCalls.length).toBeGreaterThan(0);
    for (const call of transpPass?.drawCalls ?? []) {
      const min = call.queueMin ?? 2501;
      const max = call.queueMax ?? 5000;
      expect(min).toBeLessThanOrEqual(3000);
      expect(max).toBeGreaterThanOrEqual(3000);
    }
  });

  it('narrows transparent queue range only when oit slot actually provides addStandardOitPasses', () => {
    const { builder, allocated, recordedPasses } = makeRecordingBuilder();
    const slots = new RenderPluginSlotRegistry();
    let oitPassesInvoked = 0;
    slots.register('oit', {
      createFeature: () => {
        throw new Error('unused');
      },
      addStandardOitPasses: () => {
        oitPassesInvoked += 1;
        return { ok: true as const, value: undefined };
      },
      partitionFallbackTransparentOitDraws: () => {
        throw new Error('unused');
      },
      oitProviders: {} as never,
    });
    const res = addRenderPathMidAndTransparentPhase({
      builder: builder as never,
      topology: {
        hasTransparent: true,
        oitEnabled: true,
        directTargetOutput: false,
        supportsScene4Bgl: true,
        hdrFormat: 'rgba16float',
        outputFormat: 'rgba8unorm',
        hasSkybox: false,
        hasReadback: false,
        hasDebugLines: false,
        hasUiOverlay: false,
      } as never,
      features: [],
      excludedFeatures: [],
      allocated,
      isMsaa: false,
      compositeOnly: false,
      deps: { slots },
    });
    expect(res.ok).toBe(true);
    expect(oitPassesInvoked).toBe(1);
    const transpPass = recordedPasses.find((p) => p.name === 'standard-forward-transparent');
    expect(transpPass?.drawCalls[0]?.queueMin).toBe(4000);
  });

  it('keeps queue 2550 in main transparent pass when hasWaterSlw=true on non-4BGL backend', () => {
    const { builder, allocated, recordedPasses } = makeRecordingBuilder();
    const res = addRenderPathMidAndTransparentPhase({
      builder: builder as never,
      topology: {
        hasTransparent: true,
        hasWaterSlw: true,
        oitEnabled: false,
        directTargetOutput: false,
        supportsScene4Bgl: false,
        hdrFormat: 'rgba8unorm',
        outputFormat: 'rgba8unorm',
        hasSkybox: false,
        hasReadback: false,
        hasDebugLines: false,
        hasUiOverlay: false,
      } as never,
      features: [],
      excludedFeatures: [],
      allocated,
      isMsaa: false,
      compositeOnly: false,
      deps: { slots: new RenderPluginSlotRegistry() },
    });
    expect(res.ok).toBe(true);
    const transpPass = recordedPasses.find((p) => p.name === 'standard-forward-transparent');
    expect(transpPass).toBeDefined();
    for (const call of transpPass?.drawCalls ?? []) {
      const min = call.queueMin ?? 2501;
      expect(min).toBeLessThanOrEqual(2550);
    }
  });
});
