import { err, ok, type Result } from '@forgeax/engine-types';
import { type ModelingError, modelingError } from '../errors';
import type { EditMesh } from '../mesh';
import { type AffineMatrix, type ParsedAffineMatrix, parseAffineMatrix } from '../model-attributes';
import {
  type Cardinality,
  type Domain,
  type EdgeSelector,
  encodeSelectorAst,
  type FaceSelector,
  isPureSelectorAst,
  Selector,
  type SelectorAst,
  sel,
} from '../selectors';
import type { FaceDir, Vec3 } from './types';

/** Default cone angle matching `Solid` direction shorthands (`15°`). */
export const DEFAULT_SELECTION_ANGLE_DEG = 15;
/** Default sharp dihedral threshold for edge `FaceDir` bevel shorthands (`25°`). */
export const DEFAULT_EDGE_DIHEDRAL_DEG = 25;
/** Maximum allowed selector AST recursion depth (matches Rust `MAX_SELECTOR_DEPTH`). */
export const MAX_SELECTOR_DEPTH = 64;
/** Finite crease lower/upper bounds matching kernel `rewrite.rs` / `crease.ts`. */
export const FINITE_CREASE_MAX = 9.75;
export const CREASE_INFINITE_THRESHOLD = 10;

/** Immutable version stamp captured when binding a selection to a mesh snapshot or handle. */
export interface SelectionVersionStamp {
  readonly modelId: number;
  readonly version: number;
  readonly topologyStamp: number;
  readonly shapeStamp: number;
  readonly faceHighWater: number;
  readonly halfHighWater: number;
  readonly vertexHighWater: number;
}

/** Version- and generation-bound selection token valid only for its originating mesh state. */
export interface BoundSelection<D extends Domain = Domain> {
  readonly kind: 'solid-selection';
  readonly stamp: SelectionVersionStamp;
  readonly domain: D;
  readonly ids: readonly number[];
  readonly generations: readonly number[];
  readonly description: string;
}

/** Accepted target for composable selection-aware modeling ops. */
export type SelectionTarget<D extends Domain = Domain> = FaceDir | Selector<D> | BoundSelection<D>;

/** Shading mode for immutable per-part or per-selection normal policy overrides. */
export type NormalPolicyMode =
  | { readonly kind: 'flat' }
  | { readonly kind: 'smooth' }
  | { readonly kind: 'weighted' }
  | { readonly kind: 'autoSmooth'; readonly angleDeg: number };

/** Immutable normal-export policy carried across assembly joins and renames. */
export interface NormalPolicy {
  readonly mode: NormalPolicyMode;
  readonly sharpAngleDeg?: number;
  readonly bevelBorrowDeg?: number;
  readonly splitSeams?: boolean;
}

/** Immutable edge-intent override (`sharp`, finite/infinite `crease`, UV `seam`). */
export interface EdgePolicyOverride {
  readonly sharp?: boolean;
  readonly crease?: number;
  readonly seam?: boolean;
}

/** Immutable selection-scoped override attached to an assembly without duplicating geometry. */
export interface SelectionPolicyOverride {
  readonly id: string;
  readonly selector: Selector<Domain>;
  readonly material?: string;
  readonly edge?: EdgePolicyOverride;
  readonly normals?: NormalPolicy;
}

/** Stable metadata for one named logical part inside a joined assembly. */
export interface PartMetadata {
  readonly id: number;
  readonly name: string;
  readonly tagName: string;
  readonly faceRange: readonly [number, number];
  readonly vertexRange: readonly [number, number];
  readonly faceCount: number;
  readonly vertexCount: number;
  readonly normalPolicy?: NormalPolicy;
}

/** Immutable logical assembly state carried alongside one shared geometry handle/mesh. */
export interface PartAssemblyState {
  readonly parts: readonly PartMetadata[];
  readonly policies: readonly SelectionPolicyOverride[];
  readonly nextPartId: number;
}

export interface LocalAffineTransformResult extends ParsedAffineMatrix {
  readonly requiresWindingFlip: boolean;
}

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) < 32) return true;
  }
  return false;
}

function validateAngleDeg(
  field: string,
  value: number,
  allowZero: boolean,
): Result<number, ModelingError> {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    (allowZero ? value < 0 : value <= 0) ||
    value > 180
  ) {
    return err(
      modelingError(
        'model-invalid-argument',
        `${field} must be finite and within ${allowZero ? '[0, 180]' : '(0, 180]'}`,
        { field, value },
      ),
    );
  }
  return ok(value);
}

/** Validate a non-empty part or policy identifier without control characters. */
export function validateIdentifier(field: string, name: string): Result<string, ModelingError> {
  if (typeof name !== 'string' || name.trim().length === 0 || hasControlChar(name)) {
    return err(
      modelingError(
        'model-invalid-argument',
        `${field} must be a non-empty string without control characters`,
        { field, value: name },
      ),
    );
  }
  return ok(name);
}

/**
 * Compile a `FaceDir` face shorthand directly into the unified `FaceSelector` AST.
 * There is no second direction interpreter.
 */
export function compileFaceDirToSelector(
  dir: FaceDir,
  angleDeg = DEFAULT_SELECTION_ANGLE_DEG,
): Result<FaceSelector, ModelingError> {
  const checked = validateAngleDeg('angleDeg', angleDeg, false);
  if (!checked.ok) return checked;
  const deg = checked.value;
  switch (dir) {
    case 'top':
      return ok(sel.facing('+y', deg));
    case 'bottom':
      return ok(sel.facing('-y', deg));
    case 'left':
      return ok(sel.facing('-x', deg));
    case 'right':
      return ok(sel.facing('+x', deg));
    case 'front':
      return ok(sel.facing('+z', deg));
    case 'back':
      return ok(sel.facing('-z', deg));
    case 'sides':
      return ok(sel.normalBand('y', deg));
    case 'vertical':
      return ok(sel.normalAxis('y', deg));
    case 'all':
      return ok(sel.all());
    default: {
      const unknown: string = dir;
      return err(
        modelingError('model-invalid-argument', `unknown FaceDir '${unknown}'`, {
          field: 'where',
          value: unknown,
        }),
      );
    }
  }
}

/**
 * Compile a `FaceDir` edge shorthand directly into the unified `EdgeSelector` AST.
 * - `'all'`: all alive edges (intersected with `sharpOrDihedral` if `sharpOnly`).
 * - `'vertical'`: edges with `|dir.y| >= cos(angleDeg)`.
 * - cardinal / `'sides'`: edges touching at least one matching face.
 */
export function compileEdgeDirToSelector(
  dir: FaceDir,
  angleDeg = DEFAULT_SELECTION_ANGLE_DEG,
  options: { readonly sharpOnly?: boolean; readonly dihedralDeg?: number } = {},
): Result<EdgeSelector, ModelingError> {
  const checkedAngle = validateAngleDeg('angleDeg', angleDeg, false);
  if (!checkedAngle.ok) return checkedAngle;
  const sharpOnly = options.sharpOnly ?? false;
  const dihedralDeg = options.dihedralDeg ?? DEFAULT_EDGE_DIHEDRAL_DEG;
  if (sharpOnly) {
    const checkedDihedral = validateAngleDeg('dihedralDeg', dihedralDeg, true);
    if (!checkedDihedral.ok) return checkedDihedral;
  }

  let base: EdgeSelector;
  if (dir === 'all') {
    base = sel.edges.all();
  } else if (dir === 'vertical') {
    base = sel.edges.parallel('y', checkedAngle.value);
  } else {
    const faceRes = compileFaceDirToSelector(dir, checkedAngle.value);
    if (!faceRes.ok) return faceRes;
    base = faceRes.value.toEdges('touching');
  }

  return ok(sharpOnly ? base.and(sel.edges.sharpOrDihedral(dihedralDeg)) : base);
}

function checkFaceGeomOp(ast: SelectorAst): Result<Domain, ModelingError> | undefined {
  switch (ast.op) {
    case 'facing':
    case 'normalAxis':
    case 'normalBand': {
      const a = validateAngleDeg('degrees', ast.degrees, true);
      return a.ok ? ok('face') : a;
    }
    case 'normalCone':
      return checkNormalCone(ast);
    case 'inBox':
      return checkInBox(ast);
    case 'side':
      return checkSidePlane(ast);
    case 'near':
      return checkNear(ast);
    case 'thin':
      return Number.isFinite(ast.maxWidth) && ast.maxWidth > 0
        ? ok('face')
        : err(
            modelingError('model-invalid-argument', 'thin maxWidth must be finite and > 0', {
              maxWidth: ast.maxWidth,
            }),
          );
    default:
      return undefined;
  }
}

function checkFaceDomainOp(
  ast: SelectorAst,
  _depth: number,
): Result<Domain, ModelingError> | undefined {
  switch (ast.op) {
    case 'part': {
      const idCheck = validateIdentifier('part', ast.name);
      return idCheck.ok ? ok('face') : idCheck;
    }
    case 'tag':
    case 'createdBy':
    case 'createdRole':
    case 'material':
    case 'mirrored':
    case 'role':
    case 'extreme':
      return ok('face');
    default:
      return checkFaceGeomOp(ast);
  }
}

function checkNormalCone(
  ast: Extract<SelectorAst, { readonly op: 'normalCone' }>,
): Result<Domain, ModelingError> {
  const [x, y, z] = ast.axis;
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(z) ||
    x * x + y * y + z * z <= 1e-24
  ) {
    return err(
      modelingError('model-invalid-argument', 'normalCone axis must be finite and non-zero', {
        axis: [...ast.axis],
      }),
    );
  }
  const a = validateAngleDeg('degrees', ast.degrees, true);
  return a.ok ? ok('face') : a;
}

function checkInBox(
  ast: Extract<SelectorAst, { readonly op: 'inBox' }>,
): Result<Domain, ModelingError> {
  const finite = ast.min.every(Number.isFinite) && ast.max.every(Number.isFinite);
  if (!finite || ast.min[0] > ast.max[0] || ast.min[1] > ast.max[1] || ast.min[2] > ast.max[2]) {
    return err(
      modelingError('model-invalid-argument', 'inBox bounds must be finite with min <= max', {
        min: [...ast.min],
        max: [...ast.max],
      }),
    );
  }
  return ok('face');
}

function checkSidePlane(
  ast: Extract<SelectorAst, { readonly op: 'side' }>,
): Result<Domain, ModelingError> {
  const [nx, ny, nz] = ast.normal;
  if (
    !ast.point.every(Number.isFinite) ||
    !ast.normal.every(Number.isFinite) ||
    nx * nx + ny * ny + nz * nz <= 1e-24
  ) {
    return err(
      modelingError(
        'model-invalid-argument',
        'side plane requires finite point and non-zero normal',
        {
          point: [...ast.point],
          normal: [...ast.normal],
        },
      ),
    );
  }
  return ok('face');
}

function checkNear(
  ast: Extract<SelectorAst, { readonly op: 'near' }>,
): Result<Domain, ModelingError> {
  if (!ast.point.every(Number.isFinite) || !Number.isInteger(ast.count) || ast.count < 1) {
    return err(
      modelingError('model-invalid-argument', 'near requires finite point and integer count >= 1', {
        point: [...ast.point],
        count: ast.count,
      }),
    );
  }
  return ok('face');
}

function checkEdgeDomainOp(ast: SelectorAst): Result<Domain, ModelingError> | undefined {
  switch (ast.op) {
    case 'dihedral':
    case 'sharpOrDihedral':
    case 'parallel':
    case 'perpendicular': {
      const a = validateAngleDeg('degrees', ast.degrees, true);
      return a.ok ? ok('edge') : a;
    }
    case 'meshBoundary':
    case 'concave':
    case 'sharp':
    case 'seam':
      return ok('edge');
    case 'crease':
      if (
        Number.isNaN(ast.min) ||
        Number.isNaN(ast.max) ||
        ast.min < 0 ||
        ast.max < 0 ||
        ast.min > ast.max
      ) {
        return err(
          modelingError(
            'model-invalid-argument',
            'crease bounds must be non-NaN, >= 0, and satisfy min <= max',
            {
              min: ast.min,
              max: ast.max,
            },
          ),
        );
      }
      return ok('edge');
    default:
      return undefined;
  }
}

function checkUnaryDomainOp(
  ast: SelectorAst,
  depth: number,
  expected: Domain,
  output: Domain,
): Result<Domain, ModelingError> {
  const src = (ast as { readonly src: SelectorAst }).src;
  const inner = astDomainCheck(src, depth + 1);
  if (!inner.ok) return inner;
  if (inner.value !== expected) {
    return err(
      modelingError(
        'model-invalid-argument',
        `${ast.op} requires ${expected} domain, got ${inner.value}`,
        {
          op: ast.op,
          actual: inner.value,
        },
      ),
    );
  }
  return ok(output);
}

function checkBinaryDomainOp(
  ast: Extract<SelectorAst, { readonly op: 'and' | 'or' | 'minus' }>,
  depth: number,
): Result<Domain, ModelingError> {
  const da = astDomainCheck(ast.a, depth + 1);
  if (!da.ok) return da;
  const db = astDomainCheck(ast.b, depth + 1);
  if (!db.ok) return db;
  if (da.value !== ast.domain || db.value !== ast.domain) {
    return err(
      modelingError(
        'model-invalid-argument',
        `${ast.op} domain mismatch: expected ${ast.domain}, got (${da.value}, ${db.value})`,
        { op: ast.op, expected: ast.domain, left: da.value, right: db.value },
      ),
    );
  }
  return ok(ast.domain);
}

function checkCombinatorOp(
  ast: SelectorAst,
  depth: number,
): Result<Domain, ModelingError> | undefined {
  switch (ast.op) {
    case 'not':
      return checkUnaryDomainOp(ast, depth, ast.domain, ast.domain);
    case 'largest':
    case 'smallest':
    case 'connected':
      return checkUnaryDomainOp(ast, depth, 'face', 'face');
    case 'grow':
    case 'shrink':
      if (!Number.isInteger(ast.steps) || ast.steps < 1) {
        return err(
          modelingError('model-invalid-argument', `${ast.op} steps must be an integer >= 1`, {
            op: ast.op,
            steps: ast.steps,
          }),
        );
      }
      return checkUnaryDomainOp(ast, depth, 'face', 'face');
    case 'toEdges':
    case 'boundary':
      return checkUnaryDomainOp(ast, depth, 'face', 'edge');
    case 'toVerts':
      return checkUnaryDomainOp(ast, depth, 'face', 'vert');
    case 'toFaces':
      return checkUnaryDomainOp(ast, depth, 'edge', 'face');
    case 'loop':
    case 'ring':
      return checkUnaryDomainOp(ast, depth, 'edge', 'edge');
    case 'and':
    case 'or':
    case 'minus':
      return checkBinaryDomainOp(ast, depth);
    default:
      return undefined;
  }
}

function astDomainCheck(ast: SelectorAst, depth: number): Result<Domain, ModelingError> {
  if (depth > MAX_SELECTOR_DEPTH) {
    return err(
      modelingError(
        'model-invalid-argument',
        `selector nesting depth exceeds ${MAX_SELECTOR_DEPTH}`,
        {
          field: 'selector',
          maxDepth: MAX_SELECTOR_DEPTH,
        },
      ),
    );
  }
  if (ast.op === 'all') return ok(ast.domain);
  if (ast.op === 'custom') {
    return err(
      modelingError(
        'model-invalid-argument',
        'composable selectors must be pure serializable AST nodes (no JS callbacks)',
        { op: 'custom', description: ast.description },
      ),
    );
  }
  const res =
    checkFaceDomainOp(ast, depth) ?? checkEdgeDomainOp(ast) ?? checkCombinatorOp(ast, depth);
  if (res !== undefined) return res;
  const unknown = (ast as { readonly op?: unknown }).op;
  return err(
    modelingError('model-invalid-argument', `unknown selector op '${String(unknown)}'`, {
      op: unknown,
    }),
  );
}

/** Validate a selector expression for purity, domain soundness, finite bounds, and depth limit. */
export function validateSelectorExpression<D extends Domain>(
  selector: Selector<D>,
): Result<D, ModelingError> {
  const invalid = selector.invalid();
  if (invalid !== undefined) return err(invalid);
  if (!isPureSelectorAst(selector.ast)) {
    return err(
      modelingError(
        'model-invalid-argument',
        'selector must be pure serializable AST data (no custom JS closures)',
        { selector: selector.description },
      ),
    );
  }
  const c = selector.cardinality;
  if (c.kind === 'range' && c.min > c.max) {
    return err(
      modelingError(
        'model-invalid-argument',
        `cardinality range min (${c.min}) must be <= max (${c.max})`,
        {
          min: c.min,
          max: c.max,
        },
      ),
    );
  }
  const domainRes = astDomainCheck(selector.ast, 0);
  if (!domainRes.ok) return domainRes;
  if (domainRes.value !== selector.domain) {
    return err(
      modelingError(
        'model-invalid-argument',
        `selector domain mismatch: declared ${selector.domain}, AST outputs ${domainRes.value}`,
        { declared: selector.domain, actual: domainRes.value },
      ),
    );
  }
  return ok(selector.domain);
}

/** Capture the current revision stamp of an `EditMesh`. */
export function captureSelectionStamp(
  mesh: EditMesh,
  modelId: number,
  version: number,
): SelectionVersionStamp {
  return {
    modelId,
    version,
    topologyStamp: mesh.topologyStamp,
    shapeStamp: mesh.shapeStamp,
    faceHighWater: mesh.faceHighWater,
    halfHighWater: mesh.halfHighWater,
    vertexHighWater: mesh.vertexHighWater,
  };
}

/** Preview selector match count without raising empty or cardinality errors. */
export function previewSelectionCount<D extends Domain>(
  mesh: EditMesh,
  selector: Selector<D>,
): Result<
  {
    readonly domain: D;
    readonly matched: number;
    readonly ids: readonly number[];
    readonly cardinality: Cardinality;
  },
  ModelingError
> {
  const valid = validateSelectorExpression(selector);
  if (!valid.ok) return valid;
  const ids = selector.evaluate(mesh);
  return ok({
    domain: selector.domain,
    matched: ids.length,
    ids,
    cardinality: selector.cardinality,
  });
}

function elementGeneration(mesh: EditMesh, domain: Domain, id: number): number {
  if (domain === 'face') return mesh.fGen[id] ?? 0;
  if (domain === 'vert') return mesh.vGen[id] ?? 0;
  return 0;
}

function isElementAlive(mesh: EditMesh, domain: Domain, id: number): boolean {
  if (domain === 'face') return mesh.isFaceAlive(id);
  if (domain === 'edge') return mesh.isEdgeAlive(id);
  return mesh.isVertexAlive(id);
}

function domainHighWater(mesh: EditMesh, domain: Domain): number {
  if (domain === 'face') return mesh.faceHighWater;
  if (domain === 'edge') return mesh.halfHighWater >> 1;
  return mesh.vertexHighWater;
}

/** Resolve and bind a selector expression to an immutable mesh revision stamp. */
export function bindSelection<D extends Domain>(
  mesh: EditMesh,
  modelId: number,
  version: number,
  selector: Selector<D>,
): Result<BoundSelection<D>, ModelingError> {
  const valid = validateSelectorExpression(selector);
  if (!valid.ok) return valid;
  const resolved = selector.resolve(mesh);
  if (!resolved.ok) return resolved;
  const ids = Object.freeze([...resolved.value]);
  const generations = Object.freeze(ids.map((id) => elementGeneration(mesh, selector.domain, id)));
  return ok(
    Object.freeze({
      kind: 'solid-selection' as const,
      stamp: Object.freeze(captureSelectionStamp(mesh, modelId, version)),
      domain: selector.domain,
      ids,
      generations,
      description: selector.description,
    }),
  );
}

/** Validate a version-bound selection token against the current mesh state and domain. */
export function validateBoundSelection<D extends Domain>(
  binding: BoundSelection<Domain>,
  mesh: EditMesh,
  modelId: number,
  version: number,
  expectedDomain: D,
): Result<readonly number[], ModelingError> {
  if (binding.domain !== expectedDomain) {
    return err(
      modelingError(
        'model-invalid-argument',
        `selection binding domain mismatch: expected ${expectedDomain}, got ${binding.domain}`,
        { expected: expectedDomain, actual: binding.domain },
      ),
    );
  }
  if (binding.stamp.modelId !== modelId) {
    return err(
      modelingError(
        'model-precondition',
        `selection binding belongs to model ${binding.stamp.modelId}, not ${modelId}`,
        { boundModelId: binding.stamp.modelId, modelId, reason: 'foreign-binding' },
      ),
    );
  }
  const now = captureSelectionStamp(mesh, modelId, version);
  if (
    binding.stamp.version !== now.version ||
    binding.stamp.topologyStamp !== now.topologyStamp ||
    binding.stamp.shapeStamp !== now.shapeStamp ||
    binding.stamp.faceHighWater !== now.faceHighWater ||
    binding.stamp.halfHighWater !== now.halfHighWater ||
    binding.stamp.vertexHighWater !== now.vertexHighWater
  ) {
    return err(
      modelingError(
        'model-precondition',
        `selection binding '${binding.description}' is stale (bound v${binding.stamp.version} != current v${version})`,
        {
          reason: 'stale-binding',
          boundVersion: binding.stamp.version,
          currentVersion: version,
          boundTopologyStamp: binding.stamp.topologyStamp,
          currentTopologyStamp: now.topologyStamp,
          boundShapeStamp: binding.stamp.shapeStamp,
          currentShapeStamp: now.shapeStamp,
        },
      ),
    );
  }
  if (binding.generations.length !== binding.ids.length) {
    return err(
      modelingError(
        'model-invalid-argument',
        'selection binding generation table length mismatch',
        {
          ids: binding.ids.length,
          generations: binding.generations.length,
        },
      ),
    );
  }
  const hw = domainHighWater(mesh, expectedDomain);
  for (let i = 0; i < binding.ids.length; i++) {
    const id = binding.ids[i] as number;
    if (!Number.isInteger(id) || id < 0 || id >= hw) {
      return err(
        modelingError(
          'model-invalid-argument',
          `${expectedDomain} id ${id} is out of range [0, ${hw})`,
          {
            domain: expectedDomain,
            id,
            highWater: hw,
            reason: 'out-of-range',
          },
        ),
      );
    }
    if (!isElementAlive(mesh, expectedDomain, id)) {
      return err(
        modelingError('model-precondition', `${expectedDomain} id ${id} is no longer alive`, {
          domain: expectedDomain,
          id,
          reason: 'dead-element',
        }),
      );
    }
    if (elementGeneration(mesh, expectedDomain, id) !== (binding.generations[i] as number)) {
      return err(
        modelingError(
          'model-precondition',
          `${expectedDomain} id ${id} generation mismatch (slot reused)`,
          {
            domain: expectedDomain,
            id,
            reason: 'generation-mismatch',
          },
        ),
      );
    }
  }
  return ok(binding.ids);
}

/** Validate a `NormalPolicy` override object. */
export function validateNormalPolicy(policy: NormalPolicy): Result<NormalPolicy, ModelingError> {
  if (policy.splitSeams === true && policy.mode.kind === 'flat') {
    return err(
      modelingError('model-invalid-argument', 'splitSeams cannot be combined with flat shading', {
        field: 'normals.splitSeams',
      }),
    );
  }
  if (policy.sharpAngleDeg !== undefined) {
    const checked = validateAngleDeg('normals.sharpAngleDeg', policy.sharpAngleDeg, true);
    if (!checked.ok) return checked;
  }
  if (policy.bevelBorrowDeg !== undefined) {
    if (policy.mode.kind !== 'weighted') {
      return err(
        modelingError(
          'model-invalid-argument',
          'bevelBorrowDeg is valid only with weighted shading',
          { field: 'normals.bevelBorrowDeg', mode: policy.mode.kind },
        ),
      );
    }
    const checked = validateAngleDeg('normals.bevelBorrowDeg', policy.bevelBorrowDeg, true);
    if (!checked.ok) return checked;
  }
  if (policy.mode.kind === 'autoSmooth') {
    const checked = validateAngleDeg('normals.angleDeg', policy.mode.angleDeg, true);
    if (!checked.ok) return checked;
  }
  return ok(policy);
}

/** Validate an `EdgePolicyOverride` object. */
export function validateEdgePolicyOverride(
  edge: EdgePolicyOverride,
): Result<EdgePolicyOverride, ModelingError> {
  if (edge.sharp === undefined && edge.crease === undefined && edge.seam === undefined) {
    return err(
      modelingError(
        'model-invalid-argument',
        'edge policy must specify at least one of sharp, crease, or seam',
        { field: 'policy.edge' },
      ),
    );
  }
  if (edge.crease !== undefined && (Number.isNaN(edge.crease) || edge.crease < 0)) {
    return err(
      modelingError(
        'model-invalid-argument',
        'crease sharpness must be >= 0 or Infinity (not NaN)',
        { field: 'policy.edge.crease', value: edge.crease },
      ),
    );
  }
  if (edge.sharp !== undefined && edge.crease !== undefined) {
    const compatible =
      (edge.sharp && edge.crease >= CREASE_INFINITE_THRESHOLD) ||
      (!edge.sharp && edge.crease === 0);
    if (!compatible) {
      return err(
        modelingError(
          'model-invalid-argument',
          'sharp and crease specify conflicting sharpness levels',
          { sharp: edge.sharp, crease: edge.crease },
        ),
      );
    }
  }
  return ok(edge);
}

/** Validate a `SelectionPolicyOverride` before attaching it to an assembly state. */
export function validatePolicyOverride(
  policy: SelectionPolicyOverride,
): Result<SelectionPolicyOverride, ModelingError> {
  const idCheck = validateIdentifier('policy.id', policy.id);
  if (!idCheck.ok) return idCheck;
  const selCheck = validateSelectorExpression(policy.selector);
  if (!selCheck.ok) return selCheck;
  const domain = selCheck.value;
  if (policy.material === undefined && policy.edge === undefined && policy.normals === undefined) {
    return err(
      modelingError(
        'model-invalid-argument',
        'policy override must specify material, edge, or normals',
        { id: policy.id },
      ),
    );
  }
  if (policy.material !== undefined) {
    const matCheck = validateIdentifier('policy.material', policy.material);
    if (!matCheck.ok) return matCheck;
    if (domain !== 'face') {
      return err(
        modelingError(
          'model-invalid-argument',
          `material override requires face selector, got ${domain}`,
          { id: policy.id, domain },
        ),
      );
    }
  }
  if (policy.normals !== undefined) {
    const npCheck = validateNormalPolicy(policy.normals);
    if (!npCheck.ok) return npCheck;
    if (domain !== 'face') {
      return err(
        modelingError(
          'model-invalid-argument',
          `normal policy override requires face selector, got ${domain}`,
          { id: policy.id, domain },
        ),
      );
    }
  }
  if (policy.edge !== undefined) {
    const edgeCheck = validateEdgePolicyOverride(policy.edge);
    if (!edgeCheck.ok) return edgeCheck;
    if (domain !== 'edge') {
      return err(
        modelingError(
          'model-invalid-argument',
          `edge policy override requires edge selector, got ${domain}`,
          { id: policy.id, domain },
        ),
      );
    }
  }
  return ok(policy);
}

function rewritePartNameInAst(ast: SelectorAst, oldName: string, newName: string): SelectorAst {
  switch (ast.op) {
    case 'part':
      return ast.name === oldName ? { op: 'part', name: newName } : ast;
    case 'not':
    case 'largest':
    case 'smallest':
    case 'grow':
    case 'shrink':
    case 'connected':
    case 'toEdges':
    case 'boundary':
    case 'toVerts':
    case 'toFaces':
    case 'loop':
    case 'ring':
      return { ...ast, src: rewritePartNameInAst(ast.src, oldName, newName) };
    case 'and':
    case 'or':
    case 'minus':
      return {
        ...ast,
        a: rewritePartNameInAst(ast.a, oldName, newName),
        b: rewritePartNameInAst(ast.b, oldName, newName),
      };
    default:
      return ast;
  }
}

function rewriteTagsInAst(ast: SelectorAst, map: ReadonlyMap<string, string>): SelectorAst {
  switch (ast.op) {
    case 'tag': {
      const mapped = map.get(ast.name);
      return mapped === undefined ? ast : { op: 'tag', name: mapped };
    }
    case 'part': {
      const mapped = map.get(ast.name);
      return mapped === undefined ? ast : { op: 'tag', name: mapped };
    }
    case 'not':
    case 'largest':
    case 'smallest':
    case 'grow':
    case 'shrink':
    case 'connected':
    case 'toEdges':
    case 'boundary':
    case 'toVerts':
    case 'toFaces':
    case 'loop':
    case 'ring':
      return { ...ast, src: rewriteTagsInAst(ast.src, map) };
    case 'and':
    case 'or':
    case 'minus':
      return {
        ...ast,
        a: rewriteTagsInAst(ast.a, map),
        b: rewriteTagsInAst(ast.b, map),
      };
    default:
      return ast;
  }
}

function scopeAstToPartTags(
  ast: SelectorAst,
  domain: Domain,
  tags: readonly string[],
): SelectorAst {
  if (tags.length === 0) return ast;
  let faceScope: SelectorAst = { op: 'tag', name: tags[0] as string };
  for (let i = 1; i < tags.length; i++) {
    faceScope = {
      op: 'or',
      domain: 'face',
      a: faceScope,
      b: { op: 'tag', name: tags[i] as string },
    };
  }
  const scope: SelectorAst =
    domain === 'face'
      ? faceScope
      : domain === 'edge'
        ? { op: 'toEdges', include: 'touching', src: faceScope }
        : { op: 'toVerts', include: 'touching', src: faceScope };
  return { op: 'and', domain, a: scope, b: ast };
}

/** Construct an immutable `PartAssemblyState` from ordered part inputs. */
export function createPartAssemblyState(
  entries: readonly {
    readonly name: string;
    readonly faceCount: number;
    readonly vertexCount: number;
    readonly normalPolicy?: NormalPolicy;
  }[],
): Result<PartAssemblyState, ModelingError> {
  if (entries.length === 0) {
    return err(modelingError('model-invalid-argument', 'assembly requires at least one part', {}));
  }
  const seen = new Set<string>();
  const parts: PartMetadata[] = [];
  let fCursor = 0;
  let vCursor = 0;
  let nextPartId = 1;
  for (const entry of entries) {
    const nameCheck = validateIdentifier('part', entry.name);
    if (!nameCheck.ok) return nameCheck;
    if (seen.has(entry.name)) {
      return err(
        modelingError('model-precondition', `duplicate part name '${entry.name}'`, {
          part: entry.name,
        }),
      );
    }
    seen.add(entry.name);
    if (entry.normalPolicy !== undefined) {
      const npCheck = validateNormalPolicy(entry.normalPolicy);
      if (!npCheck.ok) return npCheck;
    }
    const id = nextPartId++;
    parts.push(
      Object.freeze({
        id,
        name: entry.name,
        tagName: `part:${id}`,
        faceRange: Object.freeze([fCursor, fCursor + entry.faceCount] as const),
        vertexRange: Object.freeze([vCursor, vCursor + entry.vertexCount] as const),
        faceCount: entry.faceCount,
        vertexCount: entry.vertexCount,
        ...(entry.normalPolicy === undefined ? {} : { normalPolicy: entry.normalPolicy }),
      }),
    );
    fCursor += entry.faceCount;
    vCursor += entry.vertexCount;
  }
  return ok(
    Object.freeze({ parts: Object.freeze(parts), policies: Object.freeze([]), nextPartId }),
  );
}

/** Join multiple `PartAssemblyState` records, scoping child policies strictly to their child parts. */
export function joinPartAssemblyStates(
  children: readonly PartAssemblyState[],
): Result<PartAssemblyState, ModelingError> {
  if (children.length === 0) {
    return err(modelingError('model-invalid-argument', 'join requires at least one assembly', {}));
  }
  const seen = new Set<string>();
  const parts: PartMetadata[] = [];
  const policies: SelectionPolicyOverride[] = [];
  let fCursor = 0;
  let vCursor = 0;
  let nextPartId = 1;

  for (const child of children) {
    const tagMap = new Map<string, string>();
    const childTags: string[] = [];
    for (const part of child.parts) {
      if (seen.has(part.name)) {
        return err(
          modelingError('model-precondition', `duplicate part name '${part.name}'`, {
            part: part.name,
          }),
        );
      }
      seen.add(part.name);
      const id = nextPartId++;
      const tagName = `part:${id}`;
      tagMap.set(part.tagName, tagName);
      tagMap.set(part.name, tagName);
      childTags.push(tagName);
      parts.push(
        Object.freeze({
          id,
          name: part.name,
          tagName,
          faceRange: Object.freeze([fCursor, fCursor + part.faceCount] as const),
          vertexRange: Object.freeze([vCursor, vCursor + part.vertexCount] as const),
          faceCount: part.faceCount,
          vertexCount: part.vertexCount,
          ...(part.normalPolicy === undefined ? {} : { normalPolicy: part.normalPolicy }),
        }),
      );
      fCursor += part.faceCount;
      vCursor += part.vertexCount;
    }
    for (const policy of child.policies) {
      const remapped = rewriteTagsInAst(policy.selector.ast, tagMap);
      const scoped = scopeAstToPartTags(remapped, policy.selector.domain, childTags);
      policies.push(
        Object.freeze({
          ...policy,
          selector: new Selector(
            policy.selector.domain,
            `scoped(${policy.selector.description})`,
            scoped,
            policy.selector.cardinality,
          ),
        }),
      );
    }
  }
  return ok(
    Object.freeze({
      parts: Object.freeze(parts),
      policies: Object.freeze(policies),
      nextPartId,
    }),
  );
}

/** Rename a logical part without changing any geometry ranges, IDs, or ordering. */
export function renamePartInAssembly(
  state: PartAssemblyState,
  oldName: string,
  newName: string,
): Result<PartAssemblyState, ModelingError> {
  const nameCheck = validateIdentifier('part', newName);
  if (!nameCheck.ok) return nameCheck;
  if (!state.parts.some((p) => p.name === oldName)) {
    return err(
      modelingError('model-selection-empty', `part '${oldName}' not found`, {
        part: oldName,
        availableParts: state.parts.map((p) => p.name),
      }),
    );
  }
  if (oldName !== newName && state.parts.some((p) => p.name === newName)) {
    return err(
      modelingError('model-precondition', `part name '${newName}' already exists`, {
        part: newName,
      }),
    );
  }
  const parts = state.parts.map((p) =>
    p.name === oldName ? Object.freeze({ ...p, name: newName }) : p,
  );
  const policies = state.policies.map((pol) =>
    Object.freeze({
      ...pol,
      selector: new Selector(
        pol.selector.domain,
        pol.selector.description.replaceAll(`part('${oldName}')`, `part('${newName}')`),
        rewritePartNameInAst(pol.selector.ast, oldName, newName),
        pol.selector.cardinality,
      ),
    }),
  );
  return ok(
    Object.freeze({
      parts: Object.freeze(parts),
      policies: Object.freeze(policies),
      nextPartId: state.nextPartId,
    }),
  );
}

/** Immutably assign or update a part's default normal-export policy. */
export function withPartNormalPolicy(
  state: PartAssemblyState,
  partName: string,
  normals: NormalPolicy,
): Result<PartAssemblyState, ModelingError> {
  const npCheck = validateNormalPolicy(normals);
  if (!npCheck.ok) return npCheck;
  if (!state.parts.some((p) => p.name === partName)) {
    return err(
      modelingError('model-selection-empty', `part '${partName}' not found`, {
        part: partName,
        availableParts: state.parts.map((p) => p.name),
      }),
    );
  }
  const parts = state.parts.map((p) =>
    p.name === partName ? Object.freeze({ ...p, normalPolicy: normals }) : p,
  );
  return ok(
    Object.freeze({
      parts: Object.freeze(parts),
      policies: state.policies,
      nextPartId: state.nextPartId,
    }),
  );
}

/** Immutably append a validated selection policy override. */
export function withSelectionPolicy(
  state: PartAssemblyState,
  policy: SelectionPolicyOverride,
): Result<PartAssemblyState, ModelingError> {
  const checked = validatePolicyOverride(policy);
  if (!checked.ok) return checked;
  return ok(
    Object.freeze({
      parts: state.parts,
      policies: Object.freeze([...state.policies, Object.freeze(policy)]),
      nextPartId: state.nextPartId,
    }),
  );
}

/** Encode a validated selection policy override into a wire-ready payload containing FXSL bytes. */
export function encodeSelectionPolicyPayload(policy: SelectionPolicyOverride): Result<
  {
    readonly id: string;
    readonly domain: Domain;
    readonly fxsl: Uint8Array;
    readonly material?: string;
    readonly edge?: EdgePolicyOverride;
    readonly normals?: NormalPolicy;
  },
  ModelingError
> {
  const checked = validatePolicyOverride(policy);
  if (!checked.ok) return checked;
  const fxsl = encodeSelectorAst(policy.selector.ast, policy.selector.cardinality);
  if (!fxsl.ok) return fxsl;
  return ok({
    id: policy.id,
    domain: policy.selector.domain,
    fxsl: fxsl.value,
    ...(policy.material === undefined ? {} : { material: policy.material }),
    ...(policy.edge === undefined ? {} : { edge: policy.edge }),
    ...(policy.normals === undefined ? {} : { normals: policy.normals }),
  });
}

/** Validate and normalize a local affine transform matrix via `parseAffineMatrix` (rejects singular/zero-scale). */
export function scopeLocalAffineTransform(
  matrix: AffineMatrix,
  pivot?: Vec3,
): Result<LocalAffineTransformResult, ModelingError> {
  const parsed = parseAffineMatrix(
    matrix,
    pivot === undefined ? undefined : [pivot[0], pivot[1], pivot[2]],
  );
  if (!parsed.ok) return parsed;
  return ok({
    ...parsed.value,
    requiresWindingFlip: parsed.value.det < 0,
  });
}
