// The rover's surfaces, composed from baked maps of its own geometry: enamel that chips on
// arrises and rusts in seams, dust on upward faces, and mud thrown up over the lower body.
// Noise only breaks the baked masks up and is sampled at object-space positions, so charts
// and seams never show.
import type { Model, SurfaceSession, SurfaceTextures } from '@forgeax/engine/modeling';

type Rgb = readonly [number, number, number];

const PRIMER: Rgb = [0.3, 0.28, 0.25];
const RUST_BRIGHT: Rgb = [0.15, 0.062, 0.024];
const RUST_DARK: Rgb = [0.04, 0.021, 0.013];
const STEEL: Rgb = [0.33, 0.32, 0.31];
const RUN: Rgb = [0.1, 0.05, 0.022];
const GRIME: Rgb = [0.02, 0.017, 0.012];
const MUD_WET: Rgb = [0.05, 0.036, 0.022];
const MUD_DRY: Rgb = [0.2, 0.15, 0.095];
const DUST: Rgb = [0.25, 0.22, 0.17];

export interface PaintOptions {
  /** Atlas size in texels. */
  readonly size: number;
  /** Enamel colour of each material slot in this atlas (linear RGB). */
  readonly paint: Readonly<Record<string, Rgb>>;
  /** Slots made of round bar: all curvature, so their arris wear is held back. */
  readonly bars?: readonly string[];
  /** Atlas texels per metre of surface, from the pack. */
  readonly density: number;
  readonly seed: number;
}

/** Weathered enamel over steel for a machine about a metre across, with mud up to the axles. */
export function roverPaint(s: SurfaceSession, m: Model, o: PaintOptions): SurfaceTextures {
  const slots = Object.keys(o.paint);
  const baked = s.bake(m, { size: o.size, slots, ao: { size: o.size / 2, samples: 16, distance: 0.1 }, curvatureWidth: 0.011 });
  const at = baked.position;
  const noise = (frequency: number | Rgb, seed: number, octaves = 3) => at.fbm({ frequency, octaves, seed: o.seed + seed });
  const px = (metres: number) => Math.max(2, Math.round(o.density * metres));
  const large = noise(2.6, 1);
  const patch = noise(17, 2, 4);
  const fine = noise(90, 3);
  const grain = noise(300, 4, 1);

  const up = baked.worldNormal.along([0, 1, 0]).range(0, 1);
  const down = baked.worldNormal.along([0, -1, 0]).range(0, 1);
  const wall = up.max(down).range(0.88, 0.12);
  const height = at.along([0, 1, 0]);
  /** 1 at the ground, gone by the top of the wheels. */
  const low = height.range(0.56, 0.2);
  /** The tail takes what the rear wheels throw. */
  const rear = at.along([0, 0, -1]).range(0.2, 0.6);

  let edge = baked.curvature.range(0.56, 0.74);
  for (const bar of o.bars ?? []) {
    const hold = s.slotMask(m, { size: o.size, slot: bar }).remap(0, 1, 1, 0.25);
    edge = edge.times(hold);
  }
  const crease = baked.curvature.range(0.44, 0.3);
  const cavity = baked.ao.invert();
  const crevice = cavity.range(0.3, 0.8);
  const near = edge.blur(px(0.012)).range(0, 0.3);
  const seep = cavity.blur(px(0.018)).range(0.16, 0.78);

  // Exposure is patchy: only some stretches of arris have been knocked and only some seams bleed.
  const knocked = noise(7, 8).range(0.44, 0.58).remap(0, 1, 0.3, 1);
  const bloom = noise(5, 9).range(0.46, 0.6).remap(0, 1, 0.25, 1);
  const weigh = (parts: readonly (readonly [typeof edge, number])[]) => {
    let sum = parts[0]![0].remap(0, 1, 0, parts[0]![1]);
    for (const [image, weight] of parts.slice(1)) sum = sum.blend(image, 'add', { opacity: weight });
    return sum;
  };
  // Damage in [0, 1]: the coat breaks at 0.57.
  const damage = weigh([
    [patch, 0.3],
    [fine, 0.17],
    [large, 0.13],
    [edge.times(knocked), 0.32],
    [near.times(knocked), 0.09],
    [crevice.times(bloom), 0.2],
    [crease.times(bloom), 0.08],
    [seep.times(bloom), 0.1],
    [low, 0.08],
    [down, 0.04],
  ]);
  const chip = damage.range(0.57, 0.6);
  const whole = chip.invert();
  const lifting = damage.range(0.51, 0.55).times(whole);
  const deep = damage.range(0.63, 0.8);
  const bare = chip.times(edge.range(0.6, 0.95)).times(fine.range(0.5, 0.62));

  // Rust runs below weeping seams: noise stretched down the walls.
  const track = noise([40, 2.2, 40], 5).range(0.62, 0.8).times(wall);
  const run = track.times(seep.blur(px(0.03)).range(0.1, 0.5)).times(bloom);

  const dust = up.remap(0, 1, 0, 0.9).blend(large.range(0.45, 1), 'add', { opacity: 0.4 });
  const grime = cavity
    .range(0.15, 0.7)
    .remap(0, 1, 0, 0.9)
    .blend(seep, 'add', { opacity: 0.5 })
    .blend(up.times(up).times(patch), 'add', { opacity: 0.4 })
    .blend(track, 'add', { opacity: 0.3 });
  // Mud: a spattered skirt whose edge is torn by two scales of noise, caked in the cavities.
  const reach = low.blend(rear.times(height.range(0.8, 0.3)), 'add', { opacity: 0.5 }).blend(cavity.range(0.2, 0.8).times(height.range(0.7, 0.3)), 'add', { opacity: 0.35 });
  const spatter = noise(60, 11, 2).range(0.56, 0.7);
  const mud = reach.blend(patch, 'add', { opacity: 0.45 }).blend(large, 'add', { opacity: 0.3 }).range(0.72, 0.9).max(spatter.times(reach.range(0.15, 0.6)));
  const caked = mud.times(noise(9, 12).range(0.4, 0.62));
  const faded = large.range(0.35, 0.9);

  const stack = s.stack(o.size);
  for (const [slot, colour] of Object.entries(o.paint)) {
    const here = s.slotMask(m, { size: o.size, slot });
    const tint = (k: number): Rgb => [colour[0] * k, colour[1] * k, colour[2] * k];
    stack
      .layer({ color: tint(0.82), roughness: 0.38, height: 0.5, heightMap: grain.remap(0, 1, 0.9, 1.1), mask: here })
      // Enamel fades and chalks unevenly.
      .layer({ color: [colour[0] * 1.15 + 0.015, colour[1] * 1.15 + 0.015, colour[2] * 1.15 + 0.015], roughness: 0.46, height: 0.5, mask: here.times(faded) });
  }
  return stack
    .layer({ color: DUST, roughness: 0.62, height: 0.5, mask: dust, opacity: 0.2 })
    .layer({ color: PRIMER, roughness: 0.6, height: 0.42, mask: lifting, opacity: 0.8 })
    .layer({ color: RUST_BRIGHT, roughness: 0.84, height: 0.22, heightMap: fine.remap(0, 1, 0.5, 1.5), roughnessMap: grain.remap(0, 1, 0.92, 1.08), mask: chip })
    .layer({ color: RUST_DARK, roughness: 0.9, height: 0.18, mask: chip.times(deep.max(fine.range(0.45, 0.75))), opacity: 0.85 })
    .layer({ color: STEEL, roughness: 0.4, metallic: 1, height: 0.24, mask: bare })
    .layer({ color: RUN, roughness: 0.72, height: 0.5, mask: run, opacity: 0.8 })
    .layer({ color: GRIME, roughness: 0.66, height: 0.5, mask: grime, opacity: 0.75 })
    .layer({ color: MUD_DRY, roughness: 0.93, height: 0.58, heightMap: fine.remap(0, 1, 0.8, 1.25), mask: mud, opacity: 0.92 })
    .layer({ color: MUD_WET, roughness: 0.55, height: 0.62, mask: caked, opacity: 0.8 })
    .occlusion(baked.ao, 0.75)
    .textures({ relief: 1.4 });
}

export interface RubberOptions {
  readonly size: number;
  /** Base colour of each slot in this atlas: tyre rubber and the dark running gear. */
  readonly base: Readonly<Record<string, Rgb>>;
  readonly density: number;
  readonly seed: number;
}

/** Tyres and running gear: matt rubber scuffed pale on the lug edges, mud packed between the lugs. */
export function roverRubber(s: SurfaceSession, m: Model, o: RubberOptions): SurfaceTextures {
  const slots = Object.keys(o.base);
  const baked = s.bake(m, { size: o.size, slots, ao: { size: o.size / 2, samples: 16, distance: 0.06 }, curvatureWidth: 0.008 });
  const at = baked.position;
  const noise = (frequency: number, seed: number, octaves = 3) => at.fbm({ frequency, octaves, seed: o.seed + seed });
  const large = noise(4, 1);
  const patch = noise(22, 2, 4);
  const fine = noise(120, 3);
  const edge = baked.curvature.range(0.56, 0.78);
  const cavity = baked.ao.invert();
  const packed = cavity.range(0.3, 0.8).blend(patch, 'add', { opacity: 0.45 }).range(0.72, 0.95);
  const film = patch.blend(large, 'add', { opacity: 0.6 }).range(0.5, 0.95);
  const scuff = edge.times(noise(11, 5).range(0.35, 0.6));
  const stack = s.stack(o.size);
  for (const [slot, colour] of Object.entries(o.base)) {
    const here = s.slotMask(m, { size: o.size, slot });
    stack.layer({ color: colour, roughness: 0.82, height: 0.5, heightMap: fine.remap(0, 1, 0.92, 1.08), mask: here });
  }
  return stack
    .layer({ color: [0.11, 0.105, 0.1], roughness: 0.7, height: 0.5, mask: scuff, opacity: 0.45 })
    .layer({ color: DUST, roughness: 0.9, height: 0.5, mask: film, opacity: 0.14 })
    .layer({ color: MUD_DRY, roughness: 0.94, height: 0.6, heightMap: fine.remap(0, 1, 0.8, 1.25), mask: packed, opacity: 0.9 })
    .layer({ color: MUD_WET, roughness: 0.6, height: 0.62, mask: packed.times(large.range(0.45, 0.6)), opacity: 0.7 })
    .occlusion(baked.ao, 0.8)
    .textures({ relief: 1.6 });
}

/** Tileable weathered steel for fasteners, the mast and the antenna whips (projected, no atlas space). */
export function roverSteel(s: SurfaceSession, size = 256): SurfaceTextures {
  const tone = s.fbm({ width: size, height: size, scaleX: 24, octaves: 4, seed: 401 });
  const rust = s.fbm({ width: size, height: size, scaleX: 6, octaves: 4, seed: 409 }).blend(tone, 'add', { opacity: 0.25 }).range(0.56, 0.76);
  return s
    .stack(size)
    .layer({ color: [0.2, 0.2, 0.2], roughness: 0.4, metallic: 0.9, height: 0.5, heightMap: tone.remap(0, 1, 0.6, 1.4) })
    .layer({ color: RUST_BRIGHT, roughness: 0.86, height: 0.4, mask: rust })
    .layer({ color: RUST_DARK, roughness: 0.9, height: 0.36, mask: rust.times(tone.range(0.4, 0.8)), opacity: 0.8 })
    .textures({ relief: 2 });
}
