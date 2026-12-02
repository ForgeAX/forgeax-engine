import type { RenderError } from '../errors/render';
import { featureResourceKey, featureScopeKey } from './frame-plan';
import type { RenderFeatureResourceDeclaration, RenderFeatureWorkScope } from './plan';
import type {
  RenderFeatureGpuBindingsRef,
  RenderFeatureGpuBufferRef,
  RenderFeatureGpuPreparedResourceRef,
  RenderFeatureGpuPrepareSession,
  RenderFeatureGpuProgramRef,
  RenderFeatureGpuResourceDomain,
  RenderFeatureNativeResourceAdmission,
  RenderFeatureNativeResourceDomain,
} from './prepared-gpu-work';
import { isOwnedRenderFeatureProgramData } from './prepared-gpu-work';
import type { RenderFeaturePreparedRef } from './prepared-graphics';

export interface PreparedPlanResources {
  readonly computePrograms: ReadonlyMap<string, RenderFeatureGpuProgramRef>;
  readonly graphicsPrograms: ReadonlyMap<string, RenderFeaturePreparedRef<'pipeline'>>;
  readonly buffers: ReadonlyMap<string, RenderFeatureGpuBufferRef>;
  readonly preparedGpuResources: ReadonlyMap<string, RenderFeatureGpuPreparedResourceRef>;
  readonly computeBindings: ReadonlyMap<string, RenderFeatureGpuBindingsRef>;
  readonly graphicsBindings: ReadonlyMap<string, RenderFeaturePreparedRef<'bindings'>>;
  readonly vertexData: ReadonlyMap<string, RenderFeaturePreparedRef<'vertex-data'>>;
  readonly indexData: ReadonlyMap<string, RenderFeaturePreparedRef<'index-data'>>;
}

class PreparedResourceLookup<T> extends Map<string, T> {
  constructor(
    private readonly parent: ReadonlyMap<string, T> | undefined,
    private readonly fallback?: ReadonlyMap<string, T>,
  ) {
    super();
  }
  override get(name: string): T | undefined {
    return super.get(name) ?? this.parent?.get(name) ?? this.fallback?.get(name);
  }
}

export function createPreparedResourceMaps(
  parent?: Partial<PreparedPlanResources>,
  fallback?: PreparedPlanResources,
  inherit = true,
) {
  const map = <T>(kind: keyof PreparedPlanResources) =>
    inherit && (parent !== undefined || fallback !== undefined)
      ? new PreparedResourceLookup<T>(
          parent?.[kind] as ReadonlyMap<string, T> | undefined,
          fallback?.[kind] as ReadonlyMap<string, T> | undefined,
        )
      : new Map(inherit ? undefined : (parent?.[kind] as ReadonlyMap<string, T> | undefined));
  return {
    computePrograms: map<RenderFeatureGpuProgramRef>('computePrograms'),
    graphicsPrograms: map<RenderFeaturePreparedRef<'pipeline'>>('graphicsPrograms'),
    buffers: map<RenderFeatureGpuBufferRef>('buffers'),
    preparedGpuResources: map<RenderFeatureGpuPreparedResourceRef>('preparedGpuResources'),
    computeBindings: map<RenderFeatureGpuBindingsRef>('computeBindings'),
    graphicsBindings: map<RenderFeaturePreparedRef<'bindings'>>('graphicsBindings'),
    vertexData: map<RenderFeaturePreparedRef<'vertex-data'>>('vertexData'),
    indexData: map<RenderFeaturePreparedRef<'index-data'>>('indexData'),
  };
}

const domainKinds = ['computePrograms', 'buffers', 'computeBindings'] as const;
type Kind = (typeof domainKinds)[number];
export type NativePreparedResources = Pick<PreparedPlanResources, Kind>;
type OwnedDomainResources = {
  [K in Kind]: Map<
    string,
    NativePreparedResources[K] extends ReadonlyMap<string, infer T> ? T : never
  >;
};

interface Domain {
  readonly session: RenderFeatureGpuPrepareSession;
  readonly scope: string;
  readonly prepared: NativePreparedResources;
  readonly gpu: RenderFeatureGpuResourceDomain;
}

const domains = new WeakMap<RenderFeatureNativeResourceDomain, Domain>();
type Owner = RenderFeatureNativeResourceDomain;

/**
 * Domain entries of one session scope, kept across frames. A retained domain
 * is indexed once when it first appears, instead of being copied into fresh
 * frame maps every frame; an entry is visible only while its owner is live in
 * the current admission, and owners that were not live are pruned when the
 * planning stage reports its scopes.
 */
interface PersistentScope {
  /** Domains may share a name only with the identical reference. */
  readonly entries: Record<
    Kind,
    Map<string, { readonly reference: unknown; readonly owners: Set<Owner> }>
  >;
  readonly owners: Map<Owner, readonly (readonly [Kind, string])[]>;
  /** Owners retained or admitted by any admission of `frame`. */
  readonly seen: Set<Owner>;
  frame: number;
}
interface SessionScopes {
  frame: number;
  readonly scopes: Map<string, PersistentScope>;
}
const sessionScopes = new WeakMap<RenderFeatureGpuPrepareSession, SessionScopes>();

/** Once per frame, retire scopes that no admission used in the preceding frame. */
export function advanceNativeResourceScopes(
  session: RenderFeatureGpuPrepareSession,
  frame: number,
): void {
  const registry = sessionScopes.get(session);
  if (registry === undefined || registry.frame === frame) return;
  for (const [key, state] of registry.scopes) {
    if (state.frame !== registry.frame) registry.scopes.delete(key);
  }
  registry.frame = frame;
}

function persistentScope(
  session: RenderFeatureGpuPrepareSession,
  scope: string,
  frame: number,
): PersistentScope {
  let registry = sessionScopes.get(session);
  if (registry === undefined) {
    registry = { frame, scopes: new Map() };
    sessionScopes.set(session, registry);
  }
  const scopes = registry.scopes;
  let state = scopes.get(scope);
  if (state === undefined) {
    state = {
      entries: { computePrograms: new Map(), buffers: new Map(), computeBindings: new Map() },
      owners: new Map(),
      seen: new Set(),
      frame,
    };
    scopes.set(scope, state);
  }
  if (state.frame !== frame) {
    // Several admissions may plan one frame; prune only at the next frame,
    // dropping owners that none of them retained.
    for (const owner of state.owners.keys()) if (!state.seen.has(owner)) evictOwner(state, owner);
    state.seen.clear();
    state.frame = frame;
  }
  return state;
}

/** Frame-local entries first, then live domain entries, then the inherited scope. */
class LiveDomainLookup<T> extends Map<string, T> {
  constructor(
    private readonly domains: Map<
      string,
      { readonly reference: unknown; readonly owners: Set<Owner> }
    >,
    private readonly live: ReadonlySet<Owner>,
    private readonly parent: ReadonlyMap<string, T> | undefined,
  ) {
    super();
  }
  override get(name: string): T | undefined {
    const local = super.get(name);
    if (local !== undefined) return local;
    const entry = this.domains.get(name);
    if (entry !== undefined)
      for (const owner of entry.owners) if (this.live.has(owner)) return entry.reference as T;
    return this.parent?.get(name);
  }
}

function admitDomain(
  persistent: PersistentScope,
  live: ReadonlySet<Owner>,
  local: NativePreparedResources,
  owner: Owner,
  source: NativePreparedResources,
): void {
  if (persistent.owners.has(owner)) {
    persistent.seen.add(owner);
    return;
  }
  let shared = true;
  for (const kind of domainKinds)
    for (const [name, reference] of source[kind]) {
      const previous = persistent.entries[kind].get(name);
      const framePrevious = Map.prototype.get.call(local[kind], name);
      const differs = previous !== undefined && previous.reference !== reference;
      if (
        (differs && [...previous.owners].some((other) => live.has(other))) ||
        (framePrevious !== undefined && framePrevious !== reference)
      )
        throw new Error(`Native resource admission replaces an active name: ${name}`);
      if (differs && [...previous.owners].some((other) => persistent.seen.has(other)))
        shared = false;
    }
  if (!shared) {
    // Another admission of this frame owns these names: keep this domain local.
    for (const kind of domainKinds)
      for (const [name, reference] of source[kind])
        Map.prototype.set.call(local[kind], name, reference);
    return;
  }
  const names: (readonly [Kind, string])[] = [];
  for (const kind of domainKinds) {
    const target = persistent.entries[kind];
    for (const [name, reference] of source[kind]) {
      const previous = target.get(name);
      if (previous !== undefined && previous.reference === reference) previous.owners.add(owner);
      else {
        // Replaced owners are evicted whole; retaining one later re-indexes
        // and re-checks it instead of trusting a partially overwritten index.
        if (previous !== undefined)
          for (const other of [...previous.owners]) evictOwner(persistent, other);
        target.set(name, { reference, owners: new Set([owner]) });
      }
      names.push([kind, name]);
    }
  }
  persistent.owners.set(owner, names);
  persistent.seen.add(owner);
}

function evictOwner(persistent: PersistentScope, owner: Owner): void {
  const names = persistent.owners.get(owner);
  if (names === undefined) return;
  persistent.owners.delete(owner);
  for (const [kind, name] of names) {
    const entry = persistent.entries[kind].get(name);
    if (entry === undefined || !entry.owners.delete(owner)) continue;
    if (entry.owners.size === 0) persistent.entries[kind].delete(name);
  }
}

const NO_BORROWED_RESOURCES: ReadonlyMap<string, RenderFeatureGpuPreparedResourceRef> = new Map();

/** A domain owns its buffer/binding declarations and the names they actually read.
 * Capture the same transitive lifetime from the GPU session's validated bindings. */
function prepareDomain(
  gpu: RenderFeatureGpuPrepareSession,
  scope: RenderFeatureWorkScope,
  resources: readonly RenderFeatureResourceDeclaration[],
  inherited: NativePreparedResources,
  planFailure: () => RenderError,
) {
  const buffers = new Map<string, RenderFeatureGpuBufferRef>();
  const computePrograms = new Map<string, RenderFeatureGpuProgramRef>();
  const computeBindings = new Map<string, RenderFeatureGpuBindingsRef>();
  for (const resource of resources) {
    if (resource.kind === 'buffer')
      buffers.set(
        resource.name,
        gpu.prepareBuffer(featureResourceKey(scope, resource.name), resource).unwrap(),
      );
  }
  // Capture explicitly declared buffers before borrowed names enter the lookup.
  const declaredBuffers = [...buffers.values()];
  const inputs = {
    buffers: new PreparedResourceLookup(buffers, inherited.buffers),
    resources: NO_BORROWED_RESOURCES,
  };
  for (const resource of resources) {
    if (resource.kind !== 'compute-bindings') continue;
    const program = inherited.computePrograms.get(resource.program);
    if (program === undefined) throw planFailure();
    const bindings = gpu
      .prepareNamedBindings(
        featureResourceKey(scope, resource.name),
        { program, entries: resource.entries },
        inputs,
      )
      .unwrap();
    computePrograms.set(resource.program, program);
    for (const entry of resource.entries) {
      if (buffers.has(entry.resource)) continue;
      const buffer = inherited.buffers.get(entry.resource);
      if (buffer !== undefined) buffers.set(entry.resource, buffer);
    }
    computeBindings.set(resource.name, bindings);
  }
  return {
    names: { buffers, computePrograms, computeBindings },
    gpu: gpu
      .captureResourceDomain({
        programs: [],
        buffers: declaredBuffers,
        bindings: [...computeBindings.values()],
      })
      .unwrap(),
  };
}

/** One Host-issued resource ownership domain, backed by the GPU session's
 * existing candidate and completion leases. It is not a declaration cache. */
export function createNativeResourceAdmission(input: {
  readonly gpu: RenderFeatureGpuPrepareSession;
  /** Host frame number; retained domain indexes are pruned between frames. */
  readonly frame: number;
  readonly isActive: () => boolean;
  readonly isScopeActive?: (scope: RenderFeatureWorkScope) => boolean;
  readonly planFailure: () => RenderError;
}): {
  readonly admission: RenderFeatureNativeResourceAdmission;
  readonly prepared: (scope: RenderFeatureWorkScope) => NativePreparedResources | undefined;
  readonly usedScopes: () => Iterable<string>;
  readonly requestsPreparation: () => boolean;
} {
  advanceNativeResourceScopes(input.gpu, input.frame);
  const scopes = new Map<string, OwnedDomainResources>();
  const live = new Set<Owner>();
  const liveScope = (
    key: string,
    parent: NativePreparedResources | undefined,
  ): OwnedDomainResources => {
    const persistent = persistentScope(input.gpu, key, input.frame);
    return {
      computePrograms: new LiveDomainLookup(
        persistent.entries.computePrograms,
        live,
        parent?.computePrograms,
      ),
      buffers: new LiveDomainLookup(persistent.entries.buffers, live, parent?.buffers),
      computeBindings: new LiveDomainLookup(
        persistent.entries.computeBindings,
        live,
        parent?.computeBindings,
      ),
    };
  };
  let preparationRequested = false;
  const programs = new Map<string, { readonly descriptor: object; readonly wait: boolean }>();
  const scopeState = (scope: RenderFeatureWorkScope) => {
    if (!input.isActive()) throw new Error('Native resource admission is outside its plan stage');
    if (input.isScopeActive?.(scope) === false)
      throw new Error('Native resource admission targets a disabled view stage');
    const key = featureScopeKey(scope);
    let state = scopes.get(key);
    if (state === undefined) {
      state = liveScope(key, scope === 'frame' ? undefined : scopes.get('frame'));
      scopes.set(key, state);
    }
    return state;
  };
  return {
    usedScopes: () => scopes.keys(),
    requestsPreparation: () => preparationRequested,
    prepared: (scope) => {
      const key = featureScopeKey(scope);
      let state = scopes.get(key);
      if (state === undefined && scope !== 'frame' && scopes.has('frame')) {
        state = liveScope(key, scopes.get('frame'));
        scopes.set(key, state);
      }
      return state;
    },
    admission: {
      program: (scope, name, descriptor, waitForCompletion) => {
        const state = scopeState(scope);
        preparationRequested ||= waitForCompletion === true;
        const key = featureResourceKey(scope, name);
        const previous = programs.get(key);
        if (
          previous?.descriptor === descriptor &&
          isOwnedRenderFeatureProgramData(descriptor) &&
          (previous.wait || !waitForCompletion)
        )
          return;
        const prepared = input.gpu.prepareProgram(key, descriptor, waitForCompletion);
        if (!prepared.ok) throw prepared.error;
        programs.set(key, { descriptor, wait: waitForCompletion === true });
        state.computePrograms.set(name, prepared.value);
      },
      retain: (scope, token) => {
        const state = scopeState(scope);
        const domain = domains.get(token);
        if (domain?.session !== input.gpu || domain.scope !== featureScopeKey(scope)) return false;
        const retained = input.gpu.retainResourceDomain(domain.gpu);
        if (!retained.ok) throw retained.error;
        if (!retained.value) return false;
        admitDomain(
          persistentScope(input.gpu, domain.scope, input.frame),
          live,
          state,
          token,
          domain.prepared,
        );
        live.add(token);
        return true;
      },
      admit: (scope, resources) => {
        const state = scopeState(scope);
        if (
          resources.some(
            (resource) =>
              (resource.kind !== 'buffer' && resource.kind !== 'compute-bindings') ||
              (resource.kind === 'buffer' &&
                (Object.hasOwn(resource, 'data') || Object.hasOwn(resource, 'uploads'))),
          )
        )
          throw new Error('Native resource domain accepts owned buffers and compute bindings only');
        const owned = prepareDomain(input.gpu, scope, resources, state, input.planFailure);
        const token = {} as RenderFeatureNativeResourceDomain;
        domains.set(token, {
          session: input.gpu,
          scope: featureScopeKey(scope),
          prepared: owned.names,
          gpu: owned.gpu,
        });
        admitDomain(
          persistentScope(input.gpu, featureScopeKey(scope), input.frame),
          live,
          state,
          token,
          owned.names,
        );
        live.add(token);
        return token;
      },
      upload: (scope, name, offset, data) => {
        const reference = scopeState(scope).buffers.get(name);
        if (reference === undefined) throw new Error(`Native upload buffer unavailable: ${name}`);
        const written = input.gpu.writeBuffer(reference, offset, data);
        if (!written.ok) throw written.error;
      },
    },
  };
}
