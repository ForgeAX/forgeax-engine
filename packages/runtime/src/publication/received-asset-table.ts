// The assets one publication receiver holds: this registry's handle for each source handle, the
// value it was admitted from, and the GUID it has at its source. The Render Worker bridge and the
// renderer's own receiver both keep theirs here, so an admission rule exists once.

import {
  type AssetRegistry,
  assertMaterialStaticSelection,
  defineAssetKind,
  type MaterialRenderProjection,
} from '@forgeax/engine-assets-runtime';
import { bindReceivedAsset, unbindReceivedAsset } from '@forgeax/engine-assets-runtime/internal';
import type { ReceivedAssetRefusal } from '@forgeax/engine-render-kernel';
import {
  type Asset,
  type AssetHandle,
  err,
  isBuiltinAssetKind,
  type MaterialAsset,
  type MeshAsset,
  ok,
  type Result,
} from '@forgeax/engine-types';
import { installPublicationPrograms } from './programs';
import {
  applyReceivedAssetPatch,
  type ReceivedTargetSources,
  receivedAssetRank,
  remapReceivedAsset,
  samplesReceivedTarget,
} from './received-assets';
import type { RenderPublication, RenderPublicationError } from './record';

export interface ReceivedAssetTableOptions {
  readonly assets: AssetRegistry;
  /** This side's texture source for a render-target source of the publisher. */
  readonly targetSource: ReceivedTargetSources;
  /**
   * A mesh this side prepared ahead of the row that names it. `retained` also admits one whose
   * lease was released while this side still holds its storage.
   */
  readonly preparedMesh?:
    | ((handle: number, revision: number, retained: boolean) => MeshAsset | undefined)
    | undefined;
  /**
   * This side's handle for a source handle, for a receiver that holds assets outside this table
   * and registers them on first use. Defaults to the handles this table holds.
   */
  readonly localHandle?: ((sourceHandle: number) => AssetHandle | undefined) | undefined;
  /** A prepared mesh revision took over its handle. */
  readonly onPreparedMeshAdopted?: ((handle: number, revision: number) => void) | undefined;
  /** The value held for a source handle changed; `undefined` when the handle was released. */
  readonly onChanged?: ((sourceHandle: number, value: Asset | undefined) => void) | undefined;
}

export interface ReceivedAssetTable {
  /** This side's handle for each source handle it holds. */
  readonly handles: ReadonlyMap<number, AssetHandle>;
  /** The source handle of one of this side's handles. */
  sourceOf(local: number): number | undefined;
  /** The source revision last accepted for one of this side's handles. */
  sourceRevisionOf(local: number): number | undefined;
  /** The value held for a source handle, in this side's handles. */
  value(sourceHandle: number): Asset | undefined;
  /** A published version an editor-assistance frame may still name. */
  version(handle: number, revision: number): Asset | undefined;
  /** A published mesh: the named revision when this side still holds it, else the current one. */
  mesh(handle: number, revision?: number): MeshAsset | undefined;
  /** Rows this registry refused; bounded by the live published handles. */
  refused(): readonly ReceivedAssetRefusal[];
  /** Whether an admitted material waits for this source handle to be held. */
  awaited(sourceHandle: number): boolean;
  /** Admit a published value, or replace the one held for its source handle. */
  upsert(sourceHandle: number, value: Asset, guid?: string): void;
  release(sourceHandle: number): void;
  /**
   * Install a packet's programs, then apply its retirements, rows and patches. `patchHandles`
   * resolves the handle a patch names when the receiver holds assets outside this table.
   */
  accept(
    packet: RenderPublication,
    patchHandles?: { get(sourceHandle: number): AssetHandle | undefined },
  ): Result<void, RenderPublicationError>;
  /** Admit again the materials that sample a render target, after this side's sources changed. */
  rebindTargetMaterials(): void;
  /** True once after a source handle gained this side's handle. */
  takeMappingChange(): boolean;
  dispose(): void;
}

const receivedTablesByAssets = new WeakMap<object, ReceivedAssetTable>();

export function getReceivedAssetTableForOwner(
  owner: object | undefined,
): ReceivedAssetTable | undefined {
  return owner === undefined ? undefined : receivedTablesByAssets.get(owner);
}

export function createReceivedAssetTable(options: ReceivedAssetTableOptions): ReceivedAssetTable {
  const { assets, targetSource } = options;
  const handles = new Map<number, AssetHandle>();
  const sourceOfLocal = new Map<number, number>();
  const values = new Map<number, Asset>();
  // A received asset keeps the GUID it has at its source, so an asset that names another by
  // GUID (a generated texture and its generator) resolves it in this registry.
  const guids = new Map<number, string>();
  const guidToLocal = new Map<string, AssetHandle>();
  const findByGuidHost = assets as unknown as {
    findByGuid?: (guid: string) => AssetHandle | undefined;
  };
  const previousFindByGuid = findByGuidHost.findByGuid?.bind(assets);
  findByGuidHost.findByGuid = (guid: string) =>
    guidToLocal.get(guid.toLowerCase()) ?? previousFindByGuid?.(guid);
  /** Published asset versions a feature frame may still name, by `handle:revision`. */
  const versions = new Map<string, Asset>();
  /** The source revision of each held asset, from its last row or patch. */
  const revisions = new Map<number, number>();
  /** The program contract accepted for each source material; a row that omits it keeps it. */
  const materialProjections = new Map<number, MaterialRenderProjection>();
  // A feature plan names an asset by its source handle and revision. This registry numbers its
  // own handles, so the plan is answered from what was published under that name.
  const localHandle = options.localHandle ?? ((sourceHandle: number) => handles.get(sourceHandle));
  const sourceReads = assets as unknown as {
    resolveSourceHandle?: (sourceHandle: number) => AssetHandle | undefined;
    resolveSourceAsset?: (sourceHandle: number, revision?: number) => Result<unknown, unknown>;
    resolveMaterialTemplate?: (
      sourceHandle: number,
      revision: number,
    ) =>
      | { readonly asset: MaterialAsset; readonly projection: MaterialRenderProjection }
      | undefined;
  };
  sourceReads.resolveSourceHandle = localHandle;
  sourceReads.resolveSourceAsset = (sourceHandle: number, revision?: number) => {
    if (revision !== undefined) {
      const version = versions.get(`${sourceHandle}:${revision}`);
      if (version !== undefined) return ok(version);
    }
    const local = localHandle(sourceHandle);
    if (local !== undefined) {
      const read = assets.read(local);
      if (read.ok) return read;
    }
    const held = values.get(sourceHandle);
    if (held !== undefined) return ok(held);
    // An asset both sides create themselves has the same handle on each.
    return assets.read(sourceHandle as AssetHandle);
  };
  // A feature may publish a material by reference to the row that carries it. Only the revision
  // this side holds is answered, with the program contract accepted for it.
  sourceReads.resolveMaterialTemplate = (sourceHandle: number, revision: number) => {
    const projection = materialProjections.get(sourceHandle);
    const local = localHandle(sourceHandle);
    if (
      revisions.get(sourceHandle) !== revision ||
      projection?.sourceTemplate === undefined ||
      local === undefined
    )
      return undefined;
    const read = assets.read(local);
    const asset = read.ok ? (read.value as Asset) : undefined;
    return asset?.kind === 'material' ? { asset, projection } : undefined;
  };
  /** Received materials that sample a target, as published, to bind again when a target changes. */
  const targetMaterials = new Map<number, Asset>();
  const clearedMaterialProjections = new Set<number>();
  const refusedAssets = new Map<number, ReceivedAssetRefusal>();
  /**
   * Materials admitted while a reference of theirs was not held here, as published, with the
   * source handles they wait for. One is admitted again when such a handle becomes held.
   */
  const waitingMaterials = new Map<
    number,
    { readonly raw: Asset; readonly missing: Set<number> }
  >();
  let mappingChanged = false;

  const forgetGuid = (sourceHandle: number, local: AssetHandle | undefined): void => {
    const guid = guids.get(sourceHandle)?.toLowerCase();
    guids.delete(sourceHandle);
    if (guid === undefined || local === undefined) return;
    unbindReceivedAsset(assets, local, guid);
    if (guidToLocal.get(guid) === local) guidToLocal.delete(guid);
  };

  const acceptMaterialProjection = (row: RenderPublication['assets'][number]): void => {
    const holder = row.materialProjectionSource;
    const projection =
      holder === undefined ? row.materialProjection : materialProjections.get(holder);
    if (projection === undefined && holder === undefined) return;
    if (projection == null) {
      materialProjections.delete(row.handle);
      clearedMaterialProjections.add(row.handle);
    } else {
      clearedMaterialProjections.delete(row.handle);
      materialProjections.set(row.handle, projection);
    }
  };

  const release = (sourceHandle: number): void => {
    refusedAssets.delete(sourceHandle);
    revisions.delete(sourceHandle);
    materialProjections.delete(sourceHandle);
    clearedMaterialProjections.delete(sourceHandle);
    const local = handles.get(sourceHandle);
    if (local !== undefined) {
      assets.release(local);
      handles.delete(sourceHandle);
      sourceOfLocal.delete(local as number);
    }
    forgetGuid(sourceHandle, local);
    targetMaterials.delete(sourceHandle);
    values.delete(sourceHandle);
    waitingMaterials.delete(sourceHandle);
    options.onChanged?.(sourceHandle, undefined);
  };

  /** Create a received value in this registry; a refusal is recorded for inspection. */
  const create = (
    sourceHandle: number,
    value: Asset,
    guid: string | undefined,
  ): AssetHandle | undefined => {
    // A kind contributed by a decoder is created through its kind token.
    const kind = (value as { readonly kind?: unknown }).kind;
    const created =
      typeof kind === 'string' && !isBuiltinAssetKind(kind)
        ? assets.create(defineAssetKind(kind), value)
        : assets.create(value as never);
    if (created.ok) return created.value;
    const refusedGuid = guid ?? guids.get(sourceHandle);
    refusedAssets.set(sourceHandle, {
      sourceHandle,
      kind: String(kind),
      ...(refusedGuid === undefined ? {} : { guid: refusedGuid }),
      code: String((created.error as { readonly code?: unknown }).code),
    });
    return undefined;
  };

  const admitWaitingMaterials = (arrived: number): void => {
    if (waitingMaterials.size === 0) return;
    for (const [handle, waiting] of [...waitingMaterials])
      if (waiting.missing.has(arrived) && waitingMaterials.get(handle) === waiting)
        upsert(handle, waiting.raw);
  };

  /** The registry reads a material's program contract from the payload it is given. */
  const bindOrRefuseMaterialProjection = (
    sourceHandle: number,
    value: Asset,
    guid: string | undefined,
  ): boolean => {
    if ((value as { readonly kind?: string }).kind !== 'material') return true;
    const projection = materialProjections.get(sourceHandle);
    if (projection !== undefined) {
      assets.bindReceivedMaterialTemplate(projection);
      assets.materialPayloadProjections.set(value, projection);
      return true;
    }
    if (!clearedMaterialProjections.has(sourceHandle)) return true;
    const switches = (value as { readonly staticSwitches?: MaterialAsset['staticSwitches'] })
      .staticSwitches;
    if (switches === undefined || Object.keys(switches).length === 0) return true;
    const refusedGuid = guid ?? guids.get(sourceHandle);
    try {
      assertMaterialStaticSelection(
        switches,
        undefined,
        refusedGuid ?? '<unpublished-static-material>',
        value as MaterialAsset,
      );
      return true;
    } catch {
      // Truly uncooked static selection remains refused fail-fast.
    }
    release(sourceHandle);
    clearedMaterialProjections.add(sourceHandle);
    refusedAssets.set(sourceHandle, {
      sourceHandle,
      kind: 'material',
      ...(refusedGuid === undefined ? {} : { guid: refusedGuid }),
      code: 'material-specialization-not-cooked',
    });
    return false;
  };

  const upsert = (sourceHandle: number, rawValue: Asset, guid?: string): void => {
    let missing: Set<number> | undefined;
    const value = remapReceivedAsset(assets, rawValue, handles, targetSource, (absent) => {
      missing ??= new Set();
      missing.add(absent);
    });
    if (missing === undefined) waitingMaterials.delete(sourceHandle);
    else waitingMaterials.set(sourceHandle, { raw: rawValue, missing });
    if (samplesReceivedTarget(rawValue)) targetMaterials.set(sourceHandle, rawValue);
    else targetMaterials.delete(sourceHandle);
    if (!bindOrRefuseMaterialProjection(sourceHandle, value, guid)) return;
    const existingLocal = handles.get(sourceHandle);
    let local: AssetHandle | undefined;
    if (existingLocal !== undefined) {
      // A generated texture keeps the resource this side already baked for it.
      if ((value as { readonly kind?: string }).kind === 'gpu-texture') local = existingLocal;
      else if (assets.replace(existingLocal, value as never).ok) local = existingLocal;
      else release(sourceHandle);
    }
    if (local === undefined) {
      local = create(sourceHandle, value, guid);
      if (local !== undefined) {
        handles.set(sourceHandle, local);
        sourceOfLocal.set(local as number, sourceHandle);
        mappingChanged = true;
        admitWaitingMaterials(sourceHandle);
      }
    }
    if (local !== undefined) refusedAssets.delete(sourceHandle);
    values.set(sourceHandle, value);
    const previousGuid = guids.get(sourceHandle);
    const effectiveGuid = guid ?? previousGuid;
    if (effectiveGuid !== undefined && effectiveGuid.length > 0) {
      if (previousGuid !== undefined && previousGuid !== effectiveGuid) {
        forgetGuid(sourceHandle, local);
      }
      guids.set(sourceHandle, effectiveGuid);
      if (local !== undefined) {
        guidToLocal.set(effectiveGuid.toLowerCase(), local);
        bindReceivedAsset(assets, local, effectiveGuid, (value as { readonly kind: string }).kind);
      }
    }
    options.onChanged?.(sourceHandle, value);
  };

  /**
   * A material admitted again later (a reference it lacked arrives, or a render target it
   * samples changes) is admitted from the value the source published, in the source's handles.
   * A patch replaces that value: the patched values on the value this side holds. Without it
   * the later admission would restore the values the material first arrived with.
   */
  const followPatchedMaterial = (
    patch: RenderPublication['assetPatches'][number],
    missing: Set<number> | undefined,
  ): void => {
    const published = waitingMaterials.get(patch.handle)?.raw ?? targetMaterials.get(patch.handle);
    const patched =
      (patch.fields as { readonly values?: unknown }).values ??
      (published as { readonly values?: unknown } | undefined)?.values;
    const local = handles.get(patch.handle);
    if (patched === undefined || local === undefined) return;
    // Only a material that waits for a reference or samples a target is admitted again.
    if (
      missing === undefined &&
      !samplesReceivedTarget({ kind: 'material', values: patched } as unknown as Asset)
    ) {
      waitingMaterials.delete(patch.handle);
      targetMaterials.delete(patch.handle);
      return;
    }
    const current = assets.read(local);
    if (!current.ok) return;
    const raw = {
      ...(current.value as object),
      values: structuredClone(patched),
    } as unknown as Asset;
    if (missing === undefined) waitingMaterials.delete(patch.handle);
    else waitingMaterials.set(patch.handle, { raw, missing });
    if (samplesReceivedTarget(raw)) targetMaterials.set(patch.handle, raw);
    else targetMaterials.delete(patch.handle);
  };

  const acceptRows = (packet: RenderPublication): void => {
    const rows: {
      readonly handle: number;
      readonly value: Asset;
      readonly guid?: string | undefined;
    }[] = [];
    for (const row of packet.assets) {
      acceptMaterialProjection(row);
      revisions.set(row.handle, row.revision);
      rows.push(row);
    }
    for (const versionRow of packet.assetVersions ?? []) {
      const value =
        versionRow.value ??
        (versionRow.preparedRevision === undefined
          ? undefined
          : (options.preparedMesh?.(versionRow.handle, versionRow.preparedRevision, true) as
              | Asset
              | undefined));
      if (value === undefined) continue;
      versions.set(`${versionRow.handle}:${versionRow.revision}`, value);
      if (!handles.has(versionRow.handle)) rows.push({ handle: versionRow.handle, value });
    }
    for (const prepared of packet.preparedAssets ?? []) {
      const mesh = options.preparedMesh?.(prepared.handle, prepared.revision, false);
      if (mesh === undefined) continue;
      versions.set(`${prepared.handle}:${prepared.revision}`, mesh as unknown as Asset);
      rows.push({ handle: prepared.handle, value: mesh as unknown as Asset });
      options.onPreparedMeshAdopted?.(prepared.handle, prepared.revision);
    }
    // Dependencies first; rows of one rank keep their published order.
    rows.sort((a, b) => receivedAssetRank(a.value) - receivedAssetRank(b.value));
    for (const row of rows) upsert(row.handle, row.value, row.guid);
  };

  const table: ReceivedAssetTable = {
    handles,
    sourceOf: (local) => sourceOfLocal.get(local),
    sourceRevisionOf: (local) => {
      const sourceHandle = sourceOfLocal.get(local);
      return sourceHandle === undefined ? undefined : revisions.get(sourceHandle);
    },
    value: (sourceHandle) => values.get(sourceHandle),
    version: (handle, revision) => versions.get(`${handle}:${revision}`),
    mesh(handle, revision) {
      if (revision !== undefined) {
        const version = versions.get(`${handle}:${revision}`);
        if (version !== undefined && version.kind === 'mesh') return version;
        const prepared = options.preparedMesh?.(handle, revision, false);
        if (prepared !== undefined) return prepared;
      }
      const current = values.get(handle);
      return current !== undefined && current.kind === 'mesh' ? current : undefined;
    },
    refused: () => [...refusedAssets.values()],
    awaited(sourceHandle) {
      for (const waiting of waitingMaterials.values())
        if (waiting.missing.has(sourceHandle)) return true;
      return false;
    },
    upsert,
    release,
    accept(packet, patchHandles = handles) {
      if (packet.programs.length > 0) installPublicationPrograms(assets, packet.programs);
      for (const retired of packet.retiredAssets) release(retired);
      for (const retired of packet.retiredAssetVersions ?? []) {
        versions.delete(`${retired.handle}:${retired.revision}`);
      }
      acceptRows(packet);
      for (const patch of packet.assetPatches) {
        let missing: Set<number> | undefined;
        const patched = applyReceivedAssetPatch(
          assets,
          patch,
          patchHandles,
          targetSource,
          (absent) => {
            missing ??= new Set();
            missing.add(absent);
          },
          materialProjections.get(patch.handle),
        );
        if (!patched.ok) return err(patched.error);
        revisions.set(patch.handle, patch.revision);
        followPatchedMaterial(patch, missing);
      }
      return ok(undefined);
    },
    rebindTargetMaterials() {
      for (const [handle, value] of [...targetMaterials]) upsert(handle, value);
    },
    takeMappingChange() {
      const changed = mappingChanged;
      mappingChanged = false;
      return changed;
    },
    dispose() {
      for (const sourceHandle of [...handles.keys()]) release(sourceHandle);
      values.clear();
      guids.clear();
      guidToLocal.clear();
      versions.clear();
      revisions.clear();
      targetMaterials.clear();
      materialProjections.clear();
      clearedMaterialProjections.clear();
      refusedAssets.clear();
      waitingMaterials.clear();
    },
  };
  receivedTablesByAssets.set(assets, table);
  (assets as unknown as Record<symbol, unknown>)[Symbol.for('forgeax.receivedSourceRevisionOf')] = (
    local: number,
  ) => table.sourceRevisionOf(local);
  return table;
}
