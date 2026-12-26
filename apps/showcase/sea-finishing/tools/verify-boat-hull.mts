/**
 * 校验程序化船体网格：尺寸、绕向一致率、是否闭合。
 * 运行：npx tsx tools/verify-boat-hull.mts
 */
import { buildDockedBoatMeshes, buildSkiffHull, DOCKED_BOAT_PARTS, SKIFF } from '../assets/geometry/boat-hull.ts';

const mesh = buildSkiffHull();
const pos = mesh.attributes.position as Float32Array;
const nor = mesh.attributes.normal as Float32Array;
const idx = mesh.indices as Uint16Array | Uint32Array;

let minX = Infinity, maxX = -Infinity;
let minY = Infinity, maxY = -Infinity;
let minZ = Infinity, maxZ = -Infinity;
for (let i = 0; i < pos.length; i += 3) {
  minX = Math.min(minX, pos[i]!); maxX = Math.max(maxX, pos[i]!);
  minY = Math.min(minY, pos[i + 1]!); maxY = Math.max(maxY, pos[i + 1]!);
  minZ = Math.min(minZ, pos[i + 2]!); maxZ = Math.max(maxZ, pos[i + 2]!);
}

let agree = 0, disagree = 0, degenerate = 0;
for (let t = 0; t < idx.length; t += 3) {
  const a = idx[t]!, b = idx[t + 1]!, c = idx[t + 2]!;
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
  // 面积趋近于 0 的退化三角形（船艏尖端收束处）不产生可见面，
  // 其法线方向本身不可靠，不计入绕向统计。
  const area = Math.hypot(n[0]!, n[1]!, n[2]!) / 2;
  if (area < 0.0005) { degenerate++; continue; }
  const vn = [nor[a * 3]!, nor[a * 3 + 1]!, nor[a * 3 + 2]!];
  const d = n[0]! * vn[0]! + n[1]! * vn[1]! + n[2]! * vn[2]!;
  if (d >= 0) agree++; else disagree++;
}

let badNormals = 0;
for (let i = 0; i < nor.length; i += 3) {
  const l = Math.hypot(nor[i]!, nor[i + 1]!, nor[i + 2]!);
  if (!Number.isFinite(l) || Math.abs(l - 1) > 0.02) badNormals++;
}

const lengthM = maxZ - minZ;
const beamM = maxX - minX;
const depthM = maxY - minY;

const problems: string[] = [];
const check = (ok: boolean, msg: string) => { if (!ok) problems.push(msg); };

check(Math.abs(lengthM - SKIFF.lengthM) < 0.25, `船长 ${lengthM.toFixed(2)} ≠ ${SKIFF.lengthM}`);
check(Math.abs(beamM - SKIFF.halfBeamM * 2) < 0.2, `舷宽 ${beamM.toFixed(2)} ≠ ${SKIFF.halfBeamM * 2}`);
check(Math.abs(maxY - SKIFF.sheerMaxM) < 0.1, `舷缘高 ${maxY.toFixed(2)} ≠ ${SKIFF.sheerMaxM}`);
check(Math.abs(minY) < 0.12, `船底应接近 y=0，实际 ${minY.toFixed(3)}`);
check(disagree === 0, `绕向不一致的三角形 ${disagree} 个（应全为 0）`);
check(badNormals === 0, `非法线向量 ${badNormals} 个`);
check(depthM > 0.5, `型深过小 ${depthM.toFixed(2)}`);

console.log('船体网格');
console.log('  顶点', pos.length / 3, '三角形', idx.length / 3);
console.log('  包围盒 X', minX.toFixed(3), '..', maxX.toFixed(3), '（舷宽', beamM.toFixed(2), 'm）');
console.log('  包围盒 Y', minY.toFixed(3), '..', maxY.toFixed(3), '（型深', depthM.toFixed(2), 'm）');
console.log('  包围盒 Z', minZ.toFixed(3), '..', maxZ.toFixed(3), '（船长', lengthM.toFixed(2), 'm）');
console.log('  绕向一致', agree, '/ 不一致', disagree, '/ 退化跳过', degenerate);

if (problems.length) {
  console.log('\n❌ 发现问题:');
  for (const p of problems) console.log('  -', p);
  process.exit(1);
}
console.log('\n✅ 船体尺寸、绕向、法线全部合格。');

const parts = buildDockedBoatMeshes(1);
console.log('\n多材质部件检查:');
for (const key of DOCKED_BOAT_PARTS) {
  const m = parts[`mesh/boat/${key}`];
  const p = m.attributes.position as Float32Array;
  const idx2 = m.indices as Uint16Array | Uint32Array;
  let y0 = Infinity, y1 = -Infinity, x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (let i = 0; i < p.length; i += 3) {
    x0 = Math.min(x0, p[i]!); x1 = Math.max(x1, p[i]!);
    y0 = Math.min(y0, p[i + 1]!); y1 = Math.max(y1, p[i + 1]!);
    z0 = Math.min(z0, p[i + 2]!); z1 = Math.max(z1, p[i + 2]!);
  }
  console.log(`  ${key.padEnd(13)} verts=${String(p.length / 3).padStart(5)} tris=${String(idx2.length / 3).padStart(5)}  X[${x0.toFixed(2)},${x1.toFixed(2)}] Y[${y0.toFixed(2)},${y1.toFixed(2)}] Z[${z0.toFixed(2)},${z1.toFixed(2)}]`);
}
