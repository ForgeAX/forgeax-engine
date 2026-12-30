import { CLUSTER_LOD_VISIBLE_RECORD_BYTES } from './cluster-lod-hierarchy.js';
import {
  CLUSTER_LOD_MAX_BATCH_BUFFER_BYTES,
  type ClusterLodAssetTables,
} from './cluster-lod-types.js';

/** One fixed, opaque, rigid bin. Reuse the selected hierarchy table before any HZB partition. */
export interface ClusterRasterInput {
  readonly output: 'visibility' | 'depth';
  readonly textureAtomic64: boolean;
  readonly deviceGeneration: number;
  readonly softwareProgram: number;
  /** Compiler evidence for the actual raster entry. Material shading occurs later. */
  readonly compiled?:
    | {
        readonly deviceGeneration: number;
        readonly program: number;
        readonly derivatives: 'unknown' | 'used' | 'none';
      }
    | undefined;
  readonly width: number;
  readonly height: number;
  readonly viewProj: Float32Array;
  readonly projectionY: number;
  readonly far: number;
  readonly firstVisible: number;
  readonly frontFace: GPUFrontFace;
  readonly twoSided: boolean;
  readonly vertexStrideBytes: number;
  readonly batchSize: number;
  readonly visibleRecordStride: number;
  readonly clusterCount: number;
  readonly sectionCount: number;
  readonly partitioned?: boolean;
  readonly rasterBoundsBytes: Uint8Array | undefined;
}

const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
// Hardware vs compute fine-raster pixel-edge threshold and optional FXCL table stride.
const MIN_PIXELS_PER_EDGE_HW = 32;
const RASTER_BOUNDS_BYTES = 28;

/**
 * Check decoded static tables before allocating raster resources. Keep the
 * original paired hardware draws on rejection. Only the decoder verifies the
 * contents against the final geometry. Availability does not authorize compute.
 */
export function classifyClusterRasterBounds(
  tables: Pick<ClusterLodAssetTables, 'clusterCount' | 'rasterBoundsBytes'>,
):
  | 'available'
  | 'hardware-missing-bounds'
  | 'hardware-invalid-bounds-size'
  | 'hardware-bounds-over-budget' {
  const { clusterCount, rasterBoundsBytes } = tables;
  if (!rasterBoundsBytes) return 'hardware-missing-bounds';
  if (
    !positive(clusterCount) ||
    rasterBoundsBytes.byteLength !== clusterCount * RASTER_BOUNDS_BYTES
  )
    return 'hardware-invalid-bounds-size';
  return rasterBoundsBytes.byteLength > CLUSTER_LOD_MAX_BATCH_BUFFER_BYTES
    ? 'hardware-bounds-over-budget'
    : 'available';
}

function validView(input: ClusterRasterInput): boolean {
  return (
    positive(input.width) &&
    positive(input.height) &&
    input.width <= 65535 &&
    input.height <= 65535 &&
    (input.output !== 'depth' ||
      input.width * input.height * 4 <= CLUSTER_LOD_MAX_BATCH_BUFFER_BYTES) &&
    input.viewProj.length === 16 &&
    input.viewProj.every(Number.isFinite) &&
    Number.isFinite(Math.fround(input.projectionY * input.height)) &&
    Math.fround(input.projectionY) !== 0 &&
    input.far > 0 &&
    positive(input.vertexStrideBytes) &&
    input.vertexStrideBytes >= 12 &&
    input.vertexStrideBytes % 4 === 0 &&
    input.vertexStrideBytes <= CLUSTER_LOD_MAX_BATCH_BUFFER_BYTES
  );
}

function validTables(input: ClusterRasterInput, slots: number): boolean {
  return (
    !input.partitioned &&
    input.sectionCount === 1 &&
    positive(input.batchSize) &&
    input.batchSize <= 65535 &&
    positive(input.visibleRecordStride) &&
    Math.ceil(input.visibleRecordStride / 64) <= 65535 &&
    input.visibleRecordStride <= input.clusterCount &&
    classifyClusterRasterBounds(input) === 'available' &&
    slots * CLUSTER_LOD_VISIBLE_RECORD_BYTES <= CLUSTER_LOD_MAX_BATCH_BUFFER_BYTES &&
    Number.isSafeInteger(input.firstVisible) &&
    input.firstVisible >= 0 &&
    input.firstVisible + slots <= 0xffffff
  );
}

/**
 * Sidecar for a completed cut. Omit the whole sidecar on rejection. A missing or
 * stale compile result still permits a hardware-only reference for the same IDs.
 */
export function planClusterRaster(input: ClusterRasterInput) {
  const slots = input.batchSize * input.visibleRecordStride;
  if (!validView(input) || !validTables(input, slots)) return undefined;
  if (input.output === 'visibility' && !input.textureAtomic64) return undefined;
  const compiled = input.compiled;
  const software =
    compiled?.derivatives === 'none' &&
    positive(input.softwareProgram) &&
    compiled.program === input.softwareProgram &&
    positive(input.deviceGeneration) &&
    compiled.deviceGeneration === input.deviceGeneration;
  const uniforms = new Uint32Array(24);
  const floats = new Float32Array(uniforms.buffer);
  floats.set(input.viewProj);
  uniforms.set(
    [input.width, input.height, input.visibleRecordStride, input.vertexStrideBytes / 4],
    16,
  );
  floats[20] = (input.height * 0.5 * Math.abs(input.projectionY)) / MIN_PIXELS_PER_EDGE_HW;
  floats[21] = input.far;
  uniforms[22] =
    Number(software) | (Number(input.twoSided) << 1) | (Number(input.frontFace === 'cw') << 2);
  uniforms[23] = input.firstVisible;
  return { uniforms, software, binBytes: 32 + slots * 4 };
}
