import { finishShop } from './harbor-trim.ts';
import { makeEmitter, F as shopFrame } from './island-harbor.ts';
import type { MeshAsset } from '@forgeax/engine/types';
import { HarborReference as cfg } from '../shared/game-config.ts';
import { tackleDoorSpec, TACKLE_FLOOR_THICKNESS_M, TACKLE_FLOOR_SURFACE_OFFSET_M, TACKLE_PORCH_WIDTH_EXTENSION_M, type TackleDoorLeaf } from '../shared/tackle-door.ts';
import { Batches } from './reference-mesh.ts';

type Building = (typeof cfg.buildings)[number];
type V3 = [number, number, number];
type V2 = [number, number];

type Frame = { o: V3; m: [V3, V3, V3] };

/**
 * 1:1 移植《BIG CATCH — 3D 纪实渔具店（门廊外观升级版）》的纯程序化 3D 建筑：
 * - 5.6m × 6.4m 原木小屋 + 1.72m 进深门廊 + 陡坡波纹铁皮双坡屋顶；
 * - 做旧雪松木板外墙、木地板、石阶、后院空调/柴垛/气罐/后门壁灯/通风口；
 * - 门廊：四根木柱+斜撑、双侧栏杆、铁艺灯笼、双开玻璃木门 + OPEN 挂牌、左右橱窗、
 *   山墙「BIG CATCH / TACKLE SHOP」招牌与跃鱼钓竿雕塑、A 字小黑板、户外鱼竿架、
 *   活饵牌、木桶/绳圈/水桶/抄网、冰桶/钓箱、挂网浮漂、墙上鱼标本；
 * - 室内：圆形鱼竿架、L 形柜台（收银机/秤/账本/服务铃/4 凳）、后墙竿架/洞洞板拟饵/黑板/
 *   陈列柜/货架+鱼标本、右墙储物架/发光活饵水族箱/抄网与桶；
 * - 所有几何与贴图均由代码生成，不引用任何外部模型/贴图资源。
 * 坐标系：按 HTML 原始坐标建模（正面朝 +Z），最终输出时绕 Y 旋转 180° 并落到港湾地面
 * （world = [cx - x, groundY + y, cz - z]），使店面朝向港湾通道（-Z）。
 */
export function appendTackleShopBuilding(batches: Batches, b: Building): void {
  const [cx, cz] = b.center as [number, number];
  const groundY = cfg.plaza.height_m;
  const ext = b as Building & {
    body_size?: readonly [number, number];
    porch_depth?: number;
    base_height?: number;
    peak_height?: number;
  };
  const W = ext.body_size?.[0] ?? 5.6;
  const D = ext.body_size?.[1] ?? 6.4;
  const H = b.height;
  const PEAK_H = ext.peak_height ?? b.height + b.ridge;
  const PORCH_D = ext.porch_depth ?? 1.72;
  const baseY = ext.base_height ?? 0.28;
  const wt = 0.18;

  const P = (p: V3): V3 => [cx - p[0], groundY + p[1], cz - p[2]];
  const Rv = (v: V3): V3 => [-v[0], v[1], -v[2]];
  const sub = (a: V3, c: V3): V3 => [a[0] - c[0], a[1] - c[1], a[2] - c[2]];
  const cross = (a: V3, c: V3): V3 => [a[1] * c[2] - a[2] * c[1], a[2] * c[0] - a[0] * c[2], a[0] * c[1] - a[1] * c[0]];
  const norm = (a: V3): V3 => {
    const l = Math.hypot(a[0], a[1], a[2]) || 1;
    return [a[0] / l, a[1] / l, a[2] / l];
  };

  const eulerAxes = (rx: number, ry: number, rz: number): [V3, V3, V3] => {
    const c1 = Math.cos(rx), s1 = Math.sin(rx);
    const c2 = Math.cos(ry), s2 = Math.sin(ry);
    const c3 = Math.cos(rz), s3 = Math.sin(rz);
    return [
      [c2 * c3, c1 * s3 + s1 * s2 * c3, s1 * s3 - c1 * s2 * c3],
      [-c2 * s3, c1 * c3 - s1 * s2 * s3, s1 * c3 + c1 * s2 * s3],
      [s2, -s1 * c2, c1 * c2],
    ];
  };
  const ROOT: Frame = { o: [0, 0, 0], m: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] };
  const F = (px: number, py: number, pz: number, rx = 0, ry = 0, rz = 0): Frame => ({ o: [px, py, pz], m: eulerAxes(rx, ry, rz) });
  const mvec = (fr: Frame, v: V3): V3 => [
    fr.m[0][0] * v[0] + fr.m[1][0] * v[1] + fr.m[2][0] * v[2],
    fr.m[0][1] * v[0] + fr.m[1][1] * v[1] + fr.m[2][1] * v[2],
    fr.m[0][2] * v[0] + fr.m[1][2] * v[1] + fr.m[2][2] * v[2],
  ];
  const fpt = (fr: Frame, p: V3): V3 => {
    const v = mvec(fr, p);
    return [fr.o[0] + v[0], fr.o[1] + v[1], fr.o[2] + v[2]];
  };
  const child = (parent: Frame, local: Frame): Frame => ({
    o: fpt(parent, local.o),
    m: [mvec(parent, local.m[0]), mvec(parent, local.m[1]), mvec(parent, local.m[2])],
  });

  const pushVert = (key: string, p: V3, n: V3, u: number, v: number) => {
    batches.get(key).vertices.push(p[0], p[1], p[2], n[0], n[1], n[2], u, v);
  };

  /** 带朝向的盒体（UV 以米为单位，可用 uvMul 调整贴图平铺尺度）。 */
  const box = (key: string, size: V3, centerLocal: V3, fr: Frame = ROOT, rx = 0, ry = 0, rz = 0, uvMul = 1) => {
    const batch = batches.get(key);
    const centerW = P(fpt(fr, centerLocal));
    const le = eulerAxes(rx, ry, rz);
    const axes: [V3, V3, V3] = [Rv(mvec(fr, le[0])), Rv(mvec(fr, le[1])), Rv(mvec(fr, le[2]))];
    const half: V3 = [size[0] / 2, size[1] / 2, size[2] / 2];
    const combos: readonly (readonly [number, number])[] = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
    for (let i = 0; i < 3; i++) {
      const a = (i + 1) % 3, c = (i + 2) % 3;
      for (const sgn of [-1, 1] as const) {
        const n: V3 = [axes[i][0] * sgn, axes[i][1] * sgn, axes[i][2] * sgn];
        const base = batch.vertices.length / 8;
        for (const [sa, sc] of combos) {
          const l: V3 = [0, 0, 0];
          l[i] = sgn * half[i]!;
          l[a] = sa * half[a]!;
          l[c] = sc * half[c]!;
          const wp: V3 = [
            centerW[0] + axes[0][0] * l[0] + axes[1][0] * l[1] + axes[2][0] * l[2],
            centerW[1] + axes[0][1] * l[0] + axes[1][1] * l[1] + axes[2][1] * l[2],
            centerW[2] + axes[0][2] * l[0] + axes[1][2] * l[1] + axes[2][2] * l[2],
          ];
          let u: number, v: number;
          if (i === 1) { u = l[0]; v = l[2]; }
          else if (i === 2) { u = l[0]; v = l[1]; }
          else { u = l[2]; v = l[1]; }
          pushVert(key, wp, n, u * uvMul, v * uvMul);
        }
        batch.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
      }
    }
  };

  /** 平面贴图片（局部 XY 平面、法线朝局部 +Z，UV 默认 0..1 整幅贴图）。 */
  const plane = (key: string, halfW: number, halfH: number, centerLocal: V3, fr: Frame = ROOT, uv: readonly [number, number, number, number] = [0, 0, 1, 1]) => {
    const batch = batches.get(key);
    const corners: V3[] = [
      P(fpt(fr, [centerLocal[0] - halfW, centerLocal[1] + halfH, centerLocal[2]])),
      P(fpt(fr, [centerLocal[0] + halfW, centerLocal[1] + halfH, centerLocal[2]])),
      P(fpt(fr, [centerLocal[0] + halfW, centerLocal[1] - halfH, centerLocal[2]])),
      P(fpt(fr, [centerLocal[0] - halfW, centerLocal[1] - halfH, centerLocal[2]])),
    ];
    const e1 = sub(corners[1]!, corners[0]!);
    const e2 = sub(corners[3]!, corners[0]!);
    const n = norm(cross(e2, e1));
    const uvs: V2[] = [[uv[0], uv[1]], [uv[2], uv[1]], [uv[2], uv[3]], [uv[0], uv[3]]];
    const base = batch.vertices.length / 8;
    for (let i = 0; i < 4; i++) pushVert(key, corners[i]!, n, uvs[i]![0], uvs[i]![1]);
    batch.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  };

  const tri = (key: string, pa: V3, pb: V3, pc: V3, fr: Frame = ROOT, uvs?: [V2, V2, V2]) => {
    const batch = batches.get(key);
    const A = P(fpt(fr, pa)), B = P(fpt(fr, pb)), C = P(fpt(fr, pc));
    const n = norm(cross(sub(B, A), sub(C, A)));
    const base = batch.vertices.length / 8;
    const uvA = uvs?.[0] ?? [pa[0], pa[1]];
    const uvB = uvs?.[1] ?? [pb[0], pb[1]];
    const uvC = uvs?.[2] ?? [pc[0], pc[1]];
    pushVert(key, A, n, uvA[0], uvA[1]);
    pushVert(key, B, n, uvB[0], uvB[1]);
    pushVert(key, C, n, uvC[0], uvC[1]);
    batch.indices.push(base, base + 1, base + 2);
  };

  /** 圆柱 / 圆台（任意端点）。 */
  const cyl = (key: string, aLocal: V3, bLocal: V3, r0: number, r1: number, fr: Frame = ROOT, sides = 12) => {
    const A = P(fpt(fr, aLocal)), B = P(fpt(fr, bLocal));
    batches.get(key).tube(A, B, r0, r1, sides);
  };
  /** 局部 Y 轴圆柱（可带欧拉倾斜）。 */
  const cylC = (key: string, height: number, r0: number, r1: number, centerLocal: V3, fr: Frame = ROOT, rx = 0, ry = 0, rz = 0, sides = 12) => {
    const le = eulerAxes(rx, ry, rz);
    const axis = mvec(fr, le[1]);
    const c = fpt(fr, centerLocal);
    const half = height / 2;
    cyl(key, [c[0] - axis[0] * half, c[1] - axis[1] * half, c[2] - axis[2] * half], [c[0] + axis[0] * half, c[1] + axis[1] * half, c[2] + axis[2] * half], r0, r1, ROOT, sides);
  };

  /** 椭球（支持任意朝向与三轴半径，平滑法线）。 */
  const ell = (key: string, radii: V3, centerLocal: V3, fr: Frame = ROOT, rx = 0, ry = 0, rz = 0, segs = 20, rings = 14, thetaStart = 0, thetaLen = Math.PI) => {
    const batch = batches.get(key);
    const centerW = P(fpt(fr, centerLocal));
    const le = eulerAxes(rx, ry, rz);
    const la: [V3, V3, V3] = [Rv(mvec(fr, le[0])), Rv(mvec(fr, le[1])), Rv(mvec(fr, le[2]))];
    const base = batch.vertices.length / 8;
    for (let j = 0; j <= rings; j++) {
      const theta = thetaStart + (j / rings) * thetaLen;
      const st = Math.sin(theta), ct = Math.cos(theta);
      for (let i = 0; i <= segs; i++) {
        const phi = (i / segs) * Math.PI * 2;
        const ux = st * Math.cos(phi), uy = ct, uz = st * Math.sin(phi);
        const px = radii[0] * ux, py = radii[1] * uy, pz = radii[2] * uz;
        const wp: V3 = [
          centerW[0] + la[0][0] * px + la[1][0] * py + la[2][0] * pz,
          centerW[1] + la[0][1] * px + la[1][1] * py + la[2][1] * pz,
          centerW[2] + la[0][2] * px + la[1][2] * py + la[2][2] * pz,
        ];
        const nl = norm([ux / radii[0], uy / radii[1], uz / radii[2]]);
        const wn: V3 = [
          la[0][0] * nl[0] + la[1][0] * nl[1] + la[2][0] * nl[2],
          la[0][1] * nl[0] + la[1][1] * nl[1] + la[2][1] * nl[2],
          la[0][2] * nl[0] + la[1][2] * nl[1] + la[2][2] * nl[2],
        ];
        pushVert(key, wp, norm(wn), i / segs, j / rings);
      }
    }
    for (let j = 0; j < rings; j++) {
      for (let i = 0; i < segs; i++) {
        const a = base + j * (segs + 1) + i;
        const b2 = a + 1;
        const c2 = a + segs + 1;
        const d2 = c2 + 1;
        batch.indices.push(a, b2, c2, b2, d2, c2);
      }
    }
  };

  /** 圆环（默认 XY 平面，可局部旋转、可截取圆弧）。 */
  const torus = (key: string, R: number, tubeR: number, centerLocal: V3, fr: Frame = ROOT, rx = 0, ry = 0, rz = 0, arcStart = 0, arcLen = Math.PI * 2, segR = 20, segT = 8) => {
    const batch = batches.get(key);
    const centerW = P(fpt(fr, centerLocal));
    const le = eulerAxes(rx, ry, rz);
    const la: [V3, V3, V3] = [Rv(mvec(fr, le[0])), Rv(mvec(fr, le[1])), Rv(mvec(fr, le[2]))];
    const base = batch.vertices.length / 8;
    for (let i = 0; i <= segR; i++) {
      const u = arcStart + (i / segR) * arcLen;
      const cu = Math.cos(u), su = Math.sin(u);
      for (let j = 0; j <= segT; j++) {
        const v = (j / segT) * Math.PI * 2;
        const cv = Math.cos(v), sv = Math.sin(v);
        const rr = R + tubeR * cv;
        const lx = rr * cu, ly = rr * su, lz = tubeR * sv;
        const wp: V3 = [
          centerW[0] + la[0][0] * lx + la[1][0] * ly + la[2][0] * lz,
          centerW[1] + la[0][1] * lx + la[1][1] * ly + la[2][1] * lz,
          centerW[2] + la[0][2] * lx + la[1][2] * ly + la[2][2] * lz,
        ];
        const nlx = cv * cu, nly = cv * su, nlz = sv;
        const wn: V3 = [
          la[0][0] * nlx + la[1][0] * nly + la[2][0] * nlz,
          la[0][1] * nlx + la[1][1] * nly + la[2][1] * nlz,
          la[0][2] * nlx + la[1][2] * nly + la[2][2] * nlz,
        ];
        pushVert(key, wp, norm(wn), i / segR, j / segT);
      }
    }
    for (let i = 0; i < segR; i++) {
      for (let j = 0; j < segT; j++) {
        const a = base + i * (segT + 1) + j;
        const b2 = a + 1;
        const c2 = a + segT + 1;
        const d2 = c2 + 1;
        batch.indices.push(a, c2, b2, b2, c2, d2);
      }
    }
  };

  // ════════════════════════════ 子构件辅助 ════════════════════════════
  /** 多格木窗（木框 + 十字窗棂 + 玻璃）。 */
  const addWindow = (w: number, h: number, x: number, y: number, z: number, rotY = 0) => {
    const fr = F(x, y, z, 0, rotY, 0);
    box('bc_dark', [w, 0.07, 0.14], [0, h / 2, 0], fr);
    box('bc_dark', [w, 0.08, 0.18], [0, -h / 2, 0.02], fr);
    box('bc_dark', [0.07, h, 0.14], [-w / 2, 0, 0], fr);
    box('bc_dark', [0.07, h, 0.14], [w / 2, 0, 0], fr);
    box('bc_dark', [0.035, h - 0.1, 0.08], [0, 0, 0], fr);
    box('bc_dark', [w - 0.1, 0.035, 0.08], [0, 0, 0], fr);
    plane('bc_glass', (w - 0.1) / 2, (h - 0.1) / 2, [0, 0, 0], fr);
  };

  /** 雕塑鱼（跳跃鲈鱼 / 标本鱼）：躯干 + 浅色腹部 + 尾鳍 + 背鳍 + 鱼眼。 */
  const addFish = (fr: Frame, posLocal: V3, scale: number, rotZ: number, bodyKey = 'bc_fish_green') => {
    const f = child(fr, F(posLocal[0], posLocal[1], posLocal[2], 0, 0, rotZ));
    ell(bodyKey, [0.18 * 2.4 * scale, 0.18 * 0.85 * scale, 0.18 * 0.45 * scale], [0, 0, 0], f, 0, 0, 0, 18, 12);
    ell('white', [0.16 * 2.1 * scale, 0.16 * 0.55 * scale, 0.16 * 0.42 * scale], [0, -0.05 * scale, 0], f, 0, 0, 0, 14, 10);
    tri('leaf_dark', [-0.46 * scale, 0.02 * scale, 0], [-0.62 * scale, 0.17 * scale, 0], [-0.56 * scale, 0.0, 0], f);
    tri('leaf_dark', [-0.46 * scale, 0.02 * scale, 0], [-0.56 * scale, 0.0, 0], [-0.62 * scale, -0.13 * scale, 0], f);
    tri('leaf_dark', [-0.22 * scale, 0.12 * scale, 0], [-0.04 * scale, 0.25 * scale, 0], [0.10 * scale, 0.11 * scale, 0], f);
    ell('bc_iron', [0.025 * scale, 0.025 * scale, 0.02 * scale], [0.31 * scale, 0.04 * scale, 0.06 * scale], f, 0, 0, 0, 10, 8);
  };

  /** 多节海钓竿（软木握把 + 轮座 + 竿身 + 纺车轮 + 导环）。 */
  const addRod = (parent: Frame, posLocal: V3, rx: number, rz: number, len: number, blankKey = 'bc_rod_dark') => {
    const f = child(parent, F(posLocal[0], posLocal[1], posLocal[2], rx, 0, rz));
    cylC('bc_light', 0.34, 0.016, 0.015, [0, 0.17, 0], f, 0, 0, 0, 8);
    cylC('bc_iron', 0.07, 0.017, 0.017, [0, 0.36, 0], f, 0, 0, 0, 8);
    cylC(blankKey, len, 0.011, 0.003, [0, len / 2 + 0.14, 0], f, 0, 0, 0, 8);
    box('bc_galv', [0.04, 0.014, 0.014], [0.025, 0.36, 0], f);
    cylC('bc_galv', 0.042, 0.026, 0.026, [0.052, 0.36, 0], f, 0, 0, Math.PI / 2, 10);
    for (let i = 1; i <= 4; i++) {
      const gy = 0.55 + i * ((len - 0.5) / 4.2);
      torus('bc_galv', 0.012 - i * 0.0018, 0.002, [0.014, gy, 0], f, 0, Math.PI / 2, 0, 0, Math.PI * 2, 10, 6);
    }
  };

  /** 长柄抄网（木柄 + 金属圈 + 绳网袋）。 */
  const addLandingNet = (parent: Frame, posLocal: V3, rx: number, ry: number, rz: number, handleLen = 1.45) => {
    const f = child(parent, F(posLocal[0], posLocal[1], posLocal[2], rx, ry, rz));
    cylC('bc_light', handleLen, 0.015, 0.014, [0, handleLen / 2, 0], f, 0, 0, 0, 8);
    const hoopY = handleLen + 0.21;
    torus('bc_iron', 0.22, 0.013, [0, hoopY, 0], f, 0, 0, 0, 0, Math.PI * 2, 18, 8);
    const tip: V3 = [0, hoopY - 0.24, 0];
    for (let i = 0; i < 10; i++) {
      const ang = (i / 10) * Math.PI * 2;
      cyl('bc_rope', [Math.cos(ang) * 0.215, hoopY, Math.sin(ang) * 0.215], tip, 0.004, 0.004, f, 5);
    }
    torus('bc_rope', 0.14, 0.005, [0, hoopY - 0.12, 0], f, 0, 0, 0, 0, Math.PI * 2, 14, 5);
  };

  /** 复古铁艺门廊灯笼。 */
  const addLantern = (parent: Frame, posLocal: V3) => {
    const f = child(parent, F(posLocal[0], posLocal[1], posLocal[2]));
    box('bc_iron', [0.02, 0.24, 0.02], [0, 0.12, 0], f);
    cyl('bc_iron', [0, -0.06, 0], [0, 0.06, 0], 0.16, 0.002, f, 10);
    cylC('bc_glow', 0.14, 0.058, 0.05, [0, -0.095, 0], f, 0, 0, 0, 10);
    for (let i = 0; i < 4; i++) {
      const ang = (i / 4) * Math.PI * 2 + Math.PI / 4;
      const bx = Math.cos(ang) * 0.068, bz = Math.sin(ang) * 0.068;
      cyl('bc_iron', [bx, -0.02, bz], [bx, -0.17, bz], 0.006, 0.006, f, 5);
    }
    torus('bc_iron', 0.07, 0.005, [0, -0.02, 0], f, 0, 0, 0, 0, Math.PI * 2, 12, 5);
    torus('bc_iron', 0.064, 0.005, [0, -0.17, 0], f, 0, 0, 0, 0, Math.PI * 2, 12, 5);
  };

  /** 红白浮漂。 */
  const addBobber = (parent: Frame, posLocal: V3, radius = 0.045) => {
    const f = child(parent, F(posLocal[0], posLocal[1], posLocal[2]));
    ell('coral', [radius, radius, radius], [0, 0, 0], f, 0, 0, 0, 12, 6, 0, Math.PI / 2);
    ell('white', [radius, radius, radius], [0, 0, 0], f, 0, 0, 0, 12, 6, Math.PI / 2, Math.PI / 2);
  };

  /** 垂挂绳网（斜向交叉绳线组成的网面）。 */
  const addDrapedNet = (centerLocal: V3, width: number, height: number) => {
    const fr = F(centerLocal[0], centerLocal[1], centerLocal[2]);
    const halfW = width / 2, halfH = height / 2;
    const step = 0.115;
    for (let c = -halfW - halfH; c <= halfW + halfH; c += step) {
      const x0 = Math.max(-halfW, c - halfH), x1 = Math.min(halfW, c + halfH);
      if (x1 - x0 < 0.03) continue;
      cyl('bc_rope', [x0, c - x0, 0], [x1, c - x1, 0], 0.0045, 0.0045, fr, 5);
    }
    for (let c = -halfW - halfH; c <= halfW + halfH; c += step) {
      const x0 = Math.max(-halfW, c - halfH), x1 = Math.min(halfW, c + halfH);
      if (x1 - x0 < 0.03) continue;
      cyl('bc_rope', [x0, x0 - c, 0], [x1, x1 - c, 0], 0.0045, 0.0045, fr, 5);
    }
  };

  // ════════════════════════════ 1) 地基 / 甲板 / 台阶 / 场地小品 ════════════════════════════
  box('bc_dark', [W + 0.24, baseY, D + 0.24], [0, baseY / 2, 0]);
  box('bc_deck', [W, TACKLE_FLOOR_THICKNESS_M, D], [0, baseY + TACKLE_FLOOR_SURFACE_OFFSET_M - TACKLE_FLOOR_THICKNESS_M / 2, 0], ROOT, 0, 0, 0, 0.5);
  for (const [sx, sz, sw, sd] of [[0, 5.55, 1.35, 0.42], [-0.08, 6.22, 1.25, 0.38], [0.06, 6.88, 1.3, 0.4]] as const) {
    box('stone', [sw, 0.05, sd], [sx, 0.025, sz]);
  }
  cyl('bc_dark', [3.25, 0, 6.25], [3.25, 0.72, 6.25], 0.12, 0.11, ROOT, 10);

  // ════════════════════════════ 2) 外墙 / 山墙 / 屋顶结构 ════════════════════════════
  const fz = D / 2 + wt / 2;
  const porchFrontZ = D / 2 + PORCH_D;

  box('bc_cedar', [W + wt * 2, H, wt], [0, baseY + H / 2, -D / 2 - wt / 2], ROOT, 0, 0, 0, 0.5);
  box('bc_int_wall', [W, H, 0.03], [0, baseY + H / 2, -D / 2 + 0.015], ROOT, 0, 0, 0, 0.5);
  const addGable = (z0: number, z1: number) => {
    const yb = baseY + H, ya = baseY + PEAK_H, hb = W / 2 + wt;
    const A0: V3 = [-hb, yb, z0], B0: V3 = [hb, yb, z0], C0: V3 = [0, ya, z0];
    const A1: V3 = [-hb, yb, z1], B1: V3 = [hb, yb, z1], C1: V3 = [0, ya, z1];
    const uvOf = (p: V3): V2 => [p[0] * 0.5, p[1] * 0.5];
    tri('bc_cedar', A0, B0, C0, ROOT, [uvOf(A0), uvOf(B0), uvOf(C0)]);
    tri('bc_cedar', A1, C1, B1, ROOT, [uvOf(A1), uvOf(C1), uvOf(B1)]);
    for (const [p, q] of [[A0, C0], [C0, B0]] as const) {
      const quad: V3[] = [p, q, [q[0], q[1], z1], [p[0], p[1], z1]];
      const nrm = norm(cross(sub(quad[1], quad[0]), sub(quad[3], quad[0])));
      const base = batches.get('bc_cedar').vertices.length / 8;
      const uvs: V2[] = [[p[2] * 0.5, 0], [q[2] * 0.5, 0], [q[2] * 0.5, 0.25], [p[2] * 0.5, 0.25]];
      for (let i = 0; i < 4; i++) pushVert('bc_cedar', P(quad[i]!), nrm, uvs[i]![0], uvs[i]![1]);
      batches.get('bc_cedar').indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
  };
  addGable(-D / 2 - wt, -D / 2);
  addGable(D / 2, D / 2 + wt);

  box('bc_dark', [0.56, 0.56, 0.08], [0, baseY + H + 0.88, -D / 2 - wt - 0.02]);
  for (let i = -2; i <= 2; i++) {
    box('bc_cedar', [0.44, 0.04, 0.09], [0, baseY + H + 0.88 + i * 0.09, -D / 2 - wt - 0.03], ROOT, 0, 0, 0, 0.5);
  }

  box('bc_dark', [1.06, 2.16, 0.1], [-0.85, baseY + 1.08, -D / 2 - wt - 0.02]);
  box('bc_light', [0.94, 2.04, 0.12], [-0.85, baseY + 1.08, -D / 2 - wt - 0.03]);
  box('bc_iron', [0.04, 0.12, 0.08], [-0.46, baseY + 1.04, -D / 2 - wt - 0.1]);
  addLantern(ROOT, [-0.85, baseY + 2.48, -D / 2 - wt - 0.18]);

  box('stone', [0.98, 0.08, 0.48], [0.65, 0.04, -D / 2 - wt - 0.26]);
  {
    const acFr = F(0.65, 0.39, -D / 2 - wt - 0.25);
    box('white', [0.82, 0.62, 0.34], [0, 0, 0], acFr);
    cylC('bc_iron', 0.04, 0.23, 0.23, [-0.12, 0, -0.17], acFr, 0, 0, 0, 20);
    cylC('bc_galv', 0.05, 0.06, 0.06, [-0.12, 0, -0.195], acFr, 0, 0, 0, 12);
    for (let i = 0; i < 6; i++) {
      box('bc_galv', [0.42, 0.016, 0.012], [-0.12, -0.15 + i * 0.06, -0.2], acFr);
    }
    box('bc_galv', [0.016, 0.44, 0.012], [-0.12, 0, -0.2], acFr);
    box('bc_galv', [0.44, 0.016, 0.012], [-0.12, 0, -0.2], acFr);
    cylC('bc_iron', 0.95, 0.022, 0.022, [0.38, 0.45, 0.12], acFr, 0, 0, 0, 8);
    for (const dx of [-0.28, 0.28]) box('bc_iron', [0.06, 0.08, 0.4], [dx, -0.35, 0.02], acFr);
  }

  {
    const woodFr = F(1.75, 0.09, -D / 2 - wt - 0.26);
    for (let row = 0; row < 4; row++) {
      const count = 6 - row;
      for (let c = 0; c < count; c++) {
        const lx = (c - (count - 1) / 2) * 0.145;
        cyl('bark', [lx, row * 0.115, -0.23], [lx, row * 0.115, 0.23], 0.065, 0.072, woodFr, 8);
      }
    }
  }

  {
    const gasFr = F(2.72, 0, -D / 2 - wt - 0.26);
    cylC('bc_galv', 0.72, 0.17, 0.17, [0, 0.4, 0], gasFr, 0, 0, 0, 16);
    ell('bc_galv', [0.17, 0.17, 0.17], [0, 0.76, 0], gasFr, 0, 0, 0, 16, 8, 0, Math.PI / 2);
    cylC('bc_iron', 0.12, 0.08, 0.08, [0, 0.94, 0], gasFr, 0, 0, 0, 12);
  }

  box('bc_cedar', [wt, H, D], [-W / 2 - wt / 2, baseY + H / 2, 0], ROOT, 0, 0, 0, 0.5);
  box('bc_int_wall', [0.03, H, D], [-W / 2 + 0.015, baseY + H / 2, 0], ROOT, 0, 0, 0, 0.5);
  addWindow(1.1, 1.2, -W / 2 - wt - 0.03, baseY + 1.65, -0.35, Math.PI / 2);

  box('bc_cedar', [wt, H, D], [W / 2 + wt / 2, baseY + H / 2, 0], ROOT, 0, 0, 0, 0.5);
  box('bc_int_wall', [0.03, H, D], [W / 2 - 0.015, baseY + H / 2, 0], ROOT, 0, 0, 0, 0.5);
  addWindow(1.05, 1.15, W / 2 + wt + 0.03, baseY + 1.62, 0.55, Math.PI / 2);
  box('bc_light', [0.06, 0.66, 0.88], [W / 2 + wt + 0.03, baseY + 1.72, -0.58]);
  plane('bc_sign_side', 0.42, 0.30, [0.002, 0, 0], F(W / 2 + wt + 0.062, baseY + 1.72, -0.58, 0, Math.PI / 2, 0));
  {
    const buoyFr = F(W / 2 + wt + 0.08, baseY + 1.72, -1.68, 0, Math.PI / 2, 0);
    torus('coral', 0.32, 0.09, [0, 0, 0], buoyFr, 0, 0, 0, 0, Math.PI * 2, 24, 12);
    for (let a = 0; a < 4; a++) {
      torus('white', 0.32, 0.094, [0, 0, 0], buoyFr, 0, 0, 0, a * (Math.PI / 2) - 0.22, 0.45, 8, 8);
    }
    box('bc_iron', [0.1, 0.06, 0.1], [W / 2 + wt + 0.03, baseY + 1.72 + 0.42, -1.68]);
  }
  for (let i = 0; i < 3; i++) {
    torus('bc_rod_green', 0.24 + i * 0.03, 0.022, [W / 2 + wt + 0.06, baseY + 0.72, -0.55], ROOT, 0, Math.PI / 2, 0, 0, Math.PI * 2, 20, 8);
  }
  {
    const sideBarrel = F(W / 2 + wt + 0.42, 0.42, 1.95);
    cylC('bc_dark', 0.82, 0.26, 0.24, [0, 0, 0], sideBarrel, 0, 0, 0, 14);
    for (const hy of [-0.24, 0.24]) {
      cylC('bc_iron', 0.04, 0.268, 0.268, [0, hy, 0], sideBarrel, 0, 0, 0, 14);
    }
  }
  box('bc_light', [0.56, 0.44, 0.68], [W / 2 + wt + 0.36, 0.22, -1.62]);
  box('bc_cedar', [0.46, 0.36, 0.52], [W / 2 + wt + 0.34, 0.62, -1.62], ROOT, 0, 0, 0, 0.5);

  // ════════════════════════════ 3) 正面立面 / 门廊 ════════════════════════════
  box('bc_cedar', [1.9, H, wt], [-W / 2 + 0.95, baseY + H / 2, fz], ROOT, 0, 0, 0, 0.5);
  box('bc_cedar', [1.9, H, wt], [W / 2 - 0.95, baseY + H / 2, fz], ROOT, 0, 0, 0, 0.5);
  box('bc_cedar', [1.84, 0.9, wt], [0, baseY + H - 0.45, fz], ROOT, 0, 0, 0, 0.5);

  // 双开玻璃木门 + 铜把手 + OPEN 挂牌由 buildTackleDoorMeshes 单独生成（可开合的独立实体），
  // 此处只保留门洞两侧墙体与门楣，避免与可动门扇重复/互相遮挡。

  addWindow(1.18, 1.25, -1.85, baseY + 1.56, fz + 0.12, 0);
  addWindow(1.18, 1.25, 1.85, baseY + 1.56, fz + 0.12, 0);

  box('bc_deck', [W + TACKLE_PORCH_WIDTH_EXTENSION_M, baseY, PORCH_D], [0, baseY / 2, D / 2 + PORCH_D / 2], ROOT, 0, 0, 0, 0.5);
  box('bc_dark', [2.15, 0.14, 0.34], [0, 0.14, porchFrontZ + 0.17]);
  box('bc_deck', [2.15, 0.12, 0.34], [0, 0.06, porchFrontZ + 0.46], ROOT, 0, 0, 0, 0.5);

  const awning = cfg.harbor_finish.tackle;
  for (const px of awning.posts) {
    box('bc_dark', [0.15, awning.postHeight, 0.15], [px, baseY + awning.postHeight / 2, porchFrontZ - awning.postInset]);
    box('bc_dark', [0.08, 0.56, 0.08], [px + (px < 0 ? 0.18 : -0.18), baseY + 2.24, porchFrontZ - 0.12], ROOT, 0, 0, px < 0 ? -0.78 : 0.78);
  }
  box('bc_dark', [W + 0.44, 0.14, 0.16], [0, baseY + 2.48, porchFrontZ - 0.12]);

  const addRailing = (xStart: number, xEnd: number, zPos: number) => {
    const len = Math.abs(xEnd - xStart);
    const mx = (xStart + xEnd) / 2;
    box('bc_dark', [len, 0.065, 0.08], [mx, baseY + 0.84, zPos]);
    box('bc_dark', [len, 0.055, 0.07], [mx, baseY + 0.16, zPos]);
    const count = Math.floor(len / 0.22);
    for (let i = 1; i < count; i++) {
      const bx = xStart + (i / count) * len;
      box('bc_light', [0.04, 0.66, 0.04], [bx, baseY + 0.5, zPos]);
    }
  };
  addRailing(-2.72, -1.12, porchFrontZ - 0.12);
  addRailing(1.12, 2.72, porchFrontZ - 0.12);

  const trim = cfg.harbor_finish.trim;
  box('bc_tin', [W + awning.width, trim.roofThickness, PORCH_D + awning.roofDepth],
    [0, baseY + awning.roofY, D / 2 + PORCH_D / 2 + awning.roofOffset], ROOT, awning.pitch, 0, 0, 0.25);

  {
    const sg = F(0, baseY + H + 0.56, D / 2 + 0.24);
    box('bc_dark', [2.82, 0.94, 0.10], [0, 0, 0], sg);
    plane('bc_sign_main', 1.36, 0.43, [0, 0, 0.055], sg);
    cyl('bc_light', [-1.2, 0.60, 0.06], [1.56, 0.76, 0.06], 0.018, 0.008, sg, 8);
    cyl('bc_iron', [1.32, 0.72, 0.08], [1.32, 1.1, 0.08], 0.003, 0.003, sg, 4);
    addBobber(sg, [1.32, 0.72, 0.08], 0.055);
    addFish(sg, [-0.08, 0.64, 0.14], 1.35, 0.14);
  }

  addLantern(ROOT, [-0.92, baseY + 2.42, porchFrontZ - 0.52]);
  addLantern(ROOT, [0.92, baseY + 2.42, porchFrontZ - 0.52]);
  box('bc_dark', [1.18, 0.022, 0.62], [0, baseY + 0.011, fz + 0.56]);

  {
    const af = F(1.62, 0, porchFrontZ + 0.65, 0, -0.34, 0);
    const front = child(af, F(0, 0.44, 0.13, -0.18, 0, 0));
    const back = child(af, F(0, 0.44, -0.13, 0.18, 0, 0));
    box('bc_dark', [0.56, 0.86, 0.03], [0, 0, 0], front);
    plane('bc_sign_af', 0.27, 0.42, [0, 0, 0.017], front);
    box('bc_dark', [0.56, 0.86, 0.03], [0, 0, 0], back);
  }

  {
    const rackFr = F(-1.92, baseY, fz + 0.42);
    box('bc_dark', [1.32, 0.06, 0.34], [0, 0.03, 0], rackFr);
    box('bc_dark', [1.32, 0.05, 0.18], [0, 0.92, -0.06], rackFr);
    for (const sx of [-0.62, 0.62]) box('bc_light', [0.06, 0.94, 0.28], [sx, 0.47, -0.02], rackFr);
    const rods: readonly [number, number, number, string][] = [
      [-0.5, 2.05, -0.04, 'bc_rod_dark'],
      [-0.3, 2.25, -0.02, 'bc_rod_green'],
      [-0.1, 1.92, 0.01, 'bc_rod_dark'],
      [0.1, 2.32, -0.03, 'bc_rod_dark'],
      [0.3, 2.12, 0.02, 'bc_rod_green'],
      [0.5, 1.98, 0.04, 'bc_rod_dark'],
    ];
    for (const [rx, len, tilt, key] of rods) addRod(rackFr, [rx, 0.05, 0], -0.08, tilt, len, key);
  }
  {
    const plaque = F(-2.96, baseY + 1.88, porchFrontZ - 0.12);
    box('bc_light', [0.04, 0.56, 0.38], [0, 0, 0], plaque);
    plane('bc_sign_bait', 0.18, 0.26, [0.022, 0, 0], child(plaque, F(0, 0, 0, 0, Math.PI / 2, 0)));
    for (const cz2 of [-0.12, 0.12]) cyl('bc_iron', [0, 0.3, cz2], [0, 0.62, cz2], 0.008, 0.008, plaque, 6);
  }
  {
    const bf = F(-2.96, 0, porchFrontZ + 0.32);
    cylC('bc_dark', 0.84, 0.28, 0.25, [0, 0.42, 0], bf, 0, 0, 0, 16);
    for (const hy of [-0.22, 0.22]) cylC('bc_iron', 0.045, 0.285, 0.285, [0, 0.42 + hy, 0], bf, 0, 0, 0, 16);
    for (let i = 0; i < 3; i++) {
      torus('bc_rope', 0.14 - i * 0.032, 0.022, [0, 0.86 + i * 0.02, 0], bf, Math.PI / 2, 0, 0, 0, Math.PI * 2, 18, 8);
    }
    cylC('bc_galv', 0.3, 0.16, 0.12, [0.46, 0.15, 0.12], bf, 0, 0, 0, 14);
    addLandingNet(bf, [0.24, 0, -0.18], -0.22, 0.4, 0.18, 1.38);
    addRod(bf, [-0.22, 0, -0.2], -0.18, -0.16, 2.05, 'bc_rod_dark');
  }
  addDrapedNet([-1.92, baseY + 2.16, porchFrontZ - 0.14], 1.65, 0.56);
  addBobber(ROOT, [-2.35, baseY + 1.88, porchFrontZ - 0.14], 0.048);
  addBobber(ROOT, [-1.52, baseY + 1.88, porchFrontZ - 0.14], 0.048);

  {
    const plaque = F(1.92, baseY + 2.38, fz + 0.1);
    cylC('bc_dark', 0.035, 0.28, 0.28, [0, 0, 0], plaque, Math.PI / 2, 0, 0, 18);
    addFish(ROOT, [1.92, baseY + 2.38, fz + 0.16], 0.62, 0, 'bc_fish_green');
  }
  {
    const coolerFr = F(1.98, baseY, fz + 0.58);
    box('bc_cooler', [0.76, 0.44, 0.44], [0, 0.22, 0], coolerFr);
    plane('bc_sign_cooler', 0.37, 0.21, [0, 0.22, 0.221], coolerFr);
    box('white', [0.79, 0.07, 0.47], [0, 0.46, 0], coolerFr);
    box('bc_red', [0.34, 0.16, 0.22], [-0.14, 0.57, 0], coolerFr);
    cylC('bc_galv', 0.32, 0.16, 0.13, [-0.56, 0.16, 0.08], coolerFr, 0, 0, 0, 14);
  }
  addLandingNet(ROOT, [2.58, baseY, porchFrontZ - 0.32], 0.22, -0.35, -0.14, 1.52);
  addRod(ROOT, [2.32, baseY, porchFrontZ - 0.34], 0.16, -0.08, 2.08, 'bc_rod_dark');
  addRod(ROOT, [2.46, baseY, porchFrontZ - 0.34], 0.16, -0.08, 2.22, 'bc_rod_green');
  {
    const plaque = F(2.86, baseY + 1.62, porchFrontZ - 0.12);
    box('bc_light', [0.04, 0.52, 0.34], [0, 0, 0], plaque);
    plane('bc_sign_bait', 0.16, 0.24, [0.022, 0, 0], child(plaque, F(0, 0, 0, 0, Math.PI / 2, 0)));
  }
  addDrapedNet([1.92, baseY + 2.18, porchFrontZ - 0.14], 1.62, 0.52);
  addBobber(ROOT, [1.92, baseY + 1.9, porchFrontZ - 0.14], 0.048);

  const halfSpan = W / 2 + trim.overhang[0]!;
  const roofEnd = trim.roofEnd[0]!;
  finishShop(makeEmitter(batches), shopFrame(-cx, groundY, -cz), {
    width: W, depth: D, front: D / 2, porch: PORCH_D, floor: baseY,
    height: H, peak: PEAK_H, span: halfSpan, roofEnd,
  }, 'tackle');
  const rise = PEAK_H - H;
  const slopeAng = Math.atan2(rise, halfSpan);
  const slopeLen = Math.hypot(halfSpan, rise);
  box('bc_tin', [slopeLen, 0.08, D + 2 * roofEnd], [-halfSpan / 2, baseY + H + rise / 2 - 0.04, 0], ROOT, 0, 0, slopeAng, 0.25);
  box('bc_tin', [slopeLen, 0.08, D + 2 * roofEnd], [halfSpan / 2, baseY + H + rise / 2 - 0.04, 0], ROOT, 0, 0, -slopeAng, 0.25);
  box('bc_galv', [0.24, 0.12, D + 0.84], [0, baseY + PEAK_H + 0.03, 0]);
  {
    const chimFr = F(-1.35, baseY + 4.38, -1.65);
    cylC('bc_galv', 1.55, 0.11, 0.11, [0, 0, 0], chimFr, 0, 0, 0, 14);
    cyl('bc_iron', [0, 0.78, 0], [0, 0.92, 0], 0.22, 0.02, chimFr, 14);
  }
  for (let z = -2.2; z <= 2.2; z += 2.2) {
    box('bc_dark', [W, 0.14, 0.12], [0, baseY + H - 0.08, z]);
  }
  for (const [lx, lz] of [[-1.05, -0.8], [1.15, -0.8], [0, 1.25]] as const) {
    const pf = F(lx, baseY + H - 0.45, lz);
    box('bc_iron', [0.02, 0.42, 0.02], [0, 0.21, 0], pf);
    cyl('bc_iron', [0, -0.06, 0], [0, 0.09, 0], 0.22, 0.02, pf, 14);
    ell('bc_bulb', [0.06, 0.06, 0.06], [0, -0.06, 0], pf, 0, 0, 0, 10, 8);
  }

  // ════════════════════════════ 4) 完整室内陈设 ════════════════════════════
  {
    const rackFr = F(-2.12, baseY, 2.02);
    cylC('bc_light', 0.06, 0.42, 0.45, [0, 0.03, 0], rackFr, 0, 0, 0, 18);
    cylC('bc_dark', 0.9, 0.045, 0.045, [0, 0.48, 0], rackFr, 0, 0, 0, 10);
    cylC('bc_light', 0.04, 0.36, 0.36, [0, 0.92, 0], rackFr, 0, 0, 0, 18);
    for (let i = 0; i < 8; i++) {
      const ang = (i / 8) * Math.PI * 2;
      addRod(rackFr, [Math.cos(ang) * 0.28, 0.05, Math.sin(ang) * 0.28], 0, 0, 2.1, 'bc_rod_dark');
    }
  }
  {
    const counterFr = F(0, baseY, 0);
    box('bc_dark', [2.1, 0.92, 0.54], [-1.7, 0.46, 0.35], counterFr);
    box('bc_light', [2.22, 0.06, 0.64], [-1.7, 0.95, 0.35], counterFr);
    box('bc_dark', [0.54, 0.92, 1.75], [-0.92, 0.46, -0.52], counterFr);
    box('bc_light', [0.64, 0.06, 1.85], [-0.92, 0.95, -0.52], counterFr);
  }
  box('bc_iron', [0.34, 0.24, 0.3], [-2.25, baseY + 1.1, 0.34]);
  box('bc_galv', [0.22, 0.14, 0.06], [-2.25, baseY + 1.26, 0.26]);
  for (let r = 0; r < 2; r++) for (let c = 0; c < 4; c++) {
    box('white', [0.035, 0.02, 0.035], [-2.36 + c * 0.07, baseY + 1.235, 0.20 + r * 0.06]);
  }
  cylC('bc_galv', 0.18, 0.11, 0.08, [-0.92, baseY + 1.07, 0.15], ROOT, 0, 0, 0, 14);
  cylC('bc_galv', 0.03, 0.13, 0.09, [-0.92, baseY + 1.19, 0.15], ROOT, 0, 0, 0, 14);
  box('white', [0.32, 0.02, 0.24], [-1.55, baseY + 0.99, 0.34]);
  box('bc_dark', [0.34, 0.012, 0.26], [-1.55, baseY + 0.978, 0.34]);
  ell('bc_brass', [0.04, 0.04, 0.04], [-1.12, baseY + 0.98, 0.48], ROOT, 0, 0, 0, 10, 6, 0, Math.PI / 2);
  const addStool = (x: number, z: number) => {
    const sf = F(x, baseY, z);
    cylC('bc_light', 0.045, 0.18, 0.18, [0, 0.62, 0], sf, 0, 0, 0, 16);
    for (let i = 0; i < 4; i++) {
      const ang = (i / 4) * Math.PI * 2 + 0.4;
      cyl('bc_dark', [Math.cos(ang) * 0.14, 0, Math.sin(ang) * 0.14], [Math.cos(ang) * 0.10, 0.62, Math.sin(ang) * 0.10], 0.014, 0.018, sf, 6);
    }
    torus('bc_light', 0.13, 0.012, [0, 0.24, 0], sf, Math.PI / 2, 0, 0, 0, Math.PI * 2, 14, 6);
  };
  addStool(-0.32, -0.82);
  addStool(-0.32, -0.15);
  addStool(-1.32, 0.95);
  addStool(-2.05, 0.95);

  box('bc_light', [1.35, 0.06, 0.36], [-1.92, baseY + 0.03, -2.92]);
  box('bc_dark', [1.35, 0.05, 0.28], [-1.92, baseY + 1.05, -2.98]);
  for (let i = 0; i < 8; i++) {
    addRod(ROOT, [-2.48 + i * 0.16, baseY + 0.05, -2.92], 0, 0, 2.22, 'bc_rod_dark');
  }
  box('bc_pegboard', [1.56, 0.96, 0.04], [-0.25, baseY + 1.62, -3.14]);
  box('bc_dark', [1.28, 0.6, 0.045], [-0.25, baseY + 2.48, -3.14]);
  plane('bc_sign_chalk', 0.62, 0.28, [-0.25, baseY + 2.48, -3.116]);
  box('bc_dark', [1.56, 0.86, 0.52], [-0.25, baseY + 0.43, -2.86]);
  box('bc_light', [1.5, 0.06, 0.56], [-0.25, baseY + 0.88, -2.86]);
  const lureKeys = ['coral', 'shop_teal', 'shop_ochre', 'leaf_dark', 'bc_red'] as const;
  for (let r = 0; r < 2; r++) {
    for (let c = 0; c < 6; c++) {
      const k = lureKeys[(r + c) % 5]!;
      cylC(k, 0.085, 0.017, 0.017, [-0.85 + c * 0.24, baseY + 1.86 - r * 0.28, -3.09], ROOT, 0.4 + (r * 3 + c) * 0.35, 0, 1.25, 8);
    }
  }
  for (let c = 0; c < 5; c++) {
    cylC(lureKeys[c]!, 0.04, 0.06, 0.06, [-0.73 + c * 0.24, baseY + 1.28, -3.09], ROOT, Math.PI / 2, 0, 0, 14);
  }
  {
    const shelf = F(1.65, baseY, -2.82);
    for (const [px, pz] of [[-0.86, -0.24], [0.86, -0.24], [-0.86, 0.24], [0.86, 0.24]] as const) {
      box('bc_iron', [0.04, 2.25, 0.04], [px, 1.125, pz], shelf);
    }
    for (const sy of [0.14, 0.74, 1.34, 1.94]) box('bc_light', [1.78, 0.03, 0.52], [0, sy, 0], shelf);
    box('bc_cooler', [0.62, 0.36, 0.36], [-0.42, 0.34, 0], shelf);
    box('white', [0.64, 0.06, 0.38], [-0.42, 0.54, 0], shelf);
    for (let i = 0; i < 4; i++) {
      const tx = -0.58 + i * 0.38;
      box(lureKeys[i]!, [0.3, 0.16, 0.24], [tx, 0.84, 0], shelf);
      box(lureKeys[(i + 2) % 5]!, [0.26, 0.15, 0.22], [tx, 1.44, 0], shelf);
    }
    addFish(shelf, [0, 2.65, -0.30], 0.75, 0, 'bc_fish_green');
  }

  box('bc_dark', [0.48, 2.0, 1.35], [2.52, baseY + 1.0, -1.45]);
  {
    const tank = F(2.38, baseY, 0.35);
    box('bc_dark', [0.68, 0.82, 1.42], [0, 0.41, 0], tank);
    box('bc_iron', [0.58, 0.06, 1.28], [0, 0.85, 0], tank);
    box('bc_water', [0.58, 0.58, 1.28], [0, 1.18, 0], tank);
    box('bc_iron', [0.62, 0.04, 1.32], [0, 1.49, 0], tank);
    box('bc_bulb', [0.06, 0.03, 1.18], [0.28, 1.45, 0], tank);
    for (let i = 0; i < 6; i++) {
      const fz2 = (i - 2.5) * 0.19 + (i % 2 ? 0.05 : -0.04);
      const fy = 1.04 + (i % 3) * 0.12;
      ell(i % 2 === 0 ? 'fish_silver' : 'white', [0.022, 0.038, 0.062], [-0.12 + (i % 2) * 0.1, fy, fz2], tank, 0, 0, 0, 10, 7);
    }
    for (let i = 0; i < 4; i++) {
      const gz = -0.45 + i * 0.3;
      cyl('leaf_dark', [0.22, 0.88, gz], [0.25, 1.2, gz + 0.06], 0.03, 0.004, tank, 5);
    }
    for (let i = 0; i < 8; i++) {
      const by = 0.95 + ((i * 0.17) % 0.5);
      ell('white', [0.01, 0.01, 0.01], [0.12, by, -0.42 + (i % 3) * 0.05], tank, 0, 0, 0, 6, 4);
    }
  }
  addLandingNet(ROOT, [2.55, baseY, 1.42], 0, 0, 0.12, 1.55);
  cylC('white', 0.36, 0.18, 0.14, [2.38, baseY + 0.18, 1.92], ROOT, 0, 0, 0, 14);
  cylC('bc_galv', 0.36, 0.18, 0.14, [2.38, baseY + 0.18, 2.38], ROOT, 0, 0, 0, 14);
}

/**
 * 生成单扇可开合店门的局部几何（原点在铰链底部，门扇由铰链沿 dir 方向伸展：
 * 门扇 a 沿 +X、门扇 b 沿 -X；y 以地面为 0；正面（港湾侧）朝局部 -Z）。
 * 门扇为木框 + 下裙板 + 双面玻璃 + 铜把手；门扇 a 另带 OPEN 挂牌。
 */
function appendDoorLeafGeometry(
  batches: Batches,
  leaf: TackleDoorLeaf,
  keyPrefix: string,
  origin: readonly [number, number, number],
): void {
  const spec = tackleDoorSpec();
  const leafW = spec.leafWidthM;
  const leafH = spec.leafHeightM;
  const baseY = spec.baseHeightM;
  const dir = leaf === 'a' ? 1 : -1;
  const k = (mat: string) => `${keyPrefix}${mat}`;
  const lx = (u: number) => dir * u;

  const box = (mat: string, u0: number, u1: number, y0: number, y1: number, z0: number, z1: number) => {
    const center: V3 = [origin[0] + (lx(u0) + lx(u1)) / 2, origin[1] + (y0 + y1) / 2, origin[2] + (z0 + z1) / 2];
    batches.get(k(mat)).box(center, [Math.abs(u1 - u0), y1 - y0, z1 - z0]);
  };

  const quad = (mat: string, corners: readonly [V3, V3, V3, V3], uvs: readonly [V2, V2, V2, V2]) => {
    const batch = batches.get(k(mat));
    const a = corners[0];
    const b = corners[1];
    const c = corners[2];
    const e1: V3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const e2: V3 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const crossV: V3 = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    const len = Math.hypot(crossV[0], crossV[1], crossV[2]) || 1;
    const n: V3 = [crossV[0] / len, crossV[1] / len, crossV[2] / len];
    const base = batch.vertices.length / 8;
    for (let i = 0; i < 4; i++) {
      const p = corners[i]!;
      batch.vertices.push(
        origin[0] + p[0], origin[1] + p[1], origin[2] + p[2],
        n[0], n[1], n[2],
        uvs[i]![0], uvs[i]![1],
      );
    }
    batch.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  };

  // 木门扇：两侧竖梃 + 上横档 + 下裙板，中间留出玻璃窗
  const stile = 0.09;
  const topRail = 0.13;
  const bottomPanel = 0.85;
  box('bc_dark', 0, stile, baseY, baseY + leafH, -0.04, 0.04);
  box('bc_dark', leafW - stile, leafW, baseY, baseY + leafH, -0.04, 0.04);
  box('bc_dark', stile, leafW - stile, baseY, baseY + bottomPanel, -0.04, 0.04);
  box('bc_dark', stile, leafW - stile, baseY + leafH - topRail, baseY + leafH, -0.04, 0.04);

  // 玻璃窗（双面，正面朝 -Z、背面朝 +Z）
  const gx0 = Math.min(lx(stile), lx(leafW - stile));
  const gx1 = Math.max(lx(stile), lx(leafW - stile));
  const gy0 = baseY + bottomPanel;
  const gy1 = baseY + leafH - topRail;
  const glassUv: [V2, V2, V2, V2] = [[0, 1], [0, 0], [1, 0], [1, 1]];
  quad('bc_glass', [[gx0, gy0, -0.035], [gx0, gy1, -0.035], [gx1, gy1, -0.035], [gx1, gy0, -0.035]], glassUv);
  quad('bc_glass', [[gx1, gy0, 0.035], [gx1, gy1, 0.035], [gx0, gy1, 0.035], [gx0, gy0, 0.035]], glassUv);

  // 铜拉手（靠门缝一侧）
  box('bc_brass', 0.705, 0.735, baseY + 0.91, baseY + 1.13, -0.10, -0.02);

  if (leaf === 'a') {
    // OPEN 挂牌（挂于门扇 a 的玻璃上，朝港湾侧）
    box('bc_dark', 0.26, 0.58, baseY + 1.40, baseY + 1.56, -0.077, -0.062);
    quad(
      'bc_sign_open',
      [
        [0.27, baseY + 1.405, -0.086],
        [0.27, baseY + 1.555, -0.086],
        [0.57, baseY + 1.555, -0.086],
        [0.57, baseY + 1.405, -0.086],
      ],
      [[1, 1], [1, 0], [0, 0], [0, 1]],
    );
  }
}

/** 离线预览用：把关闭状态的双开店门（含 OPEN 挂牌）按世界坐标并入主批次。 */
export function appendTackleDoorPreview(batches: Batches): void {
  const spec = tackleDoorSpec();
  appendDoorLeafGeometry(batches, 'a', '', spec.hingeA);
  appendDoorLeafGeometry(batches, 'b', '', spec.hingeB);
}

/** 运行时用：按门扇/材质拆分为独立网格（局部坐标以铰链为原点），供场景实体旋转开合。 */
export function buildTackleDoorMeshes(): Record<string, MeshAsset> {
  const batches = new Batches();
  appendDoorLeafGeometry(batches, 'a', 'a_', [0, 0, 0]);
  appendDoorLeafGeometry(batches, 'b', 'b_', [0, 0, 0]);
  return batches.assets('mesh/tackle_door');
}
