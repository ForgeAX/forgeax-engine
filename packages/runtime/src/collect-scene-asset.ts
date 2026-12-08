import {
  SceneCollectAssetGuidUnresolvedError,
  SceneCollectEntityRefOutOfClosureError,
} from '@forgeax/engine-assets-runtime';
import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import {
  componentDefinition,
  type Component as EcsComponent,
  type EntityHandle,
  type World,
} from '@forgeax/engine-ecs';
import { classifyEntityField } from '@forgeax/engine-ecs/externalization';
import { componentSchema } from '@forgeax/engine-ecs/internal';
import { readRenderArrayView } from '@forgeax/engine-ecs/projection';
import { SceneInstance } from '@forgeax/engine-render';
import { err, ok, type Result } from '@forgeax/engine-rhi';
import type { MountOverride, SceneInstanceState } from '@forgeax/engine-scene';
import {
  collectSubtree,
  externalizeSceneAsset,
  SCENE_COLLECT_PROFILE,
  sceneEntityAddressKey,
  worldGetSceneAssetForInstance,
  worldGetSceneInstanceState,
} from '@forgeax/engine-scene';
import type {
  Handle,
  LocalEntityId,
  SceneAsset,
  SceneEntity,
  SceneEntityAddress,
} from '@forgeax/engine-types';
import { foldMountOverrides } from './scene-utils/mount-override-fold';

/** The collector needs identity lookup, not an authoring registry implementation. */
export interface SceneAssetGuidLookup {
  guidOf(handle: number): string | undefined;
}

function _isArrayLike(value: unknown): value is ArrayLike<unknown> {
  return Array.isArray(value) || (ArrayBuffer.isView(value) && !(value instanceof DataView));
}

function sharedFieldShape(type: string | undefined): 'scalar' | 'array' | undefined {
  if (type?.startsWith('asset<')) return 'scalar';
  if (type?.startsWith('array<asset<')) return 'array';
  return undefined;
}

function _handleToGuid(
  world: World,
  registry: SceneAssetGuidLookup,
  handle: number,
  field: string,
): Result<string | undefined, SceneCollectAssetGuidUnresolvedError> {
  if (handle === 0) return ok(undefined);
  if (!runtimeAssets(world.assets).resolveAsset(handle as unknown as Handle<string, 'shared'>).ok) {
    return err(new SceneCollectAssetGuidUnresolvedError(field, handle));
  }
  const guid = registry.guidOf(handle);
  return guid === undefined
    ? err(new SceneCollectAssetGuidUnresolvedError(field, handle))
    : ok(guid);
}

function _serializeSharedFieldValue(
  world: World,
  registry: SceneAssetGuidLookup,
  classification: 'scalar' | 'array',
  value: unknown,
  field: string,
): Result<unknown, SceneCollectAssetGuidUnresolvedError> {
  if (classification === 'scalar') {
    return typeof value !== 'number' ? ok(value) : _handleToGuid(world, registry, value, field);
  }
  if (!Array.isArray(value)) return ok(value);
  const mapped: Array<string | number> = [];
  for (const elem of value as ReadonlyArray<unknown>) {
    if (typeof elem !== 'number') {
      mapped.push(elem as number);
      continue;
    }
    const g = _handleToGuid(world, registry, elem, field);
    if (!g.ok) return g;
    mapped.push(g.value ?? 0);
  }
  return ok(mapped);
}

function _serializeOverrideValueHandles(
  world: World,
  registry: SceneAssetGuidLookup,
  ov: MountOverride,
): Result<unknown, SceneCollectAssetGuidUnresolvedError> {
  const comp = world.components.resolve(ov.comp);
  const schema = comp === undefined ? undefined : (componentSchema(comp) as Record<string, string>);
  if (ov.field !== undefined) {
    const classification = schema ? sharedFieldShape(schema[ov.field]) : undefined;
    if (classification === undefined) return ok(ov.value);
    const conv = _serializeSharedFieldValue(world, registry, classification, ov.value, ov.field);
    return conv.ok ? ok(conv.value ?? 0) : conv;
  }
  if (typeof ov.value !== 'object' || ov.value === null || Array.isArray(ov.value)) {
    return ok(ov.value);
  }
  const src = ov.value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const fieldName of Object.keys(src)) {
    const classification = schema ? sharedFieldShape(schema[fieldName]) : undefined;
    if (classification === undefined) {
      out[fieldName] = src[fieldName];
      continue;
    }
    const conv = _serializeSharedFieldValue(
      world,
      registry,
      classification,
      src[fieldName],
      fieldName,
    );
    if (!conv.ok) return conv;
    if (classification === 'scalar' && conv.value === undefined) continue;
    out[fieldName] = conv.value;
  }
  return ok(out);
}

type SceneInstanceOverride = {
  readonly target: readonly [string, ...string[]];
  readonly components: Record<string, Record<string, unknown>>;
};
type SceneStateInfo = {
  readonly root: number;
  readonly state: SceneInstanceState;
  readonly mapping: Uint32Array;
};

function sceneStates(world: World) {
  const sceneInstanceToken = world.components.resolve('SceneInstance');
  const stateByRoot = new Map<number, SceneStateInfo>();
  if (sceneInstanceToken !== undefined) {
    const queryResult = world.query({ read: [SceneInstance] });
    if (queryResult.ok) {
      for (const row of queryResult.value) {
        const stateResult = worldGetSceneInstanceState(world, row.entity);
        if (!stateResult.ok) continue;
        const mapping = readRenderArrayView(
          world,
          row.entity,
          SceneInstance,
          'mapping',
        ) as Uint32Array;
        stateByRoot.set(row.entity, {
          root: row.entity as number,
          state: stateResult.value,
          mapping,
        });
      }
    }
  }
  return stateByRoot;
}

function sceneParents(
  world: World,
  childOfToken: EcsComponent | undefined,
  stateByRoot: ReadonlyMap<number, SceneStateInfo>,
) {
  const parentByChildRoot = new Map<number, SceneStateInfo>();
  // Only immediate keys can name a child's current carrier; nested paths cannot.
  // Match in state iteration order, including children reparented after instantiation.
  const childrenByCarrier = new Map<number, SceneStateInfo[]>();
  for (const child of stateByRoot.values()) {
    if (child.state.instanceKey === undefined) continue;
    const carrier = parentRawOf(world, childOfToken, child.root);
    if (carrier === undefined) continue;
    const children = childrenByCarrier.get(carrier);
    if (children === undefined) childrenByCarrier.set(carrier, [child]);
    else children.push(child);
  }
  if (childrenByCarrier.size > 0) {
    for (const parent of stateByRoot.values()) {
      for (const [slot, key] of parent.state.keyByLocalId) {
        const carrier = parent.mapping[slot];
        if (carrier === undefined) continue;
        const children = childrenByCarrier.get(carrier);
        if (children === undefined) continue;
        for (const child of children) {
          if (child.state.instanceKey === key && !parentByChildRoot.has(child.root))
            parentByChildRoot.set(child.root, parent);
        }
      }
    }
  }

  return parentByChildRoot;
}

function stateSlotAddress(info: SceneStateInfo, slot: number): SceneEntityAddress | undefined {
  const key = info.state.keyByLocalId.get(slot);
  if (key !== undefined) return key;
  const raw = info.mapping[slot];
  return raw === undefined ? undefined : info.state.entityAddresses.get(raw as EntityHandle);
}

function scopedAddress(
  prefix: readonly string[],
  relative: SceneEntityAddress,
): SceneEntityAddress {
  if (typeof relative === 'string') {
    return prefix.length === 0
      ? relative
      : [...(prefix as readonly [string, ...string[]]), relative];
  }
  return [...prefix, ...relative] as [string, ...string[]];
}

function collectEntityAddresses(
  world: World,
  closure: CollectClosure,
  ownedEntities: readonly number[],
) {
  const { visited, memberOrigin } = closure;
  const stateByRoot = sceneStates(world);
  const parentByChildRoot = sceneParents(world, closure.childOf, stateByRoot);
  const statePrefixMemo = new Map<number, readonly string[]>();
  const statePrefix = (info: SceneStateInfo): readonly string[] => {
    const cached = statePrefixMemo.get(info.root);
    if (cached !== undefined) return cached;
    const chain: SceneStateInfo[] = [];
    const seen = new Set<number>();
    let current: SceneStateInfo | undefined = info;
    let prefix: readonly string[] = [];
    while (current !== undefined && !seen.has(current.root)) {
      const memo = statePrefixMemo.get(current.root);
      if (memo !== undefined) {
        prefix = memo;
        break;
      }
      if (current.state.instanceKey === undefined) {
        statePrefixMemo.set(current.root, prefix);
        break;
      }
      seen.add(current.root);
      chain.push(current);
      current = parentByChildRoot.get(current.root);
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      const item = chain[i] as SceneStateInfo;
      prefix = [...prefix, item.state.instanceKey as string];
      statePrefixMemo.set(item.root, prefix);
    }
    return prefix;
  };

  const rawToAddress = new Map<number, SceneEntityAddress>();
  const orderedStates = [...stateByRoot.values()].sort(
    (a, b) => statePrefix(a).length - statePrefix(b).length,
  );
  for (const info of orderedStates) {
    const prefix = statePrefix(info);
    for (let slot = 0; slot < info.mapping.length; slot += 1) {
      const raw = info.mapping[slot];
      if (raw === undefined || raw === 0xffffffff || !visited.has(raw)) continue;
      if (rawToAddress.has(raw)) continue;
      const address = stateSlotAddress(info, slot);
      if (address !== undefined) rawToAddress.set(raw, scopedAddress(prefix, address));
    }
  }
  for (const [raw, origin] of memberOrigin) {
    if (!visited.has(raw) || rawToAddress.has(raw)) continue;
    const child = stateByRoot.get(origin.anchorRaw);
    if (child === undefined) continue;
    const address = stateSlotAddress(child, origin.memberLocalId);
    if (address !== undefined) rawToAddress.set(raw, scopedAddress(statePrefix(child), address));
  }

  const generatedKeys = new Set<string>();
  const keyForOwnedRaw = new Map<number, string>();
  for (let index = 0; index < ownedEntities.length; index += 1) {
    const raw = ownedEntities[index] as number;
    const known = rawToAddress.get(raw);
    let key = typeof known === 'string' ? known : undefined;
    if (key === undefined || key.length === 0 || generatedKeys.has(key)) {
      const base = `entity-${index}`;
      key = base;
      let suffix = 1;
      while (generatedKeys.has(key)) key = `${base}-${suffix++}`;
    }
    generatedKeys.add(key);
    keyForOwnedRaw.set(raw, key);
    rawToAddress.set(raw, key);
  }

  return {
    parentByChildRoot,
    stateByRoot,
    keyForOwnedRaw,
    rawToAddress,
    top: orderedStates.find((info) => statePrefix(info).length === 0),
  };
}

function mountOverrideCandidates(
  parent: SceneStateInfo | undefined,
  mount: CollectedMount,
): readonly MountOverride[] {
  const memberFirst = mount.memberFirst;
  const candidates: MountOverride[] = [];
  if (parent !== undefined) {
    for (const override of parent.state.mountTimeOverrides) {
      const localId = override.localId as number;
      if (localId >= memberFirst && localId < memberFirst + mount.totalSlots)
        candidates.push(override);
    }
    for (const [localId, records] of parent.state.overrides) {
      const numeric = localId as number;
      if (numeric < memberFirst || numeric >= memberFirst + mount.totalSlots) continue;
      for (const record of records.values()) {
        candidates.push({
          localId,
          comp: record.comp,
          ...(record.field === undefined ? {} : { field: record.field }),
          value: record.value,
        });
      }
    }
  }
  return candidates.length > 0 ? candidates : (mount.overrides ?? []);
}

function collectKeyedSceneAsset(
  rows: Pick<RowCollector, 'world' | 'registry' | 'closure'>,
  layout: CollectLayout,
  mounts: readonly CollectedMount[],
): Result<SceneAsset, CollectError> {
  const { world, registry, closure } = rows;
  const childOfToken = closure.childOf;
  const { ownedEntities } = layout;
  const { parentByChildRoot, stateByRoot, keyForOwnedRaw, rawToAddress, top } =
    collectEntityAddresses(world, closure, ownedEntities);
  const slotAddress = (slot: number): SceneEntityAddress | undefined => {
    if (slot >= 0 && slot < ownedEntities.length) {
      const raw = ownedEntities[slot];
      const key = raw === undefined ? undefined : keyForOwnedRaw.get(raw);
      return key;
    }
    const anchor = mounts[slot - ownedEntities.length];
    if (anchor !== undefined) {
      const child = stateByRoot.get(anchor.entityRaw);
      const key = child?.state.instanceKey;
      if (key !== undefined) return key;
    }
    for (const mount of mounts) {
      const first = mount.memberFirst;
      if (slot < first || slot >= first + mount.totalSlots) continue;
      const child = stateByRoot.get(mount.entityRaw);
      const mountKey = child?.state.instanceKey;
      if (child === undefined || mountKey === undefined) return undefined;
      const address = stateSlotAddress(child, slot - first);
      if (address === undefined) return undefined;
      return scopedAddress([mountKey], address);
    }
    if (top !== undefined) {
      const address = stateSlotAddress(top, slot);
      if (address !== undefined) {
        return scopedAddress([], address);
      }
    }
    return undefined;
  };

  function mapEntityValue(
    entity: number,
    field: string,
    value: unknown,
    isArray: boolean,
    resolve: (slot: number) => SceneEntityAddress | undefined,
  ): Result<unknown, SceneCollectEntityRefOutOfClosureError> {
    const convert = (item: unknown) => {
      const address = typeof item === 'number' ? resolve(item) : undefined;
      return address === undefined
        ? err(new SceneCollectEntityRefOutOfClosureError(entity, field, Number(item)))
        : ok(address);
    };
    if (!isArray) return value === null ? ok(null) : convert(value);
    if (!Array.isArray(value))
      return err(new SceneCollectEntityRefOutOfClosureError(entity, field, -1));
    const addresses: SceneEntityAddress[] = [];
    for (const item of value) {
      const address = convert(item);
      if (!address.ok) return address;
      addresses.push(address.value);
    }
    return ok(addresses);
  }

  const carrierComponents = (
    entity: number,
    mount: CollectedMount,
  ): Result<Record<string, Record<string, unknown>>, CollectError> => {
    const components = mount.components ?? {};
    const fields = components.Transform;
    const token = world.components.resolve('Transform');
    if (fields !== undefined && token !== undefined) {
      for (const [name, value] of Object.entries(fields)) {
        const kind = classifyEntityField(token, name);
        if (kind === null) continue;
        const converted = mapEntityValue(
          entity,
          `Transform.${name}`,
          value,
          kind.isArray,
          slotAddress,
        );
        if (!converted.ok) return converted;
        fields[name] = converted.value;
      }
    }
    return ok(components);
  };

  const entities: Record<string, SceneEntity> = {};
  const registeredComps = world.components.entries();
  let addressError: SceneCollectEntityRefOutOfClosureError | undefined;
  const collector: RowCollector = {
    ...rows,
    resolveEntity(entity, component, field, target) {
      const owned = keyForOwnedRaw.get(target);
      if (owned !== undefined) return ok(owned);
      const slot = resolveCollectedLocalId(closure, layout, mounts, target);
      if (slot === undefined)
        return err(new SceneCollectEntityRefOutOfClosureError(entity, field, target));
      const address = slotAddress(slot);
      // Live closure and asset failures take precedence over keyed address failures.
      if (address === undefined)
        addressError ??= new SceneCollectEntityRefOutOfClosureError(
          entity,
          `${component}.${field}`,
          slot,
        );
      return ok(address);
    },
  };
  for (const raw of ownedEntities) {
    const components: Record<string, Record<string, unknown>> = {};
    for (const [name, component] of registeredComps) {
      const row = collectComponentRow(collector, raw, name, component);
      if (!row.ok) return row;
      if (row.value !== undefined) components[name] = row.value;
    }
    entities[keyForOwnedRaw.get(raw) as string] = { components };
  }
  if (addressError !== undefined) return err(addressError);

  const convertOverrideValue = (
    entityRaw: number,
    componentName: string,
    fieldName: string | undefined,
    value: unknown,
  ): Result<unknown, CollectError> => {
    const token = world.components.resolve(componentName);
    if (token === undefined) return ok(value);
    const schema = componentSchema(token) as Record<string, string>;
    const convertFields = (field: string, fieldValue: unknown): Result<unknown, CollectError> => {
      const kind = classifyEntityField(token as EcsComponent, field);
      if (kind === null) {
        const sharedType = schema[field];
        const shared = sharedFieldShape(sharedType);
        if (shared === undefined) return ok(fieldValue);
        return _serializeSharedFieldValue(world, registry, shared, fieldValue, field);
      }
      if (kind.isArray && !Array.isArray(fieldValue)) return ok(fieldValue);
      return mapEntityValue(
        entityRaw,
        `${componentName}.${field}`,
        fieldValue,
        kind.isArray,
        (item) => rawToAddress.get(item) ?? slotAddress(item),
      );
    };
    if (fieldName !== undefined) return convertFields(fieldName, value);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return ok(value);
    const result: Record<string, unknown> = {};
    for (const [field, fieldValue] of Object.entries(value as Record<string, unknown>)) {
      const converted = convertFields(field, fieldValue);
      if (!converted.ok) return converted;
      result[field] = converted.value;
    }
    return ok(result);
  };

  const declarationOverrides = (
    parent: SceneStateInfo | undefined,
    child: SceneStateInfo | undefined,
    mount: CollectedMount,
  ): Result<readonly SceneInstanceOverride[] | undefined, CollectError> => {
    const memberFirst = mount.memberFirst as number;
    const candidates = mountOverrideCandidates(parent, mount);
    if (candidates.length === 0 || child === undefined) return ok(undefined);
    const byTarget = new Map<string, SceneInstanceOverride>();
    for (const override of candidates) {
      const localId = override.localId as number;
      const address = stateSlotAddress(child, localId - memberFirst);
      if (address === undefined) {
        return err(
          new SceneCollectEntityRefOutOfClosureError(
            mount.entityRaw,
            'instance.override.target',
            localId,
          ),
        );
      }
      const converted = convertOverrideValue(
        mount.entityRaw,
        override.comp,
        override.field,
        override.value,
      );
      if (!converted.ok) return converted;
      const target: [string, ...string[]] = typeof address === 'string' ? [address] : [...address];
      const targetKey = JSON.stringify(target);
      let result = byTarget.get(targetKey);
      if (result === undefined) {
        result = { target, components: {} };
        byTarget.set(targetKey, result);
      }
      if (!Object.hasOwn(result.components, override.comp)) result.components[override.comp] = {};
      const existing = result.components[override.comp] as Record<string, unknown>;
      if (
        override.field === undefined &&
        typeof converted.value === 'object' &&
        converted.value !== null
      ) {
        Object.assign(existing, converted.value as Record<string, unknown>);
      } else if (override.field !== undefined) {
        existing[override.field] = converted.value;
      }
    }
    return ok([...byTarget.values()]);
  };

  for (const [index, mount] of mounts.entries()) {
    const child = stateByRoot.get(mount.entityRaw);
    const parent = child === undefined ? undefined : parentByChildRoot.get(child.root);
    const instanceKey = child?.state.instanceKey ?? `instance-${index}`;
    const carrierRaw = parentRawOf(world, childOfToken, mount.entityRaw);
    const converted = carrierComponents(carrierRaw ?? mount.entityRaw, mount);
    if (!converted.ok) return converted;
    if (mount.parent !== undefined) {
      const parentAddress = slotAddress(mount.parent as number);
      if (parentAddress === undefined) {
        return err(
          new SceneCollectEntityRefOutOfClosureError(
            carrierRaw ?? mount.entityRaw,
            'ChildOf.parent',
            mount.parent as number,
          ),
        );
      }
      converted.value.ChildOf = { parent: parentAddress };
    }
    const overrides = declarationOverrides(parent, child, mount);
    if (!overrides.ok) return overrides;
    entities[instanceKey] = {
      components: converted.value,
      instance: {
        source: mount.sourceGuid,
        ...(overrides.value === undefined ? {} : { overrides: overrides.value }),
      },
    };
  }

  return ok({ kind: 'scene', entities });
}

// serializeSceneAssetToPack — emits the current Pack v2/local-artifact envelope.
export function serializeSceneAssetToPack(
  sceneAsset: SceneAsset,
  components: ReadonlyMap<string, EcsComponent>,
  guid?: string,
): Result<Record<string, unknown>, SceneCollectAssetGuidUnresolvedError> {
  const externalized = externalizeSceneAsset(sceneAsset, (componentName) => {
    const component = components.get(componentName);
    return component === undefined ? undefined : componentSchema(component);
  });
  if (!externalized.ok) {
    const value = externalized.error.value;
    return err(
      new SceneCollectAssetGuidUnresolvedError(
        externalized.error.field,
        typeof value === 'string' || typeof value === 'number' ? value : String(value),
      ),
    );
  }
  return ok({
    schemaVersion: '2.0.0',
    kind: 'internal-text-package',
    assets: [
      {
        guid: guid ?? crypto.randomUUID(),
        kind: 'scene',
        payload: externalized.value.payload,
        refs: externalized.value.refs.map((reference) => reference.guid),
        artifacts: {},
      },
    ],
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
// rootsToSceneAsset — with M2 mount-collapse
// ═══════════════════════════════════════════════════════════════════════════════

type MemberOrigin = { anchorRaw: number; memberLocalId: number };
type NonRootAnchor = { entityRaw: number; sourceGuid: string; totalSlots: number };
type CollectError = SceneCollectEntityRefOutOfClosureError | SceneCollectAssetGuidUnresolvedError;

/** The BFS closure of the roots and how each entity in it is classified. */
interface CollectClosure {
  readonly visited: Set<number>;
  readonly rootRawSet: ReadonlySet<number>;
  /** Surviving SceneInstance anchors; inner anchors are folded away. */
  readonly anchorEntities: Set<number>;
  /** Instance members, keyed by raw handle; its key set is the member set. */
  readonly memberOrigin: Map<number, MemberOrigin>;
  readonly childOf: EcsComponent | undefined;
}

/** Owned/mount slot layout of the collected scene. */
interface CollectLayout {
  readonly ownedEntities: readonly number[];
  readonly entityToLocalId: ReadonlyMap<number, number>;
  /** anchorRaw -> carrierRaw for absorbed mount carriers. */
  readonly carrierForAnchor: ReadonlyMap<number, number>;
  /** carrierRaw -> anchorRaw for absorbed mount carriers. */
  readonly carrierToAnchor: ReadonlyMap<number, number>;
  /** Mount i belongs to nonRootAnchors[i]; its localId is ownedCount + i. */
  readonly mountIndexByAnchor: ReadonlyMap<number, number>;
}

function parentRawOf(
  world: World,
  childOf: EcsComponent | undefined,
  raw: number,
): number | undefined {
  if (childOf === undefined) return undefined;
  const parent = world.get(raw as EntityHandle, childOf as EcsComponent<string>);
  return parent.ok
    ? ((parent.value as Record<string, unknown>).parent as number | undefined)
    : undefined;
}

function claimMember(
  closure: CollectClosure,
  memberRaw: number,
  anchorRaw: number,
  memberLocalId: number,
): void {
  const { visited, anchorEntities, memberOrigin } = closure;
  if (visited.has(memberRaw) && !anchorEntities.has(memberRaw) && !memberOrigin.has(memberRaw)) {
    memberOrigin.set(memberRaw, { anchorRaw, memberLocalId });
  }
}

function classifyAnchorMembers(world: World, closure: CollectClosure): void {
  for (const er of [...closure.anchorEntities].sort((a, b) => a - b)) {
    if (closure.rootRawSet.has(er)) continue;
    const sr = worldGetSceneInstanceState(world, er as EntityHandle);
    if (!sr.ok) continue;
    const retainedState = sr.value;
    for (const [me, lid] of retainedState.entityToLocalId) {
      claimMember(closure, me as number, er, lid as number);
    }
    for (const [localId, key] of retainedState.keyByLocalId) {
      const member = retainedState.bindings.get(sceneEntityAddressKey(key));
      if (member !== undefined) claimMember(closure, member as number, er, localId);
    }
  }
}

function foldNestedAnchors(world: World, closure: CollectClosure): void {
  const { anchorEntities, memberOrigin, rootRawSet } = closure;
  for (const anchorRaw of [...anchorEntities]) {
    if (rootRawSet.has(anchorRaw) || memberOrigin.has(anchorRaw)) continue;
    const carrierRaw = parentRawOf(world, closure.childOf, anchorRaw);
    const origin = carrierRaw === undefined ? undefined : memberOrigin.get(carrierRaw);
    if (origin !== undefined) memberOrigin.set(anchorRaw, origin);
  }
  for (const er of anchorEntities) {
    if (memberOrigin.has(er) && !rootRawSet.has(er)) anchorEntities.delete(er);
  }
}

// Folded members use the first surviving anchor's slot for the mapped entity.
function rebaseFoldedMembers(world: World, closure: CollectClosure): void {
  let surviving: Map<number, MemberOrigin> | undefined;
  for (const [raw, origin] of closure.memberOrigin) {
    if (closure.anchorEntities.has(origin.anchorRaw)) continue;
    if (surviving === undefined) {
      surviving = new Map();
      for (const anchor of closure.anchorEntities) {
        if (closure.rootRawSet.has(anchor)) continue;
        const mapping = readRenderArrayView(
          world,
          anchor as EntityHandle,
          SceneInstance,
          'mapping',
        );
        if (mapping === undefined) continue;
        for (let slot = 0; slot < mapping.length; slot++) {
          const entity = mapping[slot] as number;
          if (!surviving.has(entity))
            surviving.set(entity, { anchorRaw: anchor, memberLocalId: slot });
        }
      }
    }
    const original = readRenderArrayView(
      world,
      origin.anchorRaw as EntityHandle,
      SceneInstance,
      'mapping',
    );
    const mappedRaw = original === undefined ? raw : original[origin.memberLocalId];
    const rebased = mappedRaw === undefined ? undefined : surviving.get(mappedRaw);
    if (rebased !== undefined) closure.memberOrigin.set(raw, rebased);
  }
}

// ── Steps 1 and 1.5: BFS closure, then mount-collapse anchor classification ──
function classifyCollectClosure(world: World, roots: readonly EntityHandle[]): CollectClosure {
  const visited = new Set<number>();
  for (const root of roots) collectSubtree(world, root, visited);
  const rootRawSet = new Set<number>();
  for (const r of roots) rootRawSet.add(r as number);
  const anchorEntities = new Set<number>();
  for (const er of visited) {
    if (world.hasComponent(er as EntityHandle, SceneInstance)) anchorEntities.add(er);
  }
  const closure: CollectClosure = {
    visited,
    rootRawSet,
    anchorEntities,
    memberOrigin: new Map(),
    childOf: world.components.resolve('ChildOf'),
  };
  classifyAnchorMembers(world, closure);
  foldNestedAnchors(world, closure);
  rebaseFoldedMembers(world, closure);
  return closure;
}

const MOUNT_CARRIER_COMPONENTS = new Set([
  'Transform',
  'GlobalTransform',
  'Children',
  'ChildOf',
  'Entity',
]);

/** Whether `p` carries only the structural components `_spawnMountEntity` leaves. */
function hasOnlyCarrierComponents(world: World, p: number): boolean {
  for (const [compName, compToken] of world.components.entries()) {
    if (MOUNT_CARRIER_COMPONENTS.has(compName)) continue;
    if (world.get(p as EntityHandle, compToken as EcsComponent<string>).ok) return false;
  }
  return true;
}

/** Whether `anchorRaw` is the sole visited child of `p` (true when `p` lists no children). */
function hasSoleVisitedChild(
  world: World,
  closure: CollectClosure,
  p: number,
  anchorRaw: number,
): boolean {
  const childrenTk = world.components.resolve('Children');
  if (!childrenTk) return true;
  const cr = world.get(p as EntityHandle, childrenTk as EcsComponent<string>);
  if (!cr.ok) return true;
  const kids = (cr.value as { entities?: ArrayLike<number> }).entities;
  if (!kids) return true;
  let visitedKidCount = 0;
  let sawAnchor = false;
  for (let i = 0; i < kids.length; i++) {
    const k = kids[i] as number;
    if (!closure.visited.has(k)) continue;
    visitedKidCount += 1;
    if (k === anchorRaw) sawAnchor = true;
  }
  return sawAnchor && visitedKidCount === 1;
}

function isMountCarrier(
  world: World,
  closure: CollectClosure,
  p: number,
  anchorRaw: number,
): boolean {
  if (closure.rootRawSet.has(p)) return false;
  if (closure.anchorEntities.has(p) || closure.memberOrigin.has(p)) return false;
  if (!closure.visited.has(p)) return false;
  return hasOnlyCarrierComponents(world, p) && hasSoleVisitedChild(world, closure, p, anchorRaw);
}

function absorbMountCarriers(
  world: World,
  closure: CollectClosure,
): { carrierForAnchor: Map<number, number>; carrierToAnchor: Map<number, number> } {
  const carrierForAnchor = new Map<number, number>();
  const carrierToAnchor = new Map<number, number>();
  for (const anchorRaw of [...closure.anchorEntities].sort((a, b) => a - b)) {
    if (!closure.anchorEntities.has(anchorRaw) || closure.rootRawSet.has(anchorRaw)) continue;
    const pRaw = parentRawOf(world, closure.childOf, anchorRaw);
    if (
      pRaw !== undefined &&
      !carrierToAnchor.has(pRaw) &&
      isMountCarrier(world, closure, pRaw, anchorRaw)
    ) {
      carrierForAnchor.set(anchorRaw, pRaw);
      carrierToAnchor.set(pRaw, anchorRaw);
    }
  }
  return { carrierForAnchor, carrierToAnchor };
}

function ownedEntitiesOf(
  orderedEntities: Iterable<number>,
  closure: CollectClosure,
  carrierToAnchor: ReadonlyMap<number, number>,
): number[] {
  const ownedEntities: number[] = [];
  for (const er of orderedEntities) {
    if (carrierToAnchor.has(er)) continue;
    if (closure.rootRawSet.has(er) && closure.anchorEntities.has(er)) continue;
    if (!closure.anchorEntities.has(er) && !closure.memberOrigin.has(er)) ownedEntities.push(er);
  }
  return ownedEntities;
}

function resolveNonRootAnchor(
  registry: SceneAssetGuidLookup,
  world: World,
  er: number,
): Result<NonRootAnchor, SceneCollectAssetGuidUnresolvedError> {
  const unresolved = (handle: string | number) =>
    err(new SceneCollectAssetGuidUnresolvedError('SceneInstance.source', handle));
  const sh = worldGetSceneAssetForInstance(world, er as EntityHandle);
  if (!sh.ok) return unresolved(sh.error as unknown as number);
  if (
    !runtimeAssets(world.assets).resolveAsset<SceneAsset>(
      sh.value as unknown as Handle<string, 'shared'>,
    ).ok
  ) {
    return unresolved(sh.value as number);
  }
  const sourceGuid = registry.guidOf(sh.value);
  if (sourceGuid === undefined) return unresolved(sh.value as number);
  const sr = worldGetSceneInstanceState(world, er as EntityHandle);
  if (!sr.ok) return unresolved('state');
  return ok({ entityRaw: er, sourceGuid, totalSlots: sr.value.totalSlots });
}

// Build non-root anchor info + resolve GUIDs, sorted by BFS order.
function resolveNonRootAnchors(
  registry: SceneAssetGuidLookup,
  world: World,
  closure: CollectClosure,
): Result<NonRootAnchor[], SceneCollectAssetGuidUnresolvedError> {
  const nonRootAnchors: NonRootAnchor[] = [];
  for (const er of closure.anchorEntities) {
    if (closure.rootRawSet.has(er)) continue;
    const anchor = resolveNonRootAnchor(registry, world, er);
    if (!anchor.ok) return anchor;
    nonRootAnchors.push(anchor.value);
  }
  return ok(nonRootAnchors);
}

function mountParentLocalId(
  world: World,
  closure: CollectClosure,
  layout: CollectLayout,
  anchorRaw: number,
): number | undefined {
  const carrierRaw = layout.carrierForAnchor.get(anchorRaw);
  const pRaw = parentRawOf(world, closure.childOf, carrierRaw ?? anchorRaw);
  if (pRaw === undefined) return undefined;
  const owned = layout.entityToLocalId.get(pRaw);
  if (owned !== undefined) return owned;
  const mo = closure.memberOrigin.get(pRaw);
  const ai = mo === undefined ? undefined : layout.mountIndexByAnchor.get(mo.anchorRaw);
  return ai === undefined ? undefined : layout.ownedEntities.length + ai;
}

function carrierMountComponents(
  world: World,
  carrierRaw: number | undefined,
): Record<string, Record<string, unknown>> | undefined {
  const transformTk = world.components.resolve('Transform');
  if (carrierRaw === undefined || !transformTk) return undefined;
  const tr = world.get(carrierRaw as EntityHandle, transformTk as EcsComponent<string>);
  if (!tr.ok) return undefined;
  return {
    Transform: Object.fromEntries(
      Object.entries(tr.value as Record<string, unknown>).map(([key, value]) => [
        key,
        _isArrayLike(value) ? Array.from(value) : value,
      ]),
    ),
  };
}

function rebasedMountOverrides(
  world: World,
  registry: SceneAssetGuidLookup,
  anchorRaw: number,
  memberFirst: number,
): Result<MountOverride[] | undefined, SceneCollectAssetGuidUnresolvedError> {
  const foldStateRes = worldGetSceneInstanceState(world, anchorRaw as EntityHandle);
  if (!foldStateRes.ok) return ok(undefined);
  const rawOverrides = foldMountOverrides(world, foldStateRes.value);
  if (rawOverrides.length === 0) return ok(undefined);
  const mountOverrides: MountOverride[] = [];
  for (const ov of rawOverrides) {
    const convRes = _serializeOverrideValueHandles(world, registry, ov);
    if (!convRes.ok) return convRes;
    mountOverrides.push({
      ...ov,
      localId: (memberFirst + (ov.localId as number)) as LocalEntityId,
      value: convRes.value,
    });
  }
  return ok(mountOverrides);
}

interface CollectedMount extends NonRootAnchor {
  readonly memberFirst: number;
  readonly parent: number | undefined;
  readonly components: Record<string, Record<string, unknown>> | undefined;
  readonly overrides: readonly MountOverride[] | undefined;
}

function collectMounts(
  world: World,
  registry: SceneAssetGuidLookup,
  closure: CollectClosure,
  layout: CollectLayout,
  anchors: readonly NonRootAnchor[],
): Result<CollectedMount[], SceneCollectAssetGuidUnresolvedError> {
  const mounts: CollectedMount[] = [];
  let memberFirst = layout.ownedEntities.length + anchors.length;
  for (const anchor of anchors) {
    const parent = mountParentLocalId(world, closure, layout, anchor.entityRaw);
    const components = carrierMountComponents(world, layout.carrierForAnchor.get(anchor.entityRaw));
    const overrides = rebasedMountOverrides(world, registry, anchor.entityRaw, memberFirst);
    if (!overrides.ok) return overrides;
    mounts.push({ ...anchor, parent, components, memberFirst, overrides: overrides.value });
    memberFirst += anchor.totalSlots;
  }
  return ok(mounts);
}

function resolveCollectedLocalId(
  closure: CollectClosure,
  layout: CollectLayout,
  outMounts: readonly CollectedMount[],
  t: number,
): number | undefined {
  const ownedCount = layout.ownedEntities.length;
  const mountIndex = layout.mountIndexByAnchor.get(layout.carrierToAnchor.get(t) ?? t);
  if (mountIndex !== undefined) return ownedCount + mountIndex;
  const mo = closure.memberOrigin.get(t);
  const owner = mo === undefined ? undefined : layout.mountIndexByAnchor.get(mo.anchorRaw);
  const ownerMount = owner === undefined ? undefined : outMounts[owner];
  return mo === undefined || ownerMount === undefined
    ? undefined
    : (ownerMount.memberFirst as number) + mo.memberLocalId;
}

/** Shared state of the Step 4 row builder for one collect call. */
interface RowCollector {
  readonly world: World;
  readonly registry: SceneAssetGuidLookup;
  readonly closure: CollectClosure;
  resolveEntity(
    entity: number,
    component: string,
    field: string,
    target: number,
  ): Result<SceneEntityAddress | undefined, SceneCollectEntityRefOutOfClosureError>;
}

function remapEntityField(
  rows: RowCollector,
  entity: number,
  component: string,
  field: string,
  isArray: boolean,
  value: unknown,
): Result<
  SceneEntityAddress | SceneEntityAddress[] | undefined,
  SceneCollectEntityRefOutOfClosureError
> {
  if (isArray) {
    const addresses: SceneEntityAddress[] = [];
    for (const target of value as Iterable<number>) {
      const address = rows.resolveEntity(entity, component, field, target);
      if (!address.ok) return address;
      if (address.value !== undefined) addresses.push(address.value);
    }
    return ok(addresses);
  }
  // The synthetic root has no authored counterpart. Nullable entity fields also omit their reference.
  if (
    value === null ||
    (typeof value === 'number' &&
      rows.closure.rootRawSet.has(value) &&
      rows.closure.anchorEntities.has(value))
  )
    return ok(undefined);
  return rows.resolveEntity(entity, component, field, value as number);
}

function serializeValueField(
  rows: RowCollector,
  fieldType: string | undefined,
  fieldName: string,
  rawValue: unknown,
): Result<unknown, SceneCollectAssetGuidUnresolvedError> {
  const normalized = _isArrayLike(rawValue) ? Array.from(rawValue) : rawValue;
  const sharedClass = sharedFieldShape(fieldType);
  return sharedClass === undefined
    ? ok(normalized)
    : _serializeSharedFieldValue(rows.world, rows.registry, sharedClass, normalized, fieldName);
}

function collectComponentRow(
  rows: RowCollector,
  entityRaw: number,
  compName: string,
  comp: EcsComponent,
): Result<Record<string, unknown> | undefined, CollectError> {
  const collectProfile = SCENE_COLLECT_PROFILE;
  const definition = componentDefinition(comp);
  if (!collectProfile.includeComponent(compName, definition.policy.transient === true))
    return ok(undefined);
  if (rows.closure.rootRawSet.has(entityRaw) && compName === 'ChildOf') return ok(undefined);
  if (!rows.world.hasComponent(entityRaw as EntityHandle, comp)) return ok(undefined);
  const valRes = rows.world.get(entityRaw as EntityHandle, comp);
  if (!valRes.ok) return ok(undefined);
  const val = valRes.value as Record<string, unknown>;
  const { schema, fieldNames } = definition;
  if (fieldNames.length === 0) return ok({});
  const fieldValues: Record<string, unknown> = {};
  for (const fieldName of fieldNames) {
    const rawValue = val[fieldName];
    if (rawValue === undefined) continue;
    if (
      !collectProfile.includeField(
        compName,
        fieldName,
        definition.fields[fieldName]?.transient === true,
      )
    )
      continue;
    const entityKind = classifyEntityField(comp, fieldName);
    const converted =
      entityKind === null
        ? serializeValueField(rows, schema[fieldName], fieldName, rawValue)
        : remapEntityField(rows, entityRaw, compName, fieldName, entityKind.isArray, rawValue);
    if (!converted.ok) return converted;
    if (converted.value !== undefined) fieldValues[fieldName] = converted.value;
  }
  return ok(Object.keys(fieldValues).length > 0 ? fieldValues : undefined);
}

/**
 * Collect a forest of entity subtrees into a self-contained SceneAsset.
 *
 * M2 mount-collapse: entities carrying SceneInstance that are NOT roots
 * are folded into mount entries. Root anchors have their SceneInstance
 * row stripped without producing a self-mount. Member classification
 * filter (not subtree pruning): graft entities under members survive as owned.
 */
export function rootsToSceneAsset(
  registry: SceneAssetGuidLookup,
  world: World,
  roots: EntityHandle[],
): Result<SceneAsset, CollectError> {
  const closure = classifyCollectClosure(world, roots);
  if (closure.visited.size === 0) return ok({ kind: 'scene', entities: {} });
  const { carrierForAnchor, carrierToAnchor } = absorbMountCarriers(world, closure);
  const ownedEntities = ownedEntitiesOf(closure.visited, closure, carrierToAnchor);
  const entityToLocalId = new Map<number, number>();
  for (let i = 0; i < ownedEntities.length; i++) {
    const e = ownedEntities[i];
    if (e !== undefined) entityToLocalId.set(e, i);
  }
  const nonRootAnchors = resolveNonRootAnchors(registry, world, closure);
  if (!nonRootAnchors.ok) return nonRootAnchors;
  const mountIndexByAnchor = new Map<number, number>();
  for (const [index, anchor] of nonRootAnchors.value.entries()) {
    mountIndexByAnchor.set(anchor.entityRaw, index);
  }
  const layout: CollectLayout = {
    ownedEntities,
    entityToLocalId,
    carrierForAnchor,
    carrierToAnchor,
    mountIndexByAnchor,
  };
  const outMounts = collectMounts(world, registry, closure, layout, nonRootAnchors.value);
  if (!outMounts.ok) return outMounts;
  return collectKeyedSceneAsset({ world, registry, closure }, layout, outMounts.value);
}
