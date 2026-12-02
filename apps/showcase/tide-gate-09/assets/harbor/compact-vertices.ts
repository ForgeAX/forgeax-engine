import type { MeshAsset } from '@forgeax/engine/types';

export type IndexedMeshAsset = MeshAsset & { readonly indices: Uint16Array | Uint32Array };

// Kit meshes are packed interleaved triangle lists. Identify equal rows after
// tangent frames are encoded, so every drawn corner keeps the same bits.
export function sharePackedVertices(mesh: MeshAsset): IndexedMeshAsset {
  const srcIndices = mesh.indices!;
  const vertexCount = mesh.submeshes.reduce((sum, s) => sum + s.vertexCount, 0);
  if (vertexCount === 0) return mesh as IndexedMeshAsset;
  const stride = mesh.vertices.length / vertexCount;
  const words = new Uint32Array(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.length);
  const halves = new Uint16Array(words.buffer, words.byteOffset, words.length * 2);
  const retained = new Uint32Array(words.length);
  const indices =
    srcIndices instanceof Uint32Array
      ? new Uint32Array(srcIndices.length)
      : new Uint16Array(srcIndices.length);
  const remap = new Uint32Array(vertexCount);
  let sourceStart = 0;
  let count = 0;
  const submeshes = mesh.submeshes.map((section) => {
    const rows = new Map<string, number>();
    const sourceEnd = sourceStart + section.vertexCount;
    const first = count;
    for (let v = sourceStart; v < sourceEnd; v++) {
      const off = v * stride;
      const key = String.fromCharCode(...halves.subarray(off * 2, (off + stride) * 2));
      let index = rows.get(key);
      if (index === undefined) {
        index = count++;
        rows.set(key, index);
        retained.set(words.subarray(off, off + stride), index * stride);
      }
      remap[v] = index;
    }
    const end = section.indexOffset + section.indexCount;
    for (let j = section.indexOffset; j < end; j++) indices[j] = remap[srcIndices[j]!]!;
    sourceStart = sourceEnd;
    return { ...section, vertexCount: count - first };
  });
  if (count === vertexCount) return mesh as IndexedMeshAsset;
  return {
    ...mesh,
    vertices: new Float32Array(retained.buffer.slice(0, count * stride * 4)),
    indices,
    submeshes,
  };
}

// These rigid Kit meshes have position XYZ in the first three words of each
// packed row. A triangle with coincident positions cannot cover a pixel.
export function omitCollapsedTriangles(mesh: MeshAsset): IndexedMeshAsset {
  const vertexCount = mesh.submeshes.reduce((sum, s) => sum + s.vertexCount, 0);
  const stride = mesh.vertices.length / vertexCount;
  const src = mesh.indices!;
  const positions = mesh.vertices;
  const samePosition = (a: number, b: number) =>
    positions[a * stride] === positions[b * stride] &&
    positions[a * stride + 1] === positions[b * stride + 1] &&
    positions[a * stride + 2] === positions[b * stride + 2];
  const kept =
    src instanceof Uint32Array ? new Uint32Array(src.length) : new Uint16Array(src.length);
  let used = 0;
  const submeshes = mesh.submeshes.map((section) => {
    const indexOffset = used;
    const end = section.indexOffset + section.indexCount;
    for (let j = section.indexOffset; j < end; j += 3) {
      const a = src[j]!;
      const b = src[j + 1]!;
      const c = src[j + 2]!;
      if (samePosition(a, b) || samePosition(b, c) || samePosition(c, a)) continue;
      kept[used++] = a;
      kept[used++] = b;
      kept[used++] = c;
    }
    return { ...section, indexOffset, indexCount: used - indexOffset };
  });
  return { ...mesh, submeshes, indices: kept.slice(0, used) };
}
