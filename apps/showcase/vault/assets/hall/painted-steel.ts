// Weathered enamel over steel, composed from baked maps with the modelling surface stack.
// Everything that reads as wear is a function of baked geometry: convex arrises chip, crevices
// collect rust and grime, tops hold dust and water. Noise only breaks those masks up, and it is
// sampled at object-space positions, so charts and seams never show.
import type { Model, SurfaceSession, SurfaceTextures } from '@forgeax/engine/modeling';

type Rgb = readonly [number, number, number];

const PRIMER: Rgb = [0.3, 0.27, 0.23];
const OXIDE: Rgb = [0.15, 0.05, 0.036];
const RUST_BRIGHT: Rgb = [0.135, 0.056, 0.022];
const RUST_DARK: Rgb = [0.036, 0.019, 0.012];
const STEEL: Rgb = [0.3, 0.29, 0.28];
const RUN: Rgb = [0.075, 0.03, 0.012];
/** Fresh, still-wet oxide: the orange of a bolt ring or a flange rim that weeps. */
const ORANGE: Rgb = [0.23, 0.085, 0.026];
const BLEED: Rgb = [0.15, 0.058, 0.02];
const MOSS: Rgb = [0.03, 0.05, 0.012];
const MOSS_TIP: Rgb = [0.07, 0.09, 0.022];
const FILM: Rgb = [0.07, 0.062, 0.05];
const GRIME: Rgb = [0.018, 0.015, 0.011];

export interface PaintedSteelOptions {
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

export function paintedSteel(s: SurfaceSession, m: Model, o: PaintedSteelOptions): SurfaceTextures {
  const slots = Object.keys(o.paint);
  const baked = s.bake(m, { size: o.size, slots, ao: { size: o.size / 2, samples: 16, distance: 0.3 }, curvatureWidth: 0.035 });
  const at = baked.position;
  const noise = (frequency: number | Rgb, seed: number, octaves = 3) => at.fbm({ frequency, octaves, seed: o.seed + seed });
  const large = noise(0.8, 1);
  const patch = noise(5.5, 2, 4);
  const fine = noise(30, 3);
  const grain = noise(95, 4, 1);

  const up = baked.worldNormal.along([0, 1, 0]).range(0, 1);
  const down = baked.worldNormal.along([0, -1, 0]).range(0, 1);
  const wall = up.max(down).range(0.88, 0.12);
  const height = at.along([0, 1, 0]);
  const splash = height.range(2, 0.85);

  // Baked wear sources and their wide versions: chips cluster near arrises, grime fans out of crevices.
  let edge = baked.curvature.range(0.56, 0.74);
  // Round 43: rails and wheels are kept clean by hands: the low shade and grime are held back
  // on them (they read dull orange-brown), and their tops wear to steel where they are gripped.
  let barHold = up.range(-2, -1);
  for (const bar of o.bars ?? []) {
    const mask = s.slotMask(m, { size: o.size, slot: bar });
    edge = edge.times(mask.remap(0, 1, 1, 0.2));
    barHold = barHold.times(mask.remap(0, 1, 1, 0.3));
  }
  const crease = baked.curvature.range(0.44, 0.3);
  const cavity = baked.ao.invert();
  const crevice = cavity.range(0.3, 0.8);
  const near = edge.blur(Math.max(2, Math.round(o.density * 0.05))).range(0, 0.3);
  const seep = cavity.blur(Math.max(2, Math.round(o.density * 0.07))).range(0.16, 0.78);

  // Exposure is patchy: only some stretches of arris have been knocked and only some seams bleed.
  const knocked = noise(2.3, 8).range(0.44, 0.58).remap(0, 1, 0.3, 1);
  const bloom = noise(1.5, 9).range(0.46, 0.6).remap(0, 1, 0.25, 1);
  // Whole stretches of a flat panel have let go, not only its arrises: broad fields of loss.
  const field = noise(1.6, 11, 4).range(0.47, 0.68);
  const weigh = (parts: readonly (readonly [typeof edge, number])[]) => {
    let sum = parts[0]![0].remap(0, 1, 0, parts[0]![1]);
    for (const [image, weight] of parts.slice(1)) sum = sum.blend(image, 'add', { opacity: weight });
    return sum;
  };
  // Damage in [0, 1]: the coat breaks at 0.57.
  const damage = weigh([
    [patch, 0.2],
    [field, 0.25],
    [fine, 0.12],
    [large, 0.16],
    [edge.times(knocked), 0.3],
    [near.times(knocked), 0.09],
    [crevice.times(bloom), 0.2],
    [crease.times(bloom), 0.09],
    [seep.times(bloom), 0.09],
    [splash, 0.06],
    [down, 0.05],
  ]);
  const chip = damage.range(0.545, 0.575);
  const whole = chip.invert();
  const lifting = damage.range(0.48, 0.52).times(whole);
  const firstCoat = damage.range(0.515, 0.545).times(whole);
  const deep = damage.range(0.63, 0.8);
  // Knocked arrises are worn through to steel, not only where the coat has already gone.
  const bare = edge.range(0.62, 0.95).times(knocked.range(0.5, 0.9)).times(fine.range(0.42, 0.6)).max(chip.times(edge.range(0.6, 0.95)).times(fine.range(0.5, 0.62)));

  // Age differs part to part and metre to metre: a slow field (parts sit metres apart, so each
  // takes its own value) times the large noise. Old parts are crusted, newer ones only weep.
  const age = noise(0.33, 21, 2).range(0.3, 0.72).remap(0, 1, 0.25, 1).times(large.range(0.2, 0.75).remap(0, 1, 0.45, 1));
  // Rust that has eaten the coat on every proud edge: flange rims, bolt rings and heads, cast
  // ribs. The width of the band grows with age, and fine noise breaks it so it never reads as
  // an even edge mask.
  // Round 32's wide halo and 2.1 m foot turned whole covers and gearbox sides brown; the
  // enamel must stay the field, rust the accent on edges, bolts, chips and runs.
  const rim = edge
    .range(0.58, 0.78)
    // The halo round a bolt head or a rib reaches a little way onto the flange face on old parts.
    .max(near.range(0.3, 0.7).times(age.range(0.55, 0.95)))
    .times(age)
    .times(fine.range(0.22, 0.58).remap(0, 1, 0.35, 1));
  // Bolt circles and seams: the crevice round each head fills with oxide and spreads.
  const ring = seep.range(0.42, 0.78).times(age).times(fine.range(0.3, 0.65).remap(0, 1, 0.5, 1));
  // Feet, sole plates and the base frame stand in the splash: rusted through near the plinth.
  const foot = height.range(1.15, 0.82).times(large.remap(0, 1, 0.55, 1)).times(patch.range(0.3, 0.62).remap(0, 1, 0.55, 1));
  const crust = rim.max(ring).max(foot).range(0.38, 0.72);
  // Runs below weeping crevices: noise stretched down the walls, strongest under a seam.
  // Rust bleeds from every seam, bolt circle, rusted rim and chip field: the source is wide, the
  // tracks narrow and long.
  const track = noise([14, 0.18, 14], 5).range(0.34, 0.6).times(wall);
  const source = seep
    .blur(Math.max(2, Math.round(o.density * 0.12)))
    .range(0.02, 0.16)
    .max(chip.blur(Math.max(2, Math.round(o.density * 0.2))).range(0.02, 0.2))
    .max(crust.blur(Math.max(2, Math.round(o.density * 0.25))).range(0.03, 0.22));
  const run = track.times(source).times(age.remap(0, 1, 0.5, 1));
  // A halo of fresh rust right round every bolt circle and seam: the head of each run.
  const bleed = seep.times(bloom.remap(0, 1, 0.5, 1)).range(0.4, 0.72).blend(fine.range(0.4, 0.7), 'multiply', { opacity: 0.6 });

  const dust = up.remap(0, 1, 0, 0.9).blend(large.range(0.45, 1), 'add', { opacity: 0.5 }).blend(splash, 'add', { opacity: 0.25 });
  const film = large.range(0.2, 0.9).blend(patch, 'multiply', { opacity: 0.4 }).blend(splash, 'add', { opacity: 0.3 });
  const grime = cavity
    .range(0.15, 0.7)
    .remap(0, 1, 0, 0.9)
    .blend(seep, 'add', { opacity: 0.55 })
    .blend(up.times(up).times(patch), 'add', { opacity: 0.6 })
    .blend(track, 'add', { opacity: 0.3 })
    .blend(splash, 'add', { opacity: 0.2 })
    // Oil mist and splash settle low: the lower third of every part is a shade dirtier.
    .blend(height.range(2.6, 0.8).times(large.remap(0, 1, 0.45, 1)), 'add', { opacity: 0.45 });
  const wet = up
    .range(0.1, 0.6)
    .times(noise(1.9, 10).range(0.36, 0.56))
    .max(track.remap(0, 1, 0, 0.7))
    // Round 45: wet sheets on the walls a little wider (0.58 -> 0.53 onset).
    .max(wall.times(noise([4, 0.8, 4], 12).range(0.53, 0.66)).remap(0, 1, 0, 0.6));
  // Moss and algae where splash keeps the casing's foot damp: low, in clumps, thickest in crevices.
  const moss = height
    .range(1.7, 0.85)
    .times(patch.range(0.4, 0.62))
    .times(up.max(crevice).max(wall.remap(0, 1, 0, 0.35)))
    .blend(fine.range(0.35, 0.65), 'multiply', { opacity: 0.5 });
  const shade = height.range(3.8, 0.8).times(large.remap(0, 1, 0.5, 1)).remap(0, 1, 0, 0.55).blend(down, 'add', { opacity: 0.25 });
  // Gloss changes over metres (wiped, oiled panels shine, weathered ones chalk) and over
  // centimetres (scuffs, overspray, rubbed patches): old enamel is never one even sheen.
  const gloss = noise(1.1, 15, 3)
    .range(0.3, 0.7)
    .remap(0, 1, 0.6, 1.9)
    .blend(patch.range(0.35, 0.7).remap(0, 1, 0.75, 1.35), 'multiply')
    .blend(fine.range(0.3, 0.7).remap(0, 1, 0.85, 1.2), 'multiply');
  // Chalked enamel: weathered fields go matte and pale, heaviest on the tops and away from wipes.
  const chalk = large.range(0.4, 0.9).times(patch.range(0.3, 0.75).remap(0, 1, 0.4, 1)).max(up.range(0.3, 0.9).times(patch.range(0.4, 0.65)));
  // Grime caked into every cavity, bolt ring and fillet: dark, matte, a little proud.
  const buildup = crevice
    .max(seep.range(0.25, 0.7))
    .max(crease.range(0.2, 0.8).remap(0, 1, 0, 0.7))
    .times(fine.range(0.25, 0.65).remap(0, 1, 0.55, 1));

  const stack = s.stack(o.size);
  for (const [slot, colour] of Object.entries(o.paint)) {
    const here = s.slotMask(m, { size: o.size, slot });
    const tint = (k: number): Rgb => [colour[0] * k, colour[1] * k, colour[2] * k];
    stack
      // Round 45: enamel 0.2 (from 0.4) and the chalk 0.5 (from 0.7): the concept's casings are wet,
      // glossy enamel with sharp highlights; the chalk keeps its paler tone, not a dead matte.
      .layer({ color: tint(0.9), roughness: 0.2, height: 0.5, heightMap: grain.remap(0, 1, 0.9, 1.1), roughnessMap: gloss, mask: here })
      // Enamel fades and chalks unevenly toward grey.
      .layer({ color: [colour[0] * 0.85 + 0.03, colour[1] * 0.85 + 0.03, colour[2] * 0.85 + 0.028], roughness: 0.5, height: 0.5, mask: here.times(chalk), opacity: 0.55 });
  }
  stack
    .layer({ color: FILM, roughness: 0.55, height: 0.5, mask: film, opacity: 0.3 })
    .layer({ color: [0, 0, 0], roughness: 0.5, height: 0.5, mask: shade.times(barHold), opacity: 0.85 })
    .layer({ color: [0.2, 0.19, 0.17], roughness: 0.7, height: 0.5, mask: dust, opacity: 0.1 });
  // Standing water and wash tracks: the enamel under them darkens and turns to glass.
  for (const [slot, colour] of Object.entries(o.paint)) {
    const here = s.slotMask(m, { size: o.size, slot });
    stack.layer({ color: [colour[0] * 0.5, colour[1] * 0.5, colour[2] * 0.5], roughness: 0.08, height: 0.5, mask: here.times(wet), opacity: 0.8 });
  }
  // Rust blooms: a soft brown stain spreading under the coat round every chip field, so loss
  // reads as corrosion pushing through the enamel, not as a decal cut out of it.
  const halo = chip.blur(Math.max(2, Math.round(o.density * 0.12))).range(0.02, 0.4).times(whole).times(bloom.remap(0, 1, 0.6, 1));
  // Corrosion under intact paint: broad mottled brown blooms, heavier toward the wet foot.
  const blister = noise(3.2, 14, 4)
    .range(0.54, 0.74)
    .times(height.range(4.2, 1.0).remap(0, 1, 0.35, 1))
    .times(fine.range(0.3, 0.7).remap(0, 1, 0.45, 1))
    .times(whole);
  return stack
    // Round 42: heavier blooms and halos: the volute's wear read as a clean coat with decal chips.
    .layer({ color: [0.1, 0.048, 0.022], roughness: 0.74, height: 0.5, mask: blister, opacity: 0.42 })
    .layer({ color: BLEED, roughness: 0.72, height: 0.5, mask: halo, opacity: 0.75 })
    // Lifting rim: primer, then the red-oxide first coat, then the steel.
    .layer({ color: PRIMER, roughness: 0.6, height: 0.42, mask: lifting, opacity: 0.45 })
    .layer({ color: OXIDE, roughness: 0.62, height: 0.4, mask: firstCoat, opacity: 0.9 })
    .layer({ color: RUST_BRIGHT, roughness: 0.84, height: 0.2, heightMap: fine.remap(0, 1, 0.5, 1.5), roughnessMap: grain.remap(0, 1, 0.92, 1.08), mask: chip })
    .layer({ color: RUST_DARK, roughness: 0.9, height: 0.16, mask: chip.times(deep.max(fine.range(0.45, 0.75))), opacity: 0.85 })
    // Crusted rims, rings and feet: dark pitted scale with fresh orange coming through.
    .layer({ color: RUST_DARK, roughness: 0.88, height: 0.3, heightMap: fine.remap(0, 1, 0.6, 1.4), mask: crust, opacity: 0.9 })
    .layer({ color: RUST_BRIGHT, roughness: 0.82, height: 0.32, heightMap: grain.remap(0, 1, 0.7, 1.3), mask: crust.times(fine.range(0.35, 0.7)), opacity: 0.95 })
    .layer({ color: ORANGE, roughness: 0.7, height: 0.34, mask: crust.times(patch.range(0.45, 0.7)).times(grain.range(0.3, 0.7)), opacity: 0.8 })
    .layer({ color: STEEL, roughness: 0.4, metallic: 1, height: 0.22, mask: bare.times(crust.invert()) })
    .layer({ color: BLEED, roughness: 0.7, height: 0.46, mask: bleed, opacity: 0.85 })
    // Runs stay wet: dark and glossy, not chalky.
    .layer({ color: RUN, roughness: 0.32, height: 0.5, mask: run, opacity: 1 })
    .layer({ color: ORANGE, roughness: 0.45, height: 0.5, mask: run.times(patch.range(0.4, 0.7)), opacity: 0.75 })
    // Fresh oxide in the middle of a run: orange where it is still coming down.
    .layer({ color: BLEED, roughness: 0.55, height: 0.5, mask: run.times(fine.range(0.38, 0.66)), opacity: 0.8 })
    .layer({ color: GRIME, roughness: 0.62, height: 0.5, mask: grime.times(barHold), opacity: 0.9 })
    .layer({ color: [0.022, 0.017, 0.012], roughness: 0.86, height: 0.53, heightMap: fine.remap(0, 1, 0.8, 1.2), mask: buildup, opacity: 0.85 })
    .layer({ color: MOSS, roughness: 0.75, height: 0.56, heightMap: fine.remap(0, 1, 0.7, 1.3), mask: moss, opacity: 0.9 })
    .layer({ color: MOSS_TIP, roughness: 0.8, height: 0.58, mask: moss.times(grain.range(0.55, 0.8)), opacity: 0.7 })
    // Gripped tops of the rails and wheel rims: the paint is rubbed through to dark steel.
    .layer({ color: [0.11, 0.095, 0.07], roughness: 0.45, metallic: 0.6, height: 0.48, mask: barHold.invert().range(0.3, 0.7).times(up.range(0.7, 0.95)).times(patch.range(0.42, 0.62)), opacity: 0.8 })
    .occlusion(baked.ao, 0.7)
    .textures({ relief: 1.6 });
}

/** Tileable rusted steel for fasteners, shafts and stems (projected, no atlas space). */
export function rustedSteel(s: SurfaceSession, size = 256): SurfaceTextures {
  const tone = s.fbm({ width: size, height: size, scaleX: 24, octaves: 4, seed: 401 });
  const rust = s.fbm({ width: size, height: size, scaleX: 6, octaves: 4, seed: 409 }).blend(tone, 'add', { opacity: 0.25 }).range(0.36, 0.6);
  return s
    .stack(size)
    .layer({ color: [0.11, 0.105, 0.1], roughness: 0.42, metallic: 0.85, height: 0.5, heightMap: tone.remap(0, 1, 0.6, 1.4) })
    .layer({ color: RUST_BRIGHT, roughness: 0.86, height: 0.4, mask: rust })
    .layer({ color: RUST_DARK, roughness: 0.9, height: 0.36, mask: rust.times(tone.range(0.4, 0.8)), opacity: 0.8 })
    .layer({ color: ORANGE, roughness: 0.75, height: 0.42, mask: rust.times(tone.range(0.55, 0.85)), opacity: 0.7 })
    .textures({ relief: 2 });
}
