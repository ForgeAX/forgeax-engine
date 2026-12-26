import { GameConfig } from '../shared/game-config.ts';

export type V3 = [number, number, number];
export type Q4 = [number, number, number, number];
export type Pose = { pos: V3; quat: Q4; scale: V3 };
export const rig = GameConfig.fishing;
export const v3 = (v: ArrayLike<number>): V3 => [v[0]!, v[1]!, v[2]!];
export const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const mul = (v: V3, s: number): V3 => [v[0] * s, v[1] * s, v[2] * s];
export const sub = (a: V3, b: V3): V3 => add(a, mul(b, -1));
const dot = (a: V3, b: V3): number => a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
const nrm = (v: V3): V3 => { const l=Math.hypot(...v)||1; return [v[0]/l,v[1]/l,v[2]/l]; };
const cross = (a: V3, b: V3): V3 => [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]];
export const rotate = (q: Q4, v: V3): V3 => {
  const t = mul(cross([q[0], q[1], q[2]], v), 2);
  return add(v, add(mul(t, q[3]), cross([q[0], q[1], q[2]], t)));
};
export const conjugate = (q: Q4): Q4 => [-q[0], -q[1], -q[2], q[3]];
export const axisX = (r: number): Q4 => [Math.sin(r / 2), 0, 0, Math.cos(r / 2)];
export function multiply(a: Q4, b: Q4): Q4 {
  return [a[3]*b[0]+a[0]*b[3]+a[1]*b[2]-a[2]*b[1],
    a[3]*b[1]-a[0]*b[2]+a[1]*b[3]+a[2]*b[0],
    a[3]*b[2]+a[0]*b[1]-a[1]*b[0]+a[2]*b[3],
    a[3]*b[3]-a[0]*b[0]-a[1]*b[1]-a[2]*b[2]];
}
export const pose = (pos: V3, quat: Q4 = [0, 0, 0, 1], scale: V3 = [1, 1, 1]): Pose => ({ pos, quat, scale });
export function segment(a: V3, b: V3, radius: number): Pose {
  const d = sub(b, a), length = Math.hypot(...d);
  const n = length > 0 ? mul(d, 1 / length) : [0, 1, 0] as V3;
  const q: Q4 = n[1] < -0.999999 ? [1, 0, 0, 0] : [n[2], 0, -n[0], 1 + n[1]];
  const ql = Math.hypot(...q);
  return pose(mul(add(a, b), 0.5), q.map(v => v / ql) as Q4, [radius, length, radius]);
}
export function rodPoint(s: number, bend: number, lateral = 0): V3 {
  const cos = Math.cos(rig.rod_pitch_rad), sin = Math.sin(rig.rod_pitch_rad);
  const direction: V3 = [0, cos, sin];
  const deflection = Math.hypot(bend, lateral);
  if (s <= 0 || deflection < 1e-6) return mul(direction, s);
  // Bend the blank along an arc in the force plane, keeping its length constant.
  const curvature = 2 * deflection / (rig.rod_end_m ** 2);
  const angle = curvature * s;
  const normal: V3 = [lateral / deflection, sin * bend / deflection, -cos * bend / deflection];
  return add(mul(direction, Math.sin(angle) / curvature), mul(normal, (1 - Math.cos(angle)) / curvature));
}
export function guidePoint(s: number, bend: number, lateral = 0): V3 {
  return add(rodPoint(s,bend,lateral),[0,-rig.guide_offset_m,0]);
}
function grip(target: V3, side: 1 | -1, flex = 0): Pose {
  const dir = rotate(axisX(rig.rod_pitch_rad), [0, 1, 0]);
  const left: V3 = [-1, 0, 0], up = cross(dir, left);
  // 右手网格拇指在局部 +X，镜像左手在局部 -X；先求两侧共同的「上方+身体内侧」方向，再按网格镜像设置 X 轴。
  const thumbDirection = nrm(add(add(up, mul(left, side * 0.62)), [0, 0, 0.48]));
  const x = mul(thumbDirection, side);
  // 手背朝相机，掌心朝鱼竿；在拇指轴正交平面内构造正交基，避免旧的近90° roll 把手背翻到侧面。
  const dorsal: V3 = [0, 0.18, 1];
  const z = nrm(sub(dorsal, mul(x, dot(dorsal, x))));
  const y = nrm(cross(z, x));
  // 适度绕拇指轴旋转，让四指扣住竿/摇柄；拇指轴本身保持向上，不再用近90度滚转翻手背。
  const handRoll = Math.sign(-rig.grip_roll_rad) * 0.65 * side;
  const c = Math.cos(handRoll), s = Math.sin(handRoll);
  const yy = add(mul(y, c), mul(z, s)), zz = add(mul(z, c), mul(y, -s));
  const m00=x[0], m11=yy[1], m22=zz[2], tr=m00+m11+m22;
  let q: Q4;
  if (tr > 0) { const r=Math.sqrt(1+tr)*2; q=[(yy[2]-zz[1])/r,(zz[0]-x[2])/r,(x[1]-yy[0])/r,r/4]; }
  else if (m00 > m11 && m00 > m22) { const r=Math.sqrt(1+m00-m11-m22)*2; q=[r/4,(yy[0]+x[1])/r,(zz[0]+x[2])/r,(yy[2]-zz[1])/r]; }
  else if (m11 > m22) { const r=Math.sqrt(1+m11-m00-m22)*2; q=[(yy[0]+x[1])/r,r/4,(zz[1]+yy[2])/r,(zz[0]-x[2])/r]; }
  else { const r=Math.sqrt(1+m22-m00-m11)*2; q=[(zz[0]+x[2])/r,(zz[1]+yy[2])/r,r/4,(x[1]-yy[0])/r]; }
  q = multiply(q,axisX(flex));
  return pose(sub(target, rotate(q, v3(side===1?rig.grip_local:rig.detail.leftGrip))), q);
}
export type FishingPoseMotion = { support?:number; steer?:number; lateralBend?:number };
export function fishingPose(pitch: number, sway: number, bend: number, crank: number, motion: FishingPoseMotion = {}, rest?: Record<string, Pose>): Record<string, Pose> {
  const out: Record<string, Pose> = {},d=rig.detail;
  const support=motion.support??0,steer=motion.steer??0,lateral=motion.lateralBend??steer*d.steerBend;
  const yaw=-steer*d.steerAngle,roll=sway-steer*d.steerRoll;
  const root=pose(add(v3(rig.origin), [steer*d.steerOffsetM,0,0]), multiply([0,Math.sin(yaw/2),0,Math.cos(yaw/2)],multiply(axisX(pitch), [0, 0, Math.sin(roll/2), Math.cos(roll/2)])));
  out.fp_fishing_rig = root;
  const right = grip(rodPoint(rig.grip_along_m, 0), 1);
  const center = v3(rig.reel_center);
  const axle = add(center, [rig.crank_x_m, 0, 0]);
  const knob = add(axle, [0, Math.cos(crank)*rig.crank_radius_m, Math.sin(crank)*rig.crank_radius_m]);
  const leftTarget=add(mul(knob,1-support),mul(rodPoint(d.castSupportAlong,0),support));
  const left = grip(leftTarget, -1, Math.sin(crank)*d.wristFlex*(1-support));
  out.fp_right_arm = right;
  out.fp_left_arm = left;
  for(const [side,hand] of [['right',right],['left',left]] as const){
    const sign=side==='right'?1:-1;
    const wristLocal=add(hand.pos,rotate(hand.quat,[0,-0.075,0]));
    // 袖管局部 -Y 从腕部指向肩部：相机空间向上、向外并略朝身体；手腕锚点与皮肤网格重合。
    const desiredCameraDir=nrm([sign*0.38,0.82,-0.28]);
    const armDir=nrm(rotate(conjugate(root.quat),desiredCameraDir));
    const sleeveQ=segment(armDir,[0,0,0],1).quat;
    const sleeveOrigin=sub(wristLocal,rotate(sleeveQ,[0,-0.075,0]));
    out[`fp_${side}_sleeve`]=pose(sleeveOrigin,sleeveQ);
    out[`fp_${side}_cuff`]=pose(wristLocal,sleeveQ,[0,0,0]);
    out[`fp_${side}_upper_arm`]=pose(wristLocal,sleeveQ,[0,0,0]);
  }
  const rodQ=axisX(rig.rod_pitch_rad);
  out.fp_rod_grip = rest?.fp_rod_grip ?? pose(rodPoint(rig.grip_along_m, 0), rodQ, [1, rig.grip_length_m, 1]);
  const spoolCenter=add(center,rotate(rodQ,[0,d.spoolOffset,0]));
  out.fp_reel_body = rest?.fp_reel_body ?? pose(center,rodQ);
  out.fp_reel_foot = rest?.fp_reel_foot ?? segment(rodPoint(0, 0), center, rig.reel_foot_radius_scale);
  out.fp_reel_axle = rest?.fp_reel_axle ?? segment(center, axle, rig.reel_axle_radius_scale);
  out.fp_reel_handle = segment(axle, knob, rig.reel_handle_radius_scale);
  out.fp_reel_knob = pose(knob,left.quat);
  out.fp_reel_spool = pose(add(spoolCenter,rotate(rodQ,[0,Math.sin(crank)*d.spoolStroke,0])),rodQ);
  const rotorAngle=crank*d.rotorRatio;
  out.fp_reel_rotor=pose(spoolCenter,multiply(rodQ,[0,Math.sin(rotorAngle/2),0,Math.cos(rotorAngle/2)]));
  for(let i=0;i<d.gripBandCount;i++){
    const key = `fp_band_${i}`;
    if (rest) { out[key] = rest[key]!; continue; }
    const s=rig.grip_along_m+rig.grip_length_m*(i/(d.gripBandCount-1)-.5);
    out[key]=segment(rodPoint(s-d.wrapWidth/2,0),rodPoint(s+d.wrapWidth/2,0),d.gripBandRadius/rig.rope_mesh_radius_m);
  }
  // The rod is in local space. Camera sway moves the root, not the individual
  // guides or line segments. Any bend or reel motion still uses the full solve.
  const atRest = rest && bend === rig.idle_bend_m && lateral === 0 && crank === 0;
  let lineStart=add(spoolCenter,rotate(rodQ,[0,d.spoolLength/2,0]));
  for (let i=0; i<rig.rod_segments; i++) {
    const t=i/rig.rod_segments, u=(i+1)/rig.rod_segments;
    const s=rig.rod_start_m+(rig.rod_end_m-rig.rod_start_m)*t;
    const e=rig.rod_start_m+(rig.rod_end_m-rig.rod_start_m)*u;
    const rodSegment=atRest ? rest[`fp_rod_${i}`]! : segment(rodPoint(s,bend,lateral),rodPoint(e,bend,lateral),rig.rod_radius_scale[0]!*(1-t)+rig.rod_radius_scale[1]!*t);
    out[`fp_rod_${i}`]=rodSegment;
    if (e > rig.grip_along_m + rig.grip_length_m/2 && (i % rig.guide_every === 0 || i === rig.rod_segments-1)) {
      if (atRest) {
        out[`fp_guide_${i}`] = rest[`fp_guide_${i}`]!;
        out[`fp_stem_${i}`] = rest[`fp_stem_${i}`]!;
        out[`fp_thread_${i}`] = rest[`fp_thread_${i}`]!;
        continue;
      }
      const guide=rig.guide_scale*(1-t*rig.guide_taper),point=guidePoint(e,bend,lateral);
      out[`fp_guide_${i}`]=pose(point,multiply(rodSegment.quat,axisX(Math.PI/2)),[guide,guide,guide]);
      out[`fp_stem_${i}`]=segment(rodPoint(e,bend,lateral),point,d.guideStemRadius/rig.rope_mesh_radius_m);
      out[`fp_thread_${i}`]=segment(lineStart,point,rig.line_radius_m/rig.rope_mesh_radius_m);
      lineStart=point;
    }
  }
  // The resting leader and J hook hang from the rod tip in rig space.
  const tip = rodPoint(rig.rod_end_m, bend, lateral);
  const hookTop = add(tip, [Math.sin(sway) * d.idleHookDrop, -d.idleHookDrop, 0]);
  const hookBottom = add(hookTop, [0, -d.idleHookSize * 0.65, 0]);
  out.fp_idle_leader = segment(tip, hookTop, rig.line_radius_m / rig.rope_mesh_radius_m);
  const hookRadius = d.idleHookRadius / rig.rope_mesh_radius_m;
  out.fp_idle_hook_shank = segment(hookTop, hookBottom, hookRadius);
  const hookPoint = (t: number): V3 => {
    const a = Math.PI + t * Math.PI * 1.3;
    return add(hookBottom, [d.idleHookSize * (1 + Math.cos(a)) * 0.5, d.idleHookSize * Math.sin(a) * 0.5, 0]);
  };
  for (let i = 0; i < d.idleHookSegments; i++) {
    out[`fp_idle_hook_${i}`] = segment(hookPoint(i / d.idleHookSegments), hookPoint((i + 1) / d.idleHookSegments), hookRadius);
  }
  return out;
}
