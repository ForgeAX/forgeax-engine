import { AssetGuid } from './guid.js';
import type {
  PackParameterDefinition,
  PackParameterList,
  PackParameterValue,
  ScriptablePackDefinition,
} from './pack-authoring.js';
import type { CapturedJsonInputs } from './scriptable-pack-json-input.js';
import type { SnapshotTranspileText } from './scriptable-pack-transpile-text.js';

const definitionFields = [
  'schemaVersion',
  'packageId',
  'name',
  'plugins',
  'parameters',
  'sceneComponents',
  'runtime',
  'build',
] as const satisfies readonly (keyof ScriptablePackDefinition<PackParameterList>)[];
const declaredFields = new Set<string>(definitionFields);

/** Admission and worker projection use the same authored vocabulary. */
export function isScriptablePackField(name: string): boolean {
  return declaredFields.has(name);
}

export interface ScriptablePackPackageBinding {
  readonly name: string;
  readonly root: string;
}

export interface ScriptablePackLoadTask {
  readonly kind: 'load';
  readonly sourcePath: string;
  readonly compileRoot: string;
  readonly loadId: number;
  readonly sources?: Readonly<Record<string, string>> | undefined;
  readonly jsonInputs?: CapturedJsonInputs | undefined;
  readonly transpiles?: readonly SnapshotTranspileText[] | undefined;
  /** Metadata loads compile only the statically imported closure. */
  readonly staticOnly?: boolean;
  /** Metadata loads never invoke build(), so the worker releases the definition immediately. */
  readonly metadataOnly?: boolean;
  readonly packageBinding?: ScriptablePackPackageBinding;
}

export interface SerializedScriptablePackBuildContext {
  readonly packageId: readonly number[];
  readonly values?: Readonly<Record<string, unknown>>;
}

export interface StructuredFailure {
  readonly name?: unknown;
  readonly code?: unknown;
  readonly expected?: unknown;
  readonly actual?: unknown;
  readonly hint?: unknown;
  readonly detail?: unknown;
  readonly message?: unknown;
}

/** Preserve structured diagnostics across either direction of the worker port. */
export function projectFailure(value: unknown, describePrimitive = false): unknown {
  if (value === null || typeof value !== 'object')
    return describePrimitive ? { message: String(value) } : value;
  const failure = value as Record<string, unknown>;
  return {
    name: failure.name,
    code: failure.code,
    expected: failure.expected,
    actual: failure.actual,
    hint: failure.hint,
    detail: failure.detail,
    message: failure.message,
  } satisfies StructuredFailure;
}

export function projectPackParameters(parameters: readonly PackParameterDefinition[]) {
  return parameters.map((parameter) => ({
    name: parameter.name,
    type: parameter.type,
    default: jsonParameterValue(parameter.default),
    ...(parameter.minimum === undefined ? {} : { minimum: parameter.minimum }),
    ...(parameter.maximum === undefined ? {} : { maximum: parameter.maximum }),
    ...(parameter.values === undefined ? {} : { values: parameter.values }),
    ...(parameter.kind === undefined ? {} : { kind: parameter.kind }),
    ...(parameter.apply === undefined ? {} : { apply: parameter.apply }),
  }));
}

function jsonParameterValue(value: PackParameterValue): unknown {
  return value instanceof Uint8Array
    ? AssetGuid.format(value)
    : Array.isArray(value)
      ? [...value]
      : value;
}
