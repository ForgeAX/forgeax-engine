import type { MeshAsset } from '@forgeax/engine/types';
import { MATERIAL_REFS, MESH_KEYS } from '../shared/asset-refs.ts';
import { ZONE_A } from '../shared/scene-layout.ts';
import { GeometryBuilder, unwrapMesh, type Vec2 } from './procedural-builders.ts';

function buildPoolBasin(): MeshAsset {
  const g = new GeometryBuilder();
  const { innerWidth, innerDepth, floorY } = ZONE_A.pool;
  const hx = innerWidth * 0.5; // 2.8
  const hz = innerDepth * 0.5; // 2.6
  const wallT = 0.22;
  // Inner basin walls rise cleanly to y = 0.0 (directly meeting poolCoping underside).
  // courtyardGround leaves a wider cutout (innerBounds +/- 0.26m) so poolBasin walls
  // NEVER touch or share any plane with courtyardGround!
  const topY = -0.002;

  // Solid pool bottom slab (top surface at y = floorY = -1.2m)
  g.addBoxBounds(-hx - wallT, floorY - 0.22, -hz - wallT, hx + wallT, floorY, hz + wallT, {
    uvScale: 1.0,
  });

  // 4 inner tiled walls (non-overlapping corners; top face skipped under coping)
  // West wall (-X)
  g.addBoxBounds(-hx - wallT, floorY, -hz - wallT, -hx, topY, hz + wallT, {
    uvScale: 1.0,
    skipFaces: { negY: true, posY: true },
  });
  // East wall (+X)
  g.addBoxBounds(hx, floorY, -hz - wallT, hx + wallT, topY, hz + wallT, {
    uvScale: 1.0,
    skipFaces: { negY: true, posY: true },
  });
  // North wall (-Z)
  g.addBoxBounds(-hx, floorY, -hz - wallT, hx, topY, -hz, {
    uvScale: 1.0,
    skipFaces: { negY: true, posY: true, negX: true, posX: true },
  });
  // South wall (+Z)
  g.addBoxBounds(-hx, floorY, hz, hx, topY, hz + wallT, {
    uvScale: 1.0,
    skipFaces: { negY: true, posY: true, negX: true, posX: true },
  });

  // Stepped entry stairs in SE corner (local x in [1.28, 2.8], z in [1.1, 2.6])
  // 4 crisp tiled risers descending toward -X into the deep basin, strictly inset
  // from inner basin walls (skipFaces on hidden wall/floor contacts).
  const stairZ0 = 1.1;
  const stairZ1 = hz;
  const stepSpecs: readonly (readonly [number, number, number])[] = [
    [2.42, hx, -0.32],
    [2.04, 2.42, -0.54],
    [1.66, 2.04, -0.76],
    [1.28, 1.66, -0.98],
  ];
  for (let i = 0; i < stepSpecs.length; i++) {
    const [sx0, sx1, syTop] = stepSpecs[i]!;
    g.addTopBeveledBox(sx0, floorY, stairZ0, sx1, syTop, stairZ1, 0.015, {
      uvScale: 1.0,
      skipFaces: {
        negY: true,
        posZ: true,
        posX: true,
      },
    });
  }

  return unwrapMesh(g.build(MATERIAL_REFS.poolMosaic, MESH_KEYS.poolBasin), MESH_KEYS.poolBasin);
}

function buildPoolCoping(): MeshAsset {
  const g = new GeometryBuilder();
  const { innerWidth, innerDepth, copingWidth, copingTopY } = ZONE_A.pool;
  const overhang = 0.045;
  const ix = innerWidth * 0.5 - overhang; // 2.755
  const iz = innerDepth * 0.5 - overhang; // 2.555
  const ox = innerWidth * 0.5 + copingWidth; // 3.15
  const oz = innerDepth * 0.5 + copingWidth; // 2.95
  // Rests cleanly on top of courtyardGround (y=0) and bridges over poolBasin wall gap.
  // Underside sits at y = 0.0 (visible cleanly on the 4.5cm overhang above -0.12 water).
  const y0 = 0.0;
  const bevel = 0.022;

  // North coping strip (full outer X span)
  g.addTopBeveledBox(-ox, y0, -oz, ox, copingTopY, -iz, bevel, { uvScale: 0.75 });
  // South coping strip (full outer X span)
  g.addTopBeveledBox(-ox, y0, iz, ox, copingTopY, oz, bevel, { uvScale: 0.75 });
  // West coping strip (between north & south strips)
  g.addTopBeveledBox(-ox, y0, -iz, -ix, copingTopY, iz, bevel, {
    uvScale: 0.75,
    skipFaces: { negZ: true, posZ: true },
  });
  // East coping strip (between north & south strips)
  g.addTopBeveledBox(ix, y0, -iz, ox, copingTopY, iz, bevel, {
    uvScale: 0.75,
    skipFaces: { negZ: true, posZ: true },
  });

  return unwrapMesh(g.build(MATERIAL_REFS.graniteStone, MESH_KEYS.poolCoping), MESH_KEYS.poolCoping);
}

function buildPoolWaterSurface(): MeshAsset {
  const g = new GeometryBuilder();
  // Inset 0.015m inside the 5.6m x 5.2m inner basin walls to prevent edge z-fighting.
  const w = ZONE_A.pool.innerWidth - 0.03;
  const d = ZONE_A.pool.innerDepth - 0.03;
  const segX = 32;
  const segZ = 32;
  const start = g.vertexCount;

  for (let iz = 0; iz <= segZ; iz++) {
    const fz = iz / segZ;
    const z = (fz - 0.5) * d;
    for (let ix = 0; ix <= segX; ix++) {
      const fx = ix / segX;
      const x = (fx - 0.5) * w;
      g.addVertex([x, 0, z], [0, 1, 0], [fx * w, fz * d]);
    }
  }
  const stride = segX + 1;
  for (let iz = 0; iz < segZ; iz++) {
    for (let ix = 0; ix < segX; ix++) {
      const a = start + iz * stride + ix;
      const b = a + 1;
      const c = a + stride + 1;
      const dIdx = a + stride;
      g.addTriangle(a, dIdx, c, [0, 1, 0]);
      g.addTriangle(a, c, b, [0, 1, 0]);
    }
  }

  return unwrapMesh(
    g.build(MATERIAL_REFS.poolWater, MESH_KEYS.poolWaterSurface),
    MESH_KEYS.poolWaterSurface,
  );
}

function buildPoolPedestal(): MeshAsset {
  const g = new GeometryBuilder();
  const h = ZONE_A.pool.pedestalHeight; // 1.38m (local y=0 at floorY=-1.2 -> top at Y=+0.18)

  // Single continuous watertight revolution profile (omits hidden floor-contact disc at y=0)
  const profile: Vec2[] = [
    [0.84, 0.0],
    [0.84, 0.32],
    [0.80, 0.36],
    [0.64, 0.36],
    [0.64, 0.90],
    [0.60, 0.94],
    [0.48, 0.94],
    [0.48, h - 0.09],
    [0.52, h - 0.07],
    [0.52, h - 0.02],
    [0.49, h],
    [0.0, h],
  ];
  g.addLatheY(0, 0, profile, 40, 0.8);

  return unwrapMesh(g.build(MATERIAL_REFS.graniteStone, MESH_KEYS.poolPedestal), MESH_KEYS.poolPedestal);
}

function buildPoolTiltedRing(): MeshAsset {
  const g = new GeometryBuilder();
  const { tiltedRingMajorRadius: R, tiltedRingTubeRadius: r } = ZONE_A.pool;
  // Centered at local [0, 0, 0] in XZ plane so Transform rotation applies cleanly.
  g.addTorus(0, 0, 0, R, r, 'xz', 56, 24);

  // Two sculptural machined collar accents sitting cleanly proud outside tubeRadius (gap > 16mm)
  for (const sign of [-1, 1] as const) {
    g.addMachinedRing(sign * R, 0, 0, r + 0.026, 0.018, 0.064, 0.005, 'xy', 20);
  }

  return unwrapMesh(g.build(MATERIAL_REFS.brushedGold, MESH_KEYS.poolTiltedRing), MESH_KEYS.poolTiltedRing);
}

// Shared exact niche/frame seam constants so brickWallBody and brickWallFrame
// partition 3D space cleanly with ZERO overlapping volumes or coplanar faces.
const BRICK_PLINTH_H = 0.28;
const BRICK_NICHE_Y0 = 0.65;
const BRICK_NICHE_Y1 = BRICK_NICHE_Y0 + ZONE_A.brickWall.nicheHeight; // 3.75
const BRICK_TRIM_W = 0.12;
const BRICK_OPENING_HW = ZONE_A.brickWall.nicheWidth * 0.5 + BRICK_TRIM_W; // 2.02
const BRICK_OPENING_Y0 = BRICK_NICHE_Y0 - BRICK_TRIM_W; // 0.53
const BRICK_OPENING_Y1 = BRICK_NICHE_Y1 + BRICK_TRIM_W; // 3.87

function buildBrickWallBody(): MeshAsset {
  const g = new GeometryBuilder();
  const { width, height, thickness, nicheDepth } = ZONE_A.brickWall;
  const hw = width * 0.5; // 2.6
  const hz = thickness * 0.5; // 0.25
  const backFrontZ = hz - nicheDepth; // +0.11 (clean flat recessed projection surface)

  // 1. Solid rear masonry core starting cleanly at y = BRICK_PLINTH_H (zero overlap with stone plinth)
  //    and ending cleanly at y = height (top face skipped under stone coping cap).
  g.addBoxBounds(-hw, BRICK_PLINTH_H, -hz, hw, height, backFrontZ, {
    uvScale: 1.0,
    skipFaces: { negY: true, posY: true },
  });

  // 2. Protruding front architectural brick surround (z in [+0.11, +0.25]) leaving an EXACT
  //    rough opening [+/-2.02, 0.53..3.87] for brickWallFrame — ZERO overlap, ZERO coplanar reveals!
  // Left pier (x in [-2.6, -2.02])
  g.addBoxBounds(-hw, BRICK_PLINTH_H, backFrontZ, -BRICK_OPENING_HW, height, hz, {
    uvScale: 1.0,
    skipFaces: { negY: true, posY: true, negZ: true, posX: true },
  });
  // Right pier (x in [+2.02, +2.6])
  g.addBoxBounds(BRICK_OPENING_HW, BRICK_PLINTH_H, backFrontZ, hw, height, hz, {
    uvScale: 1.0,
    skipFaces: { negY: true, posY: true, negZ: true, negX: true },
  });
  // Lower dado below frame sill (y in [0.28, 0.53])
  g.addBoxBounds(-BRICK_OPENING_HW, BRICK_PLINTH_H, backFrontZ, BRICK_OPENING_HW, BRICK_OPENING_Y0, hz, {
    uvScale: 1.0,
    skipFaces: { negY: true, posY: true, negZ: true, negX: true, posX: true },
  });
  // Upper entablature above frame lintel (y in [3.87, 4.40])
  g.addBoxBounds(-BRICK_OPENING_HW, BRICK_OPENING_Y1, backFrontZ, BRICK_OPENING_HW, height, hz, {
    uvScale: 1.0,
    skipFaces: { negY: true, posY: true, negZ: true, negX: true, posX: true },
  });

  // 3. Subtle protruding relief header brick courses strictly within the outer piers
  //    (x in [-2.54, -2.10] and [+2.10, +2.54], clearing the frame by >= 8cm!).
  const reliefCols = [-2.42, -2.18, 2.18, 2.42];
  for (let row = 0; row < 10; row++) {
    const y0 = 0.44 + row * 0.38;
    const y1 = y0 + 0.14;
    for (const cx of reliefCols) {
      const stagger = (row % 2) * 0.03 * Math.sign(cx);
      const bx0 = Math.max(-hw + 0.03, Math.min(hw - 0.03, cx - 0.09 + stagger));
      const bx1 = Math.max(-hw + 0.03, Math.min(hw - 0.03, cx + 0.09 + stagger));
      if (bx1 > -BRICK_OPENING_HW - 0.03 && bx0 < BRICK_OPENING_HW + 0.03) continue;
      g.addBoxBounds(bx0, y0, hz, bx1, y1, hz + 0.032, {
        uvScale: 1.0,
        skipFaces: { negZ: true },
      });
    }
  }

  return unwrapMesh(g.build(MATERIAL_REFS.redBrick, MESH_KEYS.brickWallBody), MESH_KEYS.brickWallBody);
}

function buildBrickWallFrame(): MeshAsset {
  const g = new GeometryBuilder();
  const { width, height, thickness, nicheWidth, nicheDepth } = ZONE_A.brickWall;
  const hw = width * 0.5; // 2.6
  const hz = thickness * 0.5; // 0.25
  const nhw = nicheWidth * 0.5; // 1.9
  const backZ = hz - nicheDepth; // +0.11

  // 1. Protruding granite base plinth resting flush on courtyardGround y = 0.0 (negY skipped)
  g.addTopBeveledBox(-hw - 0.09, 0.0, -hz - 0.06, hw + 0.09, BRICK_PLINTH_H, hz + 0.06, 0.025, {
    uvScale: 0.75,
    skipFaces: { negY: true },
  });

  // 2. Protruding granite top coping cornice sitting cleanly atop y = height (negY skipped)
  g.addTopBeveledBox(-hw - 0.14, height, -hz - 0.09, hw + 0.14, height + 0.22, hz + 0.09, 0.04, {
    uvScale: 0.75,
    skipFaces: { negY: true },
  });

  // 3. Stone picture-frame molding cleanly seated INSIDE the brick wall's [+/-2.02, 0.53..3.87]
  //    rough opening and projecting boldly proud of the +0.25 brick face out to z = +0.305!
  //    negZ skipped at backZ (+0.11) so ZERO coplanar face against the brick niche back!
  const trimFrontZ = hz + 0.055; // +0.305 (5.5cm proud of brick piers)
  const sillFrontZ = hz + 0.075; // +0.325 (7.5cm architectural sill ledge)

  // Bottom sill (full outer frame width [-2.02, +2.02], y in [0.53, 0.65])
  g.addTopBeveledBox(-BRICK_OPENING_HW, BRICK_OPENING_Y0, backZ, BRICK_OPENING_HW, BRICK_NICHE_Y0, sillFrontZ, 0.02, {
    uvScale: 0.8,
    skipFaces: { negZ: true },
  });
  // Top lintel (full outer frame width [-2.02, +2.02], y in [3.75, 3.87])
  g.addTopBeveledBox(-BRICK_OPENING_HW, BRICK_NICHE_Y1, backZ, BRICK_OPENING_HW, BRICK_OPENING_Y1, trimFrontZ + 0.012, 0.02, {
    uvScale: 0.8,
    skipFaces: { negZ: true },
  });
  // Left jamb (strictly between sill top 0.65 and lintel bottom 3.75, x in [-2.02, -1.90])
  g.addBoxBounds(-BRICK_OPENING_HW, BRICK_NICHE_Y0, backZ, -nhw, BRICK_NICHE_Y1, trimFrontZ, {
    uvScale: 0.8,
    skipFaces: { negY: true, posY: true, negZ: true },
  });
  // Right jamb (strictly between sill top 0.65 and lintel bottom 3.75, x in [+1.90, +2.02])
  g.addBoxBounds(nhw, BRICK_NICHE_Y0, backZ, BRICK_OPENING_HW, BRICK_NICHE_Y1, trimFrontZ, {
    uvScale: 0.8,
    skipFaces: { negY: true, posY: true, negZ: true },
  });

  return unwrapMesh(g.build(MATERIAL_REFS.graniteStone, MESH_KEYS.brickWallFrame), MESH_KEYS.brickWallFrame);
}

function buildWoodDeck(): MeshAsset {
  const g = new GeometryBuilder();
  const { width, depth, topY, plankCount } = ZONE_A.woodDeck;
  const hw = width * 0.5; // 2.8
  const hd = depth * 0.5; // 2.3
  const fasciaW = 0.085;
  const plankThick = 0.055;
  const subTopY = topY - plankThick; // 0.195

  // Recessed solid sub-deck backing strictly INSIDE the perimeter fascia (zero overlap!)
  g.addBoxBounds(-hw + fasciaW, 0.0, -hd + fasciaW, hw - fasciaW, subTopY, hd - fasciaW, {
    uvScale: 1.0,
    skipFaces: { negY: true, negX: true, posX: true, negZ: true, posZ: true },
  });

  // Perimeter mitered fascia border sitting flush on courtyardGround y = 0.0 (negY skipped)
  g.addTopBeveledBox(-hw, 0.0, -hd, hw, topY, -hd + fasciaW, 0.01, {
    uvScale: 1.0,
    skipFaces: { negY: true },
  });
  g.addTopBeveledBox(-hw, 0.0, hd - fasciaW, hw, topY, hd, 0.01, {
    uvScale: 1.0,
    skipFaces: { negY: true },
  });
  g.addTopBeveledBox(-hw, 0.0, -hd + fasciaW, -hw + fasciaW, topY, hd - fasciaW, 0.01, {
    uvScale: 1.0,
    skipFaces: { negY: true, negZ: true, posZ: true },
  });
  g.addTopBeveledBox(hw - fasciaW, 0.0, -hd + fasciaW, hw, topY, hd - fasciaW, 0.01, {
    uvScale: 1.0,
    skipFaces: { negY: true, negZ: true, posZ: true },
  });

  // 22 individual slatted beveled timber planks running along X
  const innerZ0 = -hd + fasciaW + 0.006;
  const innerZ1 = hd - fasciaW - 0.006;
  const innerSpanZ = innerZ1 - innerZ0;
  const gap = 0.009;
  const plankW = (innerSpanZ - gap * (plankCount - 1)) / plankCount;
  const plankX0 = -hw + fasciaW + 0.005;
  const plankX1 = hw - fasciaW - 0.005;

  for (let i = 0; i < plankCount; i++) {
    const pz0 = innerZ0 + i * (plankW + gap);
    const pz1 = pz0 + plankW;
    const uvShiftU = ((i * 0.37) % 1.0) * 1.4;
    const uvShiftV = ((i * 0.19) % 1.0) * 0.5;
    g.addTopBeveledBox(plankX0, subTopY, pz0, plankX1, topY, pz1, 0.007, {
      uvScale: 1.0,
      uvOffset: [uvShiftU, uvShiftV],
      skipFaces: { negY: true },
    });
  }

  return unwrapMesh(g.build(MATERIAL_REFS.woodDeck, MESH_KEYS.woodDeck), MESH_KEYS.woodDeck);
}

function buildWoodTorus(): MeshAsset {
  const g = new GeometryBuilder();
  const majorR = 0.38;
  const tubeR = 0.11;
  // Low machined circular base cradle resting cleanly on wood deck (capBottom=false)
  g.addCylinderY(0, 0, 0, 0.05, 0.24, 0.21, 32, { uvScale: 1.5, capBottom: false });
  // Upright sculptural brushed-gold torus resting into cradle
  g.addTorus(0, majorR + tubeR + 0.02, 0, majorR, tubeR, 'xy', 56, 28);

  return unwrapMesh(g.build(MATERIAL_REFS.brushedGold, MESH_KEYS.woodTorus), MESH_KEYS.woodTorus);
}

function buildCeramicVase(): MeshAsset {
  const g = new GeometryBuilder();
  // Smooth continuous revolution profile from base rim -> outer wall -> rolled lip -> recessed interior
  // (omits hidden bottom disc on deck at y = 0 to keep zero coplanar floor contact).
  const profile: Vec2[] = [
    [0.165, 0.0],
    [0.18, 0.025],
    [0.175, 0.06],
    [0.23, 0.16],
    [0.285, 0.30],
    [0.305, 0.44],
    [0.285, 0.58],
    [0.215, 0.69],
    [0.135, 0.77],
    [0.118, 0.83],
    [0.145, 0.89],
    [0.162, 0.915],
    [0.148, 0.93],
    [0.125, 0.922],
    [0.102, 0.86],
    [0.098, 0.72],
    [0.0, 0.71],
  ];
  g.addLatheY(0, 0, profile, 48, 1.2);

  return unwrapMesh(g.build(MATERIAL_REFS.ceramicVase, MESH_KEYS.ceramicVase), MESH_KEYS.ceramicVase);
}

function buildObsidianSphere(): MeshAsset {
  const g = new GeometryBuilder();
  const radius = 0.36;
  // Sphere tangent to y = 0 so placing at deck topY rests cleanly flush
  g.addSphere(0, radius, 0, radius, 48, 32);

  return unwrapMesh(g.build(MATERIAL_REFS.obsidianGloss, MESH_KEYS.obsidianSphere), MESH_KEYS.obsidianSphere);
}

export function buildZoneAMeshes(): Record<string, MeshAsset> {
  return {
    [MESH_KEYS.poolBasin]: buildPoolBasin(),
    [MESH_KEYS.poolCoping]: buildPoolCoping(),
    [MESH_KEYS.poolWaterSurface]: buildPoolWaterSurface(),
    [MESH_KEYS.poolPedestal]: buildPoolPedestal(),
    [MESH_KEYS.poolTiltedRing]: buildPoolTiltedRing(),
    [MESH_KEYS.brickWallBody]: buildBrickWallBody(),
    [MESH_KEYS.brickWallFrame]: buildBrickWallFrame(),
    [MESH_KEYS.woodDeck]: buildWoodDeck(),
    [MESH_KEYS.woodTorus]: buildWoodTorus(),
    [MESH_KEYS.ceramicVase]: buildCeramicVase(),
    [MESH_KEYS.obsidianSphere]: buildObsidianSphere(),
  };
}
