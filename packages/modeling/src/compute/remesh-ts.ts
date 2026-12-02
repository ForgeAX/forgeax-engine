import { err, ok, type Result } from '@forgeax/engine-types';
import { rustExtRemeshJob } from '@forgeax/modeling-kernel';
import { type ModelingError, modelingError } from '../errors';
import { decodeSnapshot, encodeSnapshot } from '../fxem';
import { EditMesh } from '../mesh';
import { kernelErrorToModelingError, syncRustToTs, syncTsToRust } from '../mesh-store-rust';
import type { BackendOutput, ComputeJobRequest, ComputeLocation, WorkMeter } from './job';

/**
 * Built-in `remesh` job runner (`simplify`, `isotropic`, `tiling`) backed unconditionally
 * by the Rust WASM modeling kernel (`mk_remesh_job`).
 */
export function runRemeshJob(
  request: ComputeJobRequest<'remesh'>,
  work: WorkMeter,
): Result<BackendOutput<'remesh'>, ModelingError> {
  const params = request.params;
  const decoded = decodeSnapshot(request.inputs[0] ?? new Uint8Array());
  if (!decoded.ok) return decoded;
  const inStoreRes = syncTsToRust(decoded.value);
  if (!inStoreRes.ok) return inStoreRes;
  const inStore = inStoreRes.value;
  const outStoreRes = syncTsToRust(new EditMesh());
  if (!outStoreRes.ok) {
    inStore.dispose();
    return outStoreRes;
  }
  const outStore = outStoreRes.value;
  outStore.syncNameTablesFrom(inStore);
  try {
    const remaining = Math.max(0, work.budget - work.units);
    const res = rustExtRemeshJob(inStore.rustMesh, outStore.rustMesh, params, remaining);
    if (!res.ok) {
      if (res.error.code === 'kernel-precondition' && res.error.field === 'work-budget') {
        work.spend(Math.max(1, work.budget - work.units + 1));
        if (work.failure !== undefined) return err(work.failure);
        return err(
          modelingError('model-work-budget', 'compute job stays within its work budget', {
            budget: work.budget,
          }),
        );
      }
      return err(kernelErrorToModelingError(res.error));
    }
    if (!work.spend(res.value.workSpent)) return err(work.failure as ModelingError);

    const rep = res.value;
    const out = new EditMesh();
    const synced = syncRustToTs(outStore, out);
    if (!synced.ok) return synced;

    const live = out.faces();
    const { mesh: compacted, faceMap } = out.compact();
    const face = new Int32Array(compacted.faceCount).fill(-1);
    for (let i = 0; i < live.length; i++) {
      const f = live[i] as number;
      const g = faceMap[f] as number;
      if (g >= 0 && g < face.length) {
        face[g] = rep.provenance[i] ?? -1;
      }
    }
    const locations: ComputeLocation[] = rep.locations.map((position) => ({
      reason: 'non-manifold-edge',
      position,
    }));
    return ok({
      status: rep.status,
      outputs: [encodeSnapshot(compacted)],
      provenance: [{ face }],
      metrics: rep.metrics,
      locations,
    });
  } finally {
    inStore.dispose();
    outStore.dispose();
  }
}
