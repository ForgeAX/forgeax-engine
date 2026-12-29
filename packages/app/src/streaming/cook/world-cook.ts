import { AssetGuid, isValidPackSourceKey, PackageId } from '@forgeax/engine-pack/guid';
import { MeshFilter, MeshRenderer } from '@forgeax/engine-render';
import { streamingMaterialRejection } from '@forgeax/engine-render/internal';
import { Mobility, MobilityKindValue, Transform } from '@forgeax/engine-scene';
import {
  type Asset,
  err,
  ok,
  type Result,
  type SceneAsset,
  type SceneEntity,
  type WorldAsset,
  type WorldAssetCell,
} from '@forgeax/engine-types';
import { getPhysicsDomainHooks } from '@forgeax/engine-types/internal/domain-hooks';
import { LEVEL_STREAMING_SOURCE_COMPONENTS } from '../../levels/source-preflight';
import { collectClosure, payloadBytes } from './asset-weights';
import { splitCollision } from './collision-split';
import {
  BoundsBuilder,
  type Box,
  emptyBox,
  growBox,
  guidText,
  IDENTITY,
  isEmptyBox,
  localMatrix,
  type Mat4,
  multiply,
  type ResolveAsset,
  referencedKey,
  sceneBox,
  sceneHierarchy,
  uniteBox,
} from './scene-bounds';

/** Name of the component that marks an entity as a gameplay object of the world. */
export const WORLD_OBJECT_COMPONENT = 'WorldObject';

export interface WorldCookInput {
  /** Package the outputs are published under, as a UUID. Their GUIDs derive from it. */
  readonly packageId: string;
  /** Source key of the manifest and prefix of every other output. Defaults to `world`. */
  readonly name?: string;
  /** The authored world: one ordinary Scene. */
  readonly scene: SceneAsset;
  /**
   * Payload of an asset the Scene names, by GUID. Meshes give bounds and collision, nested
   * Scenes their content, and every asset its weight.
   */
  readonly resolve: ResolveAsset;
  /** Edge of a level-0 cell on the ground plane, in meters. */
  readonly cellSize: number;
  /**
   * Highest grid level. Level `n` cells are `2^n` as wide; content wider than the highest
   * level's cell stays loaded with the world. Defaults to 4.
   */
  readonly maxLevel?: number;
  /** Streaming distances of the cells, in meters from the nearest anchor to a cell's bounds. */
  readonly detail: {
    readonly activeRadius: number;
    readonly preparedRadius: number;
    readonly hysteresis?: number;
  };
  /**
   * Lower-detail Scenes that stand in for a region from afar. Each becomes one cell on its own
   * layer; the cells whose bounds centre lies over it on the ground plane replace it when the
   * anchor comes near, all at one frame boundary.
   */
  readonly proxies?: {
    readonly activeRadius: number;
    readonly preparedRadius: number;
    readonly hysteresis?: number;
    /** By name: a source-key segment that names the proxy's cell and Scene. */
    readonly scenes: Readonly<
      Record<
        string,
        {
          readonly scene: SceneAsset;
          /**
           * Ground the proxy stands for: minimum x and z, then maximum x and z. Defaults to the
           * ground under the Scene's own bounds.
           */
          readonly region?: readonly [number, number, number, number];
        }
      >
    >;
  };
  /** Root entities that stay loaded with the world wherever they stand. */
  readonly persistent?: (key: string, entity: SceneEntity) => boolean;
  /**
   * Component fields that name another entity of the Scene, as `Component.field`. Entities
   * joined by one are cooked into the same cell. `ChildOf.parent` always joins.
   */
  readonly entityReferences?: readonly string[];
  /** The cook fails when a cell exceeds one of these. */
  readonly limits?: { readonly cellBytes?: number; readonly cellEntities?: number };
}

export interface WorldCookOutput {
  /** Every cooked asset by source key, the manifest included. Spread it into a Pack build. */
  readonly outputs: Readonly<Record<string, Asset>>;
  readonly world: WorldAsset;
  /** GUID of the manifest: what `worldStreamingPlugin({ world })` takes. */
  readonly guid: string;
}

export type WorldCookErrorCode =
  | 'world-cook-invalid-input'
  | 'world-cook-unresolved-asset'
  | 'world-cook-limit';

export class WorldCookError extends Error {
  readonly expected = 'a Scene whose assets resolve and whose cells stay inside the limits';
  readonly hint: string;

  constructor(
    readonly code: WorldCookErrorCode,
    readonly detail: { readonly subject: string; readonly value?: number | string },
  ) {
    super(`${code}: ${detail.subject}`);
    this.name = 'WorldCookError';
    this.hint =
      code === 'world-cook-limit'
        ? 'use a smaller cellSize, lighter content, or a higher limit'
        : code === 'world-cook-unresolved-asset'
          ? 'return the named asset from resolve, or remove the reference'
          : 'correct the named input';
  }
}

function staticComponentNames(): Set<string> {
  const names = new Set(LEVEL_STREAMING_SOURCE_COMPONENTS.map(({ name }) => name));
  const hooks = getPhysicsDomainHooks();
  if (hooks !== undefined) {
    names.add(hooks.colliderName);
    names.add(hooks.rigidBodyName);
  }
  return names;
}

type Components = Record<string, Record<string, unknown> | undefined>;

/**
 * Whether the static Level contract can hold this entity. Anything it cannot hold is a gameplay
 * object. The rules mirror `levels/source-preflight.ts`, which checks the cooked result again.
 */
function isStatic(
  entity: SceneEntity,
  resolve: ResolveAsset,
  nesting: readonly string[] = [],
): boolean {
  const components = entity.components as Components;
  const source = guidText(entity.instance?.source);
  if (source !== undefined && !nesting.includes(source)) {
    const nested = resolve(source);
    if (nested?.kind === 'scene')
      for (const member of Object.values(nested.entities))
        if (!isStatic(member, resolve, [...nesting, source])) return false;
  }
  const allowed = staticComponentNames();
  for (const name of Object.keys(components)) if (!allowed.has(name)) return false;
  return isStaticBody(components) && drawsStatically(components, resolve);
}

/** A fixed body, static mobility and a solid collider of a shape static cells admit. */
function isStaticBody(components: Components): boolean {
  const mobility = components[Mobility.name];
  if (mobility !== undefined && mobility.kind !== MobilityKindValue.static) return false;
  const hooks = getPhysicsDomainHooks();
  if (hooks?.isStaticBody !== undefined) return hooks.isStaticBody(components);
  return true;
}

/** Every material the entity draws with is one static streaming admits. */
function drawsStatically(components: Components, resolve: ResolveAsset): boolean {
  const materials = components[MeshRenderer.name]?.materials;
  if (Array.isArray(materials))
    for (const reference of materials) {
      const guid = guidText(reference);
      const material = guid === undefined ? undefined : resolve(guid);
      if (material?.kind === 'material' && streamingMaterialRejection(material) !== undefined)
        return false;
    }
  return true;
}

interface Subtree {
  readonly root: string;
  readonly keys: string[];
  /** Each entity with its world matrix, in the order of `keys`. */
  readonly members: { readonly key: string; readonly world: Mat4 }[];
  bounds: Box;
  object: boolean;
  persistent: boolean;
}

interface CellDraft {
  readonly level: number;
  readonly x: number;
  readonly z: number;
  readonly statics: Record<string, SceneEntity>;
  readonly objects: Record<string, SceneEntity>;
  readonly bounds: Box;
}

interface ProxyDraft {
  readonly statics: Readonly<Record<string, SceneEntity>>;
  readonly objects: Readonly<Record<string, SceneEntity>>;
  readonly bounds: Box;
  readonly proxy: string;
  readonly scene: SceneAsset;
}

function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function invalid(subject: string, value?: number | string) {
  return err(
    new WorldCookError('world-cook-invalid-input', {
      subject,
      ...(value === undefined ? {} : { value }),
    }),
  );
}

function validRadii(
  subject: string,
  radii: { activeRadius: number; preparedRadius: number; hysteresis?: number },
): Result<void, WorldCookError> {
  const { activeRadius, preparedRadius, hysteresis = 0 } = radii;
  if (!(activeRadius >= 0) || !Number.isFinite(activeRadius))
    return invalid(`${subject}.activeRadius`, activeRadius);
  if (!(preparedRadius >= activeRadius) || !Number.isFinite(preparedRadius))
    return invalid(`${subject}.preparedRadius`, preparedRadius);
  if (!(hysteresis >= 0) || !Number.isFinite(hysteresis))
    return invalid(`${subject}.hysteresis`, hysteresis);
  return ok(undefined);
}

function validateProxies(proxies: WorldCookInput['proxies']): Result<void, WorldCookError> {
  if (proxies === undefined) return ok(undefined);
  const radii = validRadii('proxies', proxies);
  if (!radii.ok) return radii;
  for (const [name, { region }] of Object.entries(proxies.scenes)) {
    if (!isValidPackSourceKey(name) || name.includes('/')) return invalid('proxies.scenes', name);
    if (
      region !== undefined &&
      !(region.length === 4 && region[0] <= region[2] && region[1] <= region[3])
    )
      return invalid('proxies.scenes: the region is not minimum x, z then maximum x, z', name);
  }
  return ok(undefined);
}

function validate(input: WorldCookInput): Result<PackageId, WorldCookError> {
  const packageId = PackageId.parse(input.packageId);
  if (!packageId.ok) return invalid('packageId', input.packageId);
  if (!isValidPackSourceKey(input.name ?? 'world')) return invalid('name', input.name);
  if (!positive(input.cellSize)) return invalid('cellSize', input.cellSize);
  const maxLevel = input.maxLevel ?? 4;
  if (!Number.isInteger(maxLevel) || maxLevel < 0 || maxLevel > 16)
    return invalid('maxLevel', maxLevel);
  const detail = validRadii('detail', input.detail);
  if (!detail.ok) return detail;
  const proxies = validateProxies(input.proxies);
  if (!proxies.ok) return proxies;
  for (const reference of input.entityReferences ?? [])
    if (reference.split('.').length !== 2) return invalid('entityReferences', reference);
  return ok(packageId.value);
}

/** Root subtrees with their world matrices, bounds and kind. */
function readSubtrees(input: WorldCookInput): Result<Subtree[], WorldCookError> {
  const { scene, resolve } = input;
  const { keys, parentOf, children } = sceneHierarchy(scene);
  const subtrees: Subtree[] = [];
  for (const root of keys) {
    if (parentOf.has(root)) continue;
    const rootEntity = scene.entities[root] as SceneEntity;
    const subtree: Subtree = {
      root,
      keys: [],
      members: [],
      bounds: emptyBox(),
      object: false,
      persistent:
        (rootEntity.components as Components)[Transform.name] === undefined ||
        input.persistent?.(root, rootEntity) === true,
    };
    const bounds = new BoundsBuilder();
    const stack: { key: string; parent: Mat4 }[] = [{ key: root, parent: IDENTITY }];
    for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
      const entity = scene.entities[next.key] as SceneEntity;
      const components = entity.components as Components;
      const physicsHooks = getPhysicsDomainHooks();
      const colliderComp =
        physicsHooks === undefined ? undefined : components[physicsHooks.colliderName];
      for (const [subject, reference] of [
        [`${next.key}: ${MeshFilter.name}.assetHandle`, components[MeshFilter.name]?.assetHandle],
        [`${next.key}: instance.source`, entity.instance?.source],
        ...(physicsHooks === undefined
          ? []
          : ([
              [
                `${next.key}: ${physicsHooks.colliderName}.mesh`,
                colliderComp?.shape === physicsHooks.trimeshColliderShapeValue
                  ? colliderComp?.mesh
                  : undefined,
              ],
            ] as const)),
      ] as const) {
        if (reference === undefined) continue;
        const guid = guidText(reference);
        if (guid === undefined || resolve(guid) === undefined)
          return err(
            new WorldCookError('world-cook-unresolved-asset', {
              subject,
              ...(guid === undefined ? {} : { value: guid }),
            }),
          );
      }
      const local = localMatrix(entity);
      const world = local === undefined ? next.parent : multiply(next.parent, local);
      subtree.keys.push(next.key);
      subtree.members.push({ key: next.key, world });
      bounds.add(entity, world, resolve);
      if (components[WORLD_OBJECT_COMPONENT] !== undefined || !isStatic(entity, resolve))
        subtree.object = true;
      const below = children.get(next.key);
      if (below !== undefined)
        for (let i = below.length - 1; i >= 0; i--)
          stack.push({ key: below[i] as string, parent: world });
    }
    subtree.bounds = bounds.finish();
    subtrees.push(subtree);
  }
  return ok(subtrees);
}

/** Groups of subtrees that an entity reference joins; each group is ordered by root key. */
function clusterSubtrees(input: WorldCookInput, subtrees: readonly Subtree[]): Subtree[][] {
  const rootOf = new Map<string, number>();
  subtrees.forEach((subtree, index) => {
    for (const key of subtree.keys) rootOf.set(key, index);
  });
  const parent = subtrees.map((_, index) => index);
  const find = (index: number): number => {
    let at = index;
    while (parent[at] !== at) at = parent[at] as number;
    parent[index] = at;
    return at;
  };
  const fields = (input.entityReferences ?? []).map((reference) => reference.split('.'));
  subtrees.forEach((subtree, index) => {
    for (const key of subtree.keys) {
      const components = (input.scene.entities[key] as SceneEntity).components as Components;
      for (const [component, field] of fields) {
        const target = referencedKey(components[component as string]?.[field as string]);
        const other = target === undefined ? undefined : rootOf.get(target);
        if (other === undefined) continue;
        const a = find(index);
        const b = find(other);
        // The lower index stays the representative, so the result does not depend on order.
        if (a !== b) parent[Math.max(a, b)] = Math.min(a, b);
      }
    }
  });
  const groups = new Map<number, Subtree[]>();
  subtrees.forEach((subtree, index) => {
    const group = find(index);
    const list = groups.get(group);
    if (list === undefined) groups.set(group, [subtree]);
    else list.push(subtree);
  });
  return [...groups.values()];
}

type Region = readonly [number, number, number, number];

/** One cook in progress: what it has written, and the cells it is filling. */
class Cook {
  readonly name: string;
  readonly outputs: Record<string, Asset> = {};
  private readonly cooked = new Map<string, Asset>();
  readonly resolve: ResolveAsset = (guid) => this.cooked.get(guid) ?? this.input.resolve(guid);
  private readonly cells = new Map<string, CellDraft>();
  /** Entities whose collider was divided among cells, without that collider. */
  private readonly stripped = new Map<string, SceneEntity>();
  private readonly persistent: Record<string, SceneEntity> = {};

  constructor(
    private readonly input: WorldCookInput,
    private readonly packageId: PackageId,
  ) {
    this.name = input.name ?? 'world';
  }

  guidOf(sourceKey: string): string {
    return AssetGuid.format(AssetGuid.derive(this.packageId, sourceKey));
  }

  private cellAt(level: number, x: number, z: number): CellDraft {
    const id = `${level}_${x}_${z}`;
    let cell = this.cells.get(id);
    if (cell === undefined) {
      cell = { level, x, z, statics: {}, objects: {}, bounds: emptyBox() };
      this.cells.set(id, cell);
    }
    return cell;
  }

  private entity(key: string): SceneEntity {
    return this.stripped.get(key) ?? (this.input.scene.entities[key] as SceneEntity);
  }

  private mark(key: string, id: string): SceneEntity {
    const entity = this.entity(key);
    const components = entity.components as Components;
    return { ...entity, components: { ...components, [WORLD_OBJECT_COMPONENT]: { id } } };
  }

  /** Colliders wider than a cell leave their entity and go to the cells under their triangles. */
  splitColliders(subtrees: readonly Subtree[]): Result<void, WorldCookError> {
    for (const subtree of subtrees) {
      // An object keeps its own collider: it moves, or gameplay owns it.
      if (subtree.object) continue;
      for (const { key, world } of subtree.members) {
        const split = this.splitCollider(key, world);
        if (!split.ok) return split;
      }
      // A split entity's bounds are those of what it still shows.
      if (!subtree.keys.some((key) => this.stripped.has(key))) continue;
      const bounds = new BoundsBuilder();
      for (const { key, world } of subtree.members)
        bounds.add(this.entity(key), world, this.resolve);
      subtree.bounds = bounds.finish();
    }
    return ok(undefined);
  }

  private splitCollider(key: string, world: Mat4): Result<void, WorldCookError> {
    const physicsHooks = getPhysicsDomainHooks();
    if (physicsHooks === undefined) return ok(undefined);
    const entity = this.input.scene.entities[key] as SceneEntity;
    const collider = (entity.components as Components)[physicsHooks.colliderName];
    if (collider === undefined || collider.shape !== physicsHooks.trimeshColliderShapeValue)
      return ok(undefined);
    const mesh = this.resolve(guidText(collider.mesh) as string);
    if (mesh?.kind !== 'mesh' || mesh.collision === undefined) return ok(undefined);
    const pieces = splitCollision(mesh.collision, world, this.input.cellSize);
    if (pieces.length < 2) return ok(undefined);
    const { [physicsHooks.colliderName]: _collider, ...rest } = entity.components as Components;
    this.stripped.set(key, { ...entity, components: rest });
    const stem = `${this.name}/collision/${fnv1a(key)}`;
    for (const piece of pieces) {
      const sourceKey = `${stem}/${piece.x}_${piece.z}`;
      if (this.outputs[sourceKey] !== undefined)
        return invalid(`two collider entities share the output key ${sourceKey}`, key);
      this.outputs[sourceKey] = piece.mesh;
      this.cooked.set(this.guidOf(sourceKey), piece.mesh);
      const cell = this.cellAt(0, piece.x, piece.z);
      cell.statics[`${key}/collision/${piece.x}_${piece.z}`] = {
        components: {
          [Transform.name]: { pos: [...piece.origin] },
          [physicsHooks.colliderName]: { ...collider, mesh: this.guidOf(sourceKey) },
        },
      };
      uniteBox(cell.bounds, piece.bounds);
    }
    return ok(undefined);
  }

  /** Puts each cluster in the cell for its size and place, or in the persistent Scene. */
  place(clusters: readonly (readonly Subtree[])[]): void {
    const { cellSize } = this.input;
    const maxLevel = this.input.maxLevel ?? 4;
    for (const cluster of clusters) {
      const bounds = emptyBox();
      for (const subtree of cluster) uniteBox(bounds, subtree.bounds);
      const object = cluster.some((subtree) => subtree.object);
      const extent = Math.max(bounds[3] - bounds[0], bounds[5] - bounds[2]);
      // Objects are placed where they stand; their size does not move them to a coarser cell.
      // The allowance keeps content exactly one cell wide, give or take rounding, in that cell.
      const level = object ? 0 : Math.max(0, Math.ceil(Math.log2(extent / cellSize) - 1e-6));
      const stays =
        cluster.some((subtree) => subtree.persistent) || isEmptyBox(bounds) || level > maxLevel;
      let target = this.persistent;
      if (!stays) {
        const size = cellSize * 2 ** level;
        const cell = this.cellAt(
          level,
          Math.floor((bounds[0] + bounds[3]) / 2 / size),
          Math.floor((bounds[2] + bounds[5]) / 2 / size),
        );
        uniteBox(cell.bounds, bounds);
        target = object ? cell.objects : cell.statics;
      }
      // An object is known by the key of its group's first root, wherever it later moves.
      const id = object && !stays ? (cluster[0] as Subtree).root : undefined;
      for (const subtree of cluster)
        for (const key of subtree.keys)
          target[key] =
            id === undefined || key !== subtree.root ? this.entity(key) : this.mark(key, id);
    }
  }

  /** The grid cells by id, then one cell per authored proxy by name. */
  drafts(): Result<[string, CellDraft | ProxyDraft][], WorldCookError> {
    const drafts: [string, CellDraft | ProxyDraft][] = [...this.cells.entries()].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    const scenes = this.input.proxies?.scenes ?? {};
    for (const name of Object.keys(scenes).sort()) {
      const { scene, region } = scenes[name] as { scene: SceneAsset; region?: Region };
      const bounds = sceneBox(scene, IDENTITY, this.resolve);
      if (isEmptyBox(bounds)) return invalid('proxies.scenes: the Scene places nothing', name);
      // The proxy's cell reaches as far as the ground it stands for.
      if (region !== undefined) {
        growBox(bounds, region[0], bounds[1], region[1]);
        growBox(bounds, region[2], bounds[4], region[3]);
      }
      for (const member of Object.values(scene.entities))
        if (!isStatic(member, this.resolve))
          return invalid('proxies.scenes: the Scene holds content a static cell cannot', name);
      drafts.push([
        `proxy_${name}`,
        { statics: scene.entities, objects: {}, bounds, proxy: name, scene },
      ]);
    }
    return ok(drafts);
  }

  /** Writes every cell's Scenes and manifest entry. */
  writeCells(
    drafts: readonly [string, CellDraft | ProxyDraft][],
  ): Result<
    { readonly cells: WorldAssetCell[]; readonly assets: WorldAsset['assets'] },
    WorldCookError
  > {
    const closures = drafts.map(([, cell]) => {
      const closure = new Map<string, Asset>();
      collectClosure(cell.statics, this.resolve, closure);
      collectClosure(cell.objects, this.resolve, closure);
      return closure;
    });
    const table = new Map<string, Asset>();
    for (const closure of closures) for (const [guid, asset] of closure) table.set(guid, asset);
    const assets = [...table.keys()].sort().map((guid) => ({
      guid,
      bytes: payloadBytes(table.get(guid) as Asset),
    }));
    const assetIndex = new Map(assets.map(({ guid }, index) => [guid, index]));
    const proxies = drafts.filter(([, cell]) => 'proxy' in cell).length;
    const cells: WorldAssetCell[] = [];
    for (const [index, [id, cell]] of drafts.entries()) {
      const held = [...(closures[index] as Map<string, Asset>).keys()]
        .map((guid) => assetIndex.get(guid) as number)
        .sort((a, b) => a - b);
      const bytes = held.reduce((sum, at) => sum + (assets[at]?.bytes ?? 0), 0);
      const written = this.writeCell(id, cell, held, bytes);
      if (!written.ok) return written;
      const replaces = 'proxy' in cell ? undefined : replacedProxy(cell, drafts, proxies);
      cells.push(replaces === undefined ? written.value : { ...written.value, replaces });
    }
    return ok({ cells, assets });
  }

  private writeCell(
    id: string,
    cell: CellDraft | ProxyDraft,
    assets: number[],
    bytes: number,
  ): Result<WorldAssetCell, WorldCookError> {
    const proxy = 'proxy' in cell;
    const entities = Object.keys(cell.statics).length + Object.keys(cell.objects).length;
    const { cellBytes, cellEntities } = this.input.limits ?? {};
    if (cellBytes !== undefined && bytes > cellBytes)
      return err(
        new WorldCookError('world-cook-limit', { subject: `cell ${id} bytes`, value: bytes }),
      );
    if (cellEntities !== undefined && entities > cellEntities)
      return err(
        new WorldCookError('world-cook-limit', { subject: `cell ${id} entities`, value: entities }),
      );
    const sceneKey = proxy ? `${this.name}/proxy/${cell.proxy}` : `${this.name}/cell/${id}`;
    this.outputs[sceneKey] = proxy ? cell.scene : this.sorted(cell.statics);
    const hasObjects = Object.keys(cell.objects).length > 0;
    if (hasObjects) this.outputs[`${this.name}/objects/${id}`] = this.sorted(cell.objects);
    return ok({
      id,
      scene: this.guidOf(sceneKey),
      ...(hasObjects ? { objects: this.guidOf(`${this.name}/objects/${id}`) } : {}),
      bounds: [...cell.bounds] as unknown as WorldAssetCell['bounds'],
      layer: proxy ? 1 : 0,
      assets,
      entities,
    });
  }

  private sorted(entities: Readonly<Record<string, SceneEntity>>): SceneAsset {
    const { skinGuids } = this.input.scene;
    return {
      kind: 'scene',
      entities: Object.fromEntries(
        Object.keys(entities)
          .sort()
          .map((key) => [key, entities[key] as SceneEntity]),
      ),
      ...(skinGuids === undefined ? {} : { skinGuids }),
    };
  }

  /** Writes the persistent Scene and the manifest, and returns every output in key order. */
  finish(cells: WorldAssetCell[], assets: WorldAsset['assets']): WorldCookOutput {
    const { detail, proxies } = this.input;
    const layer = (
      name: string,
      radii: { activeRadius: number; preparedRadius: number; hysteresis?: number },
    ) => ({
      name,
      activeRadius: radii.activeRadius,
      preparedRadius: radii.preparedRadius,
      hysteresis: radii.hysteresis ?? 0,
    });
    const hasPersistent = Object.keys(this.persistent).length > 0;
    if (hasPersistent) this.outputs[`${this.name}/persistent`] = this.sorted(this.persistent);
    const world: WorldAsset = {
      kind: 'world',
      version: 1,
      cellSize: this.input.cellSize,
      layers: [
        layer('detail', detail),
        ...(proxies === undefined ? [] : [layer('proxy', proxies)]),
      ],
      cells,
      assets,
      ...(hasPersistent ? { persistent: this.guidOf(`${this.name}/persistent`) } : {}),
    };
    this.outputs[this.name] = world;
    return {
      outputs: Object.fromEntries(
        Object.keys(this.outputs)
          .sort()
          .map((key) => [key, this.outputs[key] as Asset]),
      ),
      world,
      guid: this.guidOf(this.name),
    };
  }
}

/** Index of the first proxy, by name, whose ground holds the cell's bounds centre. */
function replacedProxy(
  cell: CellDraft,
  drafts: readonly [string, CellDraft | ProxyDraft][],
  proxies: number,
): number | undefined {
  const cx = (cell.bounds[0] + cell.bounds[3]) / 2;
  const cz = (cell.bounds[2] + cell.bounds[5]) / 2;
  for (let at = drafts.length - proxies; at < drafts.length; at++) {
    const b = (drafts[at] as [string, ProxyDraft])[1].bounds;
    if (cx >= b[0] && cx <= b[3] && cz >= b[2] && cz <= b[5]) return at;
  }
  return undefined;
}

/**
 * Cooks one authored Scene into a streamed world: a static Scene and an object Scene per grid
 * cell, a Scene that stays loaded, collision-only meshes for colliders wider than a cell, a cell
 * per authored proxy, and the manifest that names them all.
 *
 * The same input always gives the same output, byte for byte.
 */
export function cookWorld(input: WorldCookInput): Result<WorldCookOutput, WorldCookError> {
  const valid = validate(input);
  if (!valid.ok) return valid;
  const read = readSubtrees(input);
  if (!read.ok) return read;
  const cook = new Cook(input, valid.value);
  const split = cook.splitColliders(read.value);
  if (!split.ok) return split;
  cook.place(clusterSubtrees(input, read.value));
  const drafts = cook.drafts();
  if (!drafts.ok) return drafts;
  const written = cook.writeCells(drafts.value);
  if (!written.ok) return written;
  return ok(cook.finish(written.value.cells, written.value.assets));
}
