import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type RustSweepDrawingErrorPayload,
  rustDrawingEvenOddHatch,
} from '@forgeax/modeling-kernel/poly';
import { maxOf, minOf, replaceAll } from '../arrays';
import { mergeFlags } from '../crease';
import type { Segment2 } from '../drawing';
import {
  invalidArgument,
  type ModelingError,
  type ModelingErrorCode,
  modelingError,
  modelingFailure,
} from '../errors';
import { add, faceArea, faceCentroid, length, normalize, scale, sub, type Tuple3 } from '../geom';
import { EditMesh, NONE } from '../mesh';
import { kernelErrorToModelingError } from '../mesh-store-rust';

function drawingKernelError(error: RustSweepDrawingErrorPayload): ModelingError {
  return modelingError(
    error.code as ModelingErrorCode,
    error.expected,
    error.detail,
    error.hint ?? undefined,
  );
}

/** Hatch lines (`spacing` apart, at `angle` degrees) clipped to the even-odd interior. */
export function evenOddHatch(
  segments: readonly Segment2[],
  spacing: number,
  angle: number,
): Result<Segment2[], ModelingError> {
  const hatched = rustDrawingEvenOddHatch(segments, spacing, angle);
  if (!hatched.ok) return err(kernelErrorToModelingError(hatched.error));
  if (!hatched.value.ok) return err(drawingKernelError(hatched.value.error));
  return ok(hatched.value.value);
}

/** Default section hatch spacing from segment bounds (extent / 40). */
export function hatchSpacing(segments: readonly Segment2[]): number {
  if (segments.length === 0) return 0.01;
  const xs = segments.flatMap(([a, b]) => [a[0], b[0]]);
  const ys = segments.flatMap(([a, b]) => [a[1], b[1]]);
  const extent = Math.max(maxOf(xs) - minOf(xs), maxOf(ys) - minOf(ys));
  return extent > 0 ? extent / 40 : 0.01;
}

/** How faces group into explode parts. `island`: connected through shared edges. */
export type ExplodeGrouping = 'tag' | 'label' | 'material' | 'island';

export interface ExplodeOptions {
  readonly by: ExplodeGrouping;
  readonly distance: number;
  readonly directions?: Readonly<Record<string, readonly [number, number, number]>>;
  readonly order?: readonly (readonly string[])[];
}

export interface ExplodedPart {
  readonly name: string;
  readonly faces: number;
  readonly centroid: Tuple3;
  readonly offset: Tuple3;
  readonly authored: boolean;
  readonly order: number;
}

function partNames(mesh: EditMesh, by: ExplodeGrouping): Map<number, string> {
  const names = new Map<number, string>();
  if (by === 'island') {
    for (const start of mesh.faces()) {
      if (names.has(start)) continue;
      const name = `island-${names.size === 0 ? 0 : new Set(names.values()).size}`;
      const stack = [start];
      names.set(start, name);
      while (stack.length > 0) {
        const f = stack.pop() as number;
        for (const h of mesh.faceHalves(f)) {
          const g = mesh.hFace[h ^ 1] as number;
          if (g !== NONE && !names.has(g)) {
            names.set(g, name);
            stack.push(g);
          }
        }
      }
    }
    return names;
  }
  for (const f of mesh.faces()) {
    let name = '';
    if (by === 'label') name = mesh.labelNames[mesh.fLabel[f] as number] ?? '';
    else if (by === 'material') name = mesh.materialNames[mesh.fMaterial[f] as number] ?? '';
    else name = mesh.tagNames.find((_, t) => mesh.hasTag(f, t)) ?? '';
    names.set(f, name === '' ? `(no ${by})` : name);
  }
  return names;
}

function explodeSteps(
  order: unknown,
  groups: ReadonlyMap<string, unknown>,
): Result<ReadonlyMap<string, number>, ModelingError> {
  const steps = new Map<string, number>();
  if (order === undefined) return ok(steps);
  if (!Array.isArray(order) || order.some((step) => !Array.isArray(step))) {
    return invalidArgument('explode.order is a list of steps, each a list of part names', {});
  }
  for (const [k, step] of (order as readonly (readonly unknown[])[]).entries()) {
    for (const name of step) {
      if (typeof name !== 'string') {
        return invalidArgument('explode.order names parts by string', { step: k + 1 });
      }
      if (!groups.has(name)) {
        return modelingFailure('model-selection-empty', `explode order '${name}' names a part`, {
          parts: [...groups.keys()],
        });
      }
      if (steps.has(name)) {
        return invalidArgument(`explode order lists part '${name}' in two steps`, {
          name,
          steps: [steps.get(name), k + 1],
        });
      }
      steps.set(name, k + 1);
    }
  }
  return ok(steps);
}

function validateDirections(
  options: ExplodeOptions,
  groups: ReadonlyMap<string, number[]>,
): Result<void, ModelingError> {
  for (const [name, direction] of Object.entries(options.directions ?? {})) {
    if (!groups.has(name)) {
      return modelingFailure('model-selection-empty', `explode direction '${name}' names a part`, {
        parts: [...groups.keys()],
      });
    }
    if (!direction.every(Number.isFinite) || length(direction as Tuple3) === 0) {
      return invalidArgument('explode directions are finite and non-zero', { name });
    }
  }
  return ok(undefined);
}

export function explodeMesh(
  mesh: EditMesh,
  options: ExplodeOptions,
): Result<{ readonly mesh: EditMesh; readonly parts: readonly ExplodedPart[] }, ModelingError> {
  if (!['tag', 'label', 'material', 'island'].includes(options.by)) {
    return invalidArgument("explode.by is 'tag', 'label', 'material' or 'island'", {
      by: options.by,
    });
  }
  if (!Number.isFinite(options.distance) || options.distance < 0) {
    return invalidArgument('explode.distance is a finite length >= 0', {
      distance: options.distance,
    });
  }
  const names = partNames(mesh, options.by);
  const groups = new Map<string, number[]>();
  for (const [f, name] of names) groups.set(name, [...(groups.get(name) ?? []), f]);
  const weighted = (faces: readonly number[]): Tuple3 => {
    let total = 0;
    let sum: Tuple3 = [0, 0, 0];
    for (const f of faces) {
      const area = faceArea(mesh, f);
      total += area;
      sum = add(sum, scale(faceCentroid(mesh, f), area));
    }
    if (faces.length === 0) return [0, 0, 0];
    return total === 0 ? faceCentroid(mesh, faces[0] as number) : scale(sum, 1 / total);
  };
  const center = weighted(mesh.faces());
  const directions = validateDirections(options, groups);
  if (!directions.ok) return directions;
  const steps = explodeSteps(options.order, groups);
  if (!steps.ok) return steps;
  const out = new EditMesh();
  for (const name of mesh.tagNames) out.tagIndex(name, true);
  replaceAll(out.labelNames, mesh.labelNames);
  replaceAll(out.roleNames, mesh.roleNames);
  replaceAll(out.materialNames, mesh.materialNames);
  const parts: ExplodedPart[] = [];
  for (const [name, faces] of [...groups].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const centroid = weighted(faces);
    const authored = options.directions?.[name];
    const away = sub(centroid, center);
    const direction =
      authored !== undefined
        ? normalize(authored as Tuple3)
        : length(away) > 1e-9
          ? normalize(away)
          : ([0, 1, 0] as Tuple3);
    const step = options.order === undefined ? 1 : (steps.value.get(name) ?? 0);
    const offset = scale(direction, options.distance * step);
    const map = new Map<number, number>();
    for (const f of faces) {
      const loop = mesh.faceVertices(f).map((v) => {
        let mapped = map.get(v);
        if (mapped === undefined) {
          mapped = out.addVertex(...add(mesh.position(v), offset));
          map.set(v, mapped);
        }
        return mapped;
      });
      const added = out.addFace(loop, mesh.fMaterial[f] as number);
      if (!added.ok) return added;
      mesh.copyFaceAttributesTo(f, out, added.value);
      const halves = mesh.faceHalves(f);
      const copied = out.faceHalves(added.value);
      for (const [i, h] of halves.entries()) {
        const target = copied[i] as number;
        for (const channel of mesh.channels.keys()) {
          const value = mesh.corner(channel, h);
          if (value !== undefined) out.setCorner(channel, target, value);
        }
        out.eFlags[target >> 1] = mergeFlags(
          out.eFlags[target >> 1] as number,
          mesh.eFlags[h >> 1] as number,
        );
      }
    }
    parts.push({
      name,
      faces: faces.length,
      centroid,
      offset,
      authored: authored !== undefined,
      order: options.order === undefined ? 0 : step,
    });
  }
  return ok({ mesh: out, parts });
}
