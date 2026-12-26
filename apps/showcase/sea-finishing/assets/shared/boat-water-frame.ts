import { add, multiply, rotate, v3, type Q4 } from '../fp/fishing-pose.ts';

type LocalTransform = { readonly pos: ArrayLike<number>; readonly quat: ArrayLike<number>; readonly scale: ArrayLike<number> };

/** The hull is a scaled child of the animated boat root. Use its complete world frame. */
export function boatWaterFrame(root: LocalTransform, hull: LocalTransform) {
  const rootQ = Array.from(root.quat) as Q4;
  const orientation = multiply(rootQ, Array.from(hull.quat) as Q4);
  const childPosition = v3(hull.pos).map((value, index) => value * root.scale[index]!) as [number, number, number];
  return {
    boatOrigin: add(v3(root.pos), rotate(rootQ, childPosition)),
    boatAxisX: rotate(orientation, [1, 0, 0]),
    boatAxisY: rotate(orientation, [0, 1, 0]),
    boatAxisZ: rotate(orientation, [0, 0, 1]),
    boatScale: root.scale[0]! * hull.scale[0]!,
  };
}
