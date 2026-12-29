import { createBoxGeometry, meshFromInterleaved } from '@forgeax/engine/geometry';
import { AssetGuid } from '@forgeax/engine/pack/guid';
import { definePack, definePackageId } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import { ok } from '@forgeax/engine/types';
import { buildWaterPackOutputs, type WaterBodySourceInput } from '@forgeax/engine/water';
import { WALL_BASE_FX } from './camera-controller.ts';
import { lakeShoreMeshes, lakeBasinMesh, lakeDepth, shoreline } from './lake.ts';
import { SLW_LAKE_BOUNDS } from './terrain.ts';

export const terrainPackage = definePackageId('019a50a5-0000-7000-8000-000000000002');

export const terrainKeys = {
  ground: 'mesh/ground',
  mountainRange: 'mesh/mountain-range',
  lakeBed: 'mesh/lake-bed',
  conifers: 'mesh/lakeside-pines',
  rocks: 'mesh/lakeside-stones',
  conifersMaterial: 'material/lakeside-pines',
  rocksMaterial: 'material/lakeside-stones',
  glassTower: 'mesh/glass-tower',
  glassMonolith: 'mesh/glass-monolith',
  silhouetteSpire: 'mesh/silhouette-spire',
  beaconTower: 'mesh/beacon-tower',
  mountainMaterial: 'material/mountain',
  lakeBedMaterial: 'material/lake-bed',
  glassTowerMaterial: 'material/glass-tower',
  spireMaterial: 'material/silhouette-spire',
  waterZone: 'zone/slw-lake',
  waterWaves: 'waves/slw-lake',
  waterLake: 'body/slw-lake',
} as const;

const guid = (key: string) => AssetGuid.derive(terrainPackage, key);
const guidStr = (key: string) => AssetGuid.format(guid(key));

export const terrainRefs = Object.freeze(
  Object.fromEntries(
    Object.entries(terrainKeys).map(([name, key]) => [name, { $asset: guidStr(key) }]),
  ) as { readonly [K in keyof typeof terrainKeys]: { readonly $asset: string } },
);

type Vec3 = readonly [number, number, number];

function pushFlatTriangle(
  verts: number[],
  indices: number[],
  a: Vec3,
  b: Vec3,
  c: Vec3,
  uvFor: (p: Vec3) => readonly [number, number],
): void {
  const ux = b[0] - a[0];
  const uy = b[1] - a[1];
  const uz = b[2] - a[2];
  const vx = c[0] - a[0];
  const vy = c[1] - a[1];
  const vz = c[2] - a[2];
  let nx = uy * vz - uz * vy;
  let ny = uz * vx - ux * vz;
  let nz = ux * vy - uy * vx;
  const len = Math.hypot(nx, ny, nz) || 1;
  nx /= len;
  ny /= len;
  nz /= len;
  const base = verts.length / 8;
  for (const p of [a, b, c]) {
    const [u, v] = uvFor(p);
    verts.push(p[0], p[1], p[2], nx, ny, nz, u, v);
  }
  indices.push(base, base + 1, base + 2);
}

function groundMeshWithLakeOpening() {
  // All strips use SimBlank local metres. Only the lake bounds start in world space.
  const E = 10_000;
  const minX = SLW_LAKE_BOUNDS.minX - WALL_BASE_FX[0],
    maxX = SLW_LAKE_BOUNDS.maxX - WALL_BASE_FX[0];
  const minZ = SLW_LAKE_BOUNDS.minZ - WALL_BASE_FX[2],
    maxZ = SLW_LAKE_BOUNDS.maxZ - WALL_BASE_FX[2];
  const quads: readonly [number, number, number, number][] = [
    [-E, -E, E, minZ],
    [-E, maxZ, E, E],
    [-E, minZ, minX, maxZ],
    [maxX, minZ, E, maxZ],
  ];
  const verts = new Float32Array(quads.length * 4 * 8);
  const indices = new Uint16Array(quads.length * 6);
  quads.forEach(([x0, z0, x1, z1], qi) => {
    const corners: readonly [number, number][] = [
      [x0, z1],
      [x1, z1],
      [x1, z0],
      [x0, z0],
    ];
    corners.forEach(([cx, cz], ci) => {
      const base = (qi * 4 + ci) * 8;
      verts[base + 0] = cx;
      verts[base + 1] = 0;
      verts[base + 2] = cz;
      verts[base + 3] = 0;
      verts[base + 4] = 1;
      verts[base + 5] = 0;
      verts[base + 6] = cx;
      verts[base + 7] = cz;
    });
    const v0 = qi * 4;
    const ib = qi * 6;
    indices[ib + 0] = v0 + 0;
    indices[ib + 1] = v0 + 1;
    indices[ib + 2] = v0 + 2;
    indices[ib + 3] = v0 + 0;
    indices[ib + 4] = v0 + 2;
    indices[ib + 5] = v0 + 3;
  });
  return meshFromInterleaved(verts, indices);
}

function distantMountainRangeMesh() {
  const peaks = [
    { cx: 7800, cz: 3600, radius: 2200, height: 1380 },
    { cx: 9600, cz: 5800, radius: 2900, height: 2120 },
    { cx: 7100, cz: 6900, radius: 2400, height: 1640 },
    { cx: 11500, cz: 8200, radius: 3200, height: 1950 },
    { cx: 4800, cz: 8600, radius: 2100, height: 1180 },
  ] as const;

  const verts: number[] = [];
  const indices: number[] = [];
  const sides = 6;
  const mountainUv = (p: Vec3) => [p[0] * 0.002, p[2] * 0.002] as const;

  for (const peak of peaks) {
    const apex: Vec3 = [peak.cx, peak.height, peak.cz];
    for (let i = 0; i < sides; i++) {
      const a0 = (i / sides) * Math.PI * 2 + 0.25;
      const a1 = ((i + 1) / sides) * Math.PI * 2 + 0.25;
      const r0 = peak.radius * (i % 2 === 0 ? 1.0 : 0.84);
      const r1 = peak.radius * ((i + 1) % 2 === 0 ? 1.0 : 0.84);
      const p0: Vec3 = [peak.cx + Math.cos(a0) * r0, 0, peak.cz + Math.sin(a0) * r0];
      const p1: Vec3 = [peak.cx + Math.cos(a1) * r1, 0, peak.cz + Math.sin(a1) * r1];
      pushFlatTriangle(verts, indices, apex, p1, p0, mountainUv);
    }
  }

  return meshFromInterleaved(new Float32Array(verts), new Uint16Array(indices));
}

function silhouetteSpireMesh() {
  const halfBase = 9.0;
  const shoulderY = 175.0;
  const halfShoulder = 4.2;
  const apexY = 240.0;
  const verts: number[] = [];
  const indices: number[] = [];
  const spireUv = (p: Vec3) => [p[0] * 0.1, p[1] * 0.05] as const;

  const bCorners: readonly Vec3[] = [
    [-halfBase, 0, halfBase],
    [halfBase, 0, halfBase],
    [halfBase, 0, -halfBase],
    [-halfBase, 0, -halfBase],
  ];
  const sCorners: readonly Vec3[] = [
    [-halfShoulder, shoulderY, halfShoulder],
    [halfShoulder, shoulderY, halfShoulder],
    [halfShoulder, shoulderY, -halfShoulder],
    [-halfShoulder, shoulderY, -halfShoulder],
  ];
  const apex: Vec3 = [0, apexY, 0];

  for (let i = 0; i < 4; i++) {
    const next = (i + 1) % 4;
    const b0 = bCorners[i]!;
    const b1 = bCorners[next]!;
    const s0 = sCorners[i]!;
    const s1 = sCorners[next]!;
    pushFlatTriangle(verts, indices, b0, b1, s1, spireUv);
    pushFlatTriangle(verts, indices, b0, s1, s0, spireUv);
    pushFlatTriangle(verts, indices, s0, s1, apex, spireUv);
  }

  return meshFromInterleaved(new Float32Array(verts), new Uint16Array(indices));
}

const lakeSplinePoint = (inputKey: number, x: number, z: number) => ({
  inputKey,
  interpolationMode: 'linear' as const,
  positionM: [x, 0, z] as const,
  arriveTangentM: [0, 0, 0] as const,
  leaveTangentM: [0, 0, 0] as const,
  rotationQuat: [0, 0, 0, 1] as const,
  up: [0, 1, 0] as const,
  rollAngle: 0,
  angleUnit: 'degrees' as const,
  widthM: 8,
  depthM: lakeDepth,
  velocityMPerSec: 0,
  audioIntensity: 0,
});

export default definePack({
  schemaVersion: '2.0.0',
  packageId: terrainPackage,
  async build(ctx) {
    const packageId = ctx?.packageId ?? terrainPackage;
    const readByGuid = ctx?.readByGuid ?? (() => undefined);
    const { surfaceY } = SLW_LAKE_BOUNDS;
    const lakeBody: WaterBodySourceInput = {
      kind: 'water-body',
      type: 'lake',
      zoneGuid: guidStr(terrainKeys.waterZone),
      baseHeightM: surfaceY,
      overlapPriority: 1,
      materialOverrides: {
        waterRoughness: 0.024,
        waterFresnelRoughness: 0.015,
        refractionNear: 1.08,
        refractionFar: 1.02,
        nearNormalStrength: 0.036,
        distantNormalStrength: 0.024,
        distantNormalStrengthB: 0.01,
        scatteringColor: [0.12, 0.5, 1],
        scatteringScalePerM: 0.015,
        waterSpecular: 0.25,
        fresnelSpecular: 0.25,
        absorptionScale: 6,
        absorptionDistanceM: [0.65, 1.95, 3.1],
      },
      waveSetGuid: guidStr(terrainKeys.waterWaves),
      targetWaveMaskDepthM: 2.0,
      shapeDilationM: 2,
      flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
      queryFootprint: shoreline,
      spline: {
        closed: true,
        interpolationVersion: 'water-spline/2',
        points: shoreline.map(([x, z], i) => lakeSplinePoint(i, x, z)),
      },
      underwaterSettings: {
        enabled: true,
        priority: 0,
        blendRadiusM: 1,
        blendWeight: 1,
        maxDepthM: lakeDepth,
      },
      collision: { type: 'polygon', enabled: true, channelDepthM: lakeDepth },
    };

    const waterOutputs = await buildWaterPackOutputs(
      {
        [terrainKeys.waterZone]: {
          kind: 'water-zone',
          extentM: { spanXM: 520, spanZM: 520 },
          tileSizeM: 8,
          // One-metre sampling at the nearest level for the 5.5 m ripples.
          tessellationFactor: 3,
          lodScale: 1.6,
          waterInfo: {
            resolution: { widthPx: 512, heightPx: 512 },
            format: 'rgba16f',
            blurRadius: 1,
            localTessellation: false,
          },
        },
        [terrainKeys.waterWaves]: {
          kind: 'water-wave-set',
          waveSource: {
            kind: 'predefined',
            waves: [
              { directionXZ: [0.8, 0.6], wavelengthM: 12, amplitudeM: 0.014, steepness: 0.025 },
              {
                directionXZ: [-0.35, 0.9367],
                wavelengthM: 5.5,
                amplitudeM: 0.005,
                steepness: 0.015,
              },
            ],
          },
          maxWaveHeightM: 0.045,
          timeSource: 'scene-clock',
        },
        [terrainKeys.waterLake]: lakeBody,
      },
      { packageId, readByGuid },
    );
    if (!waterOutputs.ok) return waterOutputs;

    const shore = lakeShoreMeshes();
    return ok({
      ...waterOutputs.value,
      [terrainKeys.rocks]: shore.rocks,
      [terrainKeys.conifers]: shore.conifers,
      [terrainKeys.rocksMaterial]: Materials.standard({
        baseColor: [0.2, 0.185, 0.155, 1],
        roughness: 0.81,
        metallic: 0,
      }),
      [terrainKeys.conifersMaterial]: Materials.standard({
        baseColor: [0.021, 0.068, 0.036, 1],
        roughness: 0.88,
        metallic: 0,
      }),
      [terrainKeys.ground]: groundMeshWithLakeOpening().unwrap(),
      [terrainKeys.mountainRange]: distantMountainRangeMesh().unwrap(),
      [terrainKeys.lakeBed]: lakeBasinMesh().unwrap(),
      [terrainKeys.glassTower]: createBoxGeometry(65, 1450, 65).unwrap(),
      [terrainKeys.glassMonolith]: createBoxGeometry(36, 180, 4).unwrap(),
      [terrainKeys.silhouetteSpire]: silhouetteSpireMesh().unwrap(),
      [terrainKeys.beaconTower]: createBoxGeometry(14, 880, 14).unwrap(),
      [terrainKeys.mountainMaterial]: Materials.standard({
        baseColor: [0.26, 0.28, 0.31, 1],
        roughness: 0.92,
        metallic: 0.02,
      }),
      [terrainKeys.lakeBedMaterial]: Materials.standard({
        surfaceModule: 'vc_ue5::lakeshore',
        parameters: [],
        values: {},
      }),
      [terrainKeys.glassTowerMaterial]: Materials.standard({
        baseColor: [0.58, 0.82, 0.96, 0.44],
        emissive: [0.02, 0.05, 0.09],
        roughness: 0.12,
        metallic: 0.05,
        alphaMode: 'premultiplied',
        renderState: {
          depthWriteEnabled: false,
          blend: {
            color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
            alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
          },
        },
      }),
      [terrainKeys.spireMaterial]: Materials.standard({
        baseColor: [0.12, 0.13, 0.16, 1],
        roughness: 0.65,
        metallic: 0.25,
      }),
    });
  },
});
