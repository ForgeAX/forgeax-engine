import { err, ok, type Result } from '@forgeax/engine-types';
import { rustExtSkinBindReport } from '@forgeax/modeling-kernel';
import { type ModelingError, modelingError } from '../errors';
import { decodeSnapshot } from '../fxem';
import { dot, length, sub, type Tuple3 } from '../geom';
import { kernelErrorToModelingError, syncTsToRust } from '../mesh-store-rust';
import { TS_BACKEND_IDENTITY } from './boolean-ts';
import type {
  BackendOutput,
  ComputeBackend,
  ComputeJobKind,
  ComputeJobRequest,
  ComputeLocation,
  SkinBindJobParams,
  SkinBone,
  WorkMeter,
} from './job';

/** Weights per vertex in the output (the Skinning kernel's four influences). */
export const SKIN_INFLUENCES = 4;

/** Distance from `p` to segment `a`-`b` (a point when they coincide). */
function segmentDistance(p: Tuple3, a: Tuple3, b: Tuple3): number {
  const m = sub(b, a);
  const t = sub(p, a);
  const c1 = dot(m, t);
  if (c1 <= 0) return length(t);
  const c2 = dot(m, m);
  if (c2 <= c1) return length(sub(p, b));
  const s = c1 / c2;
  return length([t[0] - m[0] * s, t[1] - m[1] * s, t[2] - m[2] * s]);
}

/** Distance to a bone fan: the segments from its root to every tip, or the root alone. */
export function boneDistance(bone: SkinBone, p: Tuple3): number {
  if (bone.tips.length === 0) return length(sub(p, bone.root));
  let best = Infinity;
  for (const tip of bone.tips) best = Math.min(best, segmentDistance(p, bone.root, tip));
  return best;
}

function rejectParams(expected: string, detail: Record<string, unknown>) {
  return err(modelingError('model-invalid-argument', expected, detail));
}

function checkParams(p: SkinBindJobParams, vertexCount: number): Result<void, ModelingError> {
  const finite = (x: unknown) => typeof x === 'number' && Number.isFinite(x);
  if (!Array.isArray(p.bones) || p.bones.length === 0 || p.bones.length > 0xffff) {
    return rejectParams('one to 65535 bones', { bones: p.bones?.length });
  }
  for (const [b, bone] of p.bones.entries()) {
    const points = [bone.root, ...(bone.tips ?? [])];
    if (!points.every((q) => Array.isArray(q) && q.length === 3 && q.every(finite))) {
      return rejectParams('bone roots and tips are finite [x, y, z]', { bone: b });
    }
  }
  if (!Number.isInteger(p.resolution) || p.resolution < 4 || p.resolution > 256) {
    return rejectParams('resolution is an integer in [4, 256]', { resolution: p.resolution });
  }
  if (!finite(p.stiffness) || p.stiffness < 0 || p.stiffness > 1) {
    return rejectParams('stiffness in [0, 1]', { stiffness: p.stiffness });
  }
  if (!Number.isInteger(p.smoothing) || p.smoothing < 0 || p.smoothing > 1000) {
    return rejectParams('smoothing is an iteration count in [0, 1000]', {
      smoothing: p.smoothing,
    });
  }
  if (!finite(p.smoothingStrength) || p.smoothingStrength <= 0 || p.smoothingStrength > 1) {
    return rejectParams('smoothingStrength in (0, 1]', {
      smoothingStrength: p.smoothingStrength,
    });
  }
  if (
    !Number.isInteger(p.maxInfluences) ||
    p.maxInfluences < 1 ||
    p.maxInfluences > SKIN_INFLUENCES
  ) {
    return rejectParams(`maxInfluences is an integer in [1, ${SKIN_INFLUENCES}]`, {
      maxInfluences: p.maxInfluences,
    });
  }
  if (!finite(p.prune) || p.prune < 0 || p.prune >= 0.5) {
    return rejectParams('prune in [0, 0.5)', { prune: p.prune });
  }
  const pins = p.pins ?? [];
  if (pins.length % 2 !== 0) return rejectParams('pins are [vertex, bone] pairs', {});
  for (let i = 0; i < pins.length; i += 2) {
    const v = pins[i] as number;
    const b = pins[i + 1] as number;
    if (
      !Number.isInteger(v) ||
      v < 0 ||
      v >= vertexCount ||
      !Number.isInteger(b) ||
      b < 0 ||
      b >= p.bones.length
    ) {
      return rejectParams('pins name input vertices and bones', { pin: i / 2, vertex: v, bone: b });
    }
  }
  return ok(undefined);
}

/**
 * `skin.bind` built-in backend backed by the Rust modeling kernel. Input: one FXEM;
 * output 0: Uint16 bone indices and output 1: Float32 weights, SKIN_INFLUENCES per input
 * vertex in FXEM vertex order, sorted by weight (unused slots 0 / 0).
 */
export function runSkinBindJob(
  request: ComputeJobRequest<'skin.bind'>,
  work: WorkMeter,
): Result<BackendOutput<'skin.bind'>, ModelingError> {
  if (request.inputs.length !== 1) {
    return rejectParams('skin.bind takes one FXEM input', { inputs: request.inputs.length });
  }
  const decoded = decodeSnapshot(request.inputs[0] as Uint8Array);
  if (!decoded.ok) return decoded;
  const mesh = decoded.value;
  const params = request.params;
  const vertexCount = mesh.vertexCount;
  const checked = checkParams(params, vertexCount);
  if (!checked.ok) return checked;
  if (vertexCount === 0 || mesh.faceCount === 0) {
    return err(modelingError('model-degenerate', 'the skinned region has faces', {}));
  }
  const bones = params.bones;
  // Pre-meter dense vertex x bone storage before touching WASM memory.
  if (!work.spend(vertexCount * bones.length)) return err(work.failure as ModelingError);
  const remainingBudget = Math.max(0, work.budget - work.units);
  const synced = syncTsToRust(mesh);
  if (!synced.ok) return synced;
  const store = synced.value;
  try {
    const res = rustExtSkinBindReport(store.rustMesh, bones, {
      ...(params.pins === undefined ? {} : { pins: params.pins }),
      resolution: params.resolution,
      stiffness: params.stiffness,
      smoothing: params.smoothing,
      smoothingStrength: params.smoothingStrength,
      maxInfluences: params.maxInfluences,
      prune: params.prune,
      workBudget: remainingBudget,
    });
    if (!res.ok) {
      if (res.error.code === 'kernel-precondition' && res.error.field === 'work-budget') {
        return err(
          modelingError('model-work-budget', 'compute job stays within its work budget', {
            budget: work.budget,
          }),
        );
      }
      return err(kernelErrorToModelingError(res.error));
    }
    const rep = res.value;
    const locations: ComputeLocation[] = rep.unreachedVerts.map((v, i) => ({
      reason: 'unreached',
      position: [
        rep.unreachedPos[i]?.[0] ?? 0,
        rep.unreachedPos[i]?.[1] ?? 0,
        rep.unreachedPos[i]?.[2] ?? 0,
      ] as Tuple3,
      detail: { vertex: v },
    }));
    return ok({
      status: rep.unreached > 0 ? 'partial' : 'ok',
      outputs: [new Uint8Array(rep.joints.buffer), new Uint8Array(rep.weights.buffer)],
      provenance: null,
      metrics: {
        vertices: rep.vertices,
        bones: bones.length,
        cells: rep.cells,
        domainCells: rep.domainCells,
        cellSize: rep.cellSize,
        unreached: rep.unreached,
        meanInfluences: rep.meanInfluences,
        maxInfluences: rep.maxInfluences,
        pruned: rep.pruned,
      },
      locations,
    });
  } finally {
    store.dispose();
  }
}

/** Built-in `skin.bind` compute backend backed by the Rust modeling kernel. */
export const tsSkinBackend: ComputeBackend = {
  name: 'ts',
  identity: TS_BACKEND_IDENTITY,
  supports: (kind: ComputeJobKind) => kind === 'skin.bind',
  quality: () => 'baseline',
  run<K extends ComputeJobKind>(
    request: ComputeJobRequest<K>,
    work: WorkMeter,
  ): Result<BackendOutput<K>, ModelingError> {
    return runSkinBindJob(request as ComputeJobRequest<'skin.bind'>, work) as Result<
      BackendOutput<K>,
      ModelingError
    >;
  },
};
