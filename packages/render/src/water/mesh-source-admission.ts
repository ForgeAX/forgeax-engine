import type { RenderableSnapshot } from '../render-system-extract';

type WaterMaterialSource = Pick<RenderableSnapshot, 'waterOwner' | 'waterMeshTiles'>;
type WaterMeshDraw = NonNullable<
  RenderableSnapshot['waterMeshSource']
>['views'][number]['draws'][number];

/** Seal Water association slots only while constructing a renderer-owned source snapshot. */
export function ownWaterMaterialAdmissionSource<T extends WaterMaterialSource>(source: T): T {
  try {
    lockOwnDataProperty(source, 'waterOwner');
    lockOwnDataProperty(source, 'waterMeshTiles');
  } catch {
    // Borrowed/custom sources keep their live property behavior.
  }
  return source;
}

/** An absent slot is sealed as absent, so a later write cannot attach an owner. */
function lockOwnDataProperty<T extends object, K extends PropertyKey>(target: T, key: K): void {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  if (descriptor === undefined) {
    if (key in target || !Object.isExtensible(target)) return;
    Object.defineProperty(target, key, {
      value: undefined,
      enumerable: false,
      writable: false,
      configurable: false,
    });
    return;
  }
  if (!('value' in descriptor)) return;
  if (descriptor.writable !== false || descriptor.configurable !== false) {
    Object.defineProperty(target, key, {
      ...descriptor,
      writable: false,
      configurable: false,
    });
  }
}

/** Material addressing changes no Water tile, owner or transition facts. */
export function offsetWaterMeshAdmissionDraw(draw: WaterMeshDraw, offset: number): WaterMeshDraw {
  return Object.freeze({ ...draw, materialIndex: draw.materialIndex + offset });
}
