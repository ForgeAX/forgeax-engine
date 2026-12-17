import { normalFromHeight, textureFrom } from '@forgeax/engine/modeling';
import { AssetGuid, definePack, definePackageId } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import type { Asset } from '@forgeax/engine/types';
import { ok } from '@forgeax/engine/types';
import { hallMeshes } from './hall-models.ts';
import { HALL_PACKAGE_ID } from './layout.ts';
import { FLOOR_TILE, floorMaps } from './floor.ts';
import { clamp01, fbm2, hash2, mix, smoothstep, worley2 } from './noise.ts';
import { vistaTexel } from './vista.ts';

export const HALL_PACKAGE = definePackageId(HALL_PACKAGE_ID);
const guid = (key: string) => AssetGuid.derive(HALL_PACKAGE, key);
const text = (key: string) => AssetGuid.format(guid(key));

type Rgb = [number, number, number];
const SIZE = 512;
const DEFAULT_SIZE = SIZE;
const P = 8;
/** The wet floor's maps: 2048 texels over its 18 m tile (9 mm a texel). */
const FLOOR_SIZE = 2048;
const lerp3 = (a: Rgb, b: Rgb, t: number): Rgb => [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)];

interface Recipe {
  readonly normalStrength: number;
  readonly height: (u: number, v: number) => number;
  readonly color: (u: number, v: number, h: number) => Rgb;
  /** Per-texel roughness; a recipe without it uses the material's constant. */
  readonly rough?: (u: number, v: number, h: number) => number;
  /** Texels across the tile; `SIZE` when absent. */
  readonly size?: number;
}

/** Every surface starts from one tileable height field; colour and normal both derive from it. */
const SURFACES: Record<string, Recipe> = {
  // Board-formed concrete: horizontal form lines, pores, and slow staining.
  concrete: {
    normalStrength: 3.4,
    height: (u, v) => {
      // Form boards run across the fall line; each board sits a hair proud or shy.
      const board = Math.floor(u * 24);
      const step = (hash2(board, 3, 7) - 0.5) * 0.08;
      const joint = smoothstep(0.0, 0.05, Math.abs(((u * 24) % 1) - 0.5) * 2 - 0.9) * -0.07;
      const grain = (fbm2(u * P * 1.5, v * P * 12, 3, 9, P * 12) * 0.5 + 0.5) * 0.07;
      const spall = smoothstep(0.69, 0.7, fbm2(u * P * 1.5, v * P * 1.5, 5, 15, P * 1.5) * 0.5 + 0.5) * -0.55;
      const pores = smoothstep(0.08, 0.0, worley2(u * 64, v * 64, 11, 64).d) * -0.4;
      return clamp01(0.6 + step + joint + grain + spall + pores * 0.5);
    },
    color: (u, v, h) => {
      // Broad soft staining carries the surface; run-off is occasional and soft-edged.
      const cloud = fbm2(u * P * 0.375, v * P * 0.375, 5, 17, P * 0.375) * 0.5 + 0.5;
      const damp = smoothstep(0.45, 0.8, fbm2(u * P * 0.25, v * P * 0.25, 4, 25, P * 0.25) * 0.5 + 0.5);
      const fine = smoothstep(0.52, 0.66, fbm2(u * P * 0.125, v * P * 5, 5, 19, P * 5) * 0.5 + 0.5);
      const broad = smoothstep(0.58, 0.66, fbm2(u * P * 0.125, v * P * 1.25, 4, 29, P * 1.25) * 0.5 + 0.5);
      const run = clamp01(Math.max(fine * 0.35, broad));
      // Fine mottling and tie holes: without them a stained wall still reads as plaster.
      const mottle = fbm2(u * P * 6, v * P * 6, 4, 33, P * 6) * 0.5 + 0.5;
      const tie = Math.hypot(((u * 4) % 1) - 0.5, ((v * 6) % 1) - 0.5) < 0.02 ? 1 : 0;
      const lime = smoothstep(0.62, 0.86, fbm2(u * P * 0.125, v * P * 3.5, 3, 23, P * 3.5) * 0.5 + 0.5);
      // Round 43: more of the runs carry moss (0.45 -> 0.36 onset): the columns read too clean.
      const moss = run * smoothstep(0.36, 0.62, fbm2(u * P, v * P, 4, 21, P) * 0.5 + 0.5);
      const rustRun = smoothstep(0.72, 0.9, fbm2(u * P * 0.125, v * P * 1.5, 3, 27, P * 1.5) * 0.5 + 0.5);
      const spalled = smoothstep(0.69, 0.7, fbm2(u * P * 1.5, v * P * 1.5, 5, 15, P * 1.5) * 0.5 + 0.5);
      const board = hash2(Math.floor(u * 24), 5, 7);
      // Blue-grey cement: the lamps bring the warmth, the concrete keeps the cool.
      let c = lerp3([0.108, 0.117, 0.13], [0.228, 0.238, 0.252], cloud * 0.7 + board * 0.3);
      c = lerp3(c, [c[0] * 0.4, c[1] * 0.41, c[2] * 0.44], damp * 0.75);
      c = lerp3(c, [0.012, 0.012, 0.011], run * 0.9);
      c = lerp3(c, [0.48, 0.5, 0.5], lime * (1 - run) * 0.6);
      c = lerp3(c, [0.04, 0.085, 0.022], moss * 0.9);
      c = lerp3(c, [0.16, 0.06, 0.022], rustRun * 0.75);
      // Broken skin shows paler aggregate.
      c = lerp3(c, [0.24, 0.235, 0.225], spalled * 0.8);
      const k = (0.62 + 0.4 * h) * (0.7 + 0.5 * mottle) * (tie === 1 ? 0.35 : 1);
      return [c[0] * k, c[1] * k, c[2] * k];
    },
  },
  // Concrete seen from below or above: the same body without the fall-line streaks.
  'concrete-flat': {
    normalStrength: 2,
    height: (u, v) => {
      const pores = smoothstep(0.1, 0.0, worley2(u * 48, v * 48, 11, 48).d) * -0.5;
      const body = fbm2(u * P * 2, v * P * 2, 5, 13, P * 2) * 0.5 + 0.5;
      return clamp01(0.6 + pores * 0.5 + (body - 0.5) * 0.6);
    },
    color: (u, v, h) => {
      const stain = fbm2(u * P * 0.5, v * P * 0.5, 4, 17, P * 0.5) * 0.5 + 0.5;
      const damp = smoothstep(0.5, 0.7, fbm2(u * P * 0.25, v * P * 0.25, 3, 25, P * 0.25) * 0.5 + 0.5);
      // The soffit and its beams stay dark: the lamp row, not the ceiling, leads the eye.
      let c = lerp3([0.045, 0.048, 0.053], [0.1, 0.104, 0.11], stain);
      c = lerp3(c, [0.035, 0.036, 0.036], damp * 0.7);
      const k = 0.7 + 0.4 * h;
      return [c[0] * k, c[1] * k, c[2] * k];
    },
  },
  // Pressed steel panels: a recessed seam grid, rivets at the corners, brushed grain.
  steel: {
    normalStrength: 2,
    height: (u, v) => {
      const fu = Math.abs(((u * 2) % 1) - 0.5) * 2;
      const fv = Math.abs(((v * 2) % 1) - 0.5) * 2;
      const seam = smoothstep(0.99, 0.95, Math.max(fu, fv));
      const rivet = smoothstep(0.045, 0.03, Math.hypot(fu - 0.86, fv - 0.86)) * 0.5;
      const grain = (fbm2(u * P * 16, v * P, 3, 41, P) * 0.5 + 0.5) * 0.05;
      return clamp01(seam * 0.7 + rivet + grain);
    },
    color: (u, v, h) => {
      const wear = fbm2(u * P, v * P, 4, 43, P) * 0.5 + 0.5;
      const c = lerp3([0.32, 0.33, 0.35], [0.5, 0.5, 0.5], wear);
      const k = 0.6 + 0.5 * h;
      return [c[0] * k, c[1] * k, c[2] * k];
    },
  },
};

/**
 * Old enamel. Wear is two things: patches where the coat has chipped away, and rust that
 * has run down from them (the first texture axis is the fall line on a triplanar side).
 */
function paintRecipe(base: Rgb, seed: number): Recipe {
  const wear = (u: number, v: number) => {
    const patch = fbm2(u * P * 0.5, v * P * 0.5, 5, seed, P * 0.5) * 0.5 + 0.5;
    const run = fbm2(u * P * 0.25, v * P * 4, 4, seed + 11, P * 4) * 0.5 + 0.5;
    const chips = smoothstep(0.63, 0.7, patch);
    const drips = smoothstep(0.58, 0.74, run) * smoothstep(0.5, 0.66, patch);
    return clamp01(Math.max(chips, drips * 0.8));
  };
  return {
    normalStrength: 1.6,
    height: (u, v) => clamp01(0.8 - wear(u, v) * 0.45 + (fbm2(u * P * 8, v * P * 8, 3, seed + 3, P * 8) * 0.5 + 0.5) * 0.06),
    color: (u, v, h) => {
      const w = wear(u, v);
      const grime = fbm2(u * P, v * P, 4, seed + 7, P) * 0.5 + 0.5;
      const rust = lerp3([0.3, 0.115, 0.035], [0.075, 0.035, 0.02], grime);
      const paint = lerp3(base, [base[0] * 0.5, base[1] * 0.5, base[2] * 0.5], grime * 0.65);
      // A thin ring of pale primer where the coat is just lifting.
      const primer = smoothstep(0.05, 0.2, w) * smoothstep(0.45, 0.25, w);
      let c = lerp3(paint, [0.3, 0.29, 0.26], primer * 0.5);
      c = lerp3(c, rust, smoothstep(0.25, 0.6, w));
      const k = 0.78 + 0.28 * h;
      return [c[0] * k, c[1] * k, c[2] * k];
    },
    rough: (u, v) => {
      const grime = fbm2(u * P, v * P, 4, seed + 7, P) * 0.5 + 0.5;
      return clamp01(mix(0.2, 0.88, smoothstep(0.2, 0.6, wear(u, v))) + grime * 0.12);
    },
  };
}
SURFACES.rust = {
  normalStrength: 2.2,
  height: (u, v) => clamp01(0.5 + fbm2(u * P * 4, v * P * 4, 5, 55, P * 4) * 0.5),
  color: (u, v, h) => {
    const t = fbm2(u * P, v * P, 4, 57, P) * 0.5 + 0.5;
    // Round 41: browner, duller scale (was [0.24, 0.09, 0.03]): the risers read saturated orange.
    const c = lerp3([0.15, 0.075, 0.04], [0.05, 0.032, 0.022], t);
    const k = 0.7 + 0.5 * h;
    return [c[0] * k, c[1] * k, c[2] * k];
  },
};
SURFACES['paint-blue'] = paintRecipe([0.035, 0.15, 0.38], 61);
SURFACES['paint-green'] = paintRecipe([0.04, 0.2, 0.085], 71);
SURFACES['paint-red'] = paintRecipe([0.6, 0.045, 0.03], 81);
SURFACES['paint-yellow'] = paintRecipe([0.5, 0.36, 0.03], 91);

/** The wet floor's albedo, normal and roughness from one pass over its height and water field. */
function floorTextures(): Record<string, Asset> {
  const f = floorMaps(FLOOR_SIZE);
  const at = (x: number, y: number) => y * FLOOR_SIZE + x;
  return {
    'texture/floor/albedo': textureFrom(FLOOR_SIZE, FLOOR_SIZE, (x, y) => {
      const k = at(x, y) * 3;
      return [f.albedo[k] ?? 0, f.albedo[k + 1] ?? 0, f.albedo[k + 2] ?? 0, 1];
    }, { colorSpace: 'srgb' }).unwrap(),
    // Heights are metres: the strength is texels per metre (slightly exaggerated so the joints read).
    'texture/floor/normal': normalFromHeight(FLOOR_SIZE, FLOOR_SIZE, (x, y) => f.height[at(x, y)] ?? 0, f.texelsPerMetre * 1.4).unwrap(),
    'texture/floor/roughness': textureFrom(FLOOR_SIZE, FLOOR_SIZE, (x, y) => {
      const r = f.roughness[at(x, y)] ?? 1;
      return [r, r, r, 1];
    }).unwrap(),
  };
}

/** Round 44: the spillway matte painted for the shot camera (vista.ts), about a texel a pixel. */
function vistaTexture() {
  const W = 2048;
  return textureFrom(W, W, (x, y) => {
    const p = vistaTexel((x + 0.5) / W, (y + 0.5) / W, false, true);
    // The painting is display-referred; textureFrom takes linear light (and stores it as sRGB).
    return [p[0] ** 2.2, p[1] ** 2.2, p[2] ** 2.2, 1];
  }, { colorSpace: 'srgb' }).unwrap();
}

/** Instrument glow behind the control-room glass: a dark field with lit panels. */
function consoleTexture() {
  const W = 256;
  return textureFrom(W, W, (x, y) => {
    const u = x / W;
    const v = y / W;
    // The glass is wide and low: seven lights across, a band of monitors at desk height.
    const mullion = Math.abs(((u * 7) % 1) - 0.5) > 0.47 || Math.abs(v - 0.5) > 0.47 ? 0 : 1;
    const room = 0.05 + 0.05 * (1 - Math.abs(v - 0.5) * 2);
    const mu = (u * 21) % 1;
    const mv = (v - 0.36) / 0.26;
    const id = hash2(Math.floor(u * 21), 3, 141);
    const onScreen = mv > 0.08 && mv < 0.92 && mu > 0.12 && mu < 0.88 && id > 0.18;
    const trace = hash2(Math.floor(u * 21 * 9), Math.floor(mv * 7), 143) > 0.55 ? 1 : 0.45;
    const desk = Math.abs(v - 0.5) < 0.13 ? 1 : 0;
    let c: Rgb = [room * 0.25, room * 0.8, room];
    if (desk === 1 && !onScreen) c = [0.01, 0.02, 0.025];
    if (onScreen) c = id > 0.85 ? [0.9 * trace, 0.55 * trace, 0.15 * trace] : [0.12 * trace, 0.75 * trace, 0.95 * trace];
    return [c[0] * mullion, c[1] * mullion, c[2] * mullion, 1];
  }).unwrap();
}

function surfaceTextures(name: string, recipe: Recipe): Record<string, Asset> {
  // Recipes take the fall line as their first argument. A triplanar side face has the
  // vertical on its second texture axis, so the image is written transposed.
  const SIZE = recipe.size ?? DEFAULT_SIZE;
  const field = new Float32Array(SIZE * SIZE);
  for (let y = 0; y < SIZE; y++)
    for (let x = 0; x < SIZE; x++) field[y * SIZE + x] = recipe.height(y / SIZE, x / SIZE);
  const at = (x: number, y: number) => field[y * SIZE + x] ?? 0;
  return {
    [`texture/${name}/albedo`]: textureFrom(
      SIZE,
      SIZE,
      (x, y) => {
        const c = recipe.color(y / SIZE, x / SIZE, at(x, y));
        return [c[0], c[1], c[2], 1];
      },
      { colorSpace: 'srgb' },
    ).unwrap(),
    [`texture/${name}/normal`]: normalFromHeight(SIZE, SIZE, at, recipe.normalStrength).unwrap(),
    ...(recipe.rough === undefined
      ? {}
      : {
          [`texture/${name}/roughness`]: textureFrom(SIZE, SIZE, (x, y) => {
            const r = recipe.rough?.(y / SIZE, x / SIZE, at(x, y)) ?? 1;
            return [r, r, r, 1];
          }).unwrap(),
        }),
  };
}

function surfaceMaterial(name: string, tileMetres: number, roughness: number, metallic: number) {
  return Materials.standard({
    baseColor: [1, 1, 1, 1],
    baseColorTexture: text(`texture/${name}/albedo`),
    normalTexture: text(`texture/${name}/normal`),
    // Meshes are built at their real size, so object space is metres.
    triplanar: { space: 'object', scale: 1 / tileMetres, sharpness: 8 },
    metallic,
    ...(SURFACES[name]?.rough === undefined
      ? { roughness }
      : { roughness: 1, roughnessTexture: text(`texture/${name}/roughness`) }),
  });
}

export const hallMesh = (key: string) => guid(`mesh/${key}`);

export default definePack({
  schemaVersion: '2.0.0',
  packageId: HALL_PACKAGE,
  name: 'Vault / Hall',
  build: () => {
    const outputs: Record<string, Asset> = {};
    for (const [name, recipe] of Object.entries(SURFACES)) Object.assign(outputs, surfaceTextures(name, recipe));
    outputs['material/concrete'] = surfaceMaterial('concrete', 5.5, 0.86, 0);
    Object.assign(outputs, floorTextures());
    // One wet-stone material for the whole floor: the water level, not the strip, places the pools.
    // The hall mesh keeps its three strips; each names the same surface.
    const floorMaterial = Materials.standard({
      baseColor: [1, 1, 1, 1],
      baseColorTexture: text('texture/floor/albedo'),
      normalTexture: text('texture/floor/normal'),
      roughnessTexture: text('texture/floor/roughness'),
      triplanar: { space: 'object', scale: 1 / FLOOR_TILE, sharpness: 8 },
      metallic: 0,
      roughness: 1,
      // A flat floor mirrors through the camera's planar capture (as production wet floors do):
      // exact pumps and lamps in the pools, the capture's mips blur it by roughness into the
      // dry stone's damp sheen, and no screen-space ray marching grains the gloss.
      planarReflection: true,
    });
    for (const key of ['material/floor', 'material/floor-left', 'material/floor-wet']) outputs[key] = floorMaterial;
    outputs['material/concrete-flat'] = surfaceMaterial('concrete-flat', 3.2, 0.9, 0);
    // The plinths' footing course: the stained wall concrete, darker where the floor water wicks up.
    outputs['material/footing'] = Materials.standard({
      baseColor: [0.5, 0.5, 0.52, 1],
      baseColorTexture: text('texture/concrete/albedo'),
      normalTexture: text('texture/concrete/normal'),
      triplanar: { space: 'object', scale: 1 / 3, sharpness: 8 },
      metallic: 0,
      roughness: 0.62,
    });
    for (const colour of ['blue', 'green', 'red', 'yellow'])
      outputs[`material/paint-${colour}`] = surfaceMaterial(`paint-${colour}`, 2.2, 0.3, 0);
    outputs['material/console'] = Materials.standard({
      baseColor: [0, 0, 0, 1],
      emissive: [1, 1, 1],
      emissiveTexture: text('texture/console'),
      emissiveIntensity: 1.0,
      metallic: 0,
      roughness: 0.3,
    });
    outputs['texture/console'] = consoleTexture();
    // Inside the control room: a lit teal back wall and the fluorescent tubes over the desks.
    outputs['material/booth-wall'] = Materials.standard({
      // Round 37: dark painted wall (0.2 lit by the console glow filled the glazing with cyan).
      baseColor: [0.04, 0.055, 0.06, 1],
      // Dimmer than the screens: the consoles must read against it, not vanish in its glow.
      // Round 42: greyer teal (was [0.06, 0.36, 0.46]).
      emissive: [0.12, 0.3, 0.36],
      // Round 37: 0.08 (from 1.4). At 1.4 the room read as one flat cyan band; the concept's
      // booth is a dim teal room in which the screens and the tube lights are the bright marks.
      // Round 39: 0.5: a dim teal room behind the framed glazing (0.08 left a dark strip).
      // Round 40: 0.36 so the screens and lights read against it in the taller glazing.
      // Round 41: 0.24: the mimic boards, screens and tubes carry the room.
      emissiveIntensity: 0.24,
      metallic: 0,
      roughness: 0.8,
    });
    outputs['material/booth-lamp'] = Materials.standard({
      baseColor: [0, 0, 0, 1],
      emissive: [0.85, 0.95, 1],
      emissiveIntensity: 4,
      metallic: 0,
      roughness: 0.5,
    });
    outputs['material/grate'] = Materials.standard({ baseColor: [0.05, 0.05, 0.055, 1], metallic: 1, roughness: 0.45 });
    outputs['material/drain-pit'] = Materials.standard({ baseColor: [0.004, 0.004, 0.004, 1], metallic: 0, roughness: 1 });
    outputs['material/screen'] = Materials.standard({
      baseColor: [0.02, 0.05, 0.06, 1],
      // Round 37: bluer and 1.0 (from 7): at 7 every screen clipped to a white bar.
      // Round 42: less saturated blue (was [0.06, 0.45, 1] at 1.0).
      emissive: [0.16, 0.48, 0.8],
      emissiveIntensity: 0.85,
      metallic: 0,
      roughness: 0.25,
    });
    outputs['material/screen-amber'] = Materials.standard({
      baseColor: [0.06, 0.04, 0.02, 1],
      emissive: [1, 0.55, 0.15],
      emissiveIntensity: 5,
      metallic: 0,
      roughness: 0.25,
    });
    outputs['texture/vista'] = vistaTexture();
    // Round 44: the matte behind the openings: unlit, its own daylight, a cool daylight tint.
    outputs['material/vista'] = Materials.standard({
      baseColor: [0, 0, 0, 1],
      // Round 45: near-neutral daylight (was [0.72, 0.92, 1.18]): the concept's spillway is pale
      // grey concrete with white water, not blue.
      emissive: [0.94, 0.98, 1.04],
      emissiveTexture: text('texture/vista'),
      // Round 45: 0.7 (from 1.1): with the neutral tint the card washed out to flat white.
      emissiveIntensity: 0.7,
      metallic: 0,
      roughness: 1,
    });
    outputs['material/steel'] = surfaceMaterial('steel', 1.6, 0.38, 1);
    // Round 40: grey-green painted switchgear, dull: it must not out-shine the wall as bare steel did.
    outputs['material/panel'] = Materials.standard({
      // Round 44: paler grey-green (was [0.2, 0.23, 0.21]): the cabinets read as painted steel, not black boxes.
      baseColor: [0.36, 0.4, 0.37, 1],
      baseColorTexture: text('texture/concrete/albedo'),
      triplanar: { space: 'object', scale: 1 / 1.5, sharpness: 8 },
      metallic: 0,
      roughness: 0.55,
    });
    outputs['material/rust'] = surfaceMaterial('rust', 0.9, 0.86, 0);
    outputs['material/lamp'] = Materials.standard({
      baseColor: [1, 0.9, 0.75, 1],
      emissive: [1, 0.45, 0.12],
      // Round 36: 9 (from 3.5). The spots point straight down, so no direct light reaches the
      // mirror points of the aisle: the wet streak is the globes' own reflection, blurred by
      // the film's roughness, and needs their brightness.
      emissiveIntensity: 9,
      metallic: 0,
      roughness: 0.6,
    });
    outputs['material/signal'] = Materials.standard({
      baseColor: [0.2, 0.6, 1, 1],
      emissive: [0.15, 0.55, 1],
      emissiveIntensity: 14,
      metallic: 0,
      roughness: 0.5,
    });
    // Every mesh is a modelling session; see hall-models.ts.
    const meshes = hallMeshes(guid);
    if (!meshes.ok) return meshes;
    Object.assign(outputs, meshes.value);
    return ok(outputs);
  },
});
