import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { JsonValue, ToolContribution } from '@forgeax/engine-tool-runtime';
import type { Issue } from '../report';
import { confineToRoot } from './confine';
import { type ColorImage, readPng } from './image-metrics';
import {
  defineModelingCommand,
  environmentOf,
  objSchema,
  pickDefined,
  type ToolEnvironment,
} from './report';
import { type CompareOptions, checkCompareOptions, compareImages } from './visual-compare';
import { enclosedHoles, type Foreground, foregroundMask } from './visual-mask';
import { checkFeatures, type Feature, scoreFeatures } from './visual-microscope';
import {
  checkReferenceOptions,
  REFERENCE_VIEWS,
  type ReferenceOptions,
  readReference,
} from './visual-reference';

/** Version tag of the `model.accept` report. */
export const MODEL_ACCEPT_REPORT = 'forgeax.model.accept/1';

/** Design levels in order of increasing detail (design-methodology). */
export const ACCEPT_LEVELS = ['L0', 'L1', 'L2', 'L3', 'L4'] as const;
export type AcceptLevel = (typeof ACCEPT_LEVELS)[number];

export type AcceptCode = 'gate-failed' | 'gate-unmeasured' | 'gate-stale' | 'level-blocked';

/** One part of one level and the gates it must clear (for example `silhouette`, `validate`). */
export interface ContractEntry {
  readonly level: AcceptLevel;
  readonly part: string;
  readonly gates: readonly string[];
}

/** One measured gate: what ran, whether it held, and the build hash it ran against. */
export interface GateResult {
  readonly level: AcceptLevel;
  readonly part: string;
  readonly gate: string;
  readonly pass: boolean;
  readonly build: string;
  /** Where the evidence lives (a report or image path); recorded, never judged. */
  readonly evidence?: string;
}

export type GateStatus = 'pass' | 'fail' | 'unmeasured' | 'stale';
export type LevelStatus = 'pass' | 'fail' | 'unmeasured';

export interface GateRow {
  readonly gate: string;
  readonly status: GateStatus;
  readonly evidence?: string;
}

export interface PartRow {
  readonly part: string;
  readonly pass: boolean;
  readonly gates: readonly GateRow[];
}

export interface LevelRow {
  readonly level: AcceptLevel;
  /** The level's own gates: `fail` when any failed, else `unmeasured` when any is not measured. */
  readonly status: LevelStatus;
  /** The lowest earlier level of the contract that does not pass; absent when none blocks. */
  readonly blockedBy?: AcceptLevel;
  /** Own gates all pass and no earlier level blocks. */
  readonly pass: boolean;
  readonly parts: readonly PartRow[];
}

export interface ModelAcceptReport {
  readonly schema: typeof MODEL_ACCEPT_REPORT;
  readonly environment: ToolEnvironment;
  /** The build hash the results had to match. */
  readonly build: string;
  readonly pass: boolean;
  /** The highest level that passes together with every level below it; absent when L-lowest fails. */
  readonly reached?: AcceptLevel;
  readonly levels: readonly LevelRow[];
  readonly issues: readonly Issue<AcceptCode>[];
}

const key = (level: string, part: string, gate: string): string =>
  `${level}\u0000${part}\u0000${gate}`;

export function checkAccept(
  contract: readonly ContractEntry[],
  results: readonly GateResult[],
  build: unknown,
): string | undefined {
  if (typeof build !== 'string' || build === '') return 'build is a non-empty build hash';
  if (!Array.isArray(contract) || contract.length === 0) return 'contract lists at least one entry';
  const declared = new Set<string>();
  for (const [i, c] of contract.entries()) {
    if (!ACCEPT_LEVELS.includes(c.level)) return `contract[${i}].level is one of L0..L4`;
    if (typeof c.part !== 'string' || c.part === '') return `contract[${i}].part is a name`;
    if (!Array.isArray(c.gates) || c.gates.length === 0)
      return `contract[${i}].gates lists at least one gate`;
    for (const g of c.gates) {
      if (typeof g !== 'string' || g === '') return `contract[${i}].gates holds gate names`;
      const k = key(c.level, c.part, g);
      if (declared.has(k)) return `contract repeats ${c.level}/${c.part}/${g}`;
      declared.add(k);
    }
  }
  const seen = new Set<string>();
  for (const [i, r] of results.entries()) {
    const k = key(r.level, r.part, r.gate);
    if (!declared.has(k))
      return `results[${i}] ${r.level}/${r.part}/${r.gate} is not in the contract`;
    if (seen.has(k)) return `results repeat ${r.level}/${r.part}/${r.gate}`;
    seen.add(k);
    if (typeof r.pass !== 'boolean') return `results[${i}].pass is a boolean`;
    if (typeof r.build !== 'string' || r.build === '') return `results[${i}].build is a build hash`;
    if (r.evidence !== undefined && typeof r.evidence !== 'string')
      return `results[${i}].evidence is a string`;
  }
  return undefined;
}

export function accept(
  contract: readonly ContractEntry[],
  results: readonly GateResult[],
  build: string,
): ModelAcceptReport {
  const measured = new Map<string, GateResult>();
  for (const r of results) measured.set(key(r.level, r.part, r.gate), r);
  const issues: Issue<AcceptCode>[] = [];
  const present = ACCEPT_LEVELS.filter((l) => contract.some((c) => c.level === l));
  const levels: LevelRow[] = [];
  let blocker: AcceptLevel | undefined;
  let reached: AcceptLevel | undefined;
  for (const level of present) {
    const parts: PartRow[] = [];
    let status: LevelStatus = 'pass';
    for (const entry of contract.filter((c) => c.level === level)) {
      const gates: GateRow[] = [];
      for (const gate of entry.gates) {
        const r = measured.get(key(level, entry.part, gate));
        const subject = `${level}/${entry.part}/${gate}`;
        let row: GateRow;
        if (r === undefined) {
          row = { gate, status: 'unmeasured' };
          issues.push({ code: 'gate-unmeasured', severity: 'error', detail: { subject } });
        } else if (r.build !== build) {
          row = {
            gate,
            status: 'stale',
            ...(r.evidence === undefined ? {} : { evidence: r.evidence }),
          };
          issues.push({
            code: 'gate-stale',
            severity: 'error',
            detail: { subject, measuredOn: r.build, build },
          });
        } else {
          row = {
            gate,
            status: r.pass ? 'pass' : 'fail',
            ...(r.evidence === undefined ? {} : { evidence: r.evidence }),
          };
          if (!r.pass) issues.push({ code: 'gate-failed', severity: 'error', detail: { subject } });
        }
        if (row.status === 'fail') status = 'fail';
        else if (row.status !== 'pass' && status === 'pass') status = 'unmeasured';
        gates.push(row);
      }
      parts.push({ part: entry.part, pass: gates.every((g) => g.status === 'pass'), gates });
    }
    const pass = status === 'pass' && blocker === undefined;
    if (status === 'pass' && blocker !== undefined)
      issues.push({
        code: 'level-blocked',
        severity: 'error',
        detail: { subject: level, blockedBy: blocker },
      });
    levels.push({
      level,
      status,
      ...(blocker === undefined ? {} : { blockedBy: blocker }),
      pass,
      parts,
    });
    if (pass) reached = level;
    else blocker ??= level;
  }
  return {
    schema: MODEL_ACCEPT_REPORT,
    environment: environmentOf(),
    build,
    pass: levels.every((l) => l.pass),
    ...(reached === undefined ? {} : { reached }),
    levels,
    issues,
  };
}

/** Version tag of the `model.converge` report. */
export const MODEL_CONVERGE_REPORT = 'forgeax.model.converge/1';

export type ConvergeRule =
  | 'empty'
  | 'hard-gate'
  | 'pending-review'
  | 'success'
  | 'repeated-defect'
  | 'oscillation'
  | 'plateau'
  | 'ceiling'
  | 'improving';

export type ConvergeAction =
  | 'continue-iterating'
  | 'refine-code'
  | 'refine-spec'
  | 'request-input'
  | 'accept';

export type ConvergeCode =
  | 'hard-gate'
  | 'pending-review'
  | 'repeated-defect'
  | 'oscillation'
  | 'plateau'
  | 'ceiling';

export interface ConvergeEntry {
  /** Fidelity of this iteration (the `model.compare` fidelity), in [0, 1]. */
  readonly fidelity: number;
  /** Open defect tags after this iteration (for example the `signal-below-bound` subjects). */
  readonly defectTags: readonly string[];
  /** This iteration's correction lowered the score and was reverted. */
  readonly reverted: boolean;
  /** Hard-gate issue codes of this iteration's compare (non-empty means code must change). */
  readonly hardGateFailures?: readonly string[];
  /** The compare verdict of this iteration; anything but `pass` keeps the review pending. */
  readonly verdict?: string;
}

export interface ConvergeOptions {
  readonly target?: number;
  readonly maxIter?: number;
  readonly minDelta?: number;
}

export interface ModelConvergeReport {
  readonly schema: typeof MODEL_CONVERGE_REPORT;
  readonly environment: ToolEnvironment;
  readonly stop: boolean;
  readonly action: ConvergeAction;
  readonly rule: ConvergeRule;
  readonly reason: string;
  readonly iterations: number;
  readonly fidelity?: number;
  /** The best iteration index (0-based) by fidelity among those not reverted; absent when empty. */
  readonly best?: number;
  readonly issues: readonly Issue<ConvergeCode>[];
  readonly thresholds: {
    readonly target: number;
    readonly maxIter: number;
    readonly minDelta: number;
  };
}

export function checkConverge(
  history: readonly ConvergeEntry[],
  options: ConvergeOptions,
): string | undefined {
  const { target, maxIter, minDelta } = options;
  if (target !== undefined && !(target >= 0 && target <= 1)) return 'target is in [0, 1]';
  if (maxIter !== undefined && !(Number.isInteger(maxIter) && maxIter > 0))
    return 'maxIter is a positive integer';
  if (minDelta !== undefined && !(Number.isFinite(minDelta) && minDelta >= 0))
    return 'minDelta is finite and non-negative';
  for (const [i, e] of history.entries()) {
    if (!(Number.isFinite(e.fidelity) && e.fidelity >= 0 && e.fidelity <= 1))
      return `history[${i}].fidelity is a finite number in [0, 1]`;
    if (!Array.isArray(e.defectTags) || e.defectTags.some((t) => typeof t !== 'string'))
      return `history[${i}].defectTags is a list of strings`;
    if (typeof e.reverted !== 'boolean') return `history[${i}].reverted is a boolean`;
    if (
      e.hardGateFailures !== undefined &&
      (!Array.isArray(e.hardGateFailures) || e.hardGateFailures.some((t) => typeof t !== 'string'))
    )
      return `history[${i}].hardGateFailures is a list of strings`;
    if (e.verdict !== undefined && typeof e.verdict !== 'string')
      return `history[${i}].verdict is a string`;
  }
  return undefined;
}

export function converge(
  history: readonly ConvergeEntry[],
  options: ConvergeOptions = {},
): ModelConvergeReport {
  const target = options.target ?? 0.85;
  const maxIter = options.maxIter ?? 6;
  const minDelta = options.minDelta ?? 0.02;
  const thresholds = { target, maxIter, minDelta };
  const done = (
    stop: boolean,
    action: ConvergeAction,
    rule: ConvergeRule,
    reason: string,
    issue?: Issue<ConvergeCode>,
  ): ModelConvergeReport => {
    let best: number | undefined;
    for (const [i, e] of history.entries())
      if (
        !e.reverted &&
        (best === undefined || e.fidelity > (history[best] as ConvergeEntry).fidelity)
      )
        best = i;
    const last = history[history.length - 1];
    return {
      schema: MODEL_CONVERGE_REPORT,
      environment: environmentOf(),
      stop,
      action,
      rule,
      reason,
      iterations: history.length,
      ...(last === undefined ? {} : { fidelity: last.fidelity }),
      ...(best === undefined ? {} : { best }),
      issues: issue === undefined ? [] : [issue],
      thresholds,
    };
  };
  const last = history[history.length - 1];
  const prev = history[history.length - 2];
  if (last === undefined) return done(false, 'continue-iterating', 'empty', 'no iterations yet');
  const hard = last.hardGateFailures ?? [];
  if (hard.length > 0)
    return done(true, 'refine-code', 'hard-gate', `hard gate failure: ${hard[0]}`, {
      code: 'hard-gate',
      severity: 'error',
      detail: { subject: hard[0] as string, failures: [...hard] },
    });
  if (last.verdict !== undefined && last.verdict !== 'pass')
    return done(true, 'request-input', 'pending-review', `review pending: ${last.verdict}`, {
      code: 'pending-review',
      severity: 'error',
      detail: { subject: last.verdict },
    });
  if (last.fidelity >= target && last.defectTags.length === 0)
    return done(true, 'accept', 'success', 'fidelity target met, no open defects');
  if (prev !== undefined) {
    const shared = last.defectTags.filter((t) => prev.defectTags.includes(t)).sort();
    if (shared.length > 0)
      return done(
        true,
        'refine-spec',
        'repeated-defect',
        `same defect survived 2 consecutive fixes: ${shared[0]}`,
        {
          code: 'repeated-defect',
          severity: 'error',
          detail: { subject: shared[0] as string, tags: shared },
        },
      );
  }
  let reverts = 0;
  for (let i = history.length - 1; i >= 0 && (history[i] as ConvergeEntry).reverted; i--) reverts++;
  if (reverts >= 2)
    return done(
      true,
      'refine-spec',
      'oscillation',
      'oscillating: two trailing reverted iterations',
      {
        code: 'oscillation',
        severity: 'error',
        detail: { subject: 'reverted', trailingReverts: reverts },
      },
    );
  if (prev !== undefined && last.fidelity - prev.fidelity < minDelta && last.fidelity < target)
    return done(true, 'request-input', 'plateau', 'progress plateaued below target', {
      code: 'plateau',
      severity: 'error',
      detail: { subject: 'fidelity', delta: last.fidelity - prev.fidelity, minDelta },
    });
  if (history.length >= maxIter)
    return done(true, 'request-input', 'ceiling', 'hit the iteration ceiling', {
      code: 'ceiling',
      severity: 'error',
      detail: { subject: 'iterations', iterations: history.length, maxIter },
    });
  return done(false, 'continue-iterating', 'improving', 'still improving toward target');
}

/** Version tag of the `model.turntable` report. */
export const MODEL_TURNTABLE_REPORT = 'forgeax.model.turntable/1';

export type TurntableCode =
  | 'mask-unreliable'
  | 'azimuth-missing'
  | 'silhouette-collapse'
  | 'through-hole';

export interface TurntableCapture {
  /** Camera azimuth in degrees; any real, wrapped into [0, 360). */
  readonly azimuth: number;
  readonly image: ColorImage;
  readonly alpha?: Uint8Array;
}

export interface TurntableOptions {
  /** Azimuths that must be present (default 0, 90, 180, 270). */
  readonly required?: readonly number[];
  /** How far a capture may sit from a required azimuth (default 5 degrees). */
  readonly tolerance?: number;
  /** Smallest silhouette area against the frontal view (default 0.15). */
  readonly minAreaRatio?: number;
  /** The subject legitimately has through-holes (a ring, a handle): holes are reported, not failed. */
  readonly allowHoles?: boolean;
}

export const DEFAULT_REQUIRED: readonly number[] = [0, 90, 180, 270];

/** A hole must exceed both bounds to count (noise from anti-aliasing and segmentation). */
export const HOLE_MIN_PIXELS = 4;
export const HOLE_MIN_SHARE = 0.01;

export interface ViewFacts {
  readonly azimuth: number;
  readonly area?: number;
  readonly areaRatio?: number;
  readonly holes?: number;
  readonly holeComponents?: number;
  readonly mask: Pick<Foreground, 'source' | 'coverage' | 'reliable' | 'reason'>;
}

export interface ModelTurntableReport {
  readonly schema: typeof MODEL_TURNTABLE_REPORT;
  readonly environment: ToolEnvironment;
  readonly pass: boolean;
  readonly issues: readonly Issue<TurntableCode>[];
  readonly views: readonly ViewFacts[];
  readonly required: readonly number[];
  readonly thresholds: {
    readonly tolerance: number;
    readonly minAreaRatio: number;
    readonly allowHoles: boolean;
  };
}

const wrap = (deg: number) => ((deg % 360) + 360) % 360;
const angular = (a: number, b: number) => {
  const d = Math.abs(wrap(a) - wrap(b));
  return Math.min(d, 360 - d);
};

export function checkTurntableOptions(
  captures: readonly TurntableCapture[],
  options: TurntableOptions,
): string | undefined {
  if (captures.length === 0) return 'captures lists at least one azimuth capture';
  for (const c of captures)
    if (!Number.isFinite(c.azimuth)) return 'every capture has a finite azimuth in degrees';
  const { tolerance, minAreaRatio, required } = options;
  if (tolerance !== undefined && !(tolerance >= 0 && tolerance < 45))
    return 'tolerance is in [0, 45)';
  if (minAreaRatio !== undefined && !(minAreaRatio > 0 && minAreaRatio < 1))
    return 'minAreaRatio is in (0, 1)';
  if (required?.some((r) => !Number.isFinite(r))) return 'required azimuths are finite degrees';
  return undefined;
}

export function evaluateTurntable(
  captures: readonly TurntableCapture[],
  options: TurntableOptions = {},
): ModelTurntableReport {
  const required = (options.required ?? DEFAULT_REQUIRED).map(wrap);
  const tolerance = options.tolerance ?? 5;
  const minAreaRatio = options.minAreaRatio ?? 0.15;
  const allowHoles = options.allowHoles ?? false;
  const issues: Issue<TurntableCode>[] = [];
  const ordered = [...captures].sort((p, q) => wrap(p.azimuth) - wrap(q.azimuth));
  const facts: ViewFacts[] = [];
  const raw = ordered.map((c) => ({ c, fg: foregroundMask(c.image, c.alpha) }));
  const front = raw.reduce((p, q) => (angular(q.c.azimuth, 0) < angular(p.c.azimuth, 0) ? q : p));
  const frontArea = front.fg.reliable
    ? front.fg.coverage * front.c.image.width * front.c.image.height
    : undefined;
  for (const { c, fg } of raw) {
    const azimuth = wrap(c.azimuth);
    const mask = {
      source: fg.source,
      coverage: fg.coverage,
      reliable: fg.reliable,
      ...(fg.reason === undefined ? {} : { reason: fg.reason }),
    };
    if (!fg.reliable) {
      issues.push({
        code: 'mask-unreliable',
        severity: 'error',
        detail: { subject: `azimuth ${azimuth}`, reason: fg.reason ?? null, coverage: fg.coverage },
      });
      facts.push({ azimuth, mask });
      continue;
    }
    const area = fg.coverage * c.image.width * c.image.height;
    const areaRatio = frontArea === undefined ? undefined : area / frontArea;
    const { holes, components } = enclosedHoles(fg.mask, c.image.width, c.image.height);
    facts.push({
      azimuth,
      area,
      ...(areaRatio === undefined ? {} : { areaRatio }),
      holes,
      holeComponents: components,
      mask,
    });
    if (areaRatio !== undefined && areaRatio < minAreaRatio)
      issues.push({
        code: 'silhouette-collapse',
        severity: 'error',
        detail: { subject: `azimuth ${azimuth}`, areaRatio, minAreaRatio },
      });
    if (holes > HOLE_MIN_PIXELS && holes > HOLE_MIN_SHARE * area)
      issues.push({
        code: 'through-hole',
        severity: allowHoles ? 'info' : 'error',
        detail: {
          subject: `azimuth ${azimuth}`,
          holePixels: holes,
          components,
          silhouettePixels: area,
        },
      });
  }
  for (const r of required) {
    const near = ordered.filter((c) => angular(c.azimuth, r) <= tolerance);
    if (near.length === 0)
      issues.push({
        code: 'azimuth-missing',
        severity: 'error',
        detail: {
          subject: `azimuth ${r}`,
          nearest:
            ordered.map((c) => wrap(c.azimuth)).sort((p, q) => angular(p, r) - angular(q, r))[0] ??
            null,
          tolerance,
        },
      });
  }
  return {
    schema: MODEL_TURNTABLE_REPORT,
    environment: environmentOf(),
    pass: issues.every((i) => i.severity !== 'error'),
    issues,
    views: facts,
    required,
    thresholds: { tolerance, minAreaRatio, allowHoles },
  };
}

type Failure = { readonly ok: false; readonly error: Record<string, JsonValue> };

function invalid(expected: string, detail: Record<string, JsonValue>): never {
  return {
    ok: false,
    error: {
      code: 'tool-invalid-args',
      expected,
      hint: 'see the operation args schema',
      detail,
    },
  } as Failure as never;
}

const isFailure = (value: unknown): value is Failure =>
  typeof value === 'object' && value !== null && (value as { ok?: unknown }).ok === false;

/** Project-confined image reading and artifact writing shared by the image operations. */
function files(projectRoot: string) {
  const resolve = (path: unknown, arg: string): string | Failure => {
    if (typeof path !== 'string' || path === '')
      return invalid(`${arg} is a project-relative path`, { arg });
    const absolute = confineToRoot(projectRoot, path);
    return absolute ?? invalid(`${arg} stays inside the project root`, { arg, path });
  };
  const image = (path: unknown, arg: string) => {
    const absolute = resolve(path, arg);
    if (isFailure(absolute)) return absolute;
    try {
      return readPng(readFileSync(absolute));
    } catch (cause) {
      return invalid(`${arg} is a readable PNG`, {
        arg,
        path: path as string,
        cause: cause instanceof Error ? cause.message : String(cause),
      });
    }
  };
  const write = (out: unknown, items: readonly (readonly [string, Uint8Array])[]) => {
    const dir = resolve(out, 'out');
    if (isFailure(dir)) return dir;
    mkdirSync(dir, { recursive: true });
    return items.map(([name, bytes]) => {
      const file = join(dir, name);
      writeFileSync(file, bytes);
      return relative(projectRoot, file);
    });
  };
  return { resolve, image, write };
}

const OUT_ARG = {
  type: 'string',
  description: 'Project-relative directory the artifact PNGs are written to',
} as const;

const PNG_PATH = { type: 'string', description: 'Project-relative PNG path' } as const;

function command(
  id: string,
  title: string,
  summary: string,
  argsSchema: object,
  run: (args: Record<string, unknown>) => unknown,
): ToolContribution {
  return defineModelingCommand(
    { id, title, summary, argsSchema, errors: ['tool-invalid-args'] },
    (args) => {
      const result = run(args);
      return isFailure(result) ? result : { ok: true, value: result };
    },
  );
}

const unitNum = (description: string) => ({
  type: 'number',
  exclusiveMinimum: 0,
  maximum: 1,
  description,
});

const compareSchema = objSchema(['reference', 'render'], {
  reference: { ...PNG_PATH, description: 'Reference image (photo, concept art or earlier render)' },
  render: { ...PNG_PATH, description: 'The render to hold to the reference (model.render output)' },
  size: {
    type: 'integer',
    minimum: 64,
    maximum: 512,
    description: 'Aligned grid edge, a multiple of 32 (default 192)',
  },
  target: unitNum('Weighted fidelity the render must reach (default 0.7)'),
  minIoU: unitNum('Silhouette IoU the render must reach (default 0.85)'),
  maxScaleDelta: unitNum('Largest relative difference of the subject frame share (default 0.08)'),
  band: {
    type: 'array',
    items: { type: 'number' },
    minItems: 2,
    maxItems: 2,
    description: 'Fractional [top, bottom] height band of the subject for the interior difference',
  },
  out: OUT_ARG,
});

const featureSchema = objSchema(['id', 'tier', 'roi'], {
  id: { type: 'string' },
  tier: { type: 'string', enum: ['critical', 'important', 'detail'] },
  roi: {
    type: 'array',
    items: { type: 'number' },
    minItems: 4,
    maxItems: 4,
    description: '[x0, y0, x1, y1] as fractions of the subject bbox',
  },
  minimumScore: { type: 'number', exclusiveMinimum: 0, maximum: 1 },
  concave: { type: 'boolean', description: 'Cavity or recess: the color term is skipped' },
  mask: {
    ...PNG_PATH,
    description: 'Visible-footprint mask PNG (white = compare), same size as the reference',
  },
});

const microscopeSchema = objSchema(['reference', 'render', 'features'], {
  reference: PNG_PATH,
  render: PNG_PATH,
  size: {
    type: 'integer',
    minimum: 64,
    maximum: 1024,
    description: 'Aligned grid edge (default 256)',
  },
  maxShift: {
    type: 'integer',
    minimum: 0,
    maximum: 32,
    description: 'Largest per-feature registration shift in grid pixels (default 8; 0 disables it)',
  },
  features: { type: 'array', minItems: 1, items: featureSchema },
});

const turntableSchema = objSchema(['captures'], {
  captures: {
    type: 'array',
    minItems: 1,
    items: objSchema(['azimuth', 'path'], { azimuth: { type: 'number' }, path: PNG_PATH }),
  },
  required: {
    type: 'array',
    items: { type: 'number' },
    description: 'Azimuths that must be present (default 0, 90, 180, 270)',
  },
  tolerance: {
    type: 'number',
    minimum: 0,
    exclusiveMaximum: 45,
    description: 'Degrees a capture may sit from a required azimuth (default 5)',
  },
  minAreaRatio: {
    type: 'number',
    exclusiveMinimum: 0,
    exclusiveMaximum: 1,
    description: 'Smallest silhouette area against the frontal view (default 0.15)',
  },
  allowHoles: { type: 'boolean', description: 'The subject legitimately has through-holes' },
});

const convergeSchema = objSchema(['history'], {
  history: {
    type: 'array',
    items: objSchema(['fidelity', 'defectTags', 'reverted'], {
      fidelity: { type: 'number', minimum: 0, maximum: 1 },
      defectTags: { type: 'array', items: { type: 'string' } },
      reverted: { type: 'boolean' },
      hardGateFailures: { type: 'array', items: { type: 'string' } },
      verdict: {
        type: 'string',
        description:
          'model.compare verdict of the iteration; anything but pass keeps the review pending',
      },
    }),
  },
  target: {
    type: 'number',
    minimum: 0,
    maximum: 1,
    description: 'Fidelity that ends the loop (default 0.85)',
  },
  maxIter: { type: 'integer', minimum: 1, description: 'Iteration ceiling (default 6)' },
  minDelta: {
    type: 'number',
    minimum: 0,
    description: 'Smallest fidelity gain that is not a plateau (default 0.02)',
  },
});

const LEVEL_ARG = { type: 'string', enum: ['L0', 'L1', 'L2', 'L3', 'L4'] } as const;

const acceptSchema = objSchema(['build', 'contract', 'results'], {
  build: {
    type: 'string',
    description:
      'Hash of the build every result must have been measured on (the git revision or a digest of source and parameters); a result on another build is stale',
  },
  contract: {
    type: 'array',
    description: 'Per level and part, the gates it must clear before the level passes',
    items: objSchema(['level', 'part', 'gates'], {
      level: LEVEL_ARG,
      part: { type: 'string' },
      gates: { type: 'array', items: { type: 'string' } },
    }),
  },
  results: {
    type: 'array',
    description: 'Measured gates: the verdict of a validate, compare, microscope or turntable run',
    items: objSchema(['level', 'part', 'gate', 'pass', 'build'], {
      level: LEVEL_ARG,
      part: { type: 'string' },
      gate: { type: 'string' },
      pass: { type: 'boolean' },
      build: { type: 'string' },
      evidence: { type: 'string', description: 'Path of the report or image behind the verdict' },
    }),
  },
});

const referenceSchema = objSchema(['sheet', 'out'], {
  sheet: { ...PNG_PATH, description: 'Reference sheet PNG holding the views side by side' },
  out: {
    type: 'string',
    description:
      'Project-relative directory for <view>.png (keyed, cropped to the subject) and reference.json (the full report with outlines)',
  },
  views: {
    type: 'array',
    items: { enum: [...REFERENCE_VIEWS] },
    minItems: 1,
    uniqueItems: true,
    description: 'The views in the sheet, left to right (default front, right, top)',
  },
  height: {
    type: 'number',
    exclusiveMinimum: 0,
    description:
      'Subject height (Y extent) in meters; default 1, so lengths are shares of the height',
  },
  tolerance: {
    type: 'number',
    exclusiveMinimum: 0,
    description: 'Outline fit tolerance in sheet pixels (default 1.5)',
  },
  threshold: {
    type: 'number',
    exclusiveMinimum: 0,
    description:
      'RGB distance from the background (channels 0 to 1) above which a pixel is subject; default max(0.06, 3 x the border spread). Raise it to key out a soft ground shadow',
  },
  minPart: {
    type: 'number',
    minimum: 0,
    exclusiveMaximum: 1,
    description:
      "Parts under this share of a panel's largest part are dropped as labels or specks (default 0.002)",
  },
  header: {
    type: 'number',
    minimum: 0,
    exclusiveMaximum: 1,
    description:
      'Parts wholly inside this top share of a panel are dropped as its caption (default 0.1)',
  },
  panels: {
    type: 'array',
    items: { type: 'array', items: { type: 'integer', minimum: 0 }, minItems: 4, maxItems: 4 },
    description:
      'Explicit panel boxes [x0, y0, x1, y1] in sheet pixels, one per view, instead of the gutter search',
  },
});

/** The visual feedback operations; image paths are confined to `projectRoot`. */
export function visualFeedbackTools(projectRoot: string): readonly ToolContribution[] {
  const io = files(projectRoot);
  return [
    command(
      'model.reference',
      'Modeling reference',
      'Reads a reference sheet of orthographic views: splits the panels, keys each subject, scales the views to one object and traces the outlines in view coordinates (forgeax.model.reference/1). Writes <view>.png for model.compare and reference.json with outlines for Drawing curves; the result lists sizes, per-axis disagreements between views and dropped parts.',
      referenceSchema,
      (args) => {
        const sheet = io.image(args.sheet, 'sheet');
        if (isFailure(sheet)) return sheet;
        const options = pickDefined<ReferenceOptions>(args, [
          'views',
          'height',
          'tolerance',
          'threshold',
          'minPart',
          'header',
          'panels',
        ]);
        const bad = checkReferenceOptions(options);
        if (bad !== undefined) return invalid(bad, {});
        const read = readReference(sheet.image, options);
        if (!read.ok)
          return invalid(read.error.expected, { ...read.error.detail, reason: read.error.code });
        const { report, images } = read.value;
        const written = io.write(args.out, [
          ...images.map(([view, png]) => [`${view}.png`, png] as const),
          ['reference.json', new TextEncoder().encode(JSON.stringify(report))],
        ]);
        if (isFailure(written)) return written;
        return {
          ...report,
          views: report.views.map(({ outlines, ...view }) => ({
            ...view,
            outlines: outlines.length,
            points: outlines.reduce((n, o) => n + o.points.length, 0),
          })),
          artifacts: written,
        };
      },
    ),
    command(
      'model.compare',
      'Modeling compare',
      'Holds a render to a reference image on a bbox-aligned grid: hard gates, nine weighted signals, hue zones and a verdict (forgeax.model.compare/1); --out writes the comparison sheet and heatmap.',
      compareSchema,
      (args) => {
        const reference = io.image(args.reference, 'reference');
        if (isFailure(reference)) return reference;
        const render = io.image(args.render, 'render');
        if (isFailure(render)) return render;
        const options = pickDefined<CompareOptions>(args, [
          'size',
          'target',
          'minIoU',
          'maxScaleDelta',
          'band',
        ]);
        const bad = checkCompareOptions(options);
        if (bad !== undefined) return invalid(bad, {});
        const { report, sheet, heatmap } = compareImages(reference, render, options);
        if (args.out === undefined || sheet.length === 0) return report;
        const written = io.write(args.out, [
          ['compare-sheet.png', sheet],
          ['compare-delta-e.png', heatmap],
        ]);
        return isFailure(written) ? written : { ...report, artifacts: written };
      },
    ),
    command(
      'model.microscope',
      'Modeling microscope',
      'Scores declared feature regions of a render against the reference by the worst patch; every critical feature must meet its minimum (forgeax.model.microscope/1).',
      microscopeSchema,
      (args) => {
        const reference = io.image(args.reference, 'reference');
        if (isFailure(reference)) return reference;
        const render = io.image(args.render, 'render');
        if (isFailure(render)) return render;
        const features: Feature[] = [];
        for (const raw of args.features as Record<string, unknown>[]) {
          const { mask: maskPath, ...rest } = raw;
          let mask: Uint8Array | undefined;
          if (maskPath !== undefined) {
            const decoded = io.image(maskPath, `features[${String(raw.id)}].mask`);
            if (isFailure(decoded)) return decoded;
            if (
              decoded.image.width !== reference.image.width ||
              decoded.image.height !== reference.image.height
            )
              return invalid('a feature mask has the size of the reference', {
                feature: String(raw.id),
              });
            mask = new Uint8Array(decoded.image.width * decoded.image.height);
            for (let i = 0; i < mask.length; i++)
              mask[i] = (decoded.image.rgb[i * 3] as number) > 0.5 ? 1 : 0;
          }
          features.push({
            ...(rest as unknown as Feature),
            ...(mask === undefined ? {} : { mask }),
          });
        }
        const bad = checkFeatures(features);
        if (bad !== undefined) return invalid(bad, {});
        return scoreFeatures(reference, render, features, {
          ...(args.size === undefined ? {} : { size: args.size as number }),
          ...(args.maxShift === undefined ? {} : { maxShift: args.maxShift as number }),
        });
      },
    ),
    command(
      'model.turntable',
      'Modeling turntable',
      'Checks an orbit of model.render captures for missing azimuths, silhouette collapse and unwanted through-holes (forgeax.model.turntable/1).',
      turntableSchema,
      (args) => {
        const captures: TurntableCapture[] = [];
        for (const raw of args.captures as { azimuth: number; path: string }[]) {
          const decoded = io.image(raw.path, `captures[${raw.azimuth}]`);
          if (isFailure(decoded)) return decoded;
          captures.push({ azimuth: raw.azimuth, ...decoded });
        }
        const options = pickDefined(args, ['required', 'tolerance', 'minAreaRatio', 'allowHoles']);
        const bad = checkTurntableOptions(captures, options);
        if (bad !== undefined) return invalid(bad, {});
        return evaluateTurntable(captures, options);
      },
    ),
    command(
      'model.converge',
      'Modeling converge',
      'Decides from a correction loop score history whether to continue or stop, and which action follows (forgeax.model.converge/1).',
      convergeSchema,
      (args) => {
        const history = args.history as ConvergeEntry[];
        const options = pickDefined(args, ['target', 'maxIter', 'minDelta']);
        const bad = checkConverge(history, options);
        if (bad !== undefined) return invalid(bad, {});
        return converge(history, options);
      },
    ),
    command(
      'model.accept',
      'Modeling accept',
      'Folds the gate results of a build into one pass table by level and part; unmeasured and stale gates are not passes (forgeax.model.accept/1).',
      acceptSchema,
      (args) => {
        const contract = args.contract as ContractEntry[];
        const results = args.results as GateResult[];
        const bad = checkAccept(contract, results, args.build);
        if (bad !== undefined) return invalid(bad, {});
        return accept(contract, results, args.build as string);
      },
    ),
  ];
}
