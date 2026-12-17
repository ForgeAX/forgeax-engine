import type { MeshAsset } from '@forgeax/engine/types';
import { MATERIAL_REFS, MESH_KEYS } from '../shared/asset-refs.ts';
import { COURTYARD, ZONE_A, ZONE_D, ZONE_E } from '../shared/scene-layout.ts';
import { GeometryBuilder, unwrapMesh, type Vec2 } from './procedural-builders.ts';

// ---------------------------------------------------------------------------
// Zone D — Courtyard Ground, Horizon Apron, Perimeter Walls & Ruler Pillars
// ---------------------------------------------------------------------------

function buildCourtyardGround(): MeshAsset {
  const g = new GeometryBuilder();
  const { bounds, groundY, slabThickness, northTerraceBounds } = COURTYARD;
  const pool = ZONE_A.pool.innerBounds;
  const y0 = groundY - slabThickness; // -0.40
  const y1 = groundY; // 0.0

  // Widen the pool cutout outward by 0.26m (4cm beyond poolBasin's 0.22m outer wall,
  // still 9cm INSIDE poolCoping's 0.35m outer rim!) so courtyardGround slab edges NEVER
  // touch or z-fight with poolBasin's tiled inner walls!
  const cutoutPad = 0.26;
  const cutMinX = pool.minX - cutoutPad; // -7.86
  const cutMaxX = pool.maxX + cutoutPad; // -1.74
  const cutMinZ = pool.minZ - cutoutPad; // -2.76
  const cutMaxZ = pool.maxZ + cutoutPad; // +2.96

  // West slab
  g.addBoxBounds(bounds.minX, y0, bounds.minZ, cutMinX, y1, bounds.maxZ, { uvScale: 1.0 });
  // East slab
  g.addBoxBounds(cutMaxX, y0, bounds.minZ, bounds.maxX, y1, bounds.maxZ, { uvScale: 1.0 });
  // North-of-pool strip
  g.addBoxBounds(cutMinX, y0, bounds.minZ, cutMaxX, y1, cutMinZ, {
    uvScale: 1.0,
    skipFaces: { negX: true, posX: true },
  });
  // South-of-pool strip
  g.addBoxBounds(cutMinX, y0, cutMaxZ, cutMaxX, y1, bounds.maxZ, {
    uvScale: 1.0,
    skipFaces: { negX: true, posX: true },
  });

  // North FadeDistance Ruler Terrace extending seamlessly from Z=-9 to Z=-44
  g.addBoxBounds(
    northTerraceBounds.minX,
    y0,
    northTerraceBounds.minZ,
    northTerraceBounds.maxX,
    y1,
    northTerraceBounds.maxZ,
    {
      uvScale: 1.0,
      skipFaces: { posZ: true },
    },
  );

  return unwrapMesh(
    g.build(MATERIAL_REFS.slatePaving, MESH_KEYS.courtyardGround),
    MESH_KEYS.courtyardGround,
  );
}

function buildHorizonApron(): MeshAsset {
  const g = new GeometryBuilder();
  const { bounds, northTerraceBounds, horizonGroundY: y, horizonHalfExtent: H } = COURTYARD;
  const addQuad = (x0: number, z0: number, x1: number, z1: number) => {
    if (x1 <= x0 || z1 <= z0) return;
    g.addFlatQuad(
      [x0, y, z0],
      [x0, y, z1],
      [x1, y, z1],
      [x1, y, z0],
      [0, 1, 0],
      [x0 * 0.1, z0 * 0.1],
      [x0 * 0.1, z1 * 0.1],
      [x1 * 0.1, z1 * 0.1],
      [x1 * 0.1, z0 * 0.1],
    );
  };

  addQuad(-H, bounds.maxZ, H, H);
  addQuad(-H, bounds.minZ, bounds.minX, bounds.maxZ);
  addQuad(bounds.maxX, bounds.minZ, H, bounds.maxZ);
  addQuad(-H, northTerraceBounds.minZ, northTerraceBounds.minX, northTerraceBounds.maxZ);
  addQuad(northTerraceBounds.maxX, northTerraceBounds.minZ, H, northTerraceBounds.maxZ);
  addQuad(-H, -H, H, northTerraceBounds.minZ);

  return unwrapMesh(g.build(MATERIAL_REFS.horizonGround, MESH_KEYS.horizonApron), MESH_KEYS.horizonApron);
}

function buildPerimeterWalls(): MeshAsset {
  const g = new GeometryBuilder();
  const {
    bounds,
    perimeterWallHeight: wallH,
    southBackdropHeight: southH,
    perimeterWallThickness: wallT,
    northGatewayHalfWidth: gateHW,
  } = COURTYARD;
  const copingExtra = 0.055;
  const copingH = 0.11;

  // Helper with explicit per-side coping overhang flags so adjacent wall/pier coping caps
  // butt cleanly with ZERO overlapping volumes or coplanar faces!
  const addWallSegment = (
    x0: number,
    z0: number,
    x1: number,
    z1: number,
    h: number,
    overhang: { nx?: boolean; px?: boolean; nz?: boolean; pz?: boolean },
  ) => {
    g.addBoxBounds(x0, 0.0, z0, x1, h - copingH, z1, {
      uvScale: 0.65,
      skipFaces: { negY: true, posY: true },
    });
    const cx0 = x0 - (overhang.nx ? copingExtra : 0);
    const cx1 = x1 + (overhang.px ? copingExtra : 0);
    const cz0 = z0 - (overhang.nz ? copingExtra : 0);
    const cz1 = z1 + (overhang.pz ? copingExtra : 0);
    g.addTopBeveledBox(cx0, h - copingH, cz0, cx1, h, cz1, 0.024, { uvScale: 0.65 });
  };

  // North perimeter wall (z in [-9.0, -8.64]) split cleanly around taller gateway piers
  const pierOuterX = gateHW + 0.35; // 5.35
  const pierInnerX = gateHW - 0.25; // 4.75
  addWallSegment(bounds.minX, bounds.minZ, -pierOuterX, bounds.minZ + wallT, wallH, {
    nx: true,
    nz: true,
    pz: true,
  });
  addWallSegment(pierOuterX, bounds.minZ, bounds.maxX, bounds.minZ + wallT, wallH, {
    px: true,
    nz: true,
    pz: true,
  });
  // Flanking taller gateway piers (taller coping clears low north wall coping completely!)
  addWallSegment(-pierOuterX, bounds.minZ - 0.08, -pierInnerX, bounds.minZ + wallT + 0.08, wallH + 0.72, {
    nx: true,
    px: true,
    nz: true,
    pz: true,
  });
  addWallSegment(pierInnerX, bounds.minZ - 0.08, pierOuterX, bounds.minZ + wallT + 0.08, wallH + 0.72, {
    nx: true,
    px: true,
    nz: true,
    pz: true,
  });

  // West & East perimeter walls strictly between North & South coping rims (z in [-8.585, +8.585])
  const weZ0 = bounds.minZ + wallT + copingExtra;
  const weZ1 = bounds.maxZ - wallT - copingExtra;
  // Wall body fills full [minZ+wallT, maxZ-wallT], coping cap fills [weZ0, weZ1] so zero corner overlap!
  for (const [wx0, wx1] of [
    [bounds.minX, bounds.minX + wallT],
    [bounds.maxX - wallT, bounds.maxX],
  ] as const) {
    g.addBoxBounds(wx0, 0.0, bounds.minZ + wallT, wx1, wallH - copingH, bounds.maxZ - wallT, {
      uvScale: 0.65,
      skipFaces: { negY: true, posY: true, negZ: true, posZ: true },
    });
    g.addTopBeveledBox(wx0 - copingExtra, wallH - copingH, weZ0, wx1 + copingExtra, wallH, weZ1, 0.024, {
      uvScale: 0.65,
    });
  }

  // South perimeter wall: tall 3.85m backdrop behind Zone E (x in [-5.4, +5.75]),
  // extending 0.25m behind Zone C's west edge (X=5.50) to seal the vertical seam with zero overlap,
  // while low 1.45m wings stop cleanly at backdropWestX / backdropEastX.
  const backdropWestX = -5.4;
  const backdropEastX = 5.75;
  addWallSegment(bounds.minX, bounds.maxZ - wallT, backdropWestX, bounds.maxZ, wallH, {
    nx: true,
    nz: true,
    pz: true,
  });
  addWallSegment(backdropEastX, bounds.maxZ - wallT, bounds.maxX, bounds.maxZ, wallH, {
    px: true,
    nz: true,
    pz: true,
  });
  addWallSegment(backdropWestX, bounds.maxZ - wallT, backdropEastX, bounds.maxZ, southH, {
    nx: true,
    px: true,
    nz: true,
    pz: true,
  });

  return unwrapMesh(
    g.build(MATERIAL_REFS.graniteStone, MESH_KEYS.perimeterWalls),
    MESH_KEYS.perimeterWalls,
  );
}

function buildRulerPillar(height: number, width: number, key: string): MeshAsset {
  const g = new GeometryBuilder();
  const baseW = width * 1.38;
  const capW = width * 1.18;
  const baseH = 0.22;
  const capH = 0.16;

  // Stepped square plinth base resting flush on north terrace y = 0.0 (negY skipped)
  g.addTopBeveledBox(-baseW * 0.5, 0.0, -baseW * 0.5, baseW * 0.5, baseH, baseW * 0.5, 0.025, {
    uvScale: 0.75,
    skipFaces: { negY: true },
  });

  const midY = baseH + (height - baseH - capH) * 0.55;
  g.addChamferedColumn(0, 0, baseH, midY - 0.04, width, width, width * 0.14, 0.75, false, false);
  g.addChamferedColumn(0, 0, midY - 0.04, midY + 0.04, width * 0.86, width * 0.86, width * 0.11, 0.75, true, true);
  g.addChamferedColumn(0, 0, midY + 0.04, height - capH, width, width, width * 0.14, 0.75, false, false);

  g.addTopBeveledBox(-capW * 0.5, height - capH, -capW * 0.5, capW * 0.5, height, capW * 0.5, 0.03, {
    uvScale: 0.75,
  });

  return unwrapMesh(g.build(MATERIAL_REFS.graniteStone, key), key);
}

// ---------------------------------------------------------------------------
// Zone E — South 6-Pillar Corridor & Orthogonal Pedestal
// ---------------------------------------------------------------------------

function buildCorridorWalkway(): MeshAsset {
  const g = new GeometryBuilder();
  const { walkwayWidth, walkwayDepth, walkwayTopY, walkwayCenter } = ZONE_E;
  const hw = walkwayWidth * 0.5;
  const hdNorth = walkwayDepth * 0.5; // -1.475 (world Z = 5.90)
  // Trim south edge cleanly to inner face of south perimeter backdrop wall (world Z = 8.64 -> local +1.265)
  const southInnerZ = COURTYARD.bounds.maxZ - COURTYARD.perimeterWallThickness - walkwayCenter[2]; // +1.265

  g.addTopBeveledBox(-hw, 0.0, -hdNorth, hw, walkwayTopY, southInnerZ, 0.015, {
    uvScale: 1.0,
    skipFaces: { negY: true },
  });

  // Subtle raised north curb threshold step along corridor entrance (-Z edge)
  g.addTopBeveledBox(-hw - 0.08, 0.0, -hdNorth - 0.16, hw + 0.08, walkwayTopY * 0.52, -hdNorth, 0.012, {
    uvScale: 1.0,
    skipFaces: { negY: true, posZ: true },
  });

  return unwrapMesh(
    g.build(MATERIAL_REFS.slatePaving, MESH_KEYS.corridorWalkway),
    MESH_KEYS.corridorWalkway,
  );
}

function buildCorridorColumn(): MeshAsset {
  const g = new GeometryBuilder();
  const h = ZONE_E.columnHeight; // 3.32m

  g.addTopBeveledBox(-0.22, 0, -0.22, 0.22, 0.16, 0.22, 0.02, {
    uvScale: 0.85,
    skipFaces: { negY: true },
  });
  g.addTopBeveledBox(-0.18, 0.16, -0.18, 0.18, 0.28, 0.18, 0.018, {
    uvScale: 0.85,
    skipFaces: { negY: true },
  });

  g.addChamferedColumn(0, 0, 0.28, h - 0.24, 0.28, 0.28, 0.05, 0.85, false, false);

  g.addTopBeveledBox(-0.19, h - 0.24, -0.19, 0.19, h - 0.12, 0.19, 0.018, {
    uvScale: 0.85,
    skipFaces: { posY: true },
  });
  g.addBoxBounds(-0.23, h - 0.12, -0.23, 0.23, h, 0.23, {
    uvScale: 0.85,
    skipFaces: { posY: true },
  });

  // Architectural sconce wall-mount bracket on +Z face at local y = 2.40 (world Y = 2.48 for L_E1..L_E6)
  g.addBoxBounds(-0.06, 2.34, 0.14, 0.06, 2.46, 0.22, { uvScale: 1.0, skipFaces: { negZ: true } });

  return unwrapMesh(
    g.build(MATERIAL_REFS.graniteStone, MESH_KEYS.corridorColumn),
    MESH_KEYS.corridorColumn,
  );
}

function buildCorridorCanopy(): MeshAsset {
  const g = new GeometryBuilder();
  // Local origin at bottom center [0, 0, 0] (world [-0.3, 3.40, 7.55]).
  const [sx, sy, sz] = ZONE_E.canopySize; // [10.4, 0.36, 2.75]
  const hx = sx * 0.5;
  const hzNorth = sz * 0.5; // -1.375 (world Z = 6.175)
  // Trim south canopy edge cleanly to inner face of south backdrop wall (world Z = 8.64 -> local +1.09)
  // so it NEVER pokes through or z-fights with the south backdrop wall at Z = 9.00!
  const southInnerZ = COURTYARD.bounds.maxZ - COURTYARD.perimeterWallThickness - ZONE_E.canopyCenter[2]; // +1.09
  const cofferH = 0.14;

  // Upper continuous roof slab (y in [0.14, 0.36]) with overhang ONLY on free north/west/east edges
  g.addTopBeveledBox(-hx - 0.08, cofferH, -hzNorth - 0.08, hx + 0.08, sy, southInnerZ, 0.035, {
    uvScale: 0.55,
    skipFaces: { posZ: true },
  });

  // Front & back longitudinal fascia beams (y in [0, 0.14])
  g.addBoxBounds(-hx, 0, -hzNorth, hx, cofferH, -hzNorth + 0.32, {
    uvScale: 0.65,
    skipFaces: { posY: true },
  });
  g.addBoxBounds(-hx, 0, southInnerZ - 0.28, hx, cofferH, southInnerZ, {
    uvScale: 0.65,
    skipFaces: { posY: true, posZ: true },
  });

  // 7 transverse coffer ribs aligned with the 6 column bays (spacing 1.8m),
  // slightly narrower (0.16m) so L_E7 fixture yoke at X=4.75 has generous >= 3cm clearance!
  for (let i = 0; i < 7; i++) {
    const rx = -hx + 0.15 + i * ((sx - 0.30) / 6);
    g.addBoxBounds(rx - 0.08, 0, -hzNorth + 0.32, rx + 0.08, cofferH, southInnerZ - 0.28, {
      uvScale: 0.65,
      skipFaces: { posY: true, negZ: true, posZ: true },
    });
  }

  return unwrapMesh(
    g.build(MATERIAL_REFS.graniteStone, MESH_KEYS.corridorCanopy),
    MESH_KEYS.corridorCanopy,
  );
}

function buildBronzePlanter(): MeshAsset {
  const g = new GeometryBuilder();
  const profile: Vec2[] = [
    [0.17, 0.0],
    [0.185, 0.04],
    [0.175, 0.07],
    [0.215, 0.38],
    [0.245, 0.42],
    [0.245, 0.46],
    [0.215, 0.46],
    [0.19, 0.39],
    [0.0, 0.385],
  ];
  g.addLatheY(0, 0, profile, 8, 1.3);

  return unwrapMesh(
    g.build(MATERIAL_REFS.bronzePlanter, MESH_KEYS.bronzePlanter),
    MESH_KEYS.bronzePlanter,
  );
}

function buildOrthogonalPedestal(): MeshAsset {
  const g = new GeometryBuilder();
  const h = ZONE_E.orthogonalPedestal.height;
  g.addTopBeveledBox(-0.48, 0, -0.48, 0.48, 0.12, 0.48, 0.02, {
    uvScale: 0.8,
    skipFaces: { negY: true },
  });
  g.addChamferedColumn(0, 0, 0.12, h - 0.12, 0.74, 0.74, 0.09, 0.8, false, false);
  g.addTopBeveledBox(-0.44, h - 0.12, -0.44, 0.44, h, 0.44, 0.02, { uvScale: 0.8 });

  return unwrapMesh(
    g.build(MATERIAL_REFS.graniteStone, MESH_KEYS.orthogonalPedestal),
    MESH_KEYS.orthogonalPedestal,
  );
}

function buildCopperTray(): MeshAsset {
  const g = new GeometryBuilder();
  const profile: Vec2[] = [
    [0.30, 0.0],
    [0.33, 0.025],
    [0.39, 0.085],
    [0.40, 0.118],
    [0.375, 0.125],
    [0.355, 0.115],
    [0.315, 0.08],
    [0.0, 0.08],
  ];
  g.addLatheY(0, 0, profile, 40, 1.4);

  return unwrapMesh(g.build(MATERIAL_REFS.copperTray, MESH_KEYS.copperTray), MESH_KEYS.copperTray);
}

function buildHyperbolicPillar(): MeshAsset {
  const g = new GeometryBuilder();
  const h = ZONE_E.orthogonalPedestal.hyperbolicPillarHeight; // 1.40
  const profile: Vec2[] = [
    [0.245, 0.0],
    [0.255, 0.04],
    [0.235, 0.08],
  ];
  const steps = 22;
  const yStart = 0.08;
  const yEnd = h - 0.08;
  for (let i = 0; i <= steps; i++) {
    const t = (i / steps) * 2 - 1;
    const y = yStart + (yEnd - yStart) * (i / steps);
    const r = 0.125 * Math.sqrt(1 + 2.4 * t * t);
    profile.push([r, y]);
  }
  profile.push([0.245, h - 0.04], [0.255, h - 0.015], [0.235, h], [0.0, h]);

  g.addLatheY(0, 0, profile, 48, 1.0);

  return unwrapMesh(
    g.build(MATERIAL_REFS.veinedMarble, MESH_KEYS.hyperbolicPillar),
    MESH_KEYS.hyperbolicPillar,
  );
}

export function buildZoneDEMeshes(): Record<string, MeshAsset> {
  return {
    [MESH_KEYS.courtyardGround]: buildCourtyardGround(),
    [MESH_KEYS.horizonApron]: buildHorizonApron(),
    [MESH_KEYS.perimeterWalls]: buildPerimeterWalls(),
    [MESH_KEYS.rulerPillarTall]: buildRulerPillar(
      ZONE_D.rulerPillarTallHeight,
      0.48,
      MESH_KEYS.rulerPillarTall,
    ),
    [MESH_KEYS.rulerPillarShort]: buildRulerPillar(
      ZONE_D.rulerPillarShortHeight,
      0.40,
      MESH_KEYS.rulerPillarShort,
    ),
    [MESH_KEYS.corridorWalkway]: buildCorridorWalkway(),
    [MESH_KEYS.corridorColumn]: buildCorridorColumn(),
    [MESH_KEYS.corridorCanopy]: buildCorridorCanopy(),
    [MESH_KEYS.bronzePlanter]: buildBronzePlanter(),
    [MESH_KEYS.orthogonalPedestal]: buildOrthogonalPedestal(),
    [MESH_KEYS.copperTray]: buildCopperTray(),
    [MESH_KEYS.hyperbolicPillar]: buildHyperbolicPillar(),
  };
}
