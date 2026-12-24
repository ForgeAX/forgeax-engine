// Topology domain extraction, immutable + synthesized vertex pool, position-class
// reverse half-edge adjacency, and strict non-manifold / contacting-thin-sheets guards.

import {
  copyMeshAttribute,
  deriveVertexLayoutProjection,
  encodeTangentFrame32,
  interleavedMesh,
  interleavedMeshFiniteFailure,
  type MeshAttributeKey,
  prepareMeshData,
  type VertexLayoutProjection,
} from '@forgeax/engine-geometry';
import type { ClusterLodFallbackSubmesh } from '@forgeax/engine-pack';
import { err, type MeshAsset, ok, type Result, sha256 } from '@forgeax/engine-types';
import { computePositionAabb } from './bounding-spheres.js';
import { type ScanJunctions, scanJunctions } from './scan-junctions.js';
import {
  type BoundingSphere,
  type ClusterLodBuildRefusal,
  makeClusterLodRefusal,
} from './types.js';

export interface ExtraFloatChannel {
  readonly key: Exclude<
    MeshAttributeKey,
    'position' | 'normal' | 'tangent' | 'skinIndex' | 'skinWeight' | 'tangentFrame'
  >;
  readonly components: number;
  readonly byteOffset: number;
  readonly values: number[];
}

export interface VertexPoolSnapshot {
  readonly vertexStrideBytes: number;
  readonly attributeMask: number;
  readonly baseVertexCount: number;
  readonly totalVertexCount: number;
  readonly vertexBytes: Uint8Array;
  readonly positions: Float32Array;
}

export class HierarchyVertexPool {
  readonly projection: VertexLayoutProjection;
  readonly usesPackedTangentFrame: boolean;
  readonly hasNormal: boolean;
  readonly hasTangent: boolean;
  readonly baseVertexCount: number;
  private readonly basePackedBytes: Uint8Array;
  private readonly synthRowChunks: Uint8Array[] = [];
  readonly positions: number[];
  readonly normals: number[];
  readonly tangents: number[];
  readonly extraChannels: readonly ExtraFloatChannel[];
  readonly posOfVertex: number[];
  readonly posCoords: number[];

  constructor(init: {
    readonly projection: VertexLayoutProjection;
    readonly usesPackedTangentFrame: boolean;
    readonly hasNormal: boolean;
    readonly hasTangent: boolean;
    readonly baseVertexCount: number;
    readonly basePackedBytes: Uint8Array;
    readonly positions: number[];
    readonly normals: number[];
    readonly tangents: number[];
    readonly extraChannels: readonly ExtraFloatChannel[];
    readonly posOfVertex: number[];
    readonly posCoords: number[];
  }) {
    this.projection = init.projection;
    this.usesPackedTangentFrame = init.usesPackedTangentFrame;
    this.hasNormal = init.hasNormal;
    this.hasTangent = init.hasTangent;
    this.baseVertexCount = init.baseVertexCount;
    this.basePackedBytes = init.basePackedBytes;
    this.positions = init.positions;
    this.normals = init.normals;
    this.tangents = init.tangents;
    this.extraChannels = init.extraChannels;
    this.posOfVertex = init.posOfVertex;
    this.posCoords = init.posCoords;
  }

  get vertexCount(): number {
    return this.positions.length / 3;
  }

  get positionClassCount(): number {
    return this.posCoords.length / 3;
  }

  allocatePositionClass(x: number, y: number, z: number): number {
    const id = this.posCoords.length / 3;
    this.posCoords.push(Math.fround(x), Math.fround(y), Math.fround(z));
    return id;
  }

  interpolateAndAppend(vA: number, vB: number, t: number, posId: number): number {
    const px = this.posCoords[posId * 3] as number;
    const py = this.posCoords[posId * 3 + 1] as number;
    const pz = this.posCoords[posId * 3 + 2] as number;
    const oneMinusT = 1 - t;
    const newVid = this.positions.length / 3;

    this.positions.push(px, py, pz);
    this.posOfVertex.push(posId);

    const row = new Uint8Array(this.projection.arrayStride);
    const view = new DataView(row.buffer);
    const posEntry = this.projection.attributes.find((e) => e.key === 'position');
    if (posEntry !== undefined) {
      view.setFloat32(posEntry.offset, px, true);
      view.setFloat32(posEntry.offset + 4, py, true);
      view.setFloat32(posEntry.offset + 8, pz, true);
    }

    const [nx, ny, nz] = this.interpolateNormal(vA, vB, oneMinusT, t);
    const [tx, ty, tz, tw] = this.interpolateTangent(vA, vB, oneMinusT, t, nx, ny, nz);
    this.writeDirectionLanes(view, nx, ny, nz, tx, ty, tz, tw);

    for (const ch of this.extraChannels) {
      const c = ch.components;
      for (let lane = 0; lane < c; lane++) {
        const aVal = ch.values[vA * c + lane] as number;
        const bVal = ch.values[vB * c + lane] as number;
        const val = Math.fround(aVal * oneMinusT + bVal * t);
        ch.values.push(val);
        view.setFloat32(ch.byteOffset + lane * 4, val, true);
      }
    }

    this.synthRowChunks.push(row);
    return newVid;
  }

  private interpolateNormal(
    vA: number,
    vB: number,
    wA: number,
    wB: number,
  ): [number, number, number] {
    if (!this.hasNormal) return [0, 1, 0];
    let nx = (this.normals[vA * 3] as number) * wA + (this.normals[vB * 3] as number) * wB;
    let ny = (this.normals[vA * 3 + 1] as number) * wA + (this.normals[vB * 3 + 1] as number) * wB;
    let nz = (this.normals[vA * 3 + 2] as number) * wA + (this.normals[vB * 3 + 2] as number) * wB;
    const len = Math.hypot(nx, ny, nz);
    if (len > 1e-8) {
      nx /= len;
      ny /= len;
      nz /= len;
    } else {
      nx = this.normals[vB * 3] as number;
      ny = this.normals[vB * 3 + 1] as number;
      nz = this.normals[vB * 3 + 2] as number;
    }
    this.normals.push(Math.fround(nx), Math.fround(ny), Math.fround(nz));
    return [nx, ny, nz];
  }

  private interpolateTangent(
    vA: number,
    vB: number,
    wA: number,
    wB: number,
    nx: number,
    ny: number,
    nz: number,
  ): [number, number, number, number] {
    if (!this.hasTangent) return [1, 0, 0, 1];
    let tx = (this.tangents[vA * 4] as number) * wA + (this.tangents[vB * 4] as number) * wB;
    let ty =
      (this.tangents[vA * 4 + 1] as number) * wA + (this.tangents[vB * 4 + 1] as number) * wB;
    let tz =
      (this.tangents[vA * 4 + 2] as number) * wA + (this.tangents[vB * 4 + 2] as number) * wB;
    const tw = (this.tangents[tPick(wB) ? vB * 4 + 3 : vA * 4 + 3] as number) < 0 ? -1 : 1;

    const proj = tx * nx + ty * ny + tz * nz;
    tx -= proj * nx;
    ty -= proj * ny;
    tz -= proj * nz;
    const len = Math.hypot(tx, ty, tz);
    if (len > 1e-8) {
      tx /= len;
      ty /= len;
      tz /= len;
    } else {
      [tx, ty, tz] = fallbackTangentForNormal(nx, ny, nz);
    }
    this.tangents.push(Math.fround(tx), Math.fround(ty), Math.fround(tz), tw);
    return [tx, ty, tz, tw];
  }

  private writeDirectionLanes(
    view: DataView,
    nx: number,
    ny: number,
    nz: number,
    tx: number,
    ty: number,
    tz: number,
    tw: number,
  ): void {
    if (this.usesPackedTangentFrame) {
      const tfEntry = this.projection.attributes.find((e) => e.key === 'tangentFrame');
      if (tfEntry !== undefined) {
        view.setUint32(tfEntry.offset, encodeTangentFrame32(nx, ny, nz, tx, ty, tz, tw), true);
      }
      return;
    }
    const nEntry = this.projection.attributes.find((e) => e.key === 'normal');
    if (nEntry !== undefined) {
      view.setFloat32(nEntry.offset, Math.fround(nx), true);
      view.setFloat32(nEntry.offset + 4, Math.fround(ny), true);
      view.setFloat32(nEntry.offset + 8, Math.fround(nz), true);
    }
    const tEntry = this.projection.attributes.find((e) => e.key === 'tangent');
    if (tEntry !== undefined) {
      view.setFloat32(tEntry.offset, Math.fround(tx), true);
      view.setFloat32(tEntry.offset + 4, Math.fround(ty), true);
      view.setFloat32(tEntry.offset + 8, Math.fround(tz), true);
      view.setFloat32(tEntry.offset + 12, Math.fround(tw), true);
    }
  }

  areWedgesCompatible(vA: number, vB: number): boolean {
    if (vA === vB) return true;
    if (this.hasNormal) {
      const dot =
        (this.normals[vA * 3] as number) * (this.normals[vB * 3] as number) +
        (this.normals[vA * 3 + 1] as number) * (this.normals[vB * 3 + 1] as number) +
        (this.normals[vA * 3 + 2] as number) * (this.normals[vB * 3 + 2] as number);
      if (dot < 0.85) return false;
    }
    for (const ch of this.extraChannels) {
      const c = ch.components;
      for (let lane = 0; lane < c; lane++) {
        const diff = Math.abs(
          (ch.values[vA * c + lane] as number) - (ch.values[vB * c + lane] as number),
        );
        if (diff > 1e-3) return false;
      }
    }
    return true;
  }

  attributeDistanceSq(vA: number, vB: number): number {
    let sum = 0;
    if (this.hasNormal) {
      for (let i = 0; i < 3; i++) {
        const d = (this.normals[vA * 3 + i] as number) - (this.normals[vB * 3 + i] as number);
        sum += 0.25 * d * d;
      }
    }
    for (const ch of this.extraChannels) {
      const c = ch.components;
      for (let lane = 0; lane < c; lane++) {
        const d = (ch.values[vA * c + lane] as number) - (ch.values[vB * c + lane] as number);
        sum += d * d;
      }
    }
    return sum;
  }

  checkpoint(): {
    readonly vertexLen: number;
    readonly normalLen: number;
    readonly tangentLen: number;
    readonly posOfVertexLen: number;
    readonly posCoordsLen: number;
    readonly synthChunkLen: number;
    readonly extraLens: readonly number[];
  } {
    return {
      vertexLen: this.positions.length,
      normalLen: this.normals.length,
      tangentLen: this.tangents.length,
      posOfVertexLen: this.posOfVertex.length,
      posCoordsLen: this.posCoords.length,
      synthChunkLen: this.synthRowChunks.length,
      extraLens: this.extraChannels.map((c) => c.values.length),
    };
  }

  restore(cp: ReturnType<HierarchyVertexPool['checkpoint']>): void {
    this.positions.length = cp.vertexLen;
    this.normals.length = cp.normalLen;
    this.tangents.length = cp.tangentLen;
    this.posOfVertex.length = cp.posOfVertexLen;
    this.posCoords.length = cp.posCoordsLen;
    this.synthRowChunks.length = cp.synthChunkLen;
    for (let i = 0; i < this.extraChannels.length; i++) {
      (this.extraChannels[i] as ExtraFloatChannel).values.length = cp.extraLens[i] as number;
    }
  }

  snapshot(): VertexPoolSnapshot {
    const stride = this.projection.arrayStride;
    const totalVertices = this.vertexCount;
    const out = new Uint8Array(totalVertices * stride);
    out.set(this.basePackedBytes, 0);
    let offset = this.basePackedBytes.byteLength;
    for (const row of this.synthRowChunks) {
      out.set(row, offset);
      offset += stride;
    }
    return {
      vertexStrideBytes: stride,
      attributeMask: this.projection.mask,
      baseVertexCount: this.baseVertexCount,
      totalVertexCount: totalVertices,
      vertexBytes: out,
      positions: Float32Array.from(this.positions),
    };
  }
}

function tPick(wB: number): boolean {
  return wB >= 0.5;
}

function fallbackTangentForNormal(nx: number, ny: number, nz: number): [number, number, number] {
  const ax = Math.abs(nx) < 0.9 ? 1 : 0;
  const ay = ax === 0 ? 1 : 0;
  let tx = ay * nz;
  let ty = -ax * nz;
  let tz = ax * ny - ay * nx;
  const len = Math.hypot(tx, ty, tz) || 1;
  tx /= len;
  ty /= len;
  tz /= len;
  return [tx, ty, tz];
}

export interface AnalyzedTopologyDomain {
  readonly pool: HierarchyVertexPool;
  readonly sourceIndices: Uint32Array;
  readonly sourceTriMaterials: Uint16Array;
  readonly materialSlots: readonly number[];
  readonly fallbackSubmeshes: readonly ClusterLodFallbackSubmesh[];
  readonly triangleCount: number;
  readonly junctions?: ScanJunctions;
  readonly twinHalfEdge: Int32Array;
  readonly hardHalfEdges: Uint8Array;
  readonly openBoundaryEdgeCount: number;
  readonly hardAttributeEdgeCount: number;
  readonly crossMaterialEdgeCount: number;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly boundsSphere: BoundingSphere;
  readonly diagonal: number;
  readonly sourceGeometryDigest: string;
}

function validateMeshAdmission(
  mesh: MeshAsset,
  sourceKey: string,
  allowMultiMaterial: boolean,
): Result<void, ClusterLodBuildRefusal> {
  if (
    mesh.attributes.skinIndex !== undefined ||
    mesh.attributes.skinWeight !== undefined ||
    (mesh.morphTargets !== undefined && mesh.morphTargets.length > 0)
  ) {
    return err(
      makeClusterLodRefusal(
        'cluster-lod-unsupported-deformation',
        sourceKey,
        'skinned or morph-target meshes stay on the ordinary mesh path in v1',
      ),
    );
  }
  if (!allowMultiMaterial && (mesh.submeshes.length !== 1 || mesh.materialSlots.length > 1)) {
    return err(
      makeClusterLodRefusal(
        'cluster-lod-multi-material-unsupported',
        sourceKey,
        'multi-submesh or multi-material meshes stay on the ordinary mesh path when allowMultiMaterial is false',
        { submeshCount: mesh.submeshes.length, materialSlotCount: mesh.materialSlots.length },
      ),
    );
  }
  if (mesh.submeshes.length < 1 || mesh.submeshes.length > 0xffff) {
    return err(
      makeClusterLodRefusal(
        'cluster-lod-invalid-input',
        sourceKey,
        'source mesh requires at least one triangle-list submesh',
      ),
    );
  }
  for (let s = 0; s < mesh.submeshes.length; s++) {
    if (!isValidClusterLodSubmesh(mesh.submeshes[s], s, mesh.materialSlots.length)) {
      const slot = mesh.submeshes[s]?.materialSlot ?? s;
      return err(
        makeClusterLodRefusal(
          'cluster-lod-invalid-input',
          sourceKey,
          `invalid submesh[${s}] topology, index range, or materialSlot (${String(slot)})`,
        ),
      );
    }
  }
  return ok(undefined);
}

function isValidClusterLodSubmesh(
  sub: MeshAsset['submeshes'][number] | undefined,
  submeshIndex: number,
  declaredMaterialSlotCount: number,
): boolean {
  if (sub === undefined || sub.topology !== 'triangle-list') return false;
  if (!Number.isInteger(sub.indexOffset) || sub.indexOffset < 0) return false;
  if (sub.indexCount < 3 || sub.indexCount % 3 !== 0) return false;
  const slot = sub.materialSlot ?? submeshIndex;
  if (!Number.isInteger(slot) || slot < 0 || slot > 0xffff) return false;
  return declaredMaterialSlotCount === 0 || slot < declaredMaterialSlotCount;
}

function buildPositionClasses(
  positions: Float32Array,
  vertexCount: number,
): {
  readonly posOfVertex: number[];
  readonly posCoords: number[];
} {
  const keyToPos = new Map<string, number>();
  const bits = new Uint32Array(positions.buffer, positions.byteOffset, positions.length);
  const posOfVertex = new Array<number>(vertexCount);
  const posCoords: number[] = [];

  for (let v = 0; v < vertexCount; v++) {
    const x = Math.fround(positions[v * 3] as number);
    const y = Math.fround(positions[v * 3 + 1] as number);
    const z = Math.fround(positions[v * 3 + 2] as number);
    const key = `${x === 0 ? 0 : bits[v * 3]}:${y === 0 ? 0 : bits[v * 3 + 1]}:${z === 0 ? 0 : bits[v * 3 + 2]}`;
    let p = keyToPos.get(key);
    if (p === undefined) {
      p = posCoords.length / 3;
      keyToPos.set(key, p);
      posCoords.push(x, y, z);
    }
    posOfVertex[v] = p;
  }
  return { posOfVertex, posCoords };
}

function extractVertexPool(
  mesh: MeshAsset,
  sourceKey: string,
): Result<
  {
    readonly pool: HierarchyVertexPool;
    readonly indices: Uint32Array;
    readonly sourceTriMaterials: Uint16Array;
    readonly materialSlots: readonly number[];
    readonly fallbackSubmeshes: readonly ClusterLodFallbackSubmesh[];
  },
  ClusterLodBuildRefusal
> {
  const prepared = prepareMeshData(mesh, sourceKey);
  if (!prepared.ok) {
    return err(
      makeClusterLodRefusal('cluster-lod-invalid-input', sourceKey, prepared.error.actual),
    );
  }
  const vertexCount = prepared.value.vertexCount;
  if (vertexCount < 3) {
    return err(
      makeClusterLodRefusal('cluster-lod-invalid-input', sourceKey, 'fewer than 3 vertices'),
    );
  }

  const interleaved = interleavedMesh(mesh);
  const projection = deriveVertexLayoutProjection(interleaved.attributes);
  const finiteIssue = interleavedMeshFiniteFailure(interleaved.vertices, projection);
  if (finiteIssue !== undefined) {
    return err(
      makeClusterLodRefusal('cluster-lod-invalid-input', sourceKey, `non-finite ${finiteIssue}`),
    );
  }

  const posArr = copyMeshAttribute(interleaved, 'position');
  if (posArr === undefined) {
    return err(
      makeClusterLodRefusal('cluster-lod-invalid-input', sourceKey, 'missing position attribute'),
    );
  }

  let totalIndexCount = 0;
  for (const sub of mesh.submeshes) totalIndexCount += sub.indexCount;
  const rawIndices = new Uint32Array(totalIndexCount);
  const sourceTriMaterials = new Uint16Array(totalIndexCount / 3);
  const materialSlots: number[] = [];
  const fallbackSubmeshes: ClusterLodFallbackSubmesh[] = [];
  let indexWrite = 0;
  for (let s = 0; s < mesh.submeshes.length; s++) {
    const sub = mesh.submeshes[s] as (typeof mesh.submeshes)[number];
    const slot = sub.materialSlot ?? s;
    if (mesh.indices === undefined) {
      if (sub.indexOffset + sub.indexCount > vertexCount) {
        return err(
          makeClusterLodRefusal(
            'cluster-lod-invalid-input',
            sourceKey,
            'non-indexed submesh slice exceeds vertexCount',
          ),
        );
      }
      for (let i = 0; i < sub.indexCount; i++) rawIndices[indexWrite + i] = sub.indexOffset + i;
    } else {
      if (sub.indexOffset + sub.indexCount > mesh.indices.length) {
        return err(
          makeClusterLodRefusal(
            'cluster-lod-invalid-input',
            sourceKey,
            'submesh index slice out of bounds',
          ),
        );
      }
      for (let i = 0; i < sub.indexCount; i++) {
        rawIndices[indexWrite + i] = mesh.indices[sub.indexOffset + i] as number;
      }
    }
    const firstTri = indexWrite / 3;
    const triSpan = sub.indexCount / 3;
    for (let t = 0; t < triSpan; t++) sourceTriMaterials[firstTri + t] = s;
    materialSlots.push(slot);
    fallbackSubmeshes.push({
      firstIndex: indexWrite,
      indexCount: sub.indexCount,
      materialSlot: slot,
    });
    indexWrite += sub.indexCount;
  }
  for (let i = 0; i < rawIndices.length; i++) {
    if ((rawIndices[i] as number) >= vertexCount) {
      return err(
        makeClusterLodRefusal('cluster-lod-invalid-input', sourceKey, 'index out of vertex range'),
      );
    }
  }

  const usesPackedTangentFrame = interleaved.attributes.tangentFrame !== undefined;
  const normArr = copyMeshAttribute(interleaved, 'normal');
  const tanArr = copyMeshAttribute(interleaved, 'tangent');
  const extraChannels = extractExtraFloatChannels(interleaved, projection);
  const { posOfVertex, posCoords } = buildPositionClasses(posArr, vertexCount);

  const basePackedBytes = new Uint8Array(
    interleaved.vertices.buffer.slice(
      interleaved.vertices.byteOffset,
      interleaved.vertices.byteOffset + interleaved.vertices.byteLength,
    ),
  );

  const pool = new HierarchyVertexPool({
    projection,
    usesPackedTangentFrame,
    hasNormal: normArr !== undefined,
    hasTangent: tanArr !== undefined,
    baseVertexCount: vertexCount,
    basePackedBytes,
    positions: Array.from(posArr),
    normals: normArr !== undefined ? Array.from(normArr) : [],
    tangents: tanArr !== undefined ? Array.from(tanArr) : [],
    extraChannels,
    posOfVertex,
    posCoords,
  });

  return ok({ pool, indices: rawIndices, sourceTriMaterials, materialSlots, fallbackSubmeshes });
}

function extractExtraFloatChannels(
  interleaved: MeshAsset,
  projection: VertexLayoutProjection,
): ExtraFloatChannel[] {
  const out: ExtraFloatChannel[] = [];
  for (const entry of projection.attributes) {
    if (
      entry.key === 'position' ||
      entry.key === 'normal' ||
      entry.key === 'tangent' ||
      entry.key === 'tangentFrame' ||
      entry.key === 'skinIndex' ||
      entry.key === 'skinWeight'
    ) {
      continue;
    }
    const copied = copyMeshAttribute(interleaved, entry.key);
    if (copied instanceof Float32Array) {
      out.push({
        key: entry.key,
        components: entry.byteLength / 4,
        byteOffset: entry.offset,
        values: Array.from(copied),
      });
    }
  }
  return out;
}

function computeFaceNormals(
  posCoords: readonly number[],
  posOfVertex: readonly number[],
  indices: Uint32Array,
  sourceKey: string,
): Result<Float64Array, ClusterLodBuildRefusal> {
  const triCount = indices.length / 3;
  const faceNormals = new Float64Array(triCount * 3);
  for (let t = 0; t < triCount; t++) {
    const p0 = posOfVertex[indices[t * 3] as number] as number;
    const p1 = posOfVertex[indices[t * 3 + 1] as number] as number;
    const p2 = posOfVertex[indices[t * 3 + 2] as number] as number;
    if (p0 === p1 || p1 === p2 || p2 === p0) {
      return err(
        makeClusterLodRefusal(
          'cluster-lod-degenerate-source-triangle',
          sourceKey,
          `triangle ${t} references duplicate position classes`,
          { triangle: t },
        ),
      );
    }
    const ax = posCoords[p0 * 3] as number;
    const ay = posCoords[p0 * 3 + 1] as number;
    const az = posCoords[p0 * 3 + 2] as number;
    const abx = (posCoords[p1 * 3] as number) - ax;
    const aby = (posCoords[p1 * 3 + 1] as number) - ay;
    const abz = (posCoords[p1 * 3 + 2] as number) - az;
    const acx = (posCoords[p2 * 3] as number) - ax;
    const acy = (posCoords[p2 * 3 + 1] as number) - ay;
    const acz = (posCoords[p2 * 3 + 2] as number) - az;
    const cx = aby * acz - abz * acy;
    const cy = abz * acx - abx * acz;
    const cz = abx * acy - aby * acx;
    const len = Math.hypot(cx, cy, cz);
    if (len <= 1e-24) {
      return err(
        makeClusterLodRefusal(
          'cluster-lod-degenerate-source-triangle',
          sourceKey,
          `triangle ${t} has zero geometric area`,
          { triangle: t },
        ),
      );
    }
    faceNormals[t * 3] = cx / len;
    faceNormals[t * 3 + 1] = cy / len;
    faceNormals[t * 3 + 2] = cz / len;
  }
  return ok(faceNormals);
}

function nextCorner(edge: number): number {
  return edge % 3 === 2 ? edge - 2 : edge + 1;
}

function attachedPair(a: number, b: number, junctions?: ScanJunctions): boolean {
  return junctions?.reversedTriangles.get(Math.floor(a / 3)) === Math.floor(b / 3);
}

function buildHalfEdgeTwins(
  posCount: number,
  posOfVertex: readonly number[],
  indices: Uint32Array,
  faceNormals: Float64Array,
  sourceKey: string,
  locked?: Uint8Array,
  junctions?: ScanJunctions,
): Result<Int32Array, ClusterLodBuildRefusal> {
  // One chain per hash bucket. Retain matched edges to detect a third face.
  // Compare the actual endpoint and third position ids, never just the hash.
  const head = new Int32Array(indices.length).fill(-1);
  const next = new Int32Array(indices.length);
  const twin = new Int32Array(indices.length).fill(-1);
  const at = (edge: number) => posOfVertex[indices[edge] as number] as number;
  for (let he = 0; he < indices.length; he++) {
    const direct = junctions?.direct.get(he);
    if (direct !== undefined) {
      twin[he] = direct;
      continue;
    }
    const u = at(he),
      v = at(nextCorner(he));
    const bucket = (Math.min(u, v) * posCount + Math.max(u, v)) % head.length;
    for (let other = head[bucket] as number; other >= 0; other = next[other] as number) {
      const x = at(other),
        y = at(nextCorner(other));
      if (!((u === x && v === y) || (u === y && v === x))) continue;
      const triangle = Math.floor(he / 3);
      if (
        at(nextCorner(nextCorner(he))) === at(nextCorner(nextCorner(other))) &&
        !attachedPair(he, other, junctions)
      ) {
        return err(
          makeClusterLodRefusal(
            'cluster-lod-contacting-thin-sheets',
            sourceKey,
            'coincident triangle pair on identical position classes',
            { triangle },
          ),
        );
      }
      if (u === x || twin[other] !== -1) {
        return err(
          makeClusterLodRefusal(
            'cluster-lod-non-manifold-edge',
            sourceKey,
            'duplicate directed half-edge or more than two incident faces',
            { triangle },
          ),
        );
      }
      twin[he] = other;
      twin[other] = he;
      break;
    }
    next[he] = head[bucket] as number;
    head[bucket] = he;
  }
  for (let he = 0; he < twin.length; he++) {
    const rev = twin[he] as number;
    if (rev >= 0 && !junctions?.opposite.has(he) && !attachedPair(he, rev, junctions)) {
      const tA = Math.floor(he / 3);
      const tB = Math.floor(rev / 3);
      const dot =
        (faceNormals[tA * 3] as number) * (faceNormals[tB * 3] as number) +
        (faceNormals[tA * 3 + 1] as number) * (faceNormals[tB * 3 + 1] as number) +
        (faceNormals[tA * 3 + 2] as number) * (faceNormals[tB * 3 + 2] as number);
      if (dot < -0.9995) {
        // Preserve both triangles of a sharp fold in the scan path.
        // Exactly flat backtracking faces still fail the ordinary guard.
        if (locked && dot > -1) {
          for (let k = 0; k < 3; k++)
            locked[posOfVertex[indices[tA * 3 + k] as number] as number] = 1;
          continue;
        }
        return err(
          makeClusterLodRefusal(
            'cluster-lod-contacting-thin-sheets',
            sourceKey,
            `zero-thickness 180-degree folded sheet across shared edge (${at(he)}, ${at(nextCorner(he))})`,
            { triangleA: tA, triangleB: tB },
          ),
        );
      }
    }
  }
  return ok(twin);
}

function validateVertexUmbrellas(
  posCount: number,
  posOfVertex: readonly number[],
  indices: Uint32Array,
  twin: Int32Array,
  sourceKey: string,
  junctions?: ScanJunctions,
): Result<void, ClusterLodBuildRefusal> {
  const triCount = indices.length / 3;
  const incidentByPos: number[][] = Array.from({ length: posCount }, () => []);
  for (let t = 0; t < triCount; t++) {
    for (let e = 0; e < 3; e++) {
      const p = posOfVertex[indices[t * 3 + e] as number] as number;
      (incidentByPos[p] as number[]).push(t);
    }
  }

  for (let p = 0; p < posCount; p++) {
    const tris = incidentByPos[p] as number[];
    if (tris.length <= 1) continue;
    if (!isSingleManifoldFan(p, tris, posOfVertex, indices, twin, junctions)) {
      return err(
        makeClusterLodRefusal(
          'cluster-lod-non-manifold-vertex',
          sourceKey,
          `pinch or multi-fan non-manifold vertex at position class ${p}`,
          { positionClass: p, incidentTriangles: tris.length },
        ),
      );
    }
  }
  return ok(undefined);
}

function isSingleManifoldFan(
  p: number,
  tris: readonly number[],
  posOfVertex: readonly number[],
  indices: Uint32Array,
  twin: Int32Array,
  junctions?: ScanJunctions,
): boolean {
  const triSet = new Set<number>(tris);
  const visited = new Set<number>([tris[0] as number]);
  const queue: number[] = [tris[0] as number];
  let boundaryTouches = 0;

  for (const t of tris) {
    for (let e = 0; e < 3; e++) {
      const u = posOfVertex[indices[t * 3 + e] as number] as number;
      const v = posOfVertex[indices[t * 3 + ((e + 1) % 3)] as number] as number;
      if ((u === p || v === p) && twin[t * 3 + e] === -1) boundaryTouches += 1;
    }
  }
  if (boundaryTouches > 2) return false;

  while (queue.length > 0) {
    const curr = queue.pop() as number;
    for (let e = 0; e < 3; e++) {
      const u = posOfVertex[indices[curr * 3 + e] as number] as number;
      const v = posOfVertex[indices[curr * 3 + ((e + 1) % 3)] as number] as number;
      if (u !== p && v !== p) continue;
      const tw = twin[curr * 3 + e] as number;
      if (tw < 0) continue;
      const peers = junctions?.opposite.get(curr * 3 + e);
      for (let iPeer = 0; iPeer < (peers?.length ?? 1); iPeer++) {
        const adj = peers?.[iPeer] ?? tw;
        const nb = Math.floor(adj / 3);
        if (triSet.has(nb) && !visited.has(nb)) {
          visited.add(nb);
          queue.push(nb);
        }
      }
    }
  }
  return visited.size === tris.length;
}

function pointProjectsInsideTriangle(
  px: number,
  py: number,
  pz: number,
  posCoords: readonly number[],
  p0: number,
  p1: number,
  p2: number,
): boolean {
  const ax = posCoords[p0 * 3] as number;
  const ay = posCoords[p0 * 3 + 1] as number;
  const az = posCoords[p0 * 3 + 2] as number;
  const v0x = (posCoords[p2 * 3] as number) - ax;
  const v0y = (posCoords[p2 * 3 + 1] as number) - ay;
  const v0z = (posCoords[p2 * 3 + 2] as number) - az;
  const v1x = (posCoords[p1 * 3] as number) - ax;
  const v1y = (posCoords[p1 * 3 + 1] as number) - ay;
  const v1z = (posCoords[p1 * 3 + 2] as number) - az;
  const v2x = px - ax;
  const v2y = py - ay;
  const v2z = pz - az;

  const dot00 = v0x * v0x + v0y * v0y + v0z * v0z;
  const dot01 = v0x * v1x + v0y * v1y + v0z * v1z;
  const dot02 = v0x * v2x + v0y * v2y + v0z * v2z;
  const dot11 = v1x * v1x + v1y * v1y + v1z * v1z;
  const dot12 = v1x * v2x + v1y * v2y + v1z * v2z;
  const denom = dot00 * dot11 - dot01 * dot01;
  if (denom <= 1e-24) return false;
  const u = (dot11 * dot02 - dot01 * dot12) / denom;
  const v = (dot00 * dot12 - dot01 * dot02) / denom;
  return u >= -1e-3 && v >= -1e-3 && u + v <= 1 + 1e-3;
}

function detectDisconnectedContactingSheets(
  posCoords: readonly number[],
  posOfVertex: readonly number[],
  indices: Uint32Array,
  faceNormals: Float64Array,
  diagonal: number,
  sourceKey: string,
): Result<void, ClusterLodBuildRefusal> {
  const triCount = indices.length / 3;
  const cellSize = Math.max(diagonal * 0.08, 1e-3);
  const thicknessTol = Math.max(diagonal * 2.5e-4, 1e-6);
  const centroids = new Float64Array(triCount * 3);
  const buckets = new Map<string, number[]>();

  for (let t = 0; t < triCount; t++) {
    const p0 = posOfVertex[indices[t * 3] as number] as number;
    const p1 = posOfVertex[indices[t * 3 + 1] as number] as number;
    const p2 = posOfVertex[indices[t * 3 + 2] as number] as number;
    const cx =
      ((posCoords[p0 * 3] as number) +
        (posCoords[p1 * 3] as number) +
        (posCoords[p2 * 3] as number)) /
      3;
    const cy =
      ((posCoords[p0 * 3 + 1] as number) +
        (posCoords[p1 * 3 + 1] as number) +
        (posCoords[p2 * 3 + 1] as number)) /
      3;
    const cz =
      ((posCoords[p0 * 3 + 2] as number) +
        (posCoords[p1 * 3 + 2] as number) +
        (posCoords[p2 * 3 + 2] as number)) /
      3;
    centroids[t * 3] = cx;
    centroids[t * 3 + 1] = cy;
    centroids[t * 3 + 2] = cz;
    const gx = Math.floor(cx / cellSize);
    const gy = Math.floor(cy / cellSize);
    const gz = Math.floor(cz / cellSize);
    const key = `${gx}:${gy}:${gz}`;
    let list = buckets.get(key);
    if (list === undefined) {
      list = [];
      buckets.set(key, list);
    }
    list.push(t);
  }

  for (let tA = 0; tA < triCount; tA++) {
    const cx = centroids[tA * 3] as number;
    const cy = centroids[tA * 3 + 1] as number;
    const cz = centroids[tA * 3 + 2] as number;
    const gx = Math.floor(cx / cellSize);
    const gy = Math.floor(cy / cellSize);
    const gz = Math.floor(cz / cellSize);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          const candidates = buckets.get(`${gx + dx}:${gy + dy}:${gz + dz}`);
          if (candidates === undefined) continue;
          const hit = findOpposingSheetHit(
            tA,
            candidates,
            posCoords,
            posOfVertex,
            indices,
            faceNormals,
            centroids,
            thicknessTol,
          );
          if (hit >= 0) {
            return err(
              makeClusterLodRefusal(
                'cluster-lod-contacting-thin-sheets',
                sourceKey,
                `opposing contacting thin sheets detected between triangles ${tA} and ${hit}`,
                { triangleA: tA, triangleB: hit },
              ),
            );
          }
        }
      }
    }
  }
  return ok(undefined);
}

function findOpposingSheetHit(
  tA: number,
  candidates: readonly number[],
  posCoords: readonly number[],
  posOfVertex: readonly number[],
  indices: Uint32Array,
  faceNormals: Float64Array,
  centroids: Float64Array,
  thicknessTol: number,
): number {
  const a0 = posOfVertex[indices[tA * 3] as number] as number;
  const a1 = posOfVertex[indices[tA * 3 + 1] as number] as number;
  const a2 = posOfVertex[indices[tA * 3 + 2] as number] as number;
  const nAx = faceNormals[tA * 3] as number;
  const nAy = faceNormals[tA * 3 + 1] as number;
  const nAz = faceNormals[tA * 3 + 2] as number;
  const cAx = centroids[tA * 3] as number;
  const cAy = centroids[tA * 3 + 1] as number;
  const cAz = centroids[tA * 3 + 2] as number;

  for (const tB of candidates) {
    if (tB <= tA) continue;
    const b0 = posOfVertex[indices[tB * 3] as number] as number;
    const b1 = posOfVertex[indices[tB * 3 + 1] as number] as number;
    const b2 = posOfVertex[indices[tB * 3 + 2] as number] as number;
    if (sharesAnyPos(a0, a1, a2, b0, b1, b2)) continue;

    const dot =
      nAx * (faceNormals[tB * 3] as number) +
      nAy * (faceNormals[tB * 3 + 1] as number) +
      nAz * (faceNormals[tB * 3 + 2] as number);
    if (dot > -0.92) continue;

    const cBx = centroids[tB * 3] as number;
    const cBy = centroids[tB * 3 + 1] as number;
    const cBz = centroids[tB * 3 + 2] as number;
    const planeDist = Math.abs(nAx * (cBx - cAx) + nAy * (cBy - cAy) + nAz * (cBz - cAz));
    if (planeDist > thicknessTol) continue;

    if (
      pointProjectsInsideTriangle(cBx, cBy, cBz, posCoords, a0, a1, a2) ||
      pointProjectsInsideTriangle(cAx, cAy, cAz, posCoords, b0, b1, b2)
    ) {
      return tB;
    }
  }
  return -1;
}

function sharesAnyPos(
  a0: number,
  a1: number,
  a2: number,
  b0: number,
  b1: number,
  b2: number,
): boolean {
  return (
    a0 === b0 ||
    a0 === b1 ||
    a0 === b2 ||
    a1 === b0 ||
    a1 === b1 ||
    a1 === b2 ||
    a2 === b0 ||
    a2 === b1 ||
    a2 === b2
  );
}

// Mirrored UV islands also constrain collapses when they share vertex indices.
function uvOrientation(indices: Uint32Array, uv: readonly number[]): Uint8Array {
  const orientation = new Uint8Array(indices.length / 3);
  for (let t = 0; t < orientation.length; t++) {
    const a = 2 * (indices[t * 3] as number),
      b = 2 * (indices[t * 3 + 1] as number),
      c = 2 * (indices[t * 3 + 2] as number);
    const x = uv[a] as number,
      y = uv[a + 1] as number;
    orientation[t] = Number(
      ((uv[b] as number) - x) * ((uv[c + 1] as number) - y) <
        ((uv[b + 1] as number) - y) * ((uv[c] as number) - x),
    );
  }
  return orientation;
}

function classifyBoundaryAndHardEdges(
  pool: HierarchyVertexPool,
  indices: Uint32Array,
  sourceTriMaterials: Uint16Array,
  twin: Int32Array,
  locked?: Uint8Array,
): {
  readonly hardHalfEdges: Uint8Array;
  readonly openBoundaryEdgeCount: number;
  readonly hardAttributeEdgeCount: number;
  readonly crossMaterialEdgeCount: number;
} {
  const uv = locked && pool.extraChannels.find((c) => c.key === 'uv');
  const orientation = uv && uvOrientation(indices, uv.values);
  const heCount = indices.length;
  const hardHalfEdges = new Uint8Array(heCount);
  let openBoundaryEdgeCount = 0;
  let hardPairs = 0;
  let crossMaterialPairs = 0;

  for (let he = 0; he < heCount; he++) {
    const tw = twin[he] as number;
    if (tw < 0) {
      if (locked) {
        locked[pool.posOfVertex[indices[he] as number] as number] = 1;
        locked[pool.posOfVertex[indices[nextCorner(he)] as number] as number] = 1;
      }
      openBoundaryEdgeCount += 1;
      continue;
    }
    const tA = Math.floor(he / 3);
    const eA = he % 3;
    const vA0 = indices[tA * 3 + eA] as number;
    const vA1 = indices[tA * 3 + ((eA + 1) % 3)] as number;

    const tB = Math.floor(tw / 3);
    const eB = tw % 3;
    const vB0 = indices[tB * 3 + eB] as number;
    const vB1 = indices[tB * 3 + ((eB + 1) % 3)] as number;

    // A split at only one endpoint still constrains the entire edge.
    const protectedSplit =
      locked && (vA0 !== vB1 || vA1 !== vB0 || orientation?.[tA] !== orientation?.[tB]);
    if (protectedSplit) {
      locked[pool.posOfVertex[vA0] as number] = 1;
      locked[pool.posOfVertex[vA1] as number] = 1;
    }
    const isCrossMat = (sourceTriMaterials[tA] ?? 0) !== (sourceTriMaterials[tB] ?? 0);
    if (isCrossMat && he < tw) crossMaterialPairs += 1;

    if (
      protectedSplit ||
      isCrossMat ||
      !pool.areWedgesCompatible(vA0, vB1) ||
      !pool.areWedgesCompatible(vA1, vB0)
    ) {
      hardHalfEdges[he] = 1;
      if (he < tw) hardPairs += 1;
    }
  }
  return {
    hardHalfEdges,
    openBoundaryEdgeCount,
    hardAttributeEdgeCount: hardPairs,
    crossMaterialEdgeCount: crossMaterialPairs,
  };
}

function computeSourceGeometryDigest(
  pool: HierarchyVertexPool,
  indices: Uint32Array,
  fallbackSubmeshes: readonly ClusterLodFallbackSubmesh[],
): string {
  const snap = pool.snapshot();
  const idxBytes = new Uint8Array(indices.buffer, indices.byteOffset, indices.byteLength);
  if (fallbackSubmeshes.length === 1 && fallbackSubmeshes[0]?.materialSlot === 0) {
    return `sha256:${sha256([`stride:${snap.vertexStrideBytes}:mask:${snap.attributeMask}:`, snap.vertexBytes, idxBytes])}`;
  }
  const subKey = fallbackSubmeshes
    .map((s) => `${s.firstIndex}:${s.indexCount}:${s.materialSlot}`)
    .join(',');
  return `sha256:${sha256([`stride:${snap.vertexStrideBytes}:mask:${snap.attributeMask}:subs:${subKey}:`, snap.vertexBytes, idxBytes])}`;
}

export function analyzeTopologyDomain(
  mesh: MeshAsset,
  sourceKey: string,
  allowMultiMaterial = true,
): Result<AnalyzedTopologyDomain, ClusterLodBuildRefusal> {
  return analyzeDomain(mesh, sourceKey, allowMultiMaterial);
}

// A connected surface has no disconnected opposing sheet. Prove this from
// reverse edges before accepting folds, never from a distance tolerance.
function isConnectedSurface(twin: Int32Array, junctions?: ScanJunctions): boolean {
  const queue = new Uint32Array(twin.length / 3);
  const seen = new Uint8Array(queue.length);
  seen[0] = 1;
  let end = 1;
  for (let i = 0; i < end; i++) {
    const start = (queue[i] as number) * 3;
    for (let k = 0; k < 3; k++) {
      const edge = twin[start + k] as number;
      if (edge < 0) continue;
      const peers = junctions?.opposite.get(start + k);
      for (let iPeer = 0; iPeer < (peers?.length ?? 1); iPeer++) {
        const adj = peers?.[iPeer] ?? edge;
        const next = Math.floor(adj / 3);
        if (!seen[next]) {
          seen[next] = 1;
          queue[end++] = next;
        }
      }
    }
  }
  return end === queue.length;
}

export function analyzeDomain(
  mesh: MeshAsset,
  sourceKey: string,
  allowMultiMaterial: boolean,
  scanBoundary?: 'closed' | 'lock-open',
): Result<AnalyzedTopologyDomain & { readonly scanLocks?: Uint8Array }, ClusterLodBuildRefusal> {
  const adm = validateMeshAdmission(mesh, sourceKey, allowMultiMaterial);
  if (!adm.ok) return adm;

  const extracted = extractVertexPool(mesh, sourceKey);
  if (!extracted.ok) return extracted;
  const { pool, indices, sourceTriMaterials, materialSlots, fallbackSubmeshes } = extracted.value;

  const normalsRes = computeFaceNormals(pool.posCoords, pool.posOfVertex, indices, sourceKey);
  if (!normalsRes.ok) return normalsRes;

  const scanLocks = scanBoundary ? new Uint8Array(pool.positionClassCount) : undefined;
  const match = (junctions?: ScanJunctions) =>
    buildHalfEdgeTwins(
      pool.positionClassCount,
      pool.posOfVertex,
      indices,
      normalsRes.value,
      sourceKey,
      scanLocks,
      junctions,
    );
  const strict = match();
  const junctions =
    !strict.ok && scanBoundary === 'lock-open' && scanLocks
      ? scanJunctions(indices, pool.posOfVertex, scanLocks)
      : undefined;
  const twinRes = junctions ? match(junctions) : strict;
  if (!twinRes.ok) return twinRes;

  const umbRes = validateVertexUmbrellas(
    pool.positionClassCount,
    pool.posOfVertex,
    indices,
    twinRes.value,
    sourceKey,
    junctions,
  );
  if (!umbRes.ok) return umbRes;

  const basePositions = Float32Array.from(pool.positions);
  const aabb = computePositionAabb(basePositions, pool.baseVertexCount);

  if (scanLocks) {
    if (scanBoundary === 'closed' && twinRes.value.includes(-1)) {
      return err(
        makeClusterLodRefusal(
          'cluster-lod-invalid-input',
          sourceKey,
          'closed scan contains an open boundary',
        ),
      );
    }
    if (!isConnectedSurface(twinRes.value, junctions)) {
      return err(
        makeClusterLodRefusal(
          'cluster-lod-invalid-input',
          sourceKey,
          'scan requires a single connected manifold surface',
        ),
      );
    }
  } else {
    const sheetRes = detectDisconnectedContactingSheets(
      pool.posCoords,
      pool.posOfVertex,
      indices,
      normalsRes.value,
      aabb.diagonal,
      sourceKey,
    );
    if (!sheetRes.ok) return sheetRes;
  }
  const edgeStats = classifyBoundaryAndHardEdges(
    pool,
    indices,
    sourceTriMaterials,
    twinRes.value,
    scanLocks,
  );
  const cx = Math.fround(0.5 * (aabb.min[0] + aabb.max[0]));
  const cy = Math.fround(0.5 * (aabb.min[1] + aabb.max[1]));
  const cz = Math.fround(0.5 * (aabb.min[2] + aabb.max[2]));
  const cr = Math.fround(0.5 * aabb.diagonal * (1 + 2e-5) + 1e-6);

  return ok({
    pool,
    sourceIndices: indices,
    sourceTriMaterials,
    materialSlots,
    fallbackSubmeshes,
    triangleCount: indices.length / 3,
    ...(junctions ? { junctions } : {}),
    twinHalfEdge: twinRes.value,
    hardHalfEdges: edgeStats.hardHalfEdges,
    openBoundaryEdgeCount: edgeStats.openBoundaryEdgeCount,
    hardAttributeEdgeCount: edgeStats.hardAttributeEdgeCount,
    crossMaterialEdgeCount: edgeStats.crossMaterialEdgeCount,
    boundsMin: aabb.min,
    boundsMax: aabb.max,
    boundsSphere: [cx, cy, cz, cr],
    diagonal: aabb.diagonal,
    ...(scanLocks ? { scanLocks } : {}),
    sourceGeometryDigest: computeSourceGeometryDigest(pool, indices, fallbackSubmeshes),
  });
}
