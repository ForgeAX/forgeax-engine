import { rustQuadFeatureDeviationGroups } from '@forgeax/modeling-kernel';
import type { Tuple3 } from '../../../geom';
import { type EditMesh, NONE } from '../../../mesh';
import { kernelErrorToModelingError, syncTsToRust } from '../../../mesh-store-rust';

/** An AI-authored feature: a polyline the output must reproduce within `tolerance` (metres of the case). */
export interface FeatureConstraint {
  readonly id: string;
  readonly polyline: readonly Tuple3[];
  readonly tolerance: number;
}

export interface FeatureDeviation {
  readonly max: number;
  readonly byConstraint: Readonly<Record<string, number>>;
  /** Groups whose max deviation exceeds their tolerance. */
  readonly unresolved: readonly string[];
}

const MAX_SUBDIVISION_DEPTH = 64;

/** Conservative maximum distance from each constraint segment to the selected output-edge set (computed in Rust/WASM). */
export function featureDeviation(
  mesh: EditMesh,
  groups: readonly {
    readonly id: string;
    readonly segments: readonly (readonly [Tuple3, Tuple3])[];
    readonly tolerance: number;
  }[],
  faceIds?: Iterable<number>,
): FeatureDeviation {
  return featureDeviationForTest(mesh, groups, MAX_SUBDIVISION_DEPTH, faceIds);
}

export function featureDeviationForTest(
  mesh: EditMesh,
  groups: readonly {
    readonly id: string;
    readonly segments: readonly (readonly [Tuple3, Tuple3])[];
    readonly tolerance: number;
  }[],
  depthLimit: number,
  faceIds?: Iterable<number>,
): FeatureDeviation {
  const faceMap =
    faceIds === undefined ? undefined : new Array<number>(mesh.faceHighWater).fill(NONE);
  const synced = syncTsToRust(
    mesh,
    faceMap === undefined ? undefined : { domain: 'face', ids: faceMap },
  );
  if (!synced.ok) throw synced.error;
  const store = synced.value;
  try {
    let rustFaces: number[] | undefined;
    if (faceIds !== undefined && faceMap !== undefined) {
      rustFaces = [];
      for (const f of faceIds) {
        if (!mesh.isFaceAlive(f)) continue;
        const rf = faceMap[f];
        if (rf !== undefined && rf !== NONE) rustFaces.push(rf);
      }
    }
    const res = rustQuadFeatureDeviationGroups(store.rustMesh, groups, {
      depthLimit,
      ...(rustFaces === undefined ? {} : { faceIds: rustFaces }),
    });
    if (!res.ok) throw kernelErrorToModelingError(res.error);
    return res.value;
  } finally {
    store.dispose();
  }
}

/** The polyline of each constraint as segments, for featureDeviation. */
export function constraintSegments(
  constraints: readonly FeatureConstraint[],
): { id: string; segments: [Tuple3, Tuple3][]; tolerance: number }[] {
  return constraints.map((c) => {
    const segments: [Tuple3, Tuple3][] = [];
    for (let i = 0; i + 1 < c.polyline.length; i++) {
      segments.push([c.polyline[i] as Tuple3, c.polyline[i + 1] as Tuple3]);
    }
    return { id: c.id, segments, tolerance: c.tolerance };
  });
}
