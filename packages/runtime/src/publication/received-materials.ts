import { ownDetachedMaterialSnapshot } from './material-resource';
import type { RenderPublicationMessage } from './record';
import type { MaterialSnapshot } from './render-scene-types';
export function adoptWorkerMaterialSnapshot(value: MaterialSnapshot): MaterialSnapshot {
  const baseColor = value.baseColor;
  return ownDetachedMaterialSnapshot({
    ...value,
    baseColor:
      baseColor.buffer instanceof ArrayBuffer ? baseColor : (baseColor.slice() as typeof baseColor),
  });
}
export function adoptWorkerPublicationMaterials(
  message: RenderPublicationMessage,
): RenderPublicationMessage {
  const side = message.side,
    materials = side?.materials;
  if (side === undefined || materials === undefined || materials.length === 0) return message;
  return {
    ...message,
    side: {
      ...side,
      materials: materials.map((material) => ({
        ...material,
        value: adoptWorkerMaterialSnapshot(material.value),
      })),
    },
  };
}
