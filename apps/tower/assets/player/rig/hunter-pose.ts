import {
  HUNTER_BIND,
  HUNTER_INDEX as I,
  HUNTER_PARENT,
  HUNTER_SWORD,
  type HunterBone,
} from '../contracts/hunter-bind.ts';
import type { PlayerActionState } from '../contracts/combat-contract.ts';
import type { QuatTuple as Q, Vec3 as V } from '../contracts/package-guids.ts';
import {
  PLAYER_JOINT_BY_NAME as controlBind,
  type PlayerJointName,
} from '../contracts/rig-contract.ts';
import type { EvaluatedSkeletonPose } from './anim-blender.ts';
import {
  QUAT_IDENTITY as id,
  quatConjugate as inverse,
  quatFromAxisAngle as axis,
  quatFromBasis as basis,
  quatMultiply as qmul,
  quatNormalize,
  quatRotateVec3 as turn,
  quatSlerp as slerp,
  solveTwoBoneIk,
  vec3Add as add,
  vec3Sub as sub,
  vec3Scale as mul,
  vec3Dot as dot,
  vec3Cross as cross,
  vec3Normalize as unit,
  vec3Distance as dist,
  vec3Length as len,
  vec3Lerp as lerp,
} from './two-bone-ik.ts';

export interface HunterTransform {
  pos: V;
  rot: Q;
}
export interface HunterPose {
  /** Parallel arrays in the mesh's actual weighted palette order. */
  world: HunterTransform[];
  local: HunterTransform[];
  sword: HunterTransform;
  swordInHand: HunterTransform;
  bladeBase: V;
  bladeTip: V;
  mainGrip: V;
  supportGrip: V;
  mainError: number;
  supportError: number;
  supportWeight: number;
}
const clamp = (n: number, l = 0, h = 1) => Math.min(h, Math.max(l, n));
const ease = (t: number) => {
  const v = clamp(t);
  return v * v * (3 - 2 * v);
};
const zero: V = [0, 0, 0],
  up: V = [0, 1, 0],
  right: V = [1, 0, 0];
const bp = (n: HunterBone): V => HUNTER_BIND[I[n]][2];
const offsets = HUNTER_BIND.map((b, i) =>
  HUNTER_PARENT[i] < 0 ? zero : sub(b[2], HUNTER_BIND[HUNTER_PARENT[i]][2]),
);
export const transformPoint = (t: HunterTransform, v: V): V => add(t.pos, turn(t.rot, v));
export function relativePose(parent: HunterTransform, child: HunterTransform): HunterTransform {
  const q = inverse(parent.rot);
  return { pos: turn(q, sub(child.pos, parent.pos)), rot: quatNormalize(qmul(q, child.rot)) };
}
function shortest(a: V, b: V): Q {
  const u = unit(a),
    v = unit(b),
    d = dot(u, v);
  if (d < -0.99998) return axis(unit(cross(u, Math.abs(u[0]) < 0.8 ? right : up)), Math.PI);
  const c = cross(u, v);
  return quatNormalize([c[0], c[1], c[2], 1 + d]);
}
const aim = (base: Q, rest: V, dir: V): Q =>
  quatNormalize(qmul(shortest(turn(base, rest), dir), base));
const torso: readonly (readonly [HunterBone, PlayerJointName])[] = [
  ['pelvis', 'pelvis'],
  ['spine', 'spine_01'],
  ['chest', 'spine_02'],
  ['neck', 'neck'],
  ['head', 'head'],
  ['clavicle.R', 'clavicle_r'],
  ['clavicle.L', 'clavicle_l'],
];
const sideNames = (s: 1 | -1): 'L' | 'R' => (s === 1 ? 'L' : 'R');
const gripOffset = (s: number): V => [-s * 0.004, -0.066, -0.006];
export const hunterPalmPoint = (p: HunterPose, s: 1 | -1) =>
  transformPoint(p.world[I[`hand.${sideNames(s)}`]], gripOffset(s));
const localOffsets = { main: HUNTER_SWORD.main, support: HUNTER_SWORD.support };
const gripSpacing = localOffsets.support[1] - localOffsets.main[1];
const swordFlip: Q = [0, 0, 1, 0]; // display model: point down along -Y. Action-space blade: +Y.
const gripClose = (v: V, c: V, r: number): V =>
  dist(v, c) <= r ? v : add(c, mul(unit(sub(v, c)), r));
/** Nearest point in the intersection of two arm-reach spheres; avoids stretching either arm. */
function bothReach(goal: V, a: V, ra: number, b: V, rb: number): V {
  const ga = gripClose(goal, a, ra);
  if (dist(ga, b) <= rb) return ga;
  const gb = gripClose(goal, b, rb);
  if (dist(gb, a) <= ra) return gb;
  const d = dist(a, b);
  if (d < 1e-8) return gripClose(goal, a, Math.min(ra, rb));
  const ab = mul(sub(b, a), 1 / d),
    along = (ra * ra - rb * rb + d * d) / (2 * d),
    cc = add(a, mul(ab, along));
  const v = sub(goal, cc),
    plane = sub(v, mul(ab, dot(v, ab)));
  return add(
    cc,
    mul(
      unit(plane, unit(cross(ab, Math.abs(ab[1]) < 0.9 ? up : right))),
      Math.sqrt(Math.max(0, ra * ra - along * along)),
    ),
  );
}
// The hilt crosses the row of knuckles (thumb toward guard). Palms face inwards;
// rotation about the grip is authored in weapon space, including blade roll.
function handFrame(s: 1 | -1): Q {
  const w = unit([s * 0.58, 0, -0.815]),
    n = unit([s * 0.815, 0, 0.58]),
    src = basis(w, n, cross(w, n));
  const wt: V = [0, -1, 0],
    nt = unit([s * 0.88, 0, 0.475]),
    dst = basis(wt, nt, cross(wt, nt));
  return quatNormalize(qmul(dst, inverse(src)));
}
const gripFrames = [handFrame(-1), handFrame(1)];
const bootMarkers: readonly V[] = [
  [-0.035, -0.097, -0.068],
  [0.035, -0.097, -0.068],
  [-0.038, -0.092, 0.107],
  [0.038, -0.092, 0.107],
];
type PoseChild = (name: HunterBone, rotation: Q, local?: boolean) => void;

function fitGroundedTorso(
  j: EvaluatedSkeletonPose['joints'],
  state: PlayerActionState,
  w: HunterTransform[],
  child: PoseChild,
): void {
  for (const [name, old] of torso) {
    child(name, j[old].rot);
    if (name === 'pelvis')
      w[I[name]].pos = add(
        j.pelvis.pos,
        turn(j.root.rot, sub(bp('pelvis'), controlBind.pelvis.restPos)),
      );
  }
  let floor = Infinity;
  for (const s of [-1, 1] as const) {
    const q = sideNames(s),
      v = s > 0 ? 'l' : 'r';
    for (const [b, end, old, oldEnd] of [
      [`thigh.${q}`, `shin.${q}`, `thigh_${v}`, `calf_${v}`],
      [`shin.${q}`, `foot.${q}`, `calf_${v}`, `foot_${v}`],
    ] as const) {
      child(b, aim(j[old].rot, sub(bp(end), bp(b)), sub(j[oldEnd].pos, j[old].pos)));
    }
    child(`foot.${q}`, j[`foot_${v}`].rot);
    for (const v of bootMarkers) floor = Math.min(floor, transformPoint(w[I[`foot.${q}`]], v)[1]);
  }
  // Keep the actual outsole on the KCC surface. During jumps/rolls retain positive clearance.
  const free =
    state === 'roll' || state === 'backstep' || state === 'death' || state === 'backstep_r1';
  if (state === 'roll' || state === 'death')
    floor = Math.min(floor, w[I.head].pos[1] - 0.14, w[I.chest].pos[1] - 0.13);
  const dh = clamp(j.root.pos[1] - floor, free ? 0 : -0.12, free ? 0.3 : 0.19);
  // Root stays at the KCC origin; correction becomes pelvis translation in the local pose.
  for (let i = 1; i < w.length; i++) if (w[i]) w[i].pos = add(w[i].pos, [0, dh, 0]);
}

function safeSwordDirection(
  state: 'guard_break' | 'death',
  root: HunterTransform,
  head: HunterTransform,
  axisUp: V,
  main: V,
): V | undefined {
  if (state === 'death') {
    const lim = clamp((root.pos[1] + 0.018 - main[1]) / HUNTER_SWORD.main[1], -0.99, 0.99);
    if (axisUp[1] >= lim - 0.0001) return undefined;
    const horizontal = unit([axisUp[0], 0, axisUp[2]], turn(root.rot, [-1, 0, 0]));
    return add(mul(horizontal, Math.sqrt(1 - lim * lim)), [0, lim, 0]);
  }
  const face = transformPoint(head, [0, 0.065, 0]),
    t = clamp(dot(sub(face, main), axisUp), 0.11, 1.367);
  const away = sub(add(main, mul(axisUp, t)), face),
    missing = 0.147 - len(away);
  if (missing < 0.0001) return undefined;
  const safe = unit(sub(away, mul(axisUp, dot(away, axisUp))), turn(root.rot, [0, 0, 1]));
  return unit(add(axisUp, mul(safe, missing / Math.max(0.12, t))));
}

function poseCloth(
  j: EvaluatedSkeletonPose['joints'],
  state: PlayerActionState,
  phase: number,
  w: HunterTransform[],
  child: PoseChild,
): void {
  // Panel chains take the pushing leg on their own side; the back gores and scarf
  // inherit the controller's damped secondary motion. All pivots keep their rest spacing.
  const tuck = state === 'roll' ? Math.sin(Math.PI * clamp(phase)) : 0;
  for (let i = I['tail.0.upper']; i < HUNTER_BIND.length; i++) {
    const [name, parent, p] = HUNTER_BIND[i];
    if (parent === null || name === 'flask') continue;
    if (name.startsWith('scarf')) {
      child(name, slerp(id, j.cloak_02.localRot, 0.38), true);
      continue;
    }
    const upper = name.endsWith('upper') || name.endsWith('top'),
      side = p[0] >= 0 ? 'L' : 'R';
    const leg = w[I[`thigh.${side}`]],
      legLocal = qmul(inverse(w[I.pelvis].rot), leg.rot),
      dir = turn(legLocal, [0, -1, 0]);
    const radial = unit([p[0], 0, p[2]]),
      pressure = clamp((dir[0] * radial[0] + dir[2] * radial[2]) * 1.45);
    const follow = upper ? clamp(0.11 + pressure * 0.68 + tuck * 0.3) : 0.035 + pressure * 0.085;
    const drape = slerp(
      id,
      upper ? j.cloak_01.localRot : j.cloak_02.localRot,
      (upper ? 0.33 : 0.57) * (0.64 - 0.26 * radial[2]),
    );
    const curl = axis([radial[2], 0, -radial[0]], -tuck * (upper ? 0.38 : 0.28));
    child(name, qmul(qmul(slerp(id, legLocal, follow), drape), curl), true);
  }
}

export function retargetHunter(
  src: EvaluatedSkeletonPose,
  state: PlayerActionState,
  phase = 0,
): HunterPose {
  const j = src.joints,
    w: HunterTransform[] = new Array(HUNTER_BIND.length);
  const get = (name: HunterBone) => w[I[name]];
  const set = (name: HunterBone, t: HunterTransform) => {
    w[I[name]] = t;
  };
  const child = (name: HunterBone, q: Q, local = false) => {
    const i = I[name],
      p = w[HUNTER_PARENT[i]];
    w[i] = { pos: transformPoint(p, offsets[i]), rot: local ? qmul(p.rot, q) : q };
  };
  set('root', { pos: j.root.pos, rot: j.root.rot });
  fitGroundedTorso(j, state, w, child);
  const mainShoulder = transformPoint(get('clavicle.R'), offsets[I['upperarm.R']]);
  const reachScale =
    (dist(bp('upperarm.R'), bp('forearm.R')) + dist(bp('forearm.R'), bp('hand.R'))) /
    (dist(controlBind.upperarm_r.restPos, controlBind.forearm_r.restPos) +
      dist(controlBind.forearm_r.restPos, controlBind.hand_r.restPos));
  let wanted = add(mainShoulder, mul(sub(j.weapon_r.pos, j.upperarm_r.pos), reachScale));
  let weaponRot = j.weapon_r.rot;
  if (state === 'death') {
    // Keep the sword alongside the falling body instead of driving it through the floor.
    const settle = ease((phase - 0.28) / 0.48),
      d = turn(weaponRot, up),
      out = turn(j.root.rot, unit([-0.83, 0, 0.56]));
    const pitch = clamp((j.root.pos[1] + 0.035 - wanted[1]) / HUNTER_SWORD.main[1], -0.88, 0.1);
    const flat = add(mul(out, Math.sqrt(1 - pitch * pitch)), [0, pitch, 0]);
    weaponRot = slerp(weaponRot, qmul(shortest(d, flat), weaponRot), settle);
  }
  if (state === 'guard_break') {
    const d = turn(weaponRot, up),
      head = transformPoint(get('head'), [0, 0.06, 0]),
      t = clamp(dot(sub(head, wanted), d), 0.11, 1.36);
    const proximity = dist(head, add(wanted, mul(d, t)));
    wanted = add(wanted, turn(j.root.rot, mul([-0.1, 0, 0.14], ease((0.2 - proximity) / 0.14))));
  }
  let axisUp = turn(weaponRot, up);
  const sw = src.leftHandIkWeight;
  // The vial and ferrules form one weighted accessory. Its belt loop stays on the hip.
  child('flask', id, true);
  const belt = get('flask');
  const drink = state === 'estus_drink',
    lift = drink ? ease((phase - 0.15) / 0.25) * (1 - ease((phase - 0.62) / 0.2)) : 0;
  const carry = drink ? ease((phase - 0.12) / 0.035) * (1 - ease((phase - 0.82) / 0.04)) : 0;
  const sipRot = qmul(get('head').rot, qmul(axis([1, 0, 0], -1.89), axis([0, 0, 1], 0.21)));
  const vialRot = slerp(belt.rot, sipRot, lift),
    mouth = transformPoint(get('head'), [0.012, 0.012, 0.094]);
  const vialCenter = add(
    lerp(belt.pos, sub(mouth, turn(sipRot, [0, 0.05, 0])), lift),
    turn(j.root.rot, mul([0.083, 0, 0.05], Math.sin(Math.PI * lift))),
  );
  const arms = ([-1, 1] as const).map((s, si) => {
    const q = sideNames(s),
      v = s > 0 ? 'l' : 'r',
      u = `upperarm.${q}` as const,
      l = `forearm.${q}` as const,
      h = `hand.${q}` as const;
    const srcU = j[`upperarm_${v}`],
      srcL = j[`forearm_${v}`],
      srcH = j[`hand_${v}`];
    child(u, srcU.rot);
    const a = get(u).pos,
      d1 = sub(bp(l), bp(u)),
      d2 = sub(bp(h), bp(l)),
      l1 = len(d1),
      l2 = len(d2);
    const r = qmul(weaponRot, gripFrames[si]),
      center = add(a, turn(r, gripOffset(s)));
    const fkU = aim(srcU.rot, d1, sub(srcL.pos, srcU.pos)),
      fkL = aim(srcL.rot, d2, sub(srcH.pos, srcL.pos));
    return {
      s,
      q,
      v,
      u,
      l,
      h,
      srcU,
      srcL,
      srcH,
      a,
      d1,
      d2,
      l1,
      l2,
      r,
      center,
      fkU,
      fkL,
      reach: l1 + l2 - 0.0015,
    };
  });
  const [R, L] = arms;
  const place = () => {
    axisUp = turn(weaponRot, up);
    for (const [i, a] of arms.entries()) {
      a.r = qmul(weaponRot, gripFrames[i]);
      a.center = add(a.a, turn(a.r, gripOffset(a.s)));
    }
    const rightOnly = gripClose(wanted, R.center, R.reach),
      dual = bothReach(wanted, R.center, R.reach, add(L.center, mul(axisUp, gripSpacing)), L.reach);
    return lerp(rightOnly, dual, sw);
  };
  let main = place();
  if (state === 'guard_break' || state === 'death') {
    // Correct against the *reachable* primary grip, which can differ from the authored goal.
    // Re-fit the two wrists after changing the sword approach; no sliding hilt or longer arms.
    for (let k = 0; k < 5; k++) {
      const next = safeSwordDirection(state, j.root, get('head'), axisUp, main);
      if (next === undefined) break;
      weaponRot = quatNormalize(qmul(shortest(axisUp, next), weaponRot));
      main = place();
    }
  }
  const support = sub(main, mul(axisUp, gripSpacing));
  for (const a of arms) {
    const { s, q, u, l, h, fkU, fkL } = a,
      usingVial = s > 0 && drink,
      wt = s < 0 || usingVial ? 1 : sw;
    const r = usingVial ? slerp(a.r, qmul(vialRot, gripFrames[1]), 1 - sw) : a.r;
    const target = s < 0 ? main : usingVial ? lerp(support, vialCenter, 1 - sw) : support;
    const wrist = sub(target, turn(r, gripOffset(s)));
    const pole = add(sub(a.srcL.pos, a.srcU.pos), turn(j.root.rot, [s * 0.095, -0.036, -0.07]));
    const ik = solveTwoBoneIk({
      rootPos: a.a,
      targetPos: wrist,
      poleDir: pole,
      upperLengthM: a.l1,
      lowerLengthM: a.l2,
      upperRestVec: a.d1,
      lowerRestVec: a.d2,
      weight: 1,
    });
    // Keep the source segment twist so bracers and shoulder plates do not spin about the solved limb.
    get(u).rot = slerp(fkU, aim(fkU, a.d1, sub(ik.elbowPos, a.a)), wt);
    child(l, slerp(fkL, aim(fkL, a.d2, sub(ik.endPos, ik.elbowPos)), wt));
    child(h, slerp(a.srcH.rot, r, wt));
    const curlWeight = usingVial ? sw + 0.74 * carry * (1 - sw) : wt;
    const widthAxis: V = [s * 0.58, 0, -0.815];
    for (const k of [0, 1, 2, 3] as const) {
      child(`finger${k}.${q}`, axis(widthAxis, s * (0.1 + curlWeight * (0.88 + 0.087 * k))), true);
      child(
        `finger${k}.tip.${q}`,
        axis(widthAxis, s * (0.1 + curlWeight * (1.08 + 0.042 * k))),
        true,
      );
    }
    child(
      `thumb.${q}`,
      qmul(axis([0, -1, 0], -s * 0.66 * curlWeight), axis(widthAxis, s * 0.66 * curlWeight)),
      true,
    );
  }
  if (drink)
    set('flask', {
      pos: lerp(belt.pos, transformPoint(get('hand.L'), gripOffset(1)), carry),
      rot: slerp(belt.rot, vialRot, carry),
    });
  poseCloth(j, state, phase, w, child);
  const modelRot = qmul(weaponRot, swordFlip),
    sword = { pos: sub(main, turn(modelRot, HUNTER_SWORD.main)), rot: modelRot };
  const local = w.map((t, i) => (i === 0 ? t : relativePose(w[HUNTER_PARENT[i]], t)));
  return {
    world: w,
    local,
    sword,
    swordInHand: relativePose(get('hand.R'), sword),
    bladeBase: transformPoint(sword, HUNTER_SWORD.bladeBase),
    bladeTip: transformPoint(sword, HUNTER_SWORD.tip),
    mainGrip: main,
    supportGrip: support,
    mainError: dist(transformPoint(get('hand.R'), gripOffset(-1)), main),
    supportError: dist(transformPoint(get('hand.L'), gripOffset(1)), support),
    supportWeight: sw,
  };
}
