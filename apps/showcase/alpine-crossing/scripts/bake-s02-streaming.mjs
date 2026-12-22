import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  buildClusterLodStreamingPackage,
  decodeClusterLodBin,
  decodeClusterLodDetailPage,
} from '../../../packages/pack/dist/index.mjs';

const siteDataDir = resolve(process.argv[2] ?? 'dist/data');
const manifestOut = process.argv[3] ? resolve(process.argv[3]) : undefined;
const archClodBytes = new Uint8Array(readFileSync(join(siteDataDir, 'arch.clod')));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

const decoded = decodeClusterLodBin(archClodBytes);
if (!decoded.ok) throw new Error('Failed to decode arch.clod');

const pkg = buildClusterLodStreamingPackage(decoded.value, {
  generation: 1,
  targetDetailPages: 3,
  partitionOrder: 'spatial-x',
});

writeFileSync(join(siteDataDir, 'arch.fxcr'), pkg.rootPackBytes);

const detailPages = [];
for (let i = 0; i < pkg.detailPageBlobs.length; i++) {
  const blob = pkg.detailPageBlobs[i];
  const fileName = `arch.page${i}.fxcp`;
  writeFileSync(join(siteDataDir, fileName), blob);
  const pageView = decodeClusterLodDetailPage(blob);
  if (!pageView.ok) throw new Error(`Failed to decode ${fileName}`);
  detailPages.push({
    pageId: i,
    fileName,
    byteLength: blob.byteLength,
    sha256: sha256(blob),
    checksum: pageView.value.checksum,
    vertexCount: pageView.value.vertexCount,
    indexCount: pageView.value.indexCount,
    triangleCount: pageView.value.indexCount / 3,
    clusterCount: pageView.value.clusters.length,
  });
}

if (manifestOut) {
  mkdirSync(resolve(manifestOut, '..'), { recursive: true });
  writeFileSync(
    manifestOut,
    JSON.stringify(
      {
        sourceClod: {
          fileName: 'arch.clod',
          byteLength: archClodBytes.byteLength,
          sha256: sha256(archClodBytes),
        },
        rootPack: {
          fileName: 'arch.fxcr',
          byteLength: pkg.rootPackBytes.byteLength,
          sha256: sha256(pkg.rootPackBytes),
          rootClusterCount: pkg.rootPack.rootClusters.length,
          rootTriangleCount: pkg.rootPack.rootIndexCount / 3,
          groupCount: pkg.rootPack.groupCount,
          topGroupRequiredPages: pkg.rootPack.groupRequiredPages[pkg.rootPack.groupCount - 1],
        },
        detailPages,
      },
      null,
      2,
    ),
  );
}
