import { err, ok, type Result } from '@forgeax/engine-types';
import { CREASE_INFINITE } from './crease';
import { cos as dcos, sin as dsin } from './dmath';
import { type ModelingError, modelingError } from './errors';
import type { Axis, Tuple3 } from './geom';
import { PART_ROLES, type PartRole } from './mesh';
import type { RustEditMeshStore } from './mesh-store-rust';
import { kernelErrorToModelingError } from './mesh-store-rust';
import type { CutPlane, SoftOptions } from './model-op-types';
import { applyModelIntent } from './model-rust-ext';
import type { OpDiagnostic, RoleCounts } from './ops';
import { assignBakeGroupsOnRustStore, type BakeGroupsOptions } from './part-groups';

/**
 * Plane cut options discriminated by `keep`:
 * - `keep: 'both'` splits crossed faces along the plane without removing either side or capping.
 * - `keep: 'positive' | 'negative'` keeps one side and optionally closes planar openings.
 */
export type CutPlaneKeepBoth = CutPlane & {
  readonly keep: 'both';
  readonly label?: string;
  readonly fillHoles?: never;
  readonly tag?: never;
  readonly material?: never;
};

export type CutPlaneKeepSide = CutPlane & {
  readonly keep: 'positive' | 'negative';
  readonly fillHoles?: boolean;
  readonly label?: string;
  readonly tag?: string;
  readonly material?: string;
};

export type CutPlaneOptions = CutPlaneKeepBoth | CutPlaneKeepSide;

/**
 * Affine 3D transform accepted by `Model.transform`:
 * - 16-element column-major matrix (`@forgeax/engine/math` `Mat4` layout, bottom row `[0, 0, 0, 1]`),
 * - 12-element row-major 3x4 affine array `[m00, m01, m02, tx, m10, m11, m12, ty, m20, m21, m22, tz]`, or
 * - nested 3x4 row tuple.
 */
export type AffineMatrix =
  | ArrayLike<number>
  | readonly [
      readonly [number, number, number, number],
      readonly [number, number, number, number],
      readonly [number, number, number, number],
    ];

export interface TransformOptions extends SoftOptions {
  /** Explicit pivot `[x, y, z]` for proportional soft-selection interpolation and exact pivot evaluation. */
  readonly pivot?: Tuple3;
}

export interface ParsedAffineMatrix {
  readonly matrix12: readonly [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  readonly det: number;
  readonly pivot?: Tuple3;
}

function isTuple3(v: unknown): v is Tuple3 {
  return (
    Array.isArray(v) &&
    v.length === 3 &&
    typeof v[0] === 'number' &&
    typeof v[1] === 'number' &&
    typeof v[2] === 'number' &&
    Number.isFinite(v[0]) &&
    Number.isFinite(v[1]) &&
    Number.isFinite(v[2])
  );
}

/** Build a 12-element row-major affine translation matrix. */
export function translateMatrix(
  offset: Tuple3,
): readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
] {
  return [1, 0, 0, offset[0], 0, 1, 0, offset[1], 0, 0, 1, offset[2]];
}

/** Build a 12-element row-major affine scaling matrix around `pivot` (default origin). */
export function scaleMatrix(
  factor: Tuple3,
  pivot: Tuple3 = [0, 0, 0],
): readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
] {
  const [sx, sy, sz] = factor;
  const [px, py, pz] = pivot;
  return [sx, 0, 0, px - sx * px, 0, sy, 0, py - sy * py, 0, 0, sz, pz - sz * pz];
}

/** Build a 12-element row-major right-handed axis rotation matrix (in degrees) around `pivot`. */
export function rotateMatrix(
  axis: Axis,
  degrees: number,
  pivot: Tuple3 = [0, 0, 0],
): readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
] {
  if (!Number.isFinite(degrees) || (axis !== 'x' && axis !== 'y' && axis !== 'z')) {
    return [Number.NaN, 0, 0, 0, 0, Number.NaN, 0, 0, 0, 0, Number.NaN, 0];
  }
  const rad = (degrees % 360) * (Math.PI / 180);
  const c = dcos(rad);
  const s = dsin(rad);
  let m00 = 1,
    m01 = 0,
    m02 = 0,
    m10 = 0,
    m11 = 1,
    m12 = 0,
    m20 = 0,
    m21 = 0,
    m22 = 1;
  if (axis === 'x') {
    m11 = c;
    m12 = -s;
    m21 = s;
    m22 = c;
  } else if (axis === 'y') {
    m00 = c;
    m02 = s;
    m20 = -s;
    m22 = c;
  } else {
    m00 = c;
    m01 = -s;
    m10 = s;
    m11 = c;
  }
  const [px, py, pz] = pivot;
  const tx = px - (m00 * px + m01 * py + m02 * pz);
  const ty = py - (m10 * px + m11 * py + m12 * pz);
  const tz = pz - (m20 * px + m21 * py + m22 * pz);
  return [m00, m01, m02, tx, m10, m11, m12, ty, m20, m21, m22, tz];
}

/** Compose affine matrices in application order (`composeMatrices(first, second)` applies `first`, then `second`). */
export function composeMatrices(
  ...matrices: readonly AffineMatrix[]
): readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
] {
  let acc: readonly [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ] = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
  for (const next of matrices) {
    const parsed = extractMatrix12(next);
    if (!parsed.ok) {
      return [Number.NaN, 0, 0, 0, 0, Number.NaN, 0, 0, 0, 0, Number.NaN, 0];
    }
    const b = parsed.value;
    const a = acc;
    // Apply `a` first, then `b`: M = B * A, t = B * t_a + t_b
    acc = [
      b[0] * a[0] + b[1] * a[4] + b[2] * a[8],
      b[0] * a[1] + b[1] * a[5] + b[2] * a[9],
      b[0] * a[2] + b[1] * a[6] + b[2] * a[10],
      b[0] * a[3] + b[1] * a[7] + b[2] * a[11] + b[3],
      b[4] * a[0] + b[5] * a[4] + b[6] * a[8],
      b[4] * a[1] + b[5] * a[5] + b[6] * a[9],
      b[4] * a[2] + b[5] * a[6] + b[6] * a[10],
      b[4] * a[3] + b[5] * a[7] + b[6] * a[11] + b[7],
      b[8] * a[0] + b[9] * a[4] + b[10] * a[8],
      b[8] * a[1] + b[9] * a[5] + b[10] * a[9],
      b[8] * a[2] + b[9] * a[6] + b[10] * a[10],
      b[8] * a[3] + b[9] * a[7] + b[10] * a[11] + b[11],
    ];
  }
  return acc;
}

function readColumnMajor(
  matrix: ArrayLike<number>,
): Result<ParsedAffineMatrix['matrix12'], ModelingError> {
  const arr = matrix;
  for (let i = 0; i < 16; i++) {
    const c = arr[i];
    if (typeof c !== 'number' || !Number.isFinite(c)) {
      return err(
        modelingError('model-invalid-argument', 'all 16 matrix entries are finite numbers', {
          index: i,
          value: c,
        }),
      );
    }
  }
  const b0 = arr[3] as number;
  const b1 = arr[7] as number;
  const b2 = arr[11] as number;
  const b3 = arr[15] as number;
  if (
    Math.abs(b0) > 1e-6 ||
    Math.abs(b1) > 1e-6 ||
    Math.abs(b2) > 1e-6 ||
    Math.abs(b3 - 1) > 1e-6
  ) {
    return err(
      modelingError(
        'model-invalid-argument',
        '16-element column-major transform matrix has affine bottom row [0, 0, 0, 1]',
        { bottomRow: [b0, b1, b2, b3] },
      ),
    );
  }
  return ok([
    arr[0] as number,
    arr[4] as number,
    arr[8] as number,
    arr[12] as number,
    arr[1] as number,
    arr[5] as number,
    arr[9] as number,
    arr[13] as number,
    arr[2] as number,
    arr[6] as number,
    arr[10] as number,
    arr[14] as number,
  ]);
}

function extractMatrix12(
  matrix: AffineMatrix,
): Result<ParsedAffineMatrix['matrix12'], ModelingError> {
  if (
    matrix === null ||
    typeof matrix !== 'object' ||
    typeof (matrix as { length?: unknown }).length !== 'number'
  ) {
    return err(
      modelingError(
        'model-invalid-argument',
        'transform matrix is a 16-element column-major Mat4, 12-element 3x4 affine array, or 3x4 row tuple',
        {},
      ),
    );
  }
  const len = (matrix as { length: number }).length;
  if (len === 3 && Array.isArray(matrix)) {
    const r0 = matrix[0];
    const r1 = matrix[1];
    const r2 = matrix[2];
    if (
      !Array.isArray(r0) ||
      !Array.isArray(r1) ||
      !Array.isArray(r2) ||
      r0.length !== 4 ||
      r1.length !== 4 ||
      r2.length !== 4
    ) {
      return err(
        modelingError(
          'model-invalid-argument',
          'nested affine matrix has 3 rows of 4 finite numbers',
          {},
        ),
      );
    }
    const flat = [
      r0[0],
      r0[1],
      r0[2],
      r0[3],
      r1[0],
      r1[1],
      r1[2],
      r1[3],
      r2[0],
      r2[1],
      r2[2],
      r2[3],
    ] as const;
    if (flat.some((c) => typeof c !== 'number' || !Number.isFinite(c))) {
      return err(
        modelingError(
          'model-invalid-argument',
          'all 12 affine matrix entries are finite numbers',
          {},
        ),
      );
    }
    return ok(flat);
  }
  if (len === 12) {
    const arr = matrix as ArrayLike<number>;
    const flat: number[] = [];
    for (let i = 0; i < 12; i++) {
      const c = arr[i];
      if (typeof c !== 'number' || !Number.isFinite(c)) {
        return err(
          modelingError(
            'model-invalid-argument',
            'all 12 affine matrix entries are finite numbers',
            {
              index: i,
              value: c,
            },
          ),
        );
      }
      flat.push(c);
    }
    return ok(flat as unknown as ParsedAffineMatrix['matrix12']);
  }
  if (len === 16) return readColumnMajor(matrix as ArrayLike<number>);
  return err(
    modelingError(
      'model-invalid-argument',
      'transform matrix has length 16 (column-major Mat4), 12 (row-major 3x4), or 3 (3x4 rows)',
      { length: len },
    ),
  );
}

export function parseAffineMatrix(
  matrix: AffineMatrix,
  explicitPivot?: Tuple3,
): Result<ParsedAffineMatrix, ModelingError> {
  const extracted = extractMatrix12(matrix);
  if (!extracted.ok) return extracted;
  if (explicitPivot !== undefined && !isTuple3(explicitPivot)) {
    return err(
      modelingError('model-invalid-argument', 'pivot is three finite numbers', {
        pivot: explicitPivot,
      }),
    );
  }
  const m = extracted.value;
  const det =
    m[0] * (m[5] * m[10] - m[6] * m[9]) -
    m[1] * (m[4] * m[10] - m[6] * m[8]) +
    m[2] * (m[4] * m[9] - m[5] * m[8]);
  if (!Number.isFinite(det) || Math.abs(det) <= 1e-12) {
    return err(
      modelingError('model-invalid-argument', 'transform matrix is non-singular (|det| > 1e-12)', {
        det,
        matrix: [...m],
      }),
    );
  }
  return ok({
    matrix12: m,
    det,
    ...(explicitPivot === undefined ? {} : { pivot: explicitPivot }),
  });
}

/** Apply a parsed 3x4 affine matrix to a 3D point. */
export function applyAffinePoint(m: ParsedAffineMatrix['matrix12'], p: Tuple3): Tuple3 {
  return [
    m[0] * p[0] + m[1] * p[1] + m[2] * p[2] + m[3],
    m[4] * p[0] + m[5] * p[1] + m[6] * p[2] + m[7],
    m[8] * p[0] + m[9] * p[1] + m[10] * p[2] + m[11],
  ];
}

// ---- Unified domain-checked attributes() ------------------------------------

export interface FaceAttributeChanges {
  readonly tag?: string | readonly string[];
  readonly material?: string;
  readonly color?: readonly number[];
  readonly role?: PartRole;
  readonly float?: boolean;
  readonly bakeGroups?: BakeGroupsOptions;
}

export interface EdgeAttributeChanges {
  readonly sharp?: boolean;
  readonly crease?: number;
  readonly seam?: boolean;
}

export type AttributeChanges = FaceAttributeChanges | EdgeAttributeChanges;

/** Serialize attribute changes for JSON-safe journal persistence (e.g. `crease: Infinity` -> `'Infinity'`). */
export function serializeAttributeChanges(changes: AttributeChanges): Record<string, unknown> {
  if (changes === null || typeof changes !== 'object' || Array.isArray(changes)) {
    return { value: changes };
  }
  const out: Record<string, unknown> = { ...(changes as Record<string, unknown>) };
  if (typeof out.crease === 'number' && !Number.isFinite(out.crease)) {
    out.crease = out.crease > 0 ? 'Infinity' : String(out.crease);
  }
  return out;
}

const FACE_ATTRIBUTE_KEYS = new Set(['tag', 'material', 'color', 'role', 'float', 'bakeGroups']);
const EDGE_ATTRIBUTE_KEYS = new Set(['sharp', 'crease', 'seam']);

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) if (value.charCodeAt(i) < 32) return true;
  return false;
}

function validateSlotOrTagName(
  kind: 'tag' | 'material',
  value: unknown,
): Result<string, ModelingError> {
  if (typeof value !== 'string' || value.trim().length === 0 || hasControlCharacter(value)) {
    return err(
      modelingError(
        'model-invalid-argument',
        `${kind} is a non-empty string without control characters`,
        { [kind]: value },
      ),
    );
  }
  return ok(value);
}

/**
 * Validate ALL requested attribute edits against `domain` and value contracts up front,
 * then commit atomically so an invalid slot, role conflict, or domain mismatch leaves the
 * store completely untouched without cross-domain side effects.
 */
export function applyModelAttributes(
  store: RustEditMeshStore,
  domain: 'face' | 'edge',
  ids: readonly number[],
  rawChanges: AttributeChanges,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  if (rawChanges === null || typeof rawChanges !== 'object' || Array.isArray(rawChanges)) {
    return err(
      modelingError('model-invalid-argument', 'attribute changes is a non-empty plain object', {}),
    );
  }
  const record = rawChanges as Record<string, unknown>;
  const keys = Object.keys(record).filter((k) => record[k] !== undefined);
  if (keys.length === 0) {
    return err(
      modelingError(
        'model-invalid-argument',
        'attributes() specifies at least one attribute change',
        {},
      ),
    );
  }

  const allowed = domain === 'face' ? FACE_ATTRIBUTE_KEYS : EDGE_ATTRIBUTE_KEYS;
  const other = domain === 'face' ? EDGE_ATTRIBUTE_KEYS : FACE_ATTRIBUTE_KEYS;
  for (const key of keys) {
    if (other.has(key)) {
      return err(
        modelingError(
          'model-invalid-argument',
          `attribute '${key}' targets ${domain === 'face' ? 'edge' : 'face'} selections, not '${domain}'`,
          { domain, attribute: key, reason: 'domain-mismatch' },
        ),
      );
    }
    if (!allowed.has(key)) {
      return err(
        modelingError('model-invalid-argument', `unknown ${domain} attribute '${key}'`, {
          domain,
          attribute: key,
        }),
      );
    }
  }

  if (domain === 'edge') {
    const edge = rawChanges as EdgeAttributeChanges;
    const checked = validateEdgeChanges(edge);
    if (!checked.ok) return checked;
    return commitEdgeChanges(store, ids, edge, diagnostics);
  }
  const face = rawChanges as FaceAttributeChanges;
  const appearance = validateFaceAppearance(face);
  if (!appearance.ok) return appearance;
  const intent = validateFaceIntent(face);
  if (!intent.ok) return intent;
  const groups = validateFaceGroups(face.bakeGroups);
  if (!groups.ok) return groups;
  return commitFaceChanges(store, ids, face, appearance.value, diagnostics);
}

function validateEdgeChanges(edgeChanges: EdgeAttributeChanges): Result<void, ModelingError> {
  if (edgeChanges.sharp !== undefined && typeof edgeChanges.sharp !== 'boolean') {
    return err(
      modelingError('model-invalid-argument', 'sharp is a boolean', { sharp: edgeChanges.sharp }),
    );
  }
  if (
    edgeChanges.crease !== undefined &&
    (typeof edgeChanges.crease !== 'number' ||
      Number.isNaN(edgeChanges.crease) ||
      edgeChanges.crease < 0)
  ) {
    return err(
      modelingError('model-invalid-argument', 'crease sharpness is a number >= 0 or Infinity', {
        crease: edgeChanges.crease,
      }),
    );
  }
  if (edgeChanges.seam !== undefined && typeof edgeChanges.seam !== 'boolean') {
    return err(
      modelingError('model-invalid-argument', 'seam is a boolean', { seam: edgeChanges.seam }),
    );
  }
  if (edgeChanges.sharp !== undefined && edgeChanges.crease !== undefined) {
    const sharpMatches =
      (edgeChanges.sharp && edgeChanges.crease >= CREASE_INFINITE) ||
      (!edgeChanges.sharp && edgeChanges.crease === 0);
    if (!sharpMatches) {
      return err(
        modelingError(
          'model-invalid-argument',
          'sharp and crease cannot specify conflicting edge sharpness levels in one call',
          { sharp: edgeChanges.sharp, crease: edgeChanges.crease },
        ),
      );
    }
  }
  return ok(undefined);
}

function commitEdgeChanges(
  store: RustEditMeshStore,
  ids: readonly number[],
  edgeChanges: EdgeAttributeChanges,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const counts: Record<string, number> = {};
  if (edgeChanges.crease !== undefined || edgeChanges.sharp !== undefined) {
    const sharpness = edgeChanges.crease ?? (edgeChanges.sharp ? Infinity : 0);
    const res = applyModelIntent(
      () => store.views(),
      'edge',
      ids,
      { kind: 'crease', sharpness },
      diagnostics,
    );
    if (!res.ok) return res;
    Object.assign(counts, res.value);
  }
  if (edgeChanges.seam !== undefined) {
    const res = applyModelIntent(
      () => store.views(),
      'edge',
      ids,
      { kind: 'seam', enabled: edgeChanges.seam },
      diagnostics,
    );
    if (!res.ok) return res;
    Object.assign(counts, res.value);
  }
  return ok(counts);
}

interface FaceAppearance {
  readonly tags: string[];
  readonly material: string | undefined;
  readonly color: [number, number, number, number] | undefined;
}

function validateFaceAppearance(
  faceChanges: FaceAttributeChanges,
): Result<FaceAppearance, ModelingError> {
  const tags: string[] = [];
  if (faceChanges.tag !== undefined) {
    const rawTags = Array.isArray(faceChanges.tag) ? faceChanges.tag : [faceChanges.tag];
    if (rawTags.length === 0) {
      return err(
        modelingError('model-invalid-argument', 'tag list contains at least one tag name', {
          tag: faceChanges.tag,
        }),
      );
    }
    for (const item of rawTags) {
      const checked = validateSlotOrTagName('tag', item);
      if (!checked.ok) return checked;
      tags.push(checked.value);
    }
  }

  let validatedMaterial: string | undefined;
  if (faceChanges.material !== undefined) {
    const checked = validateSlotOrTagName('material', faceChanges.material);
    if (!checked.ok) return checked;
    validatedMaterial = checked.value;
  }

  let validatedRgba: [number, number, number, number] | undefined;
  if (faceChanges.color !== undefined) {
    const c = faceChanges.color;
    if (
      !Array.isArray(c) ||
      (c.length !== 3 && c.length !== 4) ||
      c.some((v) => typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1)
    ) {
      return err(
        modelingError(
          'model-invalid-argument',
          'color is linear [r, g, b] or [r, g, b, a] with every component in [0, 1]',
          { color: Array.isArray(c) ? [...c] : c },
          'convert an sRGB hex color to linear components first',
        ),
      );
    }
    validatedRgba = [
      c[0] as number,
      c[1] as number,
      c[2] as number,
      (c[3] as number | undefined) ?? 1,
    ];
  }
  return ok({ tags, material: validatedMaterial, color: validatedRgba });
}

function validateFaceIntent(faceChanges: FaceAttributeChanges): Result<void, ModelingError> {
  if (faceChanges.role !== undefined && !PART_ROLES.includes(faceChanges.role)) {
    return err(
      modelingError('model-invalid-argument', "role is 'form', 'detail', or 'tool'", {
        role: faceChanges.role,
      }),
    );
  }
  if (faceChanges.float !== undefined && typeof faceChanges.float !== 'boolean') {
    return err(
      modelingError('model-invalid-argument', 'float is a boolean', { float: faceChanges.float }),
    );
  }
  if (
    faceChanges.float === true &&
    faceChanges.role !== undefined &&
    faceChanges.role !== 'detail'
  ) {
    return err(
      modelingError(
        'model-invalid-argument',
        "floating shells require role 'detail'; cannot combine float: true with 'form' or 'tool'",
        { role: faceChanges.role, float: faceChanges.float, reason: 'role-conflict' },
      ),
    );
  }
  return ok(undefined);
}

function validateFaceGroups(bg: BakeGroupsOptions | undefined): Result<void, ModelingError> {
  if (bg === undefined) return ok(undefined);
  const prefix = bg.prefix ?? 'group:';
  if (!Array.isArray(bg.parts) || bg.parts.length === 0 || prefix === '') {
    return err(
      modelingError(
        'model-invalid-argument',
        'parts lists at least one part and prefix is not empty',
        {
          parts: Array.isArray(bg.parts) ? bg.parts.length : 0,
          prefix,
        },
      ),
    );
  }
  for (const entry of bg.parts) {
    const part = typeof entry === 'string' ? { tag: entry } : entry;
    const checkedTag = validateSlotOrTagName('tag', part.tag);
    if (!checkedTag.ok) return checkedTag;
    if (part.where !== undefined) {
      const precheck = part.where.invalid();
      if (precheck !== undefined) return err(precheck);
    }
  }
  return ok(undefined);
}

function paintCorners(
  store: RustEditMeshStore,
  ids: readonly number[],
  validatedRgba: [number, number, number, number],
): void {
  const { fHalf, hNext, hFace, halfHighWater } = store.views();
  const painted: number[] = [];
  for (const face of ids) {
    const first = fHalf[face] as number;
    let h = first;
    do {
      painted.push(h);
      h = hNext[h] as number;
    } while (h !== first);
  }
  const corners: number[] = [];
  for (let h = 0; h < halfHighWater; h++) if ((hFace[h] as number) >= 0) corners.push(h);
  const before = store.channelViews('color');
  const blank = before === undefined ? corners : corners.filter((h) => before.set[h] === 0);
  for (const h of blank) store.setCorner('color', h, [1, 1, 1, 1]);
  for (const h of painted) store.setCorner('color', h, validatedRgba);
}

function commitFaceChanges(
  store: RustEditMeshStore,
  ids: readonly number[],
  faceChanges: FaceAttributeChanges,
  appearance: FaceAppearance,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const { tags, material: validatedMaterial, color: validatedRgba } = appearance;
  const counts: Record<string, number> = {};

  for (const tagName of tags) {
    const res = store.rustMesh.tagFaces(ids, tagName);
    if (!res.ok) return err(kernelErrorToModelingError(res.error));
    store.internTag(tagName, true);
    counts.tagged = ids.length;
  }

  if (validatedMaterial !== undefined) {
    const res = store.rustMesh.setMaterial(ids, validatedMaterial);
    if (!res.ok) return err(kernelErrorToModelingError(res.error));
    store.internMaterial(validatedMaterial);
    counts.assigned = ids.length;
  }

  if (validatedRgba !== undefined) {
    paintCorners(store, ids, validatedRgba);
    counts.painted = ids.length;
  }

  if (faceChanges.role !== undefined) {
    const res = applyModelIntent(
      () => store.views(),
      'face',
      ids,
      { kind: 'role', role: faceChanges.role },
      diagnostics,
    );
    if (!res.ok) return res;
    Object.assign(counts, res.value);
  }

  if (faceChanges.float !== undefined) {
    const res = applyModelIntent(
      () => store.views(),
      'face',
      ids,
      { kind: 'float', enabled: faceChanges.float },
      diagnostics,
    );
    if (!res.ok) return res;
    Object.assign(counts, res.value);
  }

  if (faceChanges.bakeGroups !== undefined) {
    const res = assignBakeGroupsOnRustStore(store, ids, faceChanges.bakeGroups, diagnostics);
    if (!res.ok) return res;
    for (const [k, v] of Object.entries(res.value)) {
      counts[k] = (counts[k] ?? 0) + v;
    }
  }

  return ok(counts);
}

/** Build lightweight per-material output triangle/face segment summary on failure paths only. */
export function summarizeFailureOutputSegments(store: RustEditMeshStore | undefined): readonly {
  readonly material: string;
  readonly faces: number;
  readonly indexOffset: number;
  readonly indexCount: number;
}[] {
  if (store === undefined) return [];
  const v = store.views();
  const byMat = new Map<number, { faces: number; tris: number }>();
  for (let f = 0; f < v.faceHighWater; f++) {
    if (((v.fGen[f] ?? 0) & 0x80000000) === 0) continue;
    const m = v.fMaterial[f] ?? 0;
    const len = v.fLen[f] ?? 0;
    if (len < 3) continue;
    const entry = byMat.get(m) ?? { faces: 0, tris: 0 };
    entry.faces++;
    entry.tris += len - 2;
    byMat.set(m, entry);
  }
  const out: {
    readonly material: string;
    readonly faces: number;
    readonly indexOffset: number;
    readonly indexCount: number;
  }[] = [];
  let offset = 0;
  for (let m = 0; m < store.materialNames.length; m++) {
    const entry = byMat.get(m);
    if (entry === undefined || entry.tris === 0) continue;
    const indexCount = entry.tris * 3;
    out.push({
      material: store.materialNames[m] ?? 'Default',
      faces: entry.faces,
      indexOffset: offset,
      indexCount,
    });
    offset += indexCount;
  }
  return out;
}
