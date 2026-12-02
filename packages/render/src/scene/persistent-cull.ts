import { box3, frustum } from '@forgeax/engine-math';
import { buildCameraFrusta } from '../camera-frusta';
import {
  assertRenderResidencySelection,
  type RenderResidencySelection,
  residencySelected,
} from '../gpu-driven/batch-residency';
import type { GpuDrawSelection } from '../gpu-driven/draw-selection';
import type {
  CameraAdmission,
  DispatchEntry,
  DispatchList,
  ExtractedFrame,
  GpuOwnedFrame,
  RenderableSnapshot,
  ResidualCameraAdmission,
} from '../render-system-extract';
import { sameMaterialCullingBounds } from '../standard-displacement-bounds';
import { SubsurfaceSelection } from '../subsurface/selection';
import { withRenderableIndex } from './dispatch-entry';
import type { FrameList } from './frame-list';
import { FrameSet, popcount } from './frame-set';
import { nodes } from './frame-tree';
import {
  capturedDispatchAddresses,
  MaterialFrame,
  projectCapturedViewDispatch,
  writeCapturedCasterRanks,
} from './material-dispatch';
import { slotContent } from './mesh-draw';
import type { MeshFrame, MeshGeometry } from './mesh-frame';
import type { PersistentShadowCasterProjection } from './render-scene';
import { writeSnapshotWorldBounds } from './render-scene-snapshots';
import type { RenderSceneSlot } from './render-scene-types';
import { sceneDrawContentOf } from './render-scene-view';
import type { RowContent } from './row-contents';
import type { SceneSlotFrame } from './scene-slots';
import { SelectedSceneDrawRows } from './selected-draw-rows';
import { buildShadowFrusta } from './shadow-visibility';
import type { SkinSceneFrame } from './skin-scene-inputs';

// Four words per 32 input ranks: admitted, shadow-only, prefix rank, camera-hidden.
const CULL_STRIDE = 4;
const CULL_ADMITTED = 0;
const CULL_SHADOW_ONLY = 1;
const CULL_FIRST_RANK = 2;
const CULL_CAMERA_HIDDEN = 3;

class CullProjection {
  private readonly words: Uint32Array;
  constructor(readonly capacity: number) {
    this.words = new Uint32Array(Math.ceil(capacity / 32) * CULL_STRIDE);
  }
  reset(rows: number): void {
    this.words.fill(0, 0, Math.ceil(rows / 32) * CULL_STRIDE);
  }
  admit(index: number, shadowOnly: boolean): void {
    const base = (index >>> 5) * CULL_STRIDE,
      bit = 1 << (index & 31);
    this.words[base + CULL_ADMITTED] = (this.words[base + CULL_ADMITTED] as number) | bit;
    if (shadowOnly)
      this.words[base + CULL_SHADOW_ONLY] = (this.words[base + CULL_SHADOW_ONLY] as number) | bit;
  }
  hide(index: number): void {
    const at = (index >>> 5) * CULL_STRIDE + CULL_CAMERA_HIDDEN;
    this.words[at] = (this.words[at] as number) | (1 << (index & 31));
  }
  finish(rows: number, previous: CullProjection | undefined): boolean {
    let count = 0,
      same = previous !== undefined;
    const end = Math.ceil(rows / 32) * CULL_STRIDE;
    for (let base = 0; base < end; base += CULL_STRIDE) {
      const selected = this.words[base + CULL_ADMITTED] as number;
      this.words[base + CULL_FIRST_RANK] = count;
      count += popcount(selected);
      if (
        same &&
        previous &&
        (selected !== previous.words[base + CULL_ADMITTED] ||
          this.words[base + CULL_SHADOW_ONLY] !== previous.words[base + CULL_SHADOW_ONLY])
      )
        same = false;
    }
    return same;
  }
  address(index: number, shadow: boolean): number {
    if (!Number.isInteger(index) || index < 0 || index >= this.capacity) return -1;
    const base = (index >>> 5) * CULL_STRIDE,
      bit = 1 << (index & 31),
      selected = this.words[base + CULL_ADMITTED] as number;
    if (!(selected & bit) || (!shadow && (this.words[base + CULL_SHADOW_ONLY] as number) & bit))
      return -1;
    return (this.words[base + CULL_FIRST_RANK] as number) + popcount(selected & (bit - 1));
  }
  slots(source: SceneSlotFrame, hidden: boolean): FrameSet {
    const channel = hidden ? CULL_CAMERA_HIDDEN : CULL_ADMITTED;
    return FrameSet.fromOrderedWords((write) => {
      if (source.capacity === source.length) {
        const end = Math.ceil(source.length / 32);
        for (let word = 0; word < end; word++) {
          const value = this.words[word * CULL_STRIDE + channel] as number;
          if (value !== 0) write(word, value);
        }
        return;
      }
      let rank = 0;
      for (const page of nodes(source.root)) {
        for (let half = 0; half < 2; half++) {
          const occupied = (half === 0 ? page.value.lowMask : page.value.highMask) >>> 0;
          if (!occupied) continue;
          const base = (rank >>> 5) * CULL_STRIDE + channel,
            shift = rank & 31,
            count = popcount(occupied);
          let selected = (this.words[base] as number) >>> shift;
          if (shift + count > 32)
            selected |= (this.words[base + CULL_STRIDE] as number) << (32 - shift);
          rank += count;
          const mask = 0xffffffff >>> (32 - count);
          selected = (selected & mask) >>> 0;
          if (!selected) continue;
          let physical = selected === mask ? occupied : selected;
          if (selected !== mask && count !== 32) {
            physical = 0;
            for (let rem = occupied; selected; rem &= rem - 1, selected >>>= 1)
              if (selected & 1) physical |= rem & -rem;
          }
          write(page.key * 2 + half, physical >>> 0);
        }
      }
    });
  }
}

/** Conservative proof over this cull's actual residual bounds and Mesh reads. */
export class ResidualBoundsProof {
  private extent: box3.Box3 | undefined;
  private meshReads: WeakSet<MeshGeometry> | undefined;

  constructor(previous?: ResidualBoundsProof) {
    this.extent =
      previous === undefined || previous.extent !== undefined ? box3.create() : undefined;
    if (previous?.extent !== undefined) this.extent?.set(previous.extent);
    this.meshReads = previous === undefined ? new WeakSet() : previous.meshReads;
  }

  record(
    source: Pick<RenderableSnapshot, 'assetHandle' | 'terrainSection' | 'generatedMesh'>,
    meshes: MeshFrame,
    bounds?: box3.Box3,
  ): void {
    if (
      source.assetHandle !== undefined &&
      source.generatedMesh === undefined &&
      source.terrainSection === undefined
    ) {
      const mesh = meshes.get(source.assetHandle);
      if (mesh === undefined) this.meshReads = undefined;
      else this.meshReads?.add(mesh);
    }
    const extent = this.extent;
    if (extent === undefined || bounds === undefined) return;
    for (let axis = 0; axis < 3; axis++) {
      const min = bounds[axis] as number,
        max = bounds[axis + 3] as number;
      if (!Number.isFinite(min) || !Number.isFinite(max) || min > max) {
        this.extent = undefined;
        return;
      }
      extent[axis] = Math.min(extent[axis] as number, min);
      extent[axis + 3] = Math.max(extent[axis + 3] as number, max);
    }
  }

  meshesUnchanged(previous: MeshFrame, current: MeshFrame): boolean {
    if (previous === current) return true;
    const reads = this.meshReads;
    if (reads === undefined) return false;
    let same = true;
    current.changesSince(previous, (left) => {
      if (left !== undefined && reads.has(left)) same = false;
    });
    return same;
  }

  enclosed(planes: readonly Float32Array[]): boolean {
    if (planes.length === 0 || planes.some((camera) => camera.length === 0)) return true;
    const extent = this.extent;
    if (extent === undefined) return false;
    return (
      (extent[0] as number) > (extent[3] as number) ||
      planes.some((camera) => this.inside(camera, extent))
    );
  }

  private inside(planes: Float32Array, extent: box3.Box3): boolean {
    for (let at = 0; at < planes.length; at += 4) {
      const nx = planes[at] as number,
        ny = planes[at + 1] as number,
        nz = planes[at + 2] as number;
      const x = extent[nx >= 0 ? 0 : 3] as number,
        y = extent[ny >= 0 ? 1 : 4] as number,
        z = extent[nz >= 0 ? 2 : 5] as number;
      if (!(nx * x + ny * y + nz * z + (planes[at + 3] as number) >= 0)) return false;
    }
    return true;
  }
}

export interface ViewCullStorage {
  value: PersistentCullMemo | undefined;
  scratch?: CullProjection | undefined;
  casterWords?: Uint32Array | undefined;
  shadowFrusta?: frustum.Frustum[] | undefined;
  active?: boolean;
}

/** Last published row addresses and dispatch for this view. */
export interface PersistentCullMemo {
  readonly residencySelection: RenderResidencySelection | undefined;
  readonly meshes: MeshFrame | undefined;
  readonly sourceSubsurface: SubsurfaceSelection;
  readonly authorSubsurface: SubsurfaceSelection;
  readonly admittedSubsurface: SubsurfaceSelection;
  readonly sourceRenderables: FrameList<RenderableSnapshot>;
  readonly sourceOwner: object;
  readonly sourceRevision: number;
  readonly sourceDispatch: DispatchList;
  /** Source of each remapped output address, bounded by this view's emitted work. */
  readonly remappedSources?: DispatchEntry[];
  readonly projection: CullProjection;
  readonly rowCount: number;
  readonly renderables: FrameList<RenderableSnapshot>;
  readonly dispatch: DispatchList;
  readonly nativeSlots?: SceneSlotFrame['identities'] | undefined;
  readonly members?: FrameSet | undefined;
}

interface PersistentCullResult {
  frame: ExtractedFrame;
  subsurface: PersistentShadowCasterProjection['content']['subsurface'];
}

function assertResidencyCurrent(selection: RenderResidencySelection | undefined): void {
  if (selection !== undefined) assertRenderResidencySelection(selection);
}

function snapshotWorldBounds(
  snapshot: RenderableSnapshot,
  _index: number,
  out: box3.Box3,
): boolean {
  return snapshot.frustumCulled !== false && writeSnapshotWorldBounds(out, snapshot);
}

function copyBox6(src: ArrayLike<number>, srcOff: number, dst: Float32Array, dstOff: number): void {
  for (let i = 0; i < 6; i++) dst[dstOff + i] = src[srcOff + i] as number;
}

const BATCH_CULL_CONTENTS: (RowContent | undefined)[] = [];
let BATCH_CULL_RANKS = new Int32Array(256);
let BATCH_CULL_ENTITIES = new Int32Array(256);
let BATCH_CULL_BOUNDS_INDEX = new Int32Array(256);

function ensureBatchCullCapacity(count: number): void {
  if (BATCH_CULL_RANKS.length >= count) return;
  let cap = BATCH_CULL_RANKS.length;
  while (cap < count) cap *= 2;
  BATCH_CULL_RANKS = new Int32Array(cap);
  BATCH_CULL_ENTITIES = new Int32Array(cap);
  BATCH_CULL_BOUNDS_INDEX = new Int32Array(cap);
}

const NOOP_FILL_WORLD_AABBS = (): void => {};

type SlotBoundsWriter = (row: RenderSceneSlot, out: box3.Box3) => boolean;
type SlotPoseBoundsWriter = (
  slot: number,
  version: number,
  content: RowContent,
  column: Float32Array,
  offset: number,
  out: box3.Box3,
) => boolean;

export function cullPersistentFrame(
  frame: ExtractedFrame,
  materials: MaterialFrame,
  boundsOf: (
    snapshot: RenderableSnapshot,
    index: number,
    out: box3.Box3,
  ) => boolean = snapshotWorldBounds,
  memo?: ViewCullStorage,
  gpuCulled?: (snapshot: RenderableSnapshot) => boolean,
  meshes?: MeshFrame,
  sourceOwner: object = frame.renderables,
  sourceRevision = 0,
  residencySelection?: RenderResidencySelection,
  boundsOfPose?: SlotPoseBoundsWriter,
  renderKernel?: import('../record/render-kernel-bridge').RenderKernelBridge,
): PersistentCullResult {
  assertResidencyCurrent(residencySelection);
  const rows = frame.renderables.length;
  const owner = memo?.active ? undefined : memo;
  const previous = owner?.value;
  let scratch = owner?.scratch;

  if (
    scratch === undefined ||
    scratch.capacity < rows ||
    (scratch.capacity > 16384 && scratch.capacity > rows * 4)
  )
    scratch = new CullProjection(Math.max(rows, Math.min(rows * 2, (scratch?.capacity ?? 0) * 2)));
  if (owner !== undefined) owner.active = true;
  try {
    return new PersistentFrameCull(
      frame,
      materials,
      boundsOf,
      owner,
      gpuCulled,
      meshes,
      sourceOwner,
      sourceRevision,
      residencySelection,
      scratch,
      boundsOfPose,
      renderKernel,
    ).run();
  } finally {
    if (owner !== undefined) {
      owner.active = false;
      if ((owner.casterWords?.length ?? 0) > Math.max(512, Math.ceil(rows / 32) * 4))
        owner.casterWords = undefined;
      // The emitted frame owns renderables and dispatch. Only the cull owner reads addresses.
      const available = owner.value?.projection === scratch ? previous?.projection : scratch;
      owner.scratch =
        (available?.capacity ?? 0) > Math.max(16384, rows * 4) ? undefined : available;
    }
  }
}

/** One cull of a persistent frame: camera/shadow admission, then memoized projection. */
class PersistentFrameCull {
  private readonly previous: PersistentCullMemo | undefined;
  private readonly newSources: boolean;
  private readonly sourceSubsurface: SubsurfaceSelection;
  private authorSubsurface: SubsurfaceSelection;
  private clippedAuthorRow = false;
  // Shadow casters are not constrained by the display camera. Keep the
  // primary camera cull intact, but admit a caster that is outside every
  // camera frustum when its bounds intersect one of the active light-space
  // frusta. This is especially important for point-light cube faces: the
  // caster can be behind the camera while still occluding the receiver.
  private casterWords: Uint32Array | undefined;
  private shadowFrusta: ReturnType<typeof buildShadowFrusta> | undefined;
  private readonly visibility: FrameCameraVisibility;
  private readonly cameraPlanes: readonly Float32Array[];
  private readonly worldAabb = box3.create();
  private total = 0;
  private culled = 0;
  private visibleCount = 0;
  private hasHiddenSlots = false;
  private columns: ReturnType<typeof sceneDrawContentOf>;
  private shadowOnlyRows = false;
  private visible: RenderableSnapshot[] | undefined;

  constructor(
    private readonly frame: ExtractedFrame,
    private readonly materials: MaterialFrame,
    private readonly boundsOf: (
      snapshot: RenderableSnapshot,
      index: number,
      out: box3.Box3,
    ) => boolean,
    private readonly memo: ViewCullStorage | undefined,
    private readonly gpuCulled: ((snapshot: RenderableSnapshot) => boolean) | undefined,
    private readonly meshes: MeshFrame | undefined,
    private readonly sourceOwner: object,
    private readonly sourceRevision: number,
    private readonly residencySelection: RenderResidencySelection | undefined,
    private readonly projection: CullProjection,
    private readonly boundsOfPose: SlotPoseBoundsWriter | undefined,
    private readonly renderKernel:
      | import('../record/render-kernel-bridge').RenderKernelBridge
      | undefined,
  ) {
    const previous = memo?.value;
    this.previous = previous;
    this.newSources =
      previous?.sourceOwner !== sourceOwner ||
      previous?.sourceRevision !== sourceRevision ||
      previous?.residencySelection !== residencySelection ||
      previous?.meshes !== meshes;
    this.sourceSubsurface =
      this.newSources || previous === undefined
        ? new SubsurfaceSelection()
        : previous.sourceSubsurface;
    this.authorSubsurface =
      this.newSources || previous === undefined ? this.sourceSubsurface : previous.authorSubsurface;
    this.cameraPlanes = buildCameraFrusta(frame.cameras);
    this.visibility = new FrameCameraVisibility(residencySelection);
    this.projection.reset(frame.renderables.length);
  }

  run(): PersistentCullResult {
    const sequence = this.frame.renderables;
    const writeBounds = this.boundsOfPose;
    const rows =
      writeBounds !== undefined && this.gpuCulled === undefined
        ? sceneDrawContentOf(sequence)
        : undefined;
    let admission: CameraAdmission | undefined;
    if (rows?.permitsSlotCull(this.residencySelection) && writeBounds !== undefined) {
      this.columns = rows;
      const slotAdmission = rows.source.length === rows.source.identities.size;
      this.cullNativeSlotRows(rows, writeBounds, slotAdmission);
      if (slotAdmission) {
        const hidden = this.hasHiddenSlots
          ? this.projection.slots(rows.source, true)
          : new FrameSet();
        if (this.visibility.acceptSlots(rows.source.identities, hidden))
          admission = { sceneOwner: this.sourceOwner, residency: this.residencySelection, hidden };
      }
    } else {
      let index = 0;
      for (const candidate of sequence) {
        if (candidate !== undefined) this.projectCandidate(candidate, index);
        index++;
      }
    }
    // Scratch belongs to this cull owner and never escapes into a published frame.
    if (this.memo !== undefined) this.memo.shadowFrusta = this.shadowFrusta;
    const frustumStats = this.visibility.frustumStats(this.culled, this.total);
    const materials = this.materials;
    this.sourceSubsurface.adopt(materials);
    this.authorSubsurface.adopt(materials);
    const previous = this.previous;
    // Dispatch addresses depend only on the projection, not on row snapshots.
    const equalRanks = this.projection.finish(
      sequence.length,
      previous?.rowCount === sequence.length ? previous.projection : undefined,
    );
    const sameAddresses =
      previous !== undefined && equalRanks && previous.renderables.length === this.visibleCount;
    const columns = this.columns;
    const sameVisibility =
      sameAddresses &&
      (columns === undefined
        ? this.visible === undefined && previous.nativeSlots === undefined
        : previous.nativeSlots === columns.source.identities &&
          previous.sourceRenderables === sequence);
    let members: FrameSet | undefined;
    let selected: FrameList<RenderableSnapshot>;
    if (columns === undefined) {
      selected = sameVisibility
        ? previous.renderables
        : (this.visible ?? previous?.renderables.slice(0, this.visibleCount) ?? []);
    } else if (this.visibleCount === sequence.length) {
      selected = sequence;
    } else {
      members =
        sameAddresses && previous.nativeSlots === columns.source.identities
          ? previous.members
          : undefined;
      members ??= this.projection.slots(columns.source, false);
      selected = sameVisibility
        ? previous.renderables
        : new SelectedSceneDrawRows(
            columns,
            members,
            sameAddresses &&
              previous.sourceDispatch === this.frame.dispatch &&
              previous.members === members &&
              previous.renderables instanceof SelectedSceneDrawRows
              ? previous.renderables.dispatchDomain
              : undefined,
          );
    }
    // A subset of an authored set with zero profiles and no errors has zero demand.
    // If a material later activates scattering, intersect the current visibility even
    // when the addresses are identical to the last frame that had no demand.
    let admittedSubsurface = this.authorSubsurface;
    if (this.clippedAuthorRow && this.authorSubsurface.demand !== 0) {
      if (
        sameVisibility &&
        !this.newSources &&
        previous.admittedSubsurface !== previous.authorSubsurface
      ) {
        admittedSubsurface = previous.admittedSubsurface;
      } else {
        admittedSubsurface = new SubsurfaceSelection();
        if (columns !== undefined)
          columns.findDrawContent(
            true,
            (_entity, content) => {
              admittedSubsurface.add(content, materials, this.meshes);
              return undefined;
            },
            undefined,
            members,
          );
        else for (const source of selected) admittedSubsurface.add(source, materials, this.meshes);
      }
      admittedSubsurface.adopt(materials);
    }
    const sourceDispatch = this.frame.dispatch;
    const passProjection =
      columns !== undefined &&
      selected === sequence &&
      !this.shadowOnlyRows &&
      capturedDispatchAddresses(sourceDispatch, columns.source)
        ? { dispatch: sourceDispatch, remappedSources: undefined }
        : sameAddresses && previous.sourceDispatch === sourceDispatch
          ? previous
          : this.remapDispatch(
              selected instanceof SelectedSceneDrawRows &&
                columns !== undefined &&
                capturedDispatchAddresses(sourceDispatch, columns.source)
                ? selected.dispatchDomain
                : undefined,
            );
    if (this.memo !== undefined) {
      this.memo.value = {
        meshes: this.meshes,
        sourceSubsurface: this.sourceSubsurface,
        authorSubsurface: this.authorSubsurface,
        admittedSubsurface,
        sourceRenderables: sequence,
        sourceOwner: this.sourceOwner,
        sourceRevision: this.sourceRevision,
        residencySelection: this.residencySelection,
        sourceDispatch,
        ...(passProjection.remappedSources === undefined
          ? {}
          : { remappedSources: passProjection.remappedSources }),
        projection: sameAddresses ? previous.projection : this.projection,
        rowCount: sequence.length,
        renderables: selected,
        dispatch: passProjection.dispatch,
        nativeSlots: columns?.source.identities,
        members,
      };
    }
    assertResidencyCurrent(this.residencySelection);
    return {
      frame: {
        ...this.frame,
        renderables: selected,
        dispatch: passProjection.dispatch,
        frustumStats,
        cameraVisible: this.visibility.cameraVisible,
        cameraAdmission: admission,
      },
      subsurface: {
        source: this.sourceSubsurface.demand,
        authorVisible: this.authorSubsurface.demand,
        admitted: admittedSubsurface.demand,
      },
    };
  }

  private cullNativeSlotRows(
    rows: NonNullable<ReturnType<typeof sceneDrawContentOf>>,
    writeBounds: SlotPoseBoundsWriter,
    slotAdmission: boolean,
  ): void {
    const kernel = this.renderKernel;
    const hotPath = kernel?.acquireHotPath();
    if (
      kernel !== undefined &&
      hotPath !== undefined &&
      rows.source.length >= 32 &&
      this.cameraPlanes.length > 0 &&
      this.cameraPlanes.every((p) => p.length === 24)
    ) {
      this.runBatchedSlotCull(rows, writeBounds, slotAdmission, kernel, hotPath);
      return;
    }
    rows.source.visitPoses((slot, version, content, column, offset, rank, entity) => {
      if (content.terrainSection !== undefined || content.generatedMesh !== undefined) {
        const record = rows.source.slotAt(slot);
        if (record !== undefined) this.projectCandidate(rows.project(record), rank);
        return;
      }
      if (!this.authorAdmits(content, rows)) return;
      const bounded =
        content.frustumCulled !== false &&
        writeBounds(slot, version, content, column, offset, this.worldAabb);
      const shadowOnly = this.cameraAdmission(content, entity, rank, bounded, slotAdmission);
      rows.validateCullContent(content);
      if (shadowOnly !== undefined) this.admitAddress(rank, shadowOnly);
    });
  }

  private runBatchedSlotCull(
    rows: NonNullable<ReturnType<typeof sceneDrawContentOf>>,
    writeBounds: SlotPoseBoundsWriter,
    slotAdmission: boolean,
    kernel: import('../record/render-kernel-bridge').RenderKernelBridge,
    hotPath: import('@forgeax/engine-render-kernel/hot-path').RenderKernelHotPath,
  ): void {
    const rowCount = rows.source.length;
    ensureBatchCullCapacity(rowCount);
    const items = BATCH_CULL_CONTENTS;
    const ranks = BATCH_CULL_RANKS;
    const entities = BATCH_CULL_ENTITIES;
    const boundsIndices = BATCH_CULL_BOUNDS_INDEX;
    const dstAabbs = hotPath.borrowWorldAabbCullBuffers(
      rowCount,
      this.cameraPlanes.length,
    ).worldAabbs;
    let itemCount = 0;
    let packed = 0;
    try {
      rows.source.visitPoses((slot, version, content, column, offset, rank, entity) => {
        if (content.terrainSection !== undefined || content.generatedMesh !== undefined) {
          items[itemCount] = undefined;
          ranks[itemCount] = rank;
          entities[itemCount] = slot;
          boundsIndices[itemCount] = -2;
          itemCount++;
          return;
        }
        if (!this.authorAdmits(content, rows)) return;
        const bounded =
          content.frustumCulled !== false &&
          writeBounds(slot, version, content, column, offset, this.worldAabb);
        items[itemCount] = content;
        ranks[itemCount] = rank;
        entities[itemCount] = entity;
        if (bounded) {
          copyBox6(this.worldAabb, 0, dstAabbs, packed * 6);
          boundsIndices[itemCount] = packed++;
        } else boundsIndices[itemCount] = -1;
        itemCount++;
      });
      const visBits =
        packed > 0
          ? kernel.cullWorldAabbs(packed, this.cameraPlanes, NOOP_FILL_WORLD_AABBS).bits
          : undefined;
      for (let i = 0; i < itemCount; i++) {
        const boundsIndex = boundsIndices[i] as number;
        const rank = ranks[i] as number;
        const entityOrSlot = entities[i] as number;
        if (boundsIndex === -2) {
          const record = rows.source.slotAt(entityOrSlot);
          if (record !== undefined) this.projectCandidate(rows.project(record), rank);
          continue;
        }
        const row = items[i] as RowContent;
        let shadowOnly: boolean | undefined = false;
        if (boundsIndex >= 0) {
          this.total++;
          if (
            visBits === undefined ||
            ((visBits[boundsIndex >>> 5] ?? 0) & (1 << (boundsIndex & 31))) === 0
          ) {
            copyBox6(dstAabbs, boundsIndex * 6, this.worldAabb, 0);
            shadowOnly = this.admitCulled(row, entityOrSlot, rank, slotAdmission);
          }
        }
        rows.validateCullContent(row);
        if (shadowOnly !== undefined) this.admitAddress(rank, shadowOnly);
      }
    } finally {
      for (let i = 0; i < itemCount; i++) items[i] = undefined;
      items.length = 0;
    }
  }

  private admitCulled(
    candidate: RowContent,
    entity: number,
    index: number,
    slotAdmission: boolean,
  ): boolean | undefined {
    this.culled++;
    if (slotAdmission && candidate.nativeDraw === undefined) {
      this.projection.hide(index);
      this.hasHiddenSlots = true;
    } else this.visibility.hide(entity, candidate);
    if (this.shadowCasterVisible(index)) return true;
    this.clippedAuthorRow = true;
    return undefined;
  }

  private projectCandidate(candidate: RenderableSnapshot, index: number): void {
    if (!this.authorAdmits(candidate)) return;
    if (this.gpuCulled?.(candidate) === true) {
      this.visibility.defer(candidate, index, this.boundsOf, this.cameraPlanes);
      this.admit(candidate, index, false);
      return;
    }
    const shadowOnly = this.cameraAdmission(
      candidate,
      candidate.entityKey,
      index,
      this.boundsOf(candidate, index, this.worldAabb),
    );
    if (shadowOnly !== undefined) this.admit(candidate, index, shadowOnly);
  }

  private authorAdmits(
    candidate: RowContent,
    rows?: NonNullable<ReturnType<typeof sceneDrawContentOf>>,
  ): boolean {
    if (!residencySelected(this.residencySelection, candidate.residencyGroup)) return false;
    if (this.newSources) {
      const source = rows?.cullContent(candidate) ?? candidate;
      if (candidate.authorVisible === false && this.authorSubsurface === this.sourceSubsurface)
        this.authorSubsurface = this.sourceSubsurface.fork();
      this.sourceSubsurface.add(source, this.materials, this.meshes);
      if (candidate.authorVisible !== false && this.authorSubsurface !== this.sourceSubsurface)
        this.authorSubsurface.add(source, this.materials, this.meshes);
    }
    if (candidate.authorVisible === false) {
      this.culled += 1;
      return false;
    }
    return true;
  }

  /** A bounded row outside display frusta may still cast into a visible light. */
  private cameraAdmission(
    candidate: RowContent,
    entity: number,
    index: number,
    bounded: boolean,
    slotAdmission = false,
  ): boolean | undefined {
    if (!bounded) return false;
    this.total++;
    if (cameraBoundsVisible(this.cameraPlanes, this.worldAabb)) return false;
    return this.admitCulled(candidate, entity, index, slotAdmission);
  }

  /** Is this camera-culled row a shadow caster inside an active light frustum? */
  private shadowCasterVisible(index: number): boolean {
    if (this.casterWords === undefined) {
      const count = this.frame.renderables.length;
      const words = Math.ceil(count / 32);
      const resident = this.memo?.casterWords;
      const flags =
        resident !== undefined &&
        resident.length >= words &&
        resident.length <= Math.max(512, words * 4)
          ? resident
          : new Uint32Array(words);
      flags.fill(0, 0, words);
      if (!writeCapturedCasterRanks(this.frame.dispatch, flags, count)) {
        for (const draw of this.frame.dispatch) {
          const row = draw.renderableIndex;
          if (draw.tags.LightMode === 'ShadowCaster' && row >= 0 && row < count) {
            const word = row >>> 5;
            flags[word] = (flags[word] ?? 0) | (1 << (row & 31));
          }
        }
      }
      this.casterWords = flags;
      if (this.memo !== undefined) this.memo.casterWords = flags;
    }
    if (((this.casterWords[index >>> 5] ?? 0) & (1 << (index & 31))) === 0) return false;
    this.shadowFrusta ??= buildShadowFrusta(
      this.frame.lights,
      this.frame.cameras[0],
      this.memo?.shadowFrusta,
    );
    const frusta = this.shadowFrusta;
    for (let light = 0; light < frusta.length; light++) {
      if (frustum.intersectsBox(frusta[light] as frustum.Frustum, this.worldAabb as box3.Box3Like))
        return true;
    }
    return false;
  }

  private admit(source: RenderableSnapshot, index: number, shadowOnly: boolean): void {
    const previous = this.previous;
    const visibleCount = this.admitAddress(index, shadowOnly);
    if (this.columns !== undefined) return;
    if (
      this.visible === undefined &&
      (previous?.nativeSlots !== undefined || previous?.renderables.at(visibleCount) !== source)
    )
      this.visible = previous?.renderables.slice(0, visibleCount) ?? [];
    this.visible?.push(source);
  }

  private admitAddress(index: number, shadowOnly: boolean): number {
    const visibleCount = this.visibleCount++;
    if (shadowOnly) this.shadowOnlyRows = true;
    this.projection.admit(index, shadowOnly);
    return visibleCount;
  }

  private remapDispatch(domain: symbol | undefined) {
    const frame = this.frame;
    const projectAddress = (index: number, shadow: boolean) =>
      index >= frame.renderables.length ? -1 : this.projection.address(index, shadow);
    const native = projectCapturedViewDispatch(
      frame.dispatch,
      projectAddress,
      this.previous,
      domain,
    );
    if (native !== undefined)
      return { dispatch: Object.freeze(native), remappedSources: undefined };
    const dispatch: DispatchEntry[] = [];
    let remappedSources: DispatchEntry[] | undefined;
    // A stable input sequence can also keep addresses when visibility changes.
    const prior = this.previous?.sourceDispatch === frame.dispatch ? this.previous : undefined;
    let priorOutput = 0;
    let previousEntry: DispatchEntry | undefined;
    const projectRank = (candidateIndex: number, shadow: boolean): number => {
      const oldAddress =
        prior !== undefined && candidateIndex < prior.rowCount
          ? prior.projection.address(candidateIndex, shadow)
          : -1;
      previousEntry = oldAddress >= 0 ? prior?.dispatch.at(priorOutput++) : undefined;
      return projectAddress(candidateIndex, shadow);
    };
    const append = (entry: DispatchEntry, rank: number): void => {
      if (rank === entry.renderableIndex) {
        dispatch.push(entry);
        return;
      }
      const oldEntry =
        previousEntry ??
        (this.previous?.remappedSources?.[dispatch.length] === entry
          ? this.previous.dispatch.at(dispatch.length)
          : undefined);
      if (this.memo !== undefined) {
        remappedSources ??= [];
        remappedSources[dispatch.length] = entry;
      }
      dispatch.push(
        oldEntry?.renderableIndex === rank ? oldEntry : withRenderableIndex(entry, rank),
      );
    };
    for (const entry of frame.dispatch) {
      const rank = projectRank(entry.renderableIndex, entry.tags.LightMode === 'ShadowCaster');
      if (rank >= 0) append(entry, rank);
    }
    // Published once; readers may key derived classifications on its identity.
    Object.freeze(dispatch);
    return { dispatch, remappedSources };
  }
}

/** An issued camera test can also read the same authored fields at a known Scene address. */
export interface SlotCameraVisibility {
  readonly addresses: SceneSlotFrame['identities'] | undefined;
  readonly cameraVisible: (source: RenderableSnapshot) => boolean;
  admitsSlot(content: RowContent, row: RenderSceneSlot): boolean;
}
export type CameraVisibility = ((source: RenderableSnapshot) => boolean) & {
  slots?: SlotCameraVisibility;
};

/** Only these facts escape culling through the frame's camera visibility and statistics readers. */
class FrameCameraVisibility {
  private hidden?: Set<number>;
  addresses: SceneSlotFrame['identities'] | undefined;
  private hiddenSlots: FrameSet | undefined;

  /** Keyed siblings and generated rows keep their individual visibility answers. */
  acceptSlots(identities: SceneSlotFrame['identities'], hidden: FrameSet): boolean {
    this.addresses = identities;
    if (this.deferred === undefined) this.cameraVisible.slots = this;
    this.hiddenSlots = hidden;
    return !this.hidden && !this.hiddenSections && !this.hiddenNativeDraws;
  }
  private hiddenSections?: Map<number, Set<number>>;
  private hiddenNativeDraws?: Map<number, Set<string>>;
  private deferred?: DeferredCameraRows;

  constructor(private readonly residencySelection: RenderResidencySelection | undefined) {}

  defer(
    source: RenderableSnapshot,
    index: number,
    bounds: typeof snapshotWorldBounds,
    planes: readonly Float32Array[],
  ): void {
    this.deferred ??= new DeferredCameraRows(bounds, planes, this.residencySelection);
    this.deferred.sources.push(source);
    this.deferred.indices.push(index);
  }

  hide(key: number, candidate: Pick<RowContent, 'nativeDraw' | 'terrainSection'>): void {
    const addKeyed = <V>(map: Map<number, Set<V>>, value: V) => {
      let set = map.get(key);
      if (set === undefined) {
        set = new Set();
        map.set(key, set);
      }
      set.add(value);
    };
    if (candidate.nativeDraw !== undefined) {
      this.hiddenNativeDraws ??= new Map();
      addKeyed(this.hiddenNativeDraws, candidate.nativeDraw.key);
    } else if (candidate.terrainSection !== undefined) {
      this.hiddenSections ??= new Map();
      addKeyed(this.hiddenSections, candidate.terrainSection.index);
    } else {
      this.hidden ??= new Set();
      this.hidden.add(key);
    }
  }

  readonly cameraVisible: CameraVisibility = (source) => {
    if (!residencySelected(this.residencySelection, source.residencyGroup)) return false;
    const deferred = this.deferred;
    if (deferred !== undefined) {
      const at = deferred.find(source);
      if (at !== undefined) return deferred.visible(at) !== false;
    }
    return this.visibleAddress(source, source.entityKey);
  };

  admitsSlot(content: RowContent, row: RenderSceneSlot): boolean {
    return (
      residencySelected(this.residencySelection, content.residencyGroup) &&
      this.visibleAddress(content, row.entityKey, row.slot)
    );
  }

  private visibleAddress(source: RowContent, key: number, address?: number): boolean {
    if (source.nativeDraw !== undefined)
      return this.hiddenNativeDraws?.get(key)?.has(source.nativeDraw.key) !== true;
    if (source.terrainSection !== undefined)
      return this.hiddenSections?.get(key)?.has(source.terrainSection.index) !== true;
    if (this.hidden?.has(key)) return false;
    if (this.hiddenSlots === undefined || this.hiddenSlots.size === 0) return true;
    const slot = address ?? this.addresses?.get(key);
    return slot === undefined || !this.hiddenSlots.has(slot);
  }

  frustumStats(cpuCulled: number, cpuTotal: number): ExtractedFrame['frustumStats'] {
    const deferred = this.deferred;
    if (deferred === undefined) return { culled: cpuCulled, total: cpuTotal };
    return {
      get culled() {
        return cpuCulled + deferred.statistics().culled;
      },
      get total() {
        return cpuTotal + deferred.statistics().total;
      },
    };
  }
}

// Only a frame with GPU-deferred CPU queries retains source rows and camera planes.
class DeferredCameraRows {
  readonly sources: RenderableSnapshot[] = [];
  readonly indices: number[] = [];
  private deferredByEntity?: Map<number, number>;
  private deferredBySection?: Map<number, Map<number, number>>;
  private readonly deferredVisible: (boolean | null | undefined)[] = [];
  private readonly deferredAabb = box3.create();
  private deferredStats?: { readonly culled: number; readonly total: number };
  constructor(
    private readonly bounds: typeof snapshotWorldBounds,
    private readonly planes: readonly Float32Array[],
    private readonly residencySelection: RenderResidencySelection | undefined,
  ) {}

  find(source: RenderableSnapshot): number | undefined {
    if (this.deferredByEntity === undefined || this.deferredBySection === undefined)
      this.indexDeferred();
    const key = source.entityKey;
    return source.terrainSection === undefined
      ? this.deferredByEntity?.get(key)
      : this.deferredBySection?.get(key)?.get(source.terrainSection.index);
  }

  private indexDeferred(): void {
    const byEntity = new Map<number, number>();
    const bySection = new Map<number, Map<number, number>>();
    this.deferredByEntity = byEntity;
    this.deferredBySection = bySection;
    for (let i = 0; i < this.sources.length; i++) {
      const deferred = this.sources[i] as RenderableSnapshot;
      const key = deferred.entityKey;
      if (deferred.terrainSection === undefined) {
        byEntity.set(key, i);
        continue;
      }
      let sections = bySection.get(key);
      if (sections === undefined) {
        sections = new Map();
        bySection.set(key, sections);
      }
      sections.set(deferred.terrainSection.index, i);
    }
  }

  visible(position: number): boolean | undefined {
    assertResidencyCurrent(this.residencySelection);
    const result = this.deferredVisible[position];
    if (result !== undefined) return result ?? undefined;
    const source = this.sources[position] as RenderableSnapshot;
    const visible = this.bounds(source, this.indices[position] as number, this.deferredAabb)
      ? cameraBoundsVisible(this.planes, this.deferredAabb)
      : undefined;
    this.deferredVisible[position] = visible ?? null;
    return visible;
  }

  statistics(): { readonly culled: number; readonly total: number } {
    assertResidencyCurrent(this.residencySelection);
    if (this.deferredStats === undefined) {
      let deferredCulled = 0;
      let deferredTotal = 0;
      for (let i = 0; i < this.sources.length; i++) {
        const visible = this.visible(i);
        if (visible === undefined) continue;
        deferredTotal++;
        if (!visible) deferredCulled++;
      }
      this.deferredStats = { culled: deferredCulled, total: deferredTotal };
    }
    return this.deferredStats;
  }
}

/** Fixed camera admission over native Scene slots; shared by display and capture views. */
export interface SlotCullState {
  readonly residencySelection: RenderResidencySelection | undefined;
  readonly admission: ResidualCameraAdmission;
  readonly planes: readonly Float32Array[];
  readonly slots: SceneSlotFrame;
  readonly materials: MaterialFrame;
  readonly meshes: MeshFrame;
  readonly unavailable: FrameSet;
  readonly skinRoot: object | undefined;
  readonly skinRevision: number | undefined;
  readonly skinSlots: SceneSlotFrame | undefined;
  readonly skinReadable: boolean | undefined;
  readonly facts: ResidualCullFacts;
}

/** The display cull additionally tracks its subsurface demand. */
export interface ResidualCullMemo extends SlotCullState {
  readonly subsurface: SubsurfaceSelection;
}

interface ResidualCullBounds {
  readonly residencySelection?: RenderResidencySelection;
  readonly meshes: MeshFrame;
  readonly skin: SkinSceneFrame | undefined;
  readonly unavailable: FrameSet;
  readonly boundsOfSlot?: SlotBoundsWriter;
}

function sameResidualSkin(before: SlotCullState, bounds: ResidualCullBounds): boolean {
  return (
    before.skinRoot === bounds.skin?.current.inputRoot() &&
    before.skinRevision === bounds.skin?.current.inputRevision &&
    before.skinSlots === bounds.skin?.slots &&
    before.skinReadable === bounds.skin?.current.readable
  );
}

/** Culling reads the accepted displacement interval and Skin position proof, not color values. */
function sameResidualMaterials(before: MaterialFrame, current: MaterialFrame): boolean {
  if (before.hasBorrowedValues || current.hasBorrowedValues) return false;
  if (before === current) return true;
  const revision = MaterialFrame.cullingRevision(before);
  if (revision !== 0 && revision === MaterialFrame.cullingRevision(current)) return true;
  let same = true;
  current.changesSince(before, (left, right) => {
    if (!sameMaterialCullingBounds(left?.snapshot, right?.snapshot)) same = false;
  });
  return same;
}

function samePlanes(left: readonly Float32Array[], right: readonly Float32Array[]): boolean {
  return (
    left.length === right.length &&
    left.every((planes, index) => {
      const other = right[index] as Float32Array;
      return planes.length === other.length && planes.every((value, at) => value === other[at]);
    })
  );
}

/**
 * GPU-lane cull. Owned rows are admitted without a CPU visit: their view pass
 * culls them. Only residual rows, which keep a CPU-recorded draw under
 * `selection`, are tested. The frame stays slot-ordered and uncompacted;
 * `cameraVisible` carries the camera admission, so no dispatch address depends
 * on another row's visibility.
 */
interface ResidualCullFacts {
  readonly bounds: ResidualBoundsProof;
  readonly hiddenSlots: FrameSet;
  readonly boundedSlots: FrameSet;
  readonly skinSlots: FrameSet;
}

/** Only changed residual rows are tested while the view and bound resources are fixed. */
function residualChanges(
  before: SlotCullState,
  slots: SceneSlotFrame,
  residual: FrameSet,
  bounds: ResidualCullBounds,
): Set<number> | undefined {
  const dirty = new Set<number>();
  const accept = (slot: number) => {
    if (residual.has(slot)) dirty.add(slot);
  };
  if (before.slots !== slots && !slots.visitChangedVersions(before.slots, accept)) return undefined;
  residual.changesSince(before.admission.residual, (slot) => dirty.add(slot));
  bounds.unavailable.changesSince(before.unavailable, accept);
  if (!sameResidualSkin(before, bounds)) for (const slot of before.facts.skinSlots) dirty.add(slot);
  return dirty;
}

/** Stage a write only when this tested row changes the retained membership. */
function recordMembershipEdit(
  membership: FrameSet,
  edits: Map<number, boolean> | undefined,
  slot: number,
  present: boolean,
): Map<number, boolean> | undefined {
  if (membership.has(slot) === present) return edits;
  edits ??= new Map();
  edits.set(slot, present);
  return edits;
}

function testResidualRows(
  input: SlotCullInput,
  before: ResidualCullFacts | undefined,
  dirty: ReadonlySet<number> | undefined,
): ResidualCullFacts {
  if (dirty?.size === 0 && before !== undefined) return before;
  const {
    slots,
    candidates: residual,
    unavailable,
    boundsOf,
    boundsOfSlot,
    meshes,
    planes,
  } = input;
  const residency = input.residencySelection;
  const aabb = box3.create();
  const proof = new ResidualBoundsProof(dirty === undefined ? undefined : before?.bounds);
  const test = (record: RenderSceneSlot): boolean => {
    const content = slotContent(record);
    const known =
      content.frustumCulled !== false &&
      content.authorVisible !== false &&
      (boundsOfSlot !== undefined &&
      content.terrainSection === undefined &&
      content.generatedMesh === undefined
        ? boundsOfSlot(record, aabb)
        : boundsOf(record.snapshot, -1, aabb, record));
    proof.record(content, meshes, known ? aabb : undefined);
    return known;
  };
  if (dirty === undefined || before === undefined) {
    const hidden: number[] = [];
    const bounded: number[] = [];
    const skin: number[] = [];
    for (const record of input.records()) {
      const content = slotContent(record);
      if (!residencySelected(residency, content.residencyGroup)) continue;
      if (content.skinBinding !== undefined) skin.push(record.slot);
      if (!test(record)) continue;
      bounded.push(record.slot);
      if (!cameraBoundsVisible(planes, aabb)) hidden.push(record.slot);
    }
    return {
      bounds: proof,
      hiddenSlots: FrameSet.from(hidden),
      boundedSlots: FrameSet.from(bounded),
      skinSlots: FrameSet.from(skin),
    };
  }
  const activeRecord = (slot: number) => {
    const row = residual.has(slot) && !unavailable.has(slot) ? slots.slotAt(slot) : undefined;
    return row !== undefined && residencySelected(residency, slotContent(row).residencyGroup)
      ? row
      : undefined;
  };
  let hidden: Map<number, boolean> | undefined;
  let bounded: Map<number, boolean> | undefined;
  let skin: Map<number, boolean> | undefined;
  for (const slot of dirty) {
    const record = activeRecord(slot);
    const known = record !== undefined && test(record);
    skin = recordMembershipEdit(
      before.skinSlots,
      skin,
      slot,
      record !== undefined && slotContent(record).skinBinding !== undefined,
    );
    bounded = recordMembershipEdit(before.boundedSlots, bounded, slot, known);
    hidden = recordMembershipEdit(
      before.hiddenSlots,
      hidden,
      slot,
      known && !cameraBoundsVisible(planes, aabb),
    );
  }
  return {
    bounds: proof,
    hiddenSlots: hidden === undefined ? before.hiddenSlots : before.hiddenSlots.edit(hidden),
    boundedSlots: bounded === undefined ? before.boundedSlots : before.boundedSlots.edit(bounded),
    skinSlots: skin === undefined ? before.skinSlots : before.skinSlots.edit(skin),
  };
}

/** All bound inputs are from the same accepted Scene frame. Unknown bounds stay visible. */
export interface SlotCullInput extends ResidualCullBounds {
  readonly planes: readonly Float32Array[];
  readonly slots: SceneSlotFrame;
  readonly candidates: FrameSet;
  readonly records: () => Iterable<RenderSceneSlot>;
  readonly materials: MaterialFrame;
  readonly boundsOf: (
    source: RenderableSnapshot,
    index: number,
    out: box3.Box3,
    row?: RenderSceneSlot,
  ) => boolean;
}

export function cameraBoundsVisible(planes: readonly Float32Array[], aabb: box3.Box3): boolean {
  for (let index = 0; index < planes.length; index++) {
    const camera = planes[index] as Float32Array;
    if (
      camera.length === 0 ||
      frustum.intersectsBox(camera as frustum.Frustum, aabb as box3.Box3Like)
    )
      return true;
  }
  return planes.length === 0;
}

/** Reuse the native row journal, resource proofs and persistent visibility sets for every view. */
export function cullSceneSlots(input: SlotCullInput, before?: SlotCullState): SlotCullState {
  const { planes, materials, slots, candidates: residual } = input;
  assertResidencyCurrent(input.residencySelection);
  const sameFrusta = before !== undefined && samePlanes(before.planes, planes);
  const fixedBounds = !materials.hasBorrowedValues && before?.materials.hasBorrowedValues === false;
  let dirty =
    before !== undefined &&
    before.residencySelection === input.residencySelection &&
    sameResidualMaterials(before.materials, materials) &&
    (before.meshes === input.meshes ||
      (fixedBounds && before.facts.bounds.meshesUnchanged(before.meshes, input.meshes)))
      ? residualChanges(before, slots, residual, input)
      : undefined;
  let previousFacts = before?.facts;
  if (!sameFrusta) {
    if (fixedBounds && dirty !== undefined && previousFacts?.bounds.enclosed(planes) === true) {
      if (previousFacts.hiddenSlots.size > 0)
        previousFacts = { ...previousFacts, hiddenSlots: new FrameSet() };
    } else dirty = undefined;
  }
  const previous = before?.admission;
  const facts = testResidualRows(input, previousFacts, dirty);
  const hiddenSlots = facts.hiddenSlots;
  const admission: ResidualCameraAdmission =
    previous !== undefined &&
    sameFrusta &&
    previous.hidden === hiddenSlots &&
    previous.residual === residual
      ? previous
      : {
          hidden: hiddenSlots,
          residual,
          frusta: sameFrusta && previous !== undefined ? previous.frusta : {},
        };
  assertResidencyCurrent(input.residencySelection);
  return {
    residencySelection: input.residencySelection,
    admission,
    planes,
    slots,
    materials,
    meshes: input.meshes,
    unavailable: input.unavailable,
    skinRoot: input.skin?.current.inputRoot(),
    skinRevision: input.skin?.current.inputRevision,
    skinSlots: input.skin?.slots,
    skinReadable: input.skin?.current.readable,
    facts,
  };
}

export function cullResidualFrame(
  frame: ExtractedFrame,
  materials: MaterialFrame,
  boundsOf: (
    snapshot: RenderableSnapshot,
    index: number,
    out: box3.Box3,
    row?: RenderSceneSlot,
  ) => boolean,
  gpuOwned: GpuOwnedFrame,
  selection: GpuDrawSelection,
  memo: { value: ResidualCullMemo | undefined },
  bounds: ResidualCullBounds,
): PersistentCullResult {
  assertResidencyCurrent(bounds.residencySelection);
  const planes = buildCameraFrusta(frame.cameras);
  const state = cullSceneSlots(
    {
      ...bounds,
      planes,
      slots: gpuOwned.slots,
      materials,
      boundsOf,
      candidates: gpuOwned.residualSet(selection),
      records: () => gpuOwned.residualSlots(selection),
    },
    memo.value,
  );
  const {
    admission,
    facts: { hiddenSlots, boundedSlots },
  } = state;
  const residual = admission.residual;
  const isResidualSlot = (slot: number | undefined): boolean =>
    slot !== undefined && residual.has(slot) && !bounds.unavailable.has(slot);
  const subsurface = memo.value?.subsurface ?? new SubsurfaceSelection();
  subsurface.trackAll(materials);
  // Owned rows are tested only when a reader asks; the answer is fixed per frame.
  const ownedVisible = new Map<number, boolean | undefined>();
  const ownedAabb = box3.create();
  const ownedVisibility = (source: RenderableSnapshot, key: number): boolean | undefined => {
    if (!residencySelected(bounds.residencySelection, source.residencyGroup)) return false;
    if (ownedVisible.has(key)) return ownedVisible.get(key);
    const visible = boundsOf(source, -1, ownedAabb)
      ? cameraBoundsVisible(planes, ownedAabb)
      : undefined;
    ownedVisible.set(key, visible);
    return visible;
  };
  const cameraVisible = (source: RenderableSnapshot): boolean => {
    if (!residencySelected(bounds.residencySelection, source.residencyGroup)) return false;
    const slot = gpuOwned.slots.identitySlot(source.entityKey);
    if (slot !== undefined && hiddenSlots.has(slot)) return false;
    return isResidualSlot(slot) || ownedVisibility(source, source.entityKey) !== false;
  };
  let ownedStats: { readonly culled: number; readonly total: number } | undefined;
  const ownedStatistics = () => {
    assertResidencyCurrent(bounds.residencySelection);
    if (ownedStats !== undefined) return ownedStats;
    let ownedCulled = 0;
    let ownedTotal = 0;
    for (const source of frame.renderables) {
      const key = source.entityKey;
      if (
        !residencySelected(bounds.residencySelection, source.residencyGroup) ||
        source.authorVisible === false ||
        isResidualSlot(gpuOwned.slots.identitySlot(source.entityKey))
      )
        continue;
      const visible = ownedVisibility(source, key);
      if (visible === undefined) continue;
      ownedTotal += 1;
      if (!visible) ownedCulled += 1;
    }
    ownedStats = { culled: ownedCulled, total: ownedTotal };
    return ownedStats;
  };
  const demand = subsurface.demand;
  const result: PersistentCullResult = {
    frame: {
      ...frame,
      frustumStats: {
        get culled() {
          return hiddenSlots.size + ownedStatistics().culled;
        },
        get total() {
          return boundedSlots.size + ownedStatistics().total;
        },
      },
      cameraVisible,
      cameraAdmission: admission,
      gpuOwned,
    },
    subsurface: { source: demand, authorVisible: demand, admitted: demand },
  };
  assertResidencyCurrent(bounds.residencySelection);
  memo.value = { ...state, subsurface };
  return result;
}
