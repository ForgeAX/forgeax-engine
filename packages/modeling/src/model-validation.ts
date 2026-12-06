import { checkBake } from './bake-checks';
import type { ResolvedDrawing } from './drawing';
import { checkDrawings } from './drawing-check';
import { checkEdgeFlow } from './edge-flow';
import { invalidArgument, type ModelingError } from './errors';
import { checkLayout, type LayoutFit, type ResolvedLayout } from './layout';
import type { EditMesh } from './mesh';
import type { JournalEntry } from './model-helpers';
import { qualityPoint } from './model-helpers';
import type { NurbsSurface } from './nurbs';
import type { Coverage, Issue } from './report';
import { measureShutLines, shutLineChecks } from './shut-lines';
import { checkSurface } from './surface-contract';
import { checkSurfaceQuality, type FeatureLine, type NamedSurface } from './surface-quality';
import {
  CoverageLedger,
  mergeCoverage,
  type ValidateOptions,
  type ValidationCode,
  type ValidationReport,
  validateMesh,
} from './validate';

/** A declared patch layout, with its matched patches once `surface({ layout })` built them. */
export interface DeclaredLayout {
  resolved: ResolvedLayout;
  opIndex: number;
  built?: Map<string, NurbsSurface>;
  /** Quads of the layout's setback corners, by corner name. */
  corners?: Map<string, NurbsSurface[]>;
  fits?: Map<string, LayoutFit>;
}

export interface ValidationInputs {
  readonly mesh: EditMesh;
  readonly tolerance: number;
  readonly entries: readonly JournalEntry[];
  readonly drawings: readonly ResolvedDrawing[];
  readonly surfaces: readonly NamedSurface[];
  readonly featureLines: readonly FeatureLine[];
  readonly qualitySources: ReadonlyMap<string, number>;
  readonly layouts: readonly DeclaredLayout[];
}

/** Session-scoped validation inputs independent of a materialized TypeScript `EditMesh` mirror. */
export type ValidationSessionInputs = Omit<ValidationInputs, 'mesh'>;

const CAGE_CLIP = 'cage-clip';
const MESH_SUBJECT: readonly string[] = ['mesh'];

interface SessionChecks {
  ledger: CoverageLedger;
  issues: Issue<ValidationCode>[];
  pass: boolean;
}

function declared(ledger: CoverageLedger, code: ValidationCode, names: readonly string[]): void {
  if (names.length > 0) ledger.run(code, names);
  else ledger.off(code, 'missing-input');
}

function invalidOptions(
  checks: SessionChecks,
  code: ValidationCode,
  error: ModelingError,
  subjects: readonly string[] = ['mesh'],
): void {
  checks.issues.push({ code, severity: 'error', detail: { check: 'options', error } });
  checks.ledger.enumerated[code] = subjects;
  for (const subject of subjects) checks.ledger.skip(code, subject, 'missing-input');
  checks.pass = false;
}

function validateShutLines(
  inputs: ValidationInputs,
  checks: SessionChecks,
  options: ValidateOptions,
): void {
  const { ledger, issues } = checks;
  if (options.shutLines === undefined) {
    ledger.off('shut-line', 'not-requested');
    return;
  }
  const measured = measureShutLines(inputs.mesh, options.shutLines, inputs.drawings);
  const rows = options.shutLines.table.map((row) => row.id);
  if (!measured.ok) {
    invalidOptions(checks, 'shut-line', measured.error, rows);
    return;
  }
  checks.pass &&= measured.value.pass;
  ledger.enumerated['shut-line'] = rows;
  const done = new Set<string>();
  for (const row of measured.value.rows) {
    if (row.status === 'unmeasured') ledger.skip('shut-line', row.id, 'missing-input');
    else done.add(row.id);
    if (row.status === 'fail' || row.status === 'unmeasured')
      issues.push({ code: 'shut-line', severity: 'error', detail: { ...row } });
    if (row.status === 'excepted')
      issues.push({ code: 'shut-line', severity: 'warn', detail: { check: 'excepted', ...row } });
    if (row.exception !== undefined && row.status !== 'unmeasured') {
      const unused = shutLineChecks(row.exception.limits).filter(
        (check) => !row.excepted.includes(check) && !row.failures.includes(check),
      );
      if (unused.length > 0)
        issues.push({
          code: 'shut-line',
          severity: 'warn',
          detail: { check: 'exception-unused', id: row.id, unused, exception: row.exception },
        });
    }
  }
  ledger.evaluated['shut-line'] = done;
}

function validateDrawings(
  inputs: ValidationInputs,
  checks: SessionChecks,
  options: ValidateOptions,
): void {
  if (options.drawing === undefined || options.drawing === false) {
    checks.ledger.off('drawing', 'not-requested');
    return;
  }
  const findings = checkDrawings(
    inputs.mesh,
    inputs.tolerance,
    inputs.drawings,
    inputs.featureLines,
    options.drawing === true ? {} : options.drawing,
  );
  for (const finding of findings)
    checks.issues.push({ code: 'drawing', severity: 'warn', detail: { ...finding } });
  declared(
    checks.ledger,
    'drawing',
    inputs.drawings.map((drawing) => drawing.name),
  );
}

function validateShellClearance(inputs: ValidationInputs, checks: SessionChecks): void {
  const shells: string[] = [];
  for (const entry of inputs.entries) {
    if (entry.op === 'shell' && entry.status === 'ok') shells.push(`op${entry.opIndex}`);
    if (!entry.diagnostics) continue;
    for (const diagnostic of entry.diagnostics) {
      const detail = diagnostic.detail;
      if (detail?.nearWalls === undefined) continue;
      checks.issues.push({
        code: 'thin-wall',
        severity: 'warn',
        detail: {
          check: 'shell-clearance',
          opIndex: entry.opIndex,
          thickness: detail.thickness,
          clearance: detail.clearance,
          relieved: detail.relieved,
          count: detail.nearCount,
          walls: detail.nearWalls,
          point: detail.point,
        },
      });
    }
  }
  if (shells.length > 0) checks.ledger.run('thin-wall', shells);
}

function validateLayouts(
  inputs: ValidationInputs,
  checks: SessionChecks,
  options: ValidateOptions,
): void {
  if (options.layout === undefined || options.layout === false) {
    checks.ledger.off('patch-layout', 'not-requested');
    return;
  }
  const config = options.layout === true ? {} : options.layout;
  for (const layout of inputs.layouts) {
    const findings = checkLayout(layout.resolved, inputs.featureLines, config, layout);
    for (const issue of findings)
      checks.issues.push({
        code: 'patch-layout',
        severity: 'warn',
        detail: {
          check: issue.code,
          layout: layout.resolved.name,
          opIndex: layout.opIndex,
          ...issue.detail,
        },
      });
  }
  declared(
    checks.ledger,
    'patch-layout',
    inputs.layouts.map((l) => l.resolved.name),
  );
}

function validateEdgeFlow(
  inputs: ValidationInputs,
  checks: SessionChecks,
  options: ValidateOptions,
): void {
  if (options.edgeFlow === undefined || options.edgeFlow === false) {
    checks.ledger.off('edge-flow', 'not-requested');
    return;
  }
  const { lines: extra = [], ...flowOptions } = options.edgeFlow === true ? {} : options.edgeFlow;
  const named = new Set(inputs.featureLines.map((line) => line.name));
  const clash = extra.find((line) => {
    if (named.has(line.name)) return true;
    named.add(line.name);
    return false;
  });
  const lines = [...inputs.featureLines, ...extra];
  const flow =
    clash === undefined
      ? checkEdgeFlow(inputs.mesh, lines, flowOptions)
      : invalidArgument('edgeFlow line names are unique', { line: clash.name });
  const subjects = ['mesh', ...lines.map((line) => line.name)];
  if (!flow.ok) {
    invalidOptions(checks, 'edge-flow', flow.error, subjects);
    return;
  }
  for (const issue of flow.value.issues)
    checks.issues.push({
      code: 'edge-flow',
      severity: issue.severity,
      detail: {
        check: issue.code,
        ...issue.detail,
        ...(issue.code === 'feature-loop'
          ? { opIndex: inputs.qualitySources.get(issue.detail.line as string) }
          : {}),
      },
    });
  checks.ledger.run('edge-flow', subjects);
}

function validateSurfaceQuality(
  inputs: ValidationInputs,
  checks: SessionChecks,
  options: ValidateOptions,
): void {
  if (options.surfaceQuality === undefined || options.surfaceQuality === false) {
    checks.ledger.off('surface-quality', 'not-requested');
    return;
  }
  const quality = checkSurfaceQuality(
    { surfaces: inputs.surfaces, curves: inputs.featureLines },
    options.surfaceQuality === true ? {} : options.surfaceQuality,
  );
  if (!quality.ok) {
    invalidOptions(checks, 'surface-quality', quality.error);
    return;
  }
  for (const issue of quality.value.issues) {
    const owner = (issue.detail.subject as string).split(':')[0] as string;
    const opIndex = inputs.qualitySources.get(owner);
    const point = qualityPoint(issue, inputs.surfaces);
    checks.issues.push({
      code: 'surface-quality',
      severity: 'warn',
      detail: {
        check: issue.code,
        ...(point === undefined ? {} : { point }),
        ...(opIndex === undefined ? {} : { opIndex }),
        ...issue.detail,
      },
    });
  }
  const subjects = [
    ...inputs.surfaces.map((s) => s.name),
    ...inputs.featureLines.map((l) => l.name),
  ];
  checks.ledger.run('surface-quality', subjects.length === 0 ? ['mesh'] : subjects);
}

/**
 * Run only the mirror-requiring mesh-stage TS add-ons (`bake`, `surface`) and merge
 * their issues and coverage onto a Rust-computed core `ValidationReport`.
 */
export function applyTsMeshAddonsValidation(
  mesh: EditMesh,
  base: ValidationReport,
  options: ValidateOptions,
): ValidationReport {
  if (options.bake === undefined && options.surface === undefined) return base;
  const ledger = new CoverageLedger();
  const extraIssues: Issue<ValidationCode>[] = [];
  const replaced = new Set<ValidationCode>();

  if (options.bake !== undefined) {
    replaced.add('bake');
    checkBake(mesh, options.bake, extraIssues);
    const outcome = options.bake === true ? undefined : options.bake.outcome;
    ledger.run(
      'bake',
      ['mesh', CAGE_CLIP],
      new Set(outcome === undefined ? ['mesh'] : ['mesh', CAGE_CLIP]),
    );
    if (outcome === undefined) ledger.skip('bake', CAGE_CLIP, 'missing-input');
  }

  if (options.surface !== undefined) {
    replaced.add('surface');
    checkSurface(mesh, options.surface, extraIssues);
    ledger.run('surface', MESH_SUBJECT);
  }

  const baseCoverage: Coverage<ValidationCode> = {
    checked: base.coverage.checked,
    unchecked: base.coverage.unchecked.filter(
      (entry) => !(replaced.has(entry.code) && entry.reason === 'not-requested'),
    ),
  };
  const coverage = mergeCoverage(baseCoverage, ledger.coverage());
  const issues = extraIssues.length > 0 ? [...base.issues, ...extraIssues] : base.issues;
  return {
    ...base,
    coverage,
    pass: coverage.checked.length > 0 && issues.every((issue) => issue.severity !== 'error'),
    issues,
  };
}

/** Run every validation check requested on the session's current mesh and annotations. */
export function runValidationChecks(
  inputs: ValidationInputs,
  options: ValidateOptions,
  precomputedMeshReport?: ValidationReport,
): ValidationReport {
  const mesh = precomputedMeshReport ?? validateMesh(inputs.mesh, inputs.tolerance, options);
  const checks: SessionChecks = { ledger: new CoverageLedger(), issues: [], pass: mesh.pass };
  validateEdgeFlow(inputs, checks, options);
  validateLayouts(inputs, checks, options);
  validateShutLines(inputs, checks, options);
  validateDrawings(inputs, checks, options);
  validateShellClearance(inputs, checks);
  validateSurfaceQuality(inputs, checks, options);
  const coverage = mergeCoverage(mesh.coverage, checks.ledger.coverage());
  return {
    ...mesh,
    coverage,
    pass: checks.pass && coverage.checked.length > 0,
    issues: checks.issues.length ? [...mesh.issues, ...checks.issues] : mesh.issues,
  };
}
