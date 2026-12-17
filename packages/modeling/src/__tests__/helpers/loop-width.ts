import { dot, length, sub, type Tuple3 } from '../../geom';
import type { EditMesh } from '../../mesh';

/**
 * Width of a polygon across its longest edge: the largest distance of a vertex from
 * that edge's line (a triangle's height; about the width of a strip).
 */
export function loopWidth(points: readonly Tuple3[]): number {
  let longest = -1;
  let from = 0;
  for (let i = 0; i < points.length; i++) {
    const d = sub(points[(i + 1) % points.length] as Tuple3, points[i] as Tuple3);
    const l = dot(d, d);
    if (l > longest) {
      longest = l;
      from = i;
    }
  }
  const a = points[from] as Tuple3;
  const d = sub(points[(from + 1) % points.length] as Tuple3, a);
  const len2 = dot(d, d);
  let width = 0;
  for (const p of points) {
    const r = sub(p, a);
    const t = len2 > 0 ? dot(r, d) / len2 : 0;
    width = Math.max(width, length(sub(r, [d[0] * t, d[1] * t, d[2] * t])));
  }
  return width;
}

/**
 * The live faces of `faces` narrower than `width` (see `loopWidth`): the one sliver
 * definition, shared by `cleanup.slivers`, which removes them, and `validate({ slivers })`,
 * which fails while any remain.
 */
export function sliverFaces(mesh: EditMesh, faces: readonly number[], width: number): number[] {
  return faces.filter(
    (f) =>
      mesh.isFaceAlive(f) && loopWidth(mesh.faceVertices(f).map((v) => mesh.position(v))) <= width,
  );
}
