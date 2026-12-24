import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  computeTangentVec4,
  meshAttributeLayout,
  packInterleavedVertexAttributes,
} from '../../../../packages/geometry/dist/index.mjs';
import { buildClusterLod } from '../../../../packages/import/dist/index.mjs';
import {
  buildClusterLodStreamingPackage,
  decodeClusterLodBin,
  decodeClusterLodDetailPage,
  decodeClusterLodRootPack,
} from '../../../../packages/pack/dist/index.mjs';
import { computeDetailPageReservationBytes } from '../../../../packages/render-kernel/dist/index.mjs';
import { createChalet, chaletAtlas } from './chalet.mjs';
import { triangleHeight } from './landscape.mjs';

const siteDataDir = resolve(process.argv[2] ?? 'dist/data');
const manifestOut = process.argv[3] ? resolve(process.argv[3]) : undefined;
mkdirSync(siteDataDir, { recursive: true });

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const align4 = (raw) => (raw <= 0 ? 0 : Math.max(16, (raw + 3) & ~3));

function estimateFootprint(rootPack) {
  const rvc = rootPack.rootVertexCount;
  const rootVb = align4(rvc * 12) + align4(rvc * 28) + align4(rvc * 8);
  const rootFb = (rootPack.rootFallbackIndices ?? rootPack.rootIndices).byteLength;
  const rootMesh = rootVb + (rootFb > 0 ? align4(rootFb) : 0);
  const rootTable =
    align4(Math.max(32, rootPack.groupCount * 32)) +
    align4(rootPack.rootClusters.length * 32) +
    align4(Math.max(16, rootPack.inputs.byteLength)) +
    align4(rootPack.rootIndices.byteLength) +
    align4(rootFb);
  const rootGpuBytes = rootMesh + rootTable;
  let detailDelta = 0;
  for (const d of rootPack.pageDirectory) {
    detailDelta += computeDetailPageReservationBytes(d, rootPack.vertexStrideBytes, true);
  }
  let fullLeafIndexCount = 0;
  for (const c of rootPack.clusters) {
    if (c.producer === 0) fullLeafIndexCount += c.indexCount;
  }
  const fullFbBytes = align4(fullLeafIndexCount * 4);
  const extraFallbackBytes = 2 * Math.max(0, fullFbBytes - align4(rootFb));
  return { rootGpuBytes, fullDetailGpuBytes: rootGpuBytes + detailDelta + extraFallbackBytes };
}

function addClosedLatheBody(pos, norm, uv, targetIdx, cx, cy, cz, scale, rings, radialSegs) {
  const bottomIdx = pos.length / 3;
  pos.push(cx, cy + rings[0].y * scale, cz);
  norm.push(0, -1, 0);
  uv.push(0.5, 0);

  const ringStarts = [];
  for (let ri = 1; ri < rings.length - 1; ri++) {
    const start = pos.length / 3;
    ringStarts.push(start);
    const { y, r, v } = rings[ri];
    const dy = (rings[ri + 1].y - rings[ri - 1].y) * scale;
    const dr = (rings[ri + 1].r - rings[ri - 1].r) * scale;
    const len = Math.hypot(dr, dy) || 1;
    const ny = -dr / len;
    const nr = dy / len;
    for (let si = 0; si < radialSegs; si++) {
      const phi = (si * 2 * Math.PI) / radialSegs;
      const c = Math.cos(phi);
      const s = Math.sin(phi);
      const crown = radialSegs === 24;
      const tip = crown && ri % 4 === 2 && si % 2 === 0;
      const wobble = crown
        ? (tip ? 1.16 : 0.92) +
          0.11 * Math.sin(phi * 5 + ri * 0.59) +
          0.06 * Math.sin(phi * 7 - ri * 0.27)
        : 1;
      const drop = tip ? 0.25 + 0.07 * Math.sin(phi * 7 + ri) : 0;
      pos.push(cx + c * r * wobble * scale, cy + (y - drop) * scale, cz + s * r * wobble * scale);
      norm.push(c * nr, ny, s * nr);
      uv.push(si / radialSegs, v);
    }
  }

  const topIdx = pos.length / 3;
  pos.push(cx, cy + rings[rings.length - 1].y * scale, cz);
  norm.push(0, 1, 0);
  uv.push(0.5, 1);

  const firstRing = ringStarts[0];
  for (let si = 0; si < radialSegs; si++) {
    const nextSi = (si + 1) % radialSegs;
    targetIdx.push(bottomIdx, firstRing + nextSi, firstRing + si);
  }
  for (let k = 0; k < ringStarts.length - 1; k++) {
    const r0 = ringStarts[k];
    const r1 = ringStarts[k + 1];
    for (let si = 0; si < radialSegs; si++) {
      const nextSi = (si + 1) % radialSegs;
      targetIdx.push(r0 + si, r0 + nextSi, r1 + si, r1 + si, r0 + nextSi, r1 + nextSi);
    }
  }
  const lastRing = ringStarts[ringStarts.length - 1];
  for (let si = 0; si < radialSegs; si++) {
    const nextSi = (si + 1) % radialSegs;
    targetIdx.push(lastRing + si, lastRing + nextSi, topIdx);
  }
}

function createManifoldConiferGroveMesh(trees, tiers = 5) {
  const pos = [];
  const norm = [];
  const uv = [];
  const trunkIdx = [];
  const crownIdx = [];

  for (const t of trees) {
    const trunkRings = [{ y: 0, r: 0, v: 0 }];
    for (let k = 0; k <= 8; k++) {
      const u = k / 8;
      trunkRings.push({ y: 0.02 + u * 2.3, r: 0.28 * (1 - 0.35 * u), v: u });
    }
    trunkRings.push({ y: 2.35, r: 0, v: 1 });
    addClosedLatheBody(pos, norm, uv, trunkIdx, t.x, t.y, t.z, t.s, trunkRings, 16);

    const crownRings = [{ y: 2.45, r: 0, v: 0 }];
    for (let tier = 0; tier < tiers; tier++) {
      const yBase = 2.5 + tier * 1.55;
      const rMax = 1.94 * (1 - (0.84 * tier) / (tiers - 1));
      for (let sub = 0; sub < 4; sub++) {
        const u = sub / 4;
        const r = sub === 0 ? rMax * 0.42 : rMax * (1 - 0.52 * u);
        crownRings.push({ y: yBase + u * 1.48, r, v: (tier + u) / tiers });
      }
    }
    crownRings.push({ y: 2.5 + tiers * 1.55 + 0.35, r: 0, v: 1 });
    addClosedLatheBody(pos, norm, uv, crownIdx, t.x, t.y, t.z, t.s, crownRings, 24);
  }

  const vCount = pos.length / 3;
  const position = new Float32Array(pos);
  const normal = new Float32Array(norm);
  const uvArr = new Float32Array(uv);
  const indices = new Uint32Array(trunkIdx.length + crownIdx.length);
  indices.set(trunkIdx, 0);
  indices.set(crownIdx, trunkIdx.length);
  const tangent = computeTangentVec4(position, normal, uvArr, indices).unwrap();
  const packed = packInterleavedVertexAttributes(
    { position, normal, uv: uvArr, tangent },
    vCount,
  ).unwrap();
  const aabb = Float32Array.of(Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity);
  for (let i = 0; i < vCount; i++) {
    for (let j = 0; j < 3; j++) {
      aabb[j] = Math.min(aabb[j], position[3 * i + j]);
      aabb[3 + j] = Math.max(aabb[3 + j], position[3 * i + j]);
    }
  }
  return {
    kind: 'mesh',
    attributeStorage: 'interleaved',
    vertices: packed.vertices,
    indices,
    attributes: meshAttributeLayout(packed.projection),
    aabb,
    materialSlots: [{ slotName: 'bark' }, { slotName: 'foliage' }],
    submeshes: [
      {
        indexOffset: 0,
        indexCount: trunkIdx.length,
        materialSlot: 0,
        vertexCount: vCount,
        topology: 'triangle-list',
      },
      {
        indexOffset: trunkIdx.length,
        indexCount: crownIdx.length,
        materialSlot: 1,
        vertexCount: vCount,
        topology: 'triangle-list',
      },
    ],
  };
}

function writeStreamingPackageFromClodBytes(key, clodBytes, targetDetailPages = 3) {
  const decoded = decodeClusterLodBin(clodBytes);
  if (!decoded.ok) throw new Error(`Failed to decode ${key}.clod`);
  const pkg = buildClusterLodStreamingPackage(decoded.value, {
    generation: 1,
    targetDetailPages,
    partitionOrder: 'lod-coarse-first',
  });
  const fxcrName = `${key}.fxcr`;
  writeFileSync(join(siteDataDir, fxcrName), pkg.rootPackBytes);
  const rootPack = decodeClusterLodRootPack(pkg.rootPackBytes).unwrap();
  const est = estimateFootprint(rootPack);

  const pages = [];
  for (let i = 0; i < pkg.detailPageBlobs.length; i++) {
    const blob = pkg.detailPageBlobs[i];
    const pageName = `${key}.page${i}.fxcp`;
    writeFileSync(join(siteDataDir, pageName), blob);
    const pv = decodeClusterLodDetailPage(blob);
    if (!pv.ok) throw new Error(`Failed to decode ${pageName}`);
    pages.push({
      pageId: i,
      fileName: pageName,
      byteLength: blob.byteLength,
      sha256: sha256(blob),
      checksum: pv.value.checksum,
      vertexCount: pv.value.vertexCount,
      indexCount: pv.value.indexCount,
      clusterCount: pv.value.clusters.length,
    });
  }

  return {
    key,
    version: decoded.value.header.version,
    materialSectionCount: decoded.value.header.materialSectionCount,
    faces: decoded.value.fallbackIndices.length / 3,
    levels: decoded.value.header.levelCount,
    clusters: decoded.value.header.clusterCount,
    groups: rootPack.groupCount,
    boundsSphere: rootPack.boundsSphere,
    fxcrFile: fxcrName,
    fxcrBytes: pkg.rootPackBytes.byteLength,
    fxcrSha256: sha256(pkg.rootPackBytes),
    clodBytes: clodBytes.byteLength,
    clodSha256: sha256(clodBytes),
    rootGpuBytes: est.rootGpuBytes,
    fullDetailGpuBytes: est.fullDetailGpuBytes,
    pageCount: pages.length,
    detailFileBytesSum: pages.reduce((acc, p) => acc + p.byteLength, 0),
    pages,
  };
}

const gnd = (x, z) => Number((triangleHeight(x, z) + 0.48).toFixed(3));
const groveGround = (x, z) => Number((triangleHeight(x, z)-0.65).toFixed(3));

const s05Additions = [
  {
    key: 's05_block_a_station',
    category: 'multi',
    zone: 'block-a',
    slotKinds: ['paint', 'stone'],
    mesh: createChalet({
      gridSegments: 32,
      halfWidth: 5.2,
      halfLength: 8.2,
      eaveHeight: 4.8,
      ridgeHeight: 8.2,
    }),
    placements: [
      { pos: [56, gnd(56, -138), -138], scale: 0.99, yaw: 0.08, materialVariant: 'default' },
      { pos: [70, gnd(70, -140), -140], scale: 1.0, yaw: 0.1, materialVariant: 'default' },
      { pos: [102, gnd(102, -134), -134], scale: 1.03, yaw: 0.05, materialVariant: 'swapped' },
      { pos: [117, gnd(117, -135), -135], scale: 1.06, yaw: 0.1, materialVariant: 'default' },
    ],
  },
  {
    key: 's05_block_a_chalet',
    category: 'multi',
    zone: 'block-a',
    slotKinds: ['paint', 'stone'],
    mesh: createChalet({
      gridSegments: 28,
      halfWidth: 3.6,
      halfLength: 4.5,
      eaveHeight: 3.7,
      ridgeHeight: 6.5,
    }),
    placements: [
      { pos: [60, gnd(60, -155), -155], scale: 1.07, yaw: 0.12, materialVariant: 'default' },
      { pos: [71, gnd(71, -156), -156], scale: 1.1, yaw: -0.13, materialVariant: 'swapped' },
      { pos: [96, gnd(96, -153), -153], scale: 1.09, yaw: 0.19, materialVariant: 'default' },
      { pos: [108, gnd(108, -155), -155], scale: 1.1, yaw: -0.13, materialVariant: 'default' },
    ],
  },
  {
    key: 's05_block_b_duplex',
    category: 'multi',
    zone: 'block-b',
    slotKinds: ['paint', 'stone'],
    mesh: createChalet({
      gridSegments: 32,
      halfWidth: 3.9,
      halfLength: 4.8,
      eaveHeight: 4.2,
      ridgeHeight: 7.4,
    }),
    placements: [
      // Hero paired two-tone houses along unobstructed Market Avenue plaza: Instance #0 default, Instance #1 swapped!
      { pos: [74, gnd(74, -178), -178], scale: 1.25, yaw: 0.25, materialVariant: 'default' },
      { pos: [86, gnd(86, -181), -181], scale: 1.25, yaw: 0.25, materialVariant: 'swapped-gold' },
      { pos: [73, gnd(73, -194), -194], scale: 1.12, yaw: 0.2, materialVariant: 'default' },
      { pos: [100, gnd(100, -181), -181], scale: 1.17, yaw: 0.2, materialVariant: 'swapped' },
    ],
  },
  {
    key: 's05_block_b_guildhall',
    category: 'multi',
    zone: 'block-b',
    slotKinds: ['paint', 'stone'],
    mesh: createChalet({
      gridSegments: 36,
      halfWidth: 4.8,
      halfLength: 6.8,
      eaveHeight: 5.2,
      ridgeHeight: 9.0,
    }),
    placements: [
      { pos: [88, gnd(88, -198), -198], scale: 1.1, yaw: 0.12, materialVariant: 'default' },
      { pos: [102, gnd(102, -199), -199], scale: 1.08, yaw: 0.08, materialVariant: 'swapped-gold' },
      { pos: [111, gnd(111, -218), -218], scale: 1.08, yaw: -0.32, materialVariant: 'default' },
    ],
  },
  {
    key: 's05_block_c_manor',
    category: 'multi',
    zone: 'block-c',
    slotKinds: ['paint', 'stone'],
    mesh: createChalet({
      gridSegments: 36,
      halfWidth: 5.0,
      halfLength: 6.2,
      eaveHeight: 5.0,
      ridgeHeight: 8.8,
    }),
    placements: [
      { pos: [124, gnd(124, -206), -206], scale: 1.04, yaw: 0.11, materialVariant: 'default' },
      { pos: [140, gnd(140, -210), -210], scale: 1.05, yaw: -0.24, materialVariant: 'swapped' },
      { pos: [156, gnd(156, -214), -214], scale: 1.1, yaw: 0.07, materialVariant: 'default' },
      { pos: [172, gnd(172, -217), -217], scale: 1.04, yaw: 0.12, materialVariant: 'swapped-gold' },
    ],
  },
  {
    key: 's05_block_c_watchtower',
    category: 'multi',
    zone: 'block-c',
    slotKinds: ['stone', 'paint'],
    mesh: createChalet({
      gridSegments: 28,
      halfWidth: 2.9,
      halfLength: 2.9,
      eaveHeight: 8.5,
      ridgeHeight: 12.6,
    }),
    placements: [
      { pos: [130, gnd(130, -226), -226], scale: 1.2, yaw: 0.1, materialVariant: 'default' },
      { pos: [147, gnd(147, -231), -231], scale: 1.22, yaw: 0.3, materialVariant: 'swapped' },
      { pos: [164, gnd(164, -233), -233], scale: 1.18, yaw: -0.4, materialVariant: 'default' },
    ],
  },
  {
    key: 's05_shadow_conifer_grove',
    category: 'forest',
    zone: 'shadow-ridge',
    slotKinds: ['wood', 'foliage'],
    mesh: createManifoldConiferGroveMesh(
      [
        { x: -3.4, y: 0, z: -2.2, s: 1.15 },
        { x: 3.5, y: 0.15, z: -1.8, s: 1.02 },
        { x: 0.2, y: 0.1, z: 3.3, s: 1.22 },
        { x: -5.7, y: 0.05, z: 4.4, s: 1.3 },
      ],
      5,
    ),
    placements: [
      // Western alpine ridge upstream of directional light [0.84, -0.54, -0.33]:
      // Off-screen (cos < -0.15) during bridge arch passage t=15.6..22s, demanded by shadowView!
      { pos: [-165, groveGround(-165, 65), 65], scale: 2.6, yaw: 0.3, materialVariant: 'default' },
      { pos: [-150, groveGround(-150, 65), 65], scale: 2.5, yaw: 1.4, materialVariant: 'default' },
      { pos: [-180, groveGround(-180, 50), 50], scale: 2.7, yaw: 2.2, materialVariant: 'default' },
      { pos: [-150, groveGround(-150, 50), 50], scale: 2.4, yaw: 0.8, materialVariant: 'default' },
      { pos: [-135, groveGround(-135, 50), 50], scale: 2.4, yaw: -1.1, materialVariant: 'default' },
      { pos: [-165, groveGround(-165, 50), 50], scale: 2.6, yaw: 1.9, materialVariant: 'default' },
    ],
  },
  {
    key: 's05_town_canopy_grove',
    category: 'forest',
    zone: 'block-b',
    slotKinds: ['wood', 'foliage'],
    mesh: createManifoldConiferGroveMesh(
      [
        { x: -3.3, y: 0, z: -2.3, s: 1.05 },
        { x: 3.1, y: 0.1, z: -2.3, s: 0.96 },
        { x: 0.1, y: 0.05, z: 3.4, s: 1.14 },
      ],
      5,
    ),
    placements: [
      { pos: [48, groveGround(48, -175), -175], scale: 1.9, yaw: 0.5, materialVariant: 'default' },
      { pos: [55, groveGround(55, -182), -182], scale: 2.0, yaw: 1.7, materialVariant: 'default' },
      { pos: [119, groveGround(119, -170), -170], scale: 2.1, yaw: -0.6, materialVariant: 'default' },
      { pos: [124, groveGround(124, -185), -185], scale: 1.95, yaw: 2.4, materialVariant: 'default' },
      { pos: [142, groveGround(142, -189), -189], scale: 2.05, yaw: -1.3, materialVariant: 'default' },
      { pos: [163, groveGround(163, -195), -195], scale: 1.85, yaw: 0.9, materialVariant: 'default' },
    ],
  },
];

const baseScene = JSON.parse(readFileSync(join(siteDataDir, 'scene.json'), 'utf8'));
const scenery = JSON.parse(readFileSync(join(siteDataDir, 'scenery.json'), 'utf8'));

const basePackages = [];
for (const entry of baseScene) {
  const clodBytes = new Uint8Array(readFileSync(join(siteDataDir, `${entry.key}.clod`)));
  const pkgInfo = writeStreamingPackageFromClodBytes(entry.key, clodBytes, 3);
  const category = entry.key.startsWith('land_') ? 'land' : entry.key === 'arch' ? 'arch' : 'rock';
  const loc = scenery.loc[entry.key] ?? [];
  basePackages.push({
    ...pkgInfo,
    category,
    zone: category === 'arch' ? 'viaduct' : category === 'rock' ? 'valley-rocks' : 'terrain-grid',
    instanceCount: loc.length / 8,
  });
}

writeFileSync(join(siteDataDir, 'chalet.rgba'), chaletAtlas());
const additionPackages = [];
for (const item of s05Additions) {
  const built = buildClusterLod(item.mesh, {
    sourceKey: `alpine-s05/${item.key}`,
    maxClusterTriangles: 64,
    minClusterTriangles: 32,
    minGroupClusters: 3,
    maxGroupClusters: 6,
  });
  if (!built.ok) {
    throw new Error(`Failed to bake ${item.key}: ${JSON.stringify(built.error)}`);
  }
  writeFileSync(join(siteDataDir, `${item.key}.clod`), built.value.bytes);
  const pkgInfo = writeStreamingPackageFromClodBytes(item.key, built.value.bytes, 3);
  additionPackages.push({
    ...pkgInfo,
    category: item.category,
    zone: item.zone,
    slotKinds: item.slotKinds,
    instanceCount: item.placements.length,
    placements: item.placements,
  });
}

const allPackages = [...basePackages, ...additionPackages];
const totalRootGpuBytes = allPackages.reduce((acc, p) => acc + p.rootGpuBytes, 0);
const totalFullDetailGpuBytes = allPackages.reduce((acc, p) => acc + p.fullDetailGpuBytes, 0);
const totalFxcrDownloadBytes = allPackages.reduce((acc, p) => acc + p.fxcrBytes, 0);
const totalFxcpBytes = allPackages.reduce((acc, p) => acc + p.detailFileBytesSum, 0);
const totalPlacedInstances = allPackages.reduce((acc, p) => acc + p.instanceCount, 0);

// Geometry only. Check actual peak overlap and unmet groups at each tour stop.
// The pressure tier deliberately leaves visible details waiting for space.
const tier1BudgetBytes = 106 * 1024 * 1024;
const tier2BudgetBytes = 24 * 1024 * 1024;

// 3-way forest representation comparison summary (design L115)
const spruceSet = scenery.sets.find((s) => s.key === 'spruce');
const woodlandSet = scenery.sets.find((s) => s.key === 'woodland');
const ridgeSet = scenery.sets.find((s) => s.key === 'ridge');
const spruceCount = (scenery.loc.spruce?.length ?? 0) / 8;
const woodlandCount = (scenery.loc.woodland?.length ?? 0) / 8;
const ridgeCount = (scenery.loc.ridge?.length ?? 0) / 8;
const mergedOrdinaryVertexBytes =
  (spruceCount * spruceSet.vertices +
    woodlandCount * woodlandSet.vertices +
    ridgeCount * ridgeSet.vertices) *
  48;
const mergedOrdinaryIndexBytes =
  (spruceCount * spruceSet.indices +
    woodlandCount * woodlandSet.indices +
    ridgeCount * ridgeSet.indices) *
  4;
const sharedProtoGpuBytes =
  (spruceSet.vertices + woodlandSet.vertices + ridgeSet.vertices) * 48 +
  (spruceSet.indices + woodlandSet.indices + ridgeSet.indices) * 4;
const clusteredGroves = additionPackages.filter((p) => p.category === 'forest');

const s05SceneRuntime = {
  version: 1,
  tier1BudgetBytes,
  tier2BudgetBytes,
  totals: {
    uniqueStreamedAssets: allPackages.length,
    totalDetailPages: allPackages.reduce((acc, p) => acc + p.pageCount, 0),
    placedStreamedInstances: totalPlacedInstances,
    rootGpuBytes: totalRootGpuBytes,
    fullDetailDeduplicatedGpuBytes: totalFullDetailGpuBytes,
    overBudgetRatioTier1: Number((totalFullDetailGpuBytes / tier1BudgetBytes).toFixed(3)),
    overBudgetRatioTier2: Number((totalFullDetailGpuBytes / tier2BudgetBytes).toFixed(3)),
    totalFxcrDownloadBytes,
    totalFxcpCatalogBytes: totalFxcpBytes,
  },
  forestComparison: {
    totalBackgroundTrees: scenery.trees,
    mergedSpatialCellOrdinary: {
      treeInstances: spruceCount + woodlandCount + ridgeCount,
      expandedVertexAndIndexBytes: mergedOrdinaryVertexBytes + mergedOrdinaryIndexBytes,
      cullingGranularity: '105m-spatial-stand-cell',
      canopySilhouetteNote:
        'preserves background alpine forest volume without per-tree draw overhead',
    },
    sharedPrototypeInstancing: {
      uniquePrototypes: 3,
      prototypeGeometryBytes: sharedProtoGpuBytes,
      instanceTransformRecords: spruceCount + woodlandCount + ridgeCount,
      cullingGranularity: 'per-tree-instance',
      canopySilhouetteNote: 'lowest static vertex memory but 12,084 per-instance transforms/draws',
    },
    clusteredMultiMaterialGroves: {
      uniquePrototypes: clusteredGroves.length,
      placedGroveInstances: clusteredGroves.reduce((a, g) => a + g.instanceCount, 0),
      rootGpuBytes: clusteredGroves.reduce((a, g) => a + g.rootGpuBytes, 0),
      fullDetailGpuBytes: clusteredGroves.reduce((a, g) => a + g.fullDetailGpuBytes, 0),
      cullingGranularity: 'per-64-tri-cluster-main-and-shadow-views',
      canopySilhouetteNote:
        'closed-manifold tiered whorls preserve near-camera crown needles and off-screen shadow silhouettes while coarsening distant stands smoothly',
    },
  },
  baseKeys: basePackages.map((p) => ({
    key: p.key,
    category: p.category,
    zone: p.zone,
    pageCount: p.pageCount,
    fxcrBytes: p.fxcrBytes,
    rootGpuBytes: p.rootGpuBytes,
    fullDetailGpuBytes: p.fullDetailGpuBytes,
    boundsSphere: p.boundsSphere,
  })),
  additions: additionPackages.map((p) => ({
    key: p.key,
    category: p.category,
    zone: p.zone,
    slotKinds: p.slotKinds,
    faces: p.faces,
    pageCount: p.pageCount,
    fxcrBytes: p.fxcrBytes,
    rootGpuBytes: p.rootGpuBytes,
    fullDetailGpuBytes: p.fullDetailGpuBytes,
    boundsSphere: p.boundsSphere,
    placements: p.placements,
  })),
};

writeFileSync(join(siteDataDir, 's05-scene.json'), JSON.stringify(s05SceneRuntime, null, 2));

if (manifestOut) {
  mkdirSync(resolve(manifestOut, '..'), { recursive: true });
  writeFileSync(
    manifestOut,
    JSON.stringify(
      {
        ...s05SceneRuntime,
        packages: allPackages,
      },
      null,
      2,
    ),
  );
}

console.log(
  `S05 Bake Complete: uniqueAssets=${allPackages.length} pages=${s05SceneRuntime.totals.totalDetailPages} instances=${totalPlacedInstances} R=${(totalRootGpuBytes / 1048576).toFixed(2)}MiB F=${(totalFullDetailGpuBytes / 1048576).toFixed(2)}MiB B_tier1=${(tier1BudgetBytes / 1048576).toFixed(2)}MiB ratio=${s05SceneRuntime.totals.overBudgetRatioTier1}x`,
);
