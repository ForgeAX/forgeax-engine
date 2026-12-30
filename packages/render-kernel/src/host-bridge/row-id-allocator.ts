import type { KernelStandardRenderObjectInput } from '@forgeax/engine-shader/kernel-frame';

let nextGlobalKernelRowId = 1;
const globalRowToEntity = new Map<number, number>();
const globalPrimaryRows = new Set<number>();

export class KernelRowIdAllocator {
  private readonly entityRows = new Map<number, Map<number, number>>();
  private readonly rowToEntity = new Map<number, number>();
  private readonly primaryRows = new Set<number>();
  private readonly retiredRows: number[] = [];

  ensure(eNum: number, submeshIndex: number, chunkIndex = 0): number {
    const pairKey = chunkIndex * 65536 + submeshIndex;
    let perEntity = this.entityRows.get(eNum);
    if (perEntity !== undefined) {
      const existing = perEntity.get(pairKey);
      if (existing !== undefined) return existing;
    } else {
      perEntity = new Map();
      this.entityRows.set(eNum, perEntity);
    }
    const rowId = nextGlobalKernelRowId++;
    perEntity.set(pairKey, rowId);
    this.rowToEntity.set(rowId, eNum);
    globalRowToEntity.set(rowId, eNum);
    if (submeshIndex === 0 && chunkIndex === 0) {
      this.primaryRows.add(rowId);
      globalPrimaryRows.add(rowId);
    }
    return rowId;
  }

  get(eNum: number, submeshIndex: number, chunkIndex = 0): number | undefined {
    return this.entityRows.get(eNum)?.get(chunkIndex * 65536 + submeshIndex);
  }

  release(eNum: number, submeshIndex: number, chunkIndex = 0): number | undefined {
    const perEntity = this.entityRows.get(eNum);
    if (perEntity === undefined) return undefined;
    const pairKey = chunkIndex * 65536 + submeshIndex;
    const rowId = perEntity.get(pairKey);
    if (rowId === undefined) return undefined;
    perEntity.delete(pairKey);
    if (perEntity.size === 0) this.entityRows.delete(eNum);
    this.retiredRows.push(rowId);
    return rowId;
  }

  flushRetired(): void {
    for (let i = 0; i < this.retiredRows.length; i++) {
      const rid = this.retiredRows[i];
      if (rid === undefined) continue;
      this.rowToEntity.delete(rid);
      this.primaryRows.delete(rid);
      globalRowToEntity.delete(rid);
      globalPrimaryRows.delete(rid);
    }
    this.retiredRows.length = 0;
  }

  entityOf(rowId: number): number | undefined {
    return this.rowToEntity.get(rowId);
  }

  isPrimary(rowId: number): boolean {
    return this.primaryRows.has(rowId);
  }

  clear(): void {
    for (const rid of this.rowToEntity.keys()) {
      globalRowToEntity.delete(rid);
      globalPrimaryRows.delete(rid);
    }
    this.entityRows.clear();
    this.rowToEntity.clear();
    this.primaryRows.clear();
    this.retiredRows.length = 0;
  }
}

export function instancedRowEntityId(eNum: number, submeshIndex: number, chunkIndex = 0): number {
  return chunkIndex * 0x10_0000_0000 + (eNum & 0x00ff_ffff) * 4096 + (submeshIndex & 0xfff);
}

export function entityNumFromRowId(rowId: number): number {
  const mapped = globalRowToEntity.get(rowId);
  if (mapped !== undefined) return mapped;
  return Math.floor((rowId % 0x10_0000_0000) / 4096) & 0x00ff_ffff;
}

export function isPrimaryEntityRowId(rowId: number): boolean {
  if (globalRowToEntity.has(rowId)) return globalPrimaryRows.has(rowId);
  return rowId < 0x10_0000_0000 && rowId % 4096 === 0;
}

function shiftMat4ByTranslation(
  src: ArrayLike<number>,
  px: number,
  py: number,
  pz: number,
  shifted: Map<ArrayLike<number>, Float32Array>,
): Float32Array {
  let copy = shifted.get(src);
  if (!copy) {
    copy = src instanceof Float32Array ? src.slice() : Float32Array.from(src);
    copy[12] = (copy[12] ?? 0) + px;
    copy[13] = (copy[13] ?? 0) + py;
    copy[14] = (copy[14] ?? 0) + pz;
    shifted.set(src, copy);
  }
  return copy;
}

export function shiftKernelUpsertsByTranslation(
  upserts: readonly KernelStandardRenderObjectInput[],
  pvt: readonly [number, number, number],
): void {
  const [px, py, pz] = pvt;
  if ((px === 0 && py === 0 && pz === 0) || upserts.length === 0) return;
  const shifted = new Map<ArrayLike<number>, Float32Array>();
  for (let i = 0; i < upserts.length; i++) {
    const u = upserts[i];
    if (!u) continue;
    (u as { worldMatrix: Float32Array }).worldMatrix = shiftMat4ByTranslation(
      u.worldMatrix,
      px,
      py,
      pz,
      shifted,
    );
    if (u.shadowBoundsMatrix !== undefined) {
      (u as { shadowBoundsMatrix?: ArrayLike<number> }).shadowBoundsMatrix = shiftMat4ByTranslation(
        u.shadowBoundsMatrix,
        px,
        py,
        pz,
        shifted,
      );
    }
  }
}

export function hasMaterialValuesUntrackedDisplacement(
  vals: Readonly<Record<string, unknown>> | undefined,
): boolean {
  if (!vals || vals.displacementTexture == null) return false;
  const sc = typeof vals.displacementScale === 'number' ? vals.displacementScale : 0;
  const bi = typeof vals.displacementBias === 'number' ? vals.displacementBias : 0;
  return Math.abs(sc) > 1e-6 || Math.abs(bi) > 1e-6;
}

export function resolveAdaptedEnvironmentTextureId<TId>(
  map: ReadonlyMap<
    string,
    { readonly stage?: string; getMaterialTextureId?(name: string): TId | undefined }
  >,
  source: { readonly owner: string; readonly name?: string | undefined },
): TId | undefined {
  if (source.name !== undefined) {
    const f = map.get(source.owner);
    return f?.stage === 'environment' ? f.getMaterialTextureId?.(source.name) : undefined;
  }
  let found: TId | undefined;
  for (const f of map.values()) {
    if (f.stage !== 'environment') continue;
    const id = f.getMaterialTextureId?.(source.owner);
    if (id !== undefined) {
      if (found !== undefined) return undefined;
      found = id;
    }
  }
  return found;
}

export function resolveBridgeEntityCustomVelocity(params: {
  readonly customVel: import('./custom-surface-sync.js').KernelCustomVelocityTracker;
  readonly reg: import('./asset-bridge-core.js').KernelAssetBridgeRegistryLike;
  readonly expandClusterLodMesh: (
    raw: import('@forgeax/engine-types').MeshAsset,
    rev: number,
  ) => { readonly expandedAsset?: import('@forgeax/engine-types').MeshAsset } | undefined;
  readonly prog: ReturnType<
    import('./asset-bridge-core.js').KernelAssetBridgeCore['resolveCustomVelocityProgram']
  >;
  readonly cachedValues:
    | Readonly<Record<string, import('@forgeax/engine-types').MaterialValue | null | undefined>>
    | undefined;
  readonly assets: import('./skin-palette-manager.js').SkinVelBufferApi;
  readonly supportsCompute: boolean;
  readonly eNum: number;
  readonly matHandle: number;
  readonly meshHandle: number;
  readonly mode: 'rigid' | 'skinned';
  readonly getAttrWindow: Parameters<
    typeof import('./custom-surface-sync.js').buildKernelCustomVelocityVb
  >[2];
  readonly copyNormal: Parameters<
    typeof import('./custom-surface-sync.js').buildKernelCustomVelocityVb
  >[3];
  readonly buildVb: typeof import('./custom-surface-sync.js').buildKernelCustomVelocityVb;
}): import('./skin-palette-manager.js').VelocityCustomSurfaceResolution | undefined {
  const { customVel, reg, prog, matHandle, meshHandle, mode } = params;
  if (prog === undefined) return customVel.clearEntityProgram(params.eNum);
  return customVel.resolveEntity({
    eNum: params.eNum,
    matHandle,
    meshHandle,
    mode,
    supportsCompute: params.supportsCompute,
    assets: params.assets,
    prog,
    readMeshRevision: () => {
      const r = reg.revision?.(meshHandle as never);
      return r?.ok ? r.value : 0;
    },
    buildPackedVb: () => {
      const sn = reg.snapshot(meshHandle as never);
      if (!sn.ok) return undefined;
      try {
        const mr = sn.value.read<import('@forgeax/engine-types').MeshAsset>(meshHandle);
        const rawMesh = mr.ok && mr.value?.kind === 'mesh' ? mr.value : undefined;
        const revR = reg.revision?.(meshHandle as never);
        const mesh =
          rawMesh?.clusterLod !== undefined
            ? (params.expandClusterLodMesh(rawMesh, revR?.ok ? revR.value : 0)?.expandedAsset ??
              rawMesh)
            : rawMesh;
        return mesh !== undefined
          ? params.buildVb(mesh, mode === 'skinned', params.getAttrWindow, params.copyNormal)
          : undefined;
      } finally {
        sn.value.dispose();
      }
    },
    readLiveValues: () => {
      if (prog && prog.slots.length > 0) {
        const sn = reg.snapshot(matHandle as never);
        if (sn.ok) {
          try {
            const mr = sn.value.read<import('@forgeax/engine-types').MaterialAsset>(matHandle);
            if (mr.ok && mr.value?.values) return mr.value.values;
          } finally {
            sn.value.dispose();
          }
        }
      }
      return params.cachedValues ?? {};
    },
  });
}

export function collectKernelSubsurfaceProfiles(
  reg: import('./scene-helpers.js').MaterialSnapshotReaderLike | undefined,
  handles: Iterable<number>,
  CacheCtor: typeof import('./scene-helpers.js').MaterialChainSnapshotCache,
): readonly import('./scene-helpers.js').SubsurfaceProfileEntry[] {
  const cache = new CacheCtor();
  return cache.collectSubsurfaceWith(handles, (h) =>
    cache.readWith(
      reg,
      h as never,
      () => Number(h),
      (_r, p) => (typeof p === 'number' && p > 0 ? p : undefined),
    ),
  );
}
