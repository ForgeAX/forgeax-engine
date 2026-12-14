import type { Result } from '@forgeax/engine-types';
import type { ModelingError } from '../../errors';
import { type CornerChannelName, EditMesh } from '../../mesh';
import type {
  CornerChannelView,
  EditMeshSoaViews,
  EditMeshStore,
  MeshSnapshotToken,
} from '../../mesh-store-rust';

/** Pure TypeScript EditMeshStore backing (full TS fallback and differential baseline). */
export class TsEditMeshStore implements EditMeshStore {
  readonly backend = 'ts' as const;
  private memoryGeneration = 0;
  private nextSnapshotId = 1;
  private readonly snapshots = new Map<number, EditMesh>();

  readonly mesh: EditMesh;

  constructor(mesh: EditMesh = new EditMesh()) {
    this.mesh = mesh;
  }

  get topologyStamp(): number {
    return this.mesh.topologyStamp;
  }

  get shapeStamp(): number {
    return this.mesh.shapeStamp;
  }

  get vertexCount(): number {
    return this.mesh.vertexCount;
  }

  get faceCount(): number {
    return this.mesh.faceCount;
  }

  get edgeCount(): number {
    return this.mesh.edgeCount;
  }

  views(): EditMeshSoaViews {
    const m = this.mesh;
    return {
      memoryGeneration: this.memoryGeneration,
      vertexHighWater: m.vertexHighWater,
      halfHighWater: m.halfHighWater,
      faceHighWater: m.faceHighWater,
      tagWords: m.tagWords,
      pos: m.pos,
      vGen: m.vGen,
      hVert: m.hVert,
      hNext: m.hNext,
      hPrev: m.hPrev,
      hFace: m.hFace,
      eFlags: m.eFlags,
      fHalf: m.fHalf,
      fLen: m.fLen,
      fGen: m.fGen,
      fMaterial: m.fMaterial,
      fLabel: m.fLabel,
      fRole: m.fRole,
      fFlags: m.fFlags,
      fTags: m.fTags,
    };
  }

  channelViews(name: CornerChannelName): CornerChannelView | undefined {
    const channel = this.mesh.channels.get(name);
    if (channel === undefined) return undefined;
    return {
      dim: channel.dim,
      values: channel.values,
      set: channel.set,
    };
  }

  bumpShapeStamp(): void {
    this.mesh.shapeStamp++;
  }

  addVertex(x: number, y: number, z: number): number {
    const prevBuf = this.mesh.pos.buffer;
    const v = this.mesh.addVertex(x, y, z);
    if (this.mesh.pos.buffer !== prevBuf) this.memoryGeneration++;
    return v;
  }

  removeVertex(v: number): void {
    this.mesh.removeVertex(v);
  }

  setPosition(v: number, x: number, y: number, z: number): void {
    this.mesh.setPosition(v, x, y, z);
  }

  addFace(loop: readonly number[], material = 0): Result<number, ModelingError> {
    const prevH = this.mesh.hVert.buffer;
    const prevF = this.mesh.fHalf.buffer;
    const res = this.mesh.addFace(loop, material);
    if (this.mesh.hVert.buffer !== prevH || this.mesh.fHalf.buffer !== prevF) {
      this.memoryGeneration++;
    }
    return res;
  }

  removeFace(f: number): void {
    this.mesh.removeFace(f);
  }

  findHalf(a: number, b: number): number {
    return this.mesh.findHalf(a, b);
  }

  ensureChannel(name: CornerChannelName): void {
    this.mesh.channel(name);
  }

  deleteChannel(name: CornerChannelName): void {
    this.mesh.channels.delete(name);
  }

  setCorner(name: CornerChannelName, h: number, value: ArrayLike<number>): void {
    this.mesh.setCorner(name, h, value);
  }

  internTag(name: string, create: boolean): number {
    const prevBuf = this.mesh.fTags.buffer;
    const idx = this.mesh.tagIndex(name, create);
    if (this.mesh.fTags.buffer !== prevBuf) this.memoryGeneration++;
    return idx;
  }

  internLabel(name: string): number {
    return this.mesh.nameIndex(this.mesh.labelNames, name);
  }

  internRole(name: string): number {
    return this.mesh.nameIndex(this.mesh.roleNames, name);
  }

  internMaterial(name: string): number {
    return this.mesh.nameIndex(this.mesh.materialNames, name);
  }

  takeSnapshot(): MeshSnapshotToken {
    const id = this.nextSnapshotId++;
    this.snapshots.set(id, this.mesh.clone());
    return { id };
  }

  restoreSnapshot(token: MeshSnapshotToken): void {
    const saved = this.snapshots.get(token.id);
    if (saved === undefined) return;
    this.mesh.assign(saved);
    this.memoryGeneration++;
  }

  releaseSnapshot(token: MeshSnapshotToken): void {
    this.snapshots.delete(token.id);
  }

  dispose(): void {
    this.snapshots.clear();
  }
}
