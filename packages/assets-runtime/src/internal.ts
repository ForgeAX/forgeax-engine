import {
  type Asset,
  AssetError,
  type AssetReferenceOwner,
  err,
  type MaterialAsset,
  ok,
  type Result,
} from '@forgeax/engine-types';
import { runtimeAssets as getRuntimeAssets } from './internal/runtime-assets.js';

interface ClosureEntry {
  readonly holds: number;
  readonly dependencies: readonly number[];
  readonly revision: number;
}

/** A consumer's held dependency closure. Content changes never enumerate root users. */
export class AssetClosure {
  private readonly entries = new Map<number, ClosureEntry>();

  get size(): number {
    return this.entries.size;
  }
  has(handle: number): boolean {
    return this.entries.has(handle);
  }
  version(handle: number): number | undefined {
    return this.entries.get(handle)?.revision;
  }

  begin(owner: AssetReferenceOwner) {
    const records = getRuntimeAssets(owner);
    const edits = new Map<number, ClosureEntry>();
    const changed = new Set<number>();
    const entry = (handle: number) => edits.get(handle) ?? this.entries.get(handle);
    const acquire = (handle: number): void => {
      const pending = [handle];
      while (pending.length > 0) {
        const next = pending.pop();
        if (next === undefined || next === 0) continue;
        const current = entry(next);
        if (current !== undefined && current.holds > 0) {
          edits.set(next, { ...current, holds: current.holds + 1 });
          continue;
        }
        const dependencies = records.dependencies(next).unwrap();
        edits.set(next, { holds: 1, dependencies, revision: records.version(next).unwrap() });
        changed.add(next);
        for (const dep of dependencies) pending.push(dep);
      }
    };
    const release = (handle: number): void => {
      const pending = [handle];
      while (pending.length > 0) {
        const next = pending.pop();
        if (next === undefined || next === 0) continue;
        const current = entry(next);
        if (current === undefined || current.holds === 0)
          throw new Error('unbalanced asset closure hold');
        edits.set(next, { ...current, holds: current.holds - 1 });
        if (current.holds === 1) for (const dep of current.dependencies) pending.push(dep);
      }
    };
    return {
      acquire,
      release,
      changed: changed as ReadonlySet<number>,
      has: (handle: number): boolean => (entry(handle)?.holds ?? 0) > 0,
      version: (handle: number): number | undefined => entry(handle)?.revision,
      update: (handle: number): boolean => {
        const current = entry(handle);
        if (current === undefined || current.holds === 0) return false;
        const revision = records.version(handle).unwrap();
        if (revision === current.revision) return false;
        const dependencies = records.dependencies(handle).unwrap();
        if (dependencies !== current.dependencies) {
          for (const dep of dependencies) acquire(dep);
          for (const dep of current.dependencies) release(dep);
        }
        edits.set(handle, { holds: entry(handle)?.holds ?? current.holds, dependencies, revision });
        changed.add(handle);
        return true;
      },
      retired: (): readonly number[] =>
        [...edits].flatMap(([h, v]) => (v.holds === 0 && this.entries.has(h) ? [h] : [])),
      commit: (): void => {
        for (const [h, v] of edits) {
          if (v.holds === 0) this.entries.delete(h);
          else this.entries.set(h, v);
        }
      },
    };
  }

  clear(): void {
    this.entries.clear();
  }
}
export { assetDataBytes, copyAssetData, copyAssetRows } from './internal/asset-data';
export type {
  AssetAdoption,
  AssetAdoptionReader,
  AssetAdoptionStatus,
  AssetChange,
  AssetContentCapture,
  AssetContentCaptureStatus,
  AssetContentLease,
  AssetObserver,
  AssetRange,
  AssetRetirement,
  AssetRetirementStatus,
  AssetRevisionGuard,
  AssetSnapshot,
  AssetVersion,
  AssetVersionDelta,
  MeshPresentationInput,
} from './internal/asset-records.js';
export { copyStaticMeshRange, visitStaticMeshRange } from './internal/mesh-vertex-range';
/** A realm-local accepted asset view. Published readers never construct a World. */
export interface AssetReader {
  readonly identity: string;
  resolveAsset<T extends Asset>(handle: number, revision?: number): Result<T, AssetError>;
}

/** Runtime materials are complete content; inheritance is resolved before adoption. */
export function readMaterialContent(source: AssetReader, handle: number) {
  const read = source.resolveAsset<MaterialAsset>(handle);
  if (!read.ok) return read;
  if (read.value.kind !== 'material')
    return err(
      new AssetError({ code: 'asset-reference-invalid', expected: 'a material reference' }),
    );
  const m = read.value;
  return ok({
    passes: m.passes ?? [],
    parameters: m.parameters ?? [],
    values: m.values ?? {},
    colorSpace: m.colorSpace,
    surface: m.surface,
    domain: m.domain,
  });
}
export * from './internal/bake-data.js';
export * from './internal/retention-budget.js';
export {
  adoptWithMeshRanges,
  bindReceivedAsset,
  runtimeAssetReference,
  runtimeAssetRegistry,
  runtimeAssetSource,
  runtimeAssets,
  runtimeMaterialDeclaration,
  unbindReceivedAsset,
} from './internal/runtime-assets.js';
export {
  completeEmbeddedMaterial,
  completeSourceMaterialPayload,
  createMaterialLoader,
} from './material/loader.js';
export { createMaterialAssetContribution } from './material/material-decoder.js';
export {
  isMissingMaterialProgram,
  type MaterialProgramSelection,
  type MaterialSceneIndexProgramKey,
  materialProgramKeysForMaterial,
  materialProgramSelectionsForMaterial as selectMaterialProgramsForMaterial,
  materialSceneIndexProgramKeysForMaterial,
} from './material/program-selection.js';
export {
  type DecodedMaterialTemplate,
  type PrepareMaterialSourceProgram,
  projectMaterialTemplate,
} from './material/runtime-shader.js';
export * from './registry/scene-content-publication.js';
