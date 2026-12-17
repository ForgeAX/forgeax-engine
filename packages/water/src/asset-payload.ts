import { waterBodyReferenceLayout } from '@forgeax/engine-types';
import type { WaterBodyAsset } from './contracts.js';

/** Take an immutable, recursively owned copy of an admitted Water payload or snapshot. */
export function copyFrozenWaterPayload<T>(value: T, seen = new WeakMap<object, unknown>()): T {
  if (value === null || typeof value !== 'object') return value;
  const object = value as object;
  const previous = seen.get(object);
  if (previous !== undefined) return previous as T;
  if (ArrayBuffer.isView(object)) {
    const view = object as ArrayBufferView & { slice?: () => unknown };
    if (typeof view.slice === 'function') return view.slice() as T;
    const copy = new DataView(
      view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength),
    );
    seen.set(object, copy);
    return copy as T;
  }
  if (object instanceof ArrayBuffer) return object.slice(0) as T;
  const copy: object = Array.isArray(object) ? [] : Object.create(Object.getPrototypeOf(object));
  seen.set(object, copy);
  for (const key of Reflect.ownKeys(object))
    (copy as Record<PropertyKey, unknown>)[key] = copyFrozenWaterPayload(
      (object as Record<PropertyKey, unknown>)[key],
      seen,
    );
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
