import { GameConfig } from '../shared/game-config.ts';
import { MeshBatch, type Vec } from './reference-mesh.ts';

/**
 * 程序化纺车轮（Spinning Reel）精细网格生成：
 * - `mesh/fp_reel_body`：流线不对称齿轮箱主体 + 后端泄力旋钮盖 + 转子颈座 + 摇臂轴座；
 * - `mesh/fp_reel_spool`：倒角斜边线杯上下唇 + 细密缠线槽 + 顶部带防滑纹泄力旋钮；
 * - `mesh/fp_reel_rotor`：对称双旋臂转子 + 导线轮护壳 + 弧形不锈钢抛线环；
 * - `mesh/fp_reel_knob`：人体工学 T 型/工字握丸。
 */
export function buildFishingReelMeshes() {
  const c = GameConfig.fishing.detail;
  const n = Math.max(16, c.geometrySegments);
  const rings = Math.max(10, c.geometryRings);
  const body = new MeshBatch();
  const spool = new MeshBatch();
  const rotor = new MeshBatch();
  const knob = new MeshBatch();

  const [bx, by, bz] = c.bodyRadius as [number, number, number];

  const ring = (mesh: MeshBatch, y: number, r: number, tube: number, segs = n) =>
    mesh.surface((u, v) => {
      const a = u * Math.PI * 2;
      const b = v * Math.PI * 2;
      return [Math.cos(a) * (r + Math.cos(b) * tube), y + Math.sin(b) * tube, Math.sin(a) * (r + Math.cos(b) * tube)];
    }, segs, 8);

  const lathe = (mesh: MeshBatch, profile: readonly (readonly [number, number])[], segs = n) => {
    for (let i = 0; i < profile.length - 1; i++) {
      const [y0, r0] = profile[i]!;
      const [y1, r1] = profile[i + 1]!;
      mesh.surface((u, v) => {
        const a = u * Math.PI * 2;
        const r = r0 + (r1 - r0) * v;
        const y = y0 + (y1 - y0) * v;
        return [Math.cos(a) * r, y, Math.sin(a) * r];
      }, segs, 2, true);
    }
  };

  // 1) 渔轮齿轮箱主体：流线扁椭圆齿轮箱 + 转子颈柱 + 后端微锥盖 + 摇臂轴凸台
  body.surface((u, v) => {
    const phi = u * Math.PI * 2;
    const theta = v * Math.PI;
    const st = Math.sin(theta);
    const ct = Math.cos(theta);
    // 后端略收尖、前端略饱满的非对称齿轮箱包络
    const asym = ct < 0 ? 1 + ct * 0.22 : 1 - ct * 0.08;
    return [
      st * Math.cos(phi) * bx * asym,
      ct * by,
      st * Math.sin(phi) * bz * (ct < 0 ? 0.92 : 1.04),
    ];
  }, n, rings);
  // 转子承轴颈柱（沿 +Y 伸向线杯/转子）
  body.tube([0, by * 0.65, 0], [0, by * 1.18, 0], bx * 0.62, bx * 0.54, n);
  // 底部脚座连接柱
  body.tube([0, -by * 0.62, 0], [0, -by * 1.05, 0], bx * 0.42, bx * 0.34, n);
  // 两侧摇臂轴套凸台与防尘盖
  for (const side of [-1, 1] as const) {
    body.tube([side * bx * 0.72, 0, 0], [side * (bx + c.spoolLip * 1.15), 0, 0], bz * 0.58, bz * 0.46, n);
    body.ellipsoid([side * (bx + c.spoolLip * 1.15), 0, 0], [c.spoolLip * 0.65, bz * 0.46, bz * 0.46], n, 6);
  }

  // 2) 线杯（Spool）：倒角出线唇 + 缠线槽 + 顶部带防滑槽前泄力旋钮
  const halfLen = c.spoolLength * 0.5;
  const lip = c.spoolLip;
  const sr = c.spoolRadius;
  lathe(spool, [
    [-halfLen - lip * 0.4, sr * 0.62],
    [-halfLen - lip * 0.4, sr + lip * 0.75],
    [-halfLen + lip * 0.35, sr + lip],
    [-halfLen + lip * 0.85, sr * 0.94],
    [halfLen - lip * 0.85, sr * 0.94],
    [halfLen - lip * 0.25, sr + lip * 1.12],
    [halfLen + lip * 0.45, sr + lip * 0.85],
    [halfLen + lip * 0.55, sr * 0.68],
  ]);
  // 缠线槽微纹理环（模拟精细鱼线排线）
  for (let i = 0; i < Math.max(4, c.spoolGrooves); i++) {
    const yy = (i / (Math.max(4, c.spoolGrooves) - 1) - 0.5) * (c.spoolLength * 0.72);
    ring(spool, yy, sr * 0.94, lip * 0.24, n);
  }
  // 顶部前泄力调节旋钮（带中心凸脊）
  lathe(spool, [
    [halfLen + lip * 0.45, sr * 0.54],
    [halfLen + lip * 1.4, sr * 0.48],
    [halfLen + lip * 2.1, sr * 0.36],
    [halfLen + lip * 2.2, 0.0008],
  ]);
  spool.box([0, halfLen + lip * 1.9, 0], [sr * 0.76, lip * 0.72, lip * 0.95]);

  // 3) 转子（Rotor）：平衡双旋臂 + 导线轮护壳 + 弧形不锈钢抛线环
  ring(rotor, -halfLen, c.rotorRadius, lip * 0.95, n);
  lathe(rotor, [
    [-halfLen - lip * 0.6, c.rotorRadius * 0.55],
    [-halfLen - lip * 0.2, c.rotorRadius * 0.96],
    [-halfLen + lip * 0.3, c.rotorRadius + lip * 0.5],
  ]);
  for (const side of [-1, 1] as const) {
    // 外掠轻量化双旋臂
    rotor.tube(
      [side * c.rotorRadius * 0.92, -halfLen, 0],
      [side * (c.rotorRadius * 1.04), halfLen * 0.86, 0],
      c.bailRadius * 2.4,
      c.bailRadius * 1.75,
      10,
    );
    rotor.ellipsoid([side * (c.rotorRadius * 1.04), halfLen * 0.9, 0], [c.bailRadius * 2.3, c.bailRadius * 2.3, c.bailRadius * 2.8], 10, 6);
  }
  // 导线轮（Line Roller）圆柱护壳
  rotor.tube(
    [c.rotorRadius * 1.04, halfLen * 0.9, -c.bailRadius * 2.2],
    [c.rotorRadius * 1.04, halfLen * 0.9, c.bailRadius * 2.2],
    c.bailRadius * 1.9,
    c.bailRadius * 1.9,
    10,
  );
  // 平滑弧形抛线环（Bail Wire）
  const bailSegs = Math.max(12, c.bailSegments);
  for (let i = 0; i < bailSegs; i++) {
    const point = (t: number): Vec => [
      Math.cos(t) * c.rotorRadius * 1.04,
      halfLen * 0.9 + Math.sin(t) * c.rotorRadius * 0.92,
      Math.sin(t) * c.rotorRadius * 0.42,
    ];
    rotor.tube(point((i / bailSegs) * Math.PI), point(((i + 1) / bailSegs) * Math.PI), c.bailRadius, c.bailRadius, 8);
  }

  // 4) 摇臂握丸（Ergonomic Power Knob）：中间微束腰的人体工学握把
  const [kx, ky, kz] = c.knobRadius as [number, number, number];
  knob.surface((u, v) => {
    const a = u * Math.PI * 2;
    const t = v * 2 - 1; // -1..1
    const waist = 0.72 + 0.28 * Math.pow(Math.abs(t), 1.4);
    const endCap = Math.sqrt(Math.max(0.02, 1 - t * t * 0.92));
    return [
      Math.cos(a) * kx * waist * endCap,
      t * ky,
      Math.sin(a) * kz * waist * endCap,
    ];
  }, n, rings);

  return {
    'mesh/fp_reel_body': body.build(),
    'mesh/fp_reel_spool': spool.build(),
    'mesh/fp_reel_rotor': rotor.build(),
    'mesh/fp_reel_knob': knob.build(),
  };
}
