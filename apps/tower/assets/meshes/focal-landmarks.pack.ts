import { createMeshBuilder } from '@forgeax/engine/geometry';
import { model, sel } from '@forgeax/engine/modeling';
import type { Model } from '@forgeax/engine/modeling';
import { definePack } from '@forgeax/engine/pack/source';
import { err, ok } from '@forgeax/engine/types';
import type { MeshAsset, Result } from '@forgeax/engine/types';
import { MATERIAL_GUIDS, MATERIAL_SLOTS, PACKAGE_IDS } from '../shared/asset-refs.ts';
import {
  CLOCKWORK_DIMENSIONS,
  CLOCKWORK_GEARS,
  CLOCKWORK_GEAR_MODULE_M,
  CLOCKWORK_Z_LAYERS,
} from '../shared/clockwork-contract.ts';
import { ALTAR_DAIS, BOSS_CHAIR_PLACEMENT, ROSE_WINDOW_LAYOUT, degToRad } from '../shared/hall-layout.ts';
import {
  ROSE_GLASS_PALETTE,
  ROSE_PETALS,
  ROSE_PETAL_COUNT,
  ROSE_RADIUS_M,
  ROSE_RINGS_M,
  ROSE_RINGS_NORM,
  ROSE_SHATTERED_GAPS,
  ROSE_SPOKE_ANGLES_DEG,
  ROSE_SPOKE_STEP_DEG,
  isAngleInSector,
  isInShatteredGap,
  normalizeAngleDeg,
  type RoseGlassColor,
  type ShatteredGapSector,
} from '../shared/rose-window-pattern.ts';

type Vec2 = [number, number];
type Vec3 = [number, number, number];

const TWO_PI = Math.PI * 2;

const FOCAL_MATERIAL_REFS = {
  [MATERIAL_SLOTS.agedBronze]: 'material/aged-bronze',
  [MATERIAL_SLOTS.darkIron]: 'material/dark-iron',
  [MATERIAL_SLOTS.archStone]: 'material/arch-stone',
  [MATERIAL_SLOTS.archStoneTrim]: 'material/arch-stone-trim',
  [MATERIAL_SLOTS.stoneFloorDry]: 'material/stone-floor-dry',
  [MATERIAL_SLOTS.carvedWood]: 'material/carved-wood',
  [MATERIAL_SLOTS.crimsonVelvet]: 'material/crimson-velvet',
  [MATERIAL_SLOTS.glassRed]: 'material/glass-red',
  [MATERIAL_SLOTS.glassBlue]: 'material/glass-blue',
  [MATERIAL_SLOTS.glassAmber]: 'material/glass-amber',
  [MATERIAL_SLOTS.glassViolet]: 'material/glass-violet',
  [MATERIAL_SLOTS.roseKaleidoscopeGlass]: 'material/rose-kaleidoscope-glass',
} as const;

// ---------------------------------------------------------------------------
// Shared Modeling Utilities (100% deterministic, zero Math.random())
// ---------------------------------------------------------------------------

function assertValid(m: Model, name: string): void {
  const report = m.validate();
  if (!report.pass) {
    const first = report.issues[0];
    throw new Error(
      `Mesh validation failed for ${name}: ${first?.code ?? 'unknown'} — ${JSON.stringify(first ?? {})}`,
    );
  }
}

function finishModel(m: Model, key: string, sharpAngleDeg = 35, uvScale = 2.0): Result<MeshAsset, Error> {
  m.markSharp(sel.edges.dihedral('>', sharpAngleDeg));
  m.uv.project({ mode: 'box', scale: uvScale });
  assertValid(m, `mesh/${key}`);
  const finished = m.finish({
    key,
    packageId: PACKAGE_IDS.materials,
    materials: FOCAL_MATERIAL_REFS,
    normals: { mode: 'weighted' },
  });
  if (!finished.ok) {
    return err(new Error(`${key}: ${finished.error.message}`));
  }
  return ok(finished.value[`mesh/${key}`] as MeshAsset);
}

function circlePoints(radius: number, segments: number, cx = 0, cy = 0, phaseRad = 0): Vec2[] {
  const pts: Vec2[] = [];
  for (let i = 0; i < segments; i++) {
    const a = phaseRad + (i / segments) * TWO_PI;
    pts.push([cx + Math.cos(a) * radius, cy + Math.sin(a) * radius]);
  }
  return pts;
}

/** Extrudes an XY polygon (with optional disjoint interior holes) centered around `zCenter`. */
function addExtrudedXY(
  m: Model,
  points: readonly Vec2[],
  depth: number,
  zCenter: number,
  tag: string,
  material: string,
  holes?: readonly (readonly Vec2[])[],
): void {
  m.extrudePolygon({
    points: points.map(([x, y]) => [x, y] as [number, number]),
    holes: holes?.map((h) => h.map(([x, y]) => [x, y] as [number, number])),
    depth,
    tag,
    label: tag,
    material,
  });
  const zOffset = zCenter - depth * 0.5;
  if (Math.abs(zOffset) > 1e-7) {
    m.translate(sel.tag(tag), [0, 0, zOffset]);
  }
}

/** Extrudes an annulus in the XY plane centered at `(cx, cy, zCenter)`. */
function addRingXY(
  m: Model,
  rInner: number,
  rOuter: number,
  depth: number,
  zCenter: number,
  segments: number,
  tag: string,
  material: string,
  cx = 0,
  cy = 0,
): void {
  addExtrudedXY(
    m,
    circlePoints(rOuter, segments, cx, cy),
    depth,
    zCenter,
    tag,
    material,
    [circlePoints(rInner, segments, cx, cy)],
  );
}

/** Extrudes a horizontal XZ polygon slab spanning `y in [yBottom, yTop]`. */
function addHorizontalSlabXZ(
  m: Model,
  xzPoints: readonly Vec2[],
  yBottom: number,
  yTop: number,
  tag: string,
  material: string,
): void {
  const depth = yTop - yBottom;
  // Rotating -90 deg around X maps (x, y, z) -> (x, z, -y), so pass [x, -z_world].
  const xyPoints: [number, number][] = xzPoints.map(([x, z]) => [x, -z]);
  m.extrudePolygon({
    points: xyPoints,
    depth,
    tag,
    label: tag,
    material,
  });
  m.rotate(sel.tag(tag), 'x', -90, [0, 0, 0]);
  if (Math.abs(yBottom) > 1e-7) {
    m.translate(sel.tag(tag), [0, yBottom, 0]);
  }
}

/** Places a box oriented at angle `angleDeg` around Z centered at `(cx, cy, cz)`. */
function addRotatedBoxZ(
  m: Model,
  size: Vec3,
  cx: number,
  cy: number,
  cz: number,
  angleDeg: number,
  tag: string,
  material: string,
): void {
  m.box({
    size,
    center: [0, 0, 0],
    tag,
    label: tag,
    material,
  });
  if (Math.abs(angleDeg) > 1e-6) {
    m.rotate(sel.tag(tag), 'z', angleDeg, [0, 0, 0]);
  }
  if (Math.abs(cx) > 1e-7 || Math.abs(cy) > 1e-7 || Math.abs(cz) > 1e-7) {
    m.translate(sel.tag(tag), [cx, cy, cz]);
  }
}

/** Places a box oriented at angle `yawDeg` around Y centered at `(cx, cy, cz)`. */
function addRotatedBoxY(
  m: Model,
  size: Vec3,
  cx: number,
  cy: number,
  cz: number,
  yawDeg: number,
  tag: string,
  material: string,
): void {
  m.box({
    size,
    center: [0, 0, 0],
    tag,
    label: tag,
    material,
  });
  if (Math.abs(yawDeg) > 1e-6) {
    m.rotate(sel.tag(tag), 'y', yawDeg, [0, 0, 0]);
  }
  if (Math.abs(cx) > 1e-7 || Math.abs(cy) > 1e-7 || Math.abs(cz) > 1e-7) {
    m.translate(sel.tag(tag), [cx, cy, cz]);
  }
}

/** Adds a sculptural quatrefoil relief emblem lying in the XY plane facing +Z (or rotated around Y). */
function addQuatrefoilRelief(
  m: Model,
  center: Vec3,
  radius: number,
  depth: number,
  yawDeg: number,
  tagPrefix: string,
  material: string,
): void {
  // 4 overlapping circular lobes arranged in a cross + central boss, built via 12-seg cylinders rotated onto Z
  const lobeR = radius * 0.44;
  const lobeOff = radius * 0.48;
  const dirs: readonly Vec2[] = [
    [lobeOff, 0],
    [-lobeOff, 0],
    [0, lobeOff],
    [0, -lobeOff],
  ];
  const yawRad = degToRad(yawDeg);
  const cosY = Math.cos(yawRad);
  const sinY = Math.sin(yawRad);

  for (let i = 0; i < dirs.length; i++) {
    const [lx, ly] = dirs[i]!;
    const tag = `${tagPrefix}-lobe-${i}`;
    m.cylinder({
      radiusTop: lobeR,
      radiusBottom: lobeR,
      height: depth,
      radialSegments: 10,
      center: [0, 0, 0],
      tag,
      label: tag,
      material,
    });
    m.rotate(sel.tag(tag), 'x', 90, [0, 0, 0]);
    if (Math.abs(yawDeg) > 1e-6) {
      m.rotate(sel.tag(tag), 'y', yawDeg, [0, 0, 0]);
    }
    m.translate(sel.tag(tag), [center[0] + lx * cosY, center[1] + ly, center[2] - lx * sinY]);
  }

  // Central diamond boss tying the four lobes together
  const centerTag = `${tagPrefix}-core`;
  m.box({
    size: [radius * 0.56, radius * 0.56, depth * 1.15],
    center: [0, 0, 0],
    tag: centerTag,
    label: centerTag,
    material,
  });
  m.rotate(sel.tag(centerTag), 'z', 45, [0, 0, 0]);
  if (Math.abs(yawDeg) > 1e-6) {
    m.rotate(sel.tag(centerTag), 'y', yawDeg, [0, 0, 0]);
  }
  m.translate(sel.tag(centerTag), [center[0], center[1], center[2]]);
}

/** Builds a pointed Gothic lancet arch rib in the XY plane by lofting a rectangular profile along two meeting arcs. */
function addPointedArchRibXY(
  m: Model,
  halfSpan: number,
  ySpring: number,
  yApex: number,
  ribWidth: number,
  ribDepth: number,
  zCenter: number,
  stepsPerSide: number,
  xCenter: number,
  tagPrefix: string,
  material: string,
): void {
  const h = yApex - ySpring;
  // Two-centered pointed Gothic arch: center of each arc lies on y = ySpring at x = +/- (R - halfSpan)
  // Solve (R - halfSpan)^2 + h^2 = R^2 => R = (halfSpan^2 + h^2) / (2 * halfSpan)
  const R = (halfSpan * halfSpan + h * h) / (2 * halfSpan);
  const arcCenterOff = R - halfSpan;
  const maxTheta = Math.asin(Math.min(1, h / R));
  const halfW = ribWidth * 0.5;
  const halfD = ribDepth * 0.5;

  for (const side of [-1, 1] as const) {
    const profiles: Vec3[][] = [];
    const cx = xCenter - side * arcCenterOff;
    for (let i = 0; i <= stepsPerSide; i++) {
      const t = i / stepsPerSide;
      const theta = t * maxTheta;
      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);
      const px = cx + side * R * cosT;
      const py = ySpring + R * sinT;
      // Outward radial normal of this arc
      const nx = side * cosT;
      const ny = sinT;
      const xIn = px - nx * halfW;
      const yIn = py - ny * halfW;
      const xOut = px + nx * halfW;
      const yOut = py + ny * halfW;
      const ring: Vec3[] = [
        [xIn, yIn, zCenter - halfD],
        [xOut, yOut, zCenter - halfD],
        [xOut, yOut, zCenter + halfD],
        [xIn, yIn, zCenter + halfD],
      ];
      profiles.push(side > 0 ? ring : [...ring].reverse());
    }
    const tag = `${tagPrefix}-${side < 0 ? 'l' : 'r'}`;
    m.loft({
      profiles,
      caps: true,
      match: 'index',
      tag,
      label: tag,
      material,
    });
  }
}

/** Builds a sculpted aged-bronze fleur-de-lis finial centered at `(cx, yBase, cz)` rising by `height`. */
function addFleurDeLisFinial(
  m: Model,
  cx: number,
  yBase: number,
  cz: number,
  height: number,
  tagPrefix: string,
  material: string,
): void {
  const s = height / 0.5;
  // Base binding collar
  const collarTag = `${tagPrefix}-collar`;
  m.cylinder({
    radiusTop: 0.085 * s,
    radiusBottom: 0.11 * s,
    height: 0.07 * s,
    radialSegments: 8,
    center: [cx, yBase + 0.035 * s, cz],
    tag: collarTag,
    label: collarTag,
    material,
  });

  // Central spear-shaped fleur petal (lofted diamond sections)
  const spearTag = `${tagPrefix}-center`;
  const spearStations: readonly [number, number, number][] = [
    [0.06, 0.045, 0.035],
    [0.16, 0.072, 0.042],
    [0.30, 0.052, 0.032],
    [0.42, 0.022, 0.018],
    [0.50, 0.005, 0.005],
  ];
  m.loft({
    profiles: spearStations.map(([dy, rx, rz]) => [
      [cx - rx * s, yBase + dy * s, cz],
      [cx, yBase + dy * s, cz - rz * s],
      [cx + rx * s, yBase + dy * s, cz],
      [cx, yBase + dy * s, cz + rz * s],
    ]),
    caps: true,
    match: 'index',
    tag: spearTag,
    label: spearTag,
    material,
  });

  // Left and right gracefully curved scrolled side petals
  for (const side of [-1, 1] as const) {
    const tag = `${tagPrefix}-petal-${side < 0 ? 'l' : 'r'}`;
    const curvePts: readonly [number, number, number][] = [
      [0.04, 0.09, 0.030],
      [0.12, 0.19, 0.034],
      [0.16, 0.27, 0.026],
      [0.19, 0.22, 0.018],
      [0.16, 0.15, 0.010],
    ];
    const profiles: Vec3[][] = curvePts.map(([dx, dy, r]) => {
      const px = cx + side * dx * s;
      const py = yBase + dy * s;
      const rr = r * s;
      const ring: Vec3[] = [
        [px - rr, py, cz],
        [px, py - rr * 0.7, cz - rr * 0.75],
        [px + rr, py, cz],
        [px, py + rr * 0.7, cz + rr * 0.75],
      ];
      return side > 0 ? ring : [...ring].reverse();
    });
    m.loft({
      profiles,
      caps: true,
      match: 'index',
      tag,
      label: tag,
      material,
    });
  }
}

// ===========================================================================
// 05 MECHANICAL CLOCKWORK (7 Independent Meshes, total budget <= 22,000 tris)
// Coaxial layers bounded strictly inside z in [-18.55, -18.05]
// ===========================================================================

const ROMAN_NUMERALS: readonly string[] = [
  'XII',
  'I',
  'II',
  'III',
  'IV',
  'V',
  'VI',
  'VII',
  'VIII',
  'IX',
  'X',
  'XI',
];

/** Radial and clockwise-tangent coordinates, viewed from the hall (+Z). */
function dialPoint(angleDeg: number, radial: number, tangent = 0): Vec2 {
  const a = degToRad(angleDeg);
  return [Math.cos(a) * radial + Math.sin(a) * tangent, Math.sin(a) * radial - Math.cos(a) * tangent];
}

function bezierXY(a: Vec2, b: Vec2, c: Vec2, d: Vec2, steps: number): Vec2[] {
  return Array.from({ length: steps + 1 }, (_, i) => {
    const t = i / steps, u = 1 - t;
    const pick = (k: 0 | 1) => u ** 3 * a[k] + 3 * u * u * t * b[k] + 3 * u * t * t * c[k] + t ** 3 * d[k];
    return [pick(0), pick(1)];
  });
}

/** A cold-chiseled section: broad back, two shoulders, and a ridge that catches grazing light. */
function addRibXY(
  m: Model, path: Vec2[], width: number | ((t: number) => number), depth: number,
  z: number, tag: string, material: string,
): void {
  const profiles = path.map(([x, y], i): Vec3[] => {
    const p = path[Math.max(0, i - 1)]!, q = path[Math.min(path.length - 1, i + 1)]!;
    const dx = q[0] - p[0], dy = q[1] - p[1];
    const w = typeof width === 'number' ? width : width(i / (path.length - 1));
    const k = 0.5 * w / Math.hypot(dx, dy), nx = -dy * k, ny = dx * k;
    return [
      [x - nx, y - ny, z - depth * 0.5], [x + nx, y + ny, z - depth * 0.5],
      [x + nx, y + ny, z + depth * 0.20], [x, y, z + depth * 0.5],
      [x - nx, y - ny, z + depth * 0.20],
    ];
  });
  m.loft({ profiles, match: 'index', caps: true, tag, material });
}

/** Turn a closed, chamfered molding about the window normal. Both lips stay inside the given radii. */
function addMoldedRingXY(
  m: Model, ri: number, ro: number, depth: number, z: number, segments: number,
  tag: string, material: string, cx = 0, cy = 0,
): void {
  const h = depth * 0.5, lip = Math.min((ro - ri) * 0.28, h * 0.75);
  const profile: Vec2[] = [
    [ri, -h], [ro, -h], [ro, h - lip], [ro - lip, h],
    [ri + lip, h], [ri, h - lip], [ri, -h],
  ];
  m.revolve({ points: profile, segments, tag, material });
  m.rotate(sel.tag(tag), 'x', 90, [0, 0, 0]);
  m.translate(sel.tag(tag), [cx, cy, z]);
}

/** A 10 nm inset keeps GPU float packing inside hard Z limits (e.g. f32(0.05) rounds outward). */
const Z_ROUNDING_INSET = 0.00000001;

function addRomanNumeralGlyph(
  m: Model, glyph: string, angle: number, radius: number, scale: number, depth: number,
): void {
  const h = 0.21 * scale, w = 0.052 * scale, gap = 0.055 * scale;
  const chars = glyph.split('');
  const widths = chars.map(ch => (ch === 'I' ? 0.115 : 0.245) * scale);
  let cursor = -(widths.reduce((a, b) => a + b, 0) + gap * (chars.length - 1)) * 0.5;

  chars.forEach((ch, i) => {
    const s = widths[i]! / 2;
    // Each letter, including the crossed strokes of X, is one forged silhouette.
    const outline: Vec2[] = ch === 'I' ? [
      [-s, -h], [s, -h], [w / 2, -h + w * 0.65], [w / 2, h - w * 0.65],
      [s, h], [-s, h], [-w / 2, h - w * 0.65], [-w / 2, -h + w * 0.65],
    ] : ch === 'V' ? [
      [-s, h], [-s + w, h], [0, -h + w * 1.7], [s - w, h], [s, h], [w * 0.48, -h], [-w * 0.48, -h],
    ] : [
      [-s, -h], [-s + w, -h], [0, -w], [s - w, -h], [s, -h], [w * 0.54, 0],
      [s, h], [s - w, h], [0, w], [-s + w, h], [-s, h], [-w * 0.54, 0],
    ];
    const points = outline.map(([x, y]) => dialPoint(angle, radius + y, cursor + s + x));
    addExtrudedXY(m, points, depth, 0, `cf-num-${angle}-${i}`, MATERIAL_SLOTS.agedBronze);
    cursor += 2 * s + gap;
  });
}

function buildClockFrame(outerRadius: number): Result<MeshAsset, Error> {
  const m = model(), bronze = MATERIAL_SLOTS.agedBronze;
  const scale = outerRadius / CLOCKWORK_DIMENSIONS.outerFrameRadius;
  const depth = CLOCKWORK_Z_LAYERS.frame.thickness;
  const outerIn = CLOCKWORK_DIMENSIONS.outerFrameInnerRadius * scale;
  const scaleOut = CLOCKWORK_DIMENSIONS.scaleRingOuterRadius * scale;
  const scaleIn = CLOCKWORK_DIMENSIONS.scaleRingInnerRadius * scale;
  const rimW = 0.12 * scale, hub = CLOCKWORK_DIMENSIONS.centralHubRadius * scale;

  addMoldedRingXY(m, outerIn, outerRadius, depth - 2 * Z_ROUNDING_INSET, 0, 72, 'cf-frame', bronze);
  addMoldedRingXY(m, scaleOut - rimW, scaleOut, depth * 0.83, 0, 72, 'cf-scale-outer', bronze);
  addMoldedRingXY(m, scaleIn, scaleIn + rimW, depth * 0.89, 0, 72, 'cf-scale-inner', bronze);
  const rNumeral = ((scaleIn + rimW) + (scaleOut - rimW)) * 0.5;
  ROMAN_NUMERALS.forEach((glyph, h) => {
    addRomanNumeralGlyph(m, glyph, 90 - h * 30, rNumeral, scale, depth * 0.65);
  });
  for (let t = 0; t < 60; t++) {
    if (t % 5 === 0) continue;
    const r = scaleOut - rimW, a = t * 6;
    const tick = [[0.024, -0.015], [0.024, 0.015], [-0.091, 0]];
    addExtrudedXY(m, tick.map(([dr, dx]) => dialPoint(a, r + dr * scale, dx * scale)),
      depth * 0.46, 0, `cf-pip-${t}`, bronze);
  }

  addMoldedRingXY(m, hub * 0.52, hub, depth * 0.92, 0, 24, 'cf-bearing', bronze);
  for (let i = 0; i < 4; i++) {
    const a = i * 90;
    addRibXY(m, [dialPoint(a, hub - 0.018 * scale), dialPoint(a, scaleIn + 0.035 * scale)],
      0.085 * scale, depth * 0.59, 0, `cf-tie-${i}`, bronze);
  }

  for (let i = 0; i < 8; i++) {
    const a = i * 45, h = (i % 2 === 0 ? 0.46 : 0.34) * scale;
    const p = (rise: number, offset: number) => dialPoint(a, outerRadius + rise, offset);
    // The stem also rivets the otherwise separate outer frame to the outer chapter rim.
    addRibXY(m, [p(scaleOut - outerRadius - 0.02 * scale, 0), p(-0.01 * scale, 0),
      p(h * 0.42, 0), p(h * 0.66, 0), p(h, 0)], t => (t === 1 ? 0.009 : t === 0.5 ? 0.105 : 0.060) * scale,
      depth * 0.86, 0, `cf-spire-${i}`, bronze);
    for (const side of [-1, 1]) {
      const branch = bezierXY(p(h * 0.09, 0), p(h * 0.37, side * h * 0.09),
        p(h * 0.25, side * h * 0.31), p(h * 0.49, side * h * 0.32), 4);
      addRibXY(m, branch, t => (0.052 - 0.042 * t) * scale, depth * 0.67, 0, `cf-fleur-${i}-${side}`, bronze);
    }
  }
  return finishModel(m, 'clock-frame', 32, 2.5);
}

function buildClockHand(
  key: 'clock-hour-hand' | 'clock-minute-hand',
  { length, tailLength, maxWidth, thickness }: typeof CLOCKWORK_DIMENSIONS.hourHand | typeof CLOCKWORK_DIMENSIONS.minuteHand,
): Result<MeshAsset, Error> {
  const m = model(), bronze = MATERIAL_SLOTS.agedBronze;
  const hw = maxWidth * 0.5;
  // Coordinates are half-widths and fractions of the blade (positive) or counterweight (negative).
  const profile: Vec2[] = [
    [0, -1], [0.52, -0.84], [0.88, -0.64], [0.60, -0.43], [0.32, -0.24],
    [0.42, 0], [0.31, 0.13], [0.52, 0.21], [0.80, 0.32], [0.53, 0.41], [0.27, 0.49],
    [0.31, 0.55], [0.62, 0.63], [0.90, 0.67], [1, 0.746], // upswept fleur barb
    [0.71, 0.712], [0.45, 0.731], [0.25, 0.772], [0.51, 0.843], [0.46, 0.862], [0, 1],
  ];
  const xy = ([x, y]: Vec2): Vec2 => [x * hw, y * (y < 0 ? tailLength : length)];
  const outline = [...profile, ...profile.slice(1, -1).reverse().map(([x, y]): Vec2 => [-x, y])].map(xy);
  const lancet = (foot: number, belly: number, tip: number, width: number): Vec2[] => [
    xy([0, foot]), xy([width * 0.74, belly - (belly - foot) * 0.30]), xy([width, belly]),
    xy([0, tip]), xy([-width, belly]), xy([-width * 0.74, belly - (belly - foot) * 0.30]),
  ];
  addExtrudedXY(m, outline, thickness * 0.61, 0, `${key}-blade`, bronze, [
    lancet(-0.87, -0.64, -0.39, 0.49), lancet(0.192, 0.318, 0.449, 0.49),
    lancet(0.565, 0.650, 0.722, 0.32),
  ]);

  // Break the spine at each piercing: these raised facets never plate over the open lancets.
  [[0.048, 0.19], [0.45, 0.564], [0.724, 0.985]].forEach(([a, b], i) => {
    const path = [xy([0, a]), xy([0, (a + b) * 0.5]), xy([0, b])];
    addRibXY(m, path, t => hw * (t === 0.5 ? 0.39 : 0.045), thickness * 0.96, 0, `${key}-spine-${i}`, bronze);
  });
  const boss = hw * 0.97;
  addMoldedRingXY(m, boss * 0.52, boss, thickness, 0, 18, `${key}-pivot`, bronze);
  addExtrudedXY(m, circlePoints(boss * 0.54, 12), thickness * 0.84, 0, `${key}-spindle`, MATERIAL_SLOTS.darkIron);
  return finishModel(m, key, 30, 1.2);
}

function buildClockInnerRing(): Result<MeshAsset, Error> {
  const m = model(), bronze = MATERIAL_SLOTS.agedBronze;
  const ro = CLOCKWORK_DIMENSIONS.innerRingRadius, ri = ro - CLOCKWORK_DIMENSIONS.innerRingTubeWidth;
  const ecc = CLOCKWORK_DIMENSIONS.innerRingEccentricity, depth = CLOCKWORK_Z_LAYERS.innerRing.thickness;
  const ecliptic = 2.64, eclipticIn = ecliptic - 0.10;
  addMoldedRingXY(m, ri, ro, depth, 0, 72, 'cir-main', bronze);
  addMoldedRingXY(m, eclipticIn, ecliptic, depth * 0.91, 0, 48, 'cir-ecliptic', bronze, 0, ecc);
  addRingXY(m, eclipticIn - 0.019, eclipticIn + 0.012, depth * 0.51, 0, 48,
    'cir-ecliptic-wire', MATERIAL_SLOTS.darkIron, 0, ecc);

  // Paired leaf-shaped bridges meet the eccentric circle at its actual intersection with each ray.
  for (const a of [90, 210, 330]) {
    const y = Math.sin(degToRad(a));
    const start = ecc * y + Math.sqrt(ecliptic ** 2 - ecc ** 2 * (1 - y * y)) - 0.030;
    const end = ri + 0.040, d = end - start;
    for (const side of [-1, 1]) {
      const path = bezierXY(dialPoint(a, start, side * 0.020), dialPoint(a, start + 0.36 * d, side * 0.29),
        dialPoint(a, end - 0.24 * d, side * 0.19), dialPoint(a, end, side * 0.022), 5);
      addRibXY(m, path, 0.075, depth * 0.69, 0, `cir-scroll-${a}-${side}`, bronze);
    }
  }

  const moonY = ecc + ecliptic - 0.42;
  addMoldedRingXY(m, 0.365, 0.426, depth * 0.82, 0, 20, 'cir-moon-phase', bronze, 0, moonY);
  addRibXY(m, bezierXY([0, moonY - 0.39], [-0.35, moonY - 0.22], [-0.35, moonY + 0.22],
    [0, moonY + 0.39], 9), t => 0.018 + 0.045 * Math.sin(Math.PI * t), depth * 0.53, 0, 'cir-crescent', bronze);
  for (let i = 0; i < 12; i++) {
    const a = i * 30;
    addRibXY(m, [dialPoint(a, ri + 0.028), dialPoint(a, ri - 0.04), dialPoint(a, ri - 0.235)],
      t => t === 1 ? 0.007 : t === 0.5 ? 0.069 : 0.042, depth * 0.73, 0, `cir-needle-${i}`, bronze);
  }
  return finishModel(m, 'clock-inner-ring', 32, 2.0);
}

function buildSpokedGear(
  key: 'clock-gear-large' | 'clock-gear-mid' | 'clock-gear-small',
  gear: (typeof CLOCKWORK_GEARS)[number], spokeCount: number,
): Result<MeshAsset, Error> {
  const m = model(), bronze = MATERIAL_SLOTS.agedBronze;
  const mod = CLOCKWORK_GEAR_MODULE_M, { pitchRadiusM: pitchR, teeth } = gear;
  const outerR = pitchR + 0.95 * mod, rootR = pitchR - 1.12 * mod;
  const rimInnerR = rootR - Math.max(0.14, pitchR * 0.13);
  const hub = Math.max(0.17, pitchR * 0.205), bore = hub * 0.42;
  const depth = CLOCKWORK_Z_LAYERS.gears.thickness, halfBody = depth * 0.34;
  const profiles: Vec3[][] = [];
  // Symmetric about +X at tooth zero: root land, two pitch flanks and a flat chamfered tip.
  const tooth: Vec2[] = [[-0.40, rootR], [-0.25, pitchR], [-0.125, outerR],
    [0.125, outerR], [0.25, pitchR], [0.40, rootR]];
  for (let i = 0; i < teeth; i++) {
    for (const [phase, r] of tooth) {
      const a = (i + phase) * TWO_PI / teeth, c = Math.cos(a), s = Math.sin(a);
      const at = (radius: number, z: number): Vec3 => [radius * c, radius * s, z];
      profiles.push([at(rimInnerR, -halfBody), at(r - 0.014, -halfBody), at(r, -halfBody + 0.010),
        at(r, halfBody - 0.010), at(r - 0.014, halfBody), at(rimInnerR, halfBody)]);
    }
  }
  m.loft({ profiles, closed: true, match: 'index', tag: `${key}-teeth`, material: bronze });
  addMoldedRingXY(m, rimInnerR + 0.03, rootR - 0.02, depth * 0.92, 0, Math.max(24, teeth), `${key}-crown`, bronze);
  addMoldedRingXY(m, bore, hub, depth * 0.98, 0, 20, `${key}-boss`, bronze);
  addRingXY(m, bore * 0.74, bore + 0.014, depth * 0.76, 0, 16, `${key}-bushing`, MATERIAL_SLOTS.darkIron);

  const run = rimInnerR - hub, spokeW = Math.max(0.085, 0.112 * pitchR);
  for (let i = 0; i < spokeCount; i++) {
    const a = i * 360 / spokeCount;
    const path = bezierXY(dialPoint(a, hub - 0.025), dialPoint(a, hub + run * 0.30, -run * 0.12),
      dialPoint(a, hub + run * 0.67, run * 0.18), dialPoint(a, rimInnerR + 0.042, run * 0.10), 5);
    addRibXY(m, path, t => spokeW * (1.16 - 0.54 * t), depth * 0.72, 0, `${key}-spoke-${i}`, bronze);
    if (teeth >= 24) {
      const fork = bezierXY(path[2]!, dialPoint(a, hub + run * 0.73),
        dialPoint(a, rimInnerR - 0.10, -0.16 * run), dialPoint(a, rimInnerR + 0.035, -0.18 * run), 3);
      addRibXY(m, fork, t => spokeW * (0.49 - 0.18 * t), depth * 0.51, 0, `${key}-fork-${i}`, bronze);
    }
  }
  if (teeth >= 24) {
    const r = hub + run * 0.45;
    addMoldedRingXY(m, r - 0.024, r + 0.024, depth * 0.54, 0, 28, `${key}-filigree`, bronze);
  }
  return finishModel(m, key, 30, 1.5);
}

// ===========================================================================
// 06 BROKEN ROSE WINDOW (tracery, unified glass, and four legacy color meshes)
// ===========================================================================

/** Sweep a cut stone section. Miter adjacent flats so even the pointed cusps keep their normal width. */
function addStoneRibXY(
  m: Model, path: Vec2[], width: number, depth: number, z: number, tag: string, material: string,
  kind: 'mullion' | 'foil',
): void {
  const w = width / 2, h = depth / 2, bevel = w * 0.55;
  // Straight mullions have flat fillets; the closed foils have a shallow pitched arris on each face.
  const closed = kind === 'foil';
  const back: Vec2[] = closed ? [[0, -h]] : [[-w * 0.46, -h], [w * 0.46, -h]];
  const front: Vec2[] = closed ? [[0, h]] : [[w * 0.46, h], [-w * 0.46, h]];
  const section: Vec2[] = [...back, [w, -h + bevel], [w, h - bevel], ...front, [-w, h - bevel], [-w, -h + bevel]];
  const n = path.length;
  const normals = path.slice(0, closed ? n : n - 1).map(([x, y], i): Vec2 => {
    const [qx, qy] = path[(i + 1) % n]!, len = Math.hypot(qx - x, qy - y);
    return [(y - qy) / len, (qx - x) / len];
  });
  const profiles = path.map(([x, y], i) => {
    const prev = normals[closed ? (i + n - 1) % n : Math.max(0, i - 1)]!;
    const next = normals[closed ? i : Math.min(i, n - 2)]!;
    const d = 1 + prev[0] * next[0] + prev[1] * next[1];
    const nx = (prev[0] + next[0]) / d, ny = (prev[1] + next[1]) / d;
    return section.map(([offset, dz]): Vec3 => [x + offset * nx, y + offset * ny, z + dz]);
  });
  m.loft({ profiles, closed, caps: !closed, match: 'index', tag, material });
}

function buildRoseWindowTracery(radius: number): Result<MeshAsset, Error> {
  const m = model(), s = radius / ROSE_RADIUS_M;
  const stone = MATERIAL_SLOTS.archStone, trim = MATERIAL_SLOTS.archStoneTrim;
  const zFront = ROSE_WINDOW_LAYOUT.traceryFrontZ - ROSE_WINDOW_LAYOUT.center[2];
  const zBack = ROSE_WINDOW_LAYOUT.traceryBackZ - ROSE_WINDOW_LAYOUT.center[2];
  const fullDepth = zFront - zBack, zMid = (zFront + zBack) * 0.5;
  const rHub = ROSE_RINGS_M.hubOuter * s, ringHW = ROSE_RINGS_M.ringHalfWidth * s;
  const rOuterIn = ROSE_RINGS_M.outerRingOuter * s, rRimOut = ROSE_RINGS_M.stoneRimOuter * s;
  const spokeW = ROSE_RINGS_M.spokeHalfWidth * 2 * s;

  // Only the outer surround uses the full stone depth; the thin inner lip steps down to the glass.
  addMoldedRingXY(m, rOuterIn, rRimOut, fullDepth - 2 * Z_ROUNDING_INSET, zMid, 96, 'rw-surround', stone);
  addMoldedRingXY(m, rOuterIn - 0.06 * s, rOuterIn + 0.14 * s, 0.36, zMid, 96, 'rw-rebate', trim);
  addMoldedRingXY(m, rHub - ringHW, rHub + ringHW, 0.24, zMid, 48, 'rw-hub', trim);
  const foil = Array.from({ length: 56 }, (_, i) => {
    const theta = TWO_PI * i / 56, r = radius * (0.080 + 0.024 * Math.cos(4 * theta));
    return [r * Math.cos(theta), r * Math.sin(theta)] satisfies Vec2;
  });
  addStoneRibXY(m, foil, 0.010 * radius, 0.22, zMid, 'rw-quatrefoil', trim, 'foil');

  for (const a of ROSE_SPOKE_ANGLES_DEG) {
    addStoneRibXY(m, [dialPoint(a, rHub), dialPoint(a, rOuterIn)], spokeW, 0.26, zMid, `rw-mullion-${a}`, stone, 'mullion');
  }

  // The two branches of roseTrefoilDistance, sampled at the crown, shoulder cusps and mullions.
  // Sweep all twelve arches as one molding: the shared miters have no overlapping end caps.
  const ogees: Vec2[] = [];
  const halfArch = [0, 0.46 / 3, 0.46 * 2 / 3, 0.46, 0.55, 0.64, 0.73, 0.82, 0.91, 1];
  const stations = [...halfArch].reverse().map(u => -u).concat(halfArch.slice(1, -1));
  for (const { index, centerAngleDeg: a } of ROSE_PETALS) {
    for (const v of stations) {
      const u = Math.abs(v), t = u <= 0.46 ? u / 0.46 : (u - 0.46) / 0.54;
      const r = u <= 0.46 ? 0.929 - 0.086 * t * (0.55 + 0.45 * t)
        : 0.843 - 0.043 * t + 0.052 * Math.sin(Math.PI * t);
      ogees.push(dialPoint(a + v * ROSE_SPOKE_STEP_DEG / 2, radius * r));
    }
    if (!isInShatteredGap(0.875, a)) {
      const [cx, cy] = dialPoint(a, 0.875 * radius);
      addMoldedRingXY(m, 0.035 * radius, 0.049 * radius, 0.24, zMid, 24, `rw-oculus-${index}`, trim, cx, cy);
    }
  }
  addStoneRibXY(m, ogees, 0.015 * radius, 0.24, zMid, 'rw-ogees', trim, 'foil');
  return finishModel(m, 'rose-window-tracery', 32, 3);
}

/** The radial zeros of the shared signed margin, before clipping the pane to its physical radius. */
function fractureRadii(gap: ShatteredGapSector, angleDeg: number): Vec2 {
  const jag = Math.sin(degToRad(angleDeg) * gap.jaggedFreq) * gap.jaggedAmpNorm;
  return [gap.minRadiusNorm + jag, gap.maxRadiusNorm - jag * 0.5];
}

type GlassFace = { a: number; b: number; c: number; color: RoseGlassColor };
type GlassEdge = { a: number; b: number; color: RoseGlassColor };

function addRoseFractureRays(angles: Set<number>, hubAngles: Set<number>, maxR: number): void {
  const fractureStep = 1.25, shoulder = 4 * fractureStep;
  for (const gap of ROSE_SHATTERED_GAPS) {
    const span = normalizeAngleDeg(gap.endAngleDeg - gap.startAngleDeg);
    // Carry 1.25° rays past both ends, then step out to 2.5° before rejoining the intact pane.
    for (let d = -shoulder; d <= span + shoulder; d += fractureStep) {
      angles.add(normalizeAngleDeg(gap.startAngleDeg + d));
    }
    for (const extra of [2 * fractureStep, shoulder]) {
      angles.add(normalizeAngleDeg(gap.startAngleDeg - shoulder - extra));
      angles.add(normalizeAngleDeg(gap.endAngleDeg + shoulder + extra));
    }
    // The intact column at each end must see both lip vertices on a distinct neighboring ray.
    for (const a of [gap.startAngleDeg - fractureStep, gap.startAngleDeg, gap.endAngleDeg, gap.endAngleDeg + fractureStep]) {
      hubAngles.add(normalizeAngleDeg(a));
    }
    // Where the outer lip passes beyond the disk, end the glass at the actual intersection.
    const sinAtRim = 2 * (gap.maxRadiusNorm - maxR) / gap.jaggedAmpNorm;
    if (Math.abs(sinAtRim) < 1) {
      const phase = Math.asin(sinAtRim), period = 360 / gap.jaggedFreq;
      for (const root of [phase, Math.PI - phase]) {
        const ray = period * root / TWO_PI;
        const first = ray + period * Math.ceil((gap.startAngleDeg - ray) / period);
        for (let a = first; a <= gap.startAngleDeg + span; a += period) angles.add(normalizeAngleDeg(a));
      }
    }
  }
}

type RosePaneVertex = { r: number; id: number };

function zipRosePaneEdges(
  l: readonly RosePaneVertex[],
  r: readonly RosePaneVertex[],
  color: RoseGlassColor,
  face: (a: number, b: number, c: number, color: RoseGlassColor) => void,
): void {
  // Zip the two ordered edges. A fracture ending on a grid line cannot leave a T-junction.
  let a = 0, b = 0;
  while (a + 1 < l.length || b + 1 < r.length) {
    if (b + 1 === r.length || (a + 1 < l.length && l[a + 1]!.r <= r[b + 1]!.r)) {
      face(l[a]!.id, l[a + 1]!.id, r[b]!.id, color);
      a++;
    } else {
      face(l[a]!.id, r[b + 1]!.id, r[b]!.id, color);
      b++;
    }
  }
}

/** Clip in polar space so both lips of a break land on shared vertices, including at the 0° seam. */
function tessellateRoseGlass(radius: number, radialSteps: readonly [number, number, number, number], raysPerPetal: number) {
  const maxR = ROSE_RINGS_NORM.outerRingOuter + 0.01;
  const bands = [0, ROSE_RINGS_NORM.hubOuter, ROSE_RINGS_NORM.innerRingOuter, ROSE_RINGS_NORM.midRingOuter, maxR];
  const rows = [0]; // One shared fan center, including across the 0° seam.
  for (const [i, count] of radialSteps.entries()) {
    const end = bands[i + 1]!;
    const start = rows[rows.length - 1]!;
    for (let i = 1; i <= count; i++) rows.push(i === count ? end : start + (end - start) * i / count);
  }
  const step = ROSE_SPOKE_STEP_DEG / raysPerPetal;
  const angles = new Set(Array.from({ length: ROSE_PETAL_COUNT * raysPerPetal }, (_, i) => i * step));
  const hubAngles = new Set(angles);
  addRoseFractureRays(angles, hubAngles, maxR);
  const xy: Vec2[] = [[0, 0]], faces: GlassFace[] = [];
  // Terminate the extra fracture rays at the nearest hub station; the center remains a filled fan.
  const hubRays = [...hubAngles].sort((a, b) => a - b).map(angle => ({
    angle, ids: rows.slice(0, radialSteps[0] + 1).map(r => r === 0 ? 0 : xy.push(dialPoint(angle, r * radius)) - 1),
  }));
  hubRays.push({ angle: 360, ids: hubRays[0]!.ids });
  const eps = 1e-8;
  let h = 0;
  const columns = [...angles].sort((a, b) => a - b).map(angle => {
    while (h + 1 < hubRays.length && 2 * angle >= hubRays[h]!.angle + hubRays[h + 1]!.angle) h++;
    const hub = hubRays[h]!.ids;
    const gap = ROSE_SHATTERED_GAPS.find(g => isAngleInSector(angle, g.startAngleDeg, g.endAngleDeg));
    let cut: Vec2 | undefined;
    if (gap) {
      const [lo, hi] = fractureRadii(gap, angle);
      cut = [lo, Math.min(maxR, hi)];
    }
    const levels = [...rows, ...(cut ?? [])].sort((a, b) => a - b);
    const ray = levels.filter((v, i) => !i || v - levels[i - 1]! > eps).map((r, i) => ({
      r, id: hub[i] ?? xy.push(dialPoint(angle, radius * r)) - 1,
    }));
    return { angle, ray, cut };
  });

  const boundary = new Map<number, GlassEdge>();
  function face(a: number, b: number, c: number, color: RoseGlassColor): void {
    if (a === b || b === c || c === a) return;
    faces.push({ a, b, c, color });
    for (const [u, v] of [[a, b], [b, c], [c, a]]) {
      const key = Math.min(u, v) * xy.length + Math.max(u, v);
      if (!boundary.delete(key)) boundary.set(key, { a: u, b: v, color });
    }
  }

  for (let k = 0; k < columns.length; k++) {
    const left = columns[k]!, right = columns[(k + 1) % columns.length]!;
    const mid = left.angle + normalizeAngleDeg(right.angle - left.angle) * 0.5;
    const petal = ROSE_PETALS[Math.floor(mid / ROSE_SPOKE_STEP_DEG)]!;
    // Insert the two zero-contours BEFORE triangulating: straddling cells are clipped radially;
    // a boundary ray also carries these vertices for its intact neighbor on the other side.
    const cuts: Vec2[] = bands.map(r => [r, r]);
    let missing: Vec2 | undefined;
    if (left.cut && right.cut && ROSE_SHATTERED_GAPS.some(g => isAngleInSector(mid, g.startAngleDeg, g.endAngleDeg))) {
      cuts.push([left.cut[0], right.cut[0]], [left.cut[1], right.cut[1]]);
      cuts.sort((a, b) => a[0] + a[1] - b[0] - b[1]);
      // Classify against these very same chords, even where the outer sliver tapers to a point.
      missing = [(left.cut[0] + right.cut[0]) / 2, (left.cut[1] + right.cut[1]) / 2];
    }
    for (let j = 1; j < cuts.length; j++) {
      const lo = cuts[j - 1]!, hi = cuts[j]!;
      if (hi[0] + hi[1] - lo[0] - lo[1] <= eps) continue;
      const rMid = (lo[0] + lo[1] + hi[0] + hi[1]) * 0.25;
      if (missing && rMid > missing[0] && rMid < missing[1]) continue;
      const color = rMid < bands[1]! ? 'amber' : rMid < bands[2]! ? petal.innerColor :
        rMid < bands[3]! ? petal.midColor : petal.outerColor;
      const l = left.ray.filter(p => p.r >= lo[0] - eps && p.r <= hi[0] + eps);
      const r = right.ray.filter(p => p.r >= lo[1] - eps && p.r <= hi[1] + eps);
      zipRosePaneEdges(l, r, color, face);
    }
  }
  return { xy, faces, boundary: [...boundary.values()] };
}

function buildRoseWindowGlassMeshes(radius: number): Result<Record<RoseGlassColor | 'kaleidoscope', MeshAsset>, Error> {
  const fine = tessellateRoseGlass(radius, [2, 5, 4, 5], 6);
  // Flat legacy colors only need the band boundaries. Keep the full-resolution fracture lips.
  const legacy = tessellateRoseGlass(radius, [1, 1, 1, 1], 2);
  const out = {} as Record<RoseGlassColor | 'kaleidoscope', MeshAsset>;
  const zFrontPane = -0.105, zBackPane = -0.135;
  for (const color of ['kaleidoscope', 'red', 'blue', 'amber', 'violet'] as const) {
    const unified = color === 'kaleidoscope';
    const { xy, faces, boundary } = unified ? fine : legacy;
    const material = unified ? 'roseKaleidoscopeGlass' : ROSE_GLASS_PALETTE[color].materialKey;
    const pos: number[] = [], normal: number[] = [], uv: number[] = [], indices: number[] = [];
    const planeVertices = new Map<number, number>();
    function vertex(id: number, z: number, nx: number, ny: number, nz: number): number {
      const [x, y] = xy[id]!;
      const index = pos.length / 3;
      pos.push(x, y, z);
      normal.push(nx, ny, nz);
      // gpuTextureOutputs reads position.xy / _textureSize directly: +X east, +Y up, no V flip.
      if (unified) uv.push(0.5 + x / (2 * radius), 0.5 + y / (2 * radius));
      else uv.push(0.35 * x, 0.35 * y); // preserve the original tiled UVs for legacy materials
      return index;
    }
    function plane(id: number, front: boolean): number {
      const key = 2 * id + Number(front);
      const found = planeVertices.get(key);
      if (found !== undefined) return found;
      const idx = vertex(id, front ? zFrontPane : zBackPane, 0, 0, front ? 1 : -1);
      planeVertices.set(key, idx);
      return idx;
    }
    for (const f of faces) {
      if (!unified && f.color !== color) continue;
      indices.push(plane(f.a, true), plane(f.b, true), plane(f.c, true),
        plane(f.a, false), plane(f.c, false), plane(f.b, false));
    }
    // One wall per exposed edge, including exact angular cuts and the outer perimeter under the rim.
    for (const e of boundary) {
      if (!unified && e.color !== color) continue;
      const a = xy[e.a]!, b = xy[e.b]!, dx = b[0] - a[0], dy = b[1] - a[1];
      const len = Math.hypot(dx, dy), nx = dy / len, ny = -dx / len;
      const af = vertex(e.a, zFrontPane, nx, ny, 0), ab = vertex(e.a, zBackPane, nx, ny, 0);
      const bf = vertex(e.b, zFrontPane, nx, ny, 0), bb = vertex(e.b, zBackPane, nx, ny, 0);
      indices.push(af, ab, bb, af, bb, bf);
    }
    const built = createMeshBuilder({
      materialSlots: [{ slotName: MATERIAL_SLOTS[material], defaultMaterial: MATERIAL_GUIDS[material] }],
      sections: [{ materialSlot: 0, indices, attributes: {
        position: new Float32Array(pos), normal: new Float32Array(normal), uv: new Float32Array(uv),
      } }],
    }).build();
    if (!built.ok) return err(new Error(`rose-window-glass-${color}: ${built.error.message}`));
    out[color] = built.value;
  }
  return ok(out);
}

// ===========================================================================
// 07 REVISED ALTAR DAIS (3 Meshes, total budget <= 14,000 tris)
// Strictly matching 07_altar_dais.png & ALTAR_DAIS contract:
// - 14.4 x 6.2 x 1.05 m chamfered dais
// - ONE wide continuous 5-step central stair (8.6 m wide, equal risers/treads)
// - Quatrefoil-carved cheek pedestals flanking the stairs
// - ZERO offset protruding steps, ZERO separate side staircases
// ===========================================================================

function buildAltarDais(daisHeight: number): Result<MeshAsset, Error> {
  const m = model();
  const halfW = ALTAR_DAIS.width * 0.5; // 7.20 m
  const halfD = ALTAR_DAIS.depth * 0.5; // 3.10 m
  const chamfer = ALTAR_DAIS.chamferSize; // 1.40 m
  const stairHalfW = ALTAR_DAIS.stair.width * 0.5; // 4.30 m
  const stairDepth = ALTAR_DAIS.stair.totalDepth; // 1.90 m
  const zStairTop = halfD - stairDepth; // +1.20 m (world -13.30)
  const stepCount = ALTAR_DAIS.stair.stepCount; // 5
  const stepRise = daisHeight / stepCount; // 0.21 m
  const stepRun = ALTAR_DAIS.stair.stepRun; // 0.38 m

  // 1. Primary chamfered dais stone body (10-vertex polygon with recessed central stair bay)
  // Top flat dry deck strictly at y = daisHeight (1.05 m), bottom at y = 0.0 m.
  const mainFootprint: Vec2[] = [
    [-halfW, -halfD], // rear-left (-7.2, -3.1)
    [halfW, -halfD], // rear-right (+7.2, -3.1)
    [halfW, halfD - chamfer], // right chamfer start (+7.2, +1.7)
    [halfW - chamfer, halfD], // right chamfer end (+5.8, +3.1)
    [stairHalfW, halfD], // right cheek inner front (+4.3, +3.1)
    [stairHalfW, zStairTop], // right cheek inner top (+4.3, +1.2)
    [-stairHalfW, zStairTop], // left cheek inner top (-4.3, +1.2)
    [-stairHalfW, halfD], // left cheek inner front (-4.3, +3.1)
    [-(halfW - chamfer), halfD], // left chamfer end (-5.8, +3.1)
    [-halfW, halfD - chamfer], // left chamfer start (-7.2, +1.7)
  ];
  addHorizontalSlabXZ(m, mainFootprint, 0, daisHeight, 'dais-core', MATERIAL_SLOTS.archStone);
  // Assign top flat dry deck surface (+Y) to dry flagstones material
  m.assign(sel.tag('dais-core').and(sel.facing('+y', 5)), MATERIAL_SLOTS.stoneFloorDry);

  // 2. Stepped lower base plinth & overhanging upper cornice molding wrapping outer perimeter
  // Strictly kept inside SHALLOW_WATER_LAYOUT.altarCutout (|x| <= 7.25, z <= +3.15 local / -11.35 world).
  const expandOffset = 0.045;
  const plinthFootprint: Vec2[] = [
    [-halfW - expandOffset, -halfD - expandOffset],
    [halfW + expandOffset, -halfD - expandOffset],
    [halfW + expandOffset, halfD - chamfer + expandOffset * 0.42],
    [halfW - chamfer + expandOffset * 0.42, halfD + expandOffset],
    [stairHalfW - 0.015, halfD + expandOffset],
    [stairHalfW - 0.015, zStairTop],
    [-stairHalfW + 0.015, zStairTop],
    [-stairHalfW + 0.015, halfD + expandOffset],
    [-(halfW - chamfer + expandOffset * 0.42), halfD + expandOffset],
    [-halfW - expandOffset, halfD - chamfer + expandOffset * 0.42],
  ];
  addHorizontalSlabXZ(m, plinthFootprint, 0, 0.16, 'dais-base-plinth', MATERIAL_SLOTS.archStoneTrim);

  // Upper cornice molding band just beneath the deck top (y in [0.92, 1.045], keeping deck completely flush)
  const corniceOff = 0.04;
  const corniceFootprint: Vec2[] = [
    [-halfW - corniceOff, -halfD - corniceOff],
    [halfW + corniceOff, -halfD - corniceOff],
    [halfW + corniceOff, halfD - chamfer + corniceOff * 0.42],
    [halfW - chamfer + corniceOff * 0.42, halfD + corniceOff],
    [stairHalfW, halfD + corniceOff],
    [stairHalfW, zStairTop],
    [-stairHalfW, zStairTop],
    [-stairHalfW, halfD + corniceOff],
    [-(halfW - chamfer + corniceOff * 0.42), halfD + corniceOff],
    [-halfW - corniceOff, halfD - chamfer + corniceOff * 0.42],
  ];
  addHorizontalSlabXZ(
    m,
    corniceFootprint,
    daisHeight - 0.13,
    daisHeight - 0.005,
    'dais-cornice',
    MATERIAL_SLOTS.archStoneTrim,
  );

  // 3. ONE wide continuous 5-step central staircase (width 8.6 m, equal risers 0.21 m & treads 0.38 m)
  // Strictly recessed inside z in [+1.20, +3.10] — ZERO protruding or offset steps!
  for (let i = 0; i < stepCount; i++) {
    const yBot = i * stepRise;
    const yTop = (i + 1) * stepRise;
    const zFront = halfD - i * stepRun;
    const zBack = zStairTop;
    const depth = zFront - zBack;
    const tag = `dais-step-${i}`;
    m.box({
      size: [ALTAR_DAIS.stair.width, stepRise, depth],
      center: [0, (yBot + yTop) * 0.5, (zBack + zFront) * 0.5],
      tag,
      label: tag,
      material: MATERIAL_SLOTS.archStone,
    });
    // Top dry flagstone tread face
    m.assign(sel.tag(tag).and(sel.facing('+y', 5)), MATERIAL_SLOTS.stoneFloorDry);

    // Subtle 2.5 cm bullnose stone lip along front upper edge of each step
    const noseTag = `dais-step-nose-${i}`;
    m.box({
      size: [ALTAR_DAIS.stair.width, 0.048, 0.032],
      center: [0, yTop - 0.024, zFront + 0.014],
      tag: noseTag,
      label: noseTag,
      material: MATERIAL_SLOTS.archStoneTrim,
    });
  }

  // 4. Twin symmetrical quatrefoil-carved cheek pedestals flanking the central stairs (x in [+/-4.30, +/-5.80])
  for (const side of [-1, 1] as const) {
    const sTag = side < 0 ? 'w' : 'e';
    const cheekCenterX = side * (stairHalfW + 0.72); // +/- 5.02 m

    // Framed recessed Gothic panel border on front cheek face (z = +3.10, staying strictly within z <= +3.145)
    const frameTag = `dais-cheek-frame-${sTag}`;
    m.box({
      size: [1.14, 0.68, 0.032],
      center: [cheekCenterX, 0.54, halfD + 0.016],
      tag: frameTag,
      label: frameTag,
      material: MATERIAL_SLOTS.archStoneTrim,
    });

    // Sculpted quatrefoil medallion carved on each cheek pedestal front face (matching 07_altar_dais.png)
    addQuatrefoilRelief(
      m,
      [cheekCenterX, 0.54, halfD + 0.032],
      0.24,
      0.024,
      0,
      `dais-cheek-qf-${sTag}`,
      MATERIAL_SLOTS.agedBronze,
    );

    // Vertical Gothic blind-arcade pilasters & blind arch panels along the 45-deg front chamfer & side flanks
    const chamMidX = side * (halfW - chamfer * 0.5);
    const chamMidZ = halfD - chamfer * 0.5;
    const chamYaw = side < 0 ? -45 : 45;
    addRotatedBoxY(
      m,
      [0.14, daisHeight - 0.24, 0.055],
      chamMidX,
      daisHeight * 0.5,
      chamMidZ,
      chamYaw,
      `dais-cham-pil-${sTag}`,
      MATERIAL_SLOTS.archStoneTrim,
    );
    // Pointed blind-arch crest relief on chamfer panel
    addRotatedBoxY(
      m,
      [0.82, 0.075, 0.045],
      chamMidX,
      daisHeight - 0.24,
      chamMidZ,
      chamYaw,
      `dais-cham-lintel-${sTag}`,
      MATERIAL_SLOTS.archStoneTrim,
    );

    // Side wall blind pilasters & Gothic blind-arch headers along x = +/- 7.20 m (strictly within |x| <= 7.245)
    for (let k = 0; k < 4; k++) {
      const pz = -2.4 + k * 1.25;
      m.box({
        size: [0.055, daisHeight - 0.24, 0.14],
        center: [side * (halfW + 0.016), daisHeight * 0.5, pz],
        tag: `dais-side-pil-${sTag}-${k}`,
        label: `dais-side-pil-${sTag}-${k}`,
        material: MATERIAL_SLOTS.archStoneTrim,
      });
      if (k < 3) {
        const bayMidZ = pz + 0.625;
        m.box({
          size: [0.042, 0.075, 1.05],
          center: [side * (halfW + 0.014), daisHeight - 0.24, bayMidZ],
          tag: `dais-side-lintel-${sTag}-${k}`,
          label: `dais-side-lintel-${sTag}-${k}`,
          material: MATERIAL_SLOTS.archStoneTrim,
        });
        addQuatrefoilRelief(
          m,
          [side * (halfW + 0.02), daisHeight * 0.52, bayMidZ],
          0.16,
          0.032,
          90,
          `dais-side-qf-${sTag}-${k}`,
          MATERIAL_SLOTS.archStoneTrim,
        );
      }
    }
  }

  // Sharp architectural edges + metric box UV + clean planar UV on dry top deck & treads
  m.markSharp(sel.edges.dihedral('>', 32));
  m.uv.project({ mode: 'box', scale: 2.2 });
  m.uv.project({
    mode: 'planar',
    axis: 'y',
    scale: 3.0,
    faces: sel.material(MATERIAL_SLOTS.stoneFloorDry),
  });

  assertValid(m, 'mesh/altar-dais');
  const finished = m.finish({
    key: 'altar-dais',
    packageId: PACKAGE_IDS.materials,
    materials: FOCAL_MATERIAL_REFS,
    normals: { mode: 'weighted' },
  });
  if (!finished.ok) return err(new Error(`altar-dais: ${finished.error.message}`));
  return ok(finished.value['mesh/altar-dais'] as MeshAsset);
}

function buildAltarBalustradeSeg(): Result<MeshAsset, Error> {
  // Reusable straight Gothic pointed-arch balustrade segment:
  // Length 2.0 m (x in [-1.0, +1.0]), height 1.08 m (y in [0, 1.08]), depth 0.22 m (z in [-0.11, +0.11]).
  const m = model();
  const segLen = 2.0;
  const h = ALTAR_DAIS.balustrade.height; // 1.08 m
  const railD = 0.22;
  const bayCount = 4;
  const bayW = segLen / bayCount; // 0.50 m

  // 1. Stepped molded base plinth rail (y in [0, 0.16])
  m.box({
    size: [segLen, 0.10, railD],
    center: [0, 0.05, 0],
    tag: 'bal-base-low',
    label: 'bal-base-low',
    material: MATERIAL_SLOTS.archStone,
  });
  m.box({
    size: [segLen, 0.06, railD * 0.82],
    center: [0, 0.13, 0],
    tag: 'bal-base-step',
    label: 'bal-base-step',
    material: MATERIAL_SLOTS.archStoneTrim,
  });

  // 2. Molded overhanging top handrail (y in [0.94, 1.08])
  m.box({
    size: [segLen, 0.06, railD * 0.86],
    center: [0, h - 0.11, 0],
    tag: 'bal-top-sub',
    label: 'bal-top-sub',
    material: MATERIAL_SLOTS.archStoneTrim,
  });
  m.box({
    size: [segLen, 0.08, railD * 1.08],
    center: [0, h - 0.04, 0],
    tag: 'bal-top-cap',
    label: 'bal-top-cap',
    material: MATERIAL_SLOTS.archStone,
  });

  // 3. 4 Gothic pointed-arch open bays with slender chamfered mullions & arched lancet heads
  // End mullions inset flush inside x in [-1.0, +1.0] so unit length is strictly 2.000 m.
  const yColBot = 0.16;
  const ySpring = 0.68;
  const yApex = 0.92;
  for (let i = 0; i <= bayCount; i++) {
    const isFirst = i === 0;
    const isLast = i === bayCount;
    const colW = isFirst || isLast ? 0.075 : 0.085;
    const capW = colW + 0.025;
    const rawMx = -segLen * 0.5 + i * bayW;
    const mx = isFirst ? -segLen * 0.5 + capW * 0.5 : isLast ? segLen * 0.5 - capW * 0.5 : rawMx;
    m.box({
      size: [colW, yApex - yColBot + 0.02, 0.12],
      center: [mx, (yColBot + yApex + 0.02) * 0.5, 0],
      tag: `bal-mullion-${i}`,
      label: `bal-mullion-${i}`,
      material: MATERIAL_SLOTS.archStoneTrim,
    });
    // Small base & capital rings on each colonnette
    m.box({
      size: [capW, 0.045, 0.15],
      center: [mx, ySpring - 0.02, 0],
      tag: `bal-cap-${i}`,
      label: `bal-cap-${i}`,
      material: MATERIAL_SLOTS.archStone,
    });
  }

  for (let i = 0; i < bayCount; i++) {
    const bx = -segLen * 0.5 + (i + 0.5) * bayW;
    addPointedArchRibXY(
      m,
      bayW * 0.44,
      ySpring,
      yApex,
      0.062,
      0.11,
      0,
      5,
      bx,
      `bal-arch-${i}`,
      MATERIAL_SLOTS.archStoneTrim,
    );
    // Tiny bronze trefoil accent stud centered under the spandrel
    m.box({
      size: [0.05, 0.05, 0.13],
      center: [bx, yApex - 0.02, 0],
      tag: `bal-spandrel-${i}`,
      label: `bal-spandrel-${i}`,
      material: MATERIAL_SLOTS.archStone,
    });
  }

  return finishModel(m, 'altar-balustrade-seg', 32, 1.5);
}

function buildAltarFinialPost(): Result<MeshAsset, Error> {
  // Origin at bottom center (0, 0, 0); post body height matches balustrade (1.08 m) + bronze fleur-de-lis finial to 1.58 m.
  const m = model();
  const h = ALTAR_DAIS.balustrade.height; // 1.08 m

  // Stepped stone plinth base
  m.box({
    size: [0.42, 0.11, 0.42],
    center: [0, 0.055, 0],
    tag: 'post-base-0',
    label: 'post-base-0',
    material: MATERIAL_SLOTS.archStone,
  });
  m.box({
    size: [0.36, 0.08, 0.36],
    center: [0, 0.15, 0],
    tag: 'post-base-1',
    label: 'post-base-1',
    material: MATERIAL_SLOTS.archStoneTrim,
  });

  // Main paneled square shaft (y in [0.19, 0.94])
  m.box({
    size: [0.30, 0.75, 0.30],
    center: [0, 0.565, 0],
    tag: 'post-shaft',
    label: 'post-shaft',
    material: MATERIAL_SLOTS.archStone,
  });

  // 4 corner Gothic vertical trim ribs on the post shaft
  for (const sx of [-1, 1] as const) {
    for (const sz of [-1, 1] as const) {
      m.box({
        size: [0.06, 0.72, 0.06],
        center: [sx * 0.14, 0.565, sz * 0.14],
        tag: `post-rib-${sx > 0 ? 'p' : 'n'}-${sz > 0 ? 'p' : 'n'}`,
        label: `post-rib-${sx > 0 ? 'p' : 'n'}-${sz > 0 ? 'p' : 'n'}`,
        material: MATERIAL_SLOTS.archStoneTrim,
      });
    }
  }

  // Molded flared stone cornice cap (y in [0.94, 1.08])
  m.box({
    size: [0.38, 0.06, 0.38],
    center: [0, h - 0.11, 0],
    tag: 'post-cap-0',
    label: 'post-cap-0',
    material: MATERIAL_SLOTS.archStoneTrim,
  });
  m.box({
    size: [0.44, 0.08, 0.44],
    center: [0, h - 0.04, 0],
    tag: 'post-cap-1',
    label: 'post-cap-1',
    material: MATERIAL_SLOTS.archStone,
  });

  // Sculpted aged-bronze fleur-de-lis finial crowning the post (y in [1.08, 1.58])
  addFleurDeLisFinial(m, 0, h, 0, 0.50, 'post-finial', MATERIAL_SLOTS.agedBronze);

  return finishModel(m, 'altar-finial-post', 32, 1.2);
}

// ===========================================================================
// 08 BOSS HIGH-BACK CHAIR (1 Mesh, budget <= 8,000 tris)
// Origin at bottom center (0, 0, 0), facing +Z, total height 3.35 m
// Matches 08_boss_chair.png: triple-pinnacle Gothic dark wood throne,
// quatrefoil apron & pierced armrests, worn crimson velvet cushion/back, bronze trim.
// ===========================================================================

function buildBossChair(targetHeight: number): Result<MeshAsset, Error> {
  const m = model();
  const s = targetHeight / BOSS_CHAIR_PLACEMENT.height; // 1.0 at default 3.35 m

  const legX = 0.48;
  const frontZ = 0.42;
  const rearZ = -0.44;
  const seatBaseY = 0.62;

  // 1. Four heavy stepped Gothic legs with aged-bronze base collars & fluted shafts
  const legs: readonly { readonly id: string; readonly x: number; readonly z: number; readonly topY: number }[] = [
    { id: 'fl', x: -legX, z: frontZ, topY: 1.18 },
    { id: 'fr', x: legX, z: frontZ, topY: 1.18 },
    { id: 'rl', x: -legX, z: rearZ, topY: 2.62 * s },
    { id: 'rr', x: legX, z: rearZ, topY: 2.62 * s },
  ];

  for (const leg of legs) {
    // Stepped foot plinth
    m.box({
      size: [0.22, 0.09, 0.22],
      center: [leg.x, 0.045, leg.z],
      tag: `ch-foot-a-${leg.id}`,
      label: `ch-foot-a-${leg.id}`,
      material: MATERIAL_SLOTS.carvedWood,
    });
    m.box({
      size: [0.18, 0.06, 0.18],
      center: [leg.x, 0.12, leg.z],
      tag: `ch-foot-b-${leg.id}`,
      label: `ch-foot-b-${leg.id}`,
      material: MATERIAL_SLOTS.agedBronze,
    });
    // Main vertical square shaft
    const shaftH = leg.topY - 0.15;
    m.box({
      size: [0.145, shaftH, 0.145],
      center: [leg.x, 0.15 + shaftH * 0.5, leg.z],
      tag: `ch-post-${leg.id}`,
      label: `ch-post-${leg.id}`,
      material: MATERIAL_SLOTS.carvedWood,
    });
    // Bronze molding collar at seat rail height
    m.box({
      size: [0.175, 0.055, 0.175],
      center: [leg.x, seatBaseY, leg.z],
      tag: `ch-collar-seat-${leg.id}`,
      label: `ch-collar-seat-${leg.id}`,
      material: MATERIAL_SLOTS.agedBronze,
    });
  }

  // 2. Seat structural frame & pierced Gothic quatrefoil front/side aprons (y in [0.36, 0.64])
  m.box({
    size: [legX * 2, 0.09, frontZ - rearZ],
    center: [0, seatBaseY - 0.02, (frontZ + rearZ) * 0.5],
    tag: 'ch-seat-deck',
    label: 'ch-seat-deck',
    material: MATERIAL_SLOTS.carvedWood,
  });

  // Front Gothic double-arch apron with central quatrefoil medallion (z = +0.41)
  addPointedArchRibXY(m, 0.20, 0.36, 0.56, 0.052, 0.075, frontZ, 5, -0.22, 'ch-apron-fl', MATERIAL_SLOTS.carvedWood);
  addPointedArchRibXY(m, 0.20, 0.36, 0.56, 0.052, 0.075, frontZ, 5, 0.22, 'ch-apron-fr', MATERIAL_SLOTS.carvedWood);
  addRingXY(m, 0.075, 0.12, 0.078, frontZ + 0.01, 14, 'ch-apron-qf-ring', MATERIAL_SLOTS.agedBronze, 0, 0.48);
  addQuatrefoilRelief(m, [0, 0.48, frontZ + 0.03], 0.095, 0.04, 0, 'ch-apron-qf', MATERIAL_SLOTS.agedBronze);

  // Side pointed-arch aprons & rear stretcher
  for (const side of [-1, 1] as const) {
    const sTag = side < 0 ? 'l' : 'r';
    m.box({
      size: [0.07, 0.08, frontZ - rearZ - 0.12],
      center: [side * legX, 0.54, (frontZ + rearZ) * 0.5],
      tag: `ch-side-rail-${sTag}`,
      label: `ch-side-rail-${sTag}`,
      material: MATERIAL_SLOTS.carvedWood,
    });
    // Side gothic pointed drop strut
    addRotatedBoxY(
      m,
      [0.06, 0.18, 0.07],
      side * legX,
      0.43,
      (frontZ + rearZ) * 0.5,
      0,
      `ch-side-pendant-${sTag}`,
      MATERIAL_SLOTS.agedBronze,
    );
  }
  m.box({
    size: [legX * 2 - 0.14, 0.10, 0.07],
    center: [0, 0.38, rearZ],
    tag: 'ch-rear-stretcher',
    label: 'ch-rear-stretcher',
    material: MATERIAL_SLOTS.carvedWood,
  });

  // 3. Plush worn crimson velvet seat cushion (top strictly around y = 0.80 m to match bossSeatAnchor.sitHeightM)
  const cushionProfiles: Vec3[][] = [];
  const cX = 0.44;
  const cZFront = 0.43;
  const cZBack = -0.37;
  const layers: readonly [number, number, number][] = [
    [0.625, 1.0, 1.0],
    [0.695, 1.03, 1.02],
    [0.765, 0.96, 0.95],
    [0.805, 0.78, 0.78],
    [0.818, 0.45, 0.45],
  ];
  for (const [y, sx, sz] of layers) {
    const xw = cX * sx;
    const zMid = (cZFront + cZBack) * 0.5;
    const zd = ((cZFront - cZBack) * 0.5) * sz;
    // Chamfered 8-point rounded cushion cross-section
    const c = 0.82;
    cushionProfiles.push([
      [-xw * c, y, zMid + zd],
      [xw * c, y, zMid + zd],
      [xw, y, zMid + zd * c],
      [xw, y, zMid - zd * c],
      [xw * c, y, zMid - zd],
      [-xw * c, y, zMid - zd],
      [-xw, y, zMid - zd * c],
      [-xw, y, zMid + zd * c],
    ]);
  }
  m.loft({
    profiles: cushionProfiles,
    caps: true,
    match: 'index',
    tag: 'ch-seat-cushion',
    label: 'ch-seat-cushion',
    material: MATERIAL_SLOTS.crimsonVelvet,
  });

  // Aged-bronze studded trim strip along front edge of cushion
  m.box({
    size: [0.84, 0.032, 0.032],
    center: [0, 0.64, frontZ + 0.025],
    tag: 'ch-seat-trim-front',
    label: 'ch-seat-trim-front',
    material: MATERIAL_SLOTS.agedBronze,
  });
  for (let i = 0; i < 9; i++) {
    const sx = -0.36 + i * 0.09;
    m.box({
      size: [0.022, 0.022, 0.022],
      center: [sx, 0.64, frontZ + 0.044],
      tag: `ch-seat-stud-${i}`,
      label: `ch-seat-stud-${i}`,
      material: MATERIAL_SLOTS.agedBronze,
    });
  }

  // 4. Curved Gothic armrests with scrolled aged-bronze volutes & pierced Gothic side panels
  for (const side of [-1, 1] as const) {
    const sTag = side < 0 ? 'l' : 'r';
    const ax = side * legX;

    // Scrolled aged-bronze front armrest volute cap
    const volTag = `ch-arm-volute-${sTag}`;
    m.cylinder({
      radiusTop: 0.092,
      radiusBottom: 0.092,
      height: 0.165,
      radialSegments: 12,
      center: [0, 0, 0],
      tag: volTag,
      label: volTag,
      material: MATERIAL_SLOTS.agedBronze,
    });
    m.rotate(sel.tag(volTag), 'z', 90, [0, 0, 0]);
    m.translate(sel.tag(volTag), [ax, 1.18, frontZ + 0.02]);

    // Sweeping S-curved dark wood armrest lofting from front volute to rear backrest upright
    const armStations: readonly [number, number][] = [
      [frontZ - 0.02, 1.19],
      [0.20, 1.13],
      [-0.02, 1.11],
      [-0.24, 1.17],
      [rearZ + 0.04, 1.30],
    ];
    const armProfiles: Vec3[][] = armStations.map(([az, ay]) => [
      [ax - 0.072, ay - 0.045, az],
      [ax + 0.072, ay - 0.045, az],
      [ax + 0.062, ay + 0.045, az],
      [ax - 0.062, ay + 0.045, az],
    ]);
    m.loft({
      profiles: armProfiles,
      caps: true,
      match: 'index',
      tag: `ch-arm-rail-${sTag}`,
      label: `ch-arm-rail-${sTag}`,
      material: MATERIAL_SLOTS.carvedWood,
    });

    // Pierced Gothic side tracery beneath each armrest (2 slender mullions + quatrefoil centerpiece)
    for (const pz of [-0.14, 0.14]) {
      m.box({
        size: [0.055, 0.46, 0.055],
        center: [ax, 0.88, pz],
        tag: `ch-arm-mullion-${sTag}-${pz < 0 ? 'b' : 'f'}`,
        label: `ch-arm-mullion-${sTag}-${pz < 0 ? 'b' : 'f'}`,
        material: MATERIAL_SLOTS.carvedWood,
      });
    }
    addQuatrefoilRelief(
      m,
      [ax, 0.94, 0.0],
      0.11,
      0.05,
      90,
      `ch-arm-qf-${sTag}`,
      MATERIAL_SLOTS.agedBronze,
    );

    // Intermediate bronze bandings & gothic side pinnacles on rear uprights
    for (const bandY of [1.45, 2.08, 2.58]) {
      m.box({
        size: [0.18, 0.06, 0.18],
        center: [ax, bandY * s, rearZ],
        tag: `ch-rear-band-${sTag}-${Math.round(bandY * 100)}`,
        label: `ch-rear-band-${sTag}-${Math.round(bandY * 100)}`,
        material: MATERIAL_SLOTS.agedBronze,
      });
    }

    // Tall octagonal pointed Gothic side pinnacle crowning each upright (reaches y ~ 3.04 m)
    const pinTag = `ch-side-pinnacle-${sTag}`;
    m.cone({
      radius: 0.088,
      height: 0.44 * s,
      radialSegments: 6,
      center: [ax, (2.62 + 0.22) * s, rearZ],
      tag: pinTag,
      label: pinTag,
      material: MATERIAL_SLOTS.carvedWood,
    });
    const pinTipTag = `ch-side-finial-${sTag}`;
    m.cone({
      radius: 0.032,
      height: 0.14 * s,
      radialSegments: 4,
      center: [ax, (3.06 + 0.05) * s, rearZ],
      tag: pinTipTag,
      label: pinTipTag,
      material: MATERIAL_SLOTS.agedBronze,
    });
  }

  // 5. Tall Gothic arched crimson velvet backrest & carved wood backing panel
  // Build arched backrest silhouette as an XY polygon extruded along Z
  const backW = 0.36;
  const backBotY = 0.74;
  const backSpringY = 2.08 * s;
  const backApexY = 2.48 * s;
  const backOutline: Vec2[] = [
    [-backW, backBotY],
    [backW, backBotY],
    [backW, backSpringY],
  ];
  const archSteps = 6;
  for (let i = 1; i <= archSteps; i++) {
    const t = i / archSteps;
    const x = backW * (1 - t);
    const y = backSpringY + (backApexY - backSpringY) * Math.sin(t * Math.PI * 0.5);
    backOutline.push([x, y]);
  }
  for (let i = 1; i < archSteps; i++) {
    const t = i / archSteps;
    const x = -backW * t;
    const y = backSpringY + (backApexY - backSpringY) * Math.cos(t * Math.PI * 0.5);
    backOutline.push([x, y]);
  }
  backOutline.push([-backW, backSpringY]);

  // Carved dark-wood solid backing board (z in [-0.50, -0.42])
  addExtrudedXY(m, backOutline, 0.08, rearZ - 0.02, 'ch-back-wood', MATERIAL_SLOTS.carvedWood);

  // Upholstered crimson velvet backrest pad slightly proud of the wood frame (z in [-0.42, -0.35])
  const velvetOutline: Vec2[] = backOutline.map(([x, y]) => [x * 0.90, y === backBotY ? y + 0.02 : y - 0.03]);
  addExtrudedXY(m, velvetOutline, 0.075, rearZ + 0.055, 'ch-back-velvet', MATERIAL_SLOTS.crimsonVelvet);

  // Aged-bronze vertical stud rails framing left & right edges of the velvet backrest
  for (const side of [-1, 1] as const) {
    const sTag = side < 0 ? 'l' : 'r';
    m.box({
      size: [0.036, backSpringY - backBotY, 0.04],
      center: [side * (backW - 0.015), (backSpringY + backBotY) * 0.5, rearZ + 0.075],
      tag: `ch-back-trim-${sTag}`,
      label: `ch-back-trim-${sTag}`,
      material: MATERIAL_SLOTS.agedBronze,
    });
  }

  // 6. Soaring Triple-Pinnacle Gothic Pointed Gable Arch & Tracery Tympanum (y in [2.12, 3.35])
  // Inner pointed arch molding framing the velvet top
  addPointedArchRibXY(
    m,
    0.40,
    backSpringY - 0.04,
    2.60 * s,
    0.075,
    0.13,
    rearZ + 0.02,
    6,
    0,
    'ch-inner-arch',
    MATERIAL_SLOTS.agedBronze,
  );

  // Tall outer pointed Gothic gable rising to apex y = 3.08 m
  addPointedArchRibXY(
    m,
    0.49,
    2.22 * s,
    3.08 * s,
    0.095,
    0.16,
    rearZ,
    7,
    0,
    'ch-outer-gable',
    MATERIAL_SLOTS.carvedWood,
  );

  // Pierced Gothic quatrefoil & trefoil tracery rings inside the pointed tympanum (y ~ 2.66..2.85)
  addRingXY(m, 0.08, 0.13, 0.10, rearZ + 0.01, 14, 'ch-tymp-top-ring', MATERIAL_SLOTS.agedBronze, 0, 2.80 * s);
  addRingXY(m, 0.06, 0.10, 0.10, rearZ + 0.01, 12, 'ch-tymp-l-ring', MATERIAL_SLOTS.carvedWood, -0.15, 2.62 * s);
  addRingXY(m, 0.06, 0.10, 0.10, rearZ + 0.01, 12, 'ch-tymp-r-ring', MATERIAL_SLOTS.carvedWood, 0.15, 2.62 * s);

  // Carved gable crockets & flanking miniature spirelets
  for (const side of [-1, 1] as const) {
    const sTag = side < 0 ? 'l' : 'r';
    const spireletTag = `ch-mid-spire-${sTag}`;
    m.cone({
      radius: 0.042,
      height: 0.28 * s,
      radialSegments: 5,
      center: [side * 0.30, 2.82 * s, rearZ],
      tag: spireletTag,
      label: spireletTag,
      material: MATERIAL_SLOTS.agedBronze,
    });
    // 3 decorative Gothic crocket studs rising along each slope of the outer pointed gable
    for (let c = 0; c < 3; c++) {
      const t = (c + 1) / 4;
      const cx = side * (0.44 * (1 - t));
      const cy = (2.34 + t * 0.68) * s;
      addRotatedBoxZ(
        m,
        [0.052, 0.078, 0.06],
        cx,
        cy,
        rearZ,
        -side * 34,
        `ch-crocket-${sTag}-${c}`,
        MATERIAL_SLOTS.agedBronze,
      );
    }
  }

  // Crowning central aged-bronze fleur-de-lis finial reaching exact targetHeight (3.35 m)
  addFleurDeLisFinial(m, 0, 3.05 * s, rearZ, 0.30 * s, 'ch-crown-finial', MATERIAL_SLOTS.agedBronze);

  return finishModel(m, 'boss-chair', 32, 1.0);
}

// ===========================================================================
// Pack Definition (17 Exported Focal Landmark MeshAssets)
// ===========================================================================

export default definePack({
  schemaVersion: '2.0.0',
  packageId: PACKAGE_IDS.meshFocal,
  name: 'Astral Clocktower / Focal Landmark Meshes',
  parameters: [
    {
      name: 'clockOuterRadius',
      type: 'f32',
      default: CLOCKWORK_DIMENSIONS.outerFrameRadius,
      minimum: 5.5,
      maximum: 8.0,
    },
    {
      name: 'roseRadius',
      type: 'f32',
      default: ROSE_RADIUS_M,
      minimum: 6.5,
      maximum: 9.5,
    },
    {
      name: 'daisHeight',
      type: 'f32',
      default: ALTAR_DAIS.height,
      minimum: 0.8,
      maximum: 1.4,
    },
    {
      name: 'chairHeight',
      type: 'f32',
      default: BOSS_CHAIR_PLACEMENT.height,
      minimum: 2.8,
      maximum: 4.0,
    },
  ],
  build: ({ values }) => {
    // 05 Clockwork (7 pieces)
    const clockFrame = buildClockFrame(values.clockOuterRadius);
    if (!clockFrame.ok) return err(clockFrame.error);

    const clockHourHand = buildClockHand('clock-hour-hand', CLOCKWORK_DIMENSIONS.hourHand);
    if (!clockHourHand.ok) return err(clockHourHand.error);

    const clockMinuteHand = buildClockHand('clock-minute-hand', CLOCKWORK_DIMENSIONS.minuteHand);
    if (!clockMinuteHand.ok) return err(clockMinuteHand.error);

    const clockInnerRing = buildClockInnerRing();
    if (!clockInnerRing.ok) return err(clockInnerRing.error);

    const clockGearLarge = buildSpokedGear('clock-gear-large', CLOCKWORK_GEARS[0]!, 6);
    if (!clockGearLarge.ok) return err(clockGearLarge.error);

    const clockGearMid = buildSpokedGear('clock-gear-mid', CLOCKWORK_GEARS[1]!, 5);
    if (!clockGearMid.ok) return err(clockGearMid.error);

    const clockGearSmall = buildSpokedGear('clock-gear-small', CLOCKWORK_GEARS[2]!, 4);
    if (!clockGearSmall.ok) return err(clockGearSmall.error);

    // 06 Broken Rose Window (6 pieces)
    const roseWindowTracery = buildRoseWindowTracery(values.roseRadius);
    if (!roseWindowTracery.ok) return err(roseWindowTracery.error);

    const roseGlass = buildRoseWindowGlassMeshes(values.roseRadius);
    if (!roseGlass.ok) return err(roseGlass.error);

    // 07 Revised Altar Dais (3 pieces)
    const altarDais = buildAltarDais(values.daisHeight);
    if (!altarDais.ok) return err(altarDais.error);

    const altarBalustradeSeg = buildAltarBalustradeSeg();
    if (!altarBalustradeSeg.ok) return err(altarBalustradeSeg.error);

    const altarFinialPost = buildAltarFinialPost();
    if (!altarFinialPost.ok) return err(altarFinialPost.error);

    // 08 Boss High-Back Chair (1 piece)
    const bossChair = buildBossChair(values.chairHeight);
    if (!bossChair.ok) return err(bossChair.error);

    return ok({
      'mesh/clock-frame': clockFrame.value,
      'mesh/clock-hour-hand': clockHourHand.value,
      'mesh/clock-minute-hand': clockMinuteHand.value,
      'mesh/clock-inner-ring': clockInnerRing.value,
      'mesh/clock-gear-large': clockGearLarge.value,
      'mesh/clock-gear-mid': clockGearMid.value,
      'mesh/clock-gear-small': clockGearSmall.value,
      'mesh/rose-window-tracery': roseWindowTracery.value,
      'mesh/rose-window-glass-kaleidoscope': roseGlass.value.kaleidoscope,
      'mesh/rose-window-glass-red': roseGlass.value.red,
      'mesh/rose-window-glass-blue': roseGlass.value.blue,
      'mesh/rose-window-glass-amber': roseGlass.value.amber,
      'mesh/rose-window-glass-violet': roseGlass.value.violet,
      'mesh/altar-dais': altarDais.value,
      'mesh/altar-balustrade-seg': altarBalustradeSeg.value,
      'mesh/altar-finial-post': altarFinialPost.value,
      'mesh/boss-chair': bossChair.value,
    });
  },
});
