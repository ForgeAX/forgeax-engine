import { rustQuadQualityOf } from '@forgeax/modeling-kernel';
import { type EditMesh, NONE } from '../../../mesh';
import { kernelErrorToModelingError, syncTsToRust } from '../../../mesh-store-rust';

export interface QuadQuality {
  /** Quad faces over the measured faces. */
  readonly quadRatio: number;
  /** L4 scaled Jacobian summary over triangles and quads only. */
  readonly scaledJacobian: { readonly min: number; readonly mean: number };
  /** Interior vertices whose valence is not 4 in the measured face region. */
  readonly interiorNon4Valence: number;
  /** Edges with exactly one incident measured face. */
  readonly boundaryEdges: number;
  /** Measured faces that are not quads. */
  readonly nonQuadFaces: number;
}

/** Quality of `faces`, defaulting to the whole mesh (computed in Rust/WASM). */
export function qualityOf(
  mesh: EditMesh,
  faceIds: Iterable<number> | undefined = undefined,
): QuadQuality {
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
    const res = rustQuadQualityOf(store.rustMesh, rustFaces);
    if (!res.ok) throw kernelErrorToModelingError(res.error);
    return res.value;
  } finally {
    store.dispose();
  }
}
