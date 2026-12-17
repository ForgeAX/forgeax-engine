import type { AssetGuid, MeshAsset } from '@forgeax/engine/types';
import { MATERIAL_REFS, MESH_KEYS } from '../shared/asset-refs.ts';
import { ZONE_C } from '../shared/scene-layout.ts';
import { GeometryBuilder, unwrapMesh, type Vec2, type Vec3 } from './procedural-builders.ts';

function buildGalleryShell(): MeshAsset {
  const g = new GeometryBuilder();
  const { plinthWidth, plinthDepth, plinthTopY, wallHeight, eastWindowSize } = ZONE_C;
  const hw = plinthWidth * 0.5; // 3.0
  const hd = plinthDepth * 0.5; // 2.25

  // Two-step gallery floor plinth resting flush on courtyard ground (negY skipped)
  g.addTopBeveledBox(-hw, 0.0, -hd, hw, 0.08, hd, 0.015, {
    uvScale: 0.65,
    skipFaces: { negY: true },
  });
  g.addTopBeveledBox(-hw + 0.14, 0.08, -hd + 0.06, hw, plinthTopY, hd - 0.06, 0.015, {
    uvScale: 0.65,
    skipFaces: { negY: true },
  });

  // East window wall (x in [+2.68, +3.00], recessed window opening at z in [-1.2, +1.2], y in [1.35, 2.95])
  const eastInX = hw - 0.32; // +2.68
  const eastOutX = hw; // +3.00
  const winHalfW = eastWindowSize[0] * 0.5; // 1.2
  const winCenterY = ZONE_C.eastWindowCenter[1]; // 2.15
  const winY0 = winCenterY - eastWindowSize[1] * 0.5; // 1.35
  const winY1 = winCenterY + eastWindowSize[1] * 0.5; // 2.95

  // Lower sill wall under window
  g.addBoxBounds(eastInX, plinthTopY, -hd, eastOutX, winY0, hd, {
    uvScale: 0.6,
    skipFaces: { negY: true },
  });
  // Upper lintel wall above window
  g.addBoxBounds(eastInX, winY1, -hd, eastOutX, wallHeight, hd, {
    uvScale: 0.6,
    skipFaces: { posY: true },
  });
  // North pier beside window
  g.addBoxBounds(eastInX, winY0, -hd, eastOutX, winY1, -winHalfW, {
    uvScale: 0.6,
    skipFaces: { negY: true, posY: true },
  });
  // South pier beside window
  g.addBoxBounds(eastInX, winY0, winHalfW, eastOutX, winY1, hd, {
    uvScale: 0.6,
    skipFaces: { negY: true, posY: true },
  });
  // Thin solid outer backing panel closing the east exterior behind the rect fixture (x in [2.94, 3.00],
  // clearing rectFixtureFrame back face at world X = 11.18 + 0.12 = 11.30 -> local x = +2.80 by 14cm!)
  g.addBoxBounds(eastOutX - 0.06, winY0, -winHalfW, eastOutX, winY1, winHalfW, {
    uvScale: 0.6,
    skipFaces: { negY: true, posY: true, negZ: true, posZ: true },
  });

  // North & south architectural return walls (cleanly clear of curvedWall and domeAlcove)
  g.addBoxBounds(-2.45, plinthTopY, -hd, eastInX, wallHeight, -hd + 0.16, {
    uvScale: 0.6,
    skipFaces: { negY: true, posY: true, posX: true },
  });
  g.addBoxBounds(-2.45, plinthTopY, hd - 0.14, eastInX, wallHeight, hd, {
    uvScale: 0.6,
    skipFaces: { negY: true, posY: true, posX: true },
  });
  // Solid south-west backing panel closing the vertical light-leak gap behind the SW corner
  // column (z >= 2.162 clears column maxZ = 2.16; butts flush against south return wall at x = -2.45).
  g.addBoxBounds(-hw, plinthTopY, hd - 0.088, -2.45, wallHeight, hd, {
    uvScale: 0.6,
    skipFaces: { negY: true, posY: true, posX: true },
  });

  // Two slender west corner columns leaving the entire west facade open to Cam 4
  for (const sz of [-1, 1] as const) {
    g.addChamferedColumn(-hw + 0.24, sz * (hd - 0.20), plinthTopY, wallHeight, 0.22, 0.22, 0.035, 0.8, false, false);
  }

  // Cantilevered flat gallery roof slab (south overhang trimmed flush to hd so zero clash with south wall at Z=8.64!)
  g.addTopBeveledBox(-hw - 0.08, wallHeight, -hd - 0.08, hw + 0.08, wallHeight + 0.28, hd + 0.04, 0.04, {
    uvScale: 0.55,
  });

  return unwrapMesh(g.build(MATERIAL_REFS.galleryPlaster, MESH_KEYS.galleryShell), MESH_KEYS.galleryShell);
}

function buildGalleryCurvedWall(): MeshAsset {
  const g = new GeometryBuilder();
  const segs = 28;
  const halfSpanX = 1.58;
  const curveDepth = 0.34;
  const wallThick = 0.14;
  const height = 3.15;

  const frontZ = (x: number): number => {
    const t = x / halfSpanX;
    return curveDepth * t * t;
  };
  const frontNormal = (x: number): Vec2 => {
    const dzdx = (2 * curveDepth * x) / (halfSpanX * halfSpanX);
    const l = Math.hypot(dzdx, 1);
    return [-dzdx / l, 1 / l];
  };

  // Front concave face
  const frontStart = g.vertexCount;
  for (let row = 0; row <= 1; row++) {
    const y = row === 0 ? 0 : height;
    for (let i = 0; i <= segs; i++) {
      const f = i / segs;
      const x = (f * 2 - 1) * halfSpanX;
      const z = frontZ(x);
      const [nx, nz] = frontNormal(x);
      g.addVertex([x, y, z], [nx, 0, nz], [f * 3.2, -y * 0.7]);
    }
  }
  const stride = segs + 1;
  for (let i = 0; i < segs; i++) {
    const a = frontStart + i;
    const b = a + 1;
    const c = a + stride + 1;
    const d = a + stride;
    g.addTriangle(a, b, c);
    g.addTriangle(a, c, d);
  }

  // Back face offset along -normal by wallThick
  const backStart = g.vertexCount;
  for (let row = 0; row <= 1; row++) {
    const y = row === 0 ? 0 : height;
    for (let i = 0; i <= segs; i++) {
      const f = i / segs;
      const x = (f * 2 - 1) * halfSpanX;
      const z = frontZ(x);
      const [nx, nz] = frontNormal(x);
      g.addVertex([x - nx * wallThick, y, z - nz * wallThick], [-nx, 0, -nz], [f * 3.2, -y * 0.7]);
    }
  }
  for (let i = 0; i < segs; i++) {
    const a = backStart + i;
    const b = a + 1;
    const c = a + stride + 1;
    const d = a + stride;
    g.addTriangle(a, c, b);
    g.addTriangle(a, d, c);
  }

  // Top rim strip
  for (let i = 0; i < segs; i++) {
    const x0 = ((i / segs) * 2 - 1) * halfSpanX;
    const x1 = (((i + 1) / segs) * 2 - 1) * halfSpanX;
    const z0 = frontZ(x0);
    const z1 = frontZ(x1);
    const [nx0, nz0] = frontNormal(x0);
    const [nx1, nz1] = frontNormal(x1);
    const bx0 = x0 - nx0 * wallThick;
    const bz0 = z0 - nz0 * wallThick;
    const bx1 = x1 - nx1 * wallThick;
    const bz1 = z1 - nz1 * wallThick;
    g.addFlatQuad([x0, height, z0], [x1, height, z1], [bx1, height, bz1], [bx0, height, bz0], [0, 1, 0], [0, 0], [1, 0], [1, 1], [0, 1]);
  }

  // Crisp end pilasters framing both curved wings (negY skipped on gallery plinth)
  for (const sign of [-1, 1] as const) {
    const ex = sign * halfSpanX;
    const ez = frontZ(ex);
    g.addBoxBounds(ex - 0.08, 0, ez - wallThick, ex + 0.08, height + 0.04, ez + 0.05, {
      uvScale: 0.7,
      skipFaces: { negY: true },
    });
  }

  // Subtle architectural horizontal relief reveal bands proud by 2.4cm
  for (const yBand of [0.35, 2.75]) {
    for (let i = 0; i < segs; i++) {
      const x0 = ((i / segs) * 2 - 1) * (halfSpanX - 0.1);
      const x1 = (((i + 1) / segs) * 2 - 1) * (halfSpanX - 0.1);
      const z0 = frontZ(x0) + 0.024;
      const z1 = frontZ(x1) + 0.024;
      const [nx, nz] = frontNormal((x0 + x1) * 0.5);
      g.addFlatQuad(
        [x0, yBand, z0],
        [x1, yBand, z1],
        [x1, yBand + 0.045, z1],
        [x0, yBand + 0.045, z0],
        [nx, 0, nz],
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      );
    }
  }

  return unwrapMesh(
    g.build(MATERIAL_REFS.galleryPlaster, MESH_KEYS.galleryCurvedWall),
    MESH_KEYS.galleryCurvedWall,
  );
}

function buildGalleryDomeAlcove(): MeshAsset {
  const g = new GeometryBuilder();
  // Recessed vaulted apse + quarter-dome opening toward -Z, cleanly clear of calibBench
  // (outerR = 1.00 -> max world X = 8.7 + 0.96 = 9.66 vs calibBench minX = 9.74 -> 8cm gap!).
  const innerR = 0.88;
  const outerR = 1.00;
  const centerZ = -0.68; // back outer arc at z = -0.68 + 1.00 = +0.32 (world 8.37, inside gallery south wall)
  const wallH = 2.08;
  const domeH = 1.16;
  const azSegs = 24;
  const elSegs = 12;
  const maxPhi = Math.PI * 0.42;

  const buildApseCylinder = (r: number, inward: boolean) => {
    const start = g.vertexCount;
    for (let row = 0; row <= 1; row++) {
      const y = row === 0 ? 0 : wallH;
      for (let i = 0; i <= azSegs; i++) {
        const f = i / azSegs;
        const phi = (f * 2 - 1) * maxPhi;
        const sx = Math.sin(phi);
        const cz = Math.cos(phi);
        const sign = inward ? -1 : 1;
        g.addVertex([r * sx, y, centerZ + r * cz], [sign * sx, 0, sign * cz], [f * 2.8, -y * 0.7]);
      }
    }
    const stride = azSegs + 1;
    for (let i = 0; i < azSegs; i++) {
      const a = start + i;
      const b = a + 1;
      const c = a + stride + 1;
      const d = a + stride;
      g.addTriangle(a, b, c);
      g.addTriangle(a, c, d);
    }
  };
  buildApseCylinder(innerR, true);
  buildApseCylinder(outerR, false);

  const buildDomeShell = (r: number, h: number, inward: boolean) => {
    const start = g.vertexCount;
    for (let j = 0; j <= elSegs; j++) {
      const fv = j / elSegs;
      const elev = fv * (Math.PI * 0.5);
      const cosE = Math.cos(elev);
      const sinE = Math.sin(elev);
      const y = wallH + h * sinE;
      for (let i = 0; i <= azSegs; i++) {
        const fu = i / azSegs;
        const phi = (fu * 2 - 1) * maxPhi;
        const sx = Math.sin(phi);
        const cz = Math.cos(phi);
        const x = r * cosE * sx;
        const z = centerZ + r * cosE * cz;
        const sign = inward ? -1 : 1;
        const nx = (cosE * sx) / r;
        const ny = sinE / h;
        const nz = (cosE * cz) / r;
        g.addVertex([x, y, z], [sign * nx, sign * ny, sign * nz], [fu * 2.6, fv * 1.4]);
      }
    }
    const stride = azSegs + 1;
    for (let j = 0; j < elSegs; j++) {
      for (let i = 0; i < azSegs; i++) {
        const a = start + j * stride + i;
        const b = a + 1;
        const c = a + stride + 1;
        const d = a + stride;
        g.addTriangle(a, b, c);
        g.addTriangle(a, c, d);
      }
    }
  };
  buildDomeShell(innerR, domeH, true);
  buildDomeShell(outerR, domeH + 0.12, false);

  // Vertical jamb pilasters (negY skipped on gallery plinth)
  for (const sign of [-1, 1] as const) {
    const phi = sign * maxPhi;
    const sx = Math.sin(phi);
    const cz = Math.cos(phi);
    const px = (innerR + outerR) * 0.5 * sx;
    const pz = centerZ + (innerR + outerR) * 0.5 * cz;
    g.addBoxCenter(px, wallH * 0.5, pz, 0.16, wallH, 0.16, {
      uvScale: 0.7,
      skipFaces: { negY: true },
    });
  }

  for (let j = 0; j < elSegs; j++) {
    const e0 = (j / elSegs) * Math.PI * 0.5;
    const e1 = ((j + 1) / elSegs) * Math.PI * 0.5;
    for (const sign of [-1, 1] as const) {
      const phi = sign * maxPhi;
      const sx = Math.sin(phi);
      const cz = Math.cos(phi);
      const i0: Vec3 = [innerR * Math.cos(e0) * sx, wallH + domeH * Math.sin(e0), centerZ + innerR * Math.cos(e0) * cz];
      const o0: Vec3 = [outerR * Math.cos(e0) * sx, wallH + (domeH + 0.12) * Math.sin(e0), centerZ + outerR * Math.cos(e0) * cz];
      const o1: Vec3 = [outerR * Math.cos(e1) * sx, wallH + (domeH + 0.12) * Math.sin(e1), centerZ + outerR * Math.cos(e1) * cz];
      const i1: Vec3 = [innerR * Math.cos(e1) * sx, wallH + domeH * Math.sin(e1), centerZ + innerR * Math.cos(e1) * cz];
      g.addFlatQuad(i0, o0, o1, i1, [0, 0, -1], [0, j / elSegs], [1, j / elSegs], [1, (j + 1) / elSegs], [0, (j + 1) / elSegs]);
    }
  }

  return unwrapMesh(
    g.build(MATERIAL_REFS.galleryPlaster, MESH_KEYS.galleryDomeAlcove),
    MESH_KEYS.galleryDomeAlcove,
  );
}

function buildGlassScreenFrame(): MeshAsset {
  const g = new GeometryBuilder();
  const halfZ = 0.59;
  const frameT = 0.055;
  const stileW = 0.055;
  const baseH = 0.06;
  const bottomRailY1 = 0.14;
  const topRailY0 = 1.97;
  const totalH = 2.05;

  // Weighted floor plinth bar (negY skipped on gallery plinth)
  g.addTopBeveledBox(-0.11, 0, -halfZ - 0.03, 0.11, baseH, halfZ + 0.03, 0.012, {
    uvScale: 1.0,
    skipFaces: { negY: true },
  });
  // Bottom rail
  g.addBoxBounds(-frameT * 0.5, baseH, -halfZ, frameT * 0.5, bottomRailY1, halfZ, {
    uvScale: 1.0,
    skipFaces: { negY: true },
  });
  // Top rail
  g.addTopBeveledBox(-frameT * 0.5, topRailY0, -halfZ, frameT * 0.5, totalH, halfZ, 0.008, {
    uvScale: 1.0,
  });
  // North & south vertical stiles
  g.addBoxBounds(-frameT * 0.5, bottomRailY1, -halfZ, frameT * 0.5, topRailY0, -halfZ + stileW, {
    uvScale: 1.0,
    skipFaces: { negY: true, posY: true },
  });
  g.addBoxBounds(-frameT * 0.5, bottomRailY1, halfZ - stileW, frameT * 0.5, topRailY0, halfZ, {
    uvScale: 1.0,
    skipFaces: { negY: true, posY: true },
  });

  return unwrapMesh(g.build(MATERIAL_REFS.darkChrome, MESH_KEYS.glassScreenFrame), MESH_KEYS.glassScreenFrame);
}

function buildGlassPane(material: AssetGuid, key: string): MeshAsset {
  const g = new GeometryBuilder();
  // Cleanly nested inside glassScreenFrame opening with 16mm recessed clearance around all 4
  // frame edges (z in [-0.520, +0.520], y in [0.156, 1.954]) — zero coplanar overlap with frame!
  // Uses a crisp single-pane thin glass slab (`0.014m` thick, double-sided translucent material).
  g.addBoxBounds(-0.007, 0.156, -0.520, 0.007, 1.954, 0.520, { uvScale: 1.0 });
  return unwrapMesh(g.build(material, key), key);
}

function buildJadeStand(): MeshAsset {
  const g = new GeometryBuilder();
  const h = ZONE_C.props.jadeStandHeight; // 0.72m
  g.addTopBeveledBox(-0.29, 0, -0.49, 0.29, 0.08, 0.49, 0.015, {
    uvScale: 0.9,
    skipFaces: { negY: true },
  });
  g.addBoxBounds(-0.23, 0.08, -0.43, 0.23, 0.14, 0.43, { uvScale: 0.9, skipFaces: { negY: true, posY: true } });
  g.addBoxBounds(-0.26, 0.14, -0.46, 0.26, h - 0.10, 0.46, { uvScale: 0.9 });
  g.addBoxBounds(-0.23, h - 0.10, -0.43, 0.23, h - 0.05, 0.43, { uvScale: 0.9, skipFaces: { negY: true, posY: true } });
  g.addTopBeveledBox(-0.27, h - 0.05, -0.47, 0.27, h, 0.47, 0.012, { uvScale: 0.9 });

  return unwrapMesh(g.build(MATERIAL_REFS.graniteStone, MESH_KEYS.jadeStand), MESH_KEYS.jadeStand);
}

function buildJadeMediumBlock(): MeshAsset {
  const g = new GeometryBuilder();
  // Local origin at bottom center [0, 0, 0] (world Y = 0.88, resting cleanly on jadeStand).
  const [sx, sy, sz] = ZONE_C.props.jadeBlockSize; // [0.38, 1.05, 0.78]
  const hx = sx * 0.5;
  const hz = sz * 0.5;

  // Non-overlapping vertical stepped beveled tiers (tier boundaries meet strictly cleanly)
  const y1 = sy * 0.28;
  const y2 = sy * 0.76;
  g.addTopBeveledBox(-hx, 0.002, -hz, hx, y1, hz, 0.032, { uvScale: 1.0, skipFaces: { negY: true } });
  g.addTopBeveledBox(-hx * 0.84, y1, -hz * 0.88, hx * 0.84, y2, hz * 0.88, 0.036, {
    uvScale: 1.0,
    skipFaces: { negY: true },
  });
  g.addTopBeveledBox(-hx * 0.68, y2, -hz * 0.74, hx * 0.68, sy, hz * 0.74, 0.04, {
    uvScale: 1.0,
    skipFaces: { negY: true },
  });

  return unwrapMesh(g.build(MATERIAL_REFS.jadeMedium, MESH_KEYS.jadeMediumBlock), MESH_KEYS.jadeMediumBlock);
}

function buildCalibBench(): MeshAsset {
  const g = new GeometryBuilder();
  const benchCenterZ = ZONE_C.props.calibBenchPos[2]; // 6.25
  const plinthY = ZONE_C.plinthTopY; // 0.16
  const sphereR = ZONE_C.props.calibSphereRadius; // 0.20

  // Continuous low base plinth (width 0.50 -> min world X = 9.75, 8cm clear of galleryDomeAlcove!)
  g.addTopBeveledBox(-0.25, 0, -1.50, 0.25, 0.10, 1.50, 0.015, {
    uvScale: 0.8,
    skipFaces: { negY: true },
  });

  for (let i = 0; i < ZONE_C.props.calibSpheres.length; i++) {
    const spec = ZONE_C.props.calibSpheres[i]!;
    const lz = spec.position[2] - benchCenterZ;
    const stepTopY = spec.position[1] - sphereR - plinthY; // 0.46, 0.56, 0.66, 0.56, 0.46
    const halfStepZ = 0.265;
    g.addTopBeveledBox(-0.22, 0.10, lz - halfStepZ, 0.22, stepTopY, lz + halfStepZ, 0.018, {
      uvScale: 0.8,
      skipFaces: { negY: true },
    });
  }

  return unwrapMesh(g.build(MATERIAL_REFS.graniteStone, MESH_KEYS.calibBench), MESH_KEYS.calibBench);
}

function buildCalibSphere(material: AssetGuid, key: string): MeshAsset {
  const g = new GeometryBuilder();
  g.addSphere(0, 0, 0, ZONE_C.props.calibSphereRadius, 44, 28);
  return unwrapMesh(g.build(material, key), key);
}

function buildCrystalPedestal(): MeshAsset {
  const g = new GeometryBuilder();
  g.addChamferedColumn(0, 0, 0, 0.10, 0.54, 0.54, 0.12, 0.9, true, false);
  g.addChamferedColumn(0, 0, 0.10, 0.72, 0.36, 0.36, 0.09, 0.9, false, false);
  g.addChamferedColumn(0, 0, 0.72, 0.82, 0.44, 0.44, 0.10, 0.9, true, true);

  return unwrapMesh(g.build(MATERIAL_REFS.graniteStone, MESH_KEYS.crystalPedestal), MESH_KEYS.crystalPedestal);
}

function addCrystalShard(
  g: GeometryBuilder,
  base: Vec3,
  axis: Vec3,
  length: number,
  radius: number,
  sides = 6,
): void {
  const axLen = Math.hypot(axis[0], axis[1], axis[2]) || 1;
  const tx = axis[0] / axLen;
  const ty = axis[1] / axLen;
  const tz = axis[2] / axLen;

  const ref: Vec3 = Math.abs(ty) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  let ux = ty * ref[2] - tz * ref[1];
  let uy = tz * ref[0] - tx * ref[2];
  let uz = tx * ref[1] - ty * ref[0];
  const uLen = Math.hypot(ux, uy, uz) || 1;
  ux /= uLen;
  uy /= uLen;
  uz /= uLen;
  const vx = ty * uz - tz * uy;
  const vy = tz * ux - tx * uz;
  const vz = tx * uy - ty * ux;

  const pt = (along: number, r: number, angle: number): Vec3 => {
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    return [
      base[0] + tx * along + (ux * c + vx * s) * r,
      base[1] + ty * along + (uy * c + vy * s) * r,
      base[2] + tz * along + (uz * c + vz * s) * r,
    ];
  };

  const botTip: Vec3 = [base[0], base[1], base[2]];
  const topTip: Vec3 = [base[0] + tx * length, base[1] + ty * length, base[2] + tz * length];
  const lowA = length * 0.22;
  const highA = length * 0.74;
  const midCenter: Vec3 = [base[0] + tx * length * 0.5, base[1] + ty * length * 0.5, base[2] + tz * length * 0.5];

  for (let i = 0; i < sides; i++) {
    const a0 = (i / sides) * Math.PI * 2;
    const a1 = ((i + 1) / sides) * Math.PI * 2;
    const l0 = pt(lowA, radius * 0.85, a0);
    const l1 = pt(lowA, radius * 0.85, a1);
    const h0 = pt(highA, radius, a0);
    const h1 = pt(highA, radius, a1);

    const outHint = (p: Vec3, q: Vec3, r: Vec3): Vec3 => [
      (p[0] + q[0] + r[0]) / 3 - midCenter[0],
      (p[1] + q[1] + r[1]) / 3 - midCenter[1],
      (p[2] + q[2] + r[2]) / 3 - midCenter[2],
    ];

    g.addFlatTriangle(botTip, l0, l1, [0.5, 0], [0, 0.3], [1, 0.3], outHint(botTip, l0, l1));
    g.addFlatTriangle(l0, h0, h1, [0, 0.3], [0, 0.75], [1, 0.75], outHint(l0, h0, h1));
    g.addFlatTriangle(l0, h1, l1, [0, 0.3], [1, 0.75], [1, 0.3], outHint(l0, h1, l1));
    g.addFlatTriangle(h0, topTip, h1, [0, 0.75], [0.5, 1], [1, 0.75], outHint(h0, topTip, h1));
  }
}

function buildPolyCrystal(): MeshAsset {
  const g = new GeometryBuilder();
  addCrystalShard(g, [0, -0.40, 0], [0, 1, 0], 0.84, 0.18, 6);
  addCrystalShard(g, [0.06, -0.34, 0.04], [0.46, 0.84, 0.28], 0.62, 0.115, 6);
  addCrystalShard(g, [-0.07, -0.32, 0.05], [-0.48, 0.82, 0.30], 0.58, 0.11, 6);
  addCrystalShard(g, [0.03, -0.35, -0.07], [0.22, 0.85, -0.48], 0.56, 0.105, 6);
  addCrystalShard(g, [-0.05, -0.36, -0.05], [-0.32, 0.86, -0.38], 0.50, 0.095, 6);

  return unwrapMesh(g.build(MATERIAL_REFS.polyCrystal, MESH_KEYS.polyCrystal), MESH_KEYS.polyCrystal);
}

export function buildZoneCMeshes(): Record<string, MeshAsset> {
  return {
    [MESH_KEYS.galleryShell]: buildGalleryShell(),
    [MESH_KEYS.galleryCurvedWall]: buildGalleryCurvedWall(),
    [MESH_KEYS.galleryDomeAlcove]: buildGalleryDomeAlcove(),
    [MESH_KEYS.glassScreenFrame]: buildGlassScreenFrame(),
    [MESH_KEYS.frostedGlassPane]: buildGlassPane(MATERIAL_REFS.frostedGlass, MESH_KEYS.frostedGlassPane),
    [MESH_KEYS.tintedGlassPane]: buildGlassPane(MATERIAL_REFS.tintedGlass, MESH_KEYS.tintedGlassPane),
    [MESH_KEYS.jadeStand]: buildJadeStand(),
    [MESH_KEYS.jadeMediumBlock]: buildJadeMediumBlock(),
    [MESH_KEYS.calibBench]: buildCalibBench(),
    [MESH_KEYS.calibSphere01]: buildCalibSphere(MATERIAL_REFS.calibMetal01, MESH_KEYS.calibSphere01),
    [MESH_KEYS.calibSphere03]: buildCalibSphere(MATERIAL_REFS.calibMetal03, MESH_KEYS.calibSphere03),
    [MESH_KEYS.calibSphere05]: buildCalibSphere(MATERIAL_REFS.calibMetal05, MESH_KEYS.calibSphere05),
    [MESH_KEYS.calibSphere07]: buildCalibSphere(MATERIAL_REFS.calibMetal07, MESH_KEYS.calibSphere07),
    [MESH_KEYS.calibSphere09]: buildCalibSphere(MATERIAL_REFS.calibMetal09, MESH_KEYS.calibSphere09),
    [MESH_KEYS.crystalPedestal]: buildCrystalPedestal(),
    [MESH_KEYS.polyCrystal]: buildPolyCrystal(),
  };
}
