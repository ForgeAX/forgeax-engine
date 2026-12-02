import { err, ok, type Result } from '@forgeax/engine-types';
import { type RustPanelLineFullReport, rustExtPanelLineFull } from '@forgeax/modeling-kernel';
import { emitBevelDiagnostics, fullOpErrorToModelingError } from './bevel';
import type { CutPlane } from './cut';
import { type ModelingError, modelingError } from './errors';
import { type EditMesh, NONE } from './mesh';
import {
  kernelErrorToModelingError,
  type RustEditMeshStore,
  syncRustToTs,
  syncTsToRust,
} from './mesh-store-rust';
import { type Attribution, type OpDiagnostic, type RoleCounts, requirePositive } from './ops';

/** Cross-section of a panel line: flat floor and walls, a V, or a rounded U. */
export type PanelProfile = 'square' | 'v' | 'u';

export interface PanelLineOptions {
  /** Width of the groove at the surface (meters). */
  readonly width: number;
  /** Depth of the groove below the surface (meters). */
  readonly depth: number;
  /** Cross-section (default `square`). */
  readonly profile?: PanelProfile;
}

/** Panel line target: an interior edge path, or the selected faces crossed by a plane. */
export type PanelTarget =
  | { readonly kind: 'edges'; readonly edges: readonly number[] }
  | { readonly kind: 'plane'; readonly faces: readonly number[]; readonly plane: CutPlane };

const VALID_PROFILES = new Set<string>(['square', 'v', 'u']);

function emitPanelDiagnostics(
  report: RustPanelLineFullReport,
  depth: number,
  diagnostics: OpDiagnostic[],
): void {
  if (report.bevel !== null) {
    emitBevelDiagnostics(report.bevel, diagnostics);
  }
  if (report.offDepthFaces > 0) {
    diagnostics.push({
      severity: 'warn',
      message: `${report.offDepthFaces} groove floor face(s) sank by other than depth ${depth}: the strip turns a corner or follows a curved surface`,
      detail: { faces: report.offDepthFaces, depth },
    });
  }
  if (report.bentEndFaces > 0) {
    diagnostics.push({
      severity: 'info',
      message: `${report.bentEndFaces} face(s) beyond the groove ends were split into triangles to stay planar`,
      detail: { faces: report.bentEndFaces },
    });
  }
  if (report.volumeChangeWarn !== null) {
    diagnostics.push({
      severity: 'warn',
      message: `the closed mesh volume changed by ${report.volumeChangeWarn}; a panel line removes material`,
      detail: { volumeChange: report.volumeChangeWarn },
    });
  }
}

/** Run full-contract panelLine directly on a `RustEditMeshStore`. */
export function panelLineOnRustStore(
  store: RustEditMeshStore,
  target: PanelTarget,
  options: PanelLineOptions,
  attribution: Attribution,
  material: number | undefined,
  tolerance: number,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const widthOk = requirePositive('width', options.width);
  if (!widthOk.ok) return widthOk;
  const depthOk = requirePositive('depth', options.depth);
  if (!depthOk.ok) return depthOk;
  const profile = options.profile ?? 'square';
  if (!VALID_PROFILES.has(profile)) {
    return err(
      modelingError('model-invalid-argument', "profile is 'square', 'v' or 'u'", { profile }),
    );
  }
  if (attribution.label !== 0) {
    store.internRole('bevel');
    store.internRole('corner');
    store.internRole('groove');
    store.internRole('lip');
  }
  const rustTarget =
    target.kind === 'edges'
      ? { kind: 'edges' as const, edges: target.edges }
      : {
          kind: 'plane' as const,
          faces: target.faces,
          point: target.plane.point,
          normal: target.plane.normal,
        };
  const res = rustExtPanelLineFull(store.rustMesh, rustTarget, {
    width: options.width,
    depth: options.depth,
    profile,
    ...(material === undefined ? {} : { material }),
    tolerance,
    label: attribution.label,
    tag: attribution.tag,
  });
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(fullOpErrorToModelingError(res.value.error));
  emitPanelDiagnostics(res.value.report, options.depth, diagnostics);
  return ok({ ...res.value.report.counts });
}

/**
 * Cut a panel line (backed unconditionally by Rust `panel_line_full`).
 */
export function panelLine(
  mesh: EditMesh,
  target: PanelTarget,
  options: PanelLineOptions,
  attribution: Attribution,
  material: number | undefined,
  tolerance: number,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const idMap: number[] = [];
  const domain = target.kind === 'edges' ? 'edge' : 'face';
  const synced = syncTsToRust(mesh, { domain, ids: idMap });
  if (!synced.ok) return synced;
  const store = synced.value;
  try {
    const mappedTarget: PanelTarget =
      target.kind === 'edges'
        ? {
            kind: 'edges',
            edges: target.edges.map((e) => idMap[e] ?? NONE).filter((e) => e !== NONE),
          }
        : {
            kind: 'plane',
            faces: target.faces.map((f) => idMap[f] ?? NONE).filter((f) => f !== NONE),
            plane: target.plane,
          };
    const done = panelLineOnRustStore(
      store,
      mappedTarget,
      options,
      attribution,
      material,
      tolerance,
      diagnostics,
    );
    if (!done.ok) return done;
    const written = syncRustToTs(store, mesh);
    if (!written.ok) return written;
    return ok(done.value);
  } finally {
    store.dispose();
  }
}
