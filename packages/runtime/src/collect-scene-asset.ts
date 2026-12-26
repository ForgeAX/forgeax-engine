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
import type { SceneInstanceState } from '@forgeax/engine-scene';
import {
  collectSubtree,
  externalizeSceneAsset,
  SCENE_COLLECT_PROFILE,
  sceneEntityAddressKey,
  worldGetSceneAssetForInstance,
  worldGetSceneInstanceState,
} from '@forgeax/engine-scene';
import type { Handle, SceneAsset, SceneEntity, SceneEntityAddress } from '@forgeax/engine-types';
import { err, ok, type Result } from '@forgeax/engine-types';
import { createRandomUuid } from '@forgeax/engine-types/internal/random-uuid';
import { foldMountOverrides, type KeyedMountOverride } from './scene-utils/mount-override-fold';

/** The collector needs identity lookup, not an authoring registry implementation. */
export interface SceneAssetGuidLookup {
  guidOf(handle: number): string | undefined;
}

type CollectError = SceneCollectEntityRefOutOfClosureError | SceneCollectAssetGuidUnresolvedError;
type MemberOrigin = { anchorRaw: number; memberLocalId: number };
type NonRootAnchor = { entityRaw: number; sourceGuid: string };
type SceneInstanceOverride = {
  readonly target: readonly [string, ...string[]];
  readonly components: Record<string, Record<string, unknown>>;
};
type SceneStateInfo = {
  readonly root: number;
  readonly state: SceneInstanceState;
  readonly mapping: Uint32Array;
};

interface CollectClosure {
  readonly visited: Set<number>;
  readonly rootRawSet: ReadonlySet<number>;
  readonly anchorEntities: Set<number>;
  readonly memberOrigin: Map<number, MemberOrigin>;
  readonly childOf: EcsComponent | undefined;
}

function isArrayLike(value: unknown): value is ArrayLike<unknown> {
  return Array.isArray(value) || (ArrayBuffer.isView(value) && !(value instanceof DataView));
}

function sharedFieldShape(type: string | undefined): 'scalar' | 'array' | undefined {
  if (type?.startsWith('asset<')) return 'scalar';
  if (type?.startsWith('array<asset<')) return 'array';
  return undefined;
}

function handleToGuid(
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

function serializeSharedFieldValue(
  world: World,
  registry: SceneAssetGuidLookup,
  classification: 'scalar' | 'array',
  value: unknown,
  field: string,
): Result<unknown, SceneCollectAssetGuidUnresolvedError> {
  if (classification === 'scalar') {
    return typeof value !== 'number' ? ok(value) : handleToGuid(world, registry, value, field);
  }
  if (!Array.isArray(value)) return ok(value);
  const mapped: Array<string | number> = [];
  for (const elem of value as ReadonlyArray<unknown>) {
    if (typeof elem !== 'number') {
      mapped.push(elem as number);
      continue;
    }
    const g = handleToGuid(world, registry, elem, field);
    if (!g.ok) return g;
    mapped.push(g.value ?? 0);
  }
  return ok(mapped);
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

function sceneStates(world: World): Map<number, SceneStateInfo> {
  const stateByRoot = new Map<number, SceneStateInfo>();
  if (world.components.resolve('SceneInstance') === undefined) return stateByRoot;
  const queryResult = world.query({ read: [SceneInstance] });
  if (!queryResult.ok) return stateByRoot;
  for (const row of queryResult.value) {
    const stateResult = worldGetSceneInstanceState(world, row.entity);
    if (!stateResult.ok) continue;
    const mapping = readRenderArrayView(world, row.entity, SceneInstance, 'mapping') as Uint32Array;
    stateByRoot.set(row.entity, { root: row.entity as number, state: stateResult.value, mapping });
  }
  return stateByRoot;
}

function sceneParents(
  world: World,
  childOfToken: EcsComponent | undefined,
  stateByRoot: ReadonlyMap<number, SceneStateInfo>,
): Map<number, SceneStateInfo> {
  const parentByChildRoot = new Map<number, SceneStateInfo>();
  const childrenByCarrier = new Map<number, SceneStateInfo[]>();
  for (const child of stateByRoot.values()) {
    if (child.state.instanceKey === undefined) continue;
    const carrier = parentRawOf(world, childOfToken, child.root);
    if (carrier === undefined) continue;
    const children = childrenByCarrier.get(carrier);
    if (children === undefined) childrenByCarrier.set(carrier, [child]);
    else children.push(child);
  }
  if (childrenByCarrier.size === 0) return parentByChildRoot;
  for (const parent of stateByRoot.values()) {
    for (const [slot, key] of parent.state.keyByLocalId) {
      const carrier = parent.mapping[slot];
      const children = carrier === undefined ? undefined : childrenByCarrier.get(carrier);
      if (children === undefined) continue;
      for (const child of children) {
        if (child.state.instanceKey === key && !parentByChildRoot.has(child.root))
          parentByChildRoot.set(child.root, parent);
      }
    }
  }
  return parentByChildRoot;
}

function buildStatePrefixes(
  parentByChildRoot: ReadonlyMap<number, SceneStateInfo>,
): (info: SceneStateInfo) => readonly string[] {
  const memo = new Map<number, readonly string[]>();
  return (info: SceneStateInfo): readonly string[] => {
    const cached = memo.get(info.root);
    if (cached !== undefined) return cached;
    const chain: SceneStateInfo[] = [];
    const seen = new Set<number>();
    let current: SceneStateInfo | undefined = info;
    let prefix: readonly string[] = [];
    while (current !== undefined && !seen.has(current.root)) {
      const hit = memo.get(current.root);
      if (hit !== undefined) {
        prefix = hit;
        break;
      }
      if (current.state.instanceKey === undefined) {
        memo.set(current.root, prefix);
        break;
      }
      seen.add(current.root);
      chain.push(current);
      current = parentByChildRoot.get(current.root);
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      const item = chain[i] as SceneStateInfo;
      prefix = [...prefix, item.state.instanceKey as string];
      memo.set(item.root, prefix);
    }
    return prefix;
  };
}

function collectEntityAddresses(
  world: World,
  closure: CollectClosure,
  ownedEntities: readonly number[],
) {
  const stateByRoot = sceneStates(world);
  const parentByChildRoot = sceneParents(world, closure.childOf, stateByRoot);
  const statePrefix = buildStatePrefixes(parentByChildRoot);
  const rawToAddress = new Map<number, SceneEntityAddress>();
  const orderedStates = [...stateByRoot.values()].sort(
    (a, b) => statePrefix(a).length - statePrefix(b).length,
  );
  for (const info of orderedStates) {
    const prefix = statePrefix(info);
    for (let slot = 0; slot < info.mapping.length; slot += 1) {
      const raw = info.mapping[slot];
      if (raw === undefined || raw === 0xffffffff || !closure.visited.has(raw)) continue;
      if (rawToAddress.has(raw)) continue;
      const address = stateSlotAddress(info, slot);
      if (address !== undefined) rawToAddress.set(raw, scopedAddress(prefix, address));
    }
  }
  for (const [raw, origin] of closure.memberOrigin) {
    if (!closure.visited.has(raw) || rawToAddress.has(raw)) continue;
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

function classifyAnchorMembers(world: World, closure: CollectClosure): void {
  const claim = (memberRaw: number, anchorRaw: number, memberLocalId: number) => {
    if (
      closure.visited.has(memberRaw) &&
      !closure.anchorEntities.has(memberRaw) &&
      !closure.memberOrigin.has(memberRaw)
    ) {
      closure.memberOrigin.set(memberRaw, { anchorRaw, memberLocalId });
    }
  };
  for (const er of [...closure.anchorEntities].sort((a, b) => a - b)) {
    if (closure.rootRawSet.has(er)) continue;
    const sr = worldGetSceneInstanceState(world, er as EntityHandle);
    if (!sr.ok) continue;
    for (const [me, lid] of sr.value.entityToLocalId) claim(me as number, er, lid as number);
    for (const [localId, key] of sr.value.keyByLocalId) {
      const member = sr.value.bindings.get(sceneEntityAddressKey(key));
      if (member !== undefined) claim(member as number, er, localId);
    }
  }
}

function foldNestedAnchors(world: World, closure: CollectClosure): void {
  for (const anchorRaw of [...closure.anchorEntities]) {
    if (closure.rootRawSet.has(anchorRaw) || closure.memberOrigin.has(anchorRaw)) continue;
    const carrierRaw = parentRawOf(world, closure.childOf, anchorRaw);
    const origin = carrierRaw === undefined ? undefined : closure.memberOrigin.get(carrierRaw);
    if (origin !== undefined) closure.memberOrigin.set(anchorRaw, origin);
  }
  for (const er of closure.anchorEntities) {
    if (closure.memberOrigin.has(er) && !closure.rootRawSet.has(er))
      closure.anchorEntities.delete(er);
  }
}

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

function classifyCollectClosure(world: World, roots: readonly EntityHandle[]): CollectClosure {
  const visited = new Set<number>();
  for (const root of roots) collectSubtree(world, root, visited);
  const rootRawSet = new Set<number>(roots as readonly number[]);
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

function isMountCarrier(
  world: World,
  closure: CollectClosure,
  p: number,
  anchorRaw: number,
): boolean {
  if (
    closure.rootRawSet.has(p) ||
    closure.anchorEntities.has(p) ||
    closure.memberOrigin.has(p) ||
    !closure.visited.has(p)
  )
    return false;
  for (const [compName, compToken] of world.components.entries()) {
    if (
      !MOUNT_CARRIER_COMPONENTS.has(compName) &&
      world.get(p as EntityHandle, compToken as EcsComponent<string>).ok
    )
      return false;
  }
  const childrenTk = world.components.resolve('Children');
  if (!childrenTk) return true;
  const cr = world.get(p as EntityHandle, childrenTk as EcsComponent<string>);
  const kids = cr.ok ? (cr.value as { entities?: ArrayLike<number> }).entities : undefined;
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

function absorbMountCarriers(world: World, closure: CollectClosure) {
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

function resolveNonRootAnchors(
  registry: SceneAssetGuidLookup,
  world: World,
  closure: CollectClosure,
): Result<NonRootAnchor[], SceneCollectAssetGuidUnresolvedError> {
  const nonRootAnchors: NonRootAnchor[] = [];
  for (const er of closure.anchorEntities) {
    if (closure.rootRawSet.has(er)) continue;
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
    if (!worldGetSceneInstanceState(world, er as EntityHandle).ok) return unresolved('state');
    nonRootAnchors.push({ entityRaw: er, sourceGuid });
  }
  return ok(nonRootAnchors);
}

function mapEntityValue(
  entity: number,
  field: string,
  value: unknown,
  isArray: boolean,
  resolve: (
    item: number,
  ) => Result<SceneEntityAddress | undefined, SceneCollectEntityRefOutOfClosureError>,
  omitNull = false,
): Result<unknown, SceneCollectEntityRefOutOfClosureError> {
  if (!isArray) {
    if (value === null) return ok(omitNull ? undefined : null);
    if (typeof value !== 'number')
      return err(new SceneCollectEntityRefOutOfClosureError(entity, field, Number(value)));
    return resolve(value);
  }
  if (!Array.isArray(value) && !isArrayLike(value))
    return err(new SceneCollectEntityRefOutOfClosureError(entity, field, -1));
  const addresses: SceneEntityAddress[] = [];
  for (const item of value as Iterable<unknown>) {
    if (typeof item !== 'number')
      return err(new SceneCollectEntityRefOutOfClosureError(entity, field, Number(item)));
    const resolved = resolve(item);
    if (!resolved.ok) return resolved;
    if (resolved.value !== undefined) addresses.push(resolved.value);
  }
  return ok(addresses);
}

function parentOverridesForChild(
  parent: SceneStateInfo,
  child: SceneStateInfo,
): KeyedMountOverride[] {
  const rawToChildAddress = new Map<number, SceneEntityAddress>();
  for (let slot = 0; slot < child.mapping.length; slot += 1) {
    const raw = child.mapping[slot];
    if (raw === undefined || raw === 0xffffffff || rawToChildAddress.has(raw)) continue;
    const address = stateSlotAddress(child, slot);
    if (address !== undefined) rawToChildAddress.set(raw, address);
  }
  const overrides: KeyedMountOverride[] = [];
  const push = (localId: number, comp: string, field: string | undefined, value: unknown): void => {
    const raw = parent.mapping[localId];
    const address = raw === undefined ? undefined : rawToChildAddress.get(raw);
    if (address === undefined) return;
    overrides.push({ address, comp, ...(field === undefined ? {} : { field }), value });
  };
  for (const ov of parent.state.mountTimeOverrides) {
    push(ov.localId as number, ov.comp, ov.field, ov.value);
  }
  for (const [localId, records] of parent.state.overrides) {
    for (const record of records.values()) {
      push(localId as number, record.comp, record.field, record.value);
    }
  }
  return overrides;
}

function collectComponentRow(
  world: World,
  registry: SceneAssetGuidLookup,
  closure: CollectClosure,
  resolveEntity: (
    entity: number,
    component: string,
    field: string,
    target: number,
  ) => Result<SceneEntityAddress | undefined, SceneCollectEntityRefOutOfClosureError>,
  entityRaw: number,
  compName: string,
  comp: EcsComponent,
): Result<Record<string, unknown> | undefined, CollectError> {
  const definition = componentDefinition(comp);
  if (!SCENE_COLLECT_PROFILE.includeComponent(compName, definition.policy.transient === true))
    return ok(undefined);
  if (closure.rootRawSet.has(entityRaw) && compName === 'ChildOf') return ok(undefined);
  if (!world.hasComponent(entityRaw as EntityHandle, comp)) return ok(undefined);
  const valRes = world.get(entityRaw as EntityHandle, comp);
  if (!valRes.ok) return ok(undefined);
  const val = valRes.value as Record<string, unknown>;
  if (definition.fieldNames.length === 0) return ok({});
  const fieldValues: Record<string, unknown> = {};
  for (const fieldName of definition.fieldNames) {
    const rawValue = val[fieldName];
    if (
      rawValue === undefined ||
      !SCENE_COLLECT_PROFILE.includeField(
        compName,
        fieldName,
        definition.fields[fieldName]?.transient === true,
      )
    )
      continue;
    const entityKind = classifyEntityField(comp, fieldName);
    let converted: Result<unknown, CollectError>;
    if (entityKind === null) {
      const normalized = isArrayLike(rawValue) ? Array.from(rawValue) : rawValue;
      const sharedClass = sharedFieldShape(definition.schema[fieldName]);
      converted =
        sharedClass === undefined
          ? ok(normalized)
          : serializeSharedFieldValue(world, registry, sharedClass, normalized, fieldName);
    } else {
      converted = mapEntityValue(
        entityRaw,
        fieldName,
        rawValue,
        entityKind.isArray,
        (target) => {
          if (
            !entityKind.isArray &&
            closure.rootRawSet.has(target) &&
            closure.anchorEntities.has(target)
          )
            return ok(undefined);
          return resolveEntity(entityRaw, compName, fieldName, target);
        },
        true,
      );
    }
    if (!converted.ok) return converted;
    if (converted.value !== undefined) fieldValues[fieldName] = converted.value;
  }
  return ok(Object.keys(fieldValues).length > 0 ? fieldValues : undefined);
}

function collectCarrierTransform(
  world: World,
  transformTk: EcsComponent | undefined,
  carrierRaw: number | undefined,
  resolveAddress: (target: number) => SceneEntityAddress | undefined,
): Result<Record<string, unknown> | undefined, CollectError> {
  if (carrierRaw === undefined || transformTk === undefined) return ok(undefined);
  const tr = world.get(carrierRaw as EntityHandle, transformTk as EcsComponent<string>);
  if (!tr.ok) return ok(undefined);
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(tr.value as Record<string, unknown>)) {
    const kind = classifyEntityField(transformTk, key);
    if (kind === null) {
      fields[key] = isArrayLike(value) ? Array.from(value) : value;
      continue;
    }
    const converted = mapEntityValue(
      carrierRaw,
      `Transform.${key}`,
      value,
      kind.isArray,
      (item) => {
        const addr = resolveAddress(item);
        return addr === undefined
          ? err(new SceneCollectEntityRefOutOfClosureError(carrierRaw, `Transform.${key}`, item))
          : ok(addr);
      },
    );
    if (!converted.ok) return converted;
    fields[key] = converted.value;
  }
  return ok(fields);
}

function collectAnchorParent(
  world: World,
  closure: CollectClosure,
  anchor: NonRootAnchor,
  carrierRaw: number | undefined,
  keyForOwnedRaw: ReadonlyMap<number, string>,
  anchorSet: ReadonlySet<number>,
  anchorKey: (anchorRaw: number) => string | undefined,
): Result<Record<string, unknown> | undefined, CollectError> {
  const pRaw = parentRawOf(world, closure.childOf, carrierRaw ?? anchor.entityRaw);
  if (pRaw === undefined) return ok(undefined);
  const ownedParent = keyForOwnedRaw.get(pRaw);
  if (ownedParent !== undefined) return ok({ parent: ownedParent });
  const mo = closure.memberOrigin.get(pRaw);
  if (mo === undefined || !anchorSet.has(mo.anchorRaw)) return ok(undefined);
  const parentAddr = anchorKey(mo.anchorRaw);
  if (parentAddr === undefined) {
    return err(
      new SceneCollectEntityRefOutOfClosureError(
        carrierRaw ?? anchor.entityRaw,
        'ChildOf.parent',
        mo.anchorRaw,
      ),
    );
  }
  return ok({ parent: parentAddr });
}

function collectKeyedSceneAsset(
  world: World,
  registry: SceneAssetGuidLookup,
  closure: CollectClosure,
  ownedEntities: readonly number[],
  anchors: readonly NonRootAnchor[],
  carrierForAnchor: ReadonlyMap<number, number>,
  carrierToAnchor: ReadonlyMap<number, number>,
): Result<SceneAsset, CollectError> {
  const { parentByChildRoot, stateByRoot, keyForOwnedRaw, rawToAddress, top } =
    collectEntityAddresses(world, closure, ownedEntities);
  const anchorSet = new Set(anchors.map((a) => a.entityRaw));

  const anchorKey = (anchorRaw: number): string | undefined =>
    stateByRoot.get(anchorRaw)?.state.instanceKey;

  const resolveClosureAddress = (
    target: number,
  ): { inClosure: boolean; address: SceneEntityAddress | undefined } => {
    const owned = keyForOwnedRaw.get(target);
    if (owned !== undefined) return { inClosure: true, address: owned };
    const anchorRaw = carrierToAnchor.get(target) ?? target;
    if (anchorSet.has(anchorRaw)) return { inClosure: true, address: anchorKey(anchorRaw) };
    const mo = closure.memberOrigin.get(target);
    if (mo === undefined || !anchorSet.has(mo.anchorRaw))
      return { inClosure: false, address: undefined };
    const child = stateByRoot.get(mo.anchorRaw);
    const mountKey = child?.state.instanceKey;
    if (child === undefined || mountKey === undefined)
      return { inClosure: true, address: undefined };
    const rel = stateSlotAddress(child, mo.memberLocalId);
    return {
      inClosure: true,
      address: rel === undefined ? undefined : scopedAddress([mountKey], rel),
    };
  };

  const entities: Record<string, SceneEntity> = {};
  const registeredComps = world.components.entries();
  let addressError: SceneCollectEntityRefOutOfClosureError | undefined;
  const resolveEntity = (
    entity: number,
    component: string,
    field: string,
    target: number,
  ): Result<SceneEntityAddress | undefined, SceneCollectEntityRefOutOfClosureError> => {
    const { inClosure, address } = resolveClosureAddress(target);
    if (!inClosure) return err(new SceneCollectEntityRefOutOfClosureError(entity, field, target));
    // Live closure and asset failures take precedence over keyed address failures.
    if (address === undefined)
      addressError ??= new SceneCollectEntityRefOutOfClosureError(
        entity,
        `${component}.${field}`,
        target,
      );
    return ok(address);
  };

  for (const raw of ownedEntities) {
    const components: Record<string, Record<string, unknown>> = {};
    for (const [name, component] of registeredComps) {
      const row = collectComponentRow(
        world,
        registry,
        closure,
        resolveEntity,
        raw,
        name,
        component,
      );
      if (!row.ok) return row;
      if (row.value !== undefined) components[name] = row.value;
    }
    entities[keyForOwnedRaw.get(raw) as string] = { components };
  }
  if (addressError !== undefined) return err(addressError);

  const resolveOverrideEntity = (
    parent: SceneStateInfo | undefined,
    item: number,
  ): SceneEntityAddress | undefined => {
    const direct = rawToAddress.get(item);
    if (direct !== undefined) return direct;
    const inClosure = resolveClosureAddress(item).address;
    if (inClosure !== undefined) return inClosure;
    if (parent !== undefined) {
      const mapped = parent.mapping[item];
      const addr = mapped === undefined ? undefined : rawToAddress.get(mapped);
      if (addr !== undefined) return addr;
      const fromParent = stateSlotAddress(parent, item);
      if (fromParent !== undefined) return fromParent;
    }
    return top === undefined ? undefined : stateSlotAddress(top, item);
  };

  const convertOverrideValue = (
    entityRaw: number,
    parent: SceneStateInfo | undefined,
    componentName: string,
    fieldName: string | undefined,
    value: unknown,
  ): Result<unknown, CollectError> => {
    const token = world.components.resolve(componentName);
    if (token === undefined) return ok(value);
    const schema = componentSchema(token) as Record<string, string>;
    const convertField = (field: string, fieldValue: unknown): Result<unknown, CollectError> => {
      const kind = classifyEntityField(token as EcsComponent, field);
      if (kind === null) {
        const shared = sharedFieldShape(schema[field]);
        return shared === undefined
          ? ok(fieldValue)
          : serializeSharedFieldValue(world, registry, shared, fieldValue, field);
      }
      if (kind.isArray && !Array.isArray(fieldValue)) return ok(fieldValue);
      return mapEntityValue(
        entityRaw,
        `${componentName}.${field}`,
        fieldValue,
        kind.isArray,
        (item) => {
          const address = resolveOverrideEntity(parent, item);
          return address === undefined
            ? err(
                new SceneCollectEntityRefOutOfClosureError(
                  entityRaw,
                  `${componentName}.${field}`,
                  item,
                ),
              )
            : ok(address);
        },
      );
    };
    if (fieldName !== undefined) return convertField(fieldName, value);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return ok(value);
    const result: Record<string, unknown> = {};
    for (const [field, fieldValue] of Object.entries(value as Record<string, unknown>)) {
      const converted = convertField(field, fieldValue);
      if (!converted.ok) return converted;
      if (converted.value !== undefined) result[field] = converted.value;
    }
    return ok(result);
  };

  const buildOverrides = (
    parent: SceneStateInfo | undefined,
    child: SceneStateInfo | undefined,
    anchorRaw: number,
  ): Result<readonly SceneInstanceOverride[] | undefined, CollectError> => {
    if (child === undefined) return ok(undefined);
    const parentCandidates = parent === undefined ? [] : parentOverridesForChild(parent, child);
    const candidates =
      parentCandidates.length > 0 ? parentCandidates : foldMountOverrides(world, child.state);
    if (candidates.length === 0) return ok(undefined);
    const byTarget = new Map<string, SceneInstanceOverride>();
    for (const override of candidates) {
      const converted = convertOverrideValue(
        anchorRaw,
        parent,
        override.comp,
        override.field,
        override.value,
      );
      if (!converted.ok) return converted;
      const target: [string, ...string[]] =
        typeof override.address === 'string' ? [override.address] : [...override.address];
      const targetKey = JSON.stringify(target);
      let entry = byTarget.get(targetKey);
      if (entry === undefined) {
        entry = { target, components: {} };
        byTarget.set(targetKey, entry);
      }
      if (!Object.hasOwn(entry.components, override.comp)) entry.components[override.comp] = {};
      const existing = entry.components[override.comp] as Record<string, unknown>;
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

  const transformTk = world.components.resolve('Transform');
  for (const [index, anchor] of anchors.entries()) {
    const child = stateByRoot.get(anchor.entityRaw);
    const parent = child === undefined ? undefined : parentByChildRoot.get(child.root);
    const instanceKey = child?.state.instanceKey ?? `instance-${index}`;
    const carrierRaw = carrierForAnchor.get(anchor.entityRaw);
    const components: Record<string, Record<string, unknown>> = {};
    const transformFields = collectCarrierTransform(
      world,
      transformTk,
      carrierRaw,
      (item) => resolveClosureAddress(item).address,
    );
    if (!transformFields.ok) return transformFields;
    if (transformFields.value !== undefined) components.Transform = transformFields.value;
    const parentComponent = collectAnchorParent(
      world,
      closure,
      anchor,
      carrierRaw,
      keyForOwnedRaw,
      anchorSet,
      anchorKey,
    );
    if (!parentComponent.ok) return parentComponent;
    if (parentComponent.value !== undefined) components.ChildOf = parentComponent.value;
    const overrides = buildOverrides(parent, child, anchor.entityRaw);
    if (!overrides.ok) return overrides;
    entities[instanceKey] = {
      components,
      instance: {
        source: anchor.sourceGuid,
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
        guid: guid ?? createRandomUuid(),
        kind: 'scene',
        payload: externalized.value.payload,
        refs: externalized.value.refs.map((reference) => reference.guid),
        artifacts: {},
      },
    ],
  });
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
  const ownedEntities: number[] = [];
  for (const er of closure.visited) {
    if (carrierToAnchor.has(er)) continue;
    if (closure.rootRawSet.has(er) && closure.anchorEntities.has(er)) continue;
    if (!closure.anchorEntities.has(er) && !closure.memberOrigin.has(er)) ownedEntities.push(er);
  }
  const nonRootAnchors = resolveNonRootAnchors(registry, world, closure);
  if (!nonRootAnchors.ok) return nonRootAnchors;
  return collectKeyedSceneAsset(
    world,
    registry,
    closure,
    ownedEntities,
    nonRootAnchors.value,
    carrierForAnchor,
    carrierToAnchor,
  );
}
