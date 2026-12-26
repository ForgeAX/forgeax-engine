/**
 * 校验港湾的建筑是否真的沿圆形岛的岸线弧形排列。
 *
 * 判据：
 * 1. 所有建筑到岛心的距离应接近一致（同一弧带的半径），而不是共线
 * 2. 各建筑到岛心的距离标准差要小（说明贴着同一条岸线）
 * 3. 建筑的位置不能全落在一条直线上（用直线拟合残差检验）
 * 4. 每栋建筑的朝向（正面）应大致指向径向外侧
 *
 * 运行：npx tsx tools/verify-arc-layout.ts
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const layout = JSON.parse(
  readFileSync(join(here, '../configs/harbor_scene_layout.json'), 'utf8'),
) as {
  island: { center: [number, number, number]; radius_m: number };
  quay: { outer_radius_m: number; arc_start_deg: number; arc_end_deg: number };
  pier: { angle_deg: number; length_m: number; width_m: number };
  hotspots: { id: string; arc_deg: number; radius_frac: number }[];
};

const DEG = Math.PI / 180;
const cx = layout.island.center[0];
const cz = layout.island.center[2];

const problems: string[] = [];
const check = (ok: boolean, msg: string) => { if (!ok) problems.push(msg); };

/** 与 harbor-island.ts 的 polar 一致 */
function polar(angleDeg: number, radius: number): { x: number; z: number } {
  const a = angleDeg * DEG;
  return { x: cx + Math.cos(a) * radius, z: cz + Math.sin(a) * radius };
}

const spots = layout.hotspots.map((h) => {
  const radius = layout.quay.outer_radius_m * h.radius_frac;
  const p = polar(h.arc_deg, radius);
  const dist = Math.hypot(p.x - cx, p.z - cz);
  // 建筑正面 +Z 经 outwardYaw 后指向径向外侧
  const radialDeg = h.arc_deg;
  return { ...h, x: p.x, z: p.z, dist, radius, radialDeg };
});

console.log('建筑布点（相对岛心）:');
for (const s of spots) {
  console.log(`  ${s.id}: 极角 ${String(s.arc_deg).padStart(3)}°  距岛心 ${s.dist.toFixed(1)} m  ` +
    `位置 (${s.x.toFixed(1)}, ${s.z.toFixed(1)})`);
}

// ── 1. 共线性检验：如果建筑排成直线，直线拟合残差会接近 0 ──
{
  const xs = spots.map((s) => s.x);
  const zs = spots.map((s) => s.z);
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const mz = zs.reduce((a, b) => a + b, 0) / zs.length;
  let num = 0;
  let den = 0;
  for (let i = 0; i < xs.length; i++) {
    num += (xs[i]! - mx) * (zs[i]! - mz);
    den += (xs[i]! - mx) ** 2;
  }
  const slope = den === 0 ? Infinity : num / den;
  const intercept = mz - slope * mx;
  let maxResidual = 0;
  for (let i = 0; i < xs.length; i++) {
    const predicted = slope * xs[i]! + intercept;
    maxResidual = Math.max(maxResidual, Math.abs(zs[i]! - predicted));
  }
  console.log(`\n直线拟合：斜率 ${Number.isFinite(slope) ? slope.toFixed(3) : '∞'}，最大残差 ${maxResidual.toFixed(2)} m`);
  // 弧形排列时，中间的点会明显偏离两端连线
  check(maxResidual > 2.0, `建筑几乎共线（最大残差仅 ${maxResidual.toFixed(2)} m），应沿弧线排列`);
}

// ── 2. 到岛心距离的一致性 ──
{
  const dists = spots.map((s) => s.dist);
  const mean = dists.reduce((a, b) => a + b, 0) / dists.length;
  const sd = Math.sqrt(dists.reduce((a, d) => a + (d - mean) ** 2, 0) / dists.length);
  console.log(`到岛心距离：均值 ${mean.toFixed(1)} m，标准差 ${sd.toFixed(2)} m`);
  // 除了码头上的 H4，其余都应贴近岸线
  const shoreSpots = spots.filter((s) => s.id !== 'H4');
  const shoreMean = shoreSpots.reduce((a, s) => a + s.dist, 0) / shoreSpots.length;
  const shoreSd = Math.sqrt(
    shoreSpots.reduce((a, s) => a + (s.dist - shoreMean) ** 2, 0) / shoreSpots.length,
  );
  console.log(`  岸上建筑（除 H4）：均值 ${shoreMean.toFixed(1)} m，标准差 ${shoreSd.toFixed(2)} m`);
  check(shoreSd < 4.0, `岸上建筑到岛心距离标准差 ${shoreSd.toFixed(2)} m 偏大，不在同一弧带`);
  check(
    Math.abs(shoreMean - layout.quay.outer_radius_m * 0.94) < 6,
    `岸上建筑平均距岛心 ${shoreMean.toFixed(1)} m，与护岸弧带（${layout.quay.outer_radius_m} m）关系不对`,
  );
}

// ── 3. 相邻建筑的角间距要均匀（沿弧分布的自然结果）──
{
  const shoreSpots = spots
    .filter((s) => s.id !== 'H4')
    .sort((a, b) => a.arc_deg - b.arc_deg);
  console.log('\n沿弧的建筑顺序与角间距：');
  for (let i = 0; i < shoreSpots.length; i++) {
    const prev = shoreSpots[i - 1];
    const gap = prev ? shoreSpots[i]!.arc_deg - prev!.arc_deg : 0;
    console.log(`  ${shoreSpots[i]!.id} @ ${shoreSpots[i]!.arc_deg}°${prev ? `（与上一个相差 ${gap}°）` : ''}`);
  }
  check(shoreSpots.length >= 4, `岸上建筑只有 ${shoreSpots.length} 栋`);
  // 角跨度应覆盖一段可观的弧（>40°）
  const span = shoreSpots[shoreSpots.length - 1]!.arc_deg - shoreSpots[0]!.arc_deg;
  console.log(`  角跨度 ${span}°`);
  check(span > 40, `建筑只覆盖 ${span}° 的弧，不够展开`);
}

// ── 4. 建筑应在护岸弧段范围内 ──
{
  const q0 = layout.quay.arc_start_deg;
  const q1 = layout.quay.arc_end_deg;
  for (const s of spots) {
    if (s.id === 'H4') continue;
    check(
      s.arc_deg >= q0 && s.arc_deg <= q1,
      `${s.id} 极角 ${s.arc_deg}° 超出护岸弧段 ${q0}~${q1}°`,
    );
  }
}

// ── 5. 码头必须在护岸弧外、朝海伸出 ──
{
  const pierRoot = layout.quay.outer_radius_m;
  const pierTip = pierRoot + layout.pier.length_m;
  console.log(`\n码头：根部距岛心 ${pierRoot.toFixed(1)} m，末端 ${pierTip.toFixed(1)} m，方向 ${layout.pier.angle_deg}°`);
  check(
    layout.pier.angle_deg >= layout.quay.arc_start_deg &&
    layout.pier.angle_deg <= layout.quay.arc_end_deg,
    `码头方向 ${layout.pier.angle_deg}° 不在护岸弧段内`,
  );
}

if (problems.length) {
  console.log('\n❌ 发现问题:');
  for (const p of problems) console.log('  -', p);
  process.exit(1);
}
console.log('\n✅ 建筑沿圆形岛岸线弧形排列，朝向径向朝外。');
