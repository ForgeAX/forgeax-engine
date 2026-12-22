// Produce complete, full-resolution meshes with Engine-authored Cluster LOD sidecars.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isMainThread, Worker, workerData } from 'node:worker_threads';
import { computeTangentVec4 } from '@forgeax/engine/geometry';
import { buildCanonicalSingleSubmeshAsset, buildClusterLod } from '@forgeax/engine/import';
import { atlasGeometry } from './atlas.mjs';
import { roster, shape } from './landscape.mjs';

const dir = resolve(process.argv[2] ?? workerData?.dir ?? 'dist', 'data');
mkdirSync(dir, { recursive: true });
const hash = (b) => createHash('sha256').update(b).digest('hex');
function bake(key) {
  const g = shape(key);
  const v = computeTangentVec4(g.positions, g.normals, g.uvs, g.indices).unwrap();
  const mesh = buildCanonicalSingleSubmeshAsset({ ...g, tangents: v });
  const b = buildClusterLod(mesh, { sourceKey: key });
  if (!b.ok) throw Error(`${key} ${JSON.stringify(b.error)}`);
  const { asset, report } = b.value;
  const bytes = atlasGeometry(key, b.value.bytes);
  if (report.levelCount < 2) throw Error(`${key} not simplifiable`);
  const path = resolve(dir, key);
  const entry = {
    key,
    faces: report.finestTriangleCount,
    levels: report.levelCount,
    clusters: report.clusterCount,
    sourceHash: hash(bytes),
    atlasVersion: 1,
  };
  writeFileSync(`${path}.clod`, bytes);
  writeFileSync(`${path}.json`, JSON.stringify(entry));
  console.log(key, entry.faces, entry.levels, entry.clusters, asset.header.vertexCount);
}
if (!isMainThread) {
  for (const key of workerData.keys) bake(key);
} else {
  const skip = process.argv.includes('--resume');
  const keys = ['arch', 'rock_0', ...roster.filter((k) => !['arch', 'rock_0'].includes(k))].filter(
    (k) =>
      !skip ||
      !(
        existsSync(`${dir}/${k}.json`) &&
        existsSync(`${dir}/${k}.clod`) &&
        JSON.parse(readFileSync(`${dir}/${k}.json`)).atlasVersion === 1
      ),
  );
  await Promise.all(
    [0, 1, 2].map(
      (i) =>
        new Promise((ok, fail) => {
          const w = new Worker(new URL(import.meta.url), {
            workerData: { keys: keys.filter((_, j) => j % 3 === i), dir: resolve(dir, '..') },
          });
          w.once('error', fail);
          w.once('exit', (code) => (code ? fail(new Error('Cook worker failed')) : ok()));
        }),
    ),
  );
  const meta = roster.map((k) => JSON.parse(readFileSync(`${dir}/${k}.json`)));
  writeFileSync(resolve(dir, 'scene.json'), JSON.stringify(meta, null, 2));
}
