import type { Vec3 } from './package-guids.ts';

/** Mesh palette order and measured bind pivots, in metres, +Y up and +Z forward.
 * The Pack, realtime skin, clip baker and weapon effects all share this contract. */
export const HUNTER_BIND = [
  ['root', null, [0, 0, 0]],
  ['pelvis', 'root', [0, 0.94, 0]],
  ['spine', 'pelvis', [0, 1.12, 0]],
  ['chest', 'spine', [0, 1.3, 0]],
  ['neck', 'chest', [0, 1.5, 0]],
  ['head', 'neck', [0, 1.58, 0]],
  ['clavicle.R', 'chest', [-0.055, 1.468, 0]],
  ['upperarm.R', 'clavicle.R', [-0.181, 1.449, 0]],
  ['forearm.R', 'upperarm.R', [-0.277, 1.228, 0.004]],
  ['hand.R', 'forearm.R', [-0.345, 1.03, 0.033]],
  ['thigh.R', 'pelvis', [-0.089, 0.952, 0]],
  ['shin.R', 'thigh.R', [-0.116, 0.535, 0.017]],
  ['foot.R', 'shin.R', [-0.142, 0.097, -0.012]],
  ['clavicle.L', 'chest', [0.055, 1.468, 0]],
  ['upperarm.L', 'clavicle.L', [0.181, 1.449, 0]],
  ['forearm.L', 'upperarm.L', [0.277, 1.228, 0.004]],
  ['hand.L', 'forearm.L', [0.345, 1.03, 0.033]],
  ['thigh.L', 'pelvis', [0.089, 0.952, 0]],
  ['shin.L', 'thigh.L', [0.116, 0.535, 0.017]],
  ['foot.L', 'shin.L', [0.142, 0.097, -0.012]],
  ['finger0.R', 'hand.R', [-0.351843, 0.952, 0.06472225]],
  ['finger0.tip.R', 'finger0.R', [-0.349768619, 0.91438, 0.065733708]],
  ['finger1.R', 'hand.R', [-0.362131, 0.947, 0.05205075]],
  ['finger1.tip.R', 'finger1.R', [-0.360117924, 0.90311, 0.05119115]],
  ['finger2.R', 'hand.R', [-0.371469, 0.947, 0.03892925]],
  ['finger2.tip.R', 'finger2.R', [-0.370467229, 0.90653, 0.036648591]],
  ['finger3.R', 'hand.R', [-0.379857, 0.952, 0.02535775]],
  ['finger3.tip.R', 'finger3.R', [-0.380816535, 0.92122, 0.022106033]],
  ['thumb.R', 'hand.R', [-0.3354, 0.998, 0.061055]],
  ['finger0.L', 'hand.L', [0.351843, 0.952, 0.06472225]],
  ['finger0.tip.L', 'finger0.L', [0.349768619, 0.91438, 0.065733708]],
  ['finger1.L', 'hand.L', [0.362131, 0.947, 0.05205075]],
  ['finger1.tip.L', 'finger1.L', [0.360117924, 0.90311, 0.05119115]],
  ['finger2.L', 'hand.L', [0.371469, 0.947, 0.03892925]],
  ['finger2.tip.L', 'finger2.L', [0.370467229, 0.90653, 0.036648591]],
  ['finger3.L', 'hand.L', [0.379857, 0.952, 0.02535775]],
  ['finger3.tip.L', 'finger3.L', [0.380816535, 0.92122, 0.022106033]],
  ['thumb.L', 'hand.L', [0.3354, 0.998, 0.061055]],
  ['tail.0.upper', 'pelvis', [0.047430159, 1.126, 0.088420869]],
  ['tail.0.lower', 'tail.0.upper', [0.0832146, 0.783182467, 0.12543081]],
  ['tail.1.upper', 'pelvis', [0.122091704, 1.126, 0.044448263]],
  ['tail.1.lower', 'tail.1.upper', [0.235810717, 0.691194711, 0.079805845]],
  ['tail.2.upper', 'pelvis', [0.147020937, 1.126, -0.034731692]],
  ['tail.2.lower', 'tail.2.upper', [0.23513901, 0.741709933, -0.047768421]],
  ['tail.3.upper', 'pelvis', [0.055505047, 1.126, -0.090508706]],
  ['tail.3.lower', 'tail.3.upper', [0.105865743, 0.681981461, -0.135040881]],
  ['tail.4.upper', 'pelvis', [-0.053889023, 1.126, -0.097665613]],
  ['tail.4.lower', 'tail.4.upper', [-0.116182726, 0.671005632, -0.177973115]],
  ['tail.5.upper', 'pelvis', [-0.111682726, 1.126, -0.031223459]],
  ['tail.5.lower', 'tail.5.upper', [-0.207551403, 0.747896306, -0.044562391]],
  ['tail.6.upper', 'pelvis', [-0.122077335, 1.126, 0.048168353]],
  ['tail.6.lower', 'tail.6.upper', [-0.260060331, 0.664237379, 0.088803908]],
  ['tail.7.upper', 'pelvis', [-0.053027443, 1.126, 0.10197159]],
  ['tail.7.lower', 'tail.7.upper', [-0.096594553, 0.694868822, 0.153220694]],
  ['sash.0.top', 'pelvis', [-0.088927058, 1.125883379, 0.115235037]],
  ['sash.0.end', 'sash.0.top', [-0.175690008, 0.676390253, 0.148939984]],
  ['sash.1.top', 'pelvis', [-0.099945093, 1.125883379, 0.109026671]],
  ['sash.1.end', 'sash.1.top', [-0.18283675, 0.792990253, 0.119767339]],
  ['scarf.tail.0', 'neck', [0.045, 1.548, -0.068627946]],
  ['scarf.tail.1', 'neck', [0.043146478, 1.548, -0.068627946]],
  ['flask', 'pelvis', [0.119, 1.049, 0.101]],
] as const satisfies readonly (readonly [string, string | null, Vec3])[];
export type HunterBone = (typeof HUNTER_BIND)[number][0];
export const HUNTER_INDEX = Object.fromEntries(HUNTER_BIND.map(([n], i) => [n, i])) as Record<
  HunterBone,
  number
>;
export const HUNTER_PARENT = HUNTER_BIND.map(([, parent]) =>
  parent === null ? -1 : HUNTER_INDEX[parent],
);
export const HUNTER_SWORD = Object.freeze({
  main: [0, 1.367, 0] satisfies Vec3,
  support: [0, 1.481, 0] satisfies Vec3,
  bladeBase: [0, 1.257, 0] satisfies Vec3,
  tip: [0, 0, 0] satisfies Vec3,
  pommel: [0, 1.602, 0] satisfies Vec3,
});
export const HUNTER_PATHS: string[][] = [];
for (const [i, [name]] of HUNTER_BIND.entries()) {
  HUNTER_PATHS.push(HUNTER_PARENT[i] < 0 ? [name] : [...HUNTER_PATHS[HUNTER_PARENT[i]], name]);
}
export const HUNTER_WEAPON_PATH = [...HUNTER_PATHS[HUNTER_INDEX['hand.R']], 'greatsword'];
