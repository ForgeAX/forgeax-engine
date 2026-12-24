// Static FXCL extension. The original cluster and group tables retain ownership
// of topology, the visibility sphere and the generating group's LOD sphere.
import type { ClusterLodAsset, ClusterLodClusterRecord } from './cluster-lod-contract.js';

export const CLUSTER_LOD_RASTER_BOUNDS_STRIDE_BYTES = 28;

export interface ClusterLodRasterBounds {
  readonly center: readonly [number, number, number];
  readonly extent: readonly [number, number, number];
  /** Negative for finest clusters, including those with no consumer. */
  readonly edgeLength: number;
  readonly lodError: number;
  readonly lodSphere: readonly [number, number, number, number];
}

// The wire uses round-to-nearest-even at binary16 midpoints. The texture
// upload converter rounds ties away from zero. Inputs here are unsigned f32.
function packMagnitude(value: number): number {
  if (value >= 65520) return 0x7c00;
  const exp = Math.max(-14, Math.floor(Math.log2(value)));
  const units = value * 2 ** (10 - exp);
  const lower = Math.floor(units);
  const fraction = units - lower;
  const up = fraction > 0.5 || (fraction === 0.5 && (lower & 1) !== 0);
  return (exp + 14) * 1024 + lower + Number(up);
}

export function unpackMagnitude(bits: number): number {
  const exp = (bits >>> 10) & 31;
  if (exp === 31) return Infinity;
  return ((bits & 1023) + (exp === 0 ? 0 : 1024)) * 2 ** (Math.max(1, exp) - 25);
}

const f32 = Math.fround;

function writeBounds(
  out: DataView,
  offset: number,
  vertices: DataView,
  asset: ClusterLodAsset,
  cluster: ClusterLodClusterRecord,
): boolean {
  const stride = asset.header.vertexStrideBytes;
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  let longestSquared = 0;
  const end = cluster.firstIndex + cluster.indexCount;
  for (let first = cluster.firstIndex; first < end; first += 3) {
    // Close each triangle independently. Never measure a strip edge between faces.
    const last = (asset.indices[first + 2] as number) * stride;
    let px = vertices.getFloat32(last, true);
    let py = vertices.getFloat32(last + 4, true);
    let pz = vertices.getFloat32(last + 8, true);
    for (let i = first; i < first + 3; i++) {
      const at = (asset.indices[i] as number) * stride;
      const x = vertices.getFloat32(at, true);
      const y = vertices.getFloat32(at + 4, true);
      const z = vertices.getFloat32(at + 8, true);
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      minZ = Math.min(minZ, z);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
      maxZ = Math.max(maxZ, z);
      const dx = f32(x - px),
        dy = f32(y - py),
        dz = f32(z - pz);
      longestSquared = Math.max(
        longestSquared,
        f32(f32(f32(dx * dx) + f32(dy * dy)) + f32(dz * dz)),
      );
      px = x;
      py = y;
      pz = z;
    }
  }
  const leaf = cluster.producer === 0;
  const error = leaf ? 0 : asset.groups[cluster.producer - 1]?.error;
  const edge = f32(Math.sqrt(longestSquared));
  if (error === undefined || !Number.isFinite(edge)) return false;
  out.setFloat32(offset, f32(minX + maxX) * 0.5, true);
  out.setFloat32(offset + 4, f32(minY + maxY) * 0.5, true);
  out.setFloat32(offset + 8, f32(minZ + maxZ) * 0.5, true);
  out.setUint16(offset + 12, packMagnitude(error), true);
  out.setUint16(offset + 14, packMagnitude(edge) | (leaf ? 0x8000 : 0), true);
  out.setFloat32(offset + 16, f32(maxX - minX) * 0.5, true);
  out.setFloat32(offset + 20, f32(maxY - minY) * 0.5, true);
  out.setFloat32(offset + 24, f32(maxZ - minZ) * 0.5, true);
  return Number.isFinite(
    out.getFloat32(offset, true) +
      out.getFloat32(offset + 4, true) +
      out.getFloat32(offset + 8, true),
  );
}

/** After index and topology validation, encode in place or check one record at a time. */
export function processRasterBounds(
  asset: ClusterLodAsset,
  bytes: Uint8Array,
  mode: 'encode' | 'verify',
): number | undefined {
  const vertices = new DataView(
    asset.vertexBytes.buffer,
    asset.vertexBytes.byteOffset,
    asset.vertexBytes.byteLength,
  );
  const packed = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const stride = CLUSTER_LOD_RASTER_BOUNDS_STRIDE_BYTES;
  const out = mode === 'encode' ? packed : new DataView(new ArrayBuffer(stride));
  for (let i = 0; i < asset.clusters.length; i++) {
    const cluster = asset.clusters[i];
    if (!cluster || !writeBounds(out, mode === 'encode' ? i * stride : 0, vertices, asset, cluster))
      return i;
    if (mode === 'verify') {
      for (let j = 0; j < stride; j += 4) {
        if (out.getUint32(j, true) !== packed.getUint32(i * stride + j, true)) return i;
      }
    }
  }
  return undefined;
}
