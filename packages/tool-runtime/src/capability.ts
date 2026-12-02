import { isSerializableValue } from './artifacts.js';
import { capabilityUnavailableError } from './errors.js';
import type {
  ArtifactRef,
  JsonValue,
  SnapshotRef,
  ToolCapability,
  ToolCapabilityResolver,
  ToolEvidenceKind,
  ToolRealm,
  ToolRuntimeError,
} from './types.js';
import { TOOL_REALMS } from './types.js';

const capabilityIdPattern = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;

/** A static service identity. The value and its lifecycle remain Fiber-local. */
export function defineToolCapability<T>(id: string): ToolCapability<T> {
  if (!capabilityIdPattern.test(id)) {
    throw new TypeError(`Tool capability id must use a stable lower-case path: ${id}`);
  }
  return Object.freeze({ id }) as ToolCapability<T>;
}

export function createCapabilityResolver(
  resolve: <T>(capability: ToolCapability<T>) => T | undefined,
): ToolCapabilityResolver {
  return <T>(capability: ToolCapability<T>) => {
    const value = resolve(capability);
    return value === undefined ? undefined : { ok: true as const, value };
  };
}

export interface ServiceAdmissionRef {
  readonly schema: 'forgeax.tool-service-admission-ref.v1';
  readonly reportDigest: string;
  readonly toolId: string;
  readonly descriptorDigest: string;
  readonly recipeDigest: string;
  readonly workloadClass: string;
  readonly codeDigest: string;
  readonly browserVersion: string;
  readonly backend: 'webgpu';
  readonly frameCount: number;
  readonly samples: {
    readonly privateCold: number;
    readonly privateWarm: number;
    readonly serviceCold: number;
    readonly serviceWarm: number;
  };
  readonly correctness: {
    readonly terminalEquivalent: boolean;
    readonly artifactIntegrity: boolean;
    readonly freshReplay: boolean;
    readonly hiddenParity: boolean;
    readonly drawCalls: number;
    readonly nonBlackPixels: number;
  };
  readonly performance: {
    readonly privateMedianMs: number;
    readonly privateP95Ms: number;
    readonly privateMaxMs: number;
    readonly privateRssBytes: number;
    readonly serviceMedianMs: number;
    readonly serviceP95Ms: number;
    readonly serviceMaxMs: number;
    readonly serviceRssBytes: number;
  };
  readonly cleanupPassed: boolean;
  readonly evictionPassed: boolean;
}

export interface ServiceAdmissionExpectation
  extends Pick<
    ServiceAdmissionRef,
    | 'toolId'
    | 'descriptorDigest'
    | 'recipeDigest'
    | 'workloadClass'
    | 'codeDigest'
    | 'browserVersion'
    | 'backend'
  > {}

export type ServiceCapability =
  | { readonly available: true; readonly reportDigest?: string }
  | {
      readonly available: false;
      readonly code: 'tool-service-capability-absent';
      readonly expected: 'an admitted acceleration service';
      readonly hint: 'Use the private executor and rerun benchmark admission before enabling service.';
      readonly detail: { readonly reason: string };
    };

function admissionFailure(
  admission: ServiceAdmissionRef | undefined,
  expected: ServiceAdmissionExpectation,
): string | undefined {
  if (admission === undefined) return 'no workload-scoped admission report was supplied';
  if (
    admission.schema !== 'forgeax.tool-service-admission-ref.v1' ||
    !/^sha256:[0-9a-f]{64}$/.test(admission.reportDigest)
  )
    return 'admission report identity is invalid';
  for (const key of [
    'toolId',
    'descriptorDigest',
    'recipeDigest',
    'workloadClass',
    'codeDigest',
    'browserVersion',
    'backend',
  ] as const)
    if (admission[key] !== expected[key]) return `admission ${key} does not match this run`;
  if (admission.frameCount < 300) return 'admission workload ran fewer than 300 frames';
  if (Object.values(admission.samples).some((count) => count < 30))
    return 'admission sample set is incomplete';
  const c = admission.correctness;
  if (
    !c.terminalEquivalent ||
    !c.artifactIntegrity ||
    !c.freshReplay ||
    !c.hiddenParity ||
    c.drawCalls <= 0 ||
    c.nonBlackPixels <= 0
  )
    return 'admission correctness gate failed';
  const p = admission.performance;
  if (
    Object.values(p).some((value) => !Number.isFinite(value) || value <= 0) ||
    p.serviceMedianMs > p.privateMedianMs * 0.8 ||
    p.serviceP95Ms > p.privateP95Ms * 0.9 ||
    p.serviceMaxMs > p.privateMaxMs * 1.1 ||
    p.serviceRssBytes > p.privateRssBytes * 1.25
  )
    return 'admission performance threshold failed';
  if (!admission.cleanupPassed) return 'admission cleanup gate failed';
  return admission.evictionPassed ? undefined : 'admission eviction gate failed';
}

export function createServiceCapability(
  admission: ServiceAdmissionRef | undefined,
  expected: ServiceAdmissionExpectation,
): ServiceCapability {
  const reason = admissionFailure(admission, expected);
  if (reason === undefined && admission !== undefined)
    return { available: true, reportDigest: admission.reportDigest };
  return {
    available: false,
    code: 'tool-service-capability-absent',
    expected: 'an admitted acceleration service',
    hint: 'Use the private executor and rerun benchmark admission before enabling service.',
    detail: { reason: reason ?? 'benchmark admission did not pass' },
  };
}

export interface RealmCapability {
  readonly realm: ToolRealm;
  readonly supported: boolean;
  readonly reason?: 'realm-capability-unavailable';
}

export interface RealmCapabilityMatrix {
  readonly catalogDigest: string;
  readonly realms: Readonly<Record<ToolRealm, RealmCapability>>;
}

export interface RealmCapabilityInput {
  readonly catalogDigest: string;
  readonly supported: Readonly<Record<ToolRealm, boolean>>;
}

export function createRealmCapabilityMatrix(input: RealmCapabilityInput): RealmCapabilityMatrix {
  const realms = Object.fromEntries(
    TOOL_REALMS.map((realm) => [
      realm,
      input.supported[realm]
        ? { realm, supported: true }
        : { realm, supported: false, reason: 'realm-capability-unavailable' },
    ]),
  ) as Record<ToolRealm, RealmCapability>;
  return { catalogDigest: input.catalogDigest, realms };
}

export type RealmBootstrapValidation =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: ToolRuntimeError };

export function validateRealmBootstrapPayload(value: unknown): RealmBootstrapValidation {
  try {
    structuredClone(value);
    return { ok: true };
  } catch (cause) {
    return {
      ok: false,
      error: {
        code: 'tool-bootstrap-not-clone-safe',
        expected: 'bootstrap input to contain structured-clone-safe data',
        hint: 'Remove live handles, functions, ports, and realm-owned objects from bootstrap input.',
        detail: { message: cause instanceof Error ? cause.message : String(cause) },
      },
    };
  }
}

export type MigrationOperation =
  | 'project.build'
  | 'author.plugin-install'
  | 'preview.run'
  | 'project.preview'
  | 'asset.material.preview'
  | 'asset.mesh.preview'
  | 'asset.vfx.preview'
  | 'asset.texture.preview';

export interface MigrationCapabilityProbe {
  readonly realm: ToolRealm;
  readonly catalogDigest: string;
  readonly rhiBackend: 'webgpu' | 'null' | 'unknown';
  readonly evidence: readonly ToolEvidenceKind[];
  readonly carrier: boolean;
  readonly service: boolean;
}

export interface CapabilityToken {
  readonly kind: 'forgeax-tool-capability';
  readonly version: '1.0.0';
  readonly operation: MigrationOperation;
  readonly source: MigrationCapabilityProbe;
  readonly target: MigrationCapabilityProbe;
}

export interface MigrationRecipe {
  readonly operation: MigrationOperation;
  readonly args: JsonValue;
  readonly snapshot?: SnapshotRef;
  readonly artifacts: readonly ArtifactRef[];
}

export type MigrationPayloadValidation =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: ToolRuntimeError };

const liveStateKeys = new Set([
  'world',
  'renderer',
  'canvas',
  'context',
  'fiber',
  'page',
  'carrier',
  'ui',
  'selection',
  'draft',
  'undo',
  'session',
]);

const liveStateError = (path: string, key: string): ToolRuntimeError => ({
  code: 'tool-migration-live-state',
  expected: 'migration payload to contain only recipe, snapshot, and artifact references',
  hint: 'Recreate the operation from serializable authority facts; do not migrate live state.',
  detail: { path, key },
});

export function createCapabilityToken(
  operation: MigrationOperation,
  source: MigrationCapabilityProbe,
  version: '1.0.0',
  target: MigrationCapabilityProbe,
): CapabilityToken {
  if (source.catalogDigest.length === 0 || target.catalogDigest.length === 0)
    throw new TypeError('capability probe catalogDigest must not be empty');
  return {
    kind: 'forgeax-tool-capability',
    version,
    operation,
    source: { ...source, evidence: [...source.evidence] },
    target: { ...target, evidence: [...target.evidence] },
  };
}

export function probeMigrationTarget(
  token: CapabilityToken,
  target: MigrationCapabilityProbe,
):
  | { readonly ok: true; readonly value: MigrationCapabilityProbe }
  | { readonly ok: false; readonly error: ToolRuntimeError } {
  const matches =
    token.target.realm === target.realm &&
    token.target.catalogDigest === target.catalogDigest &&
    token.target.rhiBackend === target.rhiBackend &&
    token.target.evidence.every((kind) => target.evidence.includes(kind));
  return matches
    ? { ok: true, value: { ...target, evidence: [...target.evidence] } }
    : {
        ok: false,
        error: capabilityUnavailableError(`migration:${token.operation}`, target.realm),
      };
}

export function createMigrationRecipe(input: {
  readonly operation: MigrationOperation;
  readonly args: JsonValue;
  readonly snapshot?: SnapshotRef;
  readonly artifacts?: readonly ArtifactRef[];
}): MigrationRecipe {
  const recipe: MigrationRecipe = {
    operation: input.operation,
    args: input.args,
    ...(input.snapshot === undefined ? {} : { snapshot: { ...input.snapshot } }),
    artifacts: (input.artifacts ?? []).map((artifact) => ({ ...artifact })),
  };
  const validation = validateMigrationPayload(recipe);
  if (!validation.ok) {
    throw new TypeError(
      validation.error.code === 'tool-migration-live-state' ? validation.error.detail.path : '$',
    );
  }
  return recipe;
}

export function validateMigrationPayload(value: unknown): MigrationPayloadValidation {
  if (!isSerializableValue(value)) return { ok: false, error: liveStateError('$', '$') };
  const visit = (candidate: JsonValue, path: string): MigrationPayloadValidation => {
    if (candidate === null || typeof candidate !== 'object') return { ok: true };
    if (Array.isArray(candidate)) {
      for (const [index, child] of candidate.entries()) {
        const result = visit(child, `${path}[${index}]`);
        if (!result.ok) return result;
      }
      return { ok: true };
    }
    for (const [key, child] of Object.entries(candidate)) {
      if (liveStateKeys.has(key.replaceAll('_', '').replaceAll('-', '').toLowerCase()))
        return { ok: false, error: liveStateError(path, key) };
      const result = visit(child, `${path}.${key}`);
      if (!result.ok) return result;
    }
    return { ok: true };
  };
  return visit(value, '$');
}
