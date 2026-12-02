// One world, two times of day. Shot 1 ("Approach") is the golden morning; shot 2
// ("Threshold") is the blue hour before sunrise. Everything that differs between them is
// in this table; the scene, the dam lamps and the portal lights read `LIGHTING`.
// Change `ACTIVE_SHOT` (active-shot.ts) to cook the other one: no asset is duplicated.
import { ACTIVE_SHOT } from './active-shot.ts';

export type TimeOfDay = 'morning' | 'dawn';

/** Each shot selects its own time of day; see active-shot.ts. */
export const TIME_OF_DAY: TimeOfDay = ACTIVE_SHOT === 'threshold' ? 'dawn' : 'morning';

export interface Lighting {
  /** `atmosphere`: the analytic sky with volumetric cloud. `painted`: the authored dawn panorama. */
  readonly sky: 'atmosphere' | 'painted';
  /**
   * Screen-space reflections on the camera: wet ground and the lake's single-layer medium
   * both trace the opaque scene.
   */
  readonly reflections: boolean;
  /** Metres a reflection ray may travel: the morning lake needs to reach its far shore. */
  readonly reflectionDistance: number;
  /**
   * Water as a plain glossy Standard surface instead of the lake medium. The dawn was
   * lit this way while the engine could not draw the medium beside reflections; it can
   * now, so this is a look choice and no longer a workaround.
   */
  readonly plainWater: boolean;
  /** The lake mirrors through the camera's planar capture (render `PlanarReflection`). */
  readonly lakePlanar: boolean;
  /** Outgoing direction of the sun, from the sun toward the scene. */
  readonly sunDirection: readonly [number, number, number];
  readonly sunColor: readonly [number, number, number];
  /** Lux: outside the atmosphere for the analytic sky, at the ground for the painted one. */
  readonly sunIntensity: number;
  readonly skylight: number;
  /** Tint on the sky fill: the dawn pushes it toward cold blue against the warm lamps. */
  readonly skylightColor: readonly [number, number, number];
  readonly exposure: number;
  readonly bloom: number;
  readonly fogDensity: number;
  readonly fogHeightFalloff: number;
  readonly fogColor: readonly [number, number, number];
  /** Fog opacity over the sky background, 0 to 1 (render `Fog.skyOpacity`). */
  readonly fogSkyOpacity: number;
  /** Emissive strength of built lamps (dam crest standards, portal fixtures); 0 is off. */
  readonly lamps: number;
  /** Density scale of the spray volume at the foot of the dam; 0 removes it. */
  readonly mist: number;
  /** Metres above the dam toe the spray reaches: still dawn air keeps it in the gorge. */
  readonly mistTop: number;
  /** How wet the dam and its structures are, 0 to 1: dew and spray darken them before sunrise. */
  readonly wet: number;
  /** Scale on the portal's real lights. */
  readonly lampLight: number;
  /** Density scale of the mist bank lying on the lake; 0 removes it. */
  readonly lakeMist: number;
  /** Own light of a mist volume per unit of density: what the sky puts into it. */
  readonly mistGlow: readonly [number, number, number];
  /**
   * Screen-space sun shafts on the camera (render `LightShafts`); undefined is none. Threshold
   * and cap are scene luminance before exposure: the morning sky beside the sun is 1.3 to 1.8.
   */
  readonly shafts?: {
    readonly intensity: number;
    readonly threshold: number;
    readonly maxBrightness: number;
    /** Screen heights from the sun where the shafts reach zero: the far frame stays untouched. */
    readonly falloffRadius: number;
    readonly occlusionDepthRange: number;
    readonly samples: number;
    readonly tint: readonly [number, number, number];
  };
}

/** From the sun toward the scene: the sun stands at `az` from +X toward +Z, `el` above the horizon. */
const sunFrom = (az: number, el: number): readonly [number, number, number] => {
  const a = (az * Math.PI) / 180;
  const e = (el * Math.PI) / 180;
  return [-Math.cos(a) * Math.cos(e), -Math.sin(e), -Math.sin(a) * Math.cos(e)];
};
// Just above the far ridge at the right edge of shot 1 (concept: the sun on the skyline
// behind the right-hand pines), so the ridge and crowns cut the light shafts. At 8 degrees
// it stood in open sky and the shafts were only a veil.
// Round 35: the view of shot 1 turned from 42.6 to 8.95 degrees; the sun turned with it.
const MORNING_SUN = sunFrom(71 - (42.6 - 8.95), 5.4);
const azimuth = (58 * Math.PI) / 180;
const elevation = (7 * Math.PI) / 180;

export const LIGHTINGS: Readonly<Record<TimeOfDay, Lighting>> = Object.freeze({
  morning: {
    sky: 'atmosphere',
    reflections: true,
    reflectionDistance: 900,
    plainWater: false,
    lakePlanar: true,
    // Low over the higher-Z bank, at the right edge of shot 1 behind the rim's conifers: it
    // rakes the dam's downstream face and the station front and backlights the track.
    sunDirection: MORNING_SUN,
    // Cool white outside the atmosphere: at 8 degrees the air already turns it gold, and a
    // warm colour on top tinted the grey gravel and the granite orange.
    sunColor: [0.727, 0.577, 0.296],
    sunIntensity: 26,
    // Sky fill measured against the concept (round 31): at 1.9 every surface out of the low
    // sun sat near black (frame p10 10/255 against 37, conifer canopy p50 7 against 40),
    // and the crowns, whose camera-facing sides all face away from the sun, read as black
    // cut-outs. 4.5 brings the frame's shadows to p10 27 with the sunlit parts unchanged.
    skylight: 8,
    // Round 37: a little cooler (was white), so faces turned from the sun go blue-grey and
    // the ranges step back in cool shade against their warm sunlit faces.
    skylightColor: [1.05, 1.07, 1.03],
    // One step up with the lower sun (0.85 at 8 degrees).
    exposure: 0.95,
    bloom: 0.25,
    // Thin: under the Atmosphere the sun and sky light the fog, and toward the low sun it
    // glows cream. The far range (env/range.ts) takes its blue from the atmosphere instead.
    // Round 37: a valley haze between the far shore's ridges (concept: each ridge paler and
    // bluer than the one before). 0.00003 left the land beyond the lake at full contrast;
    // 0.0003 at the old falloff washed the frame amber toward the low sun. It now halves every
    // 23 m of height, with a cool added light, and leaves the sky nearly untouched.
    // Round 38: 0.00004 (was 0.00012). The lake's planar capture integrates height fog along
    // the mirrored path, under the water, where this falloff makes it about 3.5 times denser,
    // and veiled the reflection brown (engine-designs/OPEN.md). A gentler falloff (0.012) at the
    // same optical depth over the far shore halved that but washed the ranges amber.
    // Round 39: back to round 37's 0.00012. The planar capture now fogs the mirrored path from
    // the mirror (engine cee1437a1e), so the far-shore haze returns without a brown lake.
    fogDensity: 0.00012,
    fogHeightFalloff: 0.03,
    // Added fog light; black lets the sky and sun light it alone (see Fog.color).
    // Round 38: bluer (was [0.025, 0.05, 0.1]) against the gold sun in it.
    fogColor: [0.02, 0.06, 0.15],
    fogSkyOpacity: 0.15,
    lamps: 0,
    mist: 0.55,
    // Only at the foot of the falls: higher layers hazed the whole gorge.
    mistTop: 14,
    wet: 0,
    lampLight: 0.25,
    lakeMist: 0.4,
    mistGlow: [0.3, 0.32, 0.36],
    // Rays from the sun through the right-hand forest and past the ridge. `falloffRadius`
    // bounds them to 0.75 screen heights round the sun, so they can be strong there while
    // the left half of the frame is untouched (round 30 had no bound: a 20/255 amber veil
    // over the whole frame at a third of this strength). Near-white tint: the low sun is
    // already gold through the atmosphere.
    // Round 37: weaker and tighter (was 1.5 / 1.2 / 1.5 / 0.5): the veil washed the sun trees
    // pale where the concept has them dark against the light.
    // Round 42: stronger (1.5, threshold 1.3, reach 0.5): golden rays through the pines (concept).
    shafts: { intensity: 1.5, threshold: 1.3, maxBrightness: 1.0, falloffRadius: 0.5, occlusionDepthRange: 1000, samples: 24, tint: [1, 0.92, 0.8] },
  },
  // Before sunrise. The sun itself is below the horizon beyond the far end of the dam
  // (upstream, lower Z); what stands in for it is the faint rose light of the lit sky
  // above it, so peaks and crests facing that way catch a rim. The portal wall faces away
  // and is lit by the blue sky alone.
  dawn: {
    sky: 'painted',
    reflections: true,
    reflectionDistance: 40,
    plainWater: true,
    lakePlanar: false,
    sunDirection: [
      -Math.cos(azimuth) * Math.cos(elevation),
      -Math.sin(elevation),
      Math.sin(azimuth) * Math.cos(elevation),
    ],
    sunColor: [1, 0.56, 0.52],
    // Enough rose light that the peaks and crests facing the coming sun warm (concept: pink
    // light on the mountains), still far under the lamps on the portal wall that faces away.
    sunIntensity: 2.5,
    // Measured against the concept (round 31): frame p50 45/255 at 1.45 and exposure 1.08
    // against its 67, and the far conifers black; the fill stays, the tint carries the cast.
    // Round 37: 1.6 (was 1.9): the shadows sat lifted in a flat lavender-grey (both reviews).
    // Round 38: back to round 36's 1.9 (round 37's 1.6 read underexposed and too blue).
    skylight: 1.9,
    // Blue dusk, one step off the cold extreme: [0.58, 0.8, 0.9] turned the frame a flat
    // blue wash (round 29); the painted sky already carries the blue. Round 32: cooler than
    // [0.84, 0.87, 0.9], which with the rose fog graded the frame a flat purple; cold blue
    // ambient against the amber lamp pools as in the concept.
    // Round 37: cooler (was [0.74, 0.83, 0.96]) against the one warm lamp.
    // Round 38: back to round 36's tint (round 37's [0.64, 0.77, 1.0] read too blue).
    skylightColor: [0.74, 0.83, 0.96],
    exposure: 1.15,
    bloom: 0.13,
    // Thinner than the first dawn pass: the dam and the river below it read through it.
    // Valley mist that thins with height so the peaks stand clear of it, a little rose in
    // it from the sky over the sunrise (concept: pink peaks over blue-grey valley haze).
    // Denser valley mist: the far conifers stand in it as blue-green shapes, not black cut-outs.
    // Round 34: 0.0024 flattened the left vista (dam, river and rocks) into one pale panel.
    // Round 36: 0.0016 still washed the dam's face to one pale panel at 120 to 200 m; the
    // concept's face reads mid-grey with its piers, its haze is in the valley beyond.
    // Round 39: 0.0006 (was 0.0011). From the new site the vista is 200 to 330 m deep and 20 to
    // 40 m lower than the walkway, where the height fog is twice as dense: at 0.0011 it laid a
    // flat pink veil over the whole valley (frame mean 118 there against the concept's 79).
    fogDensity: 0.0006,
    fogHeightFalloff: 0.028 * Math.LN2,
    // Round 37: less added light and bluer (was [0.16, 0.185, 0.25]): it lifted every shadow.
    // Round 38: back to round 36's [0.16, 0.185, 0.25].
    fogColor: [0.16, 0.185, 0.25],
    fogSkyOpacity: 1,
    lamps: 18,
    // Spray climbing the dam's face in layers (concept: the face recedes into the mist
    // over the gorge); four toe layers, nine volumes with the outlet and river mist.
    // Round 36: 0.24 (was 0.38): the river under the fall reads through it.
    // Round 38: 0.3 (was 0.24): the wing's foot recedes into the spray (concept).
    // Round 39: 0.42 (was 0.3): from 300 m the wing's foot should be lost in spray (concept).
    mist: 0.42,
    // Round 36: to a third of the face (21 m); at 29 m the spray hid its piers and curtains.
    mistTop: 21,
    wet: 1,
    lampLight: 1,
    lakeMist: 0,
    mistGlow: [0.13, 0.165, 0.23],
  },
});

export const LIGHTING: Lighting = LIGHTINGS[TIME_OF_DAY];
