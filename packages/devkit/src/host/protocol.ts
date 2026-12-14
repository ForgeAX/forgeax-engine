/** Host transports code/config projections; domain roots resolve them into native Fibers. */
declare module '@forgeax/engine-plugin' {
  interface EngineContextServices {
    hostAssembly:
      | import('./backend.js').BackendAssemblyAuthority
      | import('./frontend.js').FrontendAssemblyState;
    hostTransport:
      | import('./transport.js').HostTransportServer
      | import('./transport.js').HostTransportClient;
  }
}

const HOST_ASSEMBLY_SCHEMA_VERSION = 2 as const;

export interface HostRootDescriptor {
  readonly program: string;
  readonly codeRevision: string;
  readonly config?: unknown;
  /** Opaque domain identity, such as a plugin asset GUID. */
  readonly source?: string;
}

export interface HostAssembly {
  readonly schemaVersion: typeof HOST_ASSEMBLY_SCHEMA_VERSION;
  readonly revision: string;
  readonly sessionGeneration: number;
  readonly root?: HostRootDescriptor;
  readonly config?: unknown;
}

export interface HostAssemblyInput {
  readonly sessionGeneration?: number;
  readonly root?: HostRootDescriptor;
  readonly config?: unknown;
}

export interface HostActivationEntry {
  readonly entryId: string;
  readonly fiberState: string;
  readonly failure?: HostErrorSummary;
}

export interface HostErrorSummary {
  readonly code: string;
  readonly expected: string;
  readonly hint: string;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface HostActivationReport {
  readonly state: 'created' | 'loading' | 'active' | 'failed' | 'disposed';
  readonly revision: string;
  readonly sessionGeneration: number;
  readonly entries?: readonly HostActivationEntry[];
  readonly error?: HostErrorSummary;
}

export interface HostAssemblyErrorDetailByCode {
  'host-assembly-activation-timeout': { readonly milliseconds: number };
  'host-assembly-cleanup-timeout': { readonly milliseconds: number };
  'host-assembly-invalid': { readonly reason: string };
  'host-assembly-revision-mismatch': { readonly actual: string; readonly expected: string };
  'host-assembly-reload-required': {
    readonly module: string;
    readonly actual: string;
    readonly expected: string;
  };
  'host-assembly-service-unavailable': { readonly service: string };
  'host-assembly-stale-request': { readonly service: string; readonly generation: number };
  'host-assembly-request-aborted': { readonly service: string };
  'host-transport-failure': {
    readonly service: string;
    readonly reason: string;
    readonly remoteCode?: string;
  };
}

export type HostAssemblyErrorCode = keyof HostAssemblyErrorDetailByCode;

export class HostAssemblyError<
  C extends HostAssemblyErrorCode = HostAssemblyErrorCode,
> extends Error {
  readonly code: C;
  readonly expected: string;
  readonly hint: string;
  readonly detail: HostAssemblyErrorDetailByCode[C];

  constructor(code: C, expected: string, hint: string, detail: HostAssemblyErrorDetailByCode[C]) {
    super(`${code}: ${expected}`);
    this.name = 'HostAssemblyError';
    this.code = code;
    this.expected = expected;
    this.hint = hint;
    this.detail = detail;
  }
}

export type HostAssemblyValidation =
  | { readonly ok: true; readonly value: HostAssembly }
  | { readonly ok: false; readonly error: HostAssemblyError };

export function canonicalHostJson(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalHostJson).join(',')}]`;
  return `{${Object.entries(value)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalHostJson(item)}`)
    .join(',')}}`;
}

function hostRevision(value: unknown): string {
  let hash = 2166136261;
  for (const char of canonicalHostJson(value)) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619);
  }
  return `fnv1a:${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

const invalid = (reason: string): HostAssemblyError =>
  new HostAssemblyError(
    'host-assembly-invalid',
    'a version 2 root program/config projection',
    'rebuild both hosts with the same assembly schema',
    { reason },
  );

function assertFiniteJson(value: unknown, seen = new Set<object>()): void {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
    return;
  if (typeof value !== 'object' || seen.has(value))
    throw invalid('configuration must be a finite JSON tree');
  if (Array.isArray(value)) {
    const keys = Object.keys(value);
    if (keys.length !== value.length || keys.some((key, index) => key !== String(index)))
      throw invalid('configuration arrays must be dense and have no extra properties');
  } else {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null)
      throw invalid('configuration must contain plain objects');
  }
  if (Object.getOwnPropertySymbols(value).length > 0)
    throw invalid('configuration contains symbols');
  seen.add(value);
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (Array.isArray(value) && key === 'length') continue;
    if (!descriptor.enumerable || !('value' in descriptor))
      throw invalid('configuration contains hidden fields or accessors');
    assertFiniteJson(descriptor.value, seen);
  }
  seen.delete(value);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

const ASSEMBLY_FIELDS = new Set([
  'schemaVersion',
  'revision',
  'sessionGeneration',
  'root',
  'config',
]);
const ROOT_FIELDS = new Set(['program', 'codeRevision', 'config', 'source']);

export function createHostAssembly(input: HostAssemblyInput = {}): HostAssembly {
  const payload = {
    schemaVersion: HOST_ASSEMBLY_SCHEMA_VERSION,
    sessionGeneration: input.sessionGeneration ?? 1,
    ...(input.root === undefined ? {} : { root: input.root }),
    ...(input.config === undefined ? {} : { config: input.config }),
  };
  assertFiniteJson(payload);
  const checked = validateHostAssembly({
    ...structuredClone(payload),
    revision: hostRevision(payload),
  });
  if (!checked.ok) throw checked.error;
  return checked.value;
}

function isValidRootDescriptor(root: unknown): boolean {
  if (typeof root !== 'object' || root === null || Array.isArray(root)) return false;
  const record = root as Record<string, unknown>;
  if (Object.keys(record).some((key) => !ROOT_FIELDS.has(key))) return false;
  if (typeof record.program !== 'string' || record.program.length === 0) return false;
  if (typeof record.codeRevision !== 'string' || record.codeRevision.length === 0) return false;
  return record.source === undefined || typeof record.source === 'string';
}

export function validateHostAssembly(value: unknown): HostAssemblyValidation {
  try {
    assertFiniteJson(value);
    if (typeof value !== 'object' || value === null || Array.isArray(value))
      throw invalid('assembly must be an object');
    const assembly = value as HostAssembly;
    if (Object.keys(assembly).some((key) => !ASSEMBLY_FIELDS.has(key)))
      throw invalid('unknown assembly fields');
    if (
      assembly.schemaVersion !== HOST_ASSEMBLY_SCHEMA_VERSION ||
      !Number.isSafeInteger(assembly.sessionGeneration) ||
      assembly.sessionGeneration < 1
    )
      throw invalid('invalid schema or session generation');
    if (assembly.root !== undefined && !isValidRootDescriptor(assembly.root))
      throw invalid('invalid root descriptor');
    const { revision, ...payload } = assembly;
    const expected = hostRevision(payload);
    if (revision !== expected)
      throw new HostAssemblyError(
        'host-assembly-revision-mismatch',
        'assembly revision to match its root projection',
        'discard the stale assembly',
        { actual: revision, expected },
      );
    return { ok: true, value: deepFreeze(structuredClone(assembly)) };
  } catch (cause) {
    return {
      ok: false,
      error: cause instanceof HostAssemblyError ? cause : invalid(String(cause)),
    };
  }
}
