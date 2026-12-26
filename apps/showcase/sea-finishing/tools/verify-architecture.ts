/**
 * 校验程序化建筑构件：绕向、法线、尺寸。
 * 运行：npx tsx tools/verify-architecture.ts
 */
import {
  canopy,
  column,
  hipRoof,
  pitchedRoof,
  quayWall,
  railing,
  stairFlight,
  wall,
  windowFrame,
} from '../assets/geometry/architecture.ts';

const problems: string[] = [];
const check = (ok: boolean, msg: string) => { if (!ok) problems.push(msg); };

type Mesh = ReturnType<typeof wall>;

function audit(label: string, mesh: Mesh) {
  const pos = mesh.attributes.position as Float32Array;
  const nor = mesh.attributes.normal as Float32Array;
  const idx = mesh.indices as Uint16Array | Uint32Array;

  const used = new Set<number>();
  let agree = 0;
  let disagree = 0;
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
    const area = Math.hypot(n[0]!, n[1]!, n[2]!) / 2;
    if (area < 1e-7) continue; // 退化三角形（山墙三角形等）不计
    const vn = [nor[a * 3]!, nor[a * 3 + 1]!, nor[a * 3 + 2]!];
    if (n[0]! * vn[0]! + n[1]! * vn[1]! + n[2]! * vn[2]! >= 0) agree++;
    else disagree++;
  }

  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;
  for (const v of used) {
    minX = Math.min(minX, pos[v * 3]!); maxX = Math.max(maxX, pos[v * 3]!);
    minY = Math.min(minY, pos[v * 3 + 1]!); maxY = Math.max(maxY, pos[v * 3 + 1]!);
    minZ = Math.min(minZ, pos[v * 3 + 2]!); maxZ = Math.max(maxZ, pos[v * 3 + 2]!);
  }

  let badNormals = 0;
  for (let i = 0; i < nor.length; i += 3) {
    const l = Math.hypot(nor[i]!, nor[i + 1]!, nor[i + 2]!);
    if (Math.abs(l - 1) > 0.02) badNormals++;
  }

  check(disagree === 0, `${label}: ${disagree} 个三角形绕向相反`);
  check(badNormals === 0, `${label}: ${badNormals} 个顶点法线非法`);
  check(idx.length > 0, `${label}: 没有三角形`);

  console.log(`${label.padEnd(14)} 三角 ${String(idx.length / 3).padStart(4)}  ` +
    `X ${(maxX - minX).toFixed(2)}  Y ${(maxY - minY).toFixed(2)}  Z ${(maxZ - minZ).toFixed(2)}  ` +
    `绕向 ${agree}/${disagree}`);
  return { minX, maxX, minY, maxY, minZ, maxZ };
}

const w = audit('wall 6x3x0.2', wall(6, 3, 0.2));
check(Math.abs(w.maxX - w.minX - 6) < 0.01, 'wall 宽度不对');
check(Math.abs(w.maxY - w.minY - 3) < 0.01, 'wall 高度不对');
check(Math.abs(w.maxZ - w.minZ - 0.2) < 0.01, 'wall 厚度不对');

const pr = audit('pitchedRoof', pitchedRoof(6, 9, 1.8, 0.4, 0.12));
check(pr.maxY > 1.6, `pitchedRoof 脊高不足 ${pr.maxY.toFixed(2)}（应是斜屋面，不是平的）`);
check(pr.maxY - pr.minY > 1.5, 'pitchedRoof 没有高度差，等于平板');

const hr = audit('hipRoof', hipRoof(8, 6, 2.0, 0.3, 0.12));
check(hr.maxY > 1.8, `hipRoof 脊高不足 ${hr.maxY.toFixed(2)}`);

const cn = audit('canopy', canopy(4, 1.8, 0.4, 0.10));
check(cn.maxY - cn.minY > 0.3, 'canopy 没有坡度');

const wf = audit('windowFrame', windowFrame(1.4, 1.1));
check(wf.maxY - wf.minY > 1.0, 'windowFrame 高度不对');

const col = audit('column', column(0.3, 3.0));
check(Math.abs(col.maxY - col.minY - 3.0) < 0.01, 'column 高度不对');

const rl = audit('railing', railing(6, 1.05));
check(rl.maxY > 0.9, `railing 太矮 ${rl.maxY.toFixed(2)}`);

const st = audit('stairFlight', stairFlight(1.2, 1.5, 8, 0.3));
check(st.maxY >= 1.4, `楼梯总升高不足 ${st.maxY.toFixed(2)}`);
check(st.maxZ - st.minZ > 2.0, '楼梯踏面长度不足');

const qw = audit('quayWall', quayWall(8, 1.5, 1.2, 0.7));
check(qw.minY < -1.4, `护岸没有下到水下（minY=${qw.minY.toFixed(2)}）`);
check(qw.maxY > 1.0, `护岸没有升出水面（maxY=${qw.maxY.toFixed(2)}）`);

if (problems.length) {
  console.log('\n❌ 发现问题:');
  for (const p of problems) console.log('  -', p);
  process.exit(1);
}
console.log('\n✅ 全部建筑构件：绕向、法线、尺寸、屋顶斜面均合格。');
