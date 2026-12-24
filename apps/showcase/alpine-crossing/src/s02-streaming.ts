import type { AssetRegistry } from '@forgeax/engine/assets-runtime';
import type { EntityHandle, World } from '@forgeax/engine/ecs';
import {
  deriveVertexLayoutProjectionFromMask,
  meshAttributeLayout,
} from '@forgeax/engine/geometry';
import { decodeClusterLodRootPack } from '@forgeax/engine/pack';
import {
  MeshFilter,
  MeshRenderer,
  type Renderer,
  Visibility,
  VisibilityStateValue,
} from '@forgeax/engine/render';
import { Name, propagateTransforms, Transform } from '@forgeax/engine/scene';
import type { AssetHandle, MeshAsset } from '@forgeax/engine/types';

type StreamingController = NonNullable<Renderer['clusterLodStreaming']>;

export type S02PageFaultPlan = 'ok' | 'pause-in-flight' | 'fail-http-then-corrupt-then-ok';

export interface S02BridgeSceneBinding {
  readonly archHandle: AssetHandle<'mesh'>;
  readonly rootPackBytes: Uint8Array;
  readonly stoneMaterial: AssetHandle<'material'>;
  readonly archEntityKeys: readonly string[];
  readonly referenceArchTransform: {
    readonly pos: readonly [number, number, number];
    readonly quat: readonly [number, number, number, number];
    readonly scale: readonly [number, number, number];
  };
}

export interface S02ClientFetchLogEntry {
  readonly seq: number;
  readonly pageId: number;
  readonly attempt: number;
  readonly url: string;
  readonly outcome: string;
  readonly byteLength: number;
  readonly timestampMs: number;
}

export function isS02StreamingRequested(): boolean {
  return new URLSearchParams(location.search).get('s02') === '1';
}

export function buildFxcrRootOnlyAsset(
  data: ArrayBuffer,
  key: string,
  category: string,
  slotNames?: readonly string[],
): { readonly mesh: MeshAsset; readonly rootPackBytes: Uint8Array } {
  const rootPackBytes = new Uint8Array(data);
  const rootPack = decodeClusterLodRootPack(rootPackBytes).unwrap();
  const layout = deriveVertexLayoutProjectionFromMask(15).unwrap();
  const vCopy = rootPack.rootVertexBytes.slice();
  const iCopy = (rootPack.rootFallbackIndices ?? rootPack.rootIndices).slice();
  const fbSubs = rootPack.rootFallbackSubmeshes;
  const submeshes =
    fbSubs && fbSubs.length > 0
      ? fbSubs.map((s) => ({
          indexOffset: s.firstIndex,
          indexCount: s.indexCount,
          materialSlot: s.materialSlot,
          topology: 'triangle-list' as const,
          vertexCount: rootPack.rootVertexCount,
        }))
      : [
          {
            indexOffset: 0,
            indexCount: iCopy.length,
            materialSlot: 0,
            topology: 'triangle-list' as const,
            vertexCount: rootPack.rootVertexCount,
          },
        ];
  const slotCount = Math.max(
    1,
    rootPack.materialSlots?.length ?? 0,
    ...submeshes.map((s) => s.materialSlot + 1),
  );
  const materialSlots = Array.from({ length: slotCount }, (_, idx) => ({
    slotName: slotNames?.[idx] ?? (slotCount > 1 ? `${key}_slot${idx}` : key),
  }));
  const mesh: MeshAsset = {
    kind: 'mesh',
    attributeStorage: 'interleaved',
    vertices: new Float32Array(vCopy.buffer, vCopy.byteOffset, vCopy.byteLength / 4),
    indices: iCopy,
    clusterLodRootPack: rootPackBytes,
    attributes: meshAttributeLayout(layout),
    aabb: Float32Array.of(...rootPack.boundsMin, ...rootPack.boundsMax),
    submeshes,
    materialSlots,
    geometryProvenance: {
      assetLabel: key,
      category,
      sourceDownloadKey: `${key}.fxcr`,
      downloadedSourceBytes: data.byteLength,
      decodedOrGeneratedBytes: vCopy.byteLength + iCopy.byteLength,
      transientInFlightPeakBytes: 'unknown',
      fileBytes: data.byteLength,
    },
  };
  return { mesh, rootPackBytes };
}

interface PagePauseGate {
  readonly promise: Promise<void>;
  release(): void;
}

function createPauseGate(): PagePauseGate {
  let release!: () => void;
  const promise = new Promise<void>((r) => {
    release = r;
  });
  return { promise, release };
}

async function awaitPauseOrAbort(gate: PagePauseGate, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new Error('page-fetch-aborted');
  await Promise.race([
    gate.promise,
    new Promise<void>((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('page-fetch-aborted')), {
        once: true,
      });
    }),
  ]);
}

async function fetchPageHttpBytes(url: string, signal: AbortSignal): Promise<Uint8Array> {
  const response = await fetch(url, { signal, cache: 'no-store' });
  if (!response.ok) {
    throw new Error(`http-${response.status}:${url}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

export function createAlpineS02StreamingHarness(args: {
  readonly controller: StreamingController | undefined;
  readonly binding: S02BridgeSceneBinding | undefined;
  readonly world: World;
  readonly assets: AssetRegistry;
  readonly expectedObjectKeys: string[];
  readonly expectedMaterialSlots: Map<string, readonly number[]>;
}) {
  const { controller, binding, world, assets, expectedObjectKeys, expectedMaterialSlots } = args;
  if (!controller || !binding) return undefined;

  const faultPlans = new Map<number, S02PageFaultPlan>();
  const faultCursors = new Map<number, number>();
  const pauseGates = new Map<number, PagePauseGate>();
  const activeHandles = new Map<number, ReturnType<StreamingController['requestPage']>>();
  const clientFetchLog: S02ClientFetchLogEntry[] = [];
  let fetchSeq = 0;
  let duplicateEntity: EntityHandle | undefined;
  let duplicateKey: string | undefined;
  let secondaryHandle: AssetHandle<"mesh"> | undefined;
  let secondaryEntity: EntityHandle | undefined;
  let secondaryKey: string | undefined;
  let holdFrameCompletions = false;
  const heldFrameGates = new Map<number, PagePauseGate>();

  controller.setFrameCompletionInterceptor(async (frameId, _epoch, defaultWait) => {
    await defaultWait();
    if (!holdFrameCompletions) return;
    let gate = heldFrameGates.get(frameId);
    if (!gate) {
      gate = createPauseGate();
      heldFrameGates.set(frameId, gate);
    }
    await gate.promise;
  });

  const recordLog = (pageId: number, attempt: number, url: string, outcome: string, len = 0) => {
    clientFetchLog.push({
      seq: ++fetchSeq,
      pageId,
      attempt,
      url,
      outcome,
      byteLength: len,
      timestampMs: Number(performance.now().toFixed(2)),
    });
  };

  controller.registerPageFetcher(binding.archHandle, async (ctx) => {
    const plan = faultPlans.get(ctx.pageId) ?? 'ok';
    const baseUrl = `data/arch.page${ctx.pageId}.fxcp`;
    if (plan === 'pause-in-flight') {
      let gate = pauseGates.get(ctx.pageId);
      if (!gate) {
        gate = createPauseGate();
        pauseGates.set(ctx.pageId, gate);
      }
      recordLog(ctx.pageId, ctx.attempt, baseUrl, 'paused-in-flight');
      await awaitPauseOrAbort(gate, ctx.signal);
    }
    if (plan === 'fail-http-then-corrupt-then-ok') {
      const step = (faultCursors.get(ctx.pageId) ?? 0) + 1;
      faultCursors.set(ctx.pageId, step);
      if (step === 1) {
        const failUrl = `${baseUrl}?s02_fault=500`;
        try {
          return await fetchPageHttpBytes(failUrl, ctx.signal);
        } catch (err) {
          recordLog(ctx.pageId, ctx.attempt, failUrl, `transfer-error:${String(err)}`);
          throw err;
        }
      }
      if (step === 2) {
        const clean = await fetchPageHttpBytes(`${baseUrl}?s02_attempt=corrupt`, ctx.signal);
        const bad = clean.slice();
        bad[bad.length - 1] = ((bad[bad.length - 1] ?? 0) ^ 0xff) & 0xff;
        recordLog(ctx.pageId, ctx.attempt, baseUrl, 'corrupted-checksum-payload', bad.byteLength);
        return bad;
      }
    }
    const bytes = await fetchPageHttpBytes(baseUrl, ctx.signal);
    recordLog(ctx.pageId, ctx.attempt, baseUrl, '200-ok', bytes.byteLength);
    return bytes;
  });

  return {
    enabled: true as const,
    archEntityKeys: binding.archEntityKeys,
    setPageFaultPlan(pageId: number, plan: S02PageFaultPlan) {
      faultPlans.set(pageId, plan);
      faultCursors.set(pageId, 0);
      if (plan === 'pause-in-flight') {
        pauseGates.set(pageId, createPauseGate());
      } else {
        pauseGates.get(pageId)?.release();
        pauseGates.delete(pageId);
      }
    },
    releasePausedPage(pageId: number) {
      pauseGates.get(pageId)?.release();
      pauseGates.delete(pageId);
    },
    requestPage(pageId: number, opts?: { readonly maxRetries?: number; readonly retryDelayMs?: number }) {
      const handle = controller.requestPage(binding.archHandle, pageId, {
        maxRetries: opts?.maxRetries ?? 3,
        retryDelayMs: opts?.retryDelayMs ?? 15,
      });
      activeHandles.set(pageId, handle);
      return {
        pageId,
        requestToken: handle.requestToken,
        decoded: handle.decoded,
        uploaded: handle.uploaded,
        confirmed: handle.confirmed,
        cancel: () => handle.cancel(),
      };
    },
    cancelPage(pageId: number): boolean {
      const cancelled = controller.cancelPageRequest(binding.archHandle, pageId);
      pauseGates.get(pageId)?.release();
      pauseGates.delete(pageId);
      activeHandles.delete(pageId);
      return cancelled;
    },
    setHoldPublishConfirmation(pageId: number, hold: boolean) {
      controller.setHoldPublishConfirmation(binding.archHandle, pageId, hold);
    },
    confirmPagePublish(pageId: number): boolean {
      return controller.confirmPagePublish(binding.archHandle, pageId);
    },
    evictPage(pageId: number): boolean {
      return controller.evictPage(binding.archHandle, pageId);
    },
    spawnCoDepthDuplicateFault(mode: 'same-handle' | 'coarse-root' = 'same-handle'): string {
      if (duplicateEntity !== undefined) return duplicateKey ?? '';
      const handle =
        mode === 'same-handle'
          ? binding.archHandle
          : assets.create(buildFxcrRootOnlyAsset(binding.rootPackBytes.slice().buffer, 'arch_dup', 'arch').mesh).unwrap();
      const t = binding.referenceArchTransform;
      const e = world
        .spawn(
          { component: Name, data: { value: 'arch:co-depth-duplicate-fault' } },
          {
            component: Transform,
            data: {
              pos: [...t.pos],
              quat: [...t.quat],
              scale: [...t.scale],
            },
          },
          { component: MeshFilter, data: { assetHandle: handle } },
          { component: MeshRenderer, data: { materials: [binding.stoneMaterial] } },
          { component: Visibility, data: { state: VisibilityStateValue.visible } },
        )
        .unwrap();
      propagateTransforms(world).unwrap();
      duplicateEntity = e;
      duplicateKey = `entity:${Number(e)}`;
      expectedObjectKeys.push(duplicateKey);
      expectedMaterialSlots.set(duplicateKey, [0]);
      return duplicateKey;
    },
    clearCoDepthDuplicateFault(): boolean {
      if (duplicateEntity === undefined) return false;
      world.despawn(duplicateEntity).unwrap();
      propagateTransforms(world).unwrap();
      if (duplicateKey !== undefined) {
        const idx = expectedObjectKeys.indexOf(duplicateKey);
        if (idx >= 0) expectedObjectKeys.splice(idx, 1);
        expectedMaterialSlots.delete(duplicateKey);
      }
      duplicateEntity = undefined;
      duplicateKey = undefined;
      return true;
    },
    setActivePhysicalSlotLimit(limit: number | undefined) {
      controller.setActivePhysicalSlotLimit(limit);
    },
    setGpuBudgetBytes(budgetBytes: number | undefined) {
      controller.setGpuBudgetBytes(budgetBytes);
    },
    setHoldSubmittedFrames(hold: boolean) {
      holdFrameCompletions = hold;
      if (!hold) {
        for (const g of heldFrameGates.values()) g.release();
        heldFrameGates.clear();
      }
    },
    releaseSubmittedFrameReceipt(frameId: number): boolean {
      const g = heldFrameGates.get(frameId);
      if (!g) return false;
      heldFrameGates.delete(frameId);
      g.release();
      return true;
    },
    injectStaleFrameCompletion(frameId: number, epoch?: number) {
      return controller.completeSubmittedFrame(frameId, epoch);
    },
    recoverDeviceRootFirst() {
      holdFrameCompletions = false;
      for (const g of heldFrameGates.values()) g.release();
      heldFrameGates.clear();
      const res = controller.recoverDeviceRootFirst();
      return { ok: res.ok, keys: res.ok ? res.value : [] };
    },
    spawnSecondaryStreamedArch(): { readonly objectKey: string; readonly meshKey: number } {
      if (secondaryEntity !== undefined && secondaryHandle !== undefined) {
        return { objectKey: secondaryKey ?? "", meshKey: Number(secondaryHandle) };
      }
      const handle = assets
        .create(
          buildFxcrRootOnlyAsset(binding.rootPackBytes.slice().buffer, "arch_secondary_s03", "arch")
            .mesh,
        )
        .unwrap();
      controller.registerPageFetcher(handle, async (ctx) => {
        const baseUrl = `data/arch.page${ctx.pageId}.fxcp`;
        const bytes = await fetchPageHttpBytes(baseUrl, ctx.signal);
        recordLog(ctx.pageId, ctx.attempt, `secondary:${baseUrl}`, "200-ok", bytes.byteLength);
        return bytes;
      });
      const t = binding.referenceArchTransform;
      const e = world
        .spawn(
          { component: Name, data: { value: "arch:s03-secondary-slot-reuse" } },
          {
            component: Transform,
            data: {
              pos: [t.pos[0] + 18.0, t.pos[1], t.pos[2] - 6.0],
              quat: [...t.quat],
              scale: [...t.scale],
            },
          },
          { component: MeshFilter, data: { assetHandle: handle } },
          { component: MeshRenderer, data: { materials: [binding.stoneMaterial] } },
          { component: Visibility, data: { state: VisibilityStateValue.visible } },
        )
        .unwrap();
      propagateTransforms(world).unwrap();
      secondaryHandle = handle;
      secondaryEntity = e;
      secondaryKey = `entity:${Number(e)}`;
      expectedObjectKeys.push(secondaryKey);
      expectedMaterialSlots.set(secondaryKey, [0]);
      return { objectKey: secondaryKey, meshKey: Number(handle) };
    },
    requestSecondaryPage(pageId: number) {
      if (secondaryHandle === undefined) {
        return {
          pageId,
          decoded: Promise.resolve(false),
          uploaded: Promise.resolve(false),
          confirmed: Promise.resolve(false),
          cancel: () => false,
        };
      }
      const handle = controller.requestPage(secondaryHandle, pageId, {
        maxRetries: 2,
        retryDelayMs: 10,
      });
      return {
        pageId,
        requestToken: handle.requestToken,
        decoded: handle.decoded,
        uploaded: handle.uploaded,
        confirmed: handle.confirmed,
        cancel: () => handle.cancel(),
      };
    },
    despawnSecondaryStreamedArch(options?: { readonly keepCachedAsset?: boolean }): boolean {
      if (secondaryEntity === undefined) return false;
      world.despawn(secondaryEntity).unwrap();
      propagateTransforms(world).unwrap();
      if (secondaryKey !== undefined) {
        const idx = expectedObjectKeys.indexOf(secondaryKey);
        if (idx >= 0) expectedObjectKeys.splice(idx, 1);
        expectedMaterialSlots.delete(secondaryKey);
      }
      if (secondaryHandle !== undefined && options?.keepCachedAsset !== true) {
        controller.unloadMesh(secondaryHandle);
        secondaryHandle = undefined;
      }
      secondaryEntity = undefined;
      secondaryKey = undefined;
      return true;
    },
    unloadSecondaryCachedArch(): boolean {
      if (secondaryHandle === undefined) return false;
      const ok = controller.unloadMesh(secondaryHandle);
      secondaryHandle = undefined;
      return ok;
    },
    getHandoverDiagnostics() {
      return {
        handover: controller.getHandoverAndBudgetDiagnostics(),
        primaryAsset: controller.getAssetDiagnostics(binding.archHandle),
        secondaryAsset:
          secondaryHandle !== undefined ? controller.getAssetDiagnostics(secondaryHandle) : null,
        heldSubmittedFrames: [...heldFrameGates.keys()].sort((a, b) => a - b),
      };
    },
    getDiagnostics() {
      return {
        asset: controller.getAssetDiagnostics(binding.archHandle),
        secondaryAsset:
          secondaryHandle !== undefined ? controller.getAssetDiagnostics(secondaryHandle) : null,
        handover: controller.getHandoverAndBudgetDiagnostics(),
        archEntityKeys: binding.archEntityKeys,
        clientFetchLog: [...clientFetchLog],
        duplicateFaultKey: duplicateKey ?? null,
      };
    },
  };
}
