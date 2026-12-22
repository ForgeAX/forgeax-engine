import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { JsonValue, ToolContribution } from '@forgeax/engine-tool-runtime';
import { confineToRoot } from './confine';
import { readPng } from './image-metrics';
import { defineModelingCommand, objSchema, pickDefined } from './report';
import { type CompareOptions, checkCompareOptions, compareImages } from './visual-compare';
import {
  checkReferenceOptions,
  REFERENCE_VIEWS,
  type ReferenceOptions,
  readReference,
} from './visual-reference';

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
    if (typeof path !== 'string' || path === '') {
      return invalid(`${arg} is a project-relative path`, { arg });
    }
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

const compareSchema = objSchema(['reference', 'render'], {
  reference: { ...PNG_PATH, description: 'Reference image (photo, concept art or earlier render)' },
  render: { ...PNG_PATH, description: 'Render image to compare against reference' },
  size: {
    type: 'integer',
    minimum: 64,
    maximum: 512,
    description: 'Aligned grid edge, a multiple of 32 (default 192)',
  },
  out: OUT_ARG,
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

/** Objective visual observation operations; image paths are confined to `projectRoot`. */
export function visualFeedbackTools(projectRoot: string): readonly ToolContribution[] {
  const io = files(projectRoot);
  return [
    command(
      'model.reference',
      'Modeling reference',
      'Reads a reference sheet of orthographic views: splits the panels, keys each subject, scales the views to one object and traces the outlines in view coordinates (forgeax.model.reference/1). Writes <view>.png and reference.json with outlines for Drawing curves.',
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
        if (!read.ok) {
          return invalid(read.error.expected, { ...read.error.detail, reason: read.error.code });
        }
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
      'Aligns a render against a reference image on a bbox-aligned grid and returns objective measurements (masks, silhouette IoU, scale delta, SSIM, CIEDE2000 mean/p95) plus optional comparison sheet and heatmap PNGs (--out) without pass/fail verdicts (forgeax.model.compare/2).',
      compareSchema,
      (args) => {
        const reference = io.image(args.reference, 'reference');
        if (isFailure(reference)) return reference;
        const render = io.image(args.render, 'render');
        if (isFailure(render)) return render;
        const options = pickDefined<CompareOptions>(args, ['size']);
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
  ];
}
