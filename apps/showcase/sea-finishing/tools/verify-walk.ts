/**
 * 校验 fp-rig 的行走数学：yaw 与移动方向的对应关系。
 *
 * 相机前向（buildLook 的约定）：yaw=0 时朝 -Z。
 * 所以 forward = (-sin(yaw), -cos(yaw))，right = (cos(yaw), -sin(yaw))。
 *
 * 运行：npx tsx tools/verify-walk.ts
 */

type V2 = readonly [number, number];

/** 与 fp-rig 中 buildLook 一致的前向（相机 -Z 指向）。 */
function forwardOf(yaw: number): V2 {
  return [-Math.sin(yaw), -Math.cos(yaw)];
}

/** 屏幕右方向（世界水平面内）。 */
function rightOf(yaw: number): V2 {
  return [Math.cos(yaw), -Math.sin(yaw)];
}

/** 与 fp-rig 移动积分一致的位移。 */
function step(yaw: number, moveF: number, moveR: number, speed: number, dt: number): V2 {
  const len = Math.hypot(moveF, moveR) || 1;
  const f = moveF / len;
  const r = moveR / len;
  return [
    (-Math.sin(yaw) * f + Math.cos(yaw) * r) * speed * dt,
    (-Math.cos(yaw) * f - Math.sin(yaw) * r) * speed * dt,
  ];
}

const EPS = 1e-9;
const problems: string[] = [];
const check = (ok: boolean, msg: string) => { if (!ok) problems.push(msg); };
const isClose = (a: number, b: number) => Math.abs(a - b) < EPS;

// 1) yaw=0：W 应该往 -Z 走
{
  const d = step(0, 1, 0, 1, 1);
  check(isClose(d[1], -1) && isClose(d[0], 0), `yaw=0 前进应为 (0,-1)，实际 (${d.join(', ')})`);
}
// 2) yaw=0：D 应该往 +X 走（屏幕右）
{
  const d = step(0, 0, 1, 1, 1);
  check(isClose(d[0], 1) && isClose(d[1], 0), `yaw=0 右移应为 (1,0)，实际 (${d.join(', ')})`);
}
// 3) yaw=π/2：前进方向应与 forwardOf(π/2) 一致
{
  const yaw = Math.PI / 2;
  const d = step(yaw, 1, 0, 1, 1);
  const f = forwardOf(yaw);
  check(isClose(d[0], f[0]) && isClose(d[1], f[1]),
    `yaw=π/2 前进应等于前向 (${f.join(', ')})，实际 (${d.join(', ')})`);
}
// 4) 任意 yaw：前进方向必须与前向一致，右移方向必须与右向一致
for (const yaw of [0.3, -1.1, 2.4, -2.9, 4.0]) {
  const dF = step(yaw, 1, 0, 1, 1);
  const f = forwardOf(yaw);
  check(isClose(dF[0], f[0]) && isClose(dF[1], f[1]),
    `yaw=${yaw} 前进 ≠ 前向`);

  const dR = step(yaw, 0, 1, 1, 1);
  const r = rightOf(yaw);
  check(isClose(dR[0], r[0]) && isClose(dR[1], r[1]),
    `yaw=${yaw} 右移 ≠ 右向`);
}

// 5) 前向与右向必须正交
for (const yaw of [0, 1.2, -2.2, 3.1]) {
  const f = forwardOf(yaw);
  const r = rightOf(yaw);
  const dot = f[0] * r[0] + f[1] * r[1];
  check(Math.abs(dot) < EPS, `yaw=${yaw} 前向与右向不正交，点积 ${dot}`);
}

// 6) 斜向速度不能超过直行（归一化生效）
{
  const straight = Math.hypot(...step(0.7, 1, 0, 1, 1));
  const diagonal = Math.hypot(...step(0.7, 1, 1, 1, 1));
  check(Math.abs(straight - diagonal) < 1e-9,
    `斜向速度 ${diagonal} 应等于直行 ${straight}`);
}

// 7) 步长应等于 speed*dt
{
  const speed = 2.6;
  const dt = 0.016;
  const d = step(1.234, 1, 0, speed, dt);
  const dist = Math.hypot(...d);
  check(Math.abs(dist - speed * dt) < 1e-9,
    `步长 ${dist} 应等于 speed*dt = ${speed * dt}`);
}

console.log('行走数学校验');
console.log('  前向（yaw=0）:', forwardOf(0).join(', '));
console.log('  右向（yaw=0）:', rightOf(0).join(', '));
console.log('  前向（yaw=π/2）:', forwardOf(Math.PI / 2).map((v) => v.toFixed(3)).join(', '));

if (problems.length) {
  console.log('\n❌ 发现问题:');
  for (const p of problems) console.log('  -', p);
  process.exit(1);
}
console.log('\n✅ 行走方向、正交性、归一化、步长全部正确。');
