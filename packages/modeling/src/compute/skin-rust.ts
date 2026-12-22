import { err, ok, type Result } from '@forgeax/engine-types';
import { rustFxemSkinBindJob } from '@forgeax/modeling-kernel';
import { fullOpErrorToModelingError } from '../bevel';
import { type ModelingError, modelingError } from '../errors';
import type { Tuple3 } from '../geom';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import { TS_BACKEND_IDENTITY } from './boolean-ts';
import type {
  BackendOutput,
  ComputeBackend,
  ComputeJobKind,
  ComputeJobRequest,
  ComputeLocation,
  SkinBindJobParams,
  WorkMeter,
} from './job';

/** Weights per vertex in the output (the Skinning kernel's four influences). */
export const SKIN_INFLUENCES = 4;

function rejectParams(expected: string, detail: Record<string, unknown>) {
  return err(modelingError('model-invalid-argument', expected, detail));
}

function checkParamTypes(p: SkinBindJobParams): Result<void, ModelingError> {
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
    if (!Number.isInteger(v) || v < 0 || !Number.isInteger(b) || b < 0 || b >= p.bones.length) {
      return rejectParams('pins name input vertices and bones', { pin: i / 2, vertex: v, bone: b });
    }
  }
  return ok(undefined);
}

/**
 * `skin.bind` built-in backend backed directly by the Rust FXEM kernel (`mk_fxem_skin_bind_job`).
 * Input: one FXEM; output 0: Uint16 bone indices and output 1: Float32 weights,
 * SKIN_INFLUENCES per input vertex in FXEM vertex order, sorted by weight (unused slots 0 / 0).
 */
export function runSkinBindJob(
  request: ComputeJobRequest<'skin.bind'>,
  work: WorkMeter,
): Result<BackendOutput<'skin.bind'>, ModelingError> {
  if (!work.spend(0)) return err(work.failure as ModelingError);
  if (request.inputs.length !== 1) {
    return rejectParams('skin.bind takes one FXEM input', { inputs: request.inputs.length });
  }
  const params = request.params;
  const checked = checkParamTypes(params);
  if (!checked.ok) return checked;
  const remaining = Math.max(0, work.budget - work.units);
  const res = rustFxemSkinBindJob(request.inputs[0] as Uint8Array, {
    bones: params.bones,
    ...(params.pins === undefined ? {} : { pins: params.pins }),
    resolution: params.resolution,
    stiffness: params.stiffness,
    smoothing: params.smoothing,
    smoothingStrength: params.smoothingStrength,
    maxInfluences: params.maxInfluences,
    prune: params.prune,
    workBudget: remaining,
  });
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) {
    if (res.value.error.code === 'model-work-budget') {
      work.spend(Math.max(1, work.budget - work.units + 1));
      if (work.failure !== undefined) return err(work.failure);
    }
    return err(fullOpErrorToModelingError(res.value.error));
  }
  const rep = res.value.value;
  if (!work.spend(rep.workSpent)) return err(work.failure as ModelingError);
  const locations: ComputeLocation[] = rep.locations.map((l) => ({
    reason: l.reason as ComputeLocation['reason'],
    position: [l.position[0], l.position[1], l.position[2]] as Tuple3,
    ...(l.detail === undefined ? {} : { detail: l.detail }),
  }));
  return ok({
    status: rep.status,
    outputs: [rep.jointsBytes, rep.weightsBytes],
    provenance: null,
    metrics: rep.metrics,
    locations,
  });
}

/** Built-in `skin.bind` compute backend backed directly by the Rust FXEM kernel. */
export const rustSkinBackend: ComputeBackend = {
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
