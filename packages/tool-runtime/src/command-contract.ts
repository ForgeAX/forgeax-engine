import { isSerializableValue, isToolEvidenceKind } from './artifacts.js';
import type {
  JsonValue,
  ToolContribution,
  ToolDescriptor,
  ToolEvidenceKind,
  ToolExecutor,
  ToolSchema,
  ToolSchemaResult,
} from './types.js';
import { TOOL_REALMS } from './types.js';

type JsonSchemaType = 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null';

/** The small JSON Schema vocabulary shared by command contracts. */
export interface ToolJsonSchema {
  readonly type?: JsonSchemaType | readonly JsonSchemaType[];
  readonly properties?: Readonly<Record<string, ToolJsonSchema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
  readonly items?: ToolJsonSchema;
  readonly enum?: readonly JsonValue[];
  readonly const?: JsonValue;
  readonly minLength?: number;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly uniqueItems?: boolean;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly description?: string;
}

export interface ToolSchemaFailure {
  readonly path: string;
  readonly message: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isNonBlank = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left)) {
    return (
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => sameJson(item, right[index]))
    );
  }
  if (!isRecord(left) || !isRecord(right)) return false;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && sameJson(left[key], right[key]))
  );
}

const SCHEMA_TYPE_CHECKS: Readonly<Record<JsonSchemaType, (v: unknown) => boolean>> = {
  null: (v) => v === null,
  array: Array.isArray,
  object: isRecord,
  string: (v) => typeof v === 'string',
  number: (v) => typeof v === 'number' && Number.isFinite(v),
  integer: (v) => typeof v === 'number' && Number.isSafeInteger(v),
  boolean: (v) => typeof v === 'boolean',
};

function typeMatches(type: ToolJsonSchema['type'], value: unknown): boolean {
  if (type === undefined) return true;
  return typeof type === 'object'
    ? type.some((candidate) => typeMatches(candidate, value))
    : SCHEMA_TYPE_CHECKS[type](value);
}

function validateArraySchema(
  value: unknown[],
  schema: ToolJsonSchema,
  path: string,
): ToolSchemaFailure | undefined {
  if (schema.minItems !== undefined && value.length < schema.minItems)
    return { path, message: `must contain at least ${schema.minItems} items` };
  if (schema.maxItems !== undefined && value.length > schema.maxItems)
    return { path, message: `must contain at most ${schema.maxItems} items` };
  if (schema.uniqueItems === true)
    for (let i = 0; i < value.length; i += 1)
      for (let p = 0; p < i; p += 1)
        if (sameJson(value[i], value[p]))
          return { path: `${path}[${i}]`, message: 'must be unique' };
  if (schema.items !== undefined)
    for (let i = 0; i < value.length; i += 1) {
      const failure = validateSchema(value[i], schema.items, `${path}[${i}]`);
      if (failure !== undefined) return failure;
    }
  return undefined;
}

function validateObjectSchema(
  value: Record<string, unknown>,
  schema: ToolJsonSchema,
  path: string,
): ToolSchemaFailure | undefined {
  const properties = schema.properties ?? {};
  for (const key of schema.required ?? [])
    if (!(key in value)) return { path: `${path}.${key}`, message: 'is required' };
  if (schema.additionalProperties === false)
    for (const key of Object.keys(value))
      if (!(key in properties)) return { path: `${path}.${key}`, message: 'is not declared' };
  for (const [key, child] of Object.entries(properties)) {
    if (!(key in value)) continue;
    const failure = validateSchema(value[key], child, `${path}.${key}`);
    if (failure !== undefined) return failure;
  }
  return undefined;
}

function validateSchema(
  value: unknown,
  schema: ToolJsonSchema,
  path: string,
): ToolSchemaFailure | undefined {
  if (!typeMatches(schema.type, value))
    return { path, message: `expected ${schema.type ?? 'a value'}` };
  if (schema.enum !== undefined && !schema.enum.some((c) => sameJson(c, value)))
    return { path, message: 'expected one of the declared enum values' };
  if (schema.const !== undefined && !sameJson(schema.const, value))
    return { path, message: 'expected the declared constant value' };
  if (
    typeof value === 'string' &&
    schema.minLength !== undefined &&
    value.length < schema.minLength
  )
    return { path, message: `must contain at least ${schema.minLength} characters` };
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum)
      return { path, message: `must be at least ${schema.minimum}` };
    if (schema.maximum !== undefined && value > schema.maximum)
      return { path, message: `must be at most ${schema.maximum}` };
  }
  if (Array.isArray(value)) return validateArraySchema(value, schema, path);
  if (isRecord(value)) return validateObjectSchema(value, schema, path);
  return undefined;
}

export function parseToolJsonSchema<T = unknown>(
  value: unknown,
  schema: ToolJsonSchema,
): ToolSchemaResult<T> {
  const failure = validateSchema(value, schema, '$');
  return failure === undefined
    ? { ok: true, value: value as T }
    : { ok: false, error: `${failure.path}: ${failure.message}` };
}

export function toolJsonSchema<T = unknown>(schema: ToolJsonSchema): ToolSchema<T> {
  const describe = JSON.stringify(schema);
  if (describe === undefined) throw new SyntaxError('Tool schema has no JSON representation');
  let admitted: ToolJsonSchema | undefined;
  return {
    parse: (value) => {
      admitted ??= JSON.parse(describe) as ToolJsonSchema;
      return parseToolJsonSchema<T>(value, admitted);
    },
    describe,
  };
}

const CONTRACT_KEYS = new Set(['schemaVersion', 'commands']);
const COMMAND_KEYS = new Set([
  'id',
  'path',
  'title',
  'summary',
  'realm',
  'argsSchema',
  'resultSchema',
  'evidence',
  'executor',
  'exportName',
]);

export interface ToolCommandDeclaration
  extends Pick<ToolDescriptor, 'id' | 'path' | 'title' | 'summary' | 'realm'> {
  readonly argsSchema?: string;
  readonly resultSchema?: string;
  readonly evidence?: readonly ToolEvidenceKind[];
  readonly executor?: string;
  readonly exportName?: string;
}
export interface ToolCommandContract {
  readonly schemaVersion: '1.0.0';
  readonly commands: readonly ToolCommandDeclaration[];
}
export function defineToolCommandContract(
  commands: readonly ToolCommandDeclaration[],
): ToolCommandContract {
  const value = { schemaVersion: '1.0.0' as const, commands: [...commands] };
  if (!isToolCommandContract(value))
    throw new TypeError('invalid or duplicate tool command declaration');
  return value;
}
export function isToolCommandContract(value: unknown): value is ToolCommandContract {
  if (!isSerializableValue(value) || !isRecord(value)) return false;
  const contract = value as Partial<ToolCommandContract>;
  if (
    Object.keys(contract).some((key) => !CONTRACT_KEYS.has(key)) ||
    contract.schemaVersion !== '1.0.0' ||
    !Array.isArray(contract.commands)
  )
    return false;
  const ids = new Set<string>(),
    paths = new Set<string>();
  return contract.commands.every((command: ToolCommandDeclaration) => {
    if (
      !isRecord(command) ||
      Object.keys(command).some((key) => !COMMAND_KEYS.has(key)) ||
      !isNonBlank(command.id) ||
      ids.has(command.id) ||
      !isNonBlank(command.title) ||
      typeof command.summary !== 'string' ||
      !TOOL_REALMS.includes(command.realm)
    )
      return false;
    const path = command.path ?? command.id.split('.');
    if (!Array.isArray(path) || !path.length || path.some((part) => !isNonBlank(part)))
      return false;
    const joined = path.join(' ');
    if (paths.has(joined)) return false;
    ids.add(command.id);
    paths.add(joined);
    if (
      command.evidence !== undefined &&
      (!Array.isArray(command.evidence) ||
        command.evidence.some((kind) => !isToolEvidenceKind(kind)))
    )
      return false;
    if (
      (command.executor !== undefined && !isNonBlank(command.executor)) ||
      (command.exportName !== undefined && (!isNonBlank(command.exportName) || !command.executor))
    )
      return false;
    try {
      for (const raw of [command.argsSchema, command.resultSchema]) {
        if (raw !== undefined && (typeof raw !== 'string' || !isSerializableValue(schema(raw))))
          return false;
      }
    } catch {
      return false;
    }
    return true;
  });
}

function schema(value: string | undefined): ToolJsonSchema | undefined {
  if (value === undefined) return undefined;
  const parsed = JSON.parse(value);
  if (!isRecord(parsed)) throw new TypeError('tool schema must be a JSON object');
  return parsed;
}
/** One descriptor projection for discovery and delivered native registration. */
export function commandContribution(
  declaration: ToolCommandDeclaration,
  load?: () => Promise<ToolExecutor<unknown, unknown>>,
): ToolContribution<unknown, unknown> {
  const input = schema(declaration.argsSchema);
  const output = schema(declaration.resultSchema);
  return {
    descriptor: {
      id: declaration.id,
      title: declaration.title,
      summary: declaration.summary,
      realm: declaration.realm,
      ...(declaration.path ? { path: declaration.path } : {}),
      argsSchema: toolJsonSchema(input ?? {}),
      resultSchema: toolJsonSchema(output ?? {}),
      evidence: declaration.evidence ?? [],
      capabilities: [],
      errors: ['tool-capability-unavailable'],
    },
    execute: async (args, context) => {
      if (!load)
        return {
          ok: false,
          error: {
            code: 'tool-capability-unavailable',
            expected: 'a delivered executor registered by an active native provider',
            hint: 'build and activate the owning plugin asset',
            detail: { capability: declaration.id, realm: declaration.realm },
          },
        };
      return (await load())(args, context);
    },
  };
}
