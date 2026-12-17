import { MaterialResource } from '../material-resource';
import { defaultMaterialSnapshot } from '../render-system-extract';
import { identityOrdinal } from './generational-weak-map';

export const defaultMeshMaterial = MaterialResource.from(defaultMaterialSnapshot());
type Overrides = readonly (MaterialResource | undefined)[];
const emptyOverrides: Overrides = Object.freeze([]);
const singleOverrides = new WeakMap<MaterialResource, Overrides>();
type MaterialSlotKey = number | string;
type MaterialSlots = Map<MaterialSlotKey, WeakRef<Overrides>>;
// A live composite holds its address table. Keeping the underlying assets loaded
// does not keep any composite or its per-Mesh resolved binding alive.
const issuedOverrides = new WeakMap<Overrides, MaterialSlots>();
const slotsByLastMaterial = new WeakMap<MaterialResource, WeakRef<MaterialSlots>>();
const retiredOverrides = new FinalizationRegistry<{
  slots: WeakRef<MaterialSlots>;
  key: MaterialSlotKey;
  row: WeakRef<Overrides>;
}>(({ slots, key, row }) => {
  const table = slots.deref();
  if (table?.get(key) === row) table.delete(key);
});

/** A two-slot binding has one numeric prefix. Delimit each additional physical slot. */
function overridePrefix(values: Overrides, end: number): MaterialSlotKey {
  const first = values[0];
  let key: MaterialSlotKey = first === undefined ? 0 : identityOrdinal(first);
  for (let index = 1; index < end; index++) {
    const value = values[index];
    key = `${key},${value === undefined ? 0 : identityOrdinal(value)}`;
  }
  return key;
}

/** Bind-time interning makes equal authored bindings share one table across entities. */
export function captureMaterialOverrides(values: Overrides): Overrides {
  let length = values.length;
  if (length > 1 && issuedOverrides.has(values)) return values;
  while (length > 0 && values[length - 1] === undefined) length--;
  if (length === 0) return emptyOverrides;
  const last = values[length - 1] as MaterialResource;
  if (length === 1) {
    let single = singleOverrides.get(last);
    if (single === undefined) {
      single = Object.freeze([last]);
      singleOverrides.set(last, single);
    }
    return single;
  }
  let owner = slotsByLastMaterial.get(last);
  let table = owner?.deref();
  if (table === undefined || owner === undefined) {
    table = new Map();
    owner = new WeakRef(table);
    slotsByLastMaterial.set(last, owner);
  }
  // The final material selects the table. The prefix names each physical slot,
  // including missing overrides. Ordinals are positive and never name gaps.
  const key = overridePrefix(values, length - 1);
  const present = table.get(key)?.deref();
  if (present !== undefined) return present;
  const row = Object.freeze(values.slice(0, length));
  const ref = new WeakRef(row);
  table.set(key, ref);
  issuedOverrides.set(row, table);
  retiredOverrides.register(row, { slots: owner, key, row: ref });
  return row;
}
