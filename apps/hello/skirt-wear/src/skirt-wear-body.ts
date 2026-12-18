/**
 * Continuous procedural mannequin geometry and analytic pose bounds.
 * Display and collision share the same cross-section formulas at different resolutions.
 */

export interface BodyPose {
  readonly kind: string;
  readonly x: number;
  readonly z: number;
  readonly yaw: number;
  readonly left: number;
  readonly right: number;
}

export type RingProfile = readonly (readonly [number, number, number])[];

export interface BodyProfiles {
  readonly torso: readonly RingProfile[];
  readonly leg: readonly RingProfile[];
}

interface CrossSection {
  readonly rx: number;
  readonly rz: number;
  readonly cz: number;
}

interface TubeRing {
  readonly y: number;
  readonly rx: number;
  readonly rz: number;
  readonly cx: number;
  readonly cz: number;
}

const LEG_PROFILE: readonly (readonly [number, number, number, number])[] = [
  [0.0, 0.046, 0.053, -0.006],
  [0.12, 0.054, 0.06, -0.008],
  [0.24, 0.074, 0.082, -0.013],
  [0.36, 0.076, 0.083, -0.011],
  [0.48, 0.068, 0.076, 0.004],
  [0.56, 0.073, 0.08, 0.011],
  [0.65, 0.082, 0.088, 0.006],
  [0.78, 0.1, 0.106, 0.002],
  [0.9, 0.114, 0.118, -0.002],
  [1.0, 0.122, 0.124, -0.004],
];

export const LEG_X = 0.112;
export const ANKLE_Y = 0.02;
export const GROIN_Y = 0.94;
/** Widest pelvis ring. Below this the torso mesh has ended and the legs take over. */
export const HIP_Y = 0.86;

/** Pelvis through shoulder to neck. The widest hip ring bridges both thighs so cloth cannot slip between them. */
const TORSO_KEYS: readonly (readonly [number, number, number])[] = [
  [HIP_Y, 0.252, 0.148],
  [1.0, 0.198, 0.128],
  [1.14, 0.164, 0.112],
  [1.34, 0.152, 0.108],
  [1.5, 0.178, 0.12],
  [1.6, 0.196, 0.112],
  [1.68, 0.07, 0.064],
  [1.78, 0.052, 0.05],
];

export const HEAD = { y: 1.9, z: 0.01, radius: 0.108 } as const;

/** Cloth particle shell. The pack writes these onto the soft body. */
export const CLOTH_SURFACE_RADIUS = 0.008;
export const CLOTH_CONTACT_SKIN = 0.004;

function smooth(t: number): number {
  return t * t * (3 - 2 * t);
}

function legProfile(t: number): CrossSection {
  const tc = Math.max(0, Math.min(1, t));
  let i = 0;
  while (i < LEG_PROFILE.length - 2 && tc > (LEG_PROFILE[i + 1]?.[0] ?? 1)) i += 1;
  const a = LEG_PROFILE[i] ?? LEG_PROFILE[0]!;
  const b = LEG_PROFILE[i + 1] ?? a;
  const s = smooth((tc - a[0]) / Math.max(1e-6, b[0] - a[0]));
  return {
    rx: a[1] + (b[1] - a[1]) * s,
    rz: a[2] + (b[2] - a[2]) * s,
    cz: a[3] + (b[3] - a[3]) * s,
  };
}

function torsoSection(y: number): CrossSection {
  const first = TORSO_KEYS[0]!;
  const last = TORSO_KEYS[TORSO_KEYS.length - 1]!;
  const yc = Math.max(first[0], Math.min(last[0], y));
  let i = 0;
  while (i < TORSO_KEYS.length - 2 && yc > (TORSO_KEYS[i + 1]?.[0] ?? last[0])) i += 1;
  const a = TORSO_KEYS[i] ?? first;
  const b = TORSO_KEYS[i + 1] ?? a;
  const s = smooth((yc - a[0]) / Math.max(1e-6, b[0] - a[0]));
  return {
    rx: a[1] + (b[1] - a[1]) * s,
    rz: a[2] + (b[2] - a[2]) * s,
    cz: 0,
  };
}

/** Horizontal torso cross-section radii at a given height (clamped to torso range). */
export function bodySection(y: number): { readonly rx: number; readonly rz: number } {
  const s = torsoSection(y);
  return { rx: s.rx, rz: s.rz };
}

function sampleTubeProfiles(
  rows: number,
  cols: number,
  sample: (v: number) => TubeRing,
): RingProfile[] {
  const profiles: RingProfile[] = [];
  for (let j = 0; j <= rows; j += 1) {
    const ring = sample(j / rows);
    const loop: [number, number, number][] = [];
    for (let i = 0; i < cols; i += 1) {
      const ang = (i / cols - 0.5) * Math.PI * 2;
      loop.push([
        ring.cx + ring.rx * Math.sin(ang),
        ring.y,
        ring.cz + ring.rz * Math.cos(ang),
      ]);
    }
    profiles.push(loop);
  }
  return profiles;
}

function torsoSample(v: number): TubeRing {
  const y0 = TORSO_KEYS[0]![0];
  const y1 = TORSO_KEYS[TORSO_KEYS.length - 1]![0];
  const y = y0 + (y1 - y0) * v;
  const s = torsoSection(y);
  return { y, rx: s.rx, rz: s.rz, cx: 0, cz: s.cz };
}

function legSampleLocal(v: number): TubeRing {
  const p = legProfile(v);
  const y = ANKLE_Y + (GROIN_Y - ANKLE_Y) * v;
  return { y: y - GROIN_Y, rx: p.rx, rz: p.rz, cx: 0, cz: p.cz };
}

/** Builds closed horizontal ring profiles for torso (character-root space) and leg (hip-local space). */
export function buildBodyProfiles(cols = 24, legRows = 20, torsoRows = 16): BodyProfiles {
  return {
    torso: sampleTubeProfiles(torsoRows, cols, torsoSample),
    leg: sampleTubeProfiles(legRows, cols, legSampleLocal),
  };
}

/**
 * One kinematic capsule on the pelvis/waist or a leg (PhysicsAsset-style compact rig).
 * Torso capsules sit in character-root space and lie horizontally along X to match the
 * elliptical pelvis/waist cross-section. Leg capsules sit in hip-local space (+Y axis).
 */
export interface FitCapsule {
  readonly id: string;
  readonly limb: 'torso' | 'left' | 'right';
  readonly axis: 'x' | 'y';
  readonly local: readonly [number, number, number];
  readonly radius: number;
  readonly halfHeight: number;
}

/**
 * Compact 8-capsule lower-body collision rig (2 horizontal torso capsules + 3 tapered capsules per leg).
 * Matches the elliptical pelvis/waist and thigh/calf/shin silhouette while staying clear of the waist pin band.
 */
export const FIT_CAPSULES: readonly FitCapsule[] = [
  { id: 'pelvis', limb: 'torso', axis: 'x', local: [0, 0.885, 0], radius: 0.155, halfHeight: 0.105 },
  { id: 'waist', limb: 'torso', axis: 'x', local: [0, 0.995, 0], radius: 0.125, halfHeight: 0.072 },
  ...(['left', 'right'] as const).flatMap((limb): FitCapsule[] => {
    const side = limb === 'left' ? 'l' : 'r';
    return [
      { id: `thigh-${side}`, limb, axis: 'y', local: [0, -0.15, 0.001], radius: 0.132, halfHeight: 0.15 },
      { id: `calf-${side}`, limb, axis: 'y', local: [0, -0.47, 0.004], radius: 0.098, halfHeight: 0.18 },
      { id: `shin-${side}`, limb, axis: 'y', local: [0, -0.78, -0.009], radius: 0.088, halfHeight: 0.15 },
    ];
  }),
];

/** Local rest orientation for a capsule (`+Y` default; horizontal `'x'` rotates +90° around Z). */
export function fitCapsuleRestQuat(cap: FitCapsule): readonly [number, number, number, number] {
  return cap.axis === 'x' ? [0, 0, Math.SQRT1_2, Math.SQRT1_2] : [0, 0, 0, 1];
}

/** Rest-pose center. Yaw and leg swing are applied later in `placeBody`. */
export function fitCapsuleRest(cap: FitCapsule): readonly [number, number, number] {
  if (cap.limb === 'torso') return cap.local;
  const side = cap.limb === 'left' ? -1 : 1;
  return [side * LEG_X + cap.local[0], GROIN_Y + cap.local[1], cap.local[2]];
}
