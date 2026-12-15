import { model, sel } from '@forgeax/engine/modeling';
import type { Model } from '@forgeax/engine/modeling';
import { definePack } from '@forgeax/engine/pack/source';
import { err, ok } from '@forgeax/engine/types';
import type { MeshAsset, Result } from '@forgeax/engine/types';
import { MATERIAL_SLOTS, PACKAGE_IDS } from '../shared/asset-refs.ts';
import {
  BAY_SPAN_Z,
  COLUMN_HEIGHT,
  COLUMN_SHAFT_RADIUS,
  ENTRANCE_PORTAL,
  HALL_VAULT_HEIGHT,
  HALL_WIDTH,
  ROSE_WINDOW_LAYOUT,
  degToRad,
} from '../shared/hall-layout.ts';

type Vec2 = [number, number];
type Vec3 = [number, number, number];

const ARCH_MATERIAL_REFS = {
  [MATERIAL_SLOTS.archStone]: 'material/arch-stone',
  [MATERIAL_SLOTS.archStoneTrim]: 'material/arch-stone-trim',
  [MATERIAL_SLOTS.stoneFloor]: 'material/stone-floor',
  [MATERIAL_SLOTS.agedBronze]: 'material/aged-bronze',
  [MATERIAL_SLOTS.darkIron]: 'material/dark-iron',
  [MATERIAL_SLOTS.carvedWood]: 'material/carved-wood',
  [MATERIAL_SLOTS.glassLancet]: 'material/glass-lancet',
} as const;

function assertNoErrors(m: Model, name: string): void {
  const report = m.validate();
  const errors = report.issues.filter((i) => i.severity === 'error');
  if (errors.length > 0) {
    const first = errors[0]!;
    throw new Error(
      `Mesh validation failed for ${name}: ${first.code} — ${JSON.stringify(first.detail ?? {})}`,
    );
  }
}

function finishArchMesh(
  m: Model,
  key: string,
  uvScale = 2.4,
  customUv?: () => void,
): Result<MeshAsset, Error> {
  m.markSharp(sel.edges.dihedral('>', 36));
  if (customUv) {
    customUv();
  } else {
    m.uv.project({ mode: 'box', scale: uvScale });
  }
  assertNoErrors(m, `mesh/${key}`);
  const finished = m.finish({
    key,
    packageId: PACKAGE_IDS.materials,
    materials: ARCH_MATERIAL_REFS,
    normals: { mode: 'weighted' },
  });
  if (!finished.ok) return err(new Error(`${key}: ${finished.error.message}`));
  return ok(finished.value[`mesh/${key}`] as MeshAsset);
}

/**
 * Computes points along a two-centered Gothic pointed arch from left spring `(-halfSpan, springY)`
 * to apex `(0, apexY)` to right spring `(+halfSpan, springY)` in XY.
 */
function gothicArchPointsXY(
  halfSpan: number,
  springY: number,
  apexY: number,
  halfSteps: number,
): Vec2[] {
  const h = Math.max(0.05, apexY - springY);
  const w = halfSpan;
  // Two-centered circular arc passing through (-w, springY) and (0, apexY)
  // Center for left half lies at (xc, springY) with xc >= 0:
  // (xc + w)^2 = xc^2 + h^2 => xc = (h^2 - w^2) / (2 * w)
  const pts: Vec2[] = [];
  if (h > w * 1.02) {
    const xc = (h * h - w * w) / (2 * w);
    const R = xc + w;
    const endAngle = Math.atan2(h, xc); // angle from (-X) direction around (xc, springY)
    // Left side: from (-w, springY) (angle = PI) to (0, apexY) (angle = PI - endAngle)
    for (let i = 0; i <= halfSteps; i++) {
      const a = Math.PI - (endAngle * i) / halfSteps;
      pts.push([xc + R * Math.cos(a), springY + R * Math.sin(a)]);
    }
    // Right side: mirror of left side from apex to (+w, springY)
    for (let i = halfSteps - 1; i >= 0; i--) {
      const p = pts[i]!;
      pts.push([-p[0], p[1]]);
    }
  } else {
    // Fallback elliptical pointed arch when rise <= halfSpan
    for (let i = 0; i <= halfSteps; i++) {
      const t = i / halfSteps;
      const a = Math.PI * (1 - 0.5 * t);
      const x = w * Math.cos(a);
      const y = springY + h * Math.pow(Math.sin(a), 0.85);
      pts.push([x, y]);
    }
    for (let i = halfSteps - 1; i >= 0; i--) {
      const p = pts[i]!;
      pts.push([-p[0], p[1]]);
    }
  }
  return pts;
}

/**
 * Adds a closed rectangular-section arch rib swept/lofted along a 3D spine polyline.
 */
function addLoftRib(
  m: Model,
  spine: readonly Vec3[],
  halfW: number,
  halfH: number,
  upHint: Vec3,
  tag: string,
  material: string,
): void {
  const profiles: Vec3[][] = [];
  for (let i = 0; i < spine.length; i++) {
    const curr = spine[i]!;
    const prev = spine[Math.max(0, i - 1)]!;
    const next = spine[Math.min(spine.length - 1, i + 1)]!;
    let tx = next[0] - prev[0];
    let ty = next[1] - prev[1];
    let tz = next[2] - prev[2];
    const tLen = Math.hypot(tx, ty, tz) || 1;
    tx /= tLen;
    ty /= tLen;
    tz /= tLen;

    let ux = upHint[0];
    let uy = upHint[1];
    let uz = upHint[2];
    if (Math.abs(tx * ux + ty * uy + tz * uz) > 0.94) {
      ux = 0;
      uy = 0;
      uz = 1;
      if (Math.abs(tx * ux + ty * uy + tz * uz) > 0.94) {
        ux = 1;
        uy = 0;
        uz = 0;
      }
    }

    // side = normalize(tangent x up)
    let sx = ty * uz - tz * uy;
    let sy = tz * ux - tx * uz;
    let sz = tx * uy - ty * ux;
    const sLen = Math.hypot(sx, sy, sz) || 1;
    sx /= sLen;
    sy /= sLen;
    sz /= sLen;

    // trueUp = side x tangent
    const bx = sy * tz - sz * ty;
    const by = sz * tx - sx * tz;
    const bz = sx * ty - sy * tx;

    // Chamfered 6-point Gothic rib profile for rich shadow catch
    const k = 0.72;
    const offsets: readonly Vec2[] = [
      [-halfW, -halfH * k],
      [-halfW * k, -halfH],
      [halfW * k, -halfH],
      [halfW, -halfH * k],
      [halfW, halfH],
      [-halfW, halfH],
    ];
    profiles.push(
      offsets.map(([ox, oy]): Vec3 => [
        curr[0] + sx * ox + bx * oy,
        curr[1] + sy * ox + by * oy,
        curr[2] + sz * ox + bz * oy,
      ]),
    );
  }
  m.loft({
    profiles,
    caps: true,
    match: 'index',
    tag,
    label: tag,
    material,
  });
}

/** Adds an elliptical loft tube along 3D stations. */
function addLoftTube(
  m: Model,
  stations: readonly { readonly pos: Vec3; readonly rx: number; readonly ry: number }[],
  sides: number,
  tag: string,
  material: string,
): void {
  const profiles: Vec3[][] = [];
  for (let i = 0; i < stations.length; i++) {
    const curr = stations[i]!;
    const prev = stations[Math.max(0, i - 1)]!;
    const next = stations[Math.min(stations.length - 1, i + 1)]!;
    let tx = next.pos[0] - prev.pos[0];
    let ty = next.pos[1] - prev.pos[1];
    let tz = next.pos[2] - prev.pos[2];
    const tLen = Math.hypot(tx, ty, tz) || 1;
    tx /= tLen;
    ty /= tLen;
    tz /= tLen;

    const rHoriz = Math.hypot(curr.pos[0], curr.pos[2]);
    let refX = rHoriz > 1e-4 ? curr.pos[0] / rHoriz : 0;
    let refY = 0;
    let refZ = rHoriz > 1e-4 ? curr.pos[2] / rHoriz : 1;
    if (Math.abs(tx * refX + ty * refY + tz * refZ) > 0.92) {
      refX = 0;
      refY = 1;
      refZ = 0;
    }

    let rx = ty * refZ - tz * refY;
    let ry = tz * refX - tx * refZ;
    let rz = tx * refY - ty * refX;
    const rLen = Math.hypot(rx, ry, rz) || 1;
    rx /= rLen;
    ry /= rLen;
    rz /= rLen;

    const ux = ry * tz - rz * ty;
    const uy = rz * tx - rx * tz;
    const uz = rx * ty - ry * tx;

    const ring: Vec3[] = [];
    for (let s = 0; s < sides; s++) {
      const a = (s / sides) * Math.PI * 2;
      const lx = Math.cos(a) * curr.rx;
      const ly = Math.sin(a) * curr.ry;
      ring.push([
        curr.pos[0] + rx * lx + ux * ly,
        curr.pos[1] + ry * lx + uy * ly,
        curr.pos[2] + rz * lx + uz * ly,
      ]);
    }
    profiles.push(ring);
  }
  m.loft({
    profiles,
    caps: true,
    match: 'index',
    tag,
    label: tag,
    material,
  });
}

/** Extrudes an XY polygon from z = zMin to z = zMax. */
function extrudeXY(
  m: Model,
  points: readonly Vec2[],
  zMin: number,
  zMax: number,
  tag: string,
  material: string,
  holes?: readonly (readonly Vec2[])[],
): void {
  const depth = zMax - zMin;
  m.extrudePolygon({
    points: points.map(([x, y]) => [x, y] satisfies Vec2),
    holes: holes ? holes.map((h) => h.map(([x, y]) => [x, y] satisfies Vec2)) : undefined,
    depth,
    tag,
    label: tag,
    material,
  });
  if (Math.abs(zMin) > 1e-6) {
    m.translate(sel.tag(tag), [0, 0, zMin]);
  }
}

/** Adds a Gothic quatrefoil ornamental medallion ring on a vertical plane facing +/-Z. */
function addQuatrefoilMedallion(
  m: Model,
  cx: number,
  cy: number,
  zFace: number,
  radius: number,
  depth: number,
  tag: string,
  material: string,
): void {
  // 4 overlapping lobe rings forming a sculpted quatrefoil rim
  const lobeDist = radius * 0.46;
  const lobeR = radius * 0.42;
  const dirs: readonly Vec2[] = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];
  for (let i = 0; i < 4; i++) {
    const [dx, dy] = dirs[i]!;
    const lobeTag = `${tag}-lobe-${i}`;
    m.torus({
      radius: lobeR,
      tube: radius * 0.085,
      radialSegments: 5,
      tubularSegments: 10,
      center: [cx + dx * lobeDist, cy + dy * lobeDist, zFace + depth * 0.5],
      tag: lobeTag,
      label: lobeTag,
      material,
    });
  }
}

// ---------------------------------------------------------------------------
// 09 — Clustered Gothic Column & Wall-Engaged Pilaster
// ---------------------------------------------------------------------------

function buildGothicColumn(columnHeight: number): Result<MeshAsset, Error> {
  const m = model();
  const hScale = columnHeight / COLUMN_HEIGHT;
  const ys = (y: number) => y * hScale;

  // 1. Stepped square-chamfered Gothic plinth (Y in [0, 2.40 m], fits within R = 0.85 m collider)
  const plinthTiers: readonly { readonly w: number; readonly y0: number; readonly y1: number; readonly mat: string }[] = [
    { w: 1.54, y0: 0.0, y1: 0.24, mat: MATERIAL_SLOTS.archStone },
    { w: 1.42, y0: 0.24, y1: 0.42, mat: MATERIAL_SLOTS.archStoneTrim },
    { w: 1.30, y0: 0.42, y1: 0.56, mat: MATERIAL_SLOTS.archStoneTrim },
    { w: 1.18, y0: 0.56, y1: 2.02, mat: MATERIAL_SLOTS.archStone },
    { w: 1.32, y0: 2.02, y1: 2.16, mat: MATERIAL_SLOTS.archStoneTrim },
    { w: 1.42, y0: 2.16, y1: 2.34, mat: MATERIAL_SLOTS.archStoneTrim },
    { w: 1.24, y0: 2.34, y1: 2.44, mat: MATERIAL_SLOTS.archStone },
  ];
  for (let i = 0; i < plinthTiers.length; i++) {
    const t = plinthTiers[i]!;
    const h = ys(t.y1 - t.y0);
    m.box({
      size: [t.w, h, t.w],
      center: [0, ys(t.y0) + h * 0.5, 0],
      tag: `col-plinth-${i}`,
      label: `col-plinth-${i}`,
      material: t.mat,
    });
  }

  // 4 corner plinth stiles + 4 recessed Gothic trim panels with quatrefoil accents
  for (let i = 0; i < 4; i++) {
    const sx = i === 0 || i === 3 ? 1 : -1;
    const sz = i < 2 ? 1 : -1;
    m.box({
      size: [0.18, ys(1.48), 0.18],
      center: [sx * 0.55, ys(1.29), sz * 0.55],
      tag: `col-plinth-stile-${i}`,
      label: `col-plinth-stile-${i}`,
      material: MATERIAL_SLOTS.archStoneTrim,
    });
  }
  for (let side = 0; side < 4; side++) {
    const angleDeg = side * 90;
    const pTag = `col-plinth-panel-${side}`;
    m.box({
      size: [0.76, ys(1.18), 0.06],
      center: [0, ys(1.29), 0.60],
      tag: pTag,
      label: pTag,
      material: MATERIAL_SLOTS.archStoneTrim,
    });
    m.rotate(sel.tag(pTag), 'y', angleDeg, [0, 0, 0]);

    const qTag = `col-plinth-qf-${side}`;
    addQuatrefoilMedallion(m, 0, ys(1.29), 0.62, 0.24, 0.04, qTag, MATERIAL_SLOTS.archStoneTrim);
    m.rotate(
      sel
        .tag(`${qTag}-lobe-0`)
        .or(sel.tag(`${qTag}-lobe-1`))
        .or(sel.tag(`${qTag}-lobe-2`))
        .or(sel.tag(`${qTag}-lobe-3`)),
      'y',
      angleDeg,
      [0, 0, 0],
    );
  }

  // Molded octagonal transition base (Y in [2.44, 2.78 m])
  m.revolve({
    points: [
      [0, ys(2.44)],
      [0.64, ys(2.44)],
      [0.66, ys(2.56)],
      [0.58, ys(2.68)],
      [0.54, ys(2.78)],
      [0, ys(2.78)],
    ],
    segments: 8,
    tag: 'col-attic-base',
    label: 'col-attic-base',
    material: MATERIAL_SLOTS.archStoneTrim,
  });
  m.rotate(sel.tag('col-attic-base'), 'y', 22.5, [0, 0, 0]);

  // 2. Clustered Gothic shafts (Y in [2.75, 11.15 m]): core + 4 major + 4 minor shafts
  const shaftBot = ys(2.74);
  const shaftTop = ys(11.16);
  const shaftH = shaftTop - shaftBot;
  const shaftMidY = (shaftBot + shaftTop) * 0.5;
  const rCore = COLUMN_SHAFT_RADIUS * 0.78; // 0.437 m

  m.cylinder({
    radiusTop: rCore,
    radiusBottom: rCore,
    height: shaftH,
    radialSegments: 16,
    center: [0, shaftMidY, 0],
    tag: 'col-core-shaft',
    label: 'col-core-shaft',
    material: MATERIAL_SLOTS.archStone,
  });

  // 4 major engaged colonnettes at cardinal axes (0, 90, 180, 270 deg)
  for (let i = 0; i < 4; i++) {
    const rad = degToRad(i * 90);
    const ox = Math.sin(rad) * 0.44;
    const oz = Math.cos(rad) * 0.44;
    m.cylinder({
      radiusTop: 0.185,
      radiusBottom: 0.195,
      height: shaftH,
      radialSegments: 12,
      center: [ox, shaftMidY, oz],
      tag: `col-major-shaft-${i}`,
      label: `col-major-shaft-${i}`,
      material: MATERIAL_SLOTS.archStone,
    });
  }

  // 4 minor engaged colonnettes at diagonal axes (45, 135, 225, 315 deg)
  for (let i = 0; i < 4; i++) {
    const rad = degToRad(45 + i * 90);
    const ox = Math.sin(rad) * 0.45;
    const oz = Math.cos(rad) * 0.45;
    m.cylinder({
      radiusTop: 0.105,
      radiusBottom: 0.112,
      height: shaftH,
      radialSegments: 10,
      center: [ox, shaftMidY, oz],
      tag: `col-minor-shaft-${i}`,
      label: `col-minor-shaft-${i}`,
      material: MATERIAL_SLOTS.archStone,
    });
  }

  // 3. Aged-bronze molded shaft bands (base collar, mid-shaft ring, capital necking double ring)
  const bronzeBandHeights = [ys(2.82), ys(3.00), ys(6.95), ys(10.96), ys(11.12)];
  for (let b = 0; b < bronzeBandHeights.length; b++) {
    const yb = bronzeBandHeights[b]!;
    const bandR = b === 0 || b === 4 ? 0.655 : 0.64;
    const halfH = b === 2 ? 0.055 : 0.048;
    m.revolve({
      points: [
        [0.42, yb - halfH],
        [bandR, yb - halfH * 0.7],
        [bandR + 0.03, yb],
        [bandR, yb + halfH * 0.7],
        [0.42, yb + halfH],
        [0.42, yb - halfH],
      ],
      segments: 16,
      tag: `col-bronze-band-${b}`,
      label: `col-bronze-band-${b}`,
      material: MATERIAL_SLOTS.agedBronze,
    });
  }

  // 4. Flared foliate Gothic capital bell & 8 bronze acanthus crocket ribs (Y in [11.15, 12.22 m])
  m.revolve({
    points: [
      [0, ys(11.14)],
      [0.56, ys(11.14)],
      [0.62, ys(11.42)],
      [0.74, ys(11.78)],
      [0.92, ys(12.14)],
      [0.96, ys(12.24)],
      [0, ys(12.24)],
    ],
    segments: 16,
    tag: 'col-cap-bell',
    label: 'col-cap-bell',
    material: MATERIAL_SLOTS.archStoneTrim,
  });

  // 8 sculpted aged-bronze foliate leaf ribs curving upward & outward around the capital
  for (let i = 0; i < 8; i++) {
    const rad = degToRad(i * 45);
    const s = Math.sin(rad);
    const c = Math.cos(rad);
    const major = i % 2 === 0;
    const rx = major ? 0.145 : 0.11;
    const ry = major ? 0.095 : 0.075;
    addLoftTube(
      m,
      [
        { pos: [0.56 * s, ys(11.18), 0.56 * c], rx: rx * 0.85, ry: ry * 0.85 },
        { pos: [0.68 * s, ys(11.58), 0.68 * c], rx, ry },
        { pos: [0.88 * s, ys(11.96), 0.88 * c], rx: rx * 1.1, ry },
        { pos: [0.98 * s, ys(12.16), 0.98 * c], rx: rx * 0.72, ry: ry * 0.8 },
      ],
      6,
      `col-foliate-${i}`,
      MATERIAL_SLOTS.agedBronze,
    );
  }

  // 5. Heavy stepped chamfered/octagonal Gothic abacus slab (Y in [12.22, 12.80 m])
  m.revolve({
    points: [
      [0, ys(12.20)],
      [0.95, ys(12.20)],
      [1.04, ys(12.34)],
      [1.04, ys(12.56)],
      [1.12, ys(12.64)],
      [1.12, columnHeight],
      [0, columnHeight],
    ],
    segments: 8,
    tag: 'col-abacus',
    label: 'col-abacus',
    material: MATERIAL_SLOTS.archStoneTrim,
  });
  m.rotate(sel.tag('col-abacus'), 'y', 22.5, [0, 0, 0]);

  return finishArchMesh(m, 'gothic-column', 2.2);
}

function buildGothicPilaster(columnHeight: number): Result<MeshAsset, Error> {
  // Wall-engaged half-column pilaster: back flat at z = 0, protrudes into +Z (inward from wall)
  const m = model();
  const hScale = columnHeight / COLUMN_HEIGHT;
  const ys = (y: number) => y * hScale;

  // 1. Half stepped plinth (Y in [0, 2.44 m], z in [0, 0.70 m])
  const tiers: readonly { readonly w: number; readonly d: number; readonly y0: number; readonly y1: number; readonly mat: string }[] = [
    { w: 1.44, d: 0.72, y0: 0.0, y1: 0.28, mat: MATERIAL_SLOTS.archStone },
    { w: 1.30, d: 0.65, y0: 0.28, y1: 0.52, mat: MATERIAL_SLOTS.archStoneTrim },
    { w: 1.16, d: 0.58, y0: 0.52, y1: 2.04, mat: MATERIAL_SLOTS.archStone },
    { w: 1.34, d: 0.68, y0: 2.04, y1: 2.34, mat: MATERIAL_SLOTS.archStoneTrim },
    { w: 1.18, d: 0.60, y0: 2.34, y1: 2.52, mat: MATERIAL_SLOTS.archStoneTrim },
  ];
  for (let i = 0; i < tiers.length; i++) {
    const t = tiers[i]!;
    const h = ys(t.y1 - t.y0);
    m.box({
      size: [t.w, h, t.d],
      center: [0, ys(t.y0) + h * 0.5, t.d * 0.5],
      tag: `pil-plinth-${i}`,
      label: `pil-plinth-${i}`,
      material: t.mat,
    });
  }
  addQuatrefoilMedallion(m, 0, ys(1.28), 0.58, 0.22, 0.04, 'pil-qf', MATERIAL_SLOTS.archStoneTrim);

  // 2. Engaged half-clustered shafts (Y in [2.50, 11.16 m])
  const shaftBot = ys(2.50);
  const shaftTop = ys(11.16);
  const shaftH = shaftTop - shaftBot;
  const shaftMidY = (shaftBot + shaftTop) * 0.5;

  // Back backing pier
  m.box({
    size: [0.88, shaftH, 0.34],
    center: [0, shaftMidY, 0.17],
    tag: 'pil-back-pier',
    label: 'pil-back-pier',
    material: MATERIAL_SLOTS.archStone,
  });

  // 3 major engaged half-shafts (center +Z, left -X, right +X) + 2 diagonal minor shafts
  const shafts: readonly { readonly x: number; readonly z: number; readonly r: number }[] = [
    { x: 0.0, z: 0.42, r: 0.18 },
    { x: -0.40, z: 0.16, r: 0.16 },
    { x: 0.40, z: 0.16, r: 0.16 },
    { x: -0.32, z: 0.36, r: 0.095 },
    { x: 0.32, z: 0.36, r: 0.095 },
  ];
  for (let i = 0; i < shafts.length; i++) {
    const sh = shafts[i]!;
    m.cylinder({
      radiusTop: sh.r,
      radiusBottom: sh.r * 1.04,
      height: shaftH,
      radialSegments: 10,
      center: [sh.x, shaftMidY, sh.z],
      tag: `pil-shaft-${i}`,
      label: `pil-shaft-${i}`,
      material: MATERIAL_SLOTS.archStone,
    });
  }

  // Aged bronze half-bands
  for (const [idx, yb] of [ys(2.78), ys(6.95), ys(11.02)].entries()) {
    m.box({
      size: [1.14, 0.11, 0.64],
      center: [0, yb, 0.32],
      tag: `pil-band-${idx}`,
      label: `pil-band-${idx}`,
      material: MATERIAL_SLOTS.agedBronze,
    });
  }

  // 3. Flared half-capital + 5 bronze foliate crockets + stepped half-abacus (Y in [11.15, 12.80 m])
  m.loft({
    profiles: [
      [
        [-0.56, ys(11.14), 0.0],
        [0.56, ys(11.14), 0.0],
        [0.56, ys(11.14), 0.56],
        [-0.56, ys(11.14), 0.56],
      ],
      [
        [-0.78, ys(11.74), 0.0],
        [0.78, ys(11.74), 0.0],
        [0.72, ys(11.74), 0.72],
        [-0.72, ys(11.74), 0.72],
      ],
      [
        [-0.94, ys(12.22), 0.0],
        [0.94, ys(12.22), 0.0],
        [0.86, ys(12.22), 0.88],
        [-0.86, ys(12.22), 0.88],
      ],
    ],
    caps: true,
    match: 'index',
    tag: 'pil-cap-bell',
    label: 'pil-cap-bell',
    material: MATERIAL_SLOTS.archStoneTrim,
  });

  for (let i = 0; i < 5; i++) {
    const deg = -72 + i * 36;
    const rad = degToRad(deg);
    const s = Math.sin(rad);
    const c = Math.cos(rad);
    addLoftTube(
      m,
      [
        { pos: [0.54 * s, ys(11.20), Math.max(0.08, 0.54 * c)], rx: 0.11, ry: 0.08 },
        { pos: [0.74 * s, ys(11.72), Math.max(0.10, 0.72 * c)], rx: 0.12, ry: 0.085 },
        { pos: [0.90 * s, ys(12.14), Math.max(0.12, 0.88 * c)], rx: 0.09, ry: 0.075 },
      ],
      5,
      `pil-foliate-${i}`,
      MATERIAL_SLOTS.agedBronze,
    );
  }

  // Half abacus slab up to exact columnHeight
  const abH1 = ys(12.56) - ys(12.22);
  m.box({
    size: [1.92, abH1, 0.94],
    center: [0, ys(12.22) + abH1 * 0.5, 0.47],
    tag: 'pil-abacus-0',
    label: 'pil-abacus-0',
    material: MATERIAL_SLOTS.archStoneTrim,
  });
  const abH2 = columnHeight - ys(12.56);
  m.box({
    size: [2.04, abH2, 1.02],
    center: [0, ys(12.56) + abH2 * 0.5, 0.51],
    tag: 'pil-abacus-1',
    label: 'pil-abacus-1',
    material: MATERIAL_SLOTS.archStoneTrim,
  });

  return finishArchMesh(m, 'gothic-pilaster', 2.2);
}

// ---------------------------------------------------------------------------
// 10 — Modular Arcade, Lancet Wall, Clerestory, Ribbed Vault, Balustrade,
//      Floor Slab & End Walls (exact 5.2 m bay pitch, zero light leaks)
// ---------------------------------------------------------------------------

function buildArcadeBayArch(baySpan: number, columnHeight: number): Result<MeshAsset, Error> {
  // Local X in [-baySpan/2, +baySpan/2] (tiles seamlessly along colonnade),
  // Local Y in [12.35, 16.45] (origin at ground Y=0 so scene places at [+/-8.2, 0, bay.zCenter]),
  // Local Z in [-0.52, +0.52] (+Z faces inward into nave).
  const m = model();
  const halfBay = baySpan * 0.5; // 2.60 m
  const springY = columnHeight - 0.35; // 12.45 m (seats solidly onto column abacus)
  const archHalfSpan = halfBay - 0.38; // 2.22 m clear arch half-width
  const archApexY = springY + 3.15; // 15.60 m pointed apex
  const topY = 16.42;

  // 1. Solid pointed-arch spandrel masonry block via extrudePolygon (watertight, zero cracks)
  const archPts = gothicArchPointsXY(archHalfSpan, springY, archApexY, 10);
  const spandrelPoly: Vec2[] = [
    [-halfBay, springY],
    ...archPts, // (-archHalfSpan, springY) -> (0, archApexY) -> (+archHalfSpan, springY)
    [halfBay, springY],
    [halfBay, topY],
    [-halfBay, topY],
  ];
  extrudeXY(m, spandrelPoly, -0.48, 0.48, 'arcade-spandrel', MATERIAL_SLOTS.archStone);

  // 2. Stepped molded Gothic archivolt ribs framing the pointed arch on both +Z and -Z faces
  for (const [idx, zOff] of [-0.52, 0.52].entries()) {
    const innerSpine: Vec3[] = archPts.map(([x, y]) => [x, y, zOff]);
    addLoftRib(
      m,
      innerSpine,
      0.11,
      0.14,
      [0, 0, zOff > 0 ? 1 : -1],
      `arcade-archivolt-inner-${idx}`,
      MATERIAL_SLOTS.archStoneTrim,
    );

    const outerPts = gothicArchPointsXY(archHalfSpan + 0.24, springY, archApexY + 0.26, 10);
    const outerSpine: Vec3[] = outerPts.map(([x, y]) => [x, y, zOff * 1.06]);
    addLoftRib(
      m,
      outerSpine,
      0.08,
      0.09,
      [0, 0, zOff > 0 ? 1 : -1],
      `arcade-archivolt-outer-${idx}`,
      MATERIAL_SLOTS.archStoneTrim,
    );
  }

  // 3. Continuous horizontal triforium cornice ledge at top (Y in [16.12, 16.44 m])
  m.box({
    size: [baySpan, 0.20, 1.24],
    center: [0, 16.22, 0],
    tag: 'arcade-cornice-lower',
    label: 'arcade-cornice-lower',
    material: MATERIAL_SLOTS.archStoneTrim,
  });
  m.box({
    size: [baySpan, 0.14, 1.34],
    center: [0, 16.38, 0],
    tag: 'arcade-cornice-cap',
    label: 'arcade-cornice-cap',
    material: MATERIAL_SLOTS.archStoneTrim,
  });

  // 4. Aged-bronze sculpted apex keystone medallions on nave & aisle faces
  for (const [idx, zFace] of [-0.58, 0.58].entries()) {
    m.box({
      size: [0.34, 0.44, 0.12],
      center: [0, archApexY + 0.14, zFace],
      tag: `arcade-keystone-${idx}`,
      label: `arcade-keystone-${idx}`,
      material: MATERIAL_SLOTS.agedBronze,
    });
  }

  return finishArchMesh(m, 'arcade-bay-arch', 2.4);
}

function buildAisleWallLancet(baySpan: number): Result<MeshAsset, Error> {
  // Placed at [+/-OUTER_WALL_X, 0, bay.zCenter] with yaw = +90 deg (west) / -90 deg (east).
  // Local X in [-baySpan/2, +baySpan/2] = [-2.60, +2.60] (tiles seamlessly!).
  // Local Y in [0, 16.65], interior wall surface at z = 0, solid masonry extends outward z in [-0.92, 0].
  // Matches LANCET_WINDOW_PLACEMENTS: sillY = 2.60, width = 2.10, height = 9.50 -> topY = 12.10.
  const m = model();
  const halfBay = baySpan * 0.5; // 2.60 m
  const wallH = 16.65;
  const sillY = 2.60;
  const winHalfW = 1.05; // total width 2.10 m
  const winSpringY = 9.85;
  const winApexY = 12.10; // 2.60 + 9.50 = 12.10 m

  // 1. Solid outer masonry wall with exact pointed-arch lancet cutout (zero light leaks around perimeter)
  const outerRect: Vec2[] = [
    [-halfBay, 0.0],
    [halfBay, 0.0],
    [halfBay, wallH],
    [-halfBay, wallH],
  ];
  const archPts = gothicArchPointsXY(winHalfW, winSpringY, winApexY, 8);
  const windowHole: Vec2[] = [
    [-winHalfW, sillY],
    [winHalfW, sillY],
    ...archPts.slice().reverse(), // right spring -> apex -> left spring (CCW hole)
  ];
  extrudeXY(m, outerRect, -0.92, 0.0, 'lancet-wall-body', MATERIAL_SLOTS.archStone, [windowHole]);

  // 2. Recessed Gothic stained-glass lancet pane filling the aperture cleanly (z in [-0.52, -0.46])
  const glassArchPts = gothicArchPointsXY(winHalfW + 0.04, winSpringY, winApexY + 0.04, 8);
  const glassPoly: Vec2[] = [
    [-winHalfW - 0.04, sillY - 0.03],
    [winHalfW + 0.04, sillY - 0.03],
    ...glassArchPts.slice().reverse(),
  ];
  extrudeXY(m, glassPoly, -0.52, -0.46, 'lancet-glass-pane', MATERIAL_SLOTS.glassLancet);

  // 3. Stone window sill, molded interior jamb archivolts, central stone mullion & iron transoms
  m.box({
    size: [2.56, 0.24, 1.12],
    center: [0, sillY - 0.08, -0.44],
    tag: 'lancet-sill',
    label: 'lancet-sill',
    material: MATERIAL_SLOTS.archStoneTrim,
  });

  // Molded interior & exterior arch surround
  for (const [idx, zPos] of [-0.02, -0.88].entries()) {
    const spine: Vec3[] = [
      [-winHalfW, sillY, zPos],
      ...archPts.map(([x, y]): Vec3 => [x, y, zPos]),
      [winHalfW, sillY, zPos],
    ];
    addLoftRib(
      m,
      spine,
      0.11,
      0.12,
      [0, 0, zPos > -0.4 ? 1 : -1],
      `lancet-frame-${idx}`,
      MATERIAL_SLOTS.archStoneTrim,
    );
  }

  // Central stone vertical mullion & upper lancet tracery ring
  const mullionH = winSpringY + 0.75 - sillY;
  m.box({
    size: [0.11, mullionH, 0.26],
    center: [0, sillY + mullionH * 0.5, -0.48],
    tag: 'lancet-mullion-center',
    label: 'lancet-mullion-center',
    material: MATERIAL_SLOTS.archStoneTrim,
  });

  // Upper tracery oculus ring in the pointed arch head
  m.torus({
    radius: 0.42,
    tube: 0.055,
    radialSegments: 6,
    tubularSegments: 16,
    center: [0, winSpringY + 1.05, -0.48],
    tag: 'lancet-oculus',
    label: 'lancet-oculus',
    material: MATERIAL_SLOTS.archStoneTrim,
  });

  // 4 horizontal forged dark-iron glazing transom bars
  for (const [idx, ty] of [4.1, 5.7, 7.3, 8.9].entries()) {
    m.box({
      size: [winHalfW * 2.0, 0.045, 0.08],
      center: [0, ty, -0.48],
      tag: `lancet-transom-${idx}`,
      label: `lancet-transom-${idx}`,
      material: MATERIAL_SLOTS.darkIron,
    });
  }

  // 4. Lower interior wainscot / dado molding (Y in [0, 2.50 m])
  m.box({
    size: [baySpan, 0.34, 0.16],
    center: [0, 0.17, 0.08],
    tag: 'lancet-dado-base',
    label: 'lancet-dado-base',
    material: MATERIAL_SLOTS.archStoneTrim,
  });
  m.box({
    size: [baySpan, 0.18, 0.18],
    center: [0, 2.42, 0.09],
    tag: 'lancet-dado-rail',
    label: 'lancet-dado-rail',
    material: MATERIAL_SLOTS.archStoneTrim,
  });

  // 5. Exterior Gothic stepped buttress halves at bay edges (x = +/-2.60) matching 02_overhead_layout.png
  for (const [idx, sx] of [-1, 1].entries()) {
    m.box({
      size: [0.58, 15.8, 0.72],
      center: [sx * (halfBay - 0.29), 7.9, -1.26],
      tag: `lancet-buttress-main-${idx}`,
      label: `lancet-buttress-main-${idx}`,
      material: MATERIAL_SLOTS.archStone,
    });
    m.box({
      size: [0.68, 4.2, 0.96],
      center: [sx * (halfBay - 0.34), 2.1, -1.38],
      tag: `lancet-buttress-base-${idx}`,
      label: `lancet-buttress-base-${idx}`,
      material: MATERIAL_SLOTS.archStoneTrim,
    });
  }

  // Upper cornice cap along aisle wall top
  m.box({
    size: [baySpan, 0.32, 1.12],
    center: [0, wallH - 0.16, -0.46],
    tag: 'lancet-top-cornice',
    label: 'lancet-top-cornice',
    material: MATERIAL_SLOTS.archStoneTrim,
  });

  return finishArchMesh(m, 'aisle-wall-lancet', 2.4);
}

function buildClerestoryWall(baySpan: number, vaultHeight: number): Result<MeshAsset, Error> {
  // Upper nave clerestory wall sitting directly above arcade-bay-arch at [+/-8.2, 0, bay.zCenter]
  // Local X in [-baySpan/2, +baySpan/2], Local Y in [16.38, vaultHeight + 0.35], Local Z in [-0.46, +0.46].
  const m = model();
  const halfBay = baySpan * 0.5;
  const botY = 16.38;
  const topY = vaultHeight + 0.35; // 22.35 m (seals cleanly into roof vault)
  const sillY = 17.25;
  const winHalfW = 1.38;
  const winSpringY = 19.65;
  const winApexY = 21.15;

  // 1. Solid masonry upper clerestory wall with pointed-arch window aperture
  const outerRect: Vec2[] = [
    [-halfBay, botY],
    [halfBay, botY],
    [halfBay, topY],
    [-halfBay, topY],
  ];
  const archPts = gothicArchPointsXY(winHalfW, winSpringY, winApexY, 8);
  const windowHole: Vec2[] = [
    [-winHalfW, sillY],
    [winHalfW, sillY],
    ...archPts.slice().reverse(),
  ];
  extrudeXY(m, outerRect, -0.44, 0.44, 'clerestory-wall-body', MATERIAL_SLOTS.archStone, [
    windowHole,
  ]);

  // 2. Glazed stained-glass clerestory pane + stone mullions (zero exterior gaps)
  const glassPts = gothicArchPointsXY(winHalfW + 0.04, winSpringY, winApexY + 0.04, 8);
  const glassPoly: Vec2[] = [
    [-winHalfW - 0.04, sillY - 0.03],
    [winHalfW + 0.04, sillY - 0.03],
    ...glassPts.slice().reverse(),
  ];
  extrudeXY(m, glassPoly, -0.04, 0.04, 'clerestory-glass', MATERIAL_SLOTS.glassLancet);

  // Twin vertical stone mullions + oculus tracery
  for (const [idx, mx] of [-0.46, 0.46].entries()) {
    const mh = winSpringY + 0.55 - sillY;
    m.box({
      size: [0.10, mh, 0.24],
      center: [mx, sillY + mh * 0.5, 0],
      tag: `clerestory-mullion-${idx}`,
      label: `clerestory-mullion-${idx}`,
      material: MATERIAL_SLOTS.archStoneTrim,
    });
  }
  m.torus({
    radius: 0.44,
    tube: 0.06,
    radialSegments: 6,
    tubularSegments: 14,
    center: [0, winSpringY + 0.72, 0],
    tag: 'clerestory-oculus',
    label: 'clerestory-oculus',
    material: MATERIAL_SLOTS.archStoneTrim,
  });

  // Interior pointed arch trim frame + vertical bay-divider piers
  const frameSpine: Vec3[] = [
    [-winHalfW, sillY, 0.46],
    ...archPts.map(([x, y]): Vec3 => [x, y, 0.46]),
    [winHalfW, sillY, 0.46],
  ];
  addLoftRib(m, frameSpine, 0.11, 0.11, [0, 0, 1], 'clerestory-frame', MATERIAL_SLOTS.archStoneTrim);

  for (const [idx, sx] of [-1, 1].entries()) {
    m.box({
      size: [0.36, topY - botY, 1.08],
      center: [sx * (halfBay - 0.18), (botY + topY) * 0.5, 0.04],
      tag: `clerestory-pier-${idx}`,
      label: `clerestory-pier-${idx}`,
      material: MATERIAL_SLOTS.archStoneTrim,
    });
  }

  return finishArchMesh(m, 'clerestory-wall', 2.4);
}

function buildRibbedVaultBay(baySpan: number, vaultHeight: number): Result<MeshAsset, Error> {
  // Quadripartite Gothic ribbed vault + bronze central boss + solid enclosed vault webs
  // + west/east side-aisle vaulted roofs so CUTAWAY_ROOF_TAG cleanly hides the entire roof.
  // Origin at (0, 0, 0); placed at [0, 0, bay.zCenter] with identity rotation.
  // Local X in [-12.35, +12.35], Local Z in [-baySpan/2, +baySpan/2].
  const m = model();
  const halfBay = baySpan * 0.5; // 2.60 m
  const naveHalfW = 8.20;
  const springY = 16.20;
  const crownY = vaultHeight; // 22.00 m
  const roofTopY = vaultHeight + 0.55; // 22.55 m solid exterior roof deck

  // 1. Central Nave Pointed Vault Shell (extruded along Z with pointed-arch soffit and solid roof top)
  // Using 5 stepped longitudinal profile stations along Z to give true quadripartite domed groin curvature!
  const archHalfSteps = 8;
  const zStations = [-halfBay, -halfBay * 0.5, 0.0, halfBay * 0.5, halfBay];
  const vaultProfiles: Vec3[][] = [];

  for (const z of zStations) {
    // Slight dome crown lift toward bay center (z=0) for authentic Gothic quadripartite webbing
    const zNorm = Math.abs(z) / halfBay; // 0 at center, 1 at transverse rib
    const localApexY = crownY - zNorm * 0.32;
    const archPts = gothicArchPointsXY(naveHalfW + 0.08, springY, localApexY, archHalfSteps);
    // Closed cross-section ring in XY at z: soffit left->apex->right, then exterior roof gable right->peak->left
    const ring: Vec3[] = [
      ...archPts.map(([x, y]): Vec3 => [x, y, z]),
      [naveHalfW + 0.52, springY, z],
      [naveHalfW + 0.52, roofTopY - 1.15, z],
      [0.0, roofTopY + 0.45, z],
      [-naveHalfW - 0.52, roofTopY - 1.15, z],
      [-naveHalfW - 0.52, springY, z],
    ];
    vaultProfiles.push(ring);
  }
  m.loft({
    profiles: vaultProfiles,
    caps: true,
    match: 'index',
    tag: 'vault-nave-web',
    label: 'vault-nave-web',
    material: MATERIAL_SLOTS.archStone,
  });

  // 2. Sculpted Diagonal Gothic Cross-Ribs (X-pattern meeting at central boss)
  const diagSteps = 12;
  for (const [diagIdx, zSign] of [-1, 1].entries()) {
    const spine: Vec3[] = [];
    for (let i = 0; i <= diagSteps; i++) {
      const u = i / diagSteps; // 0..1
      const s = u * 2 - 1; // -1..+1
      const x = s * naveHalfW;
      const z = s * zSign * (halfBay - 0.06);
      // Pointed Gothic rib arch elevation
      const t = 1 - Math.abs(s);
      const y = springY + (crownY - 0.14 - springY) * Math.pow(Math.sin(t * Math.PI * 0.5), 0.72);
      spine.push([x, y, z]);
    }
    addLoftRib(m, spine, 0.19, 0.22, [0, 1, 0], `vault-diag-rib-${diagIdx}`, MATERIAL_SLOTS.archStoneTrim);
  }

  // 3. Transverse Pointed-Arch Ribs at z = +/- (halfBay - 0.14)
  for (const [tIdx, zPos] of [-halfBay + 0.14, halfBay - 0.14].entries()) {
    const tArch = gothicArchPointsXY(naveHalfW, springY, crownY - 0.42, 8);
    const spine: Vec3[] = tArch.map(([x, y]) => [x, y, zPos]);
    addLoftRib(
      m,
      spine,
      0.20,
      0.24,
      [0, 1, 0],
      `vault-transverse-rib-${tIdx}`,
      MATERIAL_SLOTS.archStoneTrim,
    );
  }

  // 4. Longitudinal Ridge Rib along crown X = 0
  m.box({
    size: [0.28, 0.24, baySpan],
    center: [0, crownY - 0.18, 0],
    tag: 'vault-ridge-rib',
    label: 'vault-ridge-rib',
    material: MATERIAL_SLOTS.archStoneTrim,
  });

  // 5. Central Aged-Bronze Foliate Boss Keystone at (0, crownY - 0.26, 0) matching 10_arcade_and_ribbed_vault.png
  m.revolve({
    points: [
      [0, crownY - 0.56],
      [0.24, crownY - 0.54],
      [0.48, crownY - 0.42],
      [0.64, crownY - 0.24],
      [0.58, crownY - 0.08],
      [0, crownY - 0.08],
    ],
    segments: 8,
    tag: 'vault-bronze-boss-core',
    label: 'vault-bronze-boss-core',
    material: MATERIAL_SLOTS.agedBronze,
  });
  for (let p = 0; p < 8; p++) {
    const a = degToRad(p * 45);
    const px = Math.sin(a) * 0.46;
    const pz = Math.cos(a) * 0.46;
    m.sphere({
      radius: 0.18,
      widthSegments: 8,
      heightSegments: 6,
      center: [px, crownY - 0.34, pz],
      tag: `vault-boss-petal-${p}`,
      label: `vault-boss-petal-${p}`,
      material: MATERIAL_SLOTS.agedBronze,
    });
  }

  // 6. West & East Side-Aisle Vaulted Roof Shells (|x| in [8.05, 12.45], Y in [12.80, 16.75])
  // Included in ribbed-vault-bay so hiding CUTAWAY_ROOF_TAG cleanly exposes both side aisles in 02_overhead & 04_cutaway!
  const aisleSpringY = 12.85;
  const aisleCrownY = 15.85;
  const aisleRoofY = 16.75;
  for (const [sideIdx, sideSign] of [-1, 1].entries()) {
    const xInner = sideSign * 8.15;
    const xOuter = sideSign * 12.35;
    const xMid = (xInner + xOuter) * 0.5;
    const aisleHalfW = Math.abs(xOuter - xInner) * 0.5;
    const aisleArch = gothicArchPointsXY(aisleHalfW - 0.15, aisleSpringY, aisleCrownY, 5);
    const leftX = Math.min(xInner, xOuter);
    const rightX = Math.max(xInner, xOuter);
    const aislePoly: Vec2[] = [
      ...aisleArch.map(([ax, ay]): Vec2 => [xMid + ax, ay]),
      [rightX, aisleSpringY],
      [rightX, aisleRoofY],
      [leftX, aisleRoofY],
      [leftX, aisleSpringY],
    ];
    extrudeXY(
      m,
      aislePoly,
      -halfBay,
      halfBay,
      `vault-aisle-shell-${sideIdx}`,
      MATERIAL_SLOTS.archStone,
    );

    // Side-aisle diagonal stone ribs + small bronze boss
    for (const [dIdx, zs] of [-1, 1].entries()) {
      const aSpine: Vec3[] = [];
      for (let i = 0; i <= 8; i++) {
        const s = (i / 8) * 2 - 1;
        const ax = xMid + s * (aisleHalfW - 0.18);
        const az = s * zs * (halfBay - 0.08);
        const t = 1 - Math.abs(s);
        const ay = aisleSpringY + (aisleCrownY - 0.12 - aisleSpringY) * Math.pow(Math.sin(t * Math.PI * 0.5), 0.75);
        aSpine.push([ax, ay, az]);
      }
      addLoftRib(
        m,
        aSpine,
        0.12,
        0.14,
        [0, 1, 0],
        `vault-aisle-rib-${sideIdx}-${dIdx}`,
        MATERIAL_SLOTS.archStoneTrim,
      );
    }
    m.sphere({
      radius: 0.24,
      widthSegments: 8,
      heightSegments: 6,
      center: [xMid, aisleCrownY - 0.16, 0],
      tag: `vault-aisle-boss-${sideIdx}`,
      label: `vault-aisle-boss-${sideIdx}`,
      material: MATERIAL_SLOTS.agedBronze,
    });
  }

  return finishArchMesh(m, 'ribbed-vault-bay', 2.8);
}

function buildAisleBalustrade(baySpan: number): Result<MeshAsset, Error> {
  // Low Gothic stone balustrade spanning cleanly between adjacent colonnade column plinths.
  // Local X in [-1.96, +1.96] (embeds cleanly into column plinths at x = +/-2.60 +/- 0.77).
  // Local Y in [0.0, 1.28], Local Z in [-0.26, +0.26].
  const m = model();
  const clearW = Math.max(2.6, baySpan - 1.26); // 3.94 m for 5.2 m bay
  const halfW = clearW * 0.5;
  const railH = 1.28;

  // 1. Stepped molded stone base plinth (Y in [0.0, 0.30])
  m.box({
    size: [clearW, 0.18, 0.52],
    center: [0, 0.09, 0],
    tag: 'bal-base-foot',
    label: 'bal-base-foot',
    material: MATERIAL_SLOTS.archStone,
  });
  m.box({
    size: [clearW, 0.12, 0.44],
    center: [0, 0.24, 0],
    tag: 'bal-base-mould',
    label: 'bal-base-mould',
    material: MATERIAL_SLOTS.archStoneTrim,
  });

  // 2. Heavy beveled coping stone top handrail (Y in [1.08, 1.28])
  m.box({
    size: [clearW, 0.08, 0.44],
    center: [0, 1.12, 0],
    tag: 'bal-top-under',
    label: 'bal-top-under',
    material: MATERIAL_SLOTS.archStoneTrim,
  });
  m.box({
    size: [clearW, 0.12, 0.56],
    center: [0, 1.22, 0],
    tag: 'bal-top-coping',
    label: 'bal-top-coping',
    material: MATERIAL_SLOTS.archStoneTrim,
  });

  // 3. 6 Gothic pointed-arch open tracery bays (Y in [0.30, 1.08])
  const arcadeCount = 6;
  const segW = clearW / arcadeCount;
  const postW = 0.11;
  for (let i = 0; i <= arcadeCount; i++) {
    const px = -halfW + i * segW;
    m.box({
      size: [postW, 0.78, 0.30],
      center: [px, 0.69, 0],
      tag: `bal-post-${i}`,
      label: `bal-post-${i}`,
      material: MATERIAL_SLOTS.archStoneTrim,
    });
  }

  // Pointed-arch spandrel lintel across each open slot
  for (let i = 0; i < arcadeCount; i++) {
    const cx = -halfW + (i + 0.5) * segW;
    const archW = (segW - postW) * 0.5;
    const aPts = gothicArchPointsXY(archW, 0.72, 1.01, 4);
    const poly: Vec2[] = [
      [cx - segW * 0.5, 0.72],
      ...aPts.map(([x, y]): Vec2 => [cx + x, y]),
      [cx + segW * 0.5, 0.72],
      [cx + segW * 0.5, 1.09],
      [cx - segW * 0.5, 1.09],
    ];
    extrudeXY(m, poly, -0.14, 0.14, `bal-arch-${i}`, MATERIAL_SLOTS.archStoneTrim);
  }

  return finishArchMesh(m, 'aisle-balustrade', 1.6);
}

function buildHallFloorSlab(): Result<MeshAsset, Error> {
  // Completely flat sanctuary stone floor at exact Y = 0.00 m (slab Y in [-0.50, 0.00]),
  // extending slightly past perimeter walls (25.0 x 41.0 m) so zero light leaks at wall seams.
  // Real-world meter UV scaling: 1 tile = 4.0 m (no stretching on stone-floor PBR).
  const m = model();
  const width = HALL_WIDTH + 1.0; // 25.0 m (X in [-12.5, +12.5])
  const length = 41.0; // 41.0 m (Z in [-20.5, +20.5])
  const thickness = 0.50;

  m.box({
    size: [width, thickness, length],
    center: [0, -thickness * 0.5, 0],
    tag: 'floor-slab',
    label: 'floor-slab',
    material: MATERIAL_SLOTS.stoneFloor,
  });

  return finishArchMesh(m, 'hall-floor-slab', 4.0, () => {
    // 1.0 UV unit per 4.0 meters (scale: 4.0 on box projection)
    m.uv.project({ mode: 'box', scale: 4.0 });
  });
}

function buildEndWallRose(vaultHeight: number): Result<MeshAsset, Error> {
  // Full solid 25.2 x 22.8 m Gothic sanctuary end wall placed at [0, 0, -20.0] (facing +Z into hall),
  // with an exact circular aperture centered at [0, 12.6] (R = 7.90 m, framed to 7.82 m by molded archivolts)
  // so the R = 8.0 m rose window (glass outer R = 7.52 m, stone rim R = 8.0 m) fits cleanly with ZERO perimeter light leaks!
  const m = model();
  const wallHalfW = HALL_WIDTH * 0.5 + 0.60; // 12.60 m (total 25.2 m)
  const wallH = vaultHeight + 0.80; // 22.80 m
  const roseCy = ROSE_WINDOW_LAYOUT.center[1]; // 12.60 m
  const holeR = ROSE_WINDOW_LAYOUT.radius - 0.10; // 7.90 m (10 cm overlap into 8.0 m stone rim)
  const holeSegs = 48;

  // 1. Solid end wall with exact circular hole (local z in [-0.60, +0.75] -> world z in [-20.60, -19.25])
  const outerRect: Vec2[] = [
    [-wallHalfW, 0.0],
    [wallHalfW, 0.0],
    [wallHalfW, wallH],
    [-wallHalfW, wallH],
  ];
  const circleHole: Vec2[] = [];
  for (let i = 0; i < holeSegs; i++) {
    const a = (i / holeSegs) * Math.PI * 2;
    circleHole.push([Math.cos(a) * holeR, roseCy + Math.sin(a) * holeR]);
  }
  extrudeXY(m, outerRect, -0.60, 0.75, 'end-rose-wall', MATERIAL_SLOTS.archStone, [circleHole]);

  // 2. Stepped circular molded stone archivolt rings framing the rose window opening on interior (+Z) face
  // Overlaps inward to R = 7.82 m (world z up to -19.05 m, seating flush against rose traceryFrontZ = -19.10 m)
  const archRings: readonly { readonly r: number; readonly tube: number; readonly z: number; readonly mat: string }[] = [
    { r: 7.98, tube: 0.18, z: 0.76, mat: MATERIAL_SLOTS.archStoneTrim },
    { r: 8.32, tube: 0.24, z: 0.84, mat: MATERIAL_SLOTS.archStoneTrim },
    { r: 8.66, tube: 0.16, z: 0.78, mat: MATERIAL_SLOTS.archStoneTrim },
    { r: 8.15, tube: 0.06, z: 0.96, mat: MATERIAL_SLOTS.agedBronze },
  ];
  for (let i = 0; i < archRings.length; i++) {
    const ar = archRings[i]!;
    m.torus({
      radius: ar.r,
      tube: ar.tube,
      radialSegments: 6,
      tubularSegments: 40,
      center: [0, roseCy, ar.z],
      tag: `end-rose-archivolt-${i}`,
      label: `end-rose-archivolt-${i}`,
      material: ar.mat,
    });
  }

  // 3. Lower Gothic blind arcade dado behind the altar dais (Y in [0.0, 4.45 m])
  m.box({
    size: [HALL_WIDTH, 0.45, 0.26],
    center: [0, 4.30, 0.88],
    tag: 'end-rose-dado-cornice',
    label: 'end-rose-dado-cornice',
    material: MATERIAL_SLOTS.archStoneTrim,
  });

  // Engaged vertical sanctuary wall pilasters at X = +/-8.2, +/-11.7, and subtle lower dado piers
  for (const [idx, px] of [-11.65, -8.20, -4.60, 4.60, 8.20, 11.65].entries()) {
    const isTall = Math.abs(px) >= 8.0;
    const ph = isTall ? 16.40 : 4.25;
    m.box({
      size: [isTall ? 0.86 : 0.42, ph, isTall ? 0.56 : 0.24],
      center: [px, ph * 0.5, isTall ? 1.02 : 0.86],
      tag: `end-rose-pier-${idx}`,
      label: `end-rose-pier-${idx}`,
      material: MATERIAL_SLOTS.archStoneTrim,
    });
  }

  // Framing pointed-arch stone hood spanning over the entire rose window across nave width
  const hoodPts = gothicArchPointsXY(8.75, 12.60, 21.85, 12);
  const hoodSpine: Vec3[] = hoodPts.map(([x, y]) => [x, y, 0.92]);
  addLoftRib(m, hoodSpine, 0.24, 0.26, [0, 0, 1], 'end-rose-hood-arch', MATERIAL_SLOTS.archStoneTrim);

  return finishArchMesh(m, 'end-wall-rose', 2.8);
}

function buildEndWallEntrance(vaultHeight: number): Result<MeshAsset, Error> {
  // Full solid 25.2 x 22.8 m Gothic entrance end wall placed at [0, 0, +20.0] (interior face faces -Z),
  // with a pointed-arch doorway opening matching ENTRANCE_PORTAL (width 4.44 m, apex Y = 7.45 m).
  const m = model();
  const wallHalfW = HALL_WIDTH * 0.5 + 0.60; // 12.60 m
  const wallH = vaultHeight + 0.80; // 22.80 m
  const doorHalfW = ENTRANCE_PORTAL.doorWidthTotal * 0.5 + 0.06; // 2.21 m
  const doorSpringY = 4.85;
  const doorApexY = 7.45;

  // 1. Single watertight U-shaped solid wall extruded along Z in [-0.75, +0.60] (world z in [19.25, 20.60])
  const archPts = gothicArchPointsXY(doorHalfW, doorSpringY, doorApexY, 10);
  const wallPoly: Vec2[] = [
    [-wallHalfW, 0.0],
    [-doorHalfW, 0.0],
    ...archPts, // (-doorHalfW, springY) -> (0, apexY) -> (+doorHalfW, springY)
    [doorHalfW, 0.0],
    [wallHalfW, 0.0],
    [wallHalfW, wallH],
    [-wallHalfW, wallH],
  ];
  extrudeXY(m, wallPoly, -0.75, 0.60, 'end-ent-wall', MATERIAL_SLOTS.archStone);

  // 2. Interior Gothic horizontal string courses & flanking engaged piers (on -Z interior face)
  for (const [idx, sy] of [2.45, 12.80, 16.40].entries()) {
    // Lower dado rail splits cleanly around the entrance portal
    if (sy < 12.6) {
      for (const [sIdx, side] of [-1, 1].entries()) {
        const w = 7.6;
        m.box({
          size: [w, 0.24, 0.22],
          center: [side * (4.55 + w * 0.5), sy, -0.84],
          tag: `end-ent-string-${idx}-${sIdx}`,
          label: `end-ent-string-${idx}-${sIdx}`,
          material: MATERIAL_SLOTS.archStoneTrim,
        });
      }
    } else {
      m.box({
        size: [HALL_WIDTH, 0.28, 0.26],
        center: [0, sy, -0.86],
        tag: `end-ent-string-${idx}`,
        label: `end-ent-string-${idx}`,
        material: MATERIAL_SLOTS.archStoneTrim,
      });
    }
  }

  for (const [idx, px] of [-11.65, -8.20, 8.20, 11.65].entries()) {
    m.box({
      size: [0.84, 16.40, 0.52],
      center: [px, 8.20, -0.98],
      tag: `end-ent-pier-${idx}`,
      label: `end-ent-pier-${idx}`,
      material: MATERIAL_SLOTS.archStoneTrim,
    });
  }

  // Upper blind pointed-arch relief gallery above entrance portal (Y in [13.2, 20.6])
  const blindArchPts = gothicArchPointsXY(4.40, 13.40, 20.60, 10);
  addLoftRib(
    m,
    blindArchPts.map(([x, y]): Vec3 => [x, y, -0.84]),
    0.22,
    0.24,
    [0, 0, -1],
    'end-ent-upper-arch',
    MATERIAL_SLOTS.archStoneTrim,
  );
  m.torus({
    radius: 2.15,
    tube: 0.14,
    radialSegments: 6,
    tubularSegments: 24,
    center: [0, 16.80, -0.82],
    tag: 'end-ent-blind-rose',
    label: 'end-ent-blind-rose',
    material: MATERIAL_SLOTS.archStoneTrim,
  });

  return finishArchMesh(m, 'end-wall-entrance', 2.8);
}

// ---------------------------------------------------------------------------
// 11 — Entrance Portal & Hinged Carved Oak Double Doors
// ---------------------------------------------------------------------------

function buildEntrancePortal(): Result<MeshAsset, Error> {
  // Reference: 11_entrance_door.png
  // Placed at ENTRANCE_PORTAL.center = [0, 0, 19.2].
  // Local X in [-4.50, +4.50], Y in [0.0, 12.50], Z in [-0.80, +0.80] (world z in [18.4, 20.0]).
  // Clear door opening: X in [-2.15, +2.15], Y in [0.0, 6.80].
  const m = model();
  const doorHalfW = ENTRANCE_PORTAL.doorLeafWidth; // 2.15 m

  // 1. Left & right stepped Gothic portal buttress piers + candle pedestals + pinnacles (X in +/- [2.18, 4.48])
  for (const [sIdx, side] of [-1, 1].entries()) {
    const cx = side * 3.32;

    // Lower quatrefoil pedestal base (Y in [0.0, 2.30], flat top ledge matching 11_entrance_door.png)
    m.box({
      size: [2.28, 0.34, 1.56],
      center: [cx, 0.17, 0.0],
      tag: `portal-ped-foot-${sIdx}`,
      label: `portal-ped-foot-${sIdx}`,
      material: MATERIAL_SLOTS.archStone,
    });
    m.box({
      size: [2.04, 1.66, 1.38],
      center: [cx, 1.17, 0.0],
      tag: `portal-ped-dado-${sIdx}`,
      label: `portal-ped-dado-${sIdx}`,
      material: MATERIAL_SLOTS.archStone,
    });
    m.box({
      size: [2.22, 0.28, 1.54],
      center: [cx, 2.14, 0.0],
      tag: `portal-ped-cap-${sIdx}`,
      label: `portal-ped-cap-${sIdx}`,
      material: MATERIAL_SLOTS.archStoneTrim,
    });
    // Quatrefoil carved medallions on both -Z (interior) and +Z (exterior) pedestal faces
    for (const [fIdx, zf] of [-0.70, 0.70].entries()) {
      addQuatrefoilMedallion(
        m,
        cx,
        1.18,
        zf,
        0.42,
        zf > 0 ? 0.05 : -0.05,
        `portal-ped-qf-${sIdx}-${fIdx}`,
        MATERIAL_SLOTS.archStoneTrim,
      );
    }

    // Mid-pier Gothic niche tower (Y in [2.28, 8.75]) with flanking colonnettes
    m.box({
      size: [1.74, 6.48, 1.24],
      center: [cx, 5.52, 0.0],
      tag: `portal-pier-mid-${sIdx}`,
      label: `portal-pier-mid-${sIdx}`,
      material: MATERIAL_SLOTS.archStone,
    });
    for (const [cIdx, xOff] of [-0.72, 0.72].entries()) {
      for (const [zfIdx, zOff] of [-0.56, 0.56].entries()) {
        m.cylinder({
          radiusTop: 0.13,
          radiusBottom: 0.14,
          height: 6.20,
          radialSegments: 8,
          center: [cx + xOff, 5.40, zOff],
          tag: `portal-col-${sIdx}-${cIdx}-${zfIdx}`,
          label: `portal-col-${sIdx}-${cIdx}-${zfIdx}`,
          material: MATERIAL_SLOTS.archStoneTrim,
        });
      }
    }
    // Mid-pier cornice band + bronze capital collar
    m.box({
      size: [2.00, 0.34, 1.44],
      center: [cx, 5.65, 0.0],
      tag: `portal-pier-band-${sIdx}`,
      label: `portal-pier-band-${sIdx}`,
      material: MATERIAL_SLOTS.archStoneTrim,
    });
    m.box({
      size: [1.96, 0.24, 1.42],
      center: [cx, 8.68, 0.0],
      tag: `portal-pier-cap-${sIdx}`,
      label: `portal-pier-cap-${sIdx}`,
      material: MATERIAL_SLOTS.agedBronze,
    });

    // Twin crowning Gothic pinnacle spires (Y in [8.80, 12.50 m])
    m.box({
      size: [1.34, 1.10, 1.10],
      center: [cx, 9.35, 0.0],
      tag: `portal-pin-base-${sIdx}`,
      label: `portal-pin-base-${sIdx}`,
      material: MATERIAL_SLOTS.archStoneTrim,
    });
    m.cone({
      radius: 0.68,
      height: 2.38,
      radialSegments: 4,
      center: [cx, 11.08, 0.0],
      tag: `portal-pin-spire-${sIdx}`,
      label: `portal-pin-spire-${sIdx}`,
      material: MATERIAL_SLOTS.archStoneTrim,
    });
    m.rotate(sel.tag(`portal-pin-spire-${sIdx}`), 'y', 45, [cx, 11.08, 0.0]);
    m.sphere({
      radius: 0.14,
      widthSegments: 8,
      heightSegments: 6,
      center: [cx, 12.36, 0.0],
      tag: `portal-pin-finial-${sIdx}`,
      label: `portal-pin-finial-${sIdx}`,
      material: MATERIAL_SLOTS.agedBronze,
    });
  }

  // 2. Stepped multi-order pointed-arch portal archivolts (3 concentric Gothic orders on both faces)
  const orders: readonly { readonly span: number; readonly springY: number; readonly apexY: number; readonly zHalf: number; readonly rw: number; readonly rh: number }[] = [
    { span: doorHalfW + 0.04, springY: 4.82, apexY: 7.42, zHalf: 0.44, rw: 0.16, rh: 0.18 },
    { span: doorHalfW + 0.42, springY: 4.82, apexY: 8.48, zHalf: 0.62, rw: 0.22, rh: 0.24 },
    { span: doorHalfW + 0.88, springY: 4.82, apexY: 9.75, zHalf: 0.76, rw: 0.26, rh: 0.28 },
  ];
  for (let o = 0; o < orders.length; o++) {
    const ord = orders[o]!;
    const pts = gothicArchPointsXY(ord.span, ord.springY, ord.apexY, 10);
    for (const [fIdx, zSign] of [-1, 1].entries()) {
      const spine: Vec3[] = [
        [-ord.span, 0.0, zSign * ord.zHalf],
        ...pts.map(([x, y]): Vec3 => [x, y, zSign * ord.zHalf]),
        [ord.span, 0.0, zSign * ord.zHalf],
      ];
      addLoftRib(
        m,
        spine,
        ord.rw,
        ord.rh,
        [0, 0, zSign],
        `portal-order-${o}-${fIdx}`,
        MATERIAL_SLOTS.archStoneTrim,
      );
    }
  }

  // 3. Outer triangular Gothic pediment gable hood (Y = 8.4 .. 12.1 m)
  for (const [fIdx, zSign] of [-1, 1].entries()) {
    const gableSpine: Vec3[] = [
      [-3.55, 8.65, zSign * 0.74],
      [0.0, 12.05, zSign * 0.74],
      [3.55, 8.65, zSign * 0.74],
    ];
    addLoftRib(
      m,
      gableSpine,
      0.24,
      0.26,
      [0, 0, zSign],
      `portal-gable-${fIdx}`,
      MATERIAL_SLOTS.archStoneTrim,
    );
  }
  m.sphere({
    radius: 0.20,
    widthSegments: 8,
    heightSegments: 6,
    center: [0, 12.22, 0],
    tag: 'portal-gable-finial',
    label: 'portal-gable-finial',
    material: MATERIAL_SLOTS.agedBronze,
  });

  // 4. Solid recessed Gothic tympanum lunette with 3 carved quatrefoil tracery medallions
  // Bridges the zone between the door pointed arch (apex 6.80 m) and outer portal arch (apex 9.75 m)
  const tympOuter = gothicArchPointsXY(doorHalfW + 0.85, 4.82, 9.70, 10);
  const tympInner = gothicArchPointsXY(doorHalfW + 0.02, 4.82, 6.84, 10);
  const tympPoly: Vec2[] = [
    ...tympOuter,
    ...tympInner.slice().reverse(),
  ];
  extrudeXY(m, tympPoly, -0.36, 0.36, 'portal-tympanum-back', MATERIAL_SLOTS.archStone);

  // 3 quatrefoil tracery medallions on both interior (-Z) and exterior (+Z) tympanum faces
  const medallions: readonly { readonly x: number; readonly y: number; readonly r: number }[] = [
    { x: 0.0, y: 8.18, r: 0.72 },
    { x: -1.16, y: 7.22, r: 0.44 },
    { x: 1.16, y: 7.22, r: 0.44 },
  ];
  for (let i = 0; i < medallions.length; i++) {
    const med = medallions[i]!;
    for (const [fIdx, zSign] of [-1, 1].entries()) {
      m.torus({
        radius: med.r,
        tube: 0.075,
        radialSegments: 5,
        tubularSegments: 14,
        center: [med.x, med.y, zSign * 0.42],
        tag: `portal-tymp-ring-${i}-${fIdx}`,
        label: `portal-tymp-ring-${i}-${fIdx}`,
        material: MATERIAL_SLOTS.archStoneTrim,
      });
      addQuatrefoilMedallion(
        m,
        med.x,
        med.y,
        zSign * 0.42,
        med.r * 0.72,
        zSign * 0.04,
        `portal-tymp-qf-${i}-${fIdx}`,
        MATERIAL_SLOTS.archStoneTrim,
      );
    }
  }

  return finishArchMesh(m, 'entrance-portal', 2.2);
}

function buildEntranceDoorLeaf(side: 'left' | 'right'): Result<MeshAsset, Error> {
  // Reference: 11_entrance_door.png
  // CRITICAL PIVOT CONTRACT:
  // - left door: origin at left hinge (x = 0), leaf extends into x in [0.0, +2.145]
  // - right door: origin at right hinge (x = 0), leaf extends into x in [-2.145, 0.0]
  // When placed at leftHingePos = [-2.15, 0, 19.35] & rightHingePos = [+2.15, 0, 19.35],
  // the two leaves meet seamlessly at X = 0 and swing cleanly on their outer hinges!
  const m = model();
  const dir = side === 'left' ? 1 : -1;
  const leafW = ENTRANCE_PORTAL.doorLeafWidth - 0.008; // 2.142 m (8 mm center seam)
  const doorH = ENTRANCE_PORTAL.doorHeight; // 6.80 m
  const springY = 4.78;
  const halfT = 0.11; // total oak leaf thickness 0.22 m

  // 1. Half-pointed-arch solid carved oak door slab
  // Full arch span = 2 * doorLeafWidth = 4.30 m; take the half from outer hinge (x=0) to center apex (x=dir*leafW)
  const fullArch = gothicArchPointsXY(ENTRANCE_PORTAL.doorLeafWidth, springY, doorH, 10);
  // fullArch[0..10] goes from (-2.15, springY) to (0, doorH)
  const topCurve: Vec2[] = [];
  for (let i = 0; i <= 10; i++) {
    const p = fullArch[i]!; // p[0] in [-2.15, 0]
    const distFromHinge = Math.min(leafW, p[0] + ENTRANCE_PORTAL.doorLeafWidth);
    topCurve.push([dir * distFromHinge, p[1]]);
  }
  const leafPoly: Vec2[] = [
    [0.0, 0.0],
    [dir * leafW, 0.0],
    ...topCurve.slice().reverse(), // from (dir*leafW, doorH) back to (0, springY)
  ];
  extrudeXY(m, leafPoly, -halfT, halfT, `door-${side}-slab`, MATERIAL_SLOTS.carvedWood);

  // 2. Vertical oak stile framing & bottom kick-rail on both faces (-Z interior & +Z exterior)
  for (const [fIdx, zSign] of [-1, 1].entries()) {
    const zSurf = zSign * (halfT + 0.025);
    // Outer hinge stile
    m.box({
      size: [0.22, springY, 0.05],
      center: [dir * 0.11, springY * 0.5, zSurf],
      tag: `door-stile-out-${fIdx}`,
      label: `door-stile-out-${fIdx}`,
      material: MATERIAL_SLOTS.carvedWood,
    });
    // Center meeting stile
    m.box({
      size: [0.18, doorH - 0.08, 0.05],
      center: [dir * (leafW - 0.09), (doorH - 0.08) * 0.5, zSurf],
      tag: `door-stile-in-${fIdx}`,
      label: `door-stile-in-${fIdx}`,
      material: MATERIAL_SLOTS.carvedWood,
    });
    // Vertical carved plank battens
    for (let p = 1; p <= 3; p++) {
      const bx = dir * (0.22 + (p / 4) * (leafW - 0.40));
      const bh = springY + (p / 4) * 1.15;
      m.box({
        size: [0.06, bh, 0.032],
        center: [bx, bh * 0.5, zSurf],
        tag: `door-batten-${fIdx}-${p}`,
        label: `door-batten-${fIdx}-${p}`,
        material: MATERIAL_SLOTS.carvedWood,
      });
    }

    // 3. Forged dark-iron horizontal hinge straps + bottom iron band
    const strapHeights = [0.34, 2.55, 4.35];
    for (let s = 0; s < strapHeights.length; s++) {
      const sy = strapHeights[s]!;
      const strapLen = s === 0 ? leafW : leafW * 0.94;
      m.box({
        size: [strapLen, s === 0 ? 0.34 : 0.14, 0.048],
        center: [dir * (strapLen * 0.5), sy, zSign * (halfT + 0.046)],
        tag: `door-strap-${fIdx}-${s}`,
        label: `door-strap-${fIdx}-${s}`,
        material: MATERIAL_SLOTS.darkIron,
      });
      // Decorative iron fleur-de-lis bracket diamonds along each strap
      for (let d = 1; d <= 3; d++) {
        const dx = dir * (d * strapLen * 0.28);
        m.box({
          size: [0.16, 0.24, 0.055],
          center: [dx, sy, zSign * (halfT + 0.05)],
          tag: `door-stud-${fIdx}-${s}-${d}`,
          label: `door-stud-${fIdx}-${s}-${d}`,
          material: MATERIAL_SLOTS.darkIron,
        });
      }
    }

    // Curved dark-iron foliate arch scroll bar hugging the upper leaf curve
    const scrollSpine: Vec3[] = topCurve.slice(1, 9).map(([tx, ty]): Vec3 => [
      tx * 0.92 + dir * 0.08,
      ty - 0.26,
      zSign * (halfT + 0.045),
    ]);
    addLoftRib(
      m,
      scrollSpine,
      0.045,
      0.035,
      [0, 0, zSign],
      `door-iron-scroll-${fIdx}`,
      MATERIAL_SLOTS.darkIron,
    );

    // 4. Aged-bronze half-starburst astral crest at center meeting stile (Y = 4.35 m)
    m.box({
      size: [0.28, 0.28, 0.07],
      center: [dir * (leafW - 0.21), 4.35, zSign * (halfT + 0.06)],
      tag: `door-crest-${fIdx}`,
      label: `door-crest-${fIdx}`,
      material: MATERIAL_SLOTS.agedBronze,
    });
    m.rotate(sel.tag(`door-crest-${fIdx}`), 'z', 45, [
      dir * (leafW - 0.21),
      4.35,
      zSign * (halfT + 0.06),
    ]);

    // 5. Sculpted aged-bronze escutcheon backplate & hanging iron/bronze ring handle (Y = 2.02 m)
    const handleX = dir * (leafW - 0.44);
    m.box({
      size: [0.22, 0.36, 0.05],
      center: [handleX, 2.08, zSign * (halfT + 0.05)],
      tag: `door-escutcheon-${fIdx}`,
      label: `door-escutcheon-${fIdx}`,
      material: MATERIAL_SLOTS.agedBronze,
    });
    m.torus({
      radius: 0.15,
      tube: 0.026,
      radialSegments: 6,
      tubularSegments: 14,
      center: [handleX, 1.88, zSign * (halfT + 0.095)],
      tag: `door-ring-${fIdx}`,
      label: `door-ring-${fIdx}`,
      material: MATERIAL_SLOTS.agedBronze,
    });
  }

  // Heavy cylindrical iron hinge barrels along the exact outer hinge axis (X = 0)
  for (const [hIdx, hy] of [0.65, 2.55, 4.35].entries()) {
    m.cylinder({
      radiusTop: 0.065,
      radiusBottom: 0.065,
      height: 0.38,
      radialSegments: 8,
      center: [0, hy, 0],
      tag: `door-hinge-pin-${hIdx}`,
      label: `door-hinge-pin-${hIdx}`,
      material: MATERIAL_SLOTS.darkIron,
    });
  }

  return finishArchMesh(m, `entrance-door-${side}`, 1.8);
}

// ---------------------------------------------------------------------------
// Pack Export (PACKAGE_IDS.meshArch)
// ---------------------------------------------------------------------------

export default definePack({
  schemaVersion: '2.0.0',
  packageId: PACKAGE_IDS.meshArch,
  name: 'Astral Clocktower / Modular Gothic Architecture Meshes',
  parameters: [
    {
      name: 'baySpan',
      type: 'f32',
      default: BAY_SPAN_Z,
      minimum: 4.4,
      maximum: 6.4,
    },
    {
      name: 'columnHeight',
      type: 'f32',
      default: COLUMN_HEIGHT,
      minimum: 10.0,
      maximum: 16.0,
    },
    {
      name: 'vaultHeight',
      type: 'f32',
      default: HALL_VAULT_HEIGHT,
      minimum: 18.0,
      maximum: 26.0,
    },
  ],
  build: ({ values }) => {
    const gothicColumn = buildGothicColumn(values.columnHeight);
    if (!gothicColumn.ok) return err(gothicColumn.error);

    const gothicPilaster = buildGothicPilaster(values.columnHeight);
    if (!gothicPilaster.ok) return err(gothicPilaster.error);

    const arcadeBayArch = buildArcadeBayArch(values.baySpan, values.columnHeight);
    if (!arcadeBayArch.ok) return err(arcadeBayArch.error);

    const aisleWallLancet = buildAisleWallLancet(values.baySpan);
    if (!aisleWallLancet.ok) return err(aisleWallLancet.error);

    const clerestoryWall = buildClerestoryWall(values.baySpan, values.vaultHeight);
    if (!clerestoryWall.ok) return err(clerestoryWall.error);

    const ribbedVaultBay = buildRibbedVaultBay(values.baySpan, values.vaultHeight);
    if (!ribbedVaultBay.ok) return err(ribbedVaultBay.error);

    const aisleBalustrade = buildAisleBalustrade(values.baySpan);
    if (!aisleBalustrade.ok) return err(aisleBalustrade.error);

    const hallFloorSlab = buildHallFloorSlab();
    if (!hallFloorSlab.ok) return err(hallFloorSlab.error);

    const endWallRose = buildEndWallRose(values.vaultHeight);
    if (!endWallRose.ok) return err(endWallRose.error);

    const endWallEntrance = buildEndWallEntrance(values.vaultHeight);
    if (!endWallEntrance.ok) return err(endWallEntrance.error);

    const entrancePortal = buildEntrancePortal();
    if (!entrancePortal.ok) return err(entrancePortal.error);

    const entranceDoorLeft = buildEntranceDoorLeaf('left');
    if (!entranceDoorLeft.ok) return err(entranceDoorLeft.error);

    const entranceDoorRight = buildEntranceDoorLeaf('right');
    if (!entranceDoorRight.ok) return err(entranceDoorRight.error);

    return ok({
      'mesh/gothic-column': gothicColumn.value,
      'mesh/gothic-pilaster': gothicPilaster.value,
      'mesh/arcade-bay-arch': arcadeBayArch.value,
      'mesh/aisle-wall-lancet': aisleWallLancet.value,
      'mesh/clerestory-wall': clerestoryWall.value,
      'mesh/ribbed-vault-bay': ribbedVaultBay.value,
      'mesh/aisle-balustrade': aisleBalustrade.value,
      'mesh/hall-floor-slab': hallFloorSlab.value,
      'mesh/end-wall-rose': endWallRose.value,
      'mesh/end-wall-entrance': endWallEntrance.value,
      'mesh/entrance-portal': entrancePortal.value,
      'mesh/entrance-door-left': entranceDoorLeft.value,
      'mesh/entrance-door-right': entranceDoorRight.value,
    });
  },
});
