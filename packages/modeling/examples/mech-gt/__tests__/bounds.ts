import type { FaceSelector, Model } from '@forgeax/engine-modeling/edit';

export function bounds(m: Model, faces: FaceSelector) {
  const { min, max } = m.bounds(faces).unwrap();
  const center = min.map((x, axis) => (x + max[axis]!) / 2);
  const size = max.map((x, axis) => x - min[axis]!);
  return { min, max, center, size };
}
