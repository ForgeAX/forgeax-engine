import { err, ok, type Result } from '@forgeax/engine-types';
import { rustExtSubdivideReport } from '@forgeax/modeling-kernel';
import type { ModelingError } from '../errors';
import { decodeSnapshot, encodeSnapshotWithMaps } from '../fxem';
import { NONE } from '../mesh';
import { kernelErrorToModelingError, syncRustToTs, syncTsToRust } from '../mesh-store-rust';
import { TS_BACKEND_IDENTITY } from './boolean-ts';
import type {
  BackendOutput,
  ComputeBackend,
  ComputeJobKind,
  ComputeJobRequest,
  SubdivideJobParams,
  WorkMeter,
} from './job';

/**
 * Faces after `levels` refinements: every selected n-gon becomes n quads, later levels
 * multiply by four; unselected faces stay one face. Infinity once it passes `limit`.
 */
export function subdividedFaceCount(
  corners: number,
  untouched: number,
  levels: number,
  limit: number,
): number {
  let faces = corners;
  for (let level = 1; level < levels; level++) {
    faces *= 4;
    if (faces + untouched > limit) return Infinity;
  }
  return faces + untouched;
}

function runSubdivide(
  request: ComputeJobRequest<'subdivide'>,
  work: WorkMeter,
): Result<BackendOutput<'subdivide'>, ModelingError> {
  const params: SubdivideJobParams = request.params;
  const decoded = decodeSnapshot(request.inputs[0] as Uint8Array);
  if (!decoded.ok) return decoded;
  const mesh = decoded.value;
  const inputFaces = mesh.faces();
  const selectedIds =
    params.faces === 'all' ? inputFaces : params.faces.map((i) => inputFaces[i] as number);
  let corners = 0;
  for (const f of selectedIds) corners += mesh.fLen[f] as number;
  const untouched = inputFaces.length - selectedIds.length;
  const estimate = subdividedFaceCount(corners, untouched, params.levels, Infinity);
  if (!work.spend(estimate * 4)) return err(work.failure as ModelingError);
  const synced = syncTsToRust(mesh);
  if (!synced.ok) return synced;
  const store = synced.value;
  try {
    const res = rustExtSubdivideReport(store.rustMesh, selectedIds, {
      levels: params.levels,
      scheme: params.scheme,
      boundary: params.boundary,
      ...(params.creaseSharpness === undefined ? {} : { creaseSharpness: params.creaseSharpness }),
      originCapacity: Math.min(0x0100_0000, estimate),
    });
    if (!res.ok) return err(kernelErrorToModelingError(res.error));
    syncRustToTs(store, mesh);
    const { bytes, faceMap } = encodeSnapshotWithMaps(mesh);
    const outFaces = mesh.faces();
    const face = new Int32Array(mesh.faceCount).fill(NONE);
    const origin = res.value.origin;
    if (origin !== undefined) {
      for (let i = 0; i < outFaces.length; i++) {
        const f = outFaces[i] as number;
        face[faceMap[f] as number] = origin[i] ?? NONE;
      }
    }
    return ok({
      status: 'ok',
      outputs: [bytes],
      provenance: [{ face }],
      metrics: {
        inputFaces: inputFaces.length,
        refinedFaces: selectedIds.length,
        outputFaces: mesh.faceCount,
        outputVertices: mesh.vertexCount,
      },
      locations: [],
    });
  } finally {
    store.dispose();
  }
}

/** Built-in `subdivide` compute backend backed by the Rust modeling kernel. */
export const tsSubdivideBackend: ComputeBackend = {
  name: 'ts',
  identity: TS_BACKEND_IDENTITY,
  supports: (kind: ComputeJobKind) => kind === 'subdivide',
  quality: () => 'baseline',
  run<K extends ComputeJobKind>(
    request: ComputeJobRequest<K>,
    work: WorkMeter,
  ): Result<BackendOutput<K>, ModelingError> {
    return runSubdivide(request as ComputeJobRequest<'subdivide'>, work) as Result<
      BackendOutput<K>,
      ModelingError
    >;
  },
};
