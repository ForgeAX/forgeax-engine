// The dam's fittings as a modelling session: the two gate houses over the outer piers and
// the gantry crane that spans the spillway. Dam frame: origin at the middle of the crest
// line projected to Y = 0, +X upstream, the dam along Z (see dam.pack.ts).
import { type ModelingError, model, sel } from '@forgeax/engine/modeling';
import type { MeshAsset } from '@forgeax/engine/types';
import type { Result } from '@forgeax/engine/types';
import { block, finish, plate, rect, rod, type Slot } from './approach-models.ts';
import { DAM } from './dam-layout.ts';

const CONCRETE = 'material/concrete';
const STEEL = 'material/steel';
const SHADE = 'material/shade';
type P2 = readonly [number, number];

/**
 * An intake tower standing on the crest at `z`: a chunky two-storey block with thick walls,
 * two rows of windows, cornice and roof slab (round 34: the 8 m houses read as small boxes).
 */
function gateHouse(out: ReturnType<typeof model>, top: number, z: number): void {
  const w = 9.6;
  const d = 6.4;
  const h = 11.5;
  const t = 0.6;
  const windows = (span: number, count: number): P2[][] => {
    const width = 1.2;
    const gap = (span - count * width) / (count + 1);
    return [[2.3, 4.3], [6.8, 9.2]].flatMap(([y0, y1]) =>
      Array.from({ length: count }, (_, i) => rect(-span / 2 + gap + i * (width + gap), y0 as number, -span / 2 + gap + i * (width + gap) + width, y1 as number)));
  };
  // Faces toward -Z and +Z (outline X along the dam's X), then the two that face along X.
  for (const side of [-1, 1]) {
    const wall = plate(rect(-w / 2, 0, w / 2, h), side < 0 ? windows(w, 3) : [], t, CONCRETE, 0.07);
    wall.translate(sel.all(), [0, top, side < 0 ? z - d / 2 : z + d / 2 - t]);
    out.append(wall);
  }
  for (const side of [-1, 1]) {
    // A rotation of +90 degrees about Y sends outline X to -Z and the plate's depth to +X.
    const wall = plate(rect(-d / 2 + t, 0, d / 2 - t, h), side < 0 ? windows(d - 2 * t, 2) : [], t, CONCRETE, 0.07);
    wall.rotate(sel.all(), 'y', 90);
    wall.translate(sel.all(), [side < 0 ? -w / 2 : w / 2 - t, top, z]);
    out.append(wall);
  }
  out.append(block([w - 2 * t - 0.2, h - 0.3, d - 2 * t - 0.2], [0, top + h / 2, z], SHADE));
  // Glazing bars in every opening.
  for (const [x0, y0, x1, y1] of windows(w, 3).map((r) => [r[0]![0], r[0]![1], r[2]![0], r[2]![1]] as const)) {
    out.append(block([0.07, y1 - y0, 0.07], [(x0 + x1) / 2, top + (y0 + y1) / 2, z - d / 2 + 0.3], STEEL));
    for (const f of [0.33, 0.66]) out.append(block([x1 - x0, 0.07, 0.07], [(x0 + x1) / 2, top + y0 + (y1 - y0) * f, z - d / 2 + 0.3], STEEL));
  }
  for (const [x0, y0, x1, y1] of windows(d - 2 * t, 2).map((r) => [r[0]![0], r[0]![1], r[2]![0], r[2]![1]] as const)) {
    out.append(block([0.07, y1 - y0, 0.07], [-w / 2 + 0.3, top + (y0 + y1) / 2, z - (x0 + x1) / 2], STEEL));
    for (const f of [0.33, 0.66]) out.append(block([0.07, 0.07, x1 - x0], [-w / 2 + 0.3, top + y0 + (y1 - y0) * f, z - (x0 + x1) / 2], STEEL));
  }
  // The shaft carries the tower down the downstream face: a block standing proud of the
  // battered face for its top 9 m, so the tower reads as rising out of the dam.
  for (const [y0, y1, proud] of [[top - 9, top, 2.2], [top - 13, top - 9, 1.2]] as const) {
    const xFace = -DAM.crestWidth / 2 - (top - y0) * DAM.batter;
    out.append(block([proud + (y1 - y0) * DAM.batter, y1 - y0, d - 1.2], [xFace + (proud + (y1 - y0) * DAM.batter) / 2 - proud, (y0 + y1) / 2, z], CONCRETE, 0.08));
  }
  // Base course, cornice and a roof slab that oversails; a steel door and a balcony downstream.
  out.append(block([w + 0.5, 0.9, d + 0.5], [0, top + 0.45, z], CONCRETE, 0.1));
  out.append(block([w + 0.4, 0.4, d + 0.4], [0, top + h - 1.0, z], CONCRETE, 0.06));
  out.append(block([w + 1.5, 0.5, d + 1.5], [0, top + h + 0.25, z], CONCRETE, 0.08));
  out.append(block([1.6, 1.2, 1.6], [1.6, top + h + 1.1, z], CONCRETE, 0.06));
  out.append(block([0.12, 2.2, 1.1], [-w / 2 - 0.03, top + 2.0, z + 1.2], STEEL, 0.02));
  out.append(block([1.3, 0.18, d - 0.4], [-w / 2 - 0.65, top + 3.7, z], CONCRETE, 0.04));
  for (const dz of [-d / 2 + 0.3, 0, d / 2 - 0.3]) out.append(rod([[-w / 2 - 1.2, top + 3.8, z + dz], [-w / 2 - 1.2, top + 4.9, z + dz]], 0.04, STEEL, 6));
  out.append(rod([[-w / 2 - 1.2, top + 4.9, z - d / 2 + 0.3], [-w / 2 - 1.2, top + 4.9, z + d / 2 - 0.3]], 0.04, STEEL, 6));
  out.append(rod([[-w / 2 - 1.2, top + 4.35, z - d / 2 + 0.3], [-w / 2 - 1.2, top + 4.35, z + d / 2 - 0.3]], 0.03, STEEL, 6));
}

/** The gantry crane: two braced portal frames, twin bridge girders, a hoist trolley with its fall. */
function gantry(out: ReturnType<typeof model>, top: number, span: number): void {
  const head = top + 12.5;
  const half = DAM.crestWidth / 2 - 0.6;
  for (const z of [-span / 2, span / 2]) {
    for (const x of [-half, half]) {
      out.append(block([0.95, head - top, 0.95], [x, (head + top) / 2, z], STEEL, 0.06));
      out.append(block([1.8, 0.5, 1.8], [x, top + 0.25, z], STEEL, 0.05));
      // Bogie under each leg, running on the crest rails.
      out.append(block([1.4, 0.9, 2.6], [x, top + 0.95, z], STEEL, 0.06));
    }
    out.append(block([half * 2 + 2.2, 1.3, 1.1], [0, head + 0.65, z], STEEL, 0.07));
    // Cross bracing in the frame, and knee braces under the crosshead.
    out.append(rod([[-half, top + 1.6, z], [half, head - 2.6, z]], 0.16, STEEL, 6));
    out.append(rod([[half, top + 1.6, z], [-half, head - 2.6, z]], 0.16, STEEL, 6));
    out.append(block([half * 2, 0.55, 0.55], [0, head - 2.6, z], STEEL, 0.04));
    for (const x of [-half, half]) out.append(rod([[x, head - 2.4, z], [x * 0.45, head, z]], 0.14, STEEL, 6));
  }
  // Twin girders with stiffeners, and a walkway rail along one of them.
  for (const x of [-1.25, 1.25]) {
    // Box girders, 1.9 m deep: at 1.1 m the bridge read as a thin line from shot 1.
    out.append(block([0.8, 1.9, span + 3], [x, head + 2.25, 0], STEEL, 0.05));
    out.append(block([1.1, 0.18, span + 3], [x, head + 3.25, 0], STEEL, 0.02));
    out.append(block([1.1, 0.18, span + 3], [x, head + 1.28, 0], STEEL, 0.02));
    const rib = block([1.0, 1.7, 0.12], [x, head + 2.25, -span / 2 - 1], STEEL);
    out.array(rib, { linear: { count: Math.floor((span + 2) / 2.5), offset: [0, 0, 2.5] } });
  }
  for (let z = -span / 2 - 1; z <= span / 2 + 1; z += 2.5) out.append(rod([[1.9, head + 3.3, z], [1.9, head + 4.3, z]], 0.03, STEEL, 5));
  out.append(rod([[1.9, head + 4.3, -span / 2 - 1], [1.9, head + 4.3, span / 2 + 1]], 0.03, STEEL, 5));
  // Trolley: frame, drum housing, wheels on the girders, two falls and a hook block.
  const tz = -span * 0.22;
  out.append(block([3.6, 0.5, 3.4], [0, head + 3.6, tz], STEEL, 0.05));
  out.append(block([2.8, 1.9, 2.6], [0, head + 4.8, tz], STEEL, 0.1));
  out.append(rod([[-1.0, head + 4.6, tz + 1.3], [-1.0, head + 4.6, tz + 2.0]], 0.6, STEEL, 12));
  for (const x of [-0.5, 0.5]) out.append(rod([[x, head + 3.4, tz], [x, top + 5.2, tz]], 0.045, STEEL, 5));
  out.append(block([1.3, 0.7, 0.4], [0, top + 4.9, tz], STEEL, 0.06));
  out.append(rod([[0, top + 4.6, tz], [0, top + 3.9, tz]], 0.09, STEEL, 6));
  // An access ladder up one leg.
  const lx = -half - 0.45;
  for (const dz of [-0.25, 0.25]) out.append(rod([[lx, top + 0.3, span / 2 + dz], [lx, head + 0.6, span / 2 + dz]], 0.03, STEEL, 5));
  for (let y = top + 0.6; y < head + 0.5; y += 0.45) out.append(rod([[lx, y, span / 2 - 0.25], [lx, y, span / 2 + 0.25]], 0.02, STEEL, 5));
}

/** Gate houses over the piers at `houses` (dam Z) and the gantry, `span` wide, centred at `gantryZ`. */
export function damFittings(top: number, houses: readonly number[], span: number, material: (slot: string) => Slot, bendAt: (z: number) => number = () => 0, gantryZ = 0, withGantry = true): Result<MeshAsset, ModelingError> {
  const m = model();
  // Each tower and the gantry moves upstream with the curved axis under it (dam-layout.ts).
  for (const z of houses) {
    const house = model();
    gateHouse(house, top, z);
    house.translate(sel.all(), [bendAt(z), 0, 0]);
    m.append(house);
  }
  if (withGantry) {
    const crane = model();
    gantry(crane, top, span);
    crane.translate(sel.all(), [bendAt(gantryZ), 0, gantryZ]);
    m.append(crane);
  }
  // Round 42: shot 2's cook has neither (dam.pack.ts `HOUSE_PIERS`); a stub inside the crest
  // keeps the mesh non-empty.
  if (!withGantry && houses.length === 0) m.append(block([0.2, 0.2, 0.2], [0, top - 1, 0], STEEL, 0.02));
  return finish(m, 'dam-fittings', material);
}
