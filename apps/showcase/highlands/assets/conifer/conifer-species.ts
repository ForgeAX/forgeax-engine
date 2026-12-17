// The conifer variants: one parameter set per mesh variant. A forest draws each variant as
// one instanced set, so these are the shapes a placement can choose between; per-instance
// scale, yaw and lean vary them further.
import type { V3 } from './conifer-math.ts';

export interface ConiferSpec {
  readonly name: string;
  /** Norway spruce (wide, swooping branches, hanging combs) or subalpine fir (narrow spire, flat sprays). */
  readonly species: 'spruce' | 'fir';
  readonly seed: number;
  /** Metres at instance scale 1. */
  readonly height: number;
  /** Fraction of the height where the live crown starts; below it only dead branches. */
  readonly crownBase: number;
  /** Longest live branch reach, metres (low in the crown). */
  readonly crownRadius: number;
  /** Envelope exponent: reach = radius * (1 - h)^taper over the live crown. Above 1: a spire. */
  readonly taper: number;
  /** Metres between branch whorls (one year of leader growth). */
  readonly whorlSpacing: number;
  readonly branchesPerWhorl: readonly [number, number];
  /** 0..1: how far branches sag before their tips turn up (spruce swoop). */
  readonly droop: number;
  /** 0..1: density of pendulous comb sprays hanging under the branches. */
  readonly comb: number;
  /** Probability a single branch is missing: light through the crown. */
  readonly missing: number;
  /** Probability a whole whorl is thinned to one or two branches. */
  readonly gaps: number;
  /** 0..1: density of dead branches on the bare trunk below the crown. */
  readonly deadBranches: number;
  /** Metres the leader leans off the base axis. */
  readonly lean: number;
  /** Foliage colour multiplier (linear): per-variant colour variation. */
  readonly tint: V3;
  /** Multiplier on spray card size. */
  readonly sprayScale: number;
  /** Trunk radius at breast height, metres. */
  readonly trunkRadius: number;
}

export const CONIFER_SPECS: readonly ConiferSpec[] = Object.freeze([
  // Open-grown Norway spruce: crown to the ground, broad skirt, long hanging combs.
  { name: 'spruce-open', species: 'spruce', seed: 1103, height: 19, crownBase: 0.07, crownRadius: 4.44, taper: 0.92, whorlSpacing: 0.55, branchesPerWhorl: [5, 7], droop: 0.75, comb: 0.65, missing: 0.07, gaps: 0.06, deadBranches: 0.4, lean: 0.25, tint: [1, 1, 1], sprayScale: 1, trunkRadius: 0.26 },
  // Forest-grown spruce: the lower third bare but for dead branches; light between the trunks.
  { name: 'spruce-forest', species: 'spruce', seed: 2207, height: 25, crownBase: 0.26, crownRadius: 3.96, taper: 0.95, whorlSpacing: 0.6, branchesPerWhorl: [4, 6], droop: 0.7, comb: 0.75, missing: 0.12, gaps: 0.12, deadBranches: 1, lean: 0.45, tint: [0.92, 0.97, 0.95], sprayScale: 1.05, trunkRadius: 0.3 },
  // Tall old spruce, high narrow crown with ragged gaps.
  { name: 'spruce-tall', species: 'spruce', seed: 3301, height: 29, crownBase: 0.34, crownRadius: 3.72, taper: 1.0, whorlSpacing: 0.65, branchesPerWhorl: [4, 6], droop: 0.8, comb: 0.8, missing: 0.16, gaps: 0.16, deadBranches: 0.9, lean: 0.7, tint: [0.88, 0.94, 0.92], sprayScale: 1.1, trunkRadius: 0.34 },
  // Young spruce: full to the ground, denser, brighter.
  { name: 'spruce-young', species: 'spruce', seed: 4409, height: 11, crownBase: 0.03, crownRadius: 3.00, taper: 0.95, whorlSpacing: 0.45, branchesPerWhorl: [5, 7], droop: 0.45, comb: 0.3, missing: 0.05, gaps: 0.03, deadBranches: 0.25, lean: 0.15, tint: [1.08, 1.06, 0.98], sprayScale: 0.85, trunkRadius: 0.15 },
  // Subalpine fir: narrow spire, short flat branches, dense to the top.
  { name: 'fir-spire', species: 'fir', seed: 5501, height: 20, crownBase: 0.12, crownRadius: 2.40, taper: 1.15, whorlSpacing: 0.45, branchesPerWhorl: [4, 6], droop: 0.3, comb: 0, missing: 0.06, gaps: 0.05, deadBranches: 0.5, lean: 0.2, tint: [0.95, 0.98, 1.04], sprayScale: 0.85, trunkRadius: 0.22 },
  // Forest fir: spire high on a bare trunk.
  { name: 'fir-forest', species: 'fir', seed: 6607, height: 24, crownBase: 0.3, crownRadius: 2.40, taper: 1.2, whorlSpacing: 0.5, branchesPerWhorl: [4, 5], droop: 0.35, comb: 0, missing: 0.11, gaps: 0.1, deadBranches: 1, lean: 0.4, tint: [0.9, 0.95, 1.0], sprayScale: 0.9, trunkRadius: 0.26 },
] satisfies ConiferSpec[]);

export const CONIFER_VARIANTS = CONIFER_SPECS.length;
