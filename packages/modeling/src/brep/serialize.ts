import type { Result } from '@forgeax/engine-types';
import { rustBrepDeserializeJson, rustBrepSerializeJson } from '@forgeax/modeling-kernel';
import type { ModelingError } from '../errors';
import { unwrapBrepDomain, unwrapBrepShape } from './ops';
import { brepFail, type Shape } from './types';

/** Document tag; a reader refuses any other `format` and any `version` it does not know. */
export const BREP_JSON_FORMAT = 'forgeax-brep';
export const BREP_JSON_VERSION = 1;

const SURFACE_KINDS = ['plane', 'cylinder', 'sphere', 'cone', 'torus', 'nurbs'] as const;
const CURVE_KINDS = ['line', 'circle', 'ellipse', 'nurbs'] as const;
const PCURVE_KINDS = ['line', 'circle', 'nurbs'] as const;

function schemaError(
  reason: string,
  path: string,
  extra?: Readonly<Record<string, unknown>>,
): Result<never, ModelingError> {
  return brepFail('brep-bad-argument', 'a forgeax-brep document this version can read', {
    reason,
    path,
    ...extra,
  });
}

function checkKindList(
  items: unknown,
  path: string,
  name: string,
  known: readonly string[],
  extract: (item: unknown) => unknown,
): Result<never, ModelingError> | undefined {
  if (!Array.isArray(items)) return schemaError('not-an-array', path);
  for (let i = 0; i < items.length; i++) {
    const raw = extract(items[i]);
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return schemaError('not-an-object', `${path}[${i}]`);
    }
    const kind = (raw as Record<string, unknown>).kind;
    if (typeof kind !== 'string' || !known.includes(kind)) {
      return schemaError(`unknown-${name}-kind`, `${path}[${i}].kind`, {
        kind: typeof kind === 'string' ? kind : typeof kind,
        known: [...known],
      });
    }
  }
  return undefined;
}

function precheckSerializeInput(value: unknown): Result<never, ModelingError> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return schemaError('not-an-object', '$');
  }
  const src = value as Record<string, unknown>;
  const sErr = checkKindList(src.surfaces, '$.surfaces', 'surface', SURFACE_KINDS, (x) => x);
  if (sErr !== undefined) return sErr;
  const cErr = checkKindList(src.curves, '$.curves', 'curve', CURVE_KINDS, (x) => x);
  if (cErr !== undefined) return cErr;
  return checkKindList(
    src.coedges,
    '$.coedges',
    'pcurve',
    PCURVE_KINDS,
    (x) => (x as { pcurve?: unknown } | null)?.pcurve,
  );
}

/**
 * The exact JSON text of a Shape: finite doubles print in the shortest form that parses back to the
 * same bits (and `-0` is kept), keys follow one fixed order, so equal Shapes give equal text and
 * a digest of the text is a digest of the Shape. Never reads a kind it does not know.
 */
export function serializeShape(value: Shape): Result<string, ModelingError> {
  const pre = precheckSerializeInput(value);
  if (pre !== undefined) return pre;
  return unwrapBrepDomain(rustBrepSerializeJson(value));
}

/**
 * Parse text from {@link serializeShape}. Strict: an unknown `format`, `version`, surface / curve /
 * pcurve kind, field or malformed value is a `model-invalid-argument` error whose `detail.reason`
 * and `detail.path` name it; a document that parses but is not an indexable Shape reports the
 * structural issue instead. The result is frozen.
 */
export function deserializeShape(text: string): Result<Shape, ModelingError> {
  if (typeof text !== 'string') return schemaError('invalid-json', '$');
  return unwrapBrepShape(rustBrepDeserializeJson(text));
}
