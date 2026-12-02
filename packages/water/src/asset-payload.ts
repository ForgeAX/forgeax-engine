import { waterBodyReferenceLayout } from '@forgeax/engine-types';
import type { WaterBodyAsset } from './contracts.js';

type RecordValue = Record<string, unknown>;

const record = (value: unknown): value is RecordValue =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const aliases: Readonly<Record<string, string>> = {
  'ue-water-spline/1': 'water-spline/2',
  'ue-5.8.1-water-body': 'water-body-shallow/2',
  'ue-5.8.1-river': 'river-shallow/2',
  'ue-5.8.1-niagara-fft': 'ocean-spectrum-fft/2',
};

function migrateField(value: unknown, field: string): unknown {
  if (!record(value)) return value;
  const previous = value[field];
  const current = typeof previous === 'string' ? aliases[previous] : undefined;
  return current === undefined ? value : { ...value, [field]: current };
}

/** Decode previous saved labels at asset admission; authored sources use current labels. */
export function migrateWaterPayload(value: unknown): unknown {
  if (!record(value)) return value;
  if (value.kind === 'water-body') {
    const spline = migrateField(value.spline, 'interpolationVersion');
    return spline === value.spline ? value : { ...value, spline };
  }
  if (value.kind === 'water-brush-recipe' && Array.isArray(value.orderedActors)) {
    let changed = false;
    const orderedActors = value.orderedActors.map((actor: unknown) => {
      if (!record(actor) || actor.kind !== 'island') return actor;
      const spline = migrateField(actor.spline, 'interpolationVersion');
      if (spline === actor.spline) return actor;
      changed = true;
      return { ...actor, spline };
    });
    return changed ? { ...value, orderedActors } : value;
  }
  if (value.kind === 'water-simulation-recipe' && value.system === 'water-advanced') {
    const shallowStageConfig = migrateField(value.shallowStageConfig, 'stageProfile');
    const oceanPatchConfig = migrateField(value.oceanPatchConfig, 'algorithm');
    return shallowStageConfig === value.shallowStageConfig &&
      oceanPatchConfig === value.oceanPatchConfig
      ? value
      : {
          ...value,
          ...(value.shallowStageConfig === undefined ? {} : { shallowStageConfig }),
          ...(value.oceanPatchConfig === undefined ? {} : { oceanPatchConfig }),
        };
  }
  return value;
}

/** Geometry digest v1 retains its saved projection while equivalent labels evolve. */
export function waterSplineDigestProjection<T>(spline: T): T {
  return record(spline) && spline.interpolationVersion === 'water-spline/2'
    ? ({ ...spline, interpolationVersion: 'ue-water-spline/1' } as T)
    : spline;
}

/** Take an immutable, recursively owned copy of an admitted Water payload. */
export function copyFrozenWaterPayload<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return Object.freeze(value.map(copyFrozenWaterPayload)) as T;
  const copy = { ...(value as Record<string, unknown>) };
  for (const key of Object.keys(copy)) {
    const field = copy[key];
    if (field !== null && typeof field === 'object') copy[key] = copyFrozenWaterPayload(field);
  }
  return Object.freeze(copy) as T;
}

const bodyReferenceOrder = waterBodyReferenceLayout();
export const BODY_COOKED_MESH_FIELDS = bodyReferenceOrder.cookedMeshFields;
export function hasWaterMaterialSlots(asset: WaterBodyAsset): boolean {
  return (
    asset.surfaceMaterialGuid !== undefined ||
    bodyReferenceOrder.materialSlots.some(([field]) => asset[field] !== undefined)
  );
}

export const BODY_REFERENCE_FIELDS = bodyReferenceOrder.registry
  .map(([field]) => field)
  .filter((field) => field !== 'collision.meshGuid' && field !== 'riverSegmentMeshGuids');

export function waterBodyReferences(asset: WaterBodyAsset, consumer: 'registry' | 'scene') {
  const references: { guid: string; kind: string; field: string }[] = [];
  for (const [field, kind] of bodyReferenceOrder[consumer]) {
    if (field === 'riverSegmentMeshGuids') {
      asset.riverSegmentMeshGuids?.forEach((guid, index) => {
        references.push({
          guid,
          kind,
          field: consumer === 'scene' ? `riverSegmentMeshGuids[${index}]` : field,
        });
      });
    } else if (field === 'surfaceMaterialGuid') {
      references.push({ guid: asset[field], kind, field });
    } else {
      const guid = field === 'collision.meshGuid' ? asset.collision.meshGuid : asset[field];
      if (guid) references.push({ guid, kind, field });
    }
  }
  return references;
}
