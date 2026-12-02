import { err, findReferenceCycle, isFiniteBounds3, ok, type Result } from '@forgeax/engine-types';

export interface MeshLodMetaEntry {
  readonly sourceKey: string;
  readonly meshGuid: string;
  readonly screenSize?: number;
}

export interface MeshLodContractInput {
  readonly lods: readonly Readonly<{ meshGuid: string; screenSize: number }>[];
  readonly lodHysteresis?: number;
  readonly rootMeshGuid?: string;
  readonly refs?: readonly string[];
  readonly generation?: number;
  readonly rootBounds?: MeshLodBounds;
  readonly lodBounds?: readonly MeshLodBounds[];
  readonly rootMaterialSlots?: readonly MeshLodMaterialSlot[];
  readonly lodMaterialSlots?: readonly (readonly MeshLodMaterialSlot[])[];
  readonly relations?: readonly MeshLodRelation[];
}

export interface MeshLodBounds {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}

export interface MeshLodMaterialSlot {
  readonly sourceKey: string;
}

export interface MeshLodRelation {
  readonly from: string;
  readonly to: string;
}

export type MeshLodContractError =
  | { readonly code: 'mesh-lod-contract-invalid'; readonly reason: string }
  | {
      readonly code: 'mesh-lod-topology-change';
      readonly reason: string;
      readonly previousIndices: readonly number[];
      readonly nextIndices: readonly number[];
    }
  | { readonly code: 'mesh-lod-authority-conflict'; readonly reason: string };

export interface ReconciledMeshLodMeta {
  readonly lods: readonly (MeshLodMetaEntry & { readonly screenSize: number })[];
}

/**
 * Shared first-import screen-size defaults for the lower levels: 0.25, then
 * 0.4x per level (a sphere filling a quarter of the view height, then
 * 2.5x farther per level).
 */
export function deriveDefaultLodScreenSizes(levelCount: number): readonly number[] {
  if (!Number.isInteger(levelCount) || levelCount < 1 || levelCount > 8) {
    throw new RangeError('levelCount must be an integer in [1, 8]');
  }
  return Array.from(
    { length: levelCount - 1 },
    (_, index) => Math.round(0.25 * 0.4 ** index * 1_000_000) / 1_000_000,
  );
}

function invalidLod(reason: string): Result<never, MeshLodContractError> {
  return err({ code: 'mesh-lod-contract-invalid', reason });
}

export function validateMeshLodContract(
  input: MeshLodContractInput,
): Result<
  Readonly<{ lods: readonly Readonly<{ meshGuid: string; screenSize: number }>[] }>,
  MeshLodContractError
> {
  if (input.lods.length > 7) return invalidLod('at most seven lower-detail levels are supported');
  if (
    input.lodHysteresis !== undefined &&
    (!Number.isFinite(input.lodHysteresis) || input.lodHysteresis < 0 || input.lodHysteresis >= 1)
  )
    return invalidLod('lodHysteresis must be finite and in [0, 1)');
  if (
    input.generation !== undefined &&
    (!Number.isSafeInteger(input.generation) || input.generation < 0)
  )
    return invalidLod('generation must be a non-negative safe integer');
  const guids = new Set<string>();
  let previous = Number.POSITIVE_INFINITY;
  for (const level of input.lods) {
    if (level.meshGuid.trim() === '' || guids.has(level.meshGuid))
      return invalidLod('LOD mesh GUIDs must be unique and non-empty');
    if (!Number.isFinite(level.screenSize) || level.screenSize <= 0)
      return invalidLod('screenSize must be finite and positive');
    if (level.screenSize >= previous)
      return invalidLod('screenSize must strictly decrease by level');
    guids.add(level.meshGuid);
    previous = level.screenSize;
  }
  if (input.refs !== undefined) {
    const refs = new Set(input.refs);
    if (input.lods.some((level) => !refs.has(level.meshGuid)))
      return invalidLod('every lower-detail mesh GUID must be enclosed by root refs');
    if (input.rootMeshGuid !== undefined && !refs.has(input.rootMeshGuid))
      return invalidLod('root mesh GUID must be included in refs');
  }
  if (input.rootBounds !== undefined) {
    const rootBounds = input.rootBounds;
    if (!validBounds(rootBounds)) return invalidLod('root bounds must be finite and ordered');
    if (
      (input.lodBounds ?? []).some(
        (bounds) => !validBounds(bounds) || !encloses(rootBounds, bounds),
      )
    )
      return invalidLod('root bounds must enclose every lower-detail bounds');
  }
  if (input.lodBounds !== undefined && input.lodBounds.length !== input.lods.length)
    return invalidLod('lod bounds must cover every lower level');
  if (input.rootMaterialSlots !== undefined || input.lodMaterialSlots !== undefined) {
    const rootSlots = input.rootMaterialSlots ?? [];
    const lowerSlots = input.lodMaterialSlots ?? [];
    if (
      lowerSlots.length !== input.lods.length ||
      lowerSlots.some((slots) => !sameSlots(rootSlots, slots))
    )
      return invalidLod('lower-detail material slots must preserve root sourceKey order');
  }
  if (input.relations !== undefined && hasCycle(input.relations))
    return invalidLod('LOD relations must be acyclic');
  return ok({ lods: input.lods });
}

function validBounds(bounds: MeshLodBounds): boolean {
  return isFiniteBounds3([...bounds.min, ...bounds.max]);
}

function encloses(root: MeshLodBounds, child: MeshLodBounds): boolean {
  return ([0, 1, 2] as const).every(
    (i) => child.min[i] >= root.min[i] && child.max[i] <= root.max[i],
  );
}

function sameSlots(
  root: readonly MeshLodMaterialSlot[],
  child: readonly MeshLodMaterialSlot[],
): boolean {
  return (
    root.length === child.length &&
    root.every((slot, index) => slot.sourceKey === child[index]?.sourceKey)
  );
}

function hasCycle(relations: readonly MeshLodRelation[]): boolean {
  const edges = new Map<string, string[]>();
  for (const { from, to } of relations) {
    const children = edges.get(from);
    if (children === undefined) edges.set(from, [to]);
    else children.push(to);
  }
  return findReferenceCycle(edges.keys(), (id) => edges.get(id)) !== undefined;
}

/**
 * Sidecars written before the `screenSize` contract retained `screenCoverage`,
 * the sphere diameter over half the view height: exactly twice the screen size.
 */
function retainedScreenSize(value: Record<string, unknown>): { screenSize?: number } {
  if (typeof value.screenSize === 'number') return { screenSize: value.screenSize };
  return typeof value.screenCoverage === 'number' ? { screenSize: value.screenCoverage / 2 } : {};
}

/** Read retained sidecar LOD facts, ignoring incomplete legacy entries, then
 * preserve them by sourceKey while permitting only suffix changes. */
export function reconcileMeshLodMeta(
  previousInput: unknown,
  next: readonly MeshLodMetaEntry[],
): Result<ReconciledMeshLodMeta, MeshLodContractError> {
  const previous: MeshLodMetaEntry[] = Array.isArray(previousInput)
    ? previousInput.flatMap((entry: unknown) => {
        if (entry === null || typeof entry !== 'object') return [];
        const value = entry as Record<string, unknown>;
        return typeof value.sourceKey === 'string' && typeof value.meshGuid === 'string'
          ? [
              {
                sourceKey: value.sourceKey,
                meshGuid: value.meshGuid,
                ...retainedScreenSize(value),
              },
            ]
          : [];
      })
    : [];
  const overlap = Math.min(previous.length, next.length);
  for (let index = 0; index < overlap; index++) {
    const oldEntry = previous[index];
    const nextEntry = next[index];
    if (oldEntry?.sourceKey !== nextEntry?.sourceKey) {
      return err({
        code: 'mesh-lod-topology-change',
        reason: 'existing LOD source keys must remain prefix-stable',
        previousIndices: [index],
        nextIndices: [index],
      });
    }
    if (oldEntry?.meshGuid !== nextEntry?.meshGuid) {
      return err({
        code: 'mesh-lod-authority-conflict',
        reason: `sourceKey ${nextEntry?.sourceKey ?? '<missing>'} changed mesh GUID`,
      });
    }
  }
  const defaults = deriveDefaultLodScreenSizes(next.length + 1);
  const lods = next.map((entry, index) => ({
    ...entry,
    screenSize: previous[index]?.screenSize ?? entry.screenSize ?? defaults[index] ?? 0,
  }));
  const valid = validateMeshLodContract({
    lods: lods.map(({ meshGuid, screenSize }) => ({ meshGuid, screenSize })),
  });
  if (!valid.ok) return valid;
  return ok({ lods });
}
