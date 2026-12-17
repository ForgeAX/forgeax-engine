import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type RustAnalysisErrorPayload,
  type RustLowpolyFullOptions,
  type RustLowpolyUvOptions,
  rustMeshLowpolyFull,
} from '@forgeax/modeling-kernel/poly';
import { silhouetteIoU } from './drawing-check';
import {
  invalidArgument,
  MODELING_ERROR_HINTS,
  type ModelingError,
  type ModelingErrorCode,
  modelingError,
} from './errors';
import type { Tuple3 } from './geom';
import { kernelErrorToModelingError, type RustEditMeshStore } from './mesh-store-rust';
import { encodeRustStoreFxem } from './model-rust-queries';
import type { OpDiagnostic, RoleCounts } from './ops';
import type { QuadOptions } from './planar';
import type { Issue } from './report';
import type { AutoUvOptions } from './uv';
import { type PerspectiveView, perspectiveFrame } from './views';

/** `m.lowpoly`: one unioned, simplified, mostly-quad shell per rigid part set. */
export interface LowpolyOptions {
  /**
   * How parts join (default mode 'auto': the mesh boolean (`'exact'`) in part order; a part that fails
   * against the partial shell retries against the finished one, and only a part that still
   * fails `model-partial` or a precondition is voxel-unioned with the shells it touches
   * (`union: 'mixed'`, reported `fallback`); mode 'voxel' rebuilds the whole set).
   */
  readonly union?: { readonly mode?: 'auto' | 'exact' | 'voxel'; readonly voxelSize?: number };
  /** Export triangles to keep (a quad counts 2), as simplify's `targetFaces`. */
  readonly targetFaces: number;
  /** Edges above this dihedral (degrees, default 45) become sharp: kept by QEM, UV seams. */
  readonly hardAngle?: number;
  /** Outline views for the QEM contour weight (weight default 1) and the IoU report. */
  readonly silhouette?: {
    readonly views: readonly PerspectiveView[];
    readonly weight?: number;
  };
  /**
   * Remove the faces narrower than this (meters, `cleanup.slivers`' width: height over the
   * longest edge) after the union, before simplification.
   */
  readonly slivers?: number;
  /** cleanup.quads options, or false to keep triangles. */
  readonly quads?: QuadOptions | false;
  /** uv.auto options (sharp edges are always seams); omitted: no UVs. */
  readonly uv?: Omit<AutoUvOptions, 'respectSharp'>;
  /**
   * Tag each output component `groupPrefix + k` (the shape `bakeMaps` reads). When
   * `preserveGroups` is true and input faces already carry `groupPrefix + <id>` tags,
   * each group unions and simplifies within itself so `bake:<id>` correspondences match
   * the high-poly groups before all groups are UV-unwrapped together into one atlas.
   */
  readonly tags?: { readonly groupPrefix: string; readonly preserveGroups?: boolean };
  /**
   * `'form'` derives the low by part role (`m.markRole`): every part whose faces are all
   * `detail` or `tool` (floating details, separate fittings) is dropped before the union; a
   * part with any `form` face is kept whole. Omitted: every part joins.
   */
  readonly roles?: 'form';
}

/**
 * What the voxel union rebuilt away, as a net count (input minus rebuilt output).
 */
export interface LowpolyLost {
  readonly labels: Readonly<Record<string, number>>;
  readonly materials: Readonly<Record<string, number>>;
  readonly corners: Readonly<Record<string, number>>;
  readonly roles: Readonly<Record<string, number>>;
  readonly seams: number;
  readonly bySource: Readonly<
    Record<
      string,
      { readonly labels: number; readonly materials: number; readonly corners: number }
    >
  >;
}

export type LowpolyIssueCode =
  | 'not-closed'
  | 'deviation'
  | 'silhouette'
  | 'quad-ratio'
  | 'valence'
  | 'planarity'
  | 'over-budget';

/** What the sliver pass did: found before, removed, left, the largest move and the volume change. */
export interface LowpolySlivers {
  readonly width: number;
  readonly found: number;
  readonly removed: number;
  readonly kept: number;
  readonly maxMove: number;
  readonly volumeChange: number;
}

const MIN_IOU = 0.97;
const VALID_ERROR_CODES = new Set<string>(Object.keys(MODELING_ERROR_HINTS));

function domainErrorToModelingError(payload: RustAnalysisErrorPayload): ModelingError {
  const code: ModelingErrorCode = VALID_ERROR_CODES.has(payload.code)
    ? (payload.code as ModelingErrorCode)
    : 'model-internal';
  return modelingError(
    code,
    payload.expected || payload.message || 'lowpoly operation succeeded',
    payload.detail,
    payload.hint ?? undefined,
  );
}

function validateLowpolyOptions(options: LowpolyOptions): Result<void, ModelingError> {
  const hardAngle = options.hardAngle ?? 45;
  if (!(Number.isFinite(hardAngle) && hardAngle > 0 && hardAngle < 180)) {
    return invalidArgument('hardAngle is in (0, 180) degrees', {
      hardAngle,
    });
  }
  if (!(Number.isInteger(options.targetFaces) && options.targetFaces >= 4)) {
    return invalidArgument('targetFaces is an integer >= 4', {
      targetFaces: options.targetFaces,
    });
  }
  if (options.slivers !== undefined && !(Number.isFinite(options.slivers) && options.slivers > 0)) {
    return invalidArgument('slivers is a finite width > 0', {
      slivers: options.slivers,
    });
  }
  if (options.silhouette !== undefined) {
    const weight = options.silhouette.weight ?? 1;
    if (!(Number.isFinite(weight) && weight >= 0)) {
      return invalidArgument('silhouette.weight is finite and >= 0', {
        weight,
      });
    }
    if (
      !Array.isArray(options.silhouette.views) ||
      options.silhouette.views.length === 0 ||
      options.silhouette.views.some((v) => perspectiveFrame(v) === undefined)
    ) {
      return invalidArgument('silhouette.views is a non-empty list of valid perspective views', {
        views: options.silhouette.views,
      });
    }
  }
  const prefix = options.tags?.groupPrefix;
  if (prefix !== undefined && (typeof prefix !== 'string' || prefix.length === 0)) {
    return invalidArgument('tags.groupPrefix is a non-empty string', {
      groupPrefix: prefix,
    });
  }
  if (options.roles !== undefined && options.roles !== 'form') {
    return invalidArgument("roles is 'form'", { roles: options.roles });
  }
  return ok(undefined);
}

function toRustLowpolyOptions(
  options: LowpolyOptions,
  tolerance: number,
  workBudget: number | undefined,
): RustLowpolyFullOptions {
  const hardAngle = options.hardAngle ?? 45;
  return {
    ...(options.union === undefined ? {} : { union: options.union }),
    targetFaces: options.targetFaces,
    hardAngle,
    ...(options.silhouette === undefined
      ? {}
      : {
          silhouette: {
            eyes: options.silhouette.views.map((v) => [v.eye[0], v.eye[1], v.eye[2]] as Tuple3),
            weight: options.silhouette.weight ?? 1,
          },
        }),
    ...(options.slivers === undefined ? {} : { slivers: options.slivers }),
    ...(options.quads === undefined ? {} : { quads: options.quads }),
    ...(options.uv === undefined ? {} : { uv: options.uv as RustLowpolyUvOptions }),
    ...(options.tags === undefined ? {} : { tags: options.tags }),
    ...(options.roles === undefined ? {} : { roles: options.roles }),
    tolerance,
    ...(workBudget === undefined ? {} : { workBudget }),
  };
}

/**
 * @internal Execute the full-contract `lowpoly` pipeline directly on a live `RustEditMeshStore`
 * without dropping Rust authority.
 */
export function lowpolyOnRustStore(
  store: RustEditMeshStore,
  faces: readonly number[],
  options: LowpolyOptions,
  tolerance: number,
  workBudget: number | undefined,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const checked = validateLowpolyOptions(options);
  if (!checked.ok) return checked;

  const referenceBytes = options.silhouette === undefined ? undefined : encodeRustStoreFxem(store);

  const rustOpts = toRustLowpolyOptions(options, tolerance, workBudget);
  const res = rustMeshLowpolyFull(store.rustMesh, faces, rustOpts);
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(domainErrorToModelingError(res.value.error));

  const report = res.value.value;

  // Keep JS mirror tag table in sync with any newly interned component tags.
  for (const comp of report.detail.components) {
    if (comp.tag !== undefined) store.internTag(comp.tag, true);
  }

  let silhouetteViews: number[] | undefined;
  let silhouetteIssues: Issue<LowpolyIssueCode>[] | undefined;
  if (options.silhouette !== undefined && referenceBytes !== undefined) {
    const subjectBytes = encodeRustStoreFxem(store);
    const views: number[] = [];
    const extra: Issue<LowpolyIssueCode>[] = [];
    for (const [k, view] of options.silhouette.views.entries()) {
      const iou = silhouetteIoU(subjectBytes, view, referenceBytes);
      if (!iou.ok) return iou;
      views.push(iou.value.iou);
      if (iou.value.iou < MIN_IOU) {
        extra.push({
          code: 'silhouette',
          severity: 'warn',
          detail: { view: k, iou: iou.value.iou, limit: MIN_IOU },
        });
      }
    }
    silhouetteViews = views;
    silhouetteIssues = extra;
  }

  for (let i = 0; i < report.diagnostics.length; i++) {
    const d = report.diagnostics[i] as (typeof report.diagnostics)[number];
    const isFinalSummary =
      i === report.diagnostics.length - 1 &&
      d.severity === 'info' &&
      d.message.startsWith('lowpoly:');
    if (isFinalSummary && silhouetteViews !== undefined && silhouetteIssues !== undefined) {
      const baseIssues = (d.detail.issues as Issue<LowpolyIssueCode>[] | undefined) ?? [];
      const mergedIssues =
        silhouetteIssues.length > 0 ? [...baseIssues, ...silhouetteIssues] : baseIssues;
      diagnostics.push({
        severity: d.severity,
        message: d.message,
        detail: {
          ...d.detail,
          pass: mergedIssues.length === 0,
          issues: mergedIssues,
          ...(silhouetteViews.length === 0 ? {} : { iou: silhouetteViews }),
        },
      });
    } else {
      diagnostics.push({
        severity: d.severity === 'warn' ? 'warn' : 'info',
        message: d.message,
        detail: d.detail,
      });
    }
  }

  return ok({ lowpoly: report.lowpoly });
}
