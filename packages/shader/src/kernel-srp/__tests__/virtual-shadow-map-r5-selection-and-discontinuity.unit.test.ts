import { describe, expect, it } from 'vitest';
import { ClusterLodController, resolveClusterLodConfig } from '../cluster-lod/index.js';
import type { KernelAssetApi } from '../kernel-interfaces.js';
import type { BufferId, SamplerId, TextureId } from '../kernel-primitives.js';
import { VirtualShadowMapController } from '../virtual-shadow-map/vsm-controller.js';
import {
  computeNearLayerVsmProjection,
  createVsmRetainedProjectionState,
  resolveVirtualShadowMapLevelSelection,
  selectVirtualShadowMapClipmapLevel,
} from '../virtual-shadow-map/vsm-math.js';

function must<T>(v: T | undefined): T {
  if (v === undefined) throw new Error('Expected defined');
  return v;
}

describe('VSM R5-03 explicit tier selection & disabled-dynamic preservation', () => {
  const buildTwoLevelProj = () => {
    const state = createVsmRetainedProjectionState();
    return computeNearLayerVsmProjection(
      {
        cameraPos: [0, 2.5, 0],
        cameraForward: [0, 0, -1],
        lightDir: [0, -1, 0],
        clipmapLevels: 2,
        firstLevelExtent: 32,
        snapPages: 1,
        maxPhysicalPages: 512,
        shadowDistance: 80,
      },
      state,
    );
  };

  it('explicit radial-3d with bias=0 does NOT shrink nearMaxDistance or flip near->outer when dynamic budget is toggled ON', () => {
    const proj = buildTwoLevelProj();
    expect(proj.clipmapOrigin).toEqual([0, 2.5, -4]);

    const common = {
      clipmapLevels: 2 as const,
      firstLevelExtent: 32,
      middleLevelExtent: 32,
      outerLevelExtent: proj.outerFullWidth,
      snapPages: 1,
      shadowDistance: 80,
      cameraPosition: [0, 2.5, 0] as const,
      cameraForward: [0, 0, -1] as const,
      clipmapOrigin: proj.clipmapOrigin,
      policy: { distanceMetric: 'radial-3d' as const, resolutionLodBias: 0 },
      dynamicLodBias: 0,
      filterMarginTexels: 2.5,
    };

    const off = resolveVirtualShadowMapLevelSelection({ ...common, dynamicBudgetEnabled: false });
    const on = resolveVirtualShadowMapLevelSelection({ ...common, dynamicBudgetEnabled: true });

    expect(off.nearMaxDistance).toBe(1e9);
    expect(on.nearMaxDistance).toBe(1e9);
    expect(off.distanceMetric).toBe('radial-3d');
    expect(on.distanceMetric).toBe('radial-3d');
    expect(off.clipToNearLightVp).toBe(false);
    expect(on.clipToNearLightVp).toBe(false);

    const lvlOff = selectVirtualShadowMapClipmapLevel(
      [13, 0, -17],
      off,
      2,
      proj.lightView,
      proj.lightVp,
    );
    const lvlOn = selectVirtualShadowMapClipmapLevel(
      [13, 0, -17],
      on,
      2,
      proj.lightView,
      proj.lightVp,
    );
    expect(lvlOff).toBe('near');
    expect(lvlOn).toBe('near');
  });

  it('disabled-dynamic + resolutionLodBias=1 preserves 336c74206fd radial-3d 7.2m outer semantics (and explicit radial-3d stays 7.2m)', () => {
    const proj = buildTwoLevelProj();
    const base = {
      clipmapLevels: 2 as const,
      firstLevelExtent: 32,
      middleLevelExtent: 32,
      outerLevelExtent: proj.outerFullWidth,
      snapPages: 1,
      shadowDistance: 80,
      cameraPosition: [0, 2.5, 0] as const,
      cameraForward: [0, 0, -1] as const,
      clipmapOrigin: proj.clipmapOrigin,
      dynamicLodBias: 0,
      dynamicBudgetEnabled: false,
      filterMarginTexels: 2.5,
    };

    const implicitMetric = resolveVirtualShadowMapLevelSelection({
      ...base,
      policy: { resolutionLodBias: 1 },
    });
    expect(implicitMetric.distanceMetric).toBe('radial-3d');
    expect(implicitMetric.nearMaxDistance).toBeCloseTo(7.2, 6);
    expect(implicitMetric.clipToNearLightVp).toBe(false);
    expect(
      selectVirtualShadowMapClipmapLevel(
        [7, 0, -11],
        implicitMetric,
        2,
        proj.lightView,
        proj.lightVp,
      ),
    ).toBe('outer');

    const explicitRadial = resolveVirtualShadowMapLevelSelection({
      ...base,
      policy: { distanceMetric: 'radial-3d', resolutionLodBias: 1 },
    });
    expect(explicitRadial.distanceMetric).toBe('radial-3d');
    expect(explicitRadial.nearMaxDistance).toBeCloseTo(7.2, 6);
    expect(
      selectVirtualShadowMapClipmapLevel(
        [7, 0, -11],
        explicitRadial,
        2,
        proj.lightView,
        proj.lightVp,
      ),
    ).toBe('outer');
  });

  it('default 2-level continuous dynamic shrinks smoothly from full near box (0 -> tiny positive -> recovery) while honoring explicit nearRadiusRatio and custom function policies', () => {
    const proj = buildTwoLevelProj();
    const base = {
      clipmapLevels: 2 as const,
      firstLevelExtent: 32,
      middleLevelExtent: 32,
      outerLevelExtent: proj.outerFullWidth,
      snapPages: 1,
      shadowDistance: 80,
      cameraPosition: [0, 2.5, 0] as const,
      cameraForward: [0, 0, -1] as const,
      clipmapOrigin: proj.clipmapOrigin,
      filterMarginTexels: 2.5,
    };

    const dyn0 = resolveVirtualShadowMapLevelSelection({
      ...base,
      dynamicBudgetEnabled: true,
      dynamicLodBias: 0,
    });
    const dynTiny = resolveVirtualShadowMapLevelSelection({
      ...base,
      dynamicBudgetEnabled: true,
      dynamicLodBias: 0.001,
    });
    expect(dyn0.distanceMetric).toBe('light-xy-chebyshev');
    expect(dyn0.clipToNearLightVp).toBe(true);
    expect(
      selectVirtualShadowMapClipmapLevel([13, 0, -17], dyn0, 2, proj.lightView, proj.lightVp),
    ).toBe('near');
    expect(dyn0.nearMaxDistance - dynTiny.nearMaxDistance).toBeLessThan(0.02);
    expect(
      selectVirtualShadowMapClipmapLevel([13, 0, -17], dynTiny, 2, proj.lightView, proj.lightVp),
    ).toBe('near');

    // Explicit nearRadiusRatio stays identical at dynBias=0 whether dynamic is OFF or ON
    const ratioOff = resolveVirtualShadowMapLevelSelection({
      ...base,
      policy: { nearRadiusRatio: 0.3 },
      dynamicBudgetEnabled: false,
      dynamicLodBias: 0,
    });
    const ratioOn = resolveVirtualShadowMapLevelSelection({
      ...base,
      policy: { nearRadiusRatio: 0.3 },
      dynamicBudgetEnabled: true,
      dynamicLodBias: 0,
    });
    expect(ratioOff.nearMaxDistance).toBeCloseTo(9.6, 6);
    expect(ratioOn.nearMaxDistance).toBeCloseTo(9.6, 6);
    expect(ratioOn.distanceMetric).toBe('radial-3d');

    // Custom function policy receives dynamicLodBias and controls exact output
    const custom = resolveVirtualShadowMapLevelSelection({
      ...base,
      dynamicBudgetEnabled: true,
      dynamicLodBias: 0.5,
      policy: (ctx) => ({
        nearMaxDistance: 10 * 2 ** -ctx.effectiveLodBias,
        middleMaxDistance: 10 * 2 ** -ctx.effectiveLodBias,
        distanceMetric: 'radial-3d',
      }),
    });
    expect(custom.nearMaxDistance).toBeCloseTo(10 * Math.SQRT1_2, 6);
    expect(custom.distanceMetric).toBe('radial-3d');
  });
});

describe('VSM R5-04 same-frame light rotation vs camera teleport discontinuity matrix', () => {
  const rad = (0.05 * Math.PI) / 180;
  const rotLight: readonly [number, number, number] = [Math.sin(rad), -Math.cos(rad), 0];

  it('detects cameraOriginDiscontinuity in comparable space even when light rotates on the same frame, without false positives on light-rotation-only', () => {
    const runPair = (
      nextCamPos: readonly [number, number, number],
      nextLight: readonly [number, number, number],
    ) => {
      const st = createVsmRetainedProjectionState();
      computeNearLayerVsmProjection(
        {
          cameraPos: [0, 2.5, 0],
          cameraForward: [0, 0, -1],
          lightDir: [0, -1, 0],
          clipmapLevels: 3,
          firstLevelExtent: 32,
          middleLevelExtent: 64,
          snapPages: 1,
          maxPhysicalPages: 512,
          shadowDistance: 80,
        },
        st,
      );
      return computeNearLayerVsmProjection(
        {
          cameraPos: nextCamPos,
          cameraForward: [0, 0, -1],
          lightDir: nextLight,
          clipmapLevels: 3,
          firstLevelExtent: 32,
          middleLevelExtent: 64,
          snapPages: 1,
          maxPhysicalPages: 512,
          shadowDistance: 80,
        },
        st,
      );
    };

    const teleportOnly = runPair([48, 2.5, 0], [0, -1, 0]);
    expect(teleportOnly.resetReason).toBeUndefined();
    expect(Math.abs(teleportOnly.deltaPageX)).toBe(192);
    expect(teleportOnly.cameraOriginDiscontinuity).toBe(true);

    const rotateOnly = runPair([0, 2.5, 0], rotLight);
    expect(rotateOnly.resetReason).toBe('light-direction-changed');
    expect(rotateOnly.deltaPageX).toBe(0);
    expect(rotateOnly.cameraOriginDiscontinuity).toBe(false);

    const walkAndRotate = runPair([0.5, 2.5, 0], rotLight);
    expect(walkAndRotate.resetReason).toBe('light-direction-changed');
    expect(walkAndRotate.cameraOriginDiscontinuity).toBe(false);

    const bothSameFrame = runPair([48, 2.5, 0], rotLight);
    expect(bothSameFrame.resetReason).toBe('light-direction-changed');
    expect(bothSameFrame.deltaPageX).toBe(0);
    expect(bothSameFrame.cameraOriginDiscontinuity).toBe(true);
  });

  it('4-way controller matrix with pending high-pressure sample: light-rotation-only applies pressure, teleport-only / rotation+teleport / historyVersion cut discard it and keep zero stale-depth hits', () => {
    const runScenario = (mode: 'rotate-only' | 'teleport-only' | 'both' | 'history-cut') => {
      let nextBufId = 1;
      let nextTexId = 1;
      let nextShaderId = 1;
      let nextSamplerId = 1;
      let nextTicket = 0x7000_0001;
      const readyPayloads = new Map<number, Uint8Array>();
      const discardedTickets = new Set<number>();

      const makeCounters = (requested: number): Uint8Array => {
        const bytes = new Uint8Array(496);
        const u32 = new Uint32Array(bytes.buffer);
        u32[0] = requested; // requestedPages
        u32[2] = Math.min(requested, 512); // allocatedPages
        u32[11] = Math.max(0, requested - 512); // poolShortagePages
        return bytes;
      };

      const assets = {
        createBuffer: () => ({ ok: true as const, value: nextBufId++ as BufferId }),
        writeBuffer: () => ({ ok: true as const, value: undefined }),
        destroyBuffer: () => {},
        createTexture: () => ({ ok: true as const, value: nextTexId++ }),
        destroyTexture: () => {},
        createSampler: () => ({ ok: true as const, value: nextSamplerId++ }),
        destroySampler: () => {},
        registerShaderProgram: () => ({ ok: true as const, value: nextShaderId++ }),
        destroyShaderProgram: () => {},
        scheduleFrameReadBuffer: () => nextTicket++,
        abandonStagedFrameReadBuffer: (t: number) => {
          discardedTickets.add(t);
          readyPayloads.delete(t);
        },
        discardReadbackTicket: (t: number) => {
          discardedTickets.add(t);
          readyPayloads.delete(t);
        },
        trimIdleFrameReadbackPool: () => {},
        pollReadBuffer: (t: number) => {
          const p = readyPayloads.get(t);
          if (p !== undefined) readyPayloads.delete(t);
          return p;
        },
      } as unknown as KernelAssetApi;

      const kernel = {
        isDisposed: () => false,
        deviceLimits: () => ({ maxStorageBuffersPerShaderStage: 8 }),
        waitSubmittedWorkDone: () => Promise.resolve(),
      };
      const clusterController = new ClusterLodController(kernel as never, assets, () => true);
      const ctrl = new VirtualShadowMapController(kernel as never, assets);
      const makeInput = (
        camX: number,
        lightDir: readonly [number, number, number],
        historyVersion: number,
      ) => ({
        supportsCompute: true,
        deferredPath: true,
        isMsaa: false,
        viewWidth: 256,
        viewHeight: 256,
        hdrFormat: 'rgba16float' as GPUTextureFormat,
        camera: {
          position: [camX, 2.5, 0] as const,
          viewMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -camX, -2.5, 0, 1]),
          projectionMatrix: new Float32Array(16),
          viewProj: new Float32Array(16),
          viewHistoryKey: 'main',
          historyVersion,
        },
        lights: [
          {
            id: 1,
            kind: 'directional' as const,
            direction: lightDir,
            color: [1, 1, 1] as const,
            intensity: 1,
            castShadow: true,
            shadowDistance: 80,
          },
        ],
        shadowLightIdx: 0,
        hasContactShadow: false,
        defaultWhiteTexture: 1 as TextureId,
        defaultMaterialSampler: 1 as SamplerId,
        rowToObjectId: [] as readonly number[],
        resolveObject: () => undefined,
        meshesById: new Map() as never,
        materialsByKey: new Map() as never,
        materialsById: new Map() as never,
        materialMetaById: new Map() as never,
        clusterController,
        clusterConfig: resolveClusterLodConfig(undefined),
        options: {
          enabled: true,
          clipmapLevels: 3 as const,
          firstLevelExtent: 32,
          middleLevelExtent: 64,
          snapPages: 1,
          maxPhysicalPages: 512,
          dynamicBudget: { enabled: true },
        },
      });

      // Frame 1: steady baseline, issues ticket 0x7000_0001
      const f1 = ctrl.prepareFrame(makeInput(0, [0, -1, 0], 0));
      expect(f1).toBeDefined();
      ctrl.commitPreparedFrame();
      const gen1 = must(ctrl.diagnostics).committedProjectionGeneration;

      // High-pressure feedback sample from Frame 1 becomes ready RIGHT BEFORE Frame 2!
      readyPayloads.set(0x7000_0001, makeCounters(768));

      const nextCamX = mode === 'teleport-only' || mode === 'both' ? 48 : 0;
      const nextLight =
        mode === 'rotate-only' || mode === 'both' ? rotLight : ([0, -1, 0] as const);
      const nextHist = mode === 'history-cut' ? 1 : 0;

      const f2 = ctrl.prepareFrame(makeInput(nextCamX, nextLight, nextHist));
      expect(f2).toBeDefined();
      ctrl.commitPreparedFrame();
      const d2 = must(ctrl.diagnostics);

      // Frame 3: verify clean low-pressure sample after Frame 2 is accepted & recovers cleanly
      const ticketF2 = 0x7000_0002;
      readyPayloads.set(ticketF2, makeCounters(128));
      const f3 = ctrl.prepareFrame(makeInput(nextCamX, nextLight, nextHist));
      expect(f3).toBeDefined();
      ctrl.commitPreparedFrame();
      const d3 = must(ctrl.diagnostics);

      return {
        gen1,
        gen2: d2.committedProjectionGeneration,
        f2CacheMode: d2.cacheMode,
        f2Bias: must(d2.dynamicBudget).currentLodBias,
        f2Applied: must(d2.dynamicBudget).feedbackUpdatesApplied,
        f2DroppedStale: must(d2.dynamicBudget).droppedStaleFeedbacks,
        f2DiscardedTicket1: discardedTickets.has(0x7000_0001),
        f3Applied: must(d3.dynamicBudget).feedbackUpdatesApplied,
      };
    };

    const rot = runScenario('rotate-only');
    expect(rot.gen2).toBeGreaterThan(rot.gen1); // strict zero-tolerance depth cache invalidation
    expect(rot.f2CacheMode).toBe('uncached'); // zero stale-depth hits
    expect(rot.f2Bias).toBeGreaterThan(0); // high-pressure sample APPLIED
    expect(rot.f2Applied).toBe(1);
    expect(rot.f2DroppedStale).toBe(0);

    const tele = runScenario('teleport-only');
    expect(tele.f2Bias).toBe(0); // pre-teleport sample DISCARDED
    expect(tele.f2Applied).toBe(0);
    expect(tele.f2DroppedStale).toBe(1);
    expect(tele.f2DiscardedTicket1).toBe(true);
    expect(tele.f3Applied).toBe(1); // fresh post-teleport sample accepted

    const both = runScenario('both');
    expect(both.gen2).toBeGreaterThan(both.gen1); // strict zero-tolerance depth cache invalidation
    expect(both.f2CacheMode).toBe('uncached'); // zero stale-depth hits
    expect(both.f2Bias).toBe(0); // teleport NOT masked by light rotation!
    expect(both.f2Applied).toBe(0);
    expect(both.f2DroppedStale).toBe(1);
    expect(both.f2DiscardedTicket1).toBe(true);
    expect(both.f3Applied).toBe(1);

    const cut = runScenario('history-cut');
    expect(cut.f2Bias).toBe(0);
    expect(cut.f2Applied).toBe(0);
    expect(cut.f2DroppedStale).toBe(1);
    expect(cut.f3Applied).toBe(1);
  });
});
