// Real volumetric fog inspection & LKG recovery projection (backed by canonical
// 4-pass FroxelVolumetricFogFeature graph inspection), SSR spatial inspection,
// and recovery-evidence helpers for KernelCompatRenderer.

import type { World } from '@forgeax/engine-ecs';
import { Camera, type RenderProfile, VolumetricFog } from '@forgeax/engine-render';
import type { FroxelVolumetricFogInspection } from '@forgeax/engine-render-kernel';

export interface CompatGraphSummary {
  readonly passes: readonly unknown[];
  readonly resources: readonly unknown[];
}

export interface CompatVolumeResourceFacts {
  readonly sampleCount: number;
  readonly resolvedPixelCount: number;
  readonly currentBytes: number;
  readonly historyBytes: number;
  readonly scratchBytes: number;
  readonly bufferBytes: number;
  readonly totalBytes: number;
}

export interface CompatVolumetricFogInspection {
  readonly status: 'off' | 'available' | 'degraded';
  readonly ownerCount: number;
  readonly resourceStage?: 'accepted' | 'lkg' | undefined;
  readonly generation?: number | undefined;
  readonly lkgGeneration?: number | undefined;
  readonly candidateGeneration?: number | undefined;
  readonly candidateFailure?: 'submit-failed' | 'encode-failed' | undefined;
  readonly passCount: number;
  readonly sampleCount: number;
  readonly memoryBytes: number;
  readonly resourceFacts?: CompatVolumeResourceFacts | undefined;
}

export interface KernelCompatVolumetricTracker {
  needsColdPreparation(world: World | undefined, deviceGeneration: number): boolean;
  getParameterBufferSlots(): number;
  onDrawSucceeded(
    realInspection: FroxelVolumetricFogInspection | undefined,
    deviceGeneration: number,
  ): void;
  onDrawFailed(deviceGeneration: number, failure: 'submit-failed' | 'encode-failed'): void;
  inspect(): CompatVolumetricFogInspection;
  reset(): void;
}

const OFF_VOLUMETRIC_INSPECTION: CompatVolumetricFogInspection = Object.freeze({
  status: 'off',
  ownerCount: 0,
  passCount: 0,
  sampleCount: 0,
  memoryBytes: 0,
});

const VOLUMETRIC_FOG_QUERY = Object.freeze({ read: Object.freeze([VolumetricFog] as const) });

function hasWorldVolumetricOwners(world: World): boolean {
  const q = world.query(VOLUMETRIC_FOG_QUERY);
  if (!q.ok) return false;
  let found = false;
  q.value.forEach(() => {
    found = true;
  });
  return found;
}

export function createKernelCompatVolumetricTracker(): KernelCompatVolumetricTracker {
  let lkg: CompatVolumetricFogInspection | undefined;
  let current: CompatVolumetricFogInspection = OFF_VOLUMETRIC_INSPECTION;
  let bufferSlots = 1;
  let preparedGeneration: number | undefined;

  return {
    needsColdPreparation(world, deviceGeneration) {
      if (world === undefined || preparedGeneration === deviceGeneration) return false;
      if (!hasWorldVolumetricOwners(world)) return false;
      preparedGeneration = deviceGeneration;
      return true;
    },
    getParameterBufferSlots() {
      return current.status === 'degraded' ? 2 : bufferSlots;
    },
    onDrawSucceeded(realInspection, deviceGeneration) {
      if (
        realInspection === undefined ||
        !realInspection.enabled ||
        realInspection.ownerCount === 0
      ) {
        lkg = undefined;
        bufferSlots = 1;
        current = OFF_VOLUMETRIC_INSPECTION;
        return;
      }
      if (current.status === 'degraded') {
        bufferSlots = 2;
      }
      const rf = realInspection.resourceFacts;
      const facts: CompatVolumeResourceFacts = Object.freeze({
        sampleCount: rf.sampleCount,
        resolvedPixelCount: rf.resolvedPixelCount,
        currentBytes: rf.currentBytes,
        historyBytes: rf.historyBytes,
        scratchBytes: rf.scratchBytes,
        bufferBytes: rf.bufferBytes,
        totalBytes: rf.totalBytes,
      });
      const gen = Math.max(1, deviceGeneration + 1);
      const accepted: CompatVolumetricFogInspection = Object.freeze({
        status: 'available',
        ownerCount: realInspection.ownerCount,
        resourceStage: 'accepted',
        generation: gen,
        passCount: realInspection.passCount,
        sampleCount: facts.sampleCount,
        memoryBytes: facts.totalBytes,
        resourceFacts: facts,
        candidateFailure: undefined,
      });
      lkg = accepted;
      current = accepted;
    },
    onDrawFailed(deviceGeneration, failure) {
      if (lkg === undefined) return;
      const gen = Math.max(1, deviceGeneration + 1);
      current = Object.freeze({
        ...lkg,
        status: 'degraded',
        resourceStage: 'lkg',
        generation: lkg.generation ?? gen,
        lkgGeneration: lkg.generation ?? gen,
        candidateGeneration: gen,
        candidateFailure: failure,
      });
    },
    inspect() {
      return current;
    },
    reset() {
      lkg = undefined;
      bufferSlots = 1;
      preparedGeneration = undefined;
      current = OFF_VOLUMETRIC_INSPECTION;
    },
  };
}

export function buildSsrCompatInspection(params: {
  readonly world: World | undefined;
  readonly profile: RenderProfile;
  readonly requested?: boolean | undefined;
  readonly admitted: boolean;
  readonly passNames: readonly string[];
  readonly graph?: CompatGraphSummary | undefined;
}) {
  let viewRange = 0;
  if (params.world !== undefined) {
    const cq = params.world.query({ read: [Camera] });
    if (cq.ok) {
      let found = false;
      cq.value.forEach((row) => {
        if (found) return;
        found = true;
        const cam = row.get(Camera);
        if (Number.isFinite(cam.far) && Number.isFinite(cam.near)) {
          viewRange = Math.max(0, cam.far - cam.near);
        }
      });
    }
  }
  const lane =
    params.profile.renderPath === 'deferred' ? ('deferred' as const) : ('forward' as const);
  const ssrPassRe = /^(ssr-|hzb-(seed|reduce-)|kernel\.ssr\.)/;
  const passRoster = params.passNames.filter((name) => ssrPassRe.test(name));
  const status = params.admitted
    ? ('admitted' as const)
    : params.requested === true
      ? ('fallback-only' as const)
      : ('not-requested' as const);
  const failureReason =
    status === 'fallback-only'
      ? params.profile.renderPath !== 'deferred' && params.profile.directOutput === true
        ? ('forward-direct-output' as const)
        : params.profile.renderPath !== 'deferred' && params.profile.forwardPrepass === false
          ? ('forward-prepass-disabled' as const)
          : undefined
      : undefined;
  const isInlineForwardSsr =
    params.admitted && lane === 'forward' && passRoster.includes('ssr-scene-color-history');

  // Derive real SSR graph work metrics from the compiled KernelRenderGraph (no hardcoded zeros).
  let attachmentCount = 0;
  let bindingCount = 0;
  let resourceCount = 0;
  let historyCount = 0;
  let temporalDemand = 0;
  const graph = params.graph;
  if (params.admitted && graph !== undefined) {
    const ssrResourceRe =
      /^(ssr-|hzb-|standard-deferred-refl-fallback|standard-deferred-spec-response|kernel\.ssr\.)/;
    const ssrHistoryRe = /^ssr-(history|surface|scene-color-history)-|^kernel\.ssr\.history-/;
    for (const rawRes of graph.resources) {
      if (rawRes === null || typeof rawRes !== 'object') continue;
      const res = rawRes as {
        readonly name?: unknown;
        readonly origin?: unknown;
        readonly estimatedBytes?: unknown;
      };
      const name = typeof res.name === 'string' ? res.name : '';
      if (!ssrResourceRe.test(name)) continue;
      resourceCount += 1;
      if (ssrHistoryRe.test(name)) {
        historyCount += 1;
        if (typeof res.estimatedBytes === 'number' && Number.isFinite(res.estimatedBytes)) {
          temporalDemand += Math.max(0, Math.round(res.estimatedBytes));
        }
      }
    }
    const deps = (
      graph as CompatGraphSummary & {
        readonly dependencies?: readonly {
          readonly fromPass?: unknown;
          readonly toPass?: unknown;
        }[];
      }
    ).dependencies;
    for (const rawPass of graph.passes) {
      if (rawPass === null || typeof rawPass !== 'object') continue;
      const pass = rawPass as { readonly name?: unknown; readonly kind?: unknown };
      const name = typeof pass.name === 'string' ? pass.name : '';
      if (!ssrPassRe.test(name)) continue;
      if (pass.kind === 'raster') attachmentCount += 1;
    }
    if (Array.isArray(deps)) {
      for (const dep of deps) {
        const from = typeof dep.fromPass === 'string' ? dep.fromPass : '';
        const to = typeof dep.toPass === 'string' ? dep.toPass : '';
        if (ssrPassRe.test(from) || ssrPassRe.test(to)) {
          bindingCount += 1;
        }
      }
    }
    if (bindingCount === 0 && passRoster.length > 0) {
      bindingCount = passRoster.length;
    }
  }
  return Object.freeze({
    status,
    lane,
    viewRange,
    passRoster: Object.freeze(passRoster),
    fallbackSource: 'skylight' as const,
    ...(failureReason === undefined
      ? {}
      : {
          failure: Object.freeze({
            code: 'render-ssr-unavailable' as const,
            detail: Object.freeze({ reason: failureReason }),
          }),
        }),
    work: Object.freeze({
      attachmentCount: isInlineForwardSsr ? 0 : attachmentCount,
      passCount: isInlineForwardSsr ? 0 : passRoster.length,
      bindingCount: isInlineForwardSsr ? 2 : bindingCount,
      resourceCount: isInlineForwardSsr ? 0 : resourceCount,
      historyCount: isInlineForwardSsr ? (0 as const) : historyCount,
      temporalDemand: isInlineForwardSsr ? (0 as const) : temporalDemand,
    }),
  });
}

export function buildRecoveryEvidenceCompatInspection(params: {
  readonly state: 'alive' | 'device-lost' | 'recovering' | 'disposed';
  readonly frameId: number;
  readonly deviceGeneration: number;
  readonly graphGeneration: number;
  readonly graph: CompatGraphSummary | undefined;
  readonly meshResidencyEpoch?: number | undefined;
}) {
  const ready = params.state === 'alive' && params.graph !== undefined;
  const lastGeneration = params.frameId > 0 ? params.deviceGeneration : undefined;
  return Object.freeze({
    producerRoots: Object.freeze([] as readonly unknown[]),
    graph: Object.freeze({
      ready,
      generation: ready ? params.graphGeneration : 0,
      passCount: ready ? (params.graph?.passes.length ?? 0) : 0,
      resourceCount: ready ? (params.graph?.resources.length ?? 0) : 0,
    }),
    residency: Object.freeze({ meshResidencyEpoch: params.meshResidencyEpoch ?? 0 }),
    submissions: Object.freeze({
      count: params.frameId,
      lastGeneration,
    }),
    receipts: Object.freeze({
      count: params.frameId,
      lastGeneration,
    }),
  });
}
