import type { AssetRegistry, MaterialRenderProjection } from '@forgeax/engine-assets-runtime';
import {
  type AssetChange,
  AssetClosure,
  runtimeAssetReference,
  runtimeAssetSource,
  runtimeAssets,
} from '@forgeax/engine-assets-runtime/internal';
import type { MaterialCookRasterContext } from '@forgeax/engine-pack/material-cook';
import {
  isOwnedRenderFeatureProgramData,
  ownRenderFeatureProgramData,
  RenderFeatureStageFailedError,
} from '@forgeax/engine-render/internal';
import { isMissingMaterialProgramError } from '@forgeax/engine-render-kernel';
import {
  type Asset,
  type AssetError,
  type AssetReferenceOwner,
  collectWaterAssetReferences,
  ok,
  type Result,
} from '@forgeax/engine-types';
import { type PublishedAssetPatch, publishAssetPatch } from './asset-patch';
import { cloneOwnedPublicationAsset } from './clone-asset';
import type { RenderPublication } from './record';

export class PublishedAssetClosure {
  private readonly closure = new AssetClosure();
  get size(): number {
    return this.closure.size;
  }
  begin(owner: AssetReferenceOwner) {
    const records = runtimeAssets(owner);
    const tx = this.closure.begin(owner);
    const patches = new Map<number, PublishedAssetPatch>();
    return {
      acquire: tx.acquire,
      release: tx.release,
      update: (handle: number, change?: AssetChange): void => {
        if (!tx.update(handle)) return;
        const base = this.closure.version(handle);
        const patch =
          change === undefined || base === undefined
            ? undefined
            : publishAssetPatch(records.resolveStoredAsset<Asset>(handle).unwrap(), change, base);
        if (patch !== undefined) patches.set(handle, patch);
      },
      rows: (
        usePrepared?: (handle: number, revision: number) => boolean,
      ): readonly (readonly [number, Asset, number])[] => {
        const rows: (readonly [number, Asset, number])[] = [];
        for (const handle of tx.changed) {
          if (!tx.has(handle) || patches.has(handle)) continue;
          const rev = tx.version(handle) ?? 0;
          if (usePrepared?.(handle, rev)) continue;
          rows.push([handle, records.resolveStoredAsset<Asset>(handle).unwrap(), rev]);
        }
        return rows;
      },
      patches: (): readonly PublishedAssetPatch[] =>
        [...patches.values()].filter(({ handle }) => tx.has(handle)),
      retired: tx.retired,
      commit: tx.commit,
    };
  }
  clear(): void {
    this.closure.clear();
  }
}

export class ReceivingMaterialProjections {
  private readonly cache = new WeakMap<
    MaterialRenderProjection,
    { readonly domain: string; readonly projection: MaterialRenderProjection }
  >();
  project(
    source: MaterialRenderProjection | undefined,
    context: MaterialCookRasterContext | undefined,
  ): MaterialRenderProjection | undefined {
    if (source === undefined || context === undefined) return source;
    const domain = `${context.backend}/${context.capability}`;
    const known = this.cache.get(source);
    if (known?.domain === domain) return known.projection;
    const passes = source.passes.map((pass) => ({
      ...pass,
      programs: pass.programs.filter(
        ({ context: c }) =>
          c.backend === context.backend &&
          (c.pipeline === 'ray' || c.capability === context.capability),
      ),
    }));
    const projection =
      passes.some((p) => p.programs.length === 0) ||
      passes.every((p, i) => p.programs.length === source.passes[i]?.programs.length)
        ? source
        : { ...source, passes };
    this.cache.set(source, { domain, projection });
    return projection;
  }
}

export class PublishedMaterialProjections {
  private readonly byHandle = new Map<number, MaterialRenderProjection | undefined>();
  private readonly holders = new Map<object, Set<number>>();
  private readonly detached = new WeakMap<object, object>();

  private detach = (p: MaterialRenderProjection | undefined): MaterialRenderProjection | null => {
    if (p === undefined) return null;
    const hit = this.detached.get(p) as MaterialRenderProjection | undefined;
    if (hit !== undefined) return hit;
    const owned = ownRenderFeatureProgramData(p);
    if (!isOwnedRenderFeatureProgramData(owned)) return structuredClone(p);
    this.detached.set(p, owned);
    return owned;
  };

  row(
    handle: number,
    projection: MaterialRenderProjection | undefined,
    retiring: readonly number[],
  ): {
    readonly materialProjection?: MaterialRenderProjection | null;
    readonly materialProjectionSource?: number;
  } {
    if (this.byHandle.has(handle) && this.byHandle.get(handle) === projection) return {};
    if (projection !== undefined) {
      for (const holder of this.holders.get(projection) ?? []) {
        if (!retiring.includes(holder)) return { materialProjectionSource: holder };
      }
    }
    return { materialProjection: this.detach(projection) };
  }

  accept(
    retired: readonly number[],
    published: ReadonlyMap<number, MaterialRenderProjection | undefined>,
  ): void {
    for (const h of retired) this.release(h);
    for (const [h, proj] of published) {
      this.release(h);
      this.byHandle.set(h, proj);
      if (proj === undefined) continue;
      let set = this.holders.get(proj);
      if (set === undefined) {
        set = new Set();
        this.holders.set(proj, set);
      }
      set.add(h);
    }
  }

  clear(): void {
    this.byHandle.clear();
    this.holders.clear();
  }

  private release(handle: number): void {
    const proj = this.byHandle.get(handle);
    this.byHandle.delete(handle);
    if (proj === undefined) return;
    const set = this.holders.get(proj);
    set?.delete(handle);
    if (set?.size === 0) this.holders.delete(proj);
  }
}

export function buildPacketAssetRow(
  assets: AssetRegistry,
  publishedProjections: PublishedMaterialProjections,
  handle: number,
  value: Asset,
  assetRevision: number,
  materialProjections: ReadonlyMap<number, MaterialRenderProjection | undefined>,
  retired: readonly number[],
): RenderPublication['assets'][number] {
  const guid = runtimeAssetSource(assets, handle);
  const sourceKey = guid === undefined ? undefined : assets.sourceKeyOf(guid);
  return {
    handle,
    revision: assetRevision,
    value: cloneOwnedPublicationAsset(value),
    ...(value.kind === 'material'
      ? publishedProjections.row(handle, materialProjections.get(handle), retired)
      : {}),
    ...(guid === undefined ? {} : { guid }),
    ...(sourceKey === undefined ? {} : { sourceKey }),
  };
}

export function resolveCurrentFeatureAsset(
  assets: AssetRegistry,
  identity: string | number,
  captured: Asset,
): number | undefined {
  const handle = typeof identity === 'string' ? runtimeAssetReference(assets, identity) : identity;
  if (handle === undefined) return undefined;
  const cur = runtimeAssets(assets).resolveAsset(handle);
  return cur.ok && cur.value === captured ? Number(handle) : undefined;
}

export function stageFeatureAssetVersion(
  assets: AssetRegistry,
  nextVersions: Map<
    string,
    { readonly handle: number; readonly revision: number; readonly value: Asset }
  >,
  acceptedVersions: ReadonlyMap<
    string,
    { readonly handle: number; readonly revision: number; readonly value: Asset }
  >,
  publishProgram: (key: string) => void,
  handle: number,
  captured?: Readonly<{ revision: number; value: Asset }>,
): Result<
  Readonly<{ handle: number; revision: number; value: Asset; contentRevision?: number }>,
  AssetError
> {
  const records = runtimeAssets(assets);
  const rev = captured === undefined ? records.version(handle) : ok(captured.revision);
  if (!rev.ok) return rev;
  const key = `${handle}:${rev.value}`;
  const prior = nextVersions.get(key) ?? acceptedVersions.get(key);
  const val =
    prior === undefined
      ? captured === undefined
        ? records.resolveStoredAsset<Asset>(handle)
        : ok(captured.value)
      : ok(prior.value);
  if (!val.ok) return val;
  const ver = prior ?? { handle, revision: rev.value, value: val.value };
  if (ver.value.kind === 'material') {
    let proj: MaterialRenderProjection | undefined;
    try {
      proj = assets.getMaterialProjectionForPayload(ver.value);
    } catch (error) {
      if (!isMissingMaterialProgramError(error)) throw error;
    }
    for (const pass of proj?.passes ?? []) {
      for (const prog of pass.programs) publishProgram(prog.specializationKey);
    }
  }
  nextVersions.set(key, ver);
  return ok({ ...ver, ...(captured === undefined ? { contentRevision: rev.value } : {}) });
}

export function formatFeatureSourceFailure(error: unknown): Record<string, unknown> {
  const e =
    error instanceof Error
      ? (error as Error & Record<string, unknown>)
      : new RenderFeatureStageFailedError('unknown', 0, 'extract', 'next-frame', error);
  return {
    name: e.name,
    message: e.message,
    ...(typeof e.code === 'string' ? { code: e.code } : {}),
    ...(typeof e.expected === 'string' ? { expected: e.expected } : {}),
    ...(typeof e.hint === 'string' ? { hint: e.hint } : {}),
    ...(typeof e.stack === 'string' ? { stack: e.stack } : {}),
  };
}

export type VersionEntry = {
  readonly handle: number;
  readonly revision: number;
  readonly value: Asset;
};

export function buildAddedAssetVersions(
  assets: AssetRegistry,
  nextVersions: ReadonlyMap<string, VersionEntry>,
  acceptedVersions: ReadonlyMap<string, VersionEntry>,
  preparedMesh?: (handle: number, revision: number) => boolean,
): NonNullable<RenderPublication['assetVersions']> {
  const rows: NonNullable<RenderPublication['assetVersions']>[number][] = [];
  const records = runtimeAssets(assets);
  for (const [key, { handle, revision, value }] of nextVersions) {
    if (acceptedVersions.has(key)) continue;
    const preparedRevision =
      value.kind === 'mesh' && preparedMesh !== undefined
        ? records.fixedContentRevision(handle, revision, value)
        : undefined;
    rows.push(
      preparedRevision !== undefined && preparedMesh?.(handle, preparedRevision)
        ? { handle, revision, preparedRevision }
        : { handle, revision, value: cloneOwnedPublicationAsset(value) },
    );
  }
  return rows;
}

export function buildRetiredAssetVersions(
  acceptedVersions: ReadonlyMap<string, VersionEntry>,
  nextVersions: ReadonlyMap<string, VersionEntry>,
): NonNullable<RenderPublication['retiredAssetVersions']> {
  return [...acceptedVersions].flatMap(([key, { handle, revision }]) =>
    nextVersions.has(key) ? [] : [{ handle, revision }],
  );
}

export function checkPreparedMeshRow(
  assets: AssetRegistry,
  preparedMesh: ((handle: number, revision: number) => boolean) | undefined,
  handle: number,
  revision: number,
  preparedRows: NonNullable<RenderPublication['preparedAssets']>[number][],
): boolean {
  if (!preparedMesh?.(handle, revision)) return false;
  const kind = runtimeAssets(assets).kind(handle);
  if (!kind.ok || kind.value !== 'mesh') return false;
  const guid = runtimeAssetSource(assets, handle);
  const sourceKey = guid === undefined ? undefined : assets.sourceKeyOf(guid);
  preparedRows.push({
    handle,
    revision,
    ...(guid === undefined ? {} : { guid }),
    ...(sourceKey === undefined ? {} : { sourceKey }),
  });
  return true;
}

export function collectRowMaterialProjections(
  assets: AssetRegistry,
  receiving: ReceivingMaterialProjections,
  materialContext: MaterialCookRasterContext | undefined,
  assetRows: readonly (readonly [number, Asset, number])[],
  publishProgram: (key: string | undefined) => void,
): Map<number, MaterialRenderProjection | undefined> {
  const out = new Map<number, MaterialRenderProjection | undefined>();
  const records = runtimeAssets(assets);
  for (const [handle, value] of assetRows) {
    if (value.kind !== 'material' || value.domain === 'decal') continue;
    const stored = records.resolveAsset(handle);
    const mat = stored.ok && stored.value.kind === 'material' ? stored.value : undefined;
    let rawProj: MaterialRenderProjection | undefined;
    if (mat !== undefined) {
      try {
        rawProj = assets.getMaterialProjectionForPayload(mat);
      } catch (error) {
        if (!isMissingMaterialProgramError(error)) throw error;
      }
    }
    const proj = receiving.project(rawProj, materialContext);
    out.set(handle, proj);
    for (const pass of proj?.passes ?? []) {
      for (const prog of pass.programs) publishProgram(prog.specializationKey);
    }
    if (mat?.surface?.module) publishProgram(mat.surface.module);
    for (const ps of mat?.passes ?? []) publishProgram(ps.program?.module);
  }
  return out;
}

export function expandRootGuidReferences(assets: AssetRegistry, roots: Set<number>): void {
  const records = runtimeAssets(assets);
  const queue = [...roots];
  const enqueue = (guid: unknown): void => {
    if (typeof guid !== 'string' || guid.length === 0) return;
    const h = runtimeAssetReference(assets, guid);
    if (h === undefined) return;
    const n = Number(h);
    if (n > 0 && !roots.has(n) && assets.validate(h).ok) {
      roots.add(n);
      queue.push(n);
    }
  };
  for (const h of queue) {
    const res = records.resolveAsset(h);
    if (!res.ok) continue;
    for (const [guid] of collectWaterAssetReferences(res.value, { runtimeOnly: true })) {
      enqueue(guid);
    }
    const rec = res.value as unknown as {
      readonly kind?: string;
      readonly material?: unknown;
      readonly parent?: unknown;
    };
    if (rec.kind === 'cloud-material-instance') enqueue(rec.material);
    else if (rec.kind === 'material') enqueue(rec.parent);
  }
}
