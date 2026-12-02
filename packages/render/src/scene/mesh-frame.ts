import { deriveVertexCount, deriveVertexLayoutProjection } from '@forgeax/engine-geometry';
import type { AssetGuid, MeshAsset } from '@forgeax/engine-types';
import type { MaterialResource } from '../material-resource';
import { morphChannels, packMorphDeltas } from '../morph-attributes';
import { skinGeometryEnvelopes } from './skin-geometry';

// Five handle bits per branch. Common address prefixes take no nodes.
// Only a changed path is copied; every leaf is the accepted geometry itself.
type MeshDirectory = MeshGeometry | Branch;
class Branch {
  constructor(
    readonly first: number,
    readonly scale: number,
    readonly mask: number,
    readonly children: readonly (MeshDirectory | undefined)[],
  ) {}
}

const DIR_WIDTH = 32;
const DIR_TOP_STRIDE = 2 ** 50;
type GeometryChangeVisit = (
  before: MeshGeometry | undefined,
  after: MeshGeometry | undefined,
) => void;

const dirAddress = (node: MeshDirectory): number =>
  node instanceof Branch ? node.first / node.scale : node.handle;
const dirLane = (node: Branch, handle: number): number =>
  Math.floor(handle * node.scale) - node.first;
const dirEnd = (node: MeshDirectory): number =>
  node instanceof Branch ? (node.first + DIR_WIDTH) / node.scale : node.handle + 1;

function geometryAt(node: MeshDirectory | undefined, handle: number): MeshGeometry | undefined {
  while (node instanceof Branch) node = node.children[dirLane(node, handle)];
  return node?.handle === handle ? node : undefined;
}

function joinDirectory(left: MeshDirectory, right: MeshGeometry): Branch {
  const a = dirAddress(left),
    b = right.handle;
  let stride = left instanceof Branch ? DIR_WIDTH / left.scale : 1;
  while (
    stride < DIR_TOP_STRIDE &&
    Math.floor(a / (stride * DIR_WIDTH)) !== Math.floor(b / (stride * DIR_WIDTH))
  )
    stride *= DIR_WIDTH;
  const base =
    stride === DIR_TOP_STRIDE
      ? -(2 ** 53)
      : Math.floor(a / (stride * DIR_WIDTH)) * (stride * DIR_WIDTH);
  const first = Math.floor(a / stride) - base / stride,
    second = Math.floor(b / stride) - base / stride;
  const children: MeshDirectory[] = [];
  children[first] = left;
  children[second] = right;
  return new Branch(base / stride, 1 / stride, (1 << first) | (1 << second), children);
}

function publishGeometry(node: MeshDirectory | undefined, value: MeshGeometry): MeshDirectory {
  if (node === undefined) return value;
  if (!(node instanceof Branch))
    return node.handle === value.handle ? value : joinDirectory(node, value);
  const index = dirLane(node, value.handle);
  if (index < 0 || index >= DIR_WIDTH) return joinDirectory(node, value);
  const previous = node.children[index];
  const next = publishGeometry(previous, value);
  if (next === previous) return node;
  const children = node.children.slice();
  children[index] = next;
  return new Branch(node.first, node.scale, node.mask | (1 << index), children);
}

function removeGeometry(
  node: MeshDirectory | undefined,
  handle: number,
): MeshDirectory | undefined {
  if (!(node instanceof Branch)) return node?.handle === handle ? undefined : node;
  const index = dirLane(node, handle);
  const previous = node.children[index];
  if (previous === undefined) return node;
  const next = removeGeometry(previous, handle);
  if (next === previous) return node;
  const mask = next === undefined ? node.mask & ~(1 << index) : node.mask;
  if ((mask & (mask - 1)) === 0) return node.children[31 - Math.clz32(mask)];
  const children = node.children.slice();
  children[index] = next;
  return new Branch(node.first, node.scale, mask, children);
}

function visitGeometrySubtree(
  node: MeshDirectory,
  removed: boolean,
  visit: GeometryChangeVisit,
): void {
  if (!(node instanceof Branch)) {
    visit(removed ? node : undefined, removed ? undefined : node);
    return;
  }
  for (let bits = node.mask; bits !== 0; bits &= bits - 1)
    visitGeometrySubtree(
      node.children[31 - Math.clz32(bits & -bits)] as MeshDirectory,
      removed,
      visit,
    );
}

function visitBranchChanges(
  before: MeshDirectory,
  after: MeshDirectory,
  visit: GeometryChangeVisit,
): void {
  const left = before instanceof Branch ? before : undefined;
  const right = after instanceof Branch ? after : undefined;
  const outer =
    left !== undefined && (right === undefined || left.scale <= right.scale)
      ? left
      : (right as Branch);
  const a = left?.scale === outer.scale ? left : undefined;
  const b = right?.scale === outer.scale ? right : undefined;
  const oldLane = a === undefined ? dirLane(outer, dirAddress(before)) : -1;
  const newLane = b === undefined ? dirLane(outer, dirAddress(after)) : -1;
  const mask = (a?.mask ?? 1 << oldLane) | (b?.mask ?? 1 << newLane);
  for (let bits = mask; bits !== 0; bits &= bits - 1) {
    const i = 31 - Math.clz32(bits & -bits);
    visitGeometryChanges(
      i === oldLane ? before : a?.children[i],
      i === newLane ? after : b?.children[i],
      visit,
    );
  }
}

/** Equal subtrees retain identity. Compressed branches align at their enclosing digit. */
function visitGeometryChanges(
  before: MeshDirectory | undefined,
  after: MeshDirectory | undefined,
  visit: GeometryChangeVisit,
): void {
  if (before === after) return;
  if (before === undefined) {
    visitGeometrySubtree(after as MeshDirectory, false, visit);
    return;
  }
  if (after === undefined) {
    visitGeometrySubtree(before, true, visit);
    return;
  }
  if (dirEnd(before) <= dirAddress(after)) {
    visitGeometrySubtree(before, true, visit);
    visitGeometrySubtree(after, false, visit);
  } else if (dirEnd(after) <= dirAddress(before)) {
    visitGeometrySubtree(after, false, visit);
    visitGeometrySubtree(before, true, visit);
  } else if (!(before instanceof Branch) && !(after instanceof Branch)) visit(before, after);
  else visitBranchChanges(before, after, visit);
}

const EMPTY_MATERIALS: readonly MaterialResource[] = Object.freeze([]);

/** Shared geometry facts. Vertex bytes remain with the asset and GPU residency owners. */
export interface MeshGeometry {
  readonly handle: number;
  /** Exact producer revision used to capture metadata; absent on unqualified callers. */
  readonly source?: { readonly identity: string; readonly revision: number };
  readonly bounds: Float32Array | undefined;
  /** Shared base-position enclosure, derived only on admitted Mesh changes.
   * Absence forbids Skin culling; never substitute the rigid/bind-pose box.
   */
  readonly skinEnvelopes: Float32Array | undefined;
  /** Compact selected canonical target channels; derived once per admitted Mesh. */
  readonly morph: MeshMorphDeltas | undefined;
  readonly layout: ReturnType<typeof deriveVertexLayoutProjection>;
  readonly indexed: boolean;
  readonly materialSlots: MeshAsset['materialSlots'];
  readonly materials: readonly MaterialResource[];
  readonly submeshes: MeshAsset['submeshes'];
  readonly lods: MeshAsset['lods'];
  readonly lodHysteresis: MeshAsset['lodHysteresis'];
}

export interface MeshMorphDeltas {
  readonly vertexCount: number;
  readonly targetCount: number;
  readonly channels: number;
  readonly deltas: Float32Array;
}

function morphDeltas(
  mesh: MeshAsset,
  layout: ReturnType<typeof deriveVertexLayoutProjection>,
): MeshMorphDeltas | undefined {
  const targets = mesh.morphTargets;
  if (targets === undefined) return undefined;
  const vertexCount = deriveVertexCount(mesh.vertices, layout);
  if (vertexCount === undefined || vertexCount <= 0) return undefined;
  const channels = morphChannels(mesh, layout, vertexCount);
  if (channels === undefined) return undefined;
  return {
    vertexCount,
    targetCount: targets.length,
    channels: channels.reduce((mask, channel) => mask | channel.bit, 0),
    deltas: packMorphDeltas(mesh, vertexCount, channels),
  };
}

/** Immutable geometry facts shared by culling, material dispatch and draw recording. */
export class MeshFrame {
  readonly identity = Symbol();

  constructor(private readonly root?: MeshDirectory) {}

  get(handle: number | undefined): MeshGeometry | undefined {
    return handle === undefined ? undefined : geometryAt(this.root, handle);
  }

  with(
    handle: number,
    mesh: MeshAsset,
    materials: readonly MaterialResource[] = EMPTY_MATERIALS,
    provenance?: { readonly identity: string; readonly revision: number },
  ): MeshFrame {
    // Only metadata is captured. A range edit may mutate the asset's backing bytes,
    // while old frames must retain their original bounds and section description.
    const source = mesh.aabb;
    const bounds =
      source !== undefined &&
      source.length >= 6 &&
      source.every(Number.isFinite) &&
      (source[0] as number) <= (source[3] as number) &&
      (source[1] as number) <= (source[4] as number) &&
      (source[2] as number) <= (source[5] as number)
        ? source.slice()
        : undefined;
    const layout = deriveVertexLayoutProjection(mesh.attributes);
    return this.withGeometry({
      handle,
      ...(provenance === undefined ? {} : { source: Object.freeze({ ...provenance }) }),
      bounds,
      skinEnvelopes: skinGeometryEnvelopes(mesh),
      morph: morphDeltas(mesh, layout),
      layout,
      indexed: mesh.indices !== undefined,
      materialSlots: captureMaterialSlots(mesh.materialSlots, this.get(handle)?.materialSlots),
      materials,
      submeshes: mesh.submeshes,
      lods: mesh.lods,
      lodHysteresis: mesh.lodHysteresis,
    });
  }

  /** Consume already-captured metadata without rereading the asset or deriving it again. */
  withGeometry(geometry: MeshGeometry): MeshFrame {
    if (!Number.isSafeInteger(geometry.handle))
      throw new RangeError('Mesh handle must be a safe integer');
    return new MeshFrame(publishGeometry(this.root, geometry));
  }

  without(handle: number): MeshFrame {
    const next = removeGeometry(this.root, handle);
    return next === this.root ? this : new MeshFrame(next);
  }

  changesSince(
    previous: MeshFrame,
    visit: (before: MeshGeometry | undefined, after: MeshGeometry | undefined) => void,
  ): void {
    visitGeometryChanges(previous.root, this.root, visit);
  }
}

/** Detach admission facts once; unchanged slots keep the accepted Pass binding table. */
function captureMaterialSlots(
  source: MeshAsset['materialSlots'],
  previous: MeshAsset['materialSlots'] | undefined,
): MeshAsset['materialSlots'] {
  let slots: Array<MeshAsset['materialSlots'][number]> | undefined =
    previous?.length === source.length ? undefined : [];
  let index = 0;
  for (const { slotName, sourceKey, defaultMaterial } of source) {
    const old = previous?.[index];
    if (
      old !== undefined &&
      old.slotName === slotName &&
      old.sourceKey === sourceKey &&
      sameMaterialDefault(old.defaultMaterial, defaultMaterial)
    ) {
      slots?.push(old);
    } else {
      slots ??= previous?.slice(0, index) ?? [];
      slots.push(
        Object.freeze({
          slotName,
          ...(sourceKey === undefined ? {} : { sourceKey }),
          ...(defaultMaterial === undefined
            ? {}
            : {
                defaultMaterial:
                  typeof defaultMaterial === 'number'
                    ? defaultMaterial
                    : (defaultMaterial.slice() as AssetGuid),
              }),
        }),
      );
    }
    index++;
  }
  return slots === undefined && previous !== undefined ? previous : Object.freeze(slots ?? []);
}

function sameMaterialDefault(
  a: MeshAsset['materialSlots'][number]['defaultMaterial'],
  b: MeshAsset['materialSlots'][number]['defaultMaterial'],
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || typeof a === 'number' || typeof b === 'number')
    return false;
  return a.length === b.length && a.every((value, index) => value === b[index]);
}
