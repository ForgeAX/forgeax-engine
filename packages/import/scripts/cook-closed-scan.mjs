// Geometry only. No scene transforms, images, external buffers or pre-decimation.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { meshFromInterleaved, packMeshBin } from '@forgeax/engine-geometry';
import { computeClusterLodScale, evaluateClusterLodCutCpu } from '@forgeax/engine-pack';
import { buildScanClusterLod } from '../dist/index.mjs';

const args = process.argv.slice(2);
const allowOpen = args[0] === '--allow-open';
if (allowOpen) args.shift();
const keepIsolated = allowOpen && args[0] === '--keep-isolated';
if (keepIsolated) args.shift();
const rasterBounds = args[0] === '--raster-bounds';
if (rasterBounds) args.shift();
const [input, output, ordinary] = args;
assert(
  input && output && args.length <= 3 && !args.some((arg) => arg.startsWith('--')),
  'Usage: cook-closed-scan.mjs [--allow-open [--keep-isolated]] [--raster-bounds] source.glb clusters.mesh [ordinary.mesh]',
);
const start = performance.now();
const hash = (b) => createHash('sha256').update(b).digest('hex');
const file = readFileSync(input);
const inputSha256 = hash(file);
assert(
  file.readUInt32LE(0) === 0x46546c67 &&
    file.readUInt32LE(4) === 2 &&
    file.readUInt32LE(8) === file.length &&
    file.readUInt32LE(16) === 0x4e4f534a,
  'Expected GLB 2',
);
const end = 20 + file.readUInt32LE(12);
const doc = JSON.parse(file.toString('utf8', 20, end));
assert(
  file.readUInt32LE(end + 4) === 0x004e4942 &&
    end + 8 + file.readUInt32LE(end) === file.length &&
    doc.buffers.length === 1 &&
    !doc.buffers[0].uri,
  'Expected embedded BIN',
);
assert(doc.meshes.length === 1 && doc.meshes[0].primitives.length === 1, 'Expected one primitive');
const p = doc.meshes[0].primitives[0];
assert(
  (p.mode ?? 4) === 4 &&
    !p.targets &&
    !p.extensions?.KHR_draco_mesh_compression &&
    !doc.skins?.length,
  'Expected static triangles',
);
function accessorArrayType(componentType, width) {
  if (width === 1) {
    if (componentType === 5123) return Uint16Array;
    if (componentType === 5125) return Uint32Array;
  }
  return width > 1 && componentType === 5126 ? Float32Array : null;
}
function read(index, width) {
  const a = doc.accessors[index],
    v = doc.bufferViews[a.bufferView];
  const T = accessorArrayType(a.componentType, width);
  const offset = a.byteOffset ?? 0;
  assert(
    T &&
      a.type === { 1: 'SCALAR', 2: 'VEC2', 3: 'VEC3' }[width] &&
      !a.sparse &&
      !a.normalized &&
      v.buffer === 0 &&
      !v.extensions?.EXT_meshopt_compression &&
      (!v.byteStride || v.byteStride === width * T.BYTES_PER_ELEMENT) &&
      offset >= 0 &&
      offset + a.count * width * T.BYTES_PER_ELEMENT <= v.byteLength &&
      (v.byteOffset ?? 0) >= 0 &&
      (v.byteOffset ?? 0) + v.byteLength <= file.length - end - 8,
    'Unsupported accessor',
  );
  return new T(
    file.buffer,
    file.byteOffset + end + 8 + (v.byteOffset ?? 0) + offset,
    a.count * width,
  );
}
const pos = read(p.attributes.POSITION, 3),
  normal = read(p.attributes.NORMAL, 3),
  uv = read(p.attributes.TEXCOORD_0, 2);
const indices = Uint32Array.from(read(p.indices, 1));
const n = pos.length / 3;
assert(normal.length === pos.length && uv.length === n * 2, 'Inconsistent channels');
const { min, max } = doc.accessors[p.attributes.POSITION];
const size = max.map((x, k) => x - min[k]);
assert(size.length === 3 && size.every((x) => Number.isFinite(x) && x > 0), 'Invalid bounds');
const rows = new Float32Array(n * 8);
for (let i = 0; i < n; i++) {
  for (let k = 0; k < 3; k++) {
    rows[8 * i + k] = pos[3 * i + k] - min[k] - (k === 1 ? 0 : size[k] / 2);
    rows[8 * i + k + 3] = normal[3 * i + k];
  }
  rows[8 * i + 6] = uv[2 * i];
  rows[8 * i + 7] = uv[2 * i + 1];
}
const mesh = meshFromInterleaved(rows, indices).unwrap();
const boundary = keepIsolated ? 'keep-isolated' : allowOpen ? 'lock-open' : 'closed';
const result = await buildScanClusterLod(mesh, '<scan>', boundary, { rasterBounds });
if (!result.ok) {
  console.error(
    JSON.stringify({
      inputSha256,
      triangles: indices.length / 3,
      code: result.error.code,
      keepOrdinaryMesh: result.error.keepOrdinaryMesh,
    }),
  );
  process.exitCode = 1;
} else {
  const { asset, report, bytes } = result.value;
  assert.equal(
    asset.rasterBoundsBytes !== undefined,
    rasterBounds,
    'Unexpected raster bounds state. Rebuild the importer before cooking.',
  );
  assert(
    asset.fallbackIndices.length === indices.length &&
      asset.fallbackIndices.every((v, i) => v === indices[i]),
    'Fallback changed',
  );
  assert(
    Buffer.from(asset.vertexBytes).equals(
      Buffer.from(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.byteLength),
    ),
    'Vertex bytes changed',
  );
  const parentCounts = new Uint32Array(asset.groups.length);
  for (const cluster of asset.clusters) if (cluster.producer) parentCounts[cluster.producer - 1]++;
  for (const [i, group] of asset.groups.entries()) {
    let inputTriangles = 0;
    for (let j = 0; j < group.inputCount; j++)
      inputTriangles += asset.clusters[asset.inputs[group.inputFirst + j]].indexCount / 3;
    assert(
      parentCounts[i] > 0 && parentCounts[i] <= Math.ceil(inputTriangles / 256),
      'Parent allocation exceeded',
    );
  }
  const view = {
    near: 0.1,
    lodScale: 1,
    viewMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -size[2] * 2, 1],
  };
  const fine = evaluateClusterLodCutCpu(asset, {
    view,
    groupAllowMask: asset.groups.map(() => false),
  }).unwrap();
  assert(
    !fine.overflowed && fine.selectedIndices.length === indices.length,
    'Incomplete finest cut',
  );
  // Match the entire oriented index multiset by first corner, including multiplicity.
  const head = new Int32Array(n).fill(-1),
    next = new Int32Array(indices.length / 3),
    used = new Uint8Array(next.length);
  for (let t = 0; t < next.length; t++) {
    const a = indices[3 * t];
    next[t] = head[a];
    head[a] = t;
  }
  const selected = fine.selectedIndices;
  for (let i = 0; i < selected.length; i += 3) {
    let t = head[selected[i]];
    while (
      t >= 0 &&
      (used[t] || indices[t * 3 + 1] !== selected[i + 1] || indices[t * 3 + 2] !== selected[i + 2])
    )
      t = next[t];
    assert(t >= 0, 'Missing, rotated or duplicate leaf triangle');
    used[t] = 1;
  }
  // Reverse only identical vertex ids, leaving both oriented sides of each
  // attribute seam. Sorting packed pairs avoids a string map per half-edge.
  function seamBoundary(stream) {
    assert(Number.isSafeInteger(2 * n * n), 'Vertex pair exceeds integer precision');
    const pairs = new Float64Array(stream.length);
    for (let i = 0; i < stream.length; i++) {
      const a = stream[i],
        b = stream[i % 3 === 2 ? i - 2 : i + 1];
      pairs[i] = a < b ? a * n + b : b * n + a + 0.5;
    }
    pairs.sort();
    const boundary = [];
    // Cancel opposite incidences with multiplicity, including balanced junctions.
    for (let i = 0; i < pairs.length;) {
      const key = Math.floor(pairs[i]);
      let balance = 0;
      while (i < pairs.length && Math.floor(pairs[i]) === key)
        balance += pairs[i++] === key ? 1 : -1;
      for (let j = 0; j < Math.abs(balance); j++)
        boundary.push(balance > 0 ? key : key + 0.5);
    }
    return boundary;
  }
  const seams = seamBoundary(indices);
  function verifySeams(stream) {
    const actual = seamBoundary(stream);
    assert(
      actual.length === seams.length && actual.every((v, i) => v === seams[i]),
      'Cut changed a directed wedge boundary',
    );
  }
  const coarse = evaluateClusterLodCutCpu(asset, {
    view,
    groupScaleOverrides: asset.groups.map(() => 1),
    groupThresholdOverrides: asset.groups.map(() => 0),
  }).unwrap();
  assert(
    !coarse.overflowed &&
      coarse.totalTriangles === report.coarsestTriangleCount &&
      coarse.totalTriangles < fine.totalTriangles,
    'No usable reduction',
  );
  verifySeams(coarse.selectedIndices);
  // Exercise actual sphere projection as well as the forced endpoint cuts.
  function projected(angle, distance) {
    const c = Math.cos(angle),
      s = Math.sin(angle);
    const cut = evaluateClusterLodCutCpu(asset, {
      view: {
        near: 0.1,
        lodScale: computeClusterLodScale(1080, Math.sqrt(3), 1.5),
        viewMatrix: [c, 0, s, 0, 0, 1, 0, 0, -s, 0, c, 0, 0, -size[1] / 2, -distance, 1],
      },
    }).unwrap();
    assert(
      !cut.overflowed &&
        cut.totalTriangles >= coarse.totalTriangles &&
        cut.totalTriangles <= fine.totalTriangles,
      'Invalid projected cut',
    );
    verifySeams(cut.selectedIndices);
    return {
      triangles: cut.totalTriangles,
      levels: cut.activeLevels,
      selection: hash(new Uint8Array(cut.selectedIndices.buffer)),
    };
  }
  const distance = Math.hypot(...size);
  const cuts = [
    projected(0, distance),
    projected(Math.PI / 2, distance),
    projected(0, distance),
    projected(0, 100 * distance),
  ];
  assert(cuts[0].selection === cuts[2].selection, 'Return cut changed');
  const overflow = evaluateClusterLodCutCpu(asset, { view, indexCapacity: 3 }).unwrap();
  assert(
    overflow.overflowed && overflow.drawPair[0] === 0 && overflow.drawPair[5] === indices.length,
    'Missing fallback',
  );
  if (output !== '-') writeFileSync(output, bytes, { flag: 'wx' });
  if (ordinary) writeFileSync(ordinary, packMeshBin(mesh, 'scan').unwrap(), { flag: 'wx' });
  console.log(
    JSON.stringify({
      inputSha256,
      cuts,
      version: asset.header.version,
      sourceDigest: asset.header.sourceGeometryDigest,
      outputSha256: hash(bytes),
      bytes: bytes.length,
      rasterBoundsBytes: asset.rasterBoundsBytes?.byteLength,
      directedSeamEdges: seams.length - report.openBoundaryEdgeCount,
      directedBoundaryEdges: seams.length,
      leafTriangles: fine.totalTriangles,
      rootTriangles: coarse.totalTriangles,
      fallbackIndices: overflow.drawPair[5],
      elapsedMs: Math.round(performance.now() - start),
      maxRssKiB: process.resourceUsage().maxRSS,
      report,
    }),
  );
}
