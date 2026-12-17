import type { Shape } from '../../types';

/** The coedge indices of the face's loops: `outer` first, then holes. */
export function faceLoops(
  shape: Shape,
  f: number,
): { outer: readonly number[]; holes: readonly (readonly number[])[] } {
  const face = shape.faces[f] as Shape['faces'][number];
  const outer: number[] = [];
  const holes: (readonly number[])[] = [];
  for (const l of face.loops) {
    const loop = shape.loops[l] as Shape['loops'][number];
    if (loop.outer && outer.length === 0) outer.push(...loop.coedges);
    else holes.push(loop.coedges);
  }
  return { outer, holes };
}
