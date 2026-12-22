import type { Tuple3 } from '../../geom';
import { type Model, model } from '../../model';
import { sel } from '../../selectors';

/**
 * Two panels in z = 0 facing +z, 3 mm sheet, shut line along y at x = `offset`: panel `a`
 * ends at x = offset - gapAt(y) / 2, panel `b` starts at offset + gapAt(y) / 2 (raised by
 * `step`). `round` rounds each panel's skin edges with that radius (0 keeps them square), a
 * labeled bevel; its faces carry the edge-treatment flag the gauge steps over.
 * Tags (and labels) are `prefix` + 'a' / 'b'; `into` adds the pair to an existing session.
 */
export function seamPanels(
  options: {
    gap?: (y: number) => number;
    step?: number;
    round?: [number, number];
    prefix?: string;
    offset?: number;
    into?: Model;
    /** Edge vertex ys (default every 50 mm). */
    ys?: readonly number[];
  } = {},
): Model {
  const m = options.into ?? model();
  const gapAt = options.gap ?? (() => 0.0035);
  const prefix = options.prefix ?? '';
  const x0 = options.offset ?? 0;
  const ys = options.ys ?? Array.from({ length: 9 }, (_, k) => -0.2 + (0.4 * k) / 8);
  for (const [side, name, z] of [
    [-1, 'a', 0],
    [1, 'b', options.step ?? 0],
  ] as const) {
    const near = ys.map((y): Tuple3 => [x0 + (side * gapAt(y)) / 2, y, z]);
    const bottom: Tuple3 = [x0 + side * 0.3, -0.2, z];
    const top: Tuple3 = [x0 + side * 0.3, 0.2, z];
    // Counter-clockwise seen from +z: panel a runs up its near edge, panel b down it.
    const ring = side === -1 ? [bottom, ...near, top] : [bottom, top, ...[...near].reverse()];
    const tag = `${prefix}${name}`;
    m.polygon({ points: ring, tag, label: tag });
    m.shell(sel.tag(tag), { thickness: 0.003, label: `${tag}-wall` });
    const r = options.round?.[side === -1 ? 0 : 1] ?? 0;
    if (r > 0)
      m.bevel(sel.createdBy(tag).boundary(), { width: r, segments: 6, label: `${tag}-round` });
  }
  return m;
}
