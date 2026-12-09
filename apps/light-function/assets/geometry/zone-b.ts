import type { MeshAsset } from '@forgeax/engine/types';
import { MATERIAL_REFS, MESH_KEYS } from '../shared/asset-refs.ts';
import { ZONE_B } from '../shared/scene-layout.ts';
import { GeometryBuilder, unwrapMesh, type Vec2, type Vec3 } from './procedural-builders.ts';

function buildPavilionStructure(): MeshAsset {
  const g = new GeometryBuilder();
  const { plinthWidth, plinthDepth, plinthTopY, columnSpanX, columnSpanZ, roofBaseY, roofTopY } = ZONE_B;
  const pw = plinthWidth * 0.5; // 2.9
  const pd = plinthDepth * 0.5; // 2.2 (world Z in [4.05, 8.45], cleanly clear of rocks/shrubs at Z=3.62)

  // Two-step stone pavilion plinth resting flush on courtyard ground y = 0.0 (negY skipped)
  g.addTopBeveledBox(-pw, 0.0, -pd, pw, 0.08, pd, 0.015, {
    uvScale: 0.7,
    skipFaces: { negY: true },
  });
  g.addTopBeveledBox(-pw + 0.14, 0.08, -pd + 0.10, pw - 0.14, plinthTopY, pd - 0.10, 0.015, {
    uvScale: 0.7,
    skipFaces: { negY: true },
  });

  // 4 chamfered courtyard columns at (+/-columnSpanX/2, +/-columnSpanZ/2)
  // Capitals terminate cleanly at beamY0 = roofBaseY - 0.16 (3.04m) so ZERO overlap with ring beams!
  const cxOff = columnSpanX * 0.5; // 2.2
  const czOff = columnSpanZ * 0.5; // 1.7
  const beamY0 = roofBaseY - 0.16; // 3.04
  const beamY1 = roofBaseY + 0.04; // 3.24
  for (const sx of [-1, 1] as const) {
    for (const sz of [-1, 1] as const) {
      const cx = sx * cxOff;
      const cz = sz * czOff;
      // Stepped column base
      g.addChamferedColumn(cx, cz, plinthTopY, plinthTopY + 0.16, 0.30, 0.30, 0.045, 0.8, true, false);
      // Chamfered shaft
      g.addChamferedColumn(cx, cz, plinthTopY + 0.16, beamY0 - 0.14, 0.22, 0.22, 0.04, 0.8, false, false);
      // Stepped capital meeting ring beam underside cleanly at beamY0
      g.addChamferedColumn(cx, cz, beamY0 - 0.14, beamY0, 0.32, 0.32, 0.045, 0.8, false, true);
    }
  }

  // Perimeter ring beam connecting all 4 columns (y in [3.04, 3.24], strictly non-overlapping corners)
  const beamW = 0.24;
  const beamHalfW = beamW * 0.5; // 0.12
  g.addBoxBounds(-cxOff - beamHalfW, beamY0, -czOff - beamHalfW, cxOff + beamHalfW, beamY1, -czOff + beamHalfW, {
    uvScale: 0.7,
    skipFaces: { posY: true },
  });
  g.addBoxBounds(-cxOff - beamHalfW, beamY0, czOff - beamHalfW, cxOff + beamHalfW, beamY1, czOff + beamHalfW, {
    uvScale: 0.7,
    skipFaces: { posY: true },
  });
  g.addBoxBounds(-cxOff - beamHalfW, beamY0, -czOff + beamHalfW, -cxOff + beamHalfW, beamY1, czOff - beamHalfW, {
    uvScale: 0.7,
    skipFaces: { posY: true, negZ: true, posZ: true },
  });
  g.addBoxBounds(cxOff - beamHalfW, beamY0, -czOff + beamHalfW, cxOff + beamHalfW, beamY1, czOff - beamHalfW, {
    uvScale: 0.7,
    skipFaces: { posY: true, negZ: true, posZ: true },
  });

  // Modern stepped courtyard hipped roof overhang (eave 5.64m x 4.52m -> hipped crown at roofTopY = 3.90m)
  const eaveX = 2.82;
  const eaveZ = 2.26;
  const eaveTopY = roofBaseY + 0.24; // 3.44
  g.addTopBeveledBox(-eaveX, beamY1, -eaveZ, eaveX, eaveTopY, eaveZ, 0.04, { uvScale: 0.6 });

  // Upper sloped hipped roof prism (4 sloped faces meeting ridge bar)
  const ridgeX = 1.15;
  const ridgeZ = 0.55;
  const r0: Vec3 = [-eaveX + 0.14, eaveTopY, -eaveZ + 0.14];
  const r1: Vec3 = [eaveX - 0.14, eaveTopY, -eaveZ + 0.14];
  const r2: Vec3 = [eaveX - 0.14, eaveTopY, eaveZ - 0.14];
  const r3: Vec3 = [-eaveX + 0.14, eaveTopY, eaveZ - 0.14];
  const t0: Vec3 = [-ridgeX, roofTopY, -ridgeZ];
  const t1: Vec3 = [ridgeX, roofTopY, -ridgeZ];
  const t2: Vec3 = [ridgeX, roofTopY, ridgeZ];
  const t3: Vec3 = [-ridgeX, roofTopY, ridgeZ];

  const slopeN = (dx: number, dy: number, dz: number): Vec3 => {
    const l = Math.hypot(dx, dy, dz) || 1;
    return [dx / l, dy / l, dz / l];
  };
  g.addFlatQuad(r1, r0, t0, t1, slopeN(0, 1.5, -0.55), [0, 0], [4, 0], [3, 1.5], [1, 1.5]);
  g.addFlatQuad(r3, r2, t2, t3, slopeN(0, 1.5, 0.55), [0, 0], [4, 0], [3, 1.5], [1, 1.5]);
  g.addFlatQuad(r2, r1, t1, t2, slopeN(0.55, 1.5, 0), [0, 0], [3, 0], [2.2, 1.5], [0.8, 1.5]);
  g.addFlatQuad(r0, r3, t3, t0, slopeN(-0.55, 1.5, 0), [0, 0], [3, 0], [2.2, 1.5], [0.8, 1.5]);
  g.addFlatQuad(t0, t3, t2, t1, [0, 1, 0], [0, 0], [0, 1], [2, 1], [2, 0]);

  // Central lantern suspension rod dropping cleanly from roof soffit (y = 3.24) down to lantern top collar
  const lanternCollarTopY = ZONE_B.lanternPos[1] + 0.46;
  g.addCylinderY(0, 0, beamY1 - 0.08, beamY1, 0.14, 0.18, 16, { capTop: false });
  g.addCylinderY(0, 0, lanternCollarTopY, beamY1 - 0.08, 0.022, 0.022, 12, { capTop: false });

  return unwrapMesh(
    g.build(MATERIAL_REFS.graniteStone, MESH_KEYS.pavilionStructure),
    MESH_KEYS.pavilionStructure,
  );
}

function buildLanternFrame(): MeshAsset {
  const g = new GeometryBuilder();
  // Local origin at lantern center [0, 0, 0] (matches L_B1 light center at ZONE_B.lanternPos).
  const radius = 0.30;
  const halfH = 0.32;
  const sides = 8;

  // Upper & lower octagonal crown rings (open center for 360-deg light projection)
  g.addMachinedRing(0, halfH, 0, radius, 0.04, 0.045, 0.008, 'xz', sides);
  g.addMachinedRing(0, -halfH, 0, radius, 0.04, 0.045, 0.008, 'xz', sides);
  // Subtle mid-latitude filigree rings cleanly outside vertical struts
  g.addMachinedRing(0, 0.12, 0, radius + 0.022, 0.016, 0.016, 0.003, 'xz', sides);
  g.addMachinedRing(0, -0.12, 0, radius + 0.022, 0.016, 0.016, 0.003, 'xz', sides);

  // 8 slender vertical corner struts + diagonal upper canopy ribs + bottom finial ribs
  for (let i = 0; i < sides; i++) {
    const theta = (i / sides) * Math.PI * 2;
    const x = Math.cos(theta) * radius;
    const z = Math.sin(theta) * radius;
    g.addStrut([x, -halfH + 0.022, z], [x, halfH - 0.022, z], 0.011, 0.011, 6);
    g.addStrut([x, halfH + 0.022, z], [x * 0.24, halfH + 0.10, z * 0.24], 0.010, 0.009, 6);
    g.addStrut([x, -halfH - 0.022, z], [x * 0.22, -halfH - 0.09, z * 0.22], 0.009, 0.008, 6);
  }

  // Top suspension collar & bottom ornamental finial
  g.addCylinderY(0, 0, halfH + 0.095, halfH + 0.16, 0.07, 0.04, 12);
  g.addCylinderY(0, 0, -halfH - 0.18, -halfH - 0.085, 0.005, 0.055, 12);

  return unwrapMesh(g.build(MATERIAL_REFS.bronzePlanter, MESH_KEYS.lanternFrame), MESH_KEYS.lanternFrame);
}

function buildTwistedColumn(): MeshAsset {
  const g = new GeometryBuilder();
  // Local origin at bottom center [0, 0, 0] (rests on Zone B plinth at Y=0.16).
  g.addCylinderY(0, 0, 0, 0.10, 0.25, 0.22, 24, { capBottom: false });

  // Helically twisted 6-sided fluted metallic prism column (y in [0.10, 1.96])
  const y0 = 0.10;
  const y1 = 1.96;
  const rows = 36;
  const sides = 6;
  const twistTotal = (Math.PI * 4) / 3; // 240 deg smooth twist

  for (let row = 0; row < rows; row++) {
    const f0 = row / rows;
    const f1 = (row + 1) / rows;
    const ya = y0 + (y1 - y0) * f0;
    const yb = y0 + (y1 - y0) * f1;
    const ra = 0.185 - 0.03 * Math.sin(f0 * Math.PI);
    const rb = 0.185 - 0.03 * Math.sin(f1 * Math.PI);
    const twistA = f0 * twistTotal;
    const twistB = f1 * twistTotal;

    for (let s = 0; s < sides; s++) {
      const a0 = (s / sides) * Math.PI * 2;
      const a1 = ((s + 1) / sides) * Math.PI * 2;
      const p0: Vec3 = [ra * Math.cos(a0 + twistA), ya, ra * Math.sin(a0 + twistA)];
      const p1: Vec3 = [ra * Math.cos(a1 + twistA), ya, ra * Math.sin(a1 + twistA)];
      const p2: Vec3 = [rb * Math.cos(a1 + twistB), yb, rb * Math.sin(a1 + twistB)];
      const p3: Vec3 = [rb * Math.cos(a0 + twistB), yb, rb * Math.sin(a0 + twistB)];

      const midAngle = (a0 + a1) * 0.5 + (twistA + twistB) * 0.5;
      const outHint: Vec3 = [Math.cos(midAngle), 0, Math.sin(midAngle)];
      const u0 = s / sides;
      const u1 = (s + 1) / sides;
      g.addFlatTriangle(p0, p3, p2, [u0, f0 * 3], [u0, f1 * 3], [u1, f1 * 3], outHint);
      g.addFlatTriangle(p0, p2, p1, [u0, f0 * 3], [u1, f1 * 3], [u1, f0 * 3], outHint);
    }
  }

  // Crown beveled cap sitting cleanly at y = y1
  g.addCylinderY(0, 0, y1, y1 + 0.07, 0.19, 0.15, 6, { flat: true, capBottom: true });

  return unwrapMesh(g.build(MATERIAL_REFS.darkChrome, MESH_KEYS.twistedColumn), MESH_KEYS.twistedColumn);
}

function buildMarbleArch(): MeshAsset {
  const g = new GeometryBuilder();
  // Matte marble miniature classical/modernist arcade archway, local origin at bottom center.
  const depth = 0.34;
  const hd = depth * 0.5;
  const innerR = 0.38;
  const outerR = 0.62;
  const springY = 1.06;
  const impostY0 = springY - 0.06; // 1.00

  // Stepped marble base plinth (negY skipped on plinth surface)
  g.addTopBeveledBox(-0.70, 0, -hd - 0.05, 0.70, 0.12, hd + 0.05, 0.02, {
    uvScale: 0.9,
    skipFaces: { negY: true },
  });

  // Left & right piers terminating cleanly at impostY0 (ZERO overlap with impost moldings!)
  g.addBoxBounds(-outerR, 0.12, -hd, -innerR, impostY0, hd, {
    uvScale: 0.9,
    skipFaces: { negY: true, posY: true },
  });
  g.addBoxBounds(innerR, 0.12, -hd, outerR, impostY0, hd, {
    uvScale: 0.9,
    skipFaces: { negY: true, posY: true },
  });

  // Impost capital moldings cleanly bridging [impostY0, springY]
  g.addBoxBounds(-outerR - 0.03, impostY0, -hd - 0.025, -innerR + 0.02, springY, hd + 0.025, {
    uvScale: 0.9,
  });
  g.addBoxBounds(innerR - 0.02, impostY0, -hd - 0.025, outerR + 0.03, springY, hd + 0.025, {
    uvScale: 0.9,
  });

  // Semicircular voussoir arch ring (angle 0 -> PI in XY plane)
  const archSegs = 20;
  for (let i = 0; i < archSegs; i++) {
    const t0 = (i / archSegs) * Math.PI;
    const t1 = ((i + 1) / archSegs) * Math.PI;
    const c0 = Math.cos(t0);
    const s0 = Math.sin(t0);
    const c1 = Math.cos(t1);
    const s1 = Math.sin(t1);
    const tm = (t0 + t1) * 0.5;
    const cm = Math.cos(tm);
    const sm = Math.sin(tm);

    const i0F: Vec3 = [innerR * c0, springY + innerR * s0, hd];
    const o0F: Vec3 = [outerR * c0, springY + outerR * s0, hd];
    const o1F: Vec3 = [outerR * c1, springY + outerR * s1, hd];
    const i1F: Vec3 = [innerR * c1, springY + innerR * s1, hd];

    const i0B: Vec3 = [innerR * c0, springY + innerR * s0, -hd];
    const o0B: Vec3 = [outerR * c0, springY + outerR * s0, -hd];
    const o1B: Vec3 = [outerR * c1, springY + outerR * s1, -hd];
    const i1B: Vec3 = [innerR * c1, springY + innerR * s1, -hd];

    g.addFlatQuad(i0F, o0F, o1F, i1F, [0, 0, 1], [i0F[0], i0F[1]], [o0F[0], o0F[1]], [o1F[0], o1F[1]], [i1F[0], i1F[1]]);
    g.addFlatQuad(o0B, i0B, i1B, o1B, [0, 0, -1], [o0B[0], o0B[1]], [i0B[0], i0B[1]], [i1B[0], i1B[1]], [o1B[0], o1B[1]]);
    g.addFlatQuad(o0B, o0F, o1F, o1B, [cm, sm, 0], [0, t0], [depth, t0], [depth, t1], [0, t1]);
    g.addFlatQuad(i0F, i0B, i1B, i1F, [-cm, -sm, 0], [0, t0], [depth, t0], [depth, t1], [0, t1]);
  }

  // Horizontal crowning cornice entablature sitting cleanly atop arch apex (topY = 1.68)
  const topY = springY + outerR; // 1.68
  g.addTopBeveledBox(-outerR - 0.08, topY, -hd - 0.045, outerR + 0.08, topY + 0.12, hd + 0.045, 0.02, {
    uvScale: 0.9,
  });

  return unwrapMesh(g.build(MATERIAL_REFS.veinedMarble, MESH_KEYS.marbleArch), MESH_KEYS.marbleArch);
}

function buildGyroPedestal(): MeshAsset {
  const g = new GeometryBuilder();
  const profile: Vec2[] = [
    [0.34, 0.0],
    [0.34, 0.08],
    [0.30, 0.11],
    [0.24, 0.12],
    [0.17, 0.34],
    [0.16, 0.52],
    [0.23, 0.60],
    [0.26, 0.66],
    [0.23, 0.68],
    [0.0, 0.68],
  ];
  g.addLatheY(0, 0, profile, 32, 1.0);

  return unwrapMesh(g.build(MATERIAL_REFS.graniteStone, MESH_KEYS.gyroPedestal), MESH_KEYS.gyroPedestal);
}

function buildGyroOuterRing(): MeshAsset {
  const g = new GeometryBuilder();
  const r = ZONE_B.sculptures.gyroOuterRadius; // 0.56
  // Centered strictly at local [0, 0, 0] in XY plane for clean multi-axis animation.
  g.addMachinedRing(0, 0, 0, r, 0.052, 0.072, 0.010, 'xy', 52);

  // 4 mechanical gimbal bosses / pivot pins with >= 18mm axial clearance from ring faces (hz = 0.036)
  for (const sign of [-1, 1] as const) {
    g.addCylinderY(sign * r, 0, -0.025, 0.025, 0.042, 0.042, 16);
    g.addStrut([sign * (r - 0.026), 0, 0], [sign * (r - 0.115), 0, 0], 0.014, 0.014, 10);
    g.addCylinderZ(0, sign * r, -0.056, 0.056, 0.032, 0.032, 14);
  }

  return unwrapMesh(g.build(MATERIAL_REFS.gyroBrass, MESH_KEYS.gyroOuterRing), MESH_KEYS.gyroOuterRing);
}

function buildGyroInnerRing(): MeshAsset {
  const g = new GeometryBuilder();
  const r = ZONE_B.sculptures.gyroInnerRadius; // 0.39
  // Centered strictly at local [0, 0, 0] in YZ plane (orthogonal to outer ring at rest).
  g.addMachinedRing(0, 0, 0, r, 0.044, 0.060, 0.008, 'yz', 48);

  // Inner radial spindle mounts along +/-Y and pivot bosses along +/-Z (clear of core spindle!)
  for (const sign of [-1, 1] as const) {
    const ya = sign * (r - 0.11);
    const yb = sign * (r - 0.022);
    g.addCylinderY(0, 0, Math.min(ya, yb), Math.max(ya, yb), 0.013, 0.013, 10);
    const za = sign * (r - 0.046);
    const zb = sign * (r + 0.046);
    g.addCylinderZ(0, 0, Math.min(za, zb), Math.max(za, zb), 0.028, 0.028, 14);
  }

  return unwrapMesh(g.build(MATERIAL_REFS.gyroTitanium, MESH_KEYS.gyroInnerRing), MESH_KEYS.gyroInnerRing);
}

function buildGyroCoreHub(): MeshAsset {
  const g = new GeometryBuilder();
  const r = ZONE_B.sculptures.gyroCoreRadius; // 0.14
  g.addSphere(0, 0, 0, r, 28, 20);
  g.addMachinedRing(0, 0, 0, r * 1.24, 0.036, 0.032, 0.006, 'xz', 32);
  // Axial dual-ended gyro spindle stopping cleanly 2cm short of inner ring spindle mounts
  g.addCylinderY(0, 0, -r * 1.72, r * 1.72, 0.018, 0.018, 12);

  return unwrapMesh(g.build(MATERIAL_REFS.brushedGold, MESH_KEYS.gyroCoreHub), MESH_KEYS.gyroCoreHub);
}

function buildRockCluster(): MeshAsset {
  const g = new GeometryBuilder();
  // Cluster of 3 deterministic faceted garden boulders grounded at y = 0
  g.addFacetedBlob(-0.10, 0.22, -0.04, 0.38, 0.30, 0.32, 1.7, 0.24, 0.0);
  g.addFacetedBlob(0.28, 0.15, 0.14, 0.25, 0.20, 0.22, 4.3, 0.26, 0.0);
  g.addFacetedBlob(-0.24, 0.11, 0.24, 0.20, 0.15, 0.18, 7.1, 0.22, 0.0);

  return unwrapMesh(g.build(MATERIAL_REFS.rockStone, MESH_KEYS.rockCluster), MESH_KEYS.rockCluster);
}

function buildShrubCluster(): MeshAsset {
  const g = new GeometryBuilder();
  const branches: readonly (readonly [Vec3, Vec3, number, number])[] = [
    [[0, 0, 0], [0.02, 0.26, -0.02], 0.04, 0.024],
    [[0.01, 0.14, 0], [0.22, 0.34, 0.12], 0.026, 0.016],
    [[-0.01, 0.15, 0.01], [-0.24, 0.32, -0.08], 0.026, 0.016],
    [[0, 0.12, 0.02], [0.08, 0.28, -0.22], 0.024, 0.014],
    [[-0.02, 0.10, -0.01], [-0.14, 0.25, 0.20], 0.024, 0.014],
  ];
  for (const [p0, p1, r0, r1] of branches) {
    g.addStrut(p0, p1, r0, r1, 7);
  }

  g.addFacetedBlob(0.02, 0.44, -0.02, 0.28, 0.20, 0.26, 2.1, 0.22, 0.20);
  g.addFacetedBlob(0.24, 0.36, 0.13, 0.22, 0.16, 0.20, 5.4, 0.24, 0.14);
  g.addFacetedBlob(-0.25, 0.34, -0.09, 0.23, 0.16, 0.21, 8.2, 0.22, 0.14);
  g.addFacetedBlob(0.09, 0.30, -0.23, 0.19, 0.14, 0.18, 11.3, 0.24, 0.12);
  g.addFacetedBlob(-0.14, 0.27, 0.21, 0.18, 0.14, 0.18, 14.6, 0.22, 0.10);

  return unwrapMesh(g.build(MATERIAL_REFS.shrubFoliage, MESH_KEYS.shrubCluster), MESH_KEYS.shrubCluster);
}

export function buildZoneBMeshes(): Record<string, MeshAsset> {
  return {
    [MESH_KEYS.pavilionStructure]: buildPavilionStructure(),
    [MESH_KEYS.lanternFrame]: buildLanternFrame(),
    [MESH_KEYS.twistedColumn]: buildTwistedColumn(),
    [MESH_KEYS.marbleArch]: buildMarbleArch(),
    [MESH_KEYS.gyroPedestal]: buildGyroPedestal(),
    [MESH_KEYS.gyroOuterRing]: buildGyroOuterRing(),
    [MESH_KEYS.gyroInnerRing]: buildGyroInnerRing(),
    [MESH_KEYS.gyroCoreHub]: buildGyroCoreHub(),
    [MESH_KEYS.rockCluster]: buildRockCluster(),
    [MESH_KEYS.shrubCluster]: buildShrubCluster(),
  };
}
