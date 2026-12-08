import type { GraphBuffer } from '@forgeax/engine-render-graph';
import type { TextureFormat } from '@forgeax/engine-rhi';
import type { MaterialShaderArtifact } from '@forgeax/engine-shader';
import type { GpuSceneResourceFrame } from '../gpu-scene';
import { getOpaqueResourceIdentity } from '../opaque-resource-identity';
import type { DrawRows } from '../record/frame-snapshot';
import type { PipelineState } from '../record/render-context';
import type { FramePresentationPendingReason } from '../render-contract';
import type { PersistentGpuDrivenState } from '../scene/render-scene';
import type { LiveRasterBatch } from './live-raster';
import type { GpuDrivenPrepareInput } from './production-raster';
import type { ProjectedRasterClass } from './production-raster-classes';
import type { MaterialAbiRasterAdapter } from './production-raster-material';
import type { FilteredProductionPlan, PreparedProductionPlan } from './production-raster-prepare';
import type { ShadowViewStatePool } from './shadow-views';
import type { GpuDrivenView } from './view-gpu';

/** Everything one accepted GPU-lane preparation retains for graph projection and commit. */
export interface RasterProjectionFrame {
  readonly input: GpuDrivenPrepareInput;
  readonly scene: PersistentGpuDrivenState;
  readonly materialPipelineState: PipelineState;
  readonly filtered: FilteredProductionPlan;
  readonly shadowFiltered: FilteredProductionPlan | undefined;
  readonly liveRasterBatches: readonly LiveRasterBatch[];
  readonly view: GpuDrivenView;
  readonly shadowViewPool: ShadowViewStatePool;
  readonly materialRaster: MaterialAbiRasterAdapter;
  readonly skinRaster: MaterialAbiRasterAdapter | undefined;
  readonly viewClipping: string;
  readonly viewClippingLive: boolean;
}
export interface PreparedRasterFrame extends RasterProjectionFrame {
  readonly materials: GpuSceneResourceFrame;
  readonly preparedPlan: PreparedProductionPlan;
}

/** Attachment facts one graph projection compiles its raster classes against. */
export interface RasterGraphTarget {
  readonly format: TextureFormat;
  readonly sampleCount: 1 | 4;
  readonly rendererRecording: boolean;
  readonly colorFormats: readonly TextureFormat[];
  readonly colorFormatKey: string | undefined;
}

/** One graph projection: its compiled classes and the late region added afterwards. */
export interface ProjectedRasterGraph {
  readonly frame: RasterProjectionFrame;
  readonly target: RasterGraphTarget;
  readonly indirect: GraphBuffer | undefined;
  readonly rasterClasses: Map<string, ProjectedRasterClass>;
  lateRegion: { readonly indirectByteOffset: number; readonly visibleBase: number } | undefined;
}

export interface PipelinePreparationJob {
  prepare(
    entries: DrawRows,
    artifacts: ReadonlyMap<string, MaterialShaderArtifact> | undefined,
    onPending?: (reason: FramePresentationPendingReason) => void,
    materials?: import('../scene/material-dispatch').MaterialFrame,
  ): boolean;
  sourceRequests(batches: readonly LiveRasterBatch[]): Iterable<() => boolean>;
}

interface Publication {
  readonly sceneIdentity: number;
  readonly graphGeneration: number;
  readonly raw: object;
  readonly recording: object;
}

function retireAbsentClasses(members: Map<string, boolean>, seen: number, visit: boolean): boolean {
  if (members.size === seen) return false;
  members.forEach((stamp, key) => {
    if (stamp !== visit) members.delete(key);
  });
  return true;
}

/** One raster publication, with the original and stock-recorder dependency projections. */
export class RasterGraphIdentity {
  private current: Publication | undefined;
  private readonly rawMembers = new Map<string, boolean>();
  private readonly recordingMembers = new Map<string, boolean>();
  private visit = false;
  /** Diagnostic counts of which input replaced the raw or recording identity. */
  readonly changes: Record<string, number> = {};
  private count(reason: string): void {
    this.changes[reason] = (this.changes[reason] ?? 0) + 1;
  }

  update(frame: {
    readonly scene: { readonly scene: object };
    readonly view: Pick<GpuDrivenView, 'graphResourceGeneration'>;
    readonly liveRasterBatches: readonly Pick<LiveRasterBatch, 'classKey' | 'recordingClassKey'>[];
  }): Pick<Publication, 'raw' | 'recording'> {
    const sceneIdentity = getOpaqueResourceIdentity(frame.scene.scene);
    const graphGeneration = frame.view.graphResourceGeneration;
    const old = this.current;
    const sameGeneration =
      old !== undefined &&
      old.sceneIdentity === sceneIdentity &&
      old.graphGeneration === graphGeneration;
    const priorCount = this.rawMembers.size;
    this.visit = !this.visit;
    let seen = 0;
    let added = false;
    let late = false;
    let seenRecording = 0;
    if (!sameGeneration) this.recordingMembers.clear();
    for (const batch of frame.liveRasterBatches) {
      const stamp = this.rawMembers.get(batch.classKey);
      if (stamp !== this.visit) {
        this.rawMembers.set(batch.classKey, this.visit);
        seen++;
        if (stamp === undefined) added = true;
      }
      const recording = this.recordingMembers.get(batch.recordingClassKey);
      if (recording !== this.visit) {
        this.recordingMembers.set(batch.recordingClassKey, this.visit);
        seenRecording++;
        if (recording === undefined) late = true;
      }
    }
    retireAbsentClasses(this.recordingMembers, seenRecording, this.visit);
    const removed = retireAbsentClasses(this.rawMembers, seen, this.visit);
    if (old !== undefined) {
      if (old.sceneIdentity !== sceneIdentity) this.count('sceneIdentity');
      if (old.graphGeneration !== graphGeneration) this.count('resourceGeneration');
      if (late && sameGeneration) this.count('lateRecordingClasses');
      if (added || seen !== priorCount) this.count('rawClasses');
    }
    if (sameGeneration && !added && !removed) return old;
    const current = {
      sceneIdentity,
      graphGeneration,
      raw: {},
      recording: sameGeneration ? old.recording : {},
    };
    this.current = current;
    return current;
  }

  /** The authored graph initially projects its then-live classes. */
  built(recordingClasses: Iterable<string>): void {
    this.recordingMembers.clear();
    for (const key of recordingClasses) this.recordingMembers.set(key, this.visit);
  }

  clear(): void {
    this.current = undefined;
    this.rawMembers.clear();
    this.recordingMembers.clear();
  }
}
