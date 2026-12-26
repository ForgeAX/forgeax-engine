import { fishMouthAnchor } from '../geometry/fish-mesh.ts';
import type { FishMeshFamily } from '../shared/game-config.ts';
import { add, axisX, mul, multiply, pose, rig, rotate, segment, sub, type Pose, type Q4, type V3 } from './fishing-pose.ts';

// Fish meshes point along local +Z. Under gravity a fish suspended by its lip points up.
export const fishHangingRotation = axisX(-Math.PI / 2);

/** Apply each drag about the screen axes, keeping the current orientation through both poles. */
export function rotateInspection(current: Q4, yaw: number, pitch: number): Q4 {
  if (!yaw && !pitch) return current;
  const angle = Math.hypot(yaw, pitch);
  const scale = Math.sin(angle / 2) / angle;
  const delta: Q4 = [pitch * scale, yaw * scale, 0, Math.cos(angle / 2)];
  const rotation = multiply(delta, current);
  const length = Math.hypot(...rotation);
  return rotation.map(component => component / length) as Q4;
}

export const hookedTackleKeys = ['fishing_hook_leader', 'fishing_hook_shank',
  ...Array.from({ length: rig.detail.idleHookSegments }, (_, i) => `fishing_hook_arc_${i}`)];

export function fishMouthWorld(family: FishMeshFamily, fish: Pose): V3 {
  const local = fishMouthAnchor(family);
  const scaled: V3 = [local[0] * fish.scale[0], local[1] * fish.scale[1], local[2] * fish.scale[2]];
  return add(fish.pos, rotate(fish.quat, scaled));
}

/** A hooked fish pivots about its lips as the line pulls and the body twists. */
export function hookedFishPose(family: FishMeshFamily, mouth: V3, quat: Q4, size: number): Pose {
  return pose(sub(mouth, rotate(quat, mul(fishMouthAnchor(family), size))), quat, [size, size, size]);
}

const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const normalize = (a: V3): V3 => mul(a, 1 / Math.max(1e-6, Math.hypot(...a)));

/** A procedural J hook whose point enters the lip and whose eye connects to the bobber's leader. */
export function hookedTacklePoses(family: FishMeshFamily, fish: Pose, bobber: V3): Record<string, Pose> {
  const mouth = fishMouthWorld(family, fish);
  const pull = sub(bobber, mouth);
  const up: V3 = Math.hypot(...pull) > 1e-6 ? normalize(pull) : [0, 1, 0];
  const heading = rotate(fish.quat, [0, 0, 1]);
  let front = sub(heading, mul(up, dot(heading, up)));
  if (Math.hypot(...front) < 1e-6) {
    const right = rotate(fish.quat, [1, 0, 0]);
    front = sub(right, mul(up, dot(right, up)));
  }
  front = normalize(front);
  const [min, max] = rig.detail.hookedHookSizeRangeM;
  const size = Math.min(max!, Math.max(min!, fish.scale[0] * rig.detail.hookedHookSizePerFishLength));
  const radius = size * rig.detail.hookedHookRadiusRatio / rig.rope_mesh_radius_m;
  const point = (t: number): V3 => {
    const angle = t * Math.PI;
    return add(mouth, add(mul(front, size * 0.5 * (1 - Math.cos(angle))), mul(up, -size * 0.5 * Math.sin(angle))));
  };
  const shankBase = point(1);
  const eye = add(shankBase, mul(up, size));
  const out: Record<string, Pose> = {
    fishing_hook_leader: segment(bobber, eye, rig.line_radius_m / rig.rope_mesh_radius_m),
    fishing_hook_shank: segment(shankBase, eye, radius),
  };
  for (let i = 0; i < rig.detail.idleHookSegments; i++) {
    out[`fishing_hook_arc_${i}`] = segment(point(i / rig.detail.idleHookSegments), point((i + 1) / rig.detail.idleHookSegments), radius);
  }
  return out;
}
