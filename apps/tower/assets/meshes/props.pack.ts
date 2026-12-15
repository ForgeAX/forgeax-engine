import { model, sel } from '@forgeax/engine/modeling';
import type { Model } from '@forgeax/engine/modeling';
import { definePack } from '@forgeax/engine/pack/source';
import { err, ok } from '@forgeax/engine/types';
import type { MeshAsset, Result } from '@forgeax/engine/types';
import { MATERIAL_SLOTS, PACKAGE_IDS } from '../shared/asset-refs.ts';
import { degToRad, mulberry32 } from '../shared/hall-layout.ts';

type Vec2 = [number, number];
type Vec3 = [number, number, number];

const PROP_MATERIAL_REFS = {
  [MATERIAL_SLOTS.agedBronze]: 'material/aged-bronze',
  [MATERIAL_SLOTS.archStone]: 'material/arch-stone',
  [MATERIAL_SLOTS.archStoneTrim]: 'material/arch-stone-trim',
  [MATERIAL_SLOTS.candleWax]: 'material/candle-wax',
  [MATERIAL_SLOTS.candleFlame]: 'material/candle-flame',
  [MATERIAL_SLOTS.darkIron]: 'material/dark-iron',
  [MATERIAL_SLOTS.crimsonBanner]: 'material/crimson-banner',
  [MATERIAL_SLOTS.carvedWood]: 'material/carved-wood',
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

function finishPropMesh(
  m: Model,
  key: string,
  uvScale = 1.2,
  customUv?: () => void,
): Result<MeshAsset, Error> {
  m.markSharp(sel.edges.dihedral('>', 38));
  if (customUv) {
    customUv();
  } else {
    m.uv.project({ mode: 'box', scale: uvScale });
  }
  assertNoErrors(m, `mesh/${key}`);
  const finished = m.finish({
    key,
    packageId: PACKAGE_IDS.materials,
    materials: PROP_MATERIAL_REFS,
    normals: { mode: 'weighted' },
  });
  if (!finished.ok) return err(new Error(`${key}: ${finished.error.message}`));
  return ok(finished.value[`mesh/${key}`] as MeshAsset);
}

/** Builds a smooth closed loft tube along 3D stations. */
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

    let refX = 0;
    let refY = 1;
    let refZ = 0;
    if (Math.abs(tx * refX + ty * refY + tz * refZ) > 0.92) {
      refX = 0;
      refY = 0;
      refZ = 1;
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

/** Adds crossed vertical teardrop emissive flame cards (closed thin solids so visible from all 360 deg). */
function addCrossedFlame(
  m: Model,
  cx: number,
  baseY: number,
  cz: number,
  height: number,
  halfWidth: number,
  tagPrefix: string,
): void {
  const thin = Math.max(0.0022, halfWidth * 0.08);
  const stations: readonly { readonly y: number; readonly w: number; readonly t: number }[] = [
    { y: 0.0, w: halfWidth * 0.25, t: thin * 0.5 },
    { y: height * 0.26, w: halfWidth, t: thin },
    { y: height * 0.62, w: halfWidth * 0.64, t: thin * 0.85 },
    { y: height, w: halfWidth * 0.08, t: thin * 0.35 },
  ];

  // Two orthogonal crossed flame cards (0 deg and 90 deg around Y)
  for (let card = 0; card < 2; card++) {
    const profiles: Vec3[][] = stations.map((st) => {
      const y = baseY + st.y;
      const wx = card === 0 ? st.w : st.t;
      const wz = card === 0 ? st.t : st.w;
      return [
        [cx - wx, y, cz],
        [cx, y, cz + wz],
        [cx + wx, y, cz],
        [cx, y, cz - wz],
      ];
    });
    m.loft({
      profiles,
      caps: true,
      match: 'index',
      tag: `${tagPrefix}-flame-${card}`,
      label: `${tagPrefix}-flame-${card}`,
      material: MATERIAL_SLOTS.candleFlame,
    });
  }
}

/**
 * Adds a sculpted wax candle pillar with melted wax rim drips, dark-iron wick, and crossed emissive flame.
 */
function addWaxCandle(
  m: Model,
  cx: number,
  baseY: number,
  cz: number,
  radius: number,
  height: number,
  seed: number,
  tagPrefix: string,
  includeFlame = true,
  dripCount = 3,
): void {
  const rand = mulberry32(seed);
  // 1. Main wax pillar with subtly flared melted top rim & concave pooled crown
  const waxTag = `${tagPrefix}-wax`;
  m.revolve({
    points: [
      [0, baseY],
      [radius * 1.08, baseY],
      [radius * 1.04, baseY + height * 0.08],
      [radius, baseY + height * 0.84],
      [radius * 1.07, baseY + height * 0.96],
      [radius * 0.86, baseY + height],
      [radius * 0.55, baseY + height - radius * 0.32],
      [0, baseY + height - radius * 0.38],
    ],
    segments: 8,
    tag: waxTag,
    label: waxTag,
    material: MATERIAL_SLOTS.candleWax,
  });
  if (Math.abs(cx) > 1e-6 || Math.abs(cz) > 1e-6) {
    m.translate(sel.tag(waxTag), [cx, 0, cz]);
  }

  // 2. Deterministic melted wax drip lobes trickling down the side of the pillar
  for (let d = 0; d < dripCount; d++) {
    const a = (d / dripCount) * Math.PI * 2 + rand() * 0.9;
    const dripLen = height * (0.30 + rand() * 0.42);
    const dripR = radius * (0.24 + rand() * 0.14);
    const dx = cx + Math.cos(a) * (radius * 0.94);
    const dz = cz + Math.sin(a) * (radius * 0.94);
    const yTop = baseY + height * 0.96;
    const yBot = Math.max(baseY + 0.01, yTop - dripLen);
    addLoftTube(
      m,
      [
        { pos: [dx, yTop, dz], rx: dripR * 0.9, ry: dripR * 0.7 },
        { pos: [dx, (yTop + yBot) * 0.52, dz], rx: dripR * 0.72, ry: dripR * 0.65 },
        { pos: [dx, yBot + dripR * 0.5, dz], rx: dripR * 1.08, ry: dripR * 0.92 },
        { pos: [dx, yBot, dz], rx: dripR * 0.32, ry: dripR * 0.32 },
      ],
      4,
      `${tagPrefix}-drip-${d}`,
      MATERIAL_SLOTS.candleWax,
    );
  }

  // 3. Thin charred dark-iron candle wick rising out of the wax pool
  const wickBot = baseY + height - radius * 0.35;
  const wickH = 0.028;
  m.cylinder({
    radiusTop: 0.0032,
    radiusBottom: 0.004,
    height: wickH,
    radialSegments: 5,
    center: [cx, wickBot + wickH * 0.5, cz],
    tag: `${tagPrefix}-wick`,
    label: `${tagPrefix}-wick`,
    material: MATERIAL_SLOTS.darkIron,
  });

  // 4. Crossed emissive warm flame quads
  if (includeFlame) {
    addCrossedFlame(
      m,
      cx,
      wickBot + wickH * 0.65,
      cz,
      0.115 + radius * 0.55,
      0.022 + radius * 0.14,
      tagPrefix,
    );
  }
}

/** Adds an ornate flanged bronze candle bobeche / drip cup at (cx, yCup, cz). */
function addBronzeCup(
  m: Model,
  cx: number,
  yCup: number,
  cz: number,
  cupRadius: number,
  tag: string,
): void {
  m.revolve({
    points: [
      [0, yCup - 0.055],
      [cupRadius * 0.38, yCup - 0.055],
      [cupRadius * 0.52, yCup - 0.025],
      [cupRadius * 1.05, yCup - 0.005],
      [cupRadius, yCup + 0.015],
      [cupRadius * 0.68, yCup + 0.005],
      [0, yCup + 0.005],
    ],
    segments: 6,
    tag,
    label: tag,
    material: MATERIAL_SLOTS.agedBronze,
  });
  if (Math.abs(cx) > 1e-6 || Math.abs(cz) > 1e-6) {
    m.translate(sel.tag(tag), [cx, 0, cz]);
  }
}

/** Adds a stepped square Gothic stone pedestal base with recessed quatrefoil trim panels. */
function addGothicStonePedestal(
  m: Model,
  width: number,
  height: number,
  tagPrefix: string,
): void {
  const footH = height * 0.20;
  const capH = height * 0.16;
  const dadoH = height - footH - capH;

  m.box({
    size: [width, footH * 0.55, width],
    center: [0, footH * 0.275, 0],
    tag: `${tagPrefix}-foot-0`,
    label: `${tagPrefix}-foot-0`,
    material: MATERIAL_SLOTS.archStone,
  });
  m.box({
    size: [width * 0.88, footH * 0.45, width * 0.88],
    center: [0, footH * 0.775, 0],
    tag: `${tagPrefix}-foot-1`,
    label: `${tagPrefix}-foot-1`,
    material: MATERIAL_SLOTS.archStoneTrim,
  });
  m.box({
    size: [width * 0.76, dadoH, width * 0.76],
    center: [0, footH + dadoH * 0.5, 0],
    tag: `${tagPrefix}-dado`,
    label: `${tagPrefix}-dado`,
    material: MATERIAL_SLOTS.archStone,
  });
  // Recessed Gothic trim frame plates on all 4 vertical dado sides
  for (let s = 0; s < 4; s++) {
    const pTag = `${tagPrefix}-panel-${s}`;
    m.box({
      size: [width * 0.56, dadoH * 0.78, 0.035],
      center: [0, footH + dadoH * 0.5, width * 0.385],
      tag: pTag,
      label: pTag,
      material: MATERIAL_SLOTS.archStoneTrim,
    });
    m.rotate(sel.tag(pTag), 'y', s * 90, [0, 0, 0]);
  }
  m.box({
    size: [width * 0.90, capH * 0.48, width * 0.90],
    center: [0, footH + dadoH + capH * 0.24, 0],
    tag: `${tagPrefix}-cap-0`,
    label: `${tagPrefix}-cap-0`,
    material: MATERIAL_SLOTS.archStoneTrim,
  });
  m.box({
    size: [width * 0.98, capH * 0.52, width * 0.98],
    center: [0, footH + dadoH + capH * 0.74, 0],
    tag: `${tagPrefix}-cap-1`,
    label: `${tagPrefix}-cap-1`,
    material: MATERIAL_SLOTS.archStoneTrim,
  });
}

// ---------------------------------------------------------------------------
// 12 — Candelabra & Candle Kit (6 MeshAssets)
// ---------------------------------------------------------------------------

function buildCandelabraTall(scale: number): Result<MeshAsset, Error> {
  // Reference: far-left hero 9-branch tall standing candelabra in 12_candelabra_kit.png
  // Footprint within R <= 0.44 m; height ~2.68 m at scale=1.0 (candles around Y = 2.1..2.65 m)
  const m = model();
  const s = (v: number) => v * scale;

  // 1. Stepped square Gothic stone plinth base (Y in [0, 0.74 m])
  addGothicStonePedestal(m, s(0.64), s(0.74), 'ctall-ped');

  // 2. Turned aged-bronze baluster stem with ornate Gothic knops (Y in [0.74, 2.24 m])
  m.revolve({
    points: [
      [0, s(0.74)],
      [s(0.22), s(0.74)],
      [s(0.18), s(0.84)],
      [s(0.10), s(0.94)],
      [s(0.085), s(1.12)],
      [s(0.14), s(1.22)],
      [s(0.15), s(1.30)],
      [s(0.095), s(1.40)],
      [s(0.072), s(1.68)],
      [s(0.115), s(1.80)],
      [s(0.125), s(1.90)],
      [s(0.068), s(2.04)],
      [s(0.058), s(2.22)],
      [0, s(2.22)],
    ],
    segments: 10,
    tag: 'ctall-stem',
    label: 'ctall-stem',
    material: MATERIAL_SLOTS.agedBronze,
  });

  // 3. Central top candle cup + 8 curved S-scroll bronze branches arranged in a symmetrical Gothic fan
  // (1 tall center + 4 inner + 4 outer = 9 candles total, matching 12_candelabra_kit.png!)
  addBronzeCup(m, 0, s(2.24), 0, s(0.095), 'ctall-cup-center');
  addWaxCandle(m, 0, s(2.245), 0, s(0.042), s(0.32), 1201, 'ctall-c0', true, 2);

  const branches: readonly { readonly x: number; readonly z: number; readonly yCup: number; readonly ch: number; readonly cr: number }[] = [
    // 4 inner tier branches
    { x: -0.25, z: 0.0, yCup: 2.08, ch: 0.26, cr: 0.038 },
    { x: 0.25, z: 0.0, yCup: 2.08, ch: 0.25, cr: 0.038 },
    { x: -0.15, z: 0.14, yCup: 2.04, ch: 0.22, cr: 0.034 },
    { x: 0.15, z: -0.14, yCup: 2.04, ch: 0.23, cr: 0.034 },
    // 4 outer wide-sweeping S-scroll branches
    { x: -0.46, z: 0.04, yCup: 1.98, ch: 0.24, cr: 0.036 },
    { x: 0.46, z: -0.04, yCup: 1.98, ch: 0.25, cr: 0.036 },
    { x: -0.35, z: -0.13, yCup: 2.01, ch: 0.21, cr: 0.034 },
    { x: 0.35, z: 0.13, yCup: 2.01, ch: 0.22, cr: 0.034 },
  ];

  for (let i = 0; i < branches.length; i++) {
    const b = branches[i]!;
    const bx = s(b.x);
    const bz = s(b.z);
    const by = s(b.yCup);
    const stemAttachY = s(1.86);
    addLoftTube(
      m,
      [
        { pos: [0, stemAttachY, 0], rx: s(0.026), ry: s(0.026) },
        { pos: [bx * 0.38, stemAttachY - s(0.11), bz * 0.38], rx: s(0.022), ry: s(0.022) },
        { pos: [bx * 0.78, by - s(0.13), bz * 0.78], rx: s(0.019), ry: s(0.019) },
        { pos: [bx, by - s(0.045), bz], rx: s(0.018), ry: s(0.018) },
      ],
      5,
      `ctall-arm-${i}`,
      MATERIAL_SLOTS.agedBronze,
    );
    addBronzeCup(m, bx, by, bz, s(0.082), `ctall-cup-${i}`);
    addWaxCandle(m, bx, by + s(0.005), bz, s(b.cr), s(b.ch), 1210 + i * 17, `ctall-c-${i}`, true, 2);
  }

  return finishPropMesh(m, 'candelabra-tall', 1.0);
}

function buildCandelabraMid(scale: number): Result<MeshAsset, Error> {
  // Reference: 2nd piece from left in 12_candelabra_kit.png (5-branch medium Gothic candelabra)
  // Footprint within R <= 0.34 m; height ~1.92 m at scale=1.0
  const m = model();
  const s = (v: number) => v * scale;

  // 1. Slender Gothic tabernacle pedestal base (Y in [0, 0.54 m])
  addGothicStonePedestal(m, s(0.42), s(0.54), 'cmid-ped');

  // 4 mini bronze corner finials atop tabernacle base
  for (let c = 0; c < 4; c++) {
    const sx = c === 0 || c === 3 ? 1 : -1;
    const sz = c < 2 ? 1 : -1;
    m.cone({
      radius: s(0.032),
      height: s(0.12),
      radialSegments: 4,
      center: [sx * s(0.16), s(0.60), sz * s(0.16)],
      tag: `cmid-finial-${c}`,
      label: `cmid-finial-${c}`,
      material: MATERIAL_SLOTS.agedBronze,
    });
  }

  // 2. Turned bronze stem (Y in [0.54, 1.56 m])
  m.revolve({
    points: [
      [0, s(0.54)],
      [s(0.15), s(0.54)],
      [s(0.09), s(0.66)],
      [s(0.062), s(0.84)],
      [s(0.105), s(0.95)],
      [s(0.064), s(1.06)],
      [s(0.052), s(1.30)],
      [s(0.085), s(1.38)],
      [s(0.048), s(1.55)],
      [0, s(1.55)],
    ],
    segments: 10,
    tag: 'cmid-stem',
    label: 'cmid-stem',
    material: MATERIAL_SLOTS.agedBronze,
  });

  // 3. 5 symmetrical fanned branches (1 center + 2 inner + 2 outer)
  addBronzeCup(m, 0, s(1.56), 0, s(0.078), 'cmid-cup-center');
  addWaxCandle(m, 0, s(1.565), 0, s(0.034), s(0.24), 1301, 'cmid-c0');

  const arms: readonly { readonly x: number; readonly yCup: number; readonly ch: number }[] = [
    { x: -0.19, yCup: 1.44, ch: 0.21 },
    { x: 0.19, yCup: 1.44, ch: 0.20 },
    { x: -0.36, yCup: 1.38, ch: 0.19 },
    { x: 0.36, yCup: 1.38, ch: 0.20 },
  ];
  for (let i = 0; i < arms.length; i++) {
    const a = arms[i]!;
    const ax = s(a.x);
    const ay = s(a.yCup);
    addLoftTube(
      m,
      [
        { pos: [0, s(1.34), 0], rx: s(0.020), ry: s(0.020) },
        { pos: [ax * 0.45, s(1.25), 0], rx: s(0.017), ry: s(0.017) },
        { pos: [ax * 0.85, ay - s(0.09), 0], rx: s(0.015), ry: s(0.015) },
        { pos: [ax, ay - s(0.04), 0], rx: s(0.015), ry: s(0.015) },
      ],
      5,
      `cmid-arm-${i}`,
      MATERIAL_SLOTS.agedBronze,
    );
    addBronzeCup(m, ax, ay, 0, s(0.068), `cmid-cup-${i}`);
    addWaxCandle(m, ax, ay + s(0.005), 0, s(0.030), s(a.ch), 1310 + i * 19, `cmid-c-${i}`);
  }

  return finishPropMesh(m, 'candelabra-mid', 1.0);
}

function buildCandlePedestal(scale: number): Result<MeshAsset, Error> {
  // Reference: 3rd piece from left in 12_candelabra_kit.png (low Gothic stone altar pedestal with cascading melted wax)
  // Footprint within R <= 0.42 m (0.76 x 0.76 m); height ~1.28 m
  const m = model();
  const s = (v: number) => v * scale;
  const rand = mulberry32(0x43504544); // "CPED"
  const topY = s(0.84);

  // 1. Heavy stepped Gothic stone pedestal block
  addGothicStonePedestal(m, s(0.76), topY, 'cped-stone');

  // 2. Pooled melted wax sheet crowning the stone top + 10 hanging wax icicle cascades down the cornice!
  m.box({
    size: [s(0.66), s(0.032), s(0.66)],
    center: [0, topY + s(0.016), 0],
    tag: 'cped-wax-pool',
    label: 'cped-wax-pool',
    material: MATERIAL_SLOTS.candleWax,
  });

  const edgeHalf = s(0.36);
  for (let i = 0; i < 10; i++) {
    const side = i % 4;
    const along = ((i / 10) * 1.4 - 0.7) * edgeHalf;
    const ox = side === 0 ? edgeHalf : side === 1 ? -edgeHalf : along;
    const oz = side === 2 ? edgeHalf : side === 3 ? -edgeHalf : along;
    const len = s(0.10 + rand() * 0.22);
    const rw = s(0.022 + rand() * 0.018);
    addLoftTube(
      m,
      [
        { pos: [ox * 0.96, topY + s(0.02), oz * 0.96], rx: rw * 1.3, ry: rw },
        { pos: [ox * 1.03, topY - len * 0.38, oz * 1.03], rx: rw * 0.85, ry: rw * 0.8 },
        { pos: [ox * 1.04, topY - len * 0.86, oz * 1.04], rx: rw * 1.05, ry: rw * 0.95 },
        { pos: [ox * 1.03, topY - len, oz * 1.03], rx: rw * 0.3, ry: rw * 0.3 },
      ],
      4,
      `cped-cascade-${i}`,
      MATERIAL_SLOTS.candleWax,
    );
  }

  // 3. Cluster of 7 staggered thick wax pillar candles
  const candles: readonly { readonly x: number; readonly z: number; readonly r: number; readonly h: number }[] = [
    { x: 0.0, z: 0.0, r: 0.056, h: 0.34 },
    { x: -0.14, z: 0.06, r: 0.046, h: 0.25 },
    { x: 0.14, z: -0.05, r: 0.048, h: 0.27 },
    { x: -0.06, z: -0.15, r: 0.042, h: 0.20 },
    { x: 0.08, z: 0.14, r: 0.044, h: 0.22 },
    { x: -0.22, z: -0.10, r: 0.036, h: 0.14 },
    { x: 0.22, z: 0.09, r: 0.036, h: 0.15 },
  ];
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i]!;
    addWaxCandle(
      m,
      s(c.x),
      topY + s(0.025),
      s(c.z),
      s(c.r),
      s(c.h),
      1400 + i * 23,
      `cped-c-${i}`,
    );
  }

  return finishPropMesh(m, 'candle-pedestal', 1.0);
}

function buildCandleSingle(scale: number): Result<MeshAsset, Error> {
  // Reference: 4th piece from left in 12_candelabra_kit.png (tall single Gothic candlestick)
  const m = model();
  const s = (v: number) => v * scale;

  // Turned octagonal bronze candlestick stand (Y in [0, 0.74 m])
  m.revolve({
    points: [
      [0, 0],
      [s(0.155), 0],
      [s(0.15), s(0.045)],
      [s(0.115), s(0.095)],
      [s(0.062), s(0.16)],
      [s(0.042), s(0.28)],
      [s(0.082), s(0.36)],
      [s(0.044), s(0.45)],
      [s(0.038), s(0.64)],
      [s(0.068), s(0.69)],
      [s(0.105), s(0.73)],
      [s(0.095), s(0.75)],
      [s(0.062), s(0.74)],
      [0, s(0.74)],
    ],
    segments: 10,
    tag: 'csingle-stand',
    label: 'csingle-stand',
    material: MATERIAL_SLOTS.agedBronze,
  });

  addWaxCandle(m, 0, s(0.74), 0, s(0.045), s(0.24), 1501, 'csingle-c0');

  return finishPropMesh(m, 'candle-single', 0.8);
}

function buildCandleCluster(scale: number): Result<MeshAsset, Error> {
  // Reference: far-right piece in 12_candelabra_kit.png (shallow bronze dish with 5 staggered candles)
  const m = model();
  const s = (v: number) => v * scale;

  // Shallow spun aged-bronze saucer tray (Y in [0, 0.038 m], radius 0.22 m)
  m.revolve({
    points: [
      [0, 0],
      [s(0.18), 0],
      [s(0.225), s(0.026)],
      [s(0.215), s(0.038)],
      [s(0.175), s(0.018)],
      [0, s(0.018)],
    ],
    segments: 12,
    tag: 'ccluster-dish',
    label: 'ccluster-dish',
    material: MATERIAL_SLOTS.agedBronze,
  });

  // Pooled wax base inside saucer
  m.cylinder({
    radiusTop: s(0.165),
    radiusBottom: s(0.172),
    height: s(0.018),
    radialSegments: 10,
    center: [0, s(0.024), 0],
    tag: 'ccluster-wax-pool',
    label: 'ccluster-wax-pool',
    material: MATERIAL_SLOTS.candleWax,
  });

  const pillars: readonly { readonly x: number; readonly z: number; readonly r: number; readonly h: number }[] = [
    { x: 0.0, z: 0.0, r: 0.044, h: 0.34 },
    { x: -0.095, z: 0.035, r: 0.038, h: 0.22 },
    { x: 0.092, z: -0.028, r: 0.038, h: 0.24 },
    { x: -0.032, z: -0.088, r: 0.034, h: 0.16 },
    { x: 0.048, z: 0.078, r: 0.032, h: 0.12 },
  ];
  for (let i = 0; i < pillars.length; i++) {
    const p = pillars[i]!;
    addWaxCandle(m, s(p.x), s(0.03), s(p.z), s(p.r), s(p.h), 1600 + i * 29, `ccluster-c-${i}`);
  }

  return finishPropMesh(m, 'candle-cluster', 0.6);
}

function buildCandleFlameQuad(): Result<MeshAsset, Error> {
  // Standalone crossed emissive flame quads centered at origin (base at Y = 0, tip at Y = 0.14 m)
  const m = model();
  addCrossedFlame(m, 0, 0, 0, 0.14, 0.030, 'standalone');
  return finishPropMesh(m, 'candle-flame-quad', 0.16);
}

// ---------------------------------------------------------------------------
// Secondary Sanctuary Props (3 MeshAssets: banner-tattered, pew-broken, floor-rubble-pile)
// ---------------------------------------------------------------------------

function buildBannerTattered(): Result<MeshAsset, Error> {
  // Reference: 01_master_scene.png, 04_isometric_cutaway.png, 11_entrance_door.png
  // Placed at BANNER_PLACEMENTS: pos = [+/-8.55, 9.4, bay.zCenter], yaw = +/-90 deg (+Z inward).
  // Mounting rod lies at Y = 0; tattered crimson banner hangs DOWNWARD from Y = 0 to Y = -4.60 m!
  const m = model();
  const clothW = 1.32;
  const rodW = 1.66;

  // 1. Forged dark-iron mounting crossbar rod + wall brackets + aged-bronze spearhead finials
  m.cylinder({
    radiusTop: 0.028,
    radiusBottom: 0.028,
    height: rodW,
    radialSegments: 8,
    center: [0, 0, 0],
    tag: 'banner-rod',
    label: 'banner-rod',
    material: MATERIAL_SLOTS.darkIron,
  });
  m.rotate(sel.tag('banner-rod'), 'z', 90, [0, 0, 0]);

  for (const [idx, sx] of [-1, 1].entries()) {
    // Spearhead bronze finial tips
    const fTag = `banner-finial-${idx}`;
    m.cone({
      radius: 0.058,
      height: 0.18,
      radialSegments: 6,
      center: [sx * (rodW * 0.5 + 0.08), 0, 0],
      tag: fTag,
      label: fTag,
      material: MATERIAL_SLOTS.agedBronze,
    });
    m.rotate(sel.tag(fTag), 'z', sx > 0 ? -90 : 90, [sx * (rodW * 0.5 + 0.08), 0, 0]);

    // Rear wall mounting bracket arm
    m.box({
      size: [0.055, 0.065, 0.24],
      center: [sx * 0.58, 0, -0.12],
      tag: `banner-bracket-${idx}`,
      label: `banner-bracket-${idx}`,
      material: MATERIAL_SLOTS.darkIron,
    });
  }

  // 4 hanging bronze rings looping the cloth top hem onto the rod
  for (let r = 0; r < 4; r++) {
    const rx = -clothW * 0.42 + (r / 3) * (clothW * 0.84);
    m.torus({
      radius: 0.044,
      tube: 0.011,
      radialSegments: 5,
      tubularSegments: 10,
      center: [rx, -0.025, 0],
      tag: `banner-ring-${r}`,
      label: `banner-ring-${r}`,
      material: MATERIAL_SLOTS.agedBronze,
    });
    m.rotate(sel.tag(`banner-ring-${r}`), 'y', 90, [rx, -0.025, 0]);
  }

  // 2. Tattered hanging crimson cloth silhouette (closed thin sheet 1.6 cm thick so visible on both sides)
  // Built as a multi-tongue torn Gothic pennant silhouette with gentle Z drape wave!
  const halfW = clothW * 0.5; // 0.66 m
  const tornOutline: Vec2[] = [
    [-halfW, -0.06],
    [halfW, -0.06],
    [halfW, -2.55],
    [halfW - 0.09, -2.85], // right side tear notch
    [halfW - 0.02, -3.52],
    [0.44, -4.42], // far right torn tail
    [0.28, -3.62],
    [0.14, -4.58], // long center-right torn tail
    [-0.02, -3.88],
    [-0.18, -4.34], // center-left torn tail
    [-0.36, -3.48],
    [-0.54, -4.18], // far left torn tail
    [-halfW, -3.25],
    [-halfW + 0.07, -2.65], // left side notch
    [-halfW, -2.25],
  ];

  // Extrude cloth sheet along Z in [-0.008, +0.008]
  m.extrudePolygon({
    points: tornOutline,
    depth: 0.016,
    tag: 'banner-cloth',
    label: 'banner-cloth',
    material: MATERIAL_SLOTS.crimsonBanner,
  });
  m.translate(sel.tag('banner-cloth'), [0, 0, -0.008]);

  // Subtle metallic bronze top hem trim bar
  m.box({
    size: [clothW + 0.02, 0.055, 0.028],
    center: [0, -0.085, 0],
    tag: 'banner-hem',
    label: 'banner-hem',
    material: MATERIAL_SLOTS.agedBronze,
  });

  return finishPropMesh(m, 'banner-tattered', 1.5, () => {
    m.uv.project({ mode: 'box', scale: 1.5 });
    // Map cloth faces cleanly into normalized [0, 1] x [0, 1] UV space so star emblem & tears align!
    const clothSel = sel.tag('banner-cloth');
    m.translate(clothSel, [halfW, 4.6, 0]);
    m.scale(clothSel, [1 / clothW, 1 / 4.6, 1], [0, 0, 0]);
    m.uv.project({ mode: 'planar', axis: 'z', scale: 1.0, faces: clothSel });
    m.scale(clothSel, [clothW, 4.6, 1], [0, 0, 0]);
    m.translate(clothSel, [-halfW, -4.6, 0]);
  });
}

function buildPewBroken(): Result<MeshAsset, Error> {
  // Reference: 01_master_scene.png (foreground weathered broken Gothic wooden pews)
  // Footprint strictly within R <= 0.88 m: width 1.62 m (X in [-0.81, +0.81]), depth 0.64 m (Z in [-0.32, +0.32]).
  // Origin at (0, 0, 0) bottom center.
  const m = model();

  // 1. Intact carved Gothic left end-standard (X = -0.74, Y in [0, 1.12])
  const leftEndPoly: Vec2[] = [
    [-0.30, 0.0],
    [0.30, 0.0],
    [0.28, 0.48],
    [0.14, 0.54],
    [0.12, 0.92],
    [0.0, 1.12], // Gothic finial point
    [-0.12, 0.92],
    [-0.26, 0.90],
    [-0.28, 0.48],
  ];
  m.extrudePolygon({
    points: leftEndPoly,
    depth: 0.09,
    tag: 'pew-end-left',
    label: 'pew-end-left',
    material: MATERIAL_SLOTS.carvedWood,
  });
  m.rotate(sel.tag('pew-end-left'), 'y', 90, [0, 0, 0]);
  m.translate(sel.tag('pew-end-left'), [-0.79, 0, 0]);

  // 2. Broken / splintered right end-standard (snapped jaggedly around Y = 0.56 m!)
  const rightBrokenPoly: Vec2[] = [
    [-0.28, 0.0],
    [0.28, 0.0],
    [0.24, 0.44],
    [0.08, 0.56],
    [-0.06, 0.46],
    [-0.18, 0.62],
    [-0.26, 0.50],
  ];
  m.extrudePolygon({
    points: rightBrokenPoly,
    depth: 0.09,
    tag: 'pew-end-right',
    label: 'pew-end-right',
    material: MATERIAL_SLOTS.carvedWood,
  });
  m.rotate(sel.tag('pew-end-right'), 'y', 90, [0, 0, 0]);
  m.translate(sel.tag('pew-end-right'), [0.70, 0, 0]);

  // 3. Heavy oak bench seat (slightly sagging toward the broken right side)
  m.box({
    size: [1.52, 0.065, 0.44],
    center: [-0.02, 0.45, 0.04],
    tag: 'pew-seat',
    label: 'pew-seat',
    material: MATERIAL_SLOTS.carvedWood,
  });
  m.rotate(sel.tag('pew-seat'), 'z', -2.5, [-0.74, 0.45, 0.04]);

  // Lower stretcher rail & kneeler bar
  m.box({
    size: [1.46, 0.075, 0.06],
    center: [0, 0.16, -0.02],
    tag: 'pew-stretcher',
    label: 'pew-stretcher',
    material: MATERIAL_SLOTS.carvedWood,
  });

  // 4. Partially shattered Gothic wooden backrest (intact left half, broken off raggedly on right)
  const backPoly: Vec2[] = [
    [-0.74, 0.48],
    [0.32, 0.48],
    [0.18, 0.72],
    [0.04, 0.64],
    [-0.12, 0.90],
    [-0.74, 0.92],
  ];
  m.extrudePolygon({
    points: backPoly,
    depth: 0.055,
    tag: 'pew-backrest',
    label: 'pew-backrest',
    material: MATERIAL_SLOTS.carvedWood,
  });
  m.translate(sel.tag('pew-backrest'), [0, 0, -0.22]);

  // Left top cap rail & vertical decorative stiles
  m.box({
    size: [0.68, 0.065, 0.085],
    center: [-0.42, 0.94, -0.20],
    tag: 'pew-top-rail',
    label: 'pew-top-rail',
    material: MATERIAL_SLOTS.carvedWood,
  });
  for (const [idx, sx] of [-0.52, -0.26].entries()) {
    m.box({
      size: [0.065, 0.44, 0.072],
      center: [sx, 0.70, -0.19],
      tag: `pew-stile-${idx}`,
      label: `pew-stile-${idx}`,
      material: MATERIAL_SLOTS.carvedWood,
    });
  }

  // 5. Snapped fallen backrest timber leaning diagonally off the broken right side down to the floor (Y = 0)
  m.box({
    size: [0.80, 0.15, 0.055],
    center: [0.36, 0.28, 0.18],
    tag: 'pew-broken-plank-0',
    label: 'pew-broken-plank-0',
    material: MATERIAL_SLOTS.carvedWood,
  });
  m.rotate(sel.tag('pew-broken-plank-0'), 'z', -28, [0.36, 0.28, 0.18]);
  m.rotate(sel.tag('pew-broken-plank-0'), 'y', 18, [0.36, 0.28, 0.18]);

  // Smaller splintered wooden shard resting on floor beside broken leg
  m.box({
    size: [0.46, 0.055, 0.11],
    center: [0.48, 0.03, -0.18],
    tag: 'pew-broken-plank-1',
    label: 'pew-broken-plank-1',
    material: MATERIAL_SLOTS.carvedWood,
  });
  m.rotate(sel.tag('pew-broken-plank-1'), 'y', -32, [0.48, 0.03, -0.18]);

  // 6. Forged dark-iron corner strap brackets
  for (const [idx, px] of [-0.73, 0.69].entries()) {
    m.box({
      size: [0.14, 0.06, 0.09],
      center: [px, 0.44, -0.19],
      tag: `pew-iron-${idx}`,
      label: `pew-iron-${idx}`,
      material: MATERIAL_SLOTS.darkIron,
    });
  }

  return finishPropMesh(m, 'pew-broken', 1.2);
}

/** Builds a faceted angular stone chunk via deterministic multi-tier loft. */
function addStoneChunk(
  m: Model,
  cx: number,
  cz: number,
  rx: number,
  rz: number,
  height: number,
  sides: number,
  rand: () => number,
  tag: string,
  material: string,
): void {
  const phase = rand() * Math.PI * 2;
  const radii: number[] = [];
  for (let s = 0; s < sides; s++) {
    radii.push(0.68 + rand() * 0.48);
  }
  const leanX = (rand() - 0.5) * rx * 0.28;
  const leanZ = (rand() - 0.5) * rz * 0.28;
  const tiers: readonly { readonly y: number; readonly sc: number }[] = [
    { y: 0.0, sc: 1.0 },
    { y: height * 0.45, sc: 0.92 },
    { y: height * 0.85, sc: 0.64 },
    { y: height, sc: 0.28 },
  ];
  const profiles: Vec3[][] = tiers.map((tier) => {
    const t = Math.max(0, tier.y / height);
    const ring: Vec3[] = [];
    for (let s = 0; s < sides; s++) {
      const a = phase + (s / sides) * Math.PI * 2;
      const rf = radii[s]! * tier.sc;
      ring.push([
        cx + leanX * t + Math.cos(a) * rx * rf,
        tier.y,
        cz + leanZ * t + Math.sin(a) * rz * rf,
      ]);
    }
    return ring;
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

function buildFloorRubblePile(seed: number): Result<MeshAsset, Error> {
  // Deterministic weathered Gothic stone rubble cluster (footprint R <= 0.65 m, height <= 0.42 m)
  const m = model();
  const rand = mulberry32(seed);

  // 1. Primary broken carved Gothic molding stone block (tilted on floor)
  m.box({
    size: [0.46, 0.24, 0.30],
    center: [-0.08, 0.16, 0.04],
    tag: 'rubble-carved-block',
    label: 'rubble-carved-block',
    material: MATERIAL_SLOTS.archStoneTrim,
  });
  m.rotate(sel.tag('rubble-carved-block'), 'y', 26, [-0.08, 0.16, 0.04]);
  m.rotate(sel.tag('rubble-carved-block'), 'z', -11, [-0.08, 0.16, 0.04]);

  // 2. Broken rib fragment resting diagonally against the main stone block
  m.box({
    size: [0.38, 0.14, 0.16],
    center: [0.16, 0.12, -0.10],
    tag: 'rubble-rib-frag',
    label: 'rubble-rib-frag',
    material: MATERIAL_SLOTS.archStoneTrim,
  });
  m.rotate(sel.tag('rubble-rib-frag'), 'y', -42, [0.16, 0.12, -0.10]);
  m.rotate(sel.tag('rubble-rib-frag'), 'x', 16, [0.16, 0.12, -0.10]);

  // 3. 10 deterministic angular fractured stone chunks & flat paving shards
  const specs: readonly { readonly x: number; readonly z: number; readonly rx: number; readonly rz: number; readonly h: number; readonly sides: number }[] = [
    { x: 0.02, z: -0.02, rx: 0.24, rz: 0.20, h: 0.36, sides: 6 },
    { x: -0.26, z: -0.16, rx: 0.19, rz: 0.17, h: 0.24, sides: 5 },
    { x: 0.24, z: 0.16, rx: 0.18, rz: 0.16, h: 0.22, sides: 5 },
    { x: -0.18, z: 0.28, rx: 0.16, rz: 0.14, h: 0.16, sides: 5 },
    { x: 0.32, z: -0.22, rx: 0.15, rz: 0.14, h: 0.15, sides: 5 },
    { x: -0.42, z: 0.06, rx: 0.14, rz: 0.12, h: 0.12, sides: 5 },
    { x: 0.44, z: 0.02, rx: 0.13, rz: 0.11, h: 0.11, sides: 4 },
    { x: 0.04, z: 0.38, rx: 0.15, rz: 0.12, h: 0.10, sides: 5 },
    { x: -0.08, z: -0.36, rx: 0.16, rz: 0.12, h: 0.13, sides: 5 },
    { x: -0.34, z: -0.34, rx: 0.11, rz: 0.10, h: 0.09, sides: 4 },
  ];

  for (let i = 0; i < specs.length; i++) {
    const sp = specs[i]!;
    addStoneChunk(
      m,
      sp.x,
      sp.z,
      sp.rx,
      sp.rz,
      sp.h,
      sp.sides,
      rand,
      `rubble-chunk-${i}`,
      i % 3 === 0 ? MATERIAL_SLOTS.archStoneTrim : MATERIAL_SLOTS.archStone,
    );
  }

  return finishPropMesh(m, 'floor-rubble-pile', 1.2);
}

// ---------------------------------------------------------------------------
// Pack Export (PACKAGE_IDS.meshProps)
// ---------------------------------------------------------------------------

export default definePack({
  schemaVersion: '2.0.0',
  packageId: PACKAGE_IDS.meshProps,
  name: 'Astral Clocktower / Candelabra, Candles & Sanctuary Prop Meshes',
  parameters: [
    {
      name: 'candelabraScale',
      type: 'f32',
      default: 1.0,
      minimum: 0.75,
      maximum: 1.35,
    },
    {
      name: 'rubbleSeed',
      type: 'i32',
      default: 0x52554242,
      minimum: 1,
      maximum: 0x7fffffff,
    },
  ],
  build: ({ values }) => {
    const candelabraTall = buildCandelabraTall(values.candelabraScale);
    if (!candelabraTall.ok) return err(candelabraTall.error);

    const candelabraMid = buildCandelabraMid(values.candelabraScale);
    if (!candelabraMid.ok) return err(candelabraMid.error);

    const candlePedestal = buildCandlePedestal(values.candelabraScale);
    if (!candlePedestal.ok) return err(candlePedestal.error);

    const candleSingle = buildCandleSingle(values.candelabraScale);
    if (!candleSingle.ok) return err(candleSingle.error);

    const candleCluster = buildCandleCluster(values.candelabraScale);
    if (!candleCluster.ok) return err(candleCluster.error);

    const candleFlameQuad = buildCandleFlameQuad();
    if (!candleFlameQuad.ok) return err(candleFlameQuad.error);

    const bannerTattered = buildBannerTattered();
    if (!bannerTattered.ok) return err(bannerTattered.error);

    const pewBroken = buildPewBroken();
    if (!pewBroken.ok) return err(pewBroken.error);

    const floorRubblePile = buildFloorRubblePile(values.rubbleSeed);
    if (!floorRubblePile.ok) return err(floorRubblePile.error);

    return ok({
      'mesh/candelabra-tall': candelabraTall.value,
      'mesh/candelabra-mid': candelabraMid.value,
      'mesh/candle-pedestal': candlePedestal.value,
      'mesh/candle-single': candleSingle.value,
      'mesh/candle-cluster': candleCluster.value,
      'mesh/candle-flame-quad': candleFlameQuad.value,
      'mesh/banner-tattered': bannerTattered.value,
      'mesh/pew-broken': pewBroken.value,
      'mesh/floor-rubble-pile': floorRubblePile.value,
    });
  },
});
