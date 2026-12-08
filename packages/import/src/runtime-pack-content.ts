import {
  copyPackData,
  decodePackBlob,
  decodePackData,
  type FixedPackPublication,
  validateFixedPackPublication,
  validatePackBlob,
  verifyPackProgram,
} from '@forgeax/engine-pack/runtime';
import {
  type AnyScriptablePackDefinition,
  AssetGuid,
  definePackageId,
  PackageId,
  type PackInstanceJson,
  parsePackSourceJson,
  validatePackDefinition,
} from '@forgeax/engine-pack/source';
import { ok } from '@forgeax/engine-types';
import { isRecord } from './pack-value.js';
import type {
  RuntimePackContent,
  RuntimePackSnapshot,
  RuntimeScriptablePackSource,
} from './runtime-pack.js';
import { scriptablePackFingerprint as fingerprint } from './scriptable-pack-fingerprint.js';

const record = (value: unknown): Record<string, unknown> => {
  if (!isRecord(value)) throw new TypeError('expected a data record');
  return value;
};
function fields(value: unknown, allowed: readonly string[]) {
  const object = record(value);
  for (const key of Object.keys(object))
    if (!allowed.includes(key)) throw new TypeError(`unknown field ${key}`);
  return object;
}
const optionalEntries = (value: unknown) =>
  value === undefined ? [] : Object.entries(record(value));
function text(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value.length) throw new TypeError('expected non-empty text');
}
function digest(value: unknown): void {
  if (typeof value !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(value))
    throw new TypeError('expected a SHA256 content identity');
}
function guid(value: unknown): void {
  text(value);
  const parsed = AssetGuid.parse(value);
  if (!parsed.ok || AssetGuid.format(parsed.value) !== value)
    throw new TypeError('expected a canonical asset GUID');
}
function canonicalPackageId(value: unknown, field = 'packageId'): void {
  text(value);
  if (PackageId.format(definePackageId(value)) !== value)
    throw new TypeError(`expected a canonical ${field}`);
}
function guidDigestMap(value: unknown): void {
  for (const [id, hash] of optionalEntries(value)) {
    guid(id);
    digest(hash);
  }
}
const list = (value: unknown): unknown[] => {
  if (!Array.isArray(value)) throw new TypeError('expected an array');
  return value;
};
export function runtimeGeneratorDefinition(
  source: RuntimeScriptablePackSource,
  build: unknown,
): AnyScriptablePackDefinition {
  const {
    kind: _kind,
    source: _source,
    program: _program,
    packageId,
    runtime,
    ...definition
  } = source;
  // Older saved source records include the former build option. Preserve
  // their serialized identity and omit that option from the runtime capability.
  let runtimeMetadata = runtime;
  if (isRecord(runtime) && typeof runtime.export === 'string' && runtime.fallback === 'build') {
    const { fallback: _obsolete, ...capability } = runtime;
    runtimeMetadata = capability as typeof runtime;
  }
  return validatePackDefinition({
    ...definition,
    runtime: runtimeMetadata,
    packageId: definePackageId(packageId),
    build,
  }).unwrap();
}
function validateProgramSource(
  sourceValue: unknown,
  artifact: {
    readonly entry: string;
    readonly export: string;
    readonly modules: Readonly<Record<string, string>>;
    readonly imports?: Readonly<Record<string, string>>;
  },
): void {
  const original = fields(sourceValue, ['entry', 'export', 'modules', 'imports']);
  text(original.entry);
  text(original.export);
  if (original.export !== artifact.export)
    throw new TypeError('source export differs from its artifact');
  const modules = record(original.modules);
  if (!Object.hasOwn(modules, original.entry)) throw new TypeError('missing original entry module');
  for (const [path, source] of Object.entries(modules)) {
    if (
      !/^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.(?:ts|mts|js|mjs)$/.test(
        path,
      ) ||
      typeof source !== 'string'
    )
      throw new TypeError('expected original module paths and source text');
  }
  for (const [name, identity] of optionalEntries(original.imports)) {
    text(name);
    text(identity);
  }
  const emitted = (path: string) => path.replace(/\.mts$/, '.mjs').replace(/\.ts$/, '.js');
  if (
    emitted(original.entry) !== artifact.entry ||
    fingerprint(Object.keys(modules).map(emitted).sort()) !==
      fingerprint(Object.keys(artifact.modules).sort()) ||
    fingerprint(original.imports ?? {}) !== fingerprint(artifact.imports ?? {})
  )
    throw new TypeError('source closure differs from its artifact');
  for (const [path, source] of Object.entries(modules))
    if (/\.(?:js|mjs)$/.test(path) && artifact.modules[path] !== source)
      throw new TypeError('JavaScript original differs from its executable module');
}
function content(value: unknown): void {
  const input = fields(value, ['source', 'programs', 'blobs', 'dependencies']);
  const source = record(input.source);
  canonicalPackageId(source.packageId);
  if (source.kind === 'scriptable-pack-source') {
    fields(source, [
      'schemaVersion',
      'kind',
      'source',
      'packageId',
      'parameters',
      'runtime',
      'program',
      'sceneComponents',
    ]);
    text(source.source);
    text(source.program);
    runtimeGeneratorDefinition(source as unknown as RuntimeScriptablePackSource, () => ok({}));
    if (!source.runtime || !Object.hasOwn(record(input.programs), source.program))
      throw new TypeError('generator requires runtime capability and its local program');
  } else if (parsePackSourceJson(source).unwrap().format !== 'direct')
    throw new TypeError('expected a direct Pack source');
  for (const [name, value] of optionalEntries(input.programs)) {
    text(name);
    const program = fields(value, ['artifact', 'source']);
    const artifact = verifyPackProgram(program.artifact as never).unwrap();
    if (program.source !== undefined) validateProgramSource(program.source, artifact);
  }
  for (const [path, values] of optionalEntries(input.blobs)) {
    if (
      !/^(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+$/.test(path) ||
      path.split('/').some((part) => part === '..' || part === '.')
    )
      throw new TypeError(`invalid blob path ${path}`);
    if (values instanceof Uint8Array) validatePackBlob(values);
    else record(input.blobs)[path] = decodePackBlob(values);
  }
  guidDigestMap(input.dependencies);
}
function parseCopied<T>(value: unknown, validate: (copy: unknown) => void): T {
  const copy = copyPackData(value);
  validate(copy);
  return copy as T;
}
export function parseRuntimePackContent(value: unknown): RuntimePackContent {
  return parseCopied(value, content);
}
function instance(value: unknown): void {
  if (parsePackSourceJson(value).unwrap().format !== 'instance')
    throw new TypeError('expected a Pack instance');
  const source = record(value);
  for (const field of ['packageId', 'parent']) canonicalPackageId(source[field], field);
}
export function parseRuntimePackInstance(value: unknown): PackInstanceJson {
  return parseCopied(value, instance);
}

function validateRecipeOutputs(value: unknown): void {
  const outputs = list(value);
  if (outputs.length === 0) throw new TypeError('recipe requires outputs');
  const seen = new Set<unknown>();
  for (const item of outputs) {
    const output = fields(item, ['guid', 'sourceKey', 'kind', 'digest', 'refs']);
    guid(output.guid);
    text(output.sourceKey);
    text(output.kind);
    digest(output.digest);
    for (const ref of list(output.refs)) guid(ref);
    if (seen.has(output.guid)) throw new TypeError('duplicate recipe output');
    seen.add(output.guid);
  }
}

/** Structural validation precedes dependency recovery or any current publication. */
export function parseRuntimePackSnapshot(value: unknown): RuntimePackSnapshot {
  const copy = fields(decodePackData(copyPackData(value) as object), [
    'schemaVersion',
    'packs',
    'instances',
    'recipeRoots',
    'closure',
  ]);
  const legacy = copy.schemaVersion === 'runtime-pack-source/2';
  if (!legacy && copy.schemaVersion !== 'runtime-pack-source/3')
    throw new TypeError('unsupported snapshot');
  for (const pack of list(copy.packs)) content(pack);
  for (const item of list(copy.instances)) instance(item);
  for (const root of copy.recipeRoots === undefined ? [] : list(copy.recipeRoots)) digest(root);
  if (copy.closure !== undefined) {
    const closure = fields(copy.closure, ['contents', 'recipes', 'bindings']);
    for (const [id, item] of Object.entries(record(closure.contents))) {
      digest(id);
      content(item);
    }
    for (const [id, item] of Object.entries(record(closure.recipes))) {
      digest(id);
      const recipe = fields(item, ['content', 'instance', 'fixed', 'outputs', 'dependencies']);
      if ('fixed' in recipe) {
        if ('content' in recipe || 'instance' in recipe)
          throw new TypeError('fixed recipe cannot contain authoring inputs');
        validateFixedPackPublication(recipe.fixed as FixedPackPublication).unwrap();
      } else {
        digest(recipe.content);
        if (recipe.instance !== undefined) instance(recipe.instance);
      }
      if (legacy || !('fixed' in recipe) || recipe.outputs !== undefined)
        validateRecipeOutputs(recipe.outputs);
      guidDigestMap(record(recipe.dependencies));
    }
    for (const [id, item] of Object.entries(record(closure.bindings))) {
      digest(id);
      guidDigestMap(record(item));
    }
  }
  return copy as unknown as RuntimePackSnapshot;
}
