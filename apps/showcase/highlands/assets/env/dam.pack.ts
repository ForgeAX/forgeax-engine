import { createMeshBuilder, createPlaneGeometry } from '@forgeax/engine/geometry';
import { normalFromHeight, textureFrom } from '@forgeax/engine/modeling';
import { AssetGuid, definePack, definePackageId } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import type { Asset, MeshAsset } from '@forgeax/engine/types';
import { ok } from '@forgeax/engine/types';
import { DAM, DAM_ARCH, DAWN_HIGH_EXTENSION, damBend, damBendSlope, MORNING_CHANNEL } from './dam-layout.ts';
import { damFittings } from './dam-models.ts';
import { boilTexture, jetTexture, outletBoil, outletHouse, outletJet } from './dam-outlet.ts';
import { ACTIVE_SHOT } from '../shared/active-shot.ts';
import { LIGHTING, TIME_OF_DAY } from '../shared/time-of-day.ts';
import { type Buffers, box, buffers, face, section, tube } from './mesh-kit.ts';
import { clamp01, fbm2, mix, smoothstep, worley2 } from './noise.ts';

export const DAM_PACKAGE = definePackageId('019fb7ce-4500-7000-8000-000000000000');
const guid = (key: string) => AssetGuid.derive(DAM_PACKAGE, key);
const text = (key: string) => AssetGuid.format(guid(key));
export const damAsset = (key: string) => guid(key);

type Rgb = [number, number, number];
const lerp3 = (a: Rgb, b: Rgb, t: number): Rgb => [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)];
const SIZE = 512;
const P = 8;

/** Spillway: three bays in the middle of the dam, piers between and beside them. */
export const SPILLWAY = Object.freeze({ bays: 3, bayWidth: 12, pierWidth: 3, sillDrop: 4.5 });
const spillHalf = (SPILLWAY.bays * SPILLWAY.bayWidth + (SPILLWAY.bays + 1) * SPILLWAY.pierWidth) / 2;
/**
 * Piers that carry a gate house (dam-models.ts). The house on the lower-Z end pier stands
 * just behind the portal wall's corner in shot 2, where its concept shows only the crest
 * road and its lamps, so the dawn shot cooks without it.
 */
// Round 42: none at dawn: the house and gantry over the far end stood as a dark tower over
// shot 2's vista, which the concept does not have.
const HOUSE_PIERS: readonly number[] = ACTIVE_SHOT === 'threshold' ? [] : [0, SPILLWAY.bays - 1];
/**
 * The gantry stands over the last bay, right of the second gate house in shot 1 (concept:
 * towers at frame x 1085-1190 and 1310-1395, the crane at 1375-1475). Round 35; it used to
 * span the whole spillway between the houses. Pier centres, dam Z.
 */
const pierZ = (i: number) => -spillHalf + i * (SPILLWAY.bayWidth + SPILLWAY.pierWidth) + SPILLWAY.pierWidth / 2;
const GANTRY = Object.freeze({ z: (pierZ(SPILLWAY.bays - 1) + pierZ(SPILLWAY.bays)) / 2, span: pierZ(SPILLWAY.bays) - pierZ(SPILLWAY.bays - 1) });

/** Old mass concrete: lift lines, pores, run-off streaks, lime and moss down the fall line. */
function concreteTextures(): Record<string, Asset> {
  const field = new Float32Array(SIZE * SIZE);
  const frac = (v: number) => v - Math.floor(v);
  const lifts = (u: number) => Math.min(frac(u * 8), 1 - frac(u * 8)) / 8;
  const height = (u: number, v: number) => {
    const lift = smoothstep(0.004, 0.0, lifts(u)) * -0.35;
    const board = smoothstep(0.0012, 0.0, Math.min(frac(u * 64), 1 - frac(u * 64)) / 64) * -0.12;
    const pores = smoothstep(0.1, 0.0, worley2(u * 48, v * 48, 11, 48).d) * -0.5;
    const spall = smoothstep(0.62, 0.69, fbm2(u * P * 0.5, v * P * 0.5, 5, 15, P * 0.5) * 0.5 + 0.5) * -0.35;
    const body = fbm2(u * P * 2, v * P * 2, 5, 13, P * 2) * 0.5 + 0.5;
    return clamp01(0.62 + lift + board + pores * 0.4 + spall + (body - 0.5) * 0.5);
  };
  // Written transposed: the recipe's first argument is the fall line, and a triplanar side
  // face has the vertical on its second texture axis.
  for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) field[y * SIZE + x] = height(y / SIZE, x / SIZE);
  const at = (x: number, y: number) => field[y * SIZE + x] ?? 0;
  return {
    'texture/concrete/albedo': textureFrom(
      SIZE,
      SIZE,
      (x, y) => {
        const u = y / SIZE;
        const v = x / SIZE;
        const stain = fbm2(u * P * 0.5, v * P * 0.5, 4, 17, P * 0.5) * 0.5 + 0.5;
        // Slow along the fall line, quick across it: streaks run down the face.
        const sheet = fbm2(u * P * 0.125, v * P, 4, 19, P) * 0.5 + 0.5;
        const fine = fbm2(u * P * 0.5, v * P * 8, 3, 29, P * 8) * 0.5 + 0.5;
        const run = smoothstep(0.48, 0.66, sheet * 0.72 + fine * 0.28);
        const under = smoothstep(0.05, 0.0, lifts(u) * 8 + (1 - frac(u * 8) > 0.5 ? 0 : 1));
        const lime = smoothstep(0.6, 0.72, fbm2(u * P * 0.25, v * P * 8, 3, 23, P * 8) * 0.5 + 0.5) * smoothstep(0.5, 0.0, frac(u * 8)) * (1 - run);
        // Moss in patches under the lift lines only: along every run it printed as one green
        // stripe per 16 m tile, a regular row down the face (round 33 reviews).
        const moss = smoothstep(0.58, 0.7, fbm2(u * P * 0.5, v * P * 0.5, 4, 21, P * 0.5) * 0.5 + 0.5) * under * 0.5;
        let c = lerp3([0.1, 0.1, 0.097], [0.27, 0.265, 0.25], stain);
        c = lerp3(c, [0.035, 0.035, 0.034], run * 0.8);
        c = lerp3(c, [0.46, 0.46, 0.43], lime * 0.6);
        c = lerp3(c, [0.04, 0.058, 0.02], moss * 0.75);
        const k = 0.65 + 0.45 * at(x, y);
        return [c[0] * k, c[1] * k, c[2] * k, 1];
      },
      { colorSpace: 'srgb' },
    ).unwrap(),
    'texture/concrete/normal': normalFromHeight(SIZE, SIZE, at, 2.2).unwrap(),
    // The chute water is its own map (spillTexture), laid once over all three bays.
    // Ripples for the plain water used with screen-space reflections.
    'texture/ripple/normal': normalFromHeight(SIZE, SIZE, (x, y) => fbm2((x / SIZE) * P, (y / SIZE) * P * 2, 4, 51, P) * 0.5 + 0.5, 3).unwrap(),
    // The river below the toe in rapids, tiled in world space: white water torn into streaks
    // along the flow over dark green-grey water, with aerated grey between (concept: white
    // rapids among dark rocks, not a dark plane). Streaks run along the first axis.
    'texture/river': textureFrom(
      SIZE,
      SIZE,
      (x, y) => {
        const u = x / SIZE;
        const v = y / SIZE;
        const warp = fbm2(u * 3, v * 3, 3, 71, 3) * 0.35;
        // Round 38: long thin streaks along the flow over dark water, a third of it white
        // (was mostly white: from both shots the river read as a flat white plane, as snow).
        const streak = fbm2(u * 2 + warp, v * 24 + warp * 6, 4, 73, 2) * 0.5 + 0.5;
        const clump = fbm2(u * 6, v * 6, 4, 75, 6) * 0.5 + 0.5;
        const tear = fbm2(u * 8, v * 64, 3, 77, 8) * 0.5 + 0.5;
        const body = streak * 0.5 + clump * 0.3 + tear * 0.2;
        const white = smoothstep(0.53, 0.66, body);
        const air = smoothstep(0.4, 0.56, body);
        const r = mix(mix(0.018, 0.1, air), 0.72, white);
        const g = mix(mix(0.034, 0.13, air), 0.75, white);
        const b = mix(mix(0.04, 0.145, air), 0.78, white);
        return [r, g, b, 1];
      },
      { colorSpace: 'srgb' },
    ).unwrap(),
    // Round 40, dawn: shot 2 looks down on the river from 20 m and reads the streak map as a
    // motion-blurred plane (both round 39 reviews). Its concept river is white water: churned
    // white patches, a lace of foam over dark troughs between them, short torn streaks.
    ...(TIME_OF_DAY === 'dawn'
      ? {
          'texture/river-dawn': textureFrom(
            SIZE,
            SIZE,
            (x, y) => {
              const u = x / SIZE;
              const v = y / SIZE;
              // Round 41: laid over 36 m (was 22 m) with every feature 1.6 times finer, so the
              // patches keep their size and the reach toward the eye shows no repeat; churned
              // white over more of it (0.5 to 0.66 before; concept: white rapids).
              const warp = fbm2(u * 6, v * 6, 3, 81, 6) * 0.06;
              const patch = fbm2(u * 8 + warp * 6, v * 6, 4, 83, 8) * 0.5 + 0.5;
              const cells = worley2((u + warp) * 22, (v - warp) * 16, 85, 22);
              const lace = smoothstep(0.05, 0.0, cells.edge) * smoothstep(0.4, 0.66, fbm2(u * 14, v * 14, 3, 87, 14) * 0.5 + 0.5);
              const torn = fbm2(u * 10, v * 64, 3, 89, 10) * 0.5 + 0.5;
              // Round 43: more churned white (0.45 to 0.61 before): rapids, not dark water with whitecaps.
              // Round 45: whiter churn in torn patches over darker water (0.36 to 0.52 before: a pale
              // grey sheet once the rocks were gone; concept: white rapids over dark blue-grey water).
              const churn = smoothstep(0.44, 0.54, patch * 0.6 + torn * 0.4);
              const white = Math.max(churn, lace * 0.85);
              const air = smoothstep(0.38, 0.55, patch);
              const r = mix(mix(0.014, 0.075, air), 0.74, white);
              const g = mix(mix(0.026, 0.1, air), 0.77, white);
              const b = mix(mix(0.032, 0.115, air), 0.8, white);
              return [r, g, b, 1];
            },
            { colorSpace: 'srgb' },
          ).unwrap(),
        }
      : {}),
    // Foam below the spillway: a broken white mat. Alpha is coverage.
    'texture/foam': textureFrom(
      SIZE,
      SIZE,
      (x, y) => {
        const u = x / SIZE;
        const v = y / SIZE;
        const a = fbm2(u * P, v * P, 5, 61, P) * 0.5 + 0.5;
        const cells = worley2(u * P * 3, v * P * 3, 63, P * 3);
        // Round 38: torn into streaks along the flow (v), cut out rather than hashed: the
        // hashed soft coverage printed as a speckled grey sheet under the falls in shot 1.
        const streak = fbm2(u * 24, v * 3, 4, 65, 3) * 0.5 + 0.5;
        // Dense under the falls (v = 0), breaking up downstream (v = 1).
        // Round 43: denser and further downstream (+0.1, slower fade): white water churning out of
        // the basin into the gorge (concept), where it read as a flat still pool.
        // Round 44: foam lines drawn out along the flow (the isotropic mottle printed white
        // blotches on a flat grey basin in shot 1): long narrow lanes, a few metres apart, that
        // merge into a churned mat only under the falls.
        const lane = fbm2(u * 40 + a * 1.5, v * 2.5, 3, 66, 40) * 0.5 + 0.5;
        const lines = smoothstep(0.08, 0.0, Math.abs(lane - 0.5)) * smoothstep(0.35, 0.6, streak);
        const cover = Math.max(a * 0.3 + streak * 0.35 + (1 - cells.d) * 0.1 + (0.3 - v) * 0.9, lines * (1.1 - 0.5 * v) - 0.1);
        const t = smoothstep(0.52, 0.72, cover);
        return [mix(0.4, 0.8, t), mix(0.43, 0.82, t), mix(0.45, 0.83, t), smoothstep(0.49, 0.51, cover)];
      },
      { colorSpace: 'srgb' },
    ).unwrap(),
  };
}

/** Texels of the chute map across one bay and down the whole chute. */
const SPILL_MAP = Object.freeze({ across: 128, down: 768 });

/**
 * The veil of water on the three chutes, one map over all of them: `u` runs across the bays
 * (a third each), `v` down the fall from the sill to the toe. A thin glassy sheet over the
 * sill that the face tears into streaks, whiter and denser toward the foot; its edges fray
 * against the training walls. Alpha is coverage at the frayed edges and the foot.
 */
function spillTexture(): Asset {
  const width = SPILL_MAP.across * SPILLWAY.bays;
  return textureFrom(
    width,
    SPILL_MAP.down,
    (x, y) => {
      const bay = Math.floor((x * SPILLWAY.bays) / width);
      const lu = (x + 0.5) / SPILL_MAP.across - bay;
      const v = (y + 0.5) / SPILL_MAP.down;
      // Metres across the bay and down the chute.
      const zm = lu * SPILLWAY.bayWidth;
      const ym = v * 44;
      const seed = 41 + bay * 7;
      // Streaks: long down the fall, a hand to a metre across; a slow band per bay so no
      // two chutes carry the same pattern.
      const broad = fbm2(zm / 1.3, ym / 16, 3, seed) * 0.5 + 0.5;
      const mid = fbm2(zm / 0.42, ym / 5.5, 3, seed + 1) * 0.5 + 0.5;
      const fine = fbm2(zm / 0.12, ym / 1.6, 2, seed + 2) * 0.5 + 0.5;
      const streak = broad * 0.45 + mid * 0.35 + fine * 0.2;
      // Over the sill the sheet is glassy for a few metres only; then it is aerated white
      // water: churned grey-white with darker torn lanes, a matt froth rather than a glossy
      // sheet (round 31: "glossy plastic sheets"). Clots of foam ride on it.
      const breaks = smoothstep(0.02, 0.3, v);
      const clot = smoothstep(0.55, 0.75, fbm2(zm / 0.7, ym / 1.4, 3, seed + 3) * 0.5 + 0.5);
      // Round 36: thin curtains, not white sheets (both round 35 reviews): white water in
      // streaks over a film through which the stained face shows dark; denser to the foot.
      // Round 43: more of the face white and aerated (0.6 to 0.74 before: three thin strips).
      // Round 44: a thin overflow, not three white ribbons (both round 43 reviews: the brightest
      // thing in frame). White only in narrow torn streaks, a grey aerated film elsewhere, and
      // gaps through which the stained face shows (see `film` below).
      const white = clamp01(smoothstep(0.6 - 0.08 * breaks, 0.75 - 0.06 * breaks, streak) * (0.3 + 0.5 * breaks) + clot * breaks * 0.18);
      const stain = fbm2(zm / 3.1, ym / 9, 3, seed + 7) * 0.5 + 0.5;
      let c: Rgb = lerp3([0.09, 0.1, 0.105], lerp3([0.05, 0.053, 0.052], [0.1, 0.095, 0.082], stain), breaks);
      c = lerp3(c, [0.035, 0.04, 0.04], (1 - mid) * 0.5 * breaks);
      c = lerp3(c, [0.24, 0.25, 0.255], smoothstep(0.42, 0.6, streak) * 0.6);
      c = lerp3(c, [0.48, 0.5, 0.51], white);
      c = lerp3(c, [0.36, 0.38, 0.4], smoothstep(0.8, 1, v) * 0.45);
      // Coverage is read stochastically, but partial coverage still leaves a fixed fine grain
      // under TSR here (docs/feedback.md), so the body stays whole and only the frayed edges
      // and the foot are partial: soft edges without a screen-door sheet.
      let cover = 1;
      // Edges fray against the training walls: a ragged margin, wider toward the foot.
      const edge = Math.min(lu, 1 - lu) * SPILLWAY.bayWidth;
      const jag = (fbm2(ym / 0.9, lu * 20 + bay * 3, 3, seed + 5) * 0.5 + 0.5) * (0.6 + 1.6 * v);
      // Round 43: a narrower fray (jag x0.5): the sheet fills its bay to the training walls.
      cover *= smoothstep(0.04, 0.06 + jag * 0.5, edge);
      // The last metres dissolve into the spray at the foot.
      cover *= 1 - smoothstep(0.86, 1, v) * (0.6 + 0.4 * fine);
      // Coverage for a cutoff at 0.5: the chute sheet (vertex alpha 1) is whole inside its
      // frayed edges; the aerated outer sheet (vertex alpha 0.6) keeps the whitest streaks only.
      // Round 44: the film is torn into lanes over the face (a sheet whole inside its edges read
      // as an opaque ribbon): where neither film nor white water runs, the face shows.
      const film = smoothstep(0.4, 0.5, streak * 0.75 + fine * 0.25 + 0.06 * (1 - breaks));
      return [c[0], c[1], c[2], clamp01(cover) * (0.3 + 0.7 * Math.max(film, white))];
    },
    { colorSpace: 'srgb' },
  ).unwrap();
}

function meshOf(parts: readonly (readonly [Buffers, string])[]): MeshAsset {
  const mesh = createMeshBuilder({
    materialSlots: parts.map(([, material]) => ({ slotName: material })),
    sections: parts.map(([b], i) => section(b, i)),
  })
    .build()
    .unwrap();
  return {
    ...mesh,
    materialSlots: parts.map(([, material]) => ({
      slotName: material,
      sourceKey: `highlands:dam:${material}`,
      defaultMaterial: guid(material),
    })),
  };
}

interface DamGeom {
  readonly half: number;
  readonly high: number;
  readonly low: number;
  readonly top: number;
  readonly toe: number;
  readonly up: number;
  readonly down: number;
  readonly toeX: number;
  readonly out: [number, number, number];
}

interface DamBuffers {
  readonly concrete: Buffers;
  readonly steel: Buffers;
  readonly water: Buffers;
  readonly lamp: Buffers;
  readonly shade: Buffers;
  readonly curtain: Buffers;
  readonly gate: Buffers;
}

/** One slab of the gravity section between z0 and z1 with its crest at `crest`. */
function addDamSlab(concrete: Buffers, g: DamGeom, z0: number, z1: number, crest: number): void {
  const faceTop = g.down - (g.top - crest) * DAM.batter;
  // Each face states which way it looks; the blockout wound these by hand and the
  // downstream face came out facing into the dam, so it was lit from upstream.
  // In strips a few metres long: the plan bend (`bend`) moves vertices only.
  const n = Math.max(1, Math.ceil((z1 - z0) / 3));
  for (let k = 0; k < n; k++) {
    const a = z0 + ((z1 - z0) * k) / n;
    const b = z0 + ((z1 - z0) * (k + 1)) / n;
    face(concrete, [[faceTop, crest, b], [g.toeX, g.toe, b], [g.toeX, g.toe, a], [faceTop, crest, a]], g.out);
    face(concrete, [[g.up, crest, a], [g.up, g.toe, a], [g.up, g.toe, b], [g.up, crest, b]], [1, 0, 0]);
    face(concrete, [[g.up, crest, b], [faceTop, crest, b], [faceTop, crest, a], [g.up, crest, a]], [0, 1, 0]);
  }
  face(concrete, [[g.up, crest, z1], [g.up, g.toe, z1], [g.toeX, g.toe, z1], [faceTop, crest, z1]], [0, 0, 1]);
  face(concrete, [[faceTop, crest, z0], [g.toeX, g.toe, z0], [g.up, g.toe, z0], [g.up, crest, z0]], [0, 0, -1]);
}

/** One veil layer on a spillway chute (spillTexture). */
function addSpillwayChuteSheet(
  water: Buffers, g: DamGeom, sill: number, faceTop: number, b0: number, b1: number, bay: number, lift: number, from: number, alpha: number,
): void {
  const across = 10;
  const downN = 36;
  const base = water.position.length / 3;
  const n0 = Math.hypot(1, DAM.batter);
  for (let r = 0; r <= downN; r++) {
    const t = from + ((1 - from) * r) / downN;
    for (let c = 0; c <= across; c++) {
      const lu = c / across;
      const z = b0 + (b1 - b0) * lu;
      const swell = lift * (1 + 0.6 * Math.sin(lu * 17.0 + bay * 2.1 + t * 3) * Math.sin(lu * 5.3 + bay)) * (0.6 + 0.8 * t);
      const x = faceTop + (g.toeX - 0.2 - faceTop) * t - swell / n0;
      const y = sill + (g.toe - sill) * t + (swell * DAM.batter) / n0;
      water.position.push(x, y, z);
      const tilt = 0.25 * Math.cos(lu * 23 + bay * 1.7) * Math.cos(lu * 7.1 + t * 5);
      const nx = -1 / n0;
      const ny = DAM.batter / n0;
      const l = Math.hypot(nx, ny, tilt);
      water.normal.push(nx / l, ny / l, tilt / l);
      water.uv.push((bay + lu) / SPILLWAY.bays, t);
      water.color.push(1, 1, 1, alpha);
    }
  }
  for (let r = 0; r < downN; r++)
    for (let c = 0; c < across; c++) {
      const a = base + r * (across + 1) + c;
      const b = a + across + 1;
      // Front faces look out of the dam (-X, up the batter).
      water.indices.push(a, b, a + 1, a + 1, b, b + 1);
    }
}

/** Spillway piers, bays, road decks, gates and chute water sheets. */
function addSpillway(b: DamBuffers, g: DamGeom): void {
  const sill = g.top - SPILLWAY.sillDrop;
  for (let i = 0; i <= SPILLWAY.bays; i++) {
    const z = -spillHalf + i * (SPILLWAY.bayWidth + SPILLWAY.pierWidth);
    // Pier: full section up to the crest, a nose down the chute and a gate house on top.
    addDamSlab(b.concrete, g, z, z + SPILLWAY.pierWidth, g.top);
    const mid = z + SPILLWAY.pierWidth / 2;
    // The pier runs on down the face as a training wall, so each chute is a channel.
    const proud = 2.2;
    const z0 = z - 0.15;
    const z1 = z + SPILLWAY.pierWidth + 0.15;
    const pierTop = g.top - 2.5;
    const px = g.down - (g.top - pierTop) * DAM.batter;
    face(b.concrete, [[px - proud, pierTop, z1], [g.toeX - proud, g.toe, z1], [g.toeX - proud, g.toe, z0], [px - proud, pierTop, z0]], g.out);
    face(b.concrete, [[px - proud, pierTop, z0], [g.toeX - proud, g.toe, z0], [g.toeX, g.toe, z0], [px, pierTop, z0]], [0, 0, -1]);
    face(b.concrete, [[px - proud, pierTop, z1], [g.toeX - proud, g.toe, z1], [g.toeX, g.toe, z1], [px, pierTop, z1]], [0, 0, 1]);
    face(b.concrete, [[px - proud, pierTop, z0], [px, pierTop, z0], [px, pierTop, z1], [px - proud, pierTop, z1]], [0, 1, 0]);
    // A rounded nose under the deck.
    box(b.concrete, [g.down - 2.2, g.top - 2.2, mid], [4.4, 4.4, SPILLWAY.pierWidth * 0.9]);
    if (i === 0 || i === SPILLWAY.bays) {
      // The gate house on this pier is a modelling session (dam-models.ts, mesh/dam-fittings).
    } else {
      box(b.concrete, [0, g.top + 1.6, mid], [DAM.crestWidth, 3.2, SPILLWAY.pierWidth]);
    }
    if (i === SPILLWAY.bays) break;
    const b0 = z + SPILLWAY.pierWidth;
    const b1 = b0 + SPILLWAY.bayWidth;
    addDamSlab(b.concrete, g, b0, b1, sill);
    // Road deck over the bay, the gate leaf under it, and the sheet of water on the chute.
    box(b.concrete, [0, g.top - 0.4, (b0 + b1) / 2], [DAM.crestWidth, 0.8, SPILLWAY.bayWidth]);
    box(b.steel, [g.up - 1.2, sill + 1.7, (b0 + b1) / 2], [0.4, 3.4, SPILLWAY.bayWidth]);
    const faceTop = g.down - (g.top - sill) * DAM.batter;
    // The veil on the chute (spillTexture): a grid that follows the face, standing a little
    // off it and swelling where the streaks run thick, its normals rippled across the bay
    // so the raking light picks the streaks out.
    const bay = i;
    addSpillwayChuteSheet(b.water, g, sill, faceTop, b0, b1, bay, 0.12, 0, 1);
    // Round 34 ("planar sheets"): an aerated outer layer standing off the chute, only its
    // densest clots kept (vertex alpha), so the water has thickness and a broken surface.
    addSpillwayChuteSheet(b.water, g, sill, faceTop, b0, b1, bay, 0.75, 0.06, 0.6);
    face(b.water, [[g.up - 1, sill + 0.12, b1], [faceTop, sill + 0.12, b1], [faceTop, sill + 0.12, b0], [g.up - 1, sill + 0.12, b0]], [0, 1, 0], () => [(bay + 0.5) / SPILLWAY.bays, 0.002]);
    // The dark slot under the road deck where the gate hangs.
    box(b.shade, [g.down + 0.6, (sill + g.top - 0.8) / 2, (b0 + b1) / 2], [0.3, g.top - 0.8 - sill, SPILLWAY.bayWidth]);
    // Round 45, morning: a rust-red gate leaf in the slot under the deck (concept: rusty gates
    // in the recesses between the piers; the slot read as a black hole). Plated, with
    // stiffener ribs across it and a dark gap over it under the deck.
    if (!SHOT2_WING) {
      const g0 = sill + 0.4;
      const g1 = g.top - 2.0;
      const zc = (b0 + b1) / 2;
      box(b.gate, [g.down + 0.38, (g0 + g1) / 2, zc], [0.12, g1 - g0, SPILLWAY.bayWidth - 0.5]);
      for (let r = 0; r < 4; r++) box(b.gate, [g.down + 0.26, g0 + 0.5 + ((g1 - g0 - 1) * r) / 3, zc], [0.2, 0.22, SPILLWAY.bayWidth - 0.7]);
      for (const s of [-1, 1]) box(b.gate, [g.down + 0.26, (g0 + g1) / 2, zc + s * (SPILLWAY.bayWidth / 2 - 0.5)], [0.2, g1 - g0, 0.25]);
    }
  }
}

/** Pilasters, pier heads, buttress ribs and contraction joints on the lower-Z wing. */
function addLowerWingPiers(concrete: Buffers, shade: Buffers, g: DamGeom, wingPiers: readonly number[], wingPier: number): void {
  const fx = (y: number) => g.down - Math.max(0, g.top - y) * DAM.batter;
  for (const z of wingPiers) {
    // Pilaster: 0.6 m proud for the top 4 m, tapering into the face on a corbel.
    const yA = g.top + 0.2;
    const yB = g.top - 3.2;
    const yC = g.top - 5.2;
    const out = (y: number) => (y >= yB ? 0.6 : 0.6 * (y - yC) / (yB - yC));
    const z0 = z - wingPier / 2;
    const z1 = z + wingPier / 2;
    const rows = SHOT2_WING ? [] : [yA, yB, yC];
    for (let r = 0; r + 1 < rows.length; r++) {
      const ya = rows[r] as number;
      const yb = rows[r + 1] as number;
      face(concrete, [[fx(ya) - out(ya), ya, z1], [fx(yb) - out(yb), yb, z1], [fx(yb) - out(yb), yb, z0], [fx(ya) - out(ya), ya, z0]], g.out);
      face(concrete, [[fx(ya) - out(ya), ya, z0], [fx(yb) - out(yb), yb, z0], [fx(yb), yb, z0], [fx(ya), ya, z0]], [0, 0, -1]);
      face(concrete, [[fx(ya) - out(ya), ya, z1], [fx(yb) - out(yb), yb, z1], [fx(yb), yb, z1], [fx(ya), ya, z1]], [0, 0, 1]);
    }
    if (!SHOT2_WING) face(concrete, [[fx(yA) - 0.6, yA, z0], [fx(yA), yA, z0], [fx(yA), yA, z1], [fx(yA) - 0.6, yA, z1]], [0, 1, 0]);
    // Shot 2 (round 36): a pier head stands out under the crest road (concept: a row of
    // piers with dark gate bays between them under a lit road), and below it a low rib
    // divides the water curtains down the face.
    if (SHOT2_WING) {
      wingPierHead(concrete, z0, z1, g.top, g.toe);
      continue;
    }
    // Shot 1 (round 35): the pilaster runs on down the face to the toe as a buttress rib,
    // so the wing reads with the concept's rhythm of buttresses at the new, near face-on
    // angle; its sunlit flank picks each one out. Shot 2's dawn cook keeps the plain face
    // (round 34: full-height piers read there as a row of identical wedges).
    if (ACTIVE_SHOT !== 'threshold') {
      const ribOut = 0.6;
      const ry = [yB, g.toe];
      face(concrete, [[fx(ry[0]) - ribOut, ry[0], z1], [fx(ry[1]) - ribOut, ry[1], z1], [fx(ry[1]) - ribOut, ry[1], z0], [fx(ry[0]) - ribOut, ry[0], z0]], g.out);
      face(concrete, [[fx(ry[0]) - ribOut, ry[0], z0], [fx(ry[1]) - ribOut, ry[1], z0], [fx(ry[1]), ry[1], z0], [fx(ry[0]), ry[0], z0]], [0, 0, -1]);
      face(concrete, [[fx(ry[0]) - ribOut, ry[0], z1], [fx(ry[1]) - ribOut, ry[1], z1], [fx(ry[1]), ry[1], z1], [fx(ry[0]), ry[0], z1]], [0, 0, 1]);
    }
    // The contraction joint: a dark hairline groove down the face.
    const jy0 = yC - 0.5;
    face(shade, [[fx(jy0) - 0.03, jy0, z + 0.06], [fx(g.toe) - 0.03, g.toe, z + 0.06], [fx(g.toe) - 0.03, g.toe, z - 0.06], [fx(jy0) - 0.03, jy0, z - 0.06]], g.out);
  }
}

/** Sluice slot and discharging water sheet on a running lower-Z wing bay. */
function addLowerWingSluiceSheet(water: Buffers, shade: Buffers, g: DamGeom, b0: number, b1: number, k: number): void {
  const slotY = g.top - 2.4;
  const slotX = g.down - (g.top - slotY) * DAM.batter;
  const inset = 0.9;
  box(shade, [slotX - 0.05, slotY + 0.45, (b0 + b1) / 2], [0.25, 0.9, b1 - b0 - inset * 2]);
  const across = 8;
  const downN = 30;
  const base = water.position.length / 3;
  const n0 = Math.hypot(1, DAM.batter);
  const bay = k % SPILLWAY.bays;
  for (let r = 0; r <= downN; r++) {
    const t = r / downN;
    const y = slotY + (g.toe - slotY) * t;
    for (let c = 0; c <= across; c++) {
      const lu = c / across;
      // The sheet spreads a little as it falls.
      const spread = inset * (1 - 0.6 * t);
      const z = b0 + spread + (b1 - b0 - spread * 2) * lu;
      const swell = 0.1 * (1 + 0.6 * Math.sin(lu * 15 + k * 2.3 + t * 3)) * (0.6 + 0.8 * t);
      // Over each step the sheet rides out on the ledge and falls back to the face.
      const x = g.down - (g.top - y) * DAM.batter - swell / n0 - 0.04 - wingStepOut(y, g.top, g.toe);
      water.position.push(x, y + (swell * DAM.batter) / n0, z);
      const tilt = 0.25 * Math.cos(lu * 21 + k * 1.3) * Math.cos(lu * 6.7 + t * 5);
      const nx = -1 / n0;
      const ny = DAM.batter / n0;
      const l = Math.hypot(nx, ny, tilt);
      water.normal.push(nx / l, ny / l, tilt / l);
      water.uv.push((bay + lu) / SPILLWAY.bays, t);
      water.color.push(1, 1, 1, 1);
    }
  }
  for (let r = 0; r < downN; r++)
    for (let c = 0; c < across; c++) {
      const a = base + r * (across + 1) + c;
      const b = a + across + 1;
      water.indices.push(a, b, a + 1, a + 1, b, b + 1);
    }
}

/** Lower-Z wing bays: gate bays for shot 2, or stepped sills and sluices for shot 1. */
function addLowerWingBays(b: DamBuffers, g: DamGeom, wingPiers: readonly number[], wingPier: number): void {
  const wingEdges = [-spillHalf, ...wingPiers, g.low];
  for (let k = 0; k + 1 < wingEdges.length; k++) {
    const b1 = (wingEdges[k] as number) - (k === 0 ? 0 : wingPier / 2);
    const b0 = (wingEdges[k + 1] as number) + (k + 1 === wingEdges.length - 1 ? 0 : wingPier / 2);
    if (b1 - b0 < 4) continue;
    if (SHOT2_WING) {
      wingGateBay(b.concrete, b.shade, b.curtain, b0, b1, k, g.top, g.toe);
      continue;
    }
    // A stepped sill band across each bay a third of the way down: the face reads as
    // stepped bays, not one slab.
    for (const [t0, t1] of WING_STEPS) {
      const y0 = g.top - (g.top - g.toe) * t0;
      const y1 = g.top - (g.top - g.toe) * t1;
      const x0 = g.down - (g.top - y0) * DAM.batter;
      const x1 = g.down - (g.top - y1) * DAM.batter;
      const step = WING_STEP_OUT;
      face(b.concrete, [[x0, y0, b1 - 0.05], [x0 - step, y0, b1 - 0.05], [x0 - step, y0, b0 + 0.05], [x0, y0, b0 + 0.05]], [0, 1, 0]);
      face(b.concrete, [[x0 - step, y0, b1 - 0.05], [x1 - step * 0.2, y1, b1 - 0.05], [x1 - step * 0.2, y1, b0 + 0.05], [x0 - step, y0, b0 + 0.05]], [-1, 0, 0]);
    }
    if (LIGHTING.wet <= 0) continue;
    // Round 34: a sheet in every bay read from shot 2 as a row of identical diagonal stripes.
    // Only some sluices run, at their own widths; the others leave the face wet and dark.
    if (!WING_SLUICES_RUNNING.includes(k)) continue;
    addLowerWingSluiceSheet(b.water, b.shade, g, b0, b1, k);
  }
}

/** Higher-Z wing pier heads and gate bays for shot 2. */
function addHigherWingBays(b: DamBuffers, g: DamGeom, wingBay: number, wingPier: number): void {
  // Round 40, shot 2: the higher-Z section between the spillway and the portal wall's corner
  // was one plain 32 m face, which read from 240 m as a blurry green-grey slab (both round 39
  // reviews: "a rendering error"). The concept carries the pier bays on to the wall: the same
  // pier heads and gate bays as the lower-Z wing.
  if (!SHOT2_WING) return;
  const highPiers: number[] = [];
  for (let z = spillHalf + wingBay; z < g.high - 4; z += wingBay) highPiers.push(z);
  for (const z of highPiers) wingPierHead(b.concrete, z - wingPier / 2, z + wingPier / 2, g.top, g.toe);
  const edges = [spillHalf, ...highPiers, g.high];
  for (let k = 0; k + 1 < edges.length; k++) {
    const b0 = (edges[k] as number) + (k === 0 ? 0 : wingPier / 2);
    const b1 = (edges[k + 1] as number) - (k + 1 === edges.length - 1 ? 0 : wingPier / 2);
    if (b1 - b0 >= 4) wingGateBay(b.concrete, b.shade, b.curtain, b0, b1, k + 7, g.top, g.toe);
  }
}

/** Crest parapets and walkway railings along both edges. */
function addCrestParapetsAndRailings(concrete: Buffers, steel: Buffers, g: DamGeom): void {
  for (const x of [g.up - 0.2, g.down + 0.2]) {
    for (const [z0, z1] of [[g.low, -spillHalf], [spillHalf, g.high]] as const) {
      const n = Math.ceil((z1 - z0) / 3);
      for (let k = 0; k < n; k++) box(concrete, [x, g.top + 0.55, z0 + ((z1 - z0) * (k + 0.5)) / n], [0.4, 1.1, (z1 - z0) / n + 0.01]);
    }
    for (let z = -spillHalf; z < spillHalf; z += 2.2) tube(steel, [x, g.top, z], [x, g.top + 1.1, z], 0.04, 0.04, 6);
    // The crest walkway's railing over the wings (concept: a rusted rail on posts along the
    // whole crest), on top of the parapet on the downstream edge.
    if (x < 0)
      for (const [z0, z1] of [[g.low, -spillHalf], [spillHalf, g.high]] as const) {
        const n = Math.ceil((z1 - z0) / 2.4);
        for (let k = 0; k <= n; k++) {
          const z = z0 + ((z1 - z0) * k) / n;
          tube(steel, [x, g.top + 1.1, z], [x, g.top + 2.15, z], 0.045, 0.045, 6);
          if (k < n) for (const y of [g.top + 1.6, g.top + 2.1]) tube(steel, [x, y, z], [x, y, z0 + ((z1 - z0) * (k + 1)) / n], 0.035, 0.035, 6);
        }
      }
    for (const y of [g.top + 0.6, g.top + 1.1]) for (let z = -spillHalf; z < spillHalf - 0.1; z += 4.4) tube(steel, [x, y, z], [x, y, Math.min(spillHalf, z + 4.4)], 0.04, 0.04, 6);
  }
}

/** Lamp standards along the crest wings and on every spillway pier. */
function addLampStandards(steel: Buffers, lamp: Buffers, g: DamGeom): void {
  for (let z = -g.half + 9 - 19 * 2; z < g.high; z += 19) {
    if (Math.abs(z) < spillHalf + 1) continue;
    // Round 40, shot 2: the concept's standards stand 35 to 65 px over the crest from 240 to
    // 430 m (about 8 m) with bright heads; at 5.2 m they were 17 to 21 px specks.
    const [ph, pr, hd] = SHOT2_WING ? ([8.5, 0.13, [1.1, 0.34, 0.6]] as const) : ([5.2, 0.07, [0.6, 0.16, 0.3]] as const);
    tube(steel, [g.down + 0.5, g.top, z], [g.down + 0.5, g.top + ph, z], pr, pr * 0.7, 8);
    tube(steel, [g.down + 0.5, g.top + ph, z], [g.down + 1.5, g.top + ph + 0.2, z], pr * 0.6, pr * 0.6, 6);
    box(lamp, [g.down + 1.6, g.top + ph + 0.1, z], [hd[0], hd[1], hd[2]]);
  }
  // A lamp standard on every pier as well: the crest reads as a lit road at dawn.
  for (let i = 0; i <= SPILLWAY.bays; i++) {
    const z = -spillHalf + i * (SPILLWAY.bayWidth + SPILLWAY.pierWidth) + SPILLWAY.pierWidth / 2;
    const base = HOUSE_PIERS.includes(i) ? g.top + 9 : i === 0 || i === SPILLWAY.bays ? g.top : g.top + 3.2;
    const [ph, pr, hd] = SHOT2_WING ? ([7.5, 0.13, [1.1, 0.34, 0.6]] as const) : ([4.2, 0.07, [0.6, 0.16, 0.3]] as const);
    tube(steel, [g.down - 0.2, base, z], [g.down - 0.2, base + ph, z], pr, pr * 0.7, 8);
    tube(steel, [g.down - 0.2, base + ph, z], [g.down - 1.2, base + ph + 0.2, z], pr * 0.6, pr * 0.6, 6);
    box(lamp, [g.down - 1.3, base + ph + 0.1, z], [hd[0], hd[1], hd[2]]);
  }
}

/**
 * The dam, origin at the middle of its crest line projected to Y = 0. Local +X is upstream.
 * A gravity section: vertical upstream face, battered downstream face, buttresses, and a
 * gated spillway in the middle whose chutes follow the batter.
 */
function dam(): MeshAsset {
  const b: DamBuffers = {
    concrete: buffers(),
    steel: buffers(),
    water: buffers(),
    lamp: buffers(),
    shade: buffers(),
    curtain: buffers(),
    gate: buffers(),
  };
  const half = DAM.length / 2;
  /** The higher-Z end: in shot 2 it runs on into the bank behind the portal wall (dam-layout.ts). */
  const high = half + (SHOT2_WING ? DAWN_HIGH_EXTENSION : 0);
  /** The lower-Z wing runs on past the symmetric length (see dam-layout.ts). */
  const low = DAM.z0 - DAM.z;
  const top = DAM.crestY;
  const toe = DAM.toeY - 4;
  const up = DAM.crestWidth / 2;
  const down = -DAM.crestWidth / 2;
  const g: DamGeom = {
    half,
    high,
    low,
    top,
    toe,
    up,
    down,
    toeX: down - (top - toe) * DAM.batter,
    out: [-1, DAM.batter, 0],
  };
  addDamSlab(b.concrete, g, low, -spillHalf, top);
  addDamSlab(b.concrete, g, spillHalf, high, top);
  addSpillway(b, g);
  // The lower-Z wing is divided into bays by piers that stand proud of the face from the
  // crest to the toe (shot 2 sees it obliquely beyond the portal: a plain slab read flat).
  // At dawn each bay discharges a thin sheet from a sluice slot under the parapet.
  // Round 34: the full-height piers read as a row of identical buttress wedges (both
  // reviews); the concept's wing is one plain curved face. The bays keep their rhythm as
  // corbelled pilasters under the parapet only, and a shallow contraction joint below.
  const wingPier = 2.2;
  const wingBay = 10.6;
  const wingPiers: number[] = [];
  for (let z = -spillHalf - wingBay; z > low + 4; z -= wingBay) wingPiers.push(z);
  addLowerWingPiers(b.concrete, b.shade, g, wingPiers, wingPier);
  addLowerWingBays(b, g, wingPiers, wingPier);
  addHigherWingBays(b, g, wingBay, wingPier);
  // Buttresses on the higher-Z wing, parapets along both crest edges, lamp standards.
  addCrestParapetsAndRailings(b.concrete, b.steel, g);
  addLampStandards(b.steel, b.lamp, g);
  const ivy = SHOT2_WING ? buffers() : ivyCurtains(low, top, toe);
  for (const buf of [b.concrete, b.steel, b.water, b.lamp, b.shade, ivy, b.curtain, b.gate]) bend(buf);
  return meshOf([
    [b.concrete, 'material/concrete'],
    [b.steel, 'material/steel'],
    [b.water, 'material/spill'],
    [b.lamp, 'material/lamp'],
    [b.shade, 'material/shade'],
    ...(b.gate.indices.length > 0 ? ([[b.gate, 'material/gate']] as const) : []),
    ...(SHOT2_WING ? ([[b.curtain, 'material/curtain']] as const) : ([[ivy, 'material/ivy']] as const)),
  ]);
}

/**
 * Curve the dam in plan (dam-layout.ts `damBend`): each vertex moves upstream by the arch at
 * its Z. Built straight, so every part keeps its section; normals follow the shear's inverse
 * transpose.
 */
function bend(b: Buffers): void {
  for (let i = 0; i < b.position.length; i += 3) {
    const z = b.position[i + 2] as number;
    b.position[i] = (b.position[i] as number) + damBend(z);
    const k = damBendSlope(z);
    const nx = b.normal[i] as number;
    const ny = b.normal[i + 1] as number;
    const nz = (b.normal[i + 2] as number) - k * nx;
    const l = Math.hypot(nx, ny, nz) || 1;
    b.normal[i] = nx / l;
    b.normal[i + 1] = ny / l;
    b.normal[i + 2] = nz / l;
  }
}

/**
 * Ivy hanging from the parapet of the lower-Z wing, as shot 1's concept has it: curtains a
 * few metres wide lying on the battered face, each its own length, ragged at the foot.
 * Local dam frame; `low` is the wing's end, `toe` the foot of the face.
 */
function ivyCurtains(low: number, top: number, toe: number): Buffers {
  const b = buffers();
  const n0 = Math.hypot(1, DAM.batter);
  const down = -DAM.crestWidth / 2;
  const curtains: (readonly [number, number, number])[] = [];
  // [centre z, width, length down the face]; avoiding the wing piers' noses keeps them flat.
  for (let k = 0, z = low + 4; z < -spillHalf - 3; k++) {
    const h = (salt: number) => {
      const v = Math.sin((k + 1) * 12.9898 + salt * 78.233) * 43758.5453;
      return v - Math.floor(v);
    };
    const width = 2.6 + 4 * h(1);
    // The card always runs the texture's 16 m; its strands end at their own lengths, so
    // no curtain ends in a ruled line. `length` here is the u offset into the texture.
    // Round 34: in clumps with wide bare stretches between; a curtain every few metres
    // printed as a row of green stripes down the wing.
    if (h(2) < 0.42) curtains.push([z + width / 2, width, h(3) * 4]);
    z += width + 3 + 9 * h(4);
  }
  for (const [zc, width, offset] of curtains) {
    const length = 16;
    const base = b.position.length / 3;
    const rows = 6;
    for (let r = 0; r <= rows; r++) {
      const t = r / rows;
      const y = top + 0.9 - (length + 0.9) * t;
      if (y < toe) break;
      // Over the parapet's lip, then down the face, a hand's width proud of it.
      const x = (y > top ? down - 0.25 : down - (top - y) * DAM.batter) - 0.12 / n0 - wingStepOut(y, top, toe);
      for (const [c, uu] of [[-0.5, 0], [0.5, 1]] as const) {
        b.position.push(x, y, zc + c * width);
        b.normal.push(-1 / n0, DAM.batter / n0, 0);
        b.uv.push(offset + uu * (width / 4), t);
        b.color.push(1, 1, 1, 1);
      }
    }
    const made = (b.position.length / 3 - base) / 2;
    for (let r = 0; r + 1 < made; r++) {
      const i = base + r * 2;
      b.indices.push(i, i + 2, i + 1, i + 1, i + 2, i + 3);
    }
  }
  return b;
}

/**
 * Ivy curtain card: strands of small leaves hanging from a dense top band, one texture
 * 4 m wide and 16 m long, each strand stopping at its own length.
 */
function ivyCurtainTexture(w: number, h: number): Asset {
  const strands = 9;
  const leaves: { x: number; y: number; r: number; a: number; id: number }[] = [];
  const rnd = (i: number, j: number) => {
    const v = Math.sin(i * 127.1 + j * 311.7) * 43758.5453;
    return v - Math.floor(v);
  };
  for (let s = 0; s < strands; s++) {
    const x0 = (s + rnd(s, 1)) / strands;
    const length = 0.08 + 0.92 * rnd(s, 2) ** 1.4;
    for (let y = 0; y < length; y += 0.006 + 0.006 * rnd(s, y * 999)) {
      const sway = 0.012 * Math.sin(y * 40 + s) + 0.006 * Math.sin(y * 130 + s * 3);
      leaves.push({ x: x0 + sway + (rnd(s * 7, y * 313) - 0.5) * 0.09, y, r: 0.028 + 0.022 * rnd(s, y * 777), a: rnd(s * 3, y * 541) * Math.PI * 2, id: rnd(s * 5, y * 97) });
    }
  }
  // The top band: a mat of leaves over the parapet.
  for (let i = 0; i < 260; i++) leaves.push({ x: rnd(i, 11), y: rnd(i, 12) ** 2 * 0.06, r: 0.035 + 0.02 * rnd(i, 13), a: rnd(i, 14) * 6.283, id: rnd(i, 15) });
  // Bucket by row so each texel tests only nearby leaves.
  const rowsN = 64;
  const buckets: number[][] = Array.from({ length: rowsN }, () => []);
  leaves.forEach((l, i) => {
    for (let r = Math.max(0, Math.floor((l.y - 0.07) * rowsN)); r <= Math.min(rowsN - 1, Math.floor((l.y + 0.07) * rowsN)); r++) buckets[r]!.push(i);
  });
  return textureFrom(
    w,
    h,
    (px, py) => {
      const u = (px + 0.5) / w;
      const v = (py + 0.5) / h;
      const list = buckets[Math.min(rowsN - 1, Math.floor(v * rowsN))]!;
      let hit = -1;
      let shade = 0;
      for (const i of list) {
        const l = leaves[i]!;
        // Texels are 4 times longer in v than in u on the card: leaves stay round on the wall.
        let dx = u - l.x;
        if (dx > 0.5) dx -= 1;
        if (dx < -0.5) dx += 1;
        const dy = (v - l.y) * 4;
        const lx = (dx * Math.cos(l.a) + dy * Math.sin(l.a)) / l.r;
        const ly = (-dx * Math.sin(l.a) + dy * Math.cos(l.a)) / l.r;
        if (lx * lx * 1.6 + ly * ly > 1) continue;
        hit = i;
        shade = 1 - 0.45 * Math.sqrt(lx * lx + ly * ly);
      }
      if (hit < 0) return [0.02, 0.03, 0.01, 0];
      const id = leaves[hit]!.id;
      const g = shade * (0.7 + 0.5 * id);
      return [0.03 + 0.05 * g + 0.06 * id * id, 0.06 + 0.13 * g, 0.012 + 0.02 * g, 1];
    },
    { colorSpace: 'srgb', alphaCutoff: 0.5 },
  ).unwrap();
}

/**
 * Shot 2 sees the lower-Z wing from below and beside it at dawn (concept: a curving dam
 * with pier bays under a lamp-lit crest road, thin water curtains down a stained face that
 * vanish into the mist at the foot). Its cook builds the wing that way; shot 1 keeps the
 * pilasters, steps and ivy it was reviewed with.
 */
const SHOT2_WING = ACTIVE_SHOT === 'threshold';
const faceX = (y: number, top: number) => -DAM.crestWidth / 2 - Math.max(0, top - y) * DAM.batter;

/** A pier head under the crest road, corbelled into a low rib that runs to the toe. Local dam frame. */
function wingPierHead(concrete: Buffers, z0: number, z1: number, top: number, toe: number): void {
  const OUT: [number, number, number] = [-1, DAM.batter, 0];
  // [height, how far proud of the face, half-width growth]
  const rows: readonly (readonly [number, number, number])[] = [
    [top + 0.25, 1.6, 0.25],
    [top - 6.2, 1.6, 0.25],
    [top - 8.4, 0.45, 0],
    [toe, 0.45, 0],
  ];
  for (let r = 0; r + 1 < rows.length; r++) {
    const [ya, oa, wa] = rows[r] as readonly [number, number, number];
    const [yb, ob, wb] = rows[r + 1] as readonly [number, number, number];
    const xa = faceX(ya, top);
    const xb = faceX(yb, top);
    face(concrete, [[xa - oa, ya, z1 + wa], [xb - ob, yb, z1 + wb], [xb - ob, yb, z0 - wb], [xa - oa, ya, z0 - wa]], OUT);
    face(concrete, [[xa - oa, ya, z0 - wa], [xb - ob, yb, z0 - wb], [xb, yb, z0 - wb], [xa, ya, z0 - wa]], [0, 0, -1]);
    face(concrete, [[xa - oa, ya, z1 + wa], [xb - ob, yb, z1 + wb], [xb, yb, z1 + wb], [xa, ya, z1 + wa]], [0, 0, 1]);
  }
  const [y0, o0, w0] = rows[0] as readonly [number, number, number];
  const x0 = faceX(y0, top);
  face(concrete, [[x0 - o0, y0, z0 - w0], [x0, y0, z0 - w0], [x0, y0, z1 + w0], [x0 - o0, y0, z1 + w0]], [0, 1, 0]);
}

/**
 * One wing bay in shot 2: the dark gate opening under the road deck, the deck's lip over
 * it, and the curtain of water that leaves the gate and runs down the face (curtainTexture).
 * The curtain is opaque: its streaks carry the water and the dark between them is the wet
 * stained face, so it needs no partial coverage (a hashed sheet kept a screen-door grain).
 */
function wingGateBay(concrete: Buffers, shade: Buffers, curtain: Buffers, b0: number, b1: number, k: number, top: number, toe: number): void {
  const gateTop = top - 1.3;
  const gateFoot = top - 4.6;
  const zc = (b0 + b1) / 2;
  const w = b1 - b0 + 0.4;
  // The opening: a dark recess the full width between the pier heads.
  const xg = faceX((gateTop + gateFoot) / 2, top);
  box(shade, [xg - 0.06, (gateTop + gateFoot) / 2, zc], [0.2, gateTop - gateFoot, w]);
  // The road deck's lip over the opening, standing out like the pier heads.
  const xd = faceX(top - 0.65, top);
  box(concrete, [xd - 0.8, top - 0.65, zc], [1.6, 1.3, w]);
  // The sill under the opening, from which the curtain leaves.
  box(concrete, [faceX(gateFoot, top) - 0.55, gateFoot - 0.3, zc], [1.1, 0.6, w]);
  // Round 43: water falls from one bay in three only (k = 1, 4, 7, ...); a curtain on every bay
  // read from shot 2 as diagonal streaks muddying the whole face (both round 42 reviews).
  if (k % 3 !== 1) return;
  const n0 = Math.hypot(1, DAM.batter);
  const across = 10;
  const downN = 40;
  const base = curtain.position.length / 3;
  const start = gateFoot - 0.6;
  for (let r = 0; r <= downN; r++) {
    const t = r / downN;
    const y = start + (toe - start) * t;
    for (let c = 0; c <= across; c++) {
      const lu = c / across;
      const z = b0 - 0.2 + (b1 - b0 + 0.4) * lu;
      // A hand off the face, swelling where it runs thick and toward the foot.
      const swell = 0.06 + 0.12 * t + 0.05 * Math.sin(lu * 13 + k * 2.3 + t * 4);
      curtain.position.push(faceX(y, top) - swell / n0, y + (swell * DAM.batter) / n0, z);
      const tilt = 0.2 * Math.cos(lu * 19 + k * 1.3) * Math.cos(lu * 6.7 + t * 5);
      const nx = -1 / n0;
      const ny = DAM.batter / n0;
      const l = Math.hypot(nx, ny, tilt);
      curtain.normal.push(nx / l, ny / l, tilt / l);
      // u in metres over the texture's 12 m, offset per bay so no two bays repeat.
      curtain.uv.push(((b1 - b0 + 0.4) * lu) / 12 + k * 0.37, t);
      // Round 38: the water falls in the middle of each bay; toward the piers the wet stained
      // face shows dark (all-over streaks read as one streaked slab from shot 2).
      const mid = Math.exp(-(((lu - 0.5) / (0.26 + 0.12 * t)) ** 2));
      const tone = 0.28 + 0.72 * mid;
      curtain.color.push(tone, tone, tone, 1);
    }
  }
  for (let r = 0; r < downN; r++)
    for (let c = 0; c < across; c++) {
      const a = base + r * (across + 1) + c;
      const b = a + across + 1;
      curtain.indices.push(a, b, a + 1, a + 1, b, b + 1);
    }
}

/**
 * The water curtain on a wing bay: `u` 12 m across (tiles), `v` from the gate to the toe (about 38 m).
 * Thin streaks of water over the wet, lime- and rust-stained face; glassy and dark under
 * the gate, whiter and denser as it falls, nearly white where it meets the spray.
 */
function curtainTexture(w: number, h: number): Asset {
  return textureFrom(
    w,
    h,
    (x, y) => {
      const u = (x + 0.5) / w;
      const v = (y + 0.5) / h;
      // Metres across and down (the fall is about 38 m).
      const broad = fbm2(u * 8, v * 1.2, 3, 301, 8) * 0.5 + 0.5;
      const mid = fbm2(u * 28, v * 3, 3, 303, 28) * 0.5 + 0.5;
      const fine = fbm2(u * 90, v * 7, 2, 305, 90) * 0.5 + 0.5;
      const streak = broad * 0.4 + mid * 0.38 + fine * 0.22;
      // How much of the face the water covers: little under the gate, most of it at the foot.
      const fall = smoothstep(0.0, 1.0, v);
      const white = smoothstep(0.6 - 0.2 * fall, 0.72 - 0.16 * fall, streak) * (0.45 + 0.55 * fall);
      // The face between the streaks: wet concrete, darker in long runs, lime and rust stains.
      const stain = fbm2(u * 4, v * 0.8, 3, 307, 4) * 0.5 + 0.5;
      const lime = smoothstep(0.62, 0.75, fbm2(u * 40, v * 2.2, 3, 309, 40) * 0.5 + 0.5) * (1 - fall * 0.6);
      const rust = smoothstep(0.66, 0.78, fbm2(u * 6, v * 1.5, 3, 311, 6) * 0.5 + 0.5) * smoothstep(0.0, 0.25, v) * (1 - smoothstep(0.5, 0.8, v));
      let c: Rgb = lerp3([0.045, 0.05, 0.052], [0.12, 0.125, 0.12], stain);
      c = lerp3(c, [0.3, 0.3, 0.28], lime * 0.5);
      c = lerp3(c, [0.2, 0.1, 0.05], rust * 0.5);
      // Glassy grey sheen right under the gate.
      c = lerp3(c, [0.16, 0.18, 0.19], (1 - smoothstep(0.0, 0.08, v)) * 0.7);
      c = lerp3(c, [0.62, 0.65, 0.67], white);
      // The foot is lost in spray.
      c = lerp3(c, [0.5, 0.53, 0.56], smoothstep(0.82, 1, v) * 0.6);
      return [c[0], c[1], c[2], 1];
    },
    { colorSpace: 'srgb' },
  ).unwrap();
}

/** Wing bays (counted from the spillway) whose sluice runs at dawn. */
const WING_SLUICES_RUNNING: readonly number[] = [1, 4];

/** Fractions of the wing's height where a stepped sill band crosses each bay: [top, foot]. */
const WING_STEPS: readonly (readonly [number, number])[] = [[0.34, 0.37], [0.66, 0.69]];
const WING_STEP_OUT = 0.7;
/** How far a wing step stands out of the face at height y: the ledge, then the slope back. */
function wingStepOut(y: number, top: number, toe: number): number {
  let out = 0;
  for (const [t0, t1] of WING_STEPS) {
    const y0 = top - (top - toe) * t0;
    const y1 = top - (top - toe) * t1;
    // A lip just above the ledge, full out at the ledge, back to 0.2 of it at its foot.
    if (y <= y0 + 0.6 && y >= y0) out = Math.max(out, WING_STEP_OUT * (1 - (y - y0) / 0.6) + 0.05);
    if (y < y0 && y >= y1) out = Math.max(out, WING_STEP_OUT * mix(1, 0.2, (y0 - y) / (y0 - y1)) + 0.05);
  }
  return out;
}

/** Size of the plain water plane; the scene scales it like the lake it replaces. */
export const WATER_SIZE = 340;

/**
 * White water on the river below the spillway, origin at the toe under the middle bay:
 * local -X is downstream. The texture runs dense to broken along it.
 */
function foam(): MeshAsset {
  const b = buffers();
  const width = SPILLWAY.bays * SPILLWAY.bayWidth + (SPILLWAY.bays - 1) * SPILLWAY.pierWidth + 6;
  const reach = 46;
  face(b, [[0, 0, -width / 2], [0, 0, width / 2], [-reach, 0, width / 2 + 5], [-reach, 0, -width / 2 - 5]], [0, 1, 0], (p) => [(p[2] + width / 2) / width, -p[0] / reach]);
  if (TIME_OF_DAY === 'morning') channelFoam(b);
  return meshOf([[b, 'material/foam']]);
}

/**
 * Round 45, morning: white water down `MORNING_CHANNEL` (concept: the river leaves the falls as
 * whitewater toward the lower right of shot 1), a ribbon over the channel from where the tail
 * foam ends, in the tail foam's frame (its entity stands at the toe under the middle bay, see
 * scene.pack.ts `tail-foam`). `v` runs on from the tail's broken end, so it stays in lanes.
 */
function channelFoam(b: Buffers): void {
  const ax = DAM.x + DAM_ARCH - DAM.crestWidth / 2 - (DAM.crestY - DAM.toeY + 4) * DAM.batter + 1;
  const az = DAM.z;
  const pts: [number, number, number][] = [];
  for (let i = 0; i + 1 < MORNING_CHANNEL.length; i++) {
    const a = MORNING_CHANNEL[i] as readonly [number, number, number];
    const c = MORNING_CHANNEL[i + 1] as readonly [number, number, number];
    const n = Math.max(1, Math.ceil(Math.hypot(c[0] - a[0], c[1] - a[1]) / 2));
    for (let k = i === 0 ? 0 : 1; k <= n; k++) pts.push([mix(a[0], c[0], k / n), mix(a[1], c[1], k / n), mix(a[2], c[2], k / n)]);
  }
  const start = pts.findIndex((p) => p[0] < ax - 14);
  let along = 0;
  for (let i = Math.max(1, start); i < pts.length; i++) {
    const p = pts[i] as [number, number, number];
    const q = pts[i - 1] as [number, number, number];
    const tx = p[0] - q[0];
    const tz = p[1] - q[1];
    const l = Math.hypot(tx, tz);
    along += l;
    const nx = -tz / l;
    const nz = tx / l;
    const half = p[2];
    const base = b.position.length / 3;
    for (const s of [-1, 1]) {
      b.position.push(p[0] + nx * half * s - ax, 0.03, p[1] + nz * half * s - az);
      b.normal.push(0, 1, 0);
      b.uv.push(s * 0.5 + 0.5, 0.02 + (along / 90) * 0.16);
      b.color.push(1, 1, 1, 1);
    }
    if (i > Math.max(1, start)) b.indices.push(base - 2, base - 1, base, base - 1, base + 1, base);
  }
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: DAM_PACKAGE,
  name: 'Highlands / Dam',
  build: () => {
    const outputs: Record<string, Asset> = { ...concreteTextures() };
    outputs['material/concrete'] = Materials.standard({
      // Wet concrete is darker and glossier.
      baseColor: [0.74 - 0.3 * LIGHTING.wet, 0.72 - 0.29 * LIGHTING.wet, 0.68 - 0.26 * LIGHTING.wet, 1],
      baseColorTexture: text('texture/concrete/albedo'),
      normalTexture: text('texture/concrete/normal'),
      triplanar: { space: 'object', scale: 1 / 16, sharpness: 8 },
      metallic: 0,
      // Damp, not glazed: at 0.63 the buttress flanks mirrored the dawn sky as bright
      // diagonal stripes across shot 2's background (round 32 review).
      roughness: 0.88 - 0.1 * LIGHTING.wet,
    });
    outputs['material/steel'] = Materials.standard({ baseColor: [0.085, 0.05, 0.036, 1], metallic: 0.5, roughness: 0.8 });
    outputs['texture/spill/albedo'] = spillTexture();
    outputs['material/spill'] = Materials.standard({
      baseColor: [1, 1, 1, 1],
      baseColorTexture: text('texture/spill/albedo'),
      // No scrolled normal map: on the alpha-hashed chute sheet any ripple map (tried [27, 4]
      // at 0.8 and [7, 3] at 0.3) printed as a regular grating from shot 1. The chute's flow
      // comes from the foam below it.
      // Round 36: a cutoff (spillTexture's alpha). Hashed, the partial coverage dithered.
      alphaCutoff: 0.5,
      alphaMode: 'opaque',
      metallic: 0,
      // Aerated froth is matt: at 0.3 the chutes read as glossy plastic sheets (round 31) and
      // mirrored the painted dawn sky as lavender gloss.
      roughness: 0.62 + 0.15 * LIGHTING.wet,
    });
    // Round 45: rust-red gate leaves (concept: oxide red steel in the recesses).
    outputs['material/gate'] = Materials.standard({ baseColor: [0.2, 0.065, 0.03, 1], metallic: 0.3, roughness: 0.75 });
    outputs['material/shade'] = Materials.standard({ baseColor: [0.006, 0.006, 0.007, 1], metallic: 0, roughness: 1 });
    // Plain water for the scenes that use screen-space reflections: the lake's
    // single-layer medium cannot be drawn in the same frame as that effect.
    outputs['material/water'] = Materials.standard({
      baseColor: [0.012, 0.022, 0.03, 1],
      normalTexture: text('texture/ripple/normal'),
      normalScale: [0.5, 0.5],
      triplanar: { space: 'world', scale: 1 / 7, sharpness: 8 },
      metallic: 0,
      roughness: 0.12,
    });
    const plane = createPlaneGeometry(WATER_SIZE, WATER_SIZE, 1, 1).unwrap();
    outputs['mesh/water'] = { ...plane, materialSlots: [{ slotName: 'water', sourceKey: 'highlands:dam:water', defaultMaterial: guid('material/water') }] };
    // The river below the dam: broken, aerated water, not a mirror. As the lake's medium it
    // threw a white sun glint off the flooded gorge floor in shot 1 (round 30).
    // Round 36: at dawn the river is dark water torn by white streaks (concept); the full
    // white map and its sky glow read from shot 2 as a pale lavender sheet.
    // Round 39: 0.8 (was 0.5): from the new site the river runs toward the eye and read as one
    // flat dark sheet; the concept has white water there.
    const riverTone = TIME_OF_DAY === 'dawn' ? 0.8 : 1;
    // Round 36: the morning river in the shaded gorge read as a grey slab under the dam
    // (round 35 reviews); its white water carries more of the sky light, as the concept's
    // rapids do (x 1450 to 1750 in shot 1).
    const riverGlow = TIME_OF_DAY === 'dawn' ? 0.9 * riverTone : 2.4;
    const riverMap = text(TIME_OF_DAY === 'dawn' ? 'texture/river-dawn' : 'texture/river');
    outputs['material/river'] = Materials.standard({
      baseColor: [riverTone, riverTone, riverTone * 1.05, 1],
      // White water running downstream (-X): the streak map at about 2.6 m/s, the ripples
      // faster and finer, so the two layers slide over each other.
      baseColorTexture: { texture: riverMap, coordinates: { transform: { scroll: [TIME_OF_DAY === 'dawn' ? 0.072 : 0.12, 0] } } },
      // Round 35: the river now runs in the shade under the far wall; aerated white water
      // carries the sky's light the way the spray does (`mistGlow`), so its streaks read
      // white there, as in the concept, and its dark lanes stay dark.
      emissiveTexture: { texture: riverMap, coordinates: { transform: { scroll: [TIME_OF_DAY === 'dawn' ? 0.072 : 0.12, 0] } } },
      // Round 41, dawn: a pale neutral glow (the blue mist glow at 0.72 left the white water
      // blue-grey, below the falls' white; concept: white rapids the brightest thing in the gorge).
      emissive: TIME_OF_DAY === 'dawn' ? [0.15, 0.165, 0.19] : [LIGHTING.mistGlow[0] * riverGlow, LIGHTING.mistGlow[1] * riverGlow, LIGHTING.mistGlow[2] * riverGlow],
      // Round 43, dawn: the ripple map at full strength read from shot 2 as a tiled dark wave
      // pattern; churned water is matt and broken, its shape in the white map.
      normalTexture: { texture: text('texture/ripple/normal'), coordinates: { transform: { scale: [2, 2], scroll: [0.3, 0.02] } } },
      normalScale: TIME_OF_DAY === 'dawn' ? [0.35, 0.35] : [1, 1],
      triplanar: { space: 'world', scale: TIME_OF_DAY === 'dawn' ? 1 / 36 : 1 / 22, sharpness: 8 },
      metallic: 0,
      // Churned and rough: at 0.32 and 0.6 the low sun straight behind the basin still lit
      // it as a broad white sheet; at this roughness the lobe spreads too thin to glare.
      // Specular 0.04: at 0.12 the low sun ahead turned the sunlit reach below the low bank
      // into a flat orange sheet (round 32).
      roughness: 0.95,
      specular: 0.04,
    });
    outputs['mesh/river'] = { ...plane, materialSlots: [{ slotName: 'river', sourceKey: 'highlands:dam:river', defaultMaterial: guid('material/river') }] };
    outputs['material/foam'] = Materials.standard({
      baseColor: [1, 1, 1, 1],
      // Drifting downstream (v) under the falls.
      baseColorTexture: { texture: text('texture/foam'), coordinates: { transform: { scroll: [0, -0.05] } } },
      // Round 43, morning: the shaded basin carries sky light in its white water, as the river does.
      ...(TIME_OF_DAY === 'morning' ? { emissiveTexture: { texture: text('texture/foam'), coordinates: { transform: { scroll: [0, -0.05] } } }, emissive: [LIGHTING.mistGlow[0] * 1.6, LIGHTING.mistGlow[1] * 1.6, LIGHTING.mistGlow[2] * 1.6] as [number, number, number] } : {}),
      alphaCutoff: 0.5,
      alphaMode: 'opaque',
      metallic: 0,
      roughness: 0.6,
      renderState: { cullMode: 'none' },
    });
    outputs['mesh/foam'] = foam();
    outputs['material/lamp'] = Materials.standard({
      baseColor: [1, 0.9, 0.75, 1],
      emissive: [1, 0.72, 0.4],
      emissiveIntensity: LIGHTING.lamps * 3,
      metallic: 0,
      roughness: 0.5,
    });
    outputs['texture/ivy'] = ivyCurtainTexture(128, 512);
    outputs['material/ivy'] = Materials.standard({
      baseColor: [1, 1, 1, 1],
      baseColorTexture: text('texture/ivy'),
      alphaCutoff: 0.5,
      alphaMode: 'opaque',
      metallic: 0,
      roughness: 0.65,
      specular: 0.3,
      renderState: { cullMode: 'none' },
    });
    if (SHOT2_WING) {
      outputs['texture/curtain'] = curtainTexture(256, 1024);
      outputs['material/curtain'] = Materials.standard({
        baseColor: [1, 1, 1, 1],
        baseColorTexture: text('texture/curtain'),
        normalTexture: text('texture/ripple/normal'),
        normalScale: [0.4, 0.4],
        metallic: 0,
        // Running water over wet concrete: a soft sheen, not a mirror of the dawn sky.
        roughness: 0.5,
        // Round 40: 0.3 (was 0.6): the bays by the portal wall mirrored the rose sky as pink stripes.
        specular: 0.3,
      });
    }
    outputs['mesh/dam'] = dam();
    // The bottom outlet: its house, the jet and the boil it raises (dam-outlet.ts).
    outputs['texture/jet'] = jetTexture(256);
    outputs['texture/boil'] = boilTexture(512);
    outputs['material/jet'] = Materials.standard({
      baseColor: [1, 1, 1, 1],
      baseColorTexture: text('texture/jet'),
      normalTexture: { texture: text('texture/ripple/normal'), coordinates: { transform: { scale: [2, 3], scroll: [0, -0.9] } } },
      // Round 36: a cutoff, not stochastic coverage. Hashed, the spray shell's partial
      // coverage printed as a dithered sheet in both shots (round 35 reviews).
      alphaCutoff: 0.5,
      alphaMode: 'opaque',
      metallic: 0,
      // Aerated water: a glossy tube read as glass, and at 0.6 still as plastic (round 31).
      roughness: 0.85,
      renderState: { cullMode: 'none' },
    });
    outputs['material/boil'] = Materials.standard({
      baseColor: [1, 1, 1, 1],
      baseColorTexture: text('texture/boil'),
      alphaCutoff: 0.5,
      alphaMode: 'opaque',
      metallic: 0,
      roughness: 0.5,
      renderState: { cullMode: 'none' },
    });
    const house = outletHouse();
    outputs['mesh/outlet'] = meshOf([
      [house.concrete, 'material/concrete'],
      [house.shade, 'material/shade'],
      [house.steel, 'material/steel'],
    ]);
    outputs['mesh/outlet-jet'] = meshOf([[outletJet(), 'material/jet']]);
    outputs['mesh/outlet-boil'] = meshOf([[outletBoil(), 'material/boil']]);
    const houses = HOUSE_PIERS.map((i) => -spillHalf + i * (SPILLWAY.bayWidth + SPILLWAY.pierWidth) + SPILLWAY.pierWidth / 2);
    const fittings = damFittings(DAM.crestY, houses, GANTRY.span, (slot) => ({ slotName: slot, sourceKey: `highlands:dam:${slot}`, defaultMaterial: guid(slot) }), damBend, GANTRY.z, ACTIVE_SHOT !== 'threshold');
    if (!fittings.ok) return fittings;
    outputs['mesh/dam-fittings'] = fittings.value;
    return ok(outputs);
  },
});
