import type { SceneAsset, SceneEntity } from '@forgeax/engine-types';
import type { WorldBounds } from './world-index';
import type { WorldCell, WorldPartition } from './world-streaming';

/** One grid of cells. A layer takes the root entities its `select` accepts. */
export interface ScenePartitionLayer {
  /** Matches a `WorldLayer.name` of the partition the cells are streamed with. */
  readonly name: string;
  /** Edge of a grid cell on the ground plane, in meters. */
  readonly cellSize: number;
  /**
   * Chooses the root entities of this layer. Layers are asked in order and the first that
   * accepts a root owns it; a layer without `select` accepts every remaining root.
   */
  readonly select?: (key: string, entity: SceneEntity) => boolean;
  /**
   * Name of the lower-detail layer these cells replace. Each cell replaces the cell of that
   * layer under its center, so the proxy stays until all of its detail cells are ready.
   */
  readonly replaces?: string;
}

export interface ScenePartitionOptions {
  readonly layers: readonly [ScenePartitionLayer, ...ScenePartitionLayer[]];
  /**
   * Half extent of an entity around its own origin, in its local units. Bounds grow by this
   * amount scaled by the entity's world scale. Defaults to 0, which bounds origins only.
   */
  readonly extentOf?: (key: string, entity: SceneEntity) => number;
}

export interface ScenePartitionCell {
  readonly id: string;
  readonly layer: string;
  readonly scene: SceneAsset;
  /** World-space bounds of the entities in the cell. */
  readonly bounds: WorldBounds;
  readonly replaces?: string;
}

export interface ScenePartition {
  /** Cells ordered by id. */
  readonly cells: readonly ScenePartitionCell[];
  /**
   * Root entities without a `Transform` and their subtrees, such as lights and settings. They
   * have no place to stream from and belong in a Scene that stays loaded.
   */
  readonly persistent: SceneAsset | undefined;
}

type Vec3 = [number, number, number];
type Quat = [number, number, number, number];
interface Pose {
  readonly pos: Vec3;
  readonly quat: Quat;
  readonly scale: Vec3;
}

/** One authored number of an array-like field, or the fallback when absent or not finite. */
function component(value: unknown, index: number, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  const item = Number((value as ArrayLike<number>)[index]);
  return Number.isFinite(item) ? item : fallback;
}

function readVec3(value: unknown, fallback: Vec3): Vec3 {
  return [
    component(value, 0, fallback[0]),
    component(value, 1, fallback[1]),
    component(value, 2, fallback[2]),
  ];
}

function rotate(q: Quat, v: Vec3): Vec3 {
  const [x, y, z, w] = q;
  const tx = 2 * (y * v[2] - z * v[1]);
  const ty = 2 * (z * v[0] - x * v[2]);
  const tz = 2 * (x * v[1] - y * v[0]);
  return [
    v[0] + w * tx + (y * tz - z * ty),
    v[1] + w * ty + (z * tx - x * tz),
    v[2] + w * tz + (x * ty - y * tx),
  ];
}

function localPose(entity: SceneEntity): Pose | undefined {
  const transform = (entity.components as Record<string, unknown>).Transform as
    | { pos?: unknown; quat?: unknown; scale?: unknown }
    | undefined;
  if (transform === undefined) return undefined;
  return {
    pos: readVec3(transform.pos, [0, 0, 0]),
    quat: [
      component(transform.quat, 0, 0),
      component(transform.quat, 1, 0),
      component(transform.quat, 2, 0),
      component(transform.quat, 3, 1),
    ],
    scale: readVec3(transform.scale, [1, 1, 1]),
  };
}

function compose(parent: Pose, child: Pose): Pose {
  const scaled: Vec3 = [
    child.pos[0] * parent.scale[0],
    child.pos[1] * parent.scale[1],
    child.pos[2] * parent.scale[2],
  ];
  const offset = rotate(parent.quat, scaled);
  const [ax, ay, az, aw] = parent.quat;
  const [bx, by, bz, bw] = child.quat;
  return {
    pos: [parent.pos[0] + offset[0], parent.pos[1] + offset[1], parent.pos[2] + offset[2]],
    quat: [
      aw * bx + ax * bw + ay * bz - az * by,
      aw * by - ax * bz + ay * bw + az * bx,
      aw * bz + ax * by - ay * bx + az * bw,
      aw * bw - ax * bx - ay * by - az * bz,
    ],
    scale: [
      parent.scale[0] * child.scale[0],
      parent.scale[1] * child.scale[1],
      parent.scale[2] * child.scale[2],
    ],
  };
}

const IDENTITY: Pose = { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] };

/** Parent and children of every entity whose authored parent is another entity of the Scene. */
function sceneHierarchy(
  scene: SceneAsset,
  keys: readonly string[],
): { parentOf: Map<string, string>; children: Map<string, string[]> } {
  const parentOf = new Map<string, string>();
  const children = new Map<string, string[]>();
  for (const key of keys) {
    const entity = scene.entities[key] as SceneEntity;
    const parent = (entity.components as Record<string, { parent?: unknown } | undefined>).ChildOf
      ?.parent;
    if (typeof parent !== 'string' || scene.entities[parent] === undefined || parent === key)
      continue;
    parentOf.set(key, parent);
    const list = children.get(parent);
    if (list === undefined) children.set(parent, [key]);
    else list.push(key);
  }
  return { parentOf, children };
}

/**
 * Splits one authored Scene into independently streamable cell Scenes.
 *
 * A root entity and everything parented under it stay together and go to the grid cell that
 * holds the root's position on the ground (XZ) plane. Entity keys and components are copied
 * unchanged, so a cell loads exactly the entities it was given. The result is deterministic for
 * a given Scene and options.
 */
export function partitionScene(scene: SceneAsset, options: ScenePartitionOptions): ScenePartition {
  const keys = Object.keys(scene.entities).sort();
  const { parentOf, children } = sceneHierarchy(scene, keys);

  interface Building {
    readonly layer: ScenePartitionLayer;
    readonly cell: readonly [number, number];
    readonly entities: Record<string, SceneEntity>;
    readonly min: Vec3;
    readonly max: Vec3;
  }
  const building = new Map<string, Building>();
  const persistent: Record<string, SceneEntity> = {};

  for (const root of keys) {
    if (parentOf.has(root)) continue;
    const rootEntity = scene.entities[root] as SceneEntity;
    const rootPose = localPose(rootEntity);
    const layer =
      rootPose === undefined
        ? undefined
        : options.layers.find((candidate) => candidate.select?.(root, rootEntity) ?? true);
    let target: Building | undefined;
    if (rootPose !== undefined && layer !== undefined) {
      const size = Math.max(layer.cellSize, Number.EPSILON);
      const cell = [
        Math.floor(rootPose.pos[0] / size),
        Math.floor(rootPose.pos[2] / size),
      ] as const;
      const id = `${layer.name}_${cell[0]}_${cell[1]}`;
      target = building.get(id);
      if (target === undefined) {
        target = {
          layer,
          cell,
          entities: {},
          min: [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
          max: [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY],
        };
        building.set(id, target);
      }
    }
    // Depth-first over the subtree with an explicit stack: authored hierarchies can be deep.
    const stack: { key: string; parent: Pose }[] = [{ key: root, parent: IDENTITY }];
    for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
      const entity = scene.entities[next.key] as SceneEntity;
      const local = localPose(entity);
      const world = local === undefined ? next.parent : compose(next.parent, local);
      if (target === undefined) {
        persistent[next.key] = entity;
      } else {
        target.entities[next.key] = entity;
        const extent =
          Math.max(0, options.extentOf?.(next.key, entity) ?? 0) *
          Math.max(Math.abs(world.scale[0]), Math.abs(world.scale[1]), Math.abs(world.scale[2]));
        for (let axis = 0; axis < 3; axis++) {
          const at = world.pos[axis] as number;
          target.min[axis] = Math.min(target.min[axis] as number, at - extent);
          target.max[axis] = Math.max(target.max[axis] as number, at + extent);
        }
      }
      for (const child of children.get(next.key) ?? []) stack.push({ key: child, parent: world });
    }
  }

  const skins = scene.skinGuids === undefined ? {} : { skinGuids: scene.skinGuids };
  const cells: ScenePartitionCell[] = [...building.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([id, cell]) => {
      const proxy = cell.layer.replaces;
      const proxyLayer =
        proxy === undefined ? undefined : options.layers.find((layer) => layer.name === proxy);
      let replaces: string | undefined;
      if (proxyLayer !== undefined) {
        const size = Math.max(proxyLayer.cellSize, Number.EPSILON);
        const centerX = (cell.cell[0] + 0.5) * cell.layer.cellSize;
        const centerZ = (cell.cell[1] + 0.5) * cell.layer.cellSize;
        const proxyId = `${proxyLayer.name}_${Math.floor(centerX / size)}_${Math.floor(centerZ / size)}`;
        // A detail cell with no authored proxy under it streams on its own.
        if (building.has(proxyId)) replaces = proxyId;
      }
      return {
        id,
        layer: cell.layer.name,
        scene: { kind: 'scene', entities: cell.entities, ...skins },
        bounds: { min: cell.min, max: cell.max },
        ...(replaces === undefined ? {} : { replaces }),
      };
    });
  return {
    cells,
    persistent:
      Object.keys(persistent).length === 0
        ? undefined
        : { kind: 'scene', entities: persistent, ...skins },
  };
}

/** The partition's cells as `WorldCell`s, given the published Scene GUID of each cell id. */
export function worldCellsOf(
  partition: ScenePartition,
  sceneOf: (cellId: string) => WorldCell['scene'],
): WorldPartition['cells'] {
  return partition.cells.map((cell) => ({
    id: cell.id,
    scene: sceneOf(cell.id),
    bounds: cell.bounds,
    layer: cell.layer,
    ...(cell.replaces === undefined ? {} : { replaces: cell.replaces }),
  }));
}
