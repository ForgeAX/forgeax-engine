import type { MeshAsset } from '@forgeax/engine/types';
import { MATERIAL_REFS, MESH_KEYS } from '../shared/asset-refs.ts';
import { ZONE_C } from '../shared/scene-layout.ts';
import { GeometryBuilder, unwrapMesh } from './procedural-builders.ts';

/**
 * Architectural spotlight housing oriented with local -Z pointing toward the
 * illuminated target (matching ForgeaX `quat.fromLookAt` forward = -Z).
 */
function buildSpotFixtureShell(): MeshAsset {
  const g = new GeometryBuilder();

  // Rear heatsink body (z in [+0.10, +0.19])
  g.addCylinderZ(0, 0, 0.10, 0.19, 0.072, 0.064, 20, false, true);
  // Subtle machined cooling rings cleanly outside rear heatsink
  for (const zFin of [0.125, 0.155, 0.180]) {
    g.addMachinedRing(0, 0, zFin, 0.080, 0.012, 0.010, 0.002, 'xy', 20);
  }

  // Main cylindrical housing barrel (z in [-0.12, +0.10])
  g.addCylinderZ(0, 0, -0.12, 0.10, 0.088, 0.082, 24, true, true);

  // Flared dark baffle snoot opening toward -Z (z in [-0.20, -0.12]) + crisp front lip ring (z in [-0.214, -0.200])
  g.addCylinderZ(0, 0, -0.20, -0.12, 0.102, 0.088, 24, false, false);
  g.addMachinedRing(0, 0, -0.207, 0.100, 0.014, 0.014, 0.003, 'xy', 24);

  // Sleek non-overlapping U-yoke mounting bracket (width +/-0.100m, clear of canopy ribs!)
  g.addBoxBounds(-0.102, -0.014, 0.01, -0.088, 0.014, 0.21, {
    uvScale: 2.0,
    skipFaces: { posZ: true },
  });
  g.addBoxBounds(0.088, -0.014, 0.01, 0.102, 0.014, 0.21, {
    uvScale: 2.0,
    skipFaces: { posZ: true },
  });
  g.addBoxBounds(-0.102, -0.014, 0.21, 0.102, 0.014, 0.236, { uvScale: 2.0 });
  g.addCylinderZ(0, 0, 0.236, 0.295, 0.020, 0.024, 12, false, true);

  return unwrapMesh(
    g.build(MATERIAL_REFS.fixtureHousing, MESH_KEYS.spotFixtureShell),
    MESH_KEYS.spotFixtureShell,
  );
}

/**
 * Glowing accent lens bezel + slender directional indicator arrow pointing along
 * local -Z (strictly clear of `spotFixtureShell`'s flared baffle wall).
 */
function buildSpotFixturePointer(): MeshAsset {
  const g = new GeometryBuilder();

  // Front illuminated lens disc recessed cleanly inside housing mouth (r = 0.068, z in [-0.15, -0.135])
  g.addCylinderZ(0, 0, -0.15, -0.135, 0.068, 0.068, 24, true, false);

  // Slender forward directional pointer shaft & crisp arrowhead pointing toward -Z
  g.addCylinderZ(0, 0, -0.43, -0.15, 0.011, 0.011, 12, false, false);
  // Arrowhead cone: base at z = -0.43 (r = 0.036), sharp tip at z = -0.56 (r = 0)
  g.addCylinderZ(0, 0, -0.56, -0.43, 0.0, 0.036, 16, false, true);

  return unwrapMesh(
    g.build(MATERIAL_REFS.fixtureAccent, MESH_KEYS.spotFixturePointer),
    MESH_KEYS.spotFixturePointer,
  );
}

/**
 * Compact omnidirectional point-light pendant housing centered at local [0, 0, 0].
 */
function buildPointFixtureShell(): MeshAsset {
  const g = new GeometryBuilder();

  // Machined top and bottom polar caps
  g.addCylinderY(0, 0, 0.075, 0.14, 0.072, 0.032, 16);
  g.addCylinderY(0, 0, -0.14, -0.075, 0.032, 0.072, 16);
  // Subtle equatorial ring
  g.addMachinedRing(0, 0, 0, 0.098, 0.014, 0.016, 0.003, 'xz', 20);
  // 4 slender vertical meridian ribs meeting polar caps cleanly at y = +/-0.075
  for (let i = 0; i < 4; i++) {
    const theta = (i / 4) * Math.PI * 2;
    const x = Math.cos(theta) * 0.088;
    const z = Math.sin(theta) * 0.088;
    g.addStrut([x * 0.72, -0.075, z * 0.72], [x, -0.008, z], 0.008, 0.008, 6);
    g.addStrut([x, 0.008, z], [x * 0.72, 0.075, z * 0.72], 0.008, 0.008, 6);
  }

  return unwrapMesh(
    g.build(MATERIAL_REFS.fixtureHousing, MESH_KEYS.pointFixtureShell),
    MESH_KEYS.pointFixtureShell,
  );
}

/**
 * Architectural recessed rectangular area-light frame matching `ZONE_C.eastWindowSize`
 * (`2.4m x 1.6m`), centered at local [0, 0, 0] and facing local -Z.
 */
function buildRectFixtureFrame(): MeshAsset {
  const g = new GeometryBuilder();
  // Inset 0.02m inside ZONE_C.eastWindowSize (2.4m x 1.6m) for a crisp 2cm shadow reveal
  // and zero coplanar contact with galleryShell's east window jambs/sill/lintel.
  const w = ZONE_C.eastWindowSize[0] - 0.04; // 2.36
  const h = ZONE_C.eastWindowSize[1] - 0.04; // 1.56
  const hw = w * 0.5; // 1.2
  const hh = h * 0.5; // 0.8
  const bezel = 0.075;
  const zFront = -0.04;
  const zBack = 0.12;

  // Perimeter architectural frame bezel (non-overlapping corners)
  g.addBoxBounds(-hw, hh - bezel, zFront, hw, hh, zBack, { uvScale: 1.0 });
  g.addBoxBounds(-hw, -hh, zFront, hw, -hh + bezel, zBack, { uvScale: 1.0 });
  g.addBoxBounds(-hw, -hh + bezel, zFront, -hw + bezel, hh - bezel, zBack, {
    uvScale: 1.0,
    skipFaces: { negY: true, posY: true },
  });
  g.addBoxBounds(hw - bezel, -hh + bezel, zFront, hw, hh - bezel, zBack, {
    uvScale: 1.0,
    skipFaces: { negY: true, posY: true },
  });

  // Non-overlapping vertical and split horizontal mullions across the window aperture
  const mullionHalf = 0.011;
  const m1 = -hw * 0.34;
  const m2 = hw * 0.34;
  for (const mx of [m1, m2]) {
    g.addBoxBounds(mx - mullionHalf, -hh + bezel, zFront + 0.01, mx + mullionHalf, hh - bezel, 0.012, {
      uvScale: 1.0,
      skipFaces: { negY: true, posY: true },
    });
  }
  const hSpans: readonly (readonly [number, number])[] = [
    [-hw + bezel, m1 - mullionHalf],
    [m1 + mullionHalf, m2 - mullionHalf],
    [m2 + mullionHalf, hw - bezel],
  ];
  for (const [x0, x1] of hSpans) {
    g.addBoxBounds(x0, -0.012, zFront + 0.01, x1, 0.012, 0.012, {
      uvScale: 1.0,
      skipFaces: { negX: true, posX: true },
    });
  }

  // Closed rear reflector box behind diffuser (z in [0.068, 0.12])
  g.addBoxBounds(-hw + bezel, -hh + bezel, 0.068, hw - bezel, hh - bezel, zBack, {
    uvScale: 1.0,
    skipFaces: { negX: true, posX: true, negY: true, posY: true },
  });

  return unwrapMesh(
    g.build(MATERIAL_REFS.fixtureHousing, MESH_KEYS.rectFixtureFrame),
    MESH_KEYS.rectFixtureFrame,
  );
}

/**
 * Recessed illuminated diffuser panel nested cleanly inside `rectFixtureFrame`,
 * facing local -Z (strictly clear of mullions at z=0.012 and rear box at z=0.068).
 */
function buildRectFixtureDiffuser(): MeshAsset {
  const g = new GeometryBuilder();
  const [w, h] = ZONE_C.eastWindowSize;
  const bezel = 0.092;
  const hw = w * 0.5 - bezel;
  const hh = h * 0.5 - bezel;
  g.addBoxBounds(-hw, -hh, 0.030, hw, hh, 0.052, { uvScale: 0.8 });

  return unwrapMesh(
    g.build(MATERIAL_REFS.fixtureAccent, MESH_KEYS.rectFixtureDiffuser),
    MESH_KEYS.rectFixtureDiffuser,
  );
}

export function buildFixtureMeshes(): Record<string, MeshAsset> {
  return {
    [MESH_KEYS.spotFixtureShell]: buildSpotFixtureShell(),
    [MESH_KEYS.spotFixturePointer]: buildSpotFixturePointer(),
    [MESH_KEYS.pointFixtureShell]: buildPointFixtureShell(),
    [MESH_KEYS.rectFixtureFrame]: buildRectFixtureFrame(),
    [MESH_KEYS.rectFixtureDiffuser]: buildRectFixtureDiffuser(),
  };
}
