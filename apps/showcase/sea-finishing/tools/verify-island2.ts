/**
 * 校验改良后的岛屿地形与植被。
 * 运行：npx tsx tools/verify-island2.ts
 */
import {
  buildIslandGrass,
  buildIslandRock,
  buildIslandSand,
  buildIslandSeabed,
  configureIsland,
  islandHeightAt,
  shoreRadiusAt,
} from '../assets/geometry/island-terrain.ts';
import { buildPalmCrown, buildPalmFrond, buildPalmTrunk } from '../assets/geometry/vegetation.ts';

const problems: string[] = [];
const check = (ok: boolean, msg: string) => { if (!ok) problems.push(msg); };

configureIsland(34, 11);

type Mesh = ReturnType<typeof buildIslandGrass>;

function audit(label: string, mesh: Mesh) {
  const pos = mesh.attributes.position as Float32Array;
  const nor = mesh.attributes.normal as Float32Array;
  const idx = mesh.indices as Uint16Array | Uint32Array;
  let agree = 0;
  let disagree = 0;
  const used = new Set<number>();
  let minY = Infinity;
  let maxY = -Infinity;
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t]!, b = idx[t + 1]!, c = idx[t + 2]!;
    for (const v of [a, b, c]) used.add(v);
    const p0 = [pos[a * 3]!, pos[a * 3 + 1]!, pos[a * 3 + 2]!] as const;
    const p1 = [pos[b * 3]!, pos[b * 3 + 1]!, pos[b * 3 + 2]!] as const;
    const p2 = [pos[c * 3]!, pos[c * 3 + 1]!, pos[c * 3 + 2]!] as const;
    const e1 = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]] as const;
    const e2 = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]] as const;
    const n = [
      e1[1] * e2[2] - e1[2] * e2[1],
      e1[2] * e2[0] - e1[0] * e2[2],
      e1[0] * e2[1] - e1[1] * e2[0],
    ];
    if (Math.hypot(n[0]!, n[1]!, n[2]!) < 1e-9) continue;
    const vn = [nor[a * 3]!, nor[a * 3 + 1]!, nor[a * 3 + 2]!];
    if (n[0]! * vn[0]! + n[1]! * vn[1]! + n[2]! * vn[2]! >= 0) agree++;
    else disagree++;
  }
  for (const v of used) {
    minY = Math.min(minY, pos[v * 3 + 1]!);
    maxY = Math.max(maxY, pos[v * 3 + 1]!);
  }
  console.log(`${label.padEnd(12)} 顶点 ${String(used.size).padStart(5)} 三角 ${String(idx.length / 3).padStart(5)}  ` +
    `Y ${minY.toFixed(2)}..${maxY.toFixed(2)}  绕向 ${agree}/${disagree}`);
  check(disagree === 0, `${label}: ${disagree} 个三角形绕向相反`);
  return { tri: idx.length / 3, minY, maxY };
}

const sand = audit('沙滩', buildIslandSand());
const grass = audit('草地', buildIslandGrass());
const rock = audit('岩壁', buildIslandRock());
const seabed = audit('海床', buildIslandSeabed());

// 分区必须有内容
check(sand.tri > 100, `沙滩三角形太少 ${sand.tri}`);
check(grass.tri > 100, `草地三角形太少 ${grass.tri}`);
check(rock.tri > 20, `岩壁三角形太少 ${rock.tri}（地形太圆滑，没有陡坡）`);
check(seabed.tri > 100, `海床三角形太少 ${seabed.tri}`);

// ── 地形必须有「山」而不是「土堆」──
{
  const h0 = islandHeightAt(0, 0);
  const peak = Math.max(
    islandHeightAt(3, 10),
    islandHeightAt(-14, 17),
    islandHeightAt(15, 20),
  );
  console.log(`\n地形高度：岛心 ${h0.toFixed(2)} m，最高点 ${peak.toFixed(2)} m`);
  check(peak > 6, `最高点只有 ${peak.toFixed(2)} m，太低（像土堆）`);

  // 统计不同高度的采样点数量：如果全都集中在同一高度，说明是光滑穹顶
  const buckets = new Array(12).fill(0);
  let samples = 0;
  for (let a = 0; a < 64; a++) {
    const ang = (a / 64) * Math.PI * 2;
    for (let r = 2; r < 34; r += 2) {
      const y = islandHeightAt(Math.cos(ang) * r, Math.sin(ang) * r);
      if (y < 0) continue;
      buckets[Math.min(11, Math.floor(y / 1.2))]++;
      samples++;
    }
  }
  const used = buckets.filter((b) => b > 0).length;
  console.log(`高度分布覆盖 ${used}/12 个高度区间（越多越像有起伏的山地）`);
  console.log(`  分布: ${buckets.map((b, i) => `${(i * 1.2).toFixed(0)}m:${b}`).join(' ')}`);
  check(used >= 6, `高度分布只覆盖 ${used} 个区间，地形太平（像土堆）`);

  // 坡度：必须有陡有缓
  let steep = 0;
  let flat = 0;
  for (let a = 0; a < 48; a++) {
    const ang = (a / 48) * Math.PI * 2;
    for (let r = 4; r < 32; r += 2) {
      const x = Math.cos(ang) * r;
      const z = Math.sin(ang) * r;
      const dx = islandHeightAt(x + 0.5, z) - islandHeightAt(x - 0.5, z);
      const dz = islandHeightAt(x, z + 0.5) - islandHeightAt(x, z - 0.5);
      const slope = Math.hypot(dx, dz) / 1.0;
      if (slope > 0.5) steep++;
      if (slope < 0.15) flat++;
    }
  }
  console.log(`坡度分布：陡坡 ${steep} 处，平缓 ${flat} 处`);
  check(steep > 20, `陡坡只有 ${steep} 处，地形太圆滑`);
  check(flat > 10, `平缓地带只有 ${flat} 处，没有可站立的台地`);
}

// ── 岸线曲折度 ──
{
  const radii = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => shoreRadiusAt((i / 8) * Math.PI * 2, 0.5));
  const rMin = Math.min(...radii);
  const rMax = Math.max(...radii);
  console.log(`岸线半径：${rMin.toFixed(1)} .. ${rMax.toFixed(1)} m`);
  check(rMax - rMin > 3, `岸线太规则（半径差仅 ${(rMax - rMin).toFixed(2)} m）`);
}

// ── 植被 ──
{
  const frond = buildPalmFrond(2.4, 0.44, 0.95);
  const fp = frond.attributes.position as Float32Array;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 1; i < fp.length; i += 3) {
    minY = Math.min(minY, fp[i]!);
    maxY = Math.max(maxY, fp[i]!);
  }
  console.log(`\n棕榈叶：${fp.length / 3} 顶点，Y ${minY.toFixed(2)}..${maxY.toFixed(2)}（应有下垂）`);
  check(minY < -0.5, `棕榈叶没有下垂（minY=${minY.toFixed(2)}）`);

  const crown = buildPalmCrown(9, 2.4);
  const ci = crown.indices as Uint16Array | Uint32Array;
  console.log(`棕榈树冠：${(crown.attributes.position as Float32Array).length / 3} 顶点，${ci.length / 3} 三角形`);
  check(ci.length / 3 > 100, `树冠三角形太少（${ci.length / 3}）`);

  const trunk = buildPalmTrunk(6.5);
  const tp = trunk.attributes.position as Float32Array;
  let tMaxY = -Infinity;
  let tMaxX = -Infinity;
  for (let i = 0; i < tp.length; i += 3) {
    tMaxY = Math.max(tMaxY, tp[i + 1]!);
    tMaxX = Math.max(tMaxX, Math.abs(tp[i]!));
  }
  console.log(`棕榈树干：${tp.length / 3} 顶点，高 ${tMaxY.toFixed(2)} m，最大偏移 ${tMaxX.toFixed(2)} m`);
  check(tMaxY > 6, `树干高度不足 ${tMaxY.toFixed(2)}`);
  check(tMaxX > 0.35, `树干没有弯曲（最大偏移 ${tMaxX.toFixed(2)}）`);
}

if (problems.length) {
  console.log('\n❌ 发现问题:');
  for (const p of problems) console.log('  -', p);
  process.exit(1);
}
console.log('\n✅ 地形有山脊/陡缓/三层分区，植被有形态。');
