import { type Model, model, sel } from '@forgeax/engine-modeling/edit';
import { rotateMatrix } from '@forgeax/engine-modeling/recipes';
import type { SessionFactory } from '../case/record.ts';

/**
 * Case C-011: an equipment panel cut and joined with the boolean compute jobs. A
 * chamfered plate gets a 2 x 4 mounting-hole array (one difference with eight tool
 * components), four rounded vent slots (each slot itself a union of a box and two
 * cylinders), a flush pocket with a boss unioned onto its floor and bored through
 * (nested differences on coplanar faces), a U-handle unioned from two posts and a
 * bar, a domed knob made by intersecting a cylinder with a sphere, and an access
 * cover split out of the plate with splitBy and lifted. Straight-line code: tools map
 * every journal entry back to the call on its source line.
 */
export interface PanelParameters {
  /** Extent along X (meters). */
  readonly width: number;
  /** Extent along Z (meters). */
  readonly depth: number;
  /** Plate thickness (meters). */
  readonly thickness: number;
}

export const PANEL_DEFAULTS: PanelParameters = { width: 0.32, depth: 0.2, thickness: 0.012 };


export function buildPanel(
  p: PanelParameters = PANEL_DEFAULTS,
  session: SessionFactory = () => model(),
): Model {
  const w = p.width / 2;
  const d = p.depth / 2;
  const t = p.thickness;
  const c = Math.min(w, d) * 0.15;
  const pitch = (p.width - 0.08) / 3;
  const row = d - 0.018;
  const slotX = w * 0.375;
  const slotLength = p.depth * 0.35;
  const pocketX = -w * 0.44;
  const pocketWidth = w * 0.75;
  const pocketDepth = t / 2;
  const floor = t - pocketDepth;
  const handleX = w * 0.14;
  const knobX = w * 0.84;

  // Plate: a chamfered outline extruded and laid flat (top face at y = thickness).
  const m = session('panel');
  m.extrudePolygon({ points: [[-w + c, -d], [w - c, -d], [w, -d + c], [w, d - c], [w - c, d], [-w + c, d], [-w, d - c], [-w, -d + c]], depth: t, label: 'plate', tag: 'panel' });
  m.transform(sel.all(), rotateMatrix('x', -90));

  // Mounting holes: one drill bit doubled into a 2 x 4 array (eight closed components).
  const drills = session('drills');
  drills.cylinder({ radiusTop: 0.0045, radiusBottom: 0.0045, height: t * 3, radialSegments: 16, center: [-w + 0.04, t / 2, -row], label: 'bit' });
  drills.duplicate(sel.all(), { label: 'pair' });
  drills.transform(sel.createdBy('pair', 'copy'), [1, 0, 0, pitch, 0, 1, 0, 0, 0, 0, 1, 0]);
  drills.duplicate(sel.all(), { label: 'quad' });
  drills.transform(sel.createdBy('quad', 'copy'), [1, 0, 0, pitch * 2, 0, 1, 0, 0, 0, 0, 1, 0]);
  drills.duplicate(sel.all(), { label: 'rows' });
  drills.transform(sel.createdBy('rows', 'copy'), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, row * 2]);
  m.boolean('difference', drills, { label: 'drill', tag: 'holes' });

  // Vent slots: a box with two round ends (a union), doubled into four rounded slots.
  const ends = session('ends');
  ends.cylinder({ radiusTop: 0.004, radiusBottom: 0.004, height: t * 3, radialSegments: 16, center: [slotX, t / 2, -slotLength / 2], label: 'end' });
  ends.duplicate(sel.all(), { label: 'far-end' });
  ends.transform(sel.createdBy('far-end', 'copy'), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, slotLength]);
  const slots = session('slots');
  slots.box({ size: [0.008, t * 3, slotLength], center: [slotX, t / 2, 0], label: 'slot' });
  slots.boolean('union', ends, { label: 'slot-ends' });
  slots.duplicate(sel.all(), { label: 'slot-2' });
  slots.transform(sel.createdBy('slot-2', 'copy'), [1, 0, 0, 0.016, 0, 1, 0, 0, 0, 0, 1, 0]);
  slots.duplicate(sel.all(), { label: 'slot-4' });
  slots.transform(sel.createdBy('slot-4', 'copy'), [1, 0, 0, 0.032, 0, 1, 0, 0, 0, 0, 1, 0]);
  m.boolean('difference', slots, { label: 'vent', tag: 'vents' });

  // Pocket flush with the top, a boss unioned onto its floor, then bored through.
  const pocket = session('pocket');
  pocket.box({ size: [pocketWidth, pocketDepth + 0.01, p.depth * 0.55], center: [pocketX, floor + (pocketDepth + 0.01) / 2, 0], label: 'recess' });
  m.boolean('difference', pocket, { label: 'pocket', tag: 'pocket' });
  const boss = session('boss');
  boss.cylinder({ radiusTop: 0.018, radiusBottom: 0.018, height: pocketDepth * 0.8, radialSegments: 24, center: [pocketX, floor + pocketDepth * 0.3, 0], label: 'post' });
  m.boolean('union', boss, { label: 'boss', tag: 'boss' });
  const bore = session('bore');
  bore.cylinder({ radiusTop: 0.007, radiusBottom: 0.007, height: t * 3, radialSegments: 16, center: [pocketX, t / 2, 0], label: 'bit' });
  m.boolean('difference', bore, { label: 'bore', tag: 'bore' });

  // U-handle: two posts and a bar unioned, then unioned onto the plate.
  const handle = session('handle');
  handle.box({ size: [0.012, 0.034, 0.012], center: [handleX, t + 0.015, -0.04], label: 'post', tag: 'handle' });
  handle.box({ size: [0.012, 0.034, 0.012], center: [handleX, t + 0.015, 0.04], label: 'post', tag: 'handle' });
  const bar = session('bar');
  bar.cylinder({ radiusTop: 0.0065, radiusBottom: 0.0065, height: 0.1, radialSegments: 16, label: 'grip', tag: 'handle' });
  bar.transform(sel.all(), rotateMatrix('x', 90));
  bar.transform(sel.all(), [1, 0, 0, handleX, 0, 1, 0, t + 0.03, 0, 0, 1, 0]);
  handle.boolean('union', bar, { label: 'grip' });
  m.boolean('union', handle, { label: 'handle' });

  // Knob: a cylinder intersected with a sphere gives a domed button.
  const knob = session('knob');
  knob.cylinder({ radiusTop: 0.012, radiusBottom: 0.012, height: 0.02, radialSegments: 24, center: [knobX, t + 0.006, 0], label: 'stem', tag: 'knob' });
  const dome = session('dome');
  dome.sphere({ radius: 0.02, widthSegments: 24, heightSegments: 12, label: 'dome' });
  dome.transform(sel.all(), [1, 0, 0, knobX, 0, 1, 0, t - 0.006, 0, 0, 1, 0]);
  knob.boolean('intersection', dome, { label: 'crown', tag: 'knob' });
  m.boolean('union', knob, { label: 'knob' });

  // Access cover: split out of the plate between the slots and the hole row, then lifted.
  const cover = session('cover');
  cover.box({ size: [w * 0.4, t * 3, 0.02], center: [slotX + 0.02, t / 2, d * 0.6], label: 'outline' });
  m.boolean('split', cover, { label: 'cover', tag: 'cover' });
  m.transform(sel.createdBy('cover', 'piece'), [1, 0, 0, 0, 0, 1, 0, 0.004, 0, 0, 1, 0]);

  m.attributes(sel.edges.dihedral('>', 30), { sharp: true });
  m.attributes(sel.tag('panel').or(sel.createdBy('cover', 'cutB')), { material: 'aluminum' });
  m.attributes(sel.tag('pocket').or(sel.tag('boss')), { material: 'anodized' });
  m.attributes(sel.createdBy('drill', 'cutB').or(sel.createdBy('bore', 'cutB')).or(sel.createdBy('vent', 'cutB')), { material: 'bore' });
  m.attributes(sel.tag('handle'), { material: 'rubber' });
  m.attributes(sel.tag('knob'), { material: 'knob' });
  m.attributes(sel.createdBy('cover', 'piece'), { material: 'cover' });
  m.uv.project({ mode: 'box', scale: 0.1 });
  return m;
}
