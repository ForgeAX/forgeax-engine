import type { PackAuthoringError } from '@forgeax/engine-pack/source';
import type { AssetGuid as AssetGuidType, ImportError, Result } from '@forgeax/engine-types';
import { AssetError, err, ok } from '@forgeax/engine-types';
import { guidKey } from './pack-value.js';
import type {
  ScriptablePackAssetSnapshot,
  ScriptablePackAssetSnapshotSource,
  ScriptablePackDomainError,
  ScriptablePackStagedOutput,
} from './scriptable-pack.js';
import {
  scriptablePackFingerprint as assetDigest,
  scriptablePackFingerprintAsync,
} from './scriptable-pack-fingerprint.js';

export type ScriptablePackSnapshotError =
  | AssetError
  | ImportError
  | PackAuthoringError
  | ScriptablePackDomainError;

export interface ScriptablePackStagedOwner {
  readonly id: string;
  readonly guids: readonly AssetGuidType[];
  build(
    source: ScriptablePackAssetSnapshotSource,
  ): Promise<Result<readonly ScriptablePackStagedOutput[], ScriptablePackSnapshotError>>;
}

export interface ScriptablePackStagedSnapshotOptions {
  readonly generation: number;
  readonly owners: readonly ScriptablePackStagedOwner[];
  readonly declaredExternalOutputs?: readonly ScriptablePackStagedOutput[];
  /** Determines how an unknown read is reported to the owning worklist. */
  readonly missingOwner?: (guid: string) => AssetError;
}

function cycleError(
  stack: readonly string[],
  owner: string,
  guid: string,
): ScriptablePackDomainError {
  const cycleStart = stack.indexOf(owner);
  const cycle = [...stack.slice(cycleStart), owner];
  return {
    code: 'pack-content-dependency-stalled',
    expected: 'the content dependency worklist to make progress',
    hint: 'inspect the waiting GUID and pending subjects, then break the content-read cycle',
    detail: { waitingGuids: [guid], pendingSubjects: cycle, iterations: 1 },
  };
}

function missingOutputError(owner: string, guid: string) {
  return err<ScriptablePackDomainError>({
    code: 'pack-source-output-invalid',
    expected: `owner ${owner} to stage every declared output including ${guid}`,
    hint: 'return one output for every GUID declared by the staged owner',
    detail: { missingGuids: [guid], unexpectedSourceKeys: [], kindMismatches: [] },
  });
}

async function snapshotOf(
  output: ScriptablePackStagedOutput,
  generation: number,
  fingerprint: (asset: unknown) => string | Promise<string> = assetDigest,
): Promise<ScriptablePackAssetSnapshot> {
  return {
    asset: structuredClone(output.asset),
    generation,
    digest: output.digest ?? (await fingerprint(output.asset)),
  };
}

export function missingPackDependency(key: string): AssetError {
  return new AssetError({
    code: 'asset-not-found',
    expected: `an available Asset snapshot for ${key}`,
    hint: 'publish the referenced Pack or repair the content dependency',
  });
}

export function sourceWithPreparedPackOutputs(
  outputs: readonly ScriptablePackStagedOutput[],
  published: ScriptablePackAssetSnapshotSource | undefined,
): ScriptablePackAssetSnapshotSource | undefined {
  if (outputs.length === 0) return published;
  const byGuid = new Map(outputs.map((output) => [guidKey(output.guid), output]));
  return {
    async readByGuid(guid) {
      const key = guidKey(guid);
      const output = byGuid.get(key);
      if (output !== undefined)
        return ok(await snapshotOf(output, 1, scriptablePackFingerprintAsync));
      return published !== undefined ? published.readByGuid(guid) : err(missingPackDependency(key));
    },
  };
}

/**
 * One-build authority for current-generation ScriptablePack content reads.
 * Local owners are built lazily, memoized, and never resolved through an old Catalog/DDC generation.
 */
export function createScriptablePackStagedAssetSnapshotSource(
  options: ScriptablePackStagedSnapshotOptions,
): ScriptablePackAssetSnapshotSource & {
  /** Materialize an owner without copying its asset into an inspection-only reader. */
  prepareByGuid(guid: AssetGuidType): Promise<Result<void, ScriptablePackSnapshotError>>;
} {
  const owners = options.declaredExternalOutputs?.length
    ? [
        {
          id: '<declared-pack-external>',
          guids: options.declaredExternalOutputs.map((output) => output.guid),
          build: async () => ok(options.declaredExternalOutputs ?? []),
        } satisfies ScriptablePackStagedOwner,
        ...options.owners,
      ]
    : options.owners;
  const ownerIds = new Set<string>();
  const ownerByGuid = new Map<string, ScriptablePackStagedOwner>();
  for (const owner of owners) {
    if (owner.id.trim().length === 0 || ownerIds.has(owner.id))
      throw new TypeError('staged owner ids must be non-empty and unique');
    ownerIds.add(owner.id);
    for (const guid of owner.guids) {
      const key = guidKey(guid);
      const existing = ownerByGuid.get(key);
      if (existing !== undefined)
        throw new TypeError(`staged GUID ${key} is owned by both ${existing.id} and ${owner.id}`);
      ownerByGuid.set(key, owner);
    }
  }

  const snapshots = new Map<string, ScriptablePackAssetSnapshot>();
  const builds = new Map<string, Promise<Result<void, ScriptablePackSnapshotError>>>();

  // Active wait edges also detect cycles whose roots started concurrently.
  const waits = new Map<string, Set<string>>();
  const reaches = (from: string, target: string, visited = new Set<string>()): boolean => {
    if (from === target) return true;
    if (visited.has(from)) return false;
    visited.add(from);
    return [...(waits.get(from) ?? [])].some((next) => reaches(next, target, visited));
  };
  const runOwnerBuild = async (
    owner: ScriptablePackStagedOwner,
    stack: readonly string[],
  ): Promise<Result<void, ScriptablePackSnapshotError>> => {
    const built = await owner.build(sourceFor([...stack, owner.id]));
    if (!built.ok) return built;
    const next = new Map<string, ScriptablePackAssetSnapshot>();
    for (const output of built.value) {
      const outputGuid = guidKey(output.guid);
      if (ownerByGuid.get(outputGuid) !== owner) return missingOutputError(owner.id, outputGuid);
      next.set(outputGuid, await snapshotOf(output, options.generation));
    }
    for (const declared of owner.guids) {
      const declaredGuid = guidKey(declared);
      if (!next.has(declaredGuid)) return missingOutputError(owner.id, declaredGuid);
    }
    for (const [outputGuid, snapshot] of next) snapshots.set(outputGuid, snapshot);
    return ok(undefined);
  };
  const sourceFor = (stack: readonly string[]) => ({
    async prepareByGuid(guid: AssetGuidType): Promise<Result<void, ScriptablePackSnapshotError>> {
      const key = guidKey(guid);
      if (snapshots.has(key)) return ok(undefined);
      const owner = ownerByGuid.get(key);
      if (owner === undefined)
        return err(
          options.missingOwner?.(key) ??
            new AssetError({
              code: 'asset-not-imported',
              expected: 'a staged local owner for the requested GUID',
              hint: 'declare the local ScriptablePack output before rebuilding the generation',
            }),
        );
      if (stack.includes(owner.id)) return err(cycleError(stack, owner.id, key));

      const requester = stack.at(-1);
      if (requester !== undefined && reaches(owner.id, requester))
        return err(cycleError([...stack, owner.id], requester, key));
      const dependencies =
        requester === undefined ? undefined : (waits.get(requester) ?? new Set<string>());
      if (requester !== undefined && dependencies !== undefined) {
        dependencies.add(owner.id);
        waits.set(requester, dependencies);
      }
      let building = builds.get(owner.id);
      if (building === undefined) {
        building = runOwnerBuild(owner, stack).then(
          (result) => {
            if (!result.ok) builds.delete(owner.id);
            return result;
          },
          (reason: unknown) => {
            builds.delete(owner.id);
            throw reason;
          },
        );
        builds.set(owner.id, building);
      }
      try {
        const built = await building;
        if (!built.ok) return built;
        return snapshots.has(key) ? ok(undefined) : missingOutputError(owner.id, key);
      } finally {
        dependencies?.delete(owner.id);
      }
    },
    async readByGuid(
      guid: AssetGuidType,
    ): Promise<Result<ScriptablePackAssetSnapshot, ScriptablePackSnapshotError>> {
      const ready = await this.prepareByGuid(guid);
      if (!ready.ok) return ready;
      const key = guidKey(guid);
      const snapshot = snapshots.get(key);
      return snapshot === undefined
        ? missingOutputError('<prepared>', key)
        : ok(structuredClone(snapshot));
    },
  });

  return sourceFor([]);
}
