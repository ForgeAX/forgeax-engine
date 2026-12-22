import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createBoxGeometry } from '../../../../packages/geometry/dist/index.mjs';
import {
  buildClusterLod,
  compareMultiMaterialSplitVsUnifiedBaseline,
  createTwoToneGabledHouseMesh,
} from '../../../../packages/import/dist/index.mjs';
import { decodeClusterLodBin } from '../../../../packages/pack/dist/index.mjs';

const siteDataDir = resolve(process.argv[2] ?? 'dist/data');
const manifestOut = process.argv[3] ? resolve(process.argv[3]) : undefined;
mkdirSync(siteDataDir, { recursive: true });
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

const houseMesh = createTwoToneGabledHouseMesh({
  gridSegments: 24,
  halfWidth: 2.3,
  halfLength: 2.6,
  eaveHeight: 2.5,
  ridgeHeight: 4.5,
  plinthFlare: 0.16,
});
const houseBuiltRes = buildClusterLod(houseMesh, {
  sourceKey: 'alpine-s04/two-tone-house',
  maxClusterTriangles: 64,
  minClusterTriangles: 32,
  minGroupClusters: 3,
  maxGroupClusters: 6,
});
if (!houseBuiltRes.ok) {
  throw new Error(`Failed to bake two-tone-house.clod: ${houseBuiltRes.error.detail}`);
}
const houseBuilt = houseBuiltRes.value;
const houseDecoded = decodeClusterLodBin(houseBuilt.bytes);
if (!houseDecoded.ok) {
  throw new Error(`Failed to decode two-tone-house.clod: ${houseDecoded.error.detail}`);
}
writeFileSync(join(siteDataDir, 'two-tone-house.clod'), houseBuilt.bytes);

const splitVsUnified = compareMultiMaterialSplitVsUnifiedBaseline(houseMesh, houseDecoded.value);

const boxMesh = createBoxGeometry(1.8, 1.4, 1.8).unwrap();
const pedBuiltRes = buildClusterLod(boxMesh, {
  sourceKey: 'alpine-s04/s04-pedestal',
  maxClusterTriangles: 16,
});
if (!pedBuiltRes.ok) {
  throw new Error(`Failed to bake s04-pedestal.clod: ${pedBuiltRes.error.detail}`);
}
writeFileSync(join(siteDataDir, 's04-pedestal.clod'), pedBuiltRes.value.bytes);

if (manifestOut) {
  mkdirSync(resolve(manifestOut, '..'), { recursive: true });
  writeFileSync(
    manifestOut,
    JSON.stringify(
      {
        twoToneHouse: {
          fileName: 'two-tone-house.clod',
          byteLength: houseBuilt.bytes.byteLength,
          sha256: sha256(houseBuilt.bytes),
          version: houseDecoded.value.header.version,
          materialSectionCount: houseDecoded.value.header.materialSectionCount,
          materialSlots: houseDecoded.value.materialSlots,
          fallbackSubmeshes: houseDecoded.value.fallbackSubmeshes,
          vertexCount: houseDecoded.value.header.vertexCount,
          sourceTriangleCount: houseDecoded.value.fallbackIndices.length / 3,
          clusterCount: houseDecoded.value.header.clusterCount,
          groupCount: houseDecoded.value.header.groupCount,
          levelCount: houseDecoded.value.header.levelCount,
        },
        precedingPedestal: {
          fileName: 's04-pedestal.clod',
          byteLength: pedBuiltRes.value.bytes.byteLength,
          sha256: sha256(pedBuiltRes.value.bytes),
          version: pedBuiltRes.value.asset.header.version,
          sourceTriangleCount: pedBuiltRes.value.asset.fallbackIndices.length / 3,
        },
        splitVsUnifiedBaseline: splitVsUnified,
      },
      null,
      2,
    ),
  );
}
