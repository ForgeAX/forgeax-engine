// Runs the World's WaterInfo captures on the kernel WaterInfo feature.
//
// The WaterInfo source feature decides what is captured: it turns the water system's Zones,
// bodies and terrain into projected triangle streams, and it marks ground and bodies as
// captured when it is told what was submitted. Each frame this runs that extraction for the
// rendered view, hands the captures to the kernel feature, and after the frame was submitted
// reports exactly the passes that were encoded.

import type { World } from '@forgeax/engine-ecs';
import type { KernelError, Result } from '@forgeax/engine-render-kernel';
import { WATER_SYSTEM_RESOURCE } from '@forgeax/engine-water';
import type { RenderError } from '../errors/render';
import type { RenderFeatureExtractView, RenderFeatureSubmission } from '../features/types';
import { createWaterInfoSourceFeature } from '../water/water-info-feature';
import {
  WATER_INFO_KERNEL_FEATURE,
  type WaterInfoBed,
  type WaterInfoCapture,
  type WaterInfoExecutionMode,
  type WaterInfoFrameWork,
  type WaterInfoKernelFeatureHandle,
  type WaterInfoKernelFeatureOptions,
  type WaterInfoKernelInspection,
  type WaterInfoPublished,
  type WaterInfoRefusal,
} from '../water/water-info-kernel-feature';
import {
  targetFormatForContext,
  type WaterInfoPublicationInput,
  type WaterInfoSourceFeedback,
  waterInfoTargetDigest,
} from '../water/water-info-publication-work';

export interface WaterInfoSyncHostAdapter {
  enableWaterInfo(
    options?: WaterInfoKernelFeatureOptions,
  ): Result<WaterInfoKernelFeatureHandle, KernelError>;
  setFeatureEnabled(name: string, enabled: boolean): boolean;
  /** Optional upfront compute capability gate; when `false`, WaterInfo runs 2-MRT raster merge. */
  readonly supportsCompute?: boolean | undefined;
}

export type WaterInfoSyncIssue =
  /** The source could not build this frame's captures; published pictures stay. */
  | { readonly kind: 'extract-failed'; readonly error: RenderError }
  /** The source reported a capture it will retry. */
  | { readonly kind: 'source-retry'; readonly error: RenderError }
  /** The feature does not hold this capture; the frame is not acknowledged to the source. */
  | { readonly kind: 'refused'; readonly capture: string; readonly reason: WaterInfoRefusal }
  | { readonly kind: 'feature-failed'; readonly error: KernelError };

export interface WaterInfoSyncStatus {
  readonly active: boolean;
  readonly mode: WaterInfoExecutionMode;
  readonly issues: readonly WaterInfoSyncIssue[];
  /** Zones of the rendered view that have a published picture. */
  readonly publishedZones: readonly string[];
  /** What each capture of the last synced frame covers and how much geometry it draws. */
  readonly captures: readonly WaterInfoCaptureFacts[];
  /** Water surfaces and fluid solvers that read the bed of a published picture last frame. */
  readonly bedReaders: number;
  readonly feature: WaterInfoKernelInspection | undefined;
}

export interface WaterInfoCaptureFacts {
  readonly zoneGuid: string;
  readonly centerXZ: readonly [number, number];
  readonly extentXZ: readonly [number, number];
  readonly sizePx: readonly [number, number];
  readonly format: 'rgba16f' | 'rgba32f';
  readonly waterYMinM: number;
  readonly waterYMaxM: number;
  readonly groundYMinM: number;
  readonly groundTriangles: number;
  readonly waterTriangles: number;
  readonly dilationTriangles: number;
}

const NO_ISSUES: readonly WaterInfoSyncIssue[] = Object.freeze([]);
// A new sync means a new device: captures of an earlier one are not acknowledged on it.
let nextDeviceGeneration = 1;

const captureKey = (view: string, world: string, zone: string, format: string) =>
  JSON.stringify([view, world, zone, format]);
const groupKey = (view: string, format: string) => JSON.stringify([view, format]);

export class EcsWaterInfoSync {
  private readonly source = createWaterInfoSourceFeature();
  private readonly deviceGeneration = nextDeviceGeneration++;
  private handle: WaterInfoKernelFeatureHandle | undefined;
  private mode: WaterInfoExecutionMode = 'compute';
  private enabled = false;
  private issues: readonly WaterInfoSyncIssue[] = NO_ISSUES;
  private pending:
    | {
        readonly input: WaterInfoPublicationInput;
        readonly work: WaterInfoFrameWork | undefined;
        readonly acknowledge: boolean;
      }
    | undefined;
  private bedReaders = 0;
  private servedBedReaders = 0;
  /** Capture key of each Zone of the last synced view, by Zone GUID. */
  private readonly zoneKeys = new Map<string, string>();
  private captureFacts: WaterInfoCaptureFacts[] = [];

  sync(
    world: World,
    host: WaterInfoSyncHostAdapter,
    frameNumber: number,
    viewIdentity: string,
    cameraPosition: ArrayLike<number>,
  ): void {
    this.issues = NO_ISSUES;
    this.servedBedReaders = this.bedReaders;
    this.bedReaders = 0;
    // A frame extracted last time that never reached the device is returned to the source.
    if (this.pending !== undefined) this.source.onSourceFrameDiscarded?.(this.pending.input);
    this.pending = undefined;
    this.zoneKeys.clear();
    this.captureFacts = [];
    if (!world.hasResource(WATER_SYSTEM_RESOURCE)) {
      this.handle?.set([]);
      this.setEnabled(host, false);
      return;
    }
    const issues: WaterInfoSyncIssue[] = [];
    // The source reads the position of the selected view and nothing else of it.
    const view = {
      identity: viewIdentity,
      render: true,
      selectedView: { position: Float32Array.from(cameraPosition) },
    } as unknown as RenderFeatureExtractView;
    const extracted = this.source.extract?.({
      world,
      frameNumber,
      views: [view],
      reportError: (error) => issues.push({ kind: 'source-retry', error }),
    });
    if (extracted === undefined || !extracted.ok) {
      if (extracted !== undefined) issues.push({ kind: 'extract-failed', error: extracted.error });
      this.issues = issues;
      return;
    }
    const input = extracted.value;
    const captures: WaterInfoCapture[] = [];
    for (const inputView of input.views)
      for (const capture of inputView.captures) {
        const format = targetFormatForContext(capture.context.format);
        const key = captureKey(
          inputView.viewIdentity,
          capture.worldIdentity,
          capture.zoneGuid,
          format,
        );
        this.zoneKeys.set(capture.zoneGuid, key);
        this.captureFacts.push({
          zoneGuid: capture.zoneGuid,
          centerXZ: capture.context.centerXZ,
          extentXZ: capture.context.extentXZ,
          sizePx: [capture.context.widthPx, capture.context.heightPx],
          format: capture.context.format,
          waterYMinM: capture.context.waterYMinM,
          waterYMaxM: capture.context.waterYMaxM,
          groundYMinM: capture.context.groundYMinM,
          groundTriangles: capture.groundVertices.length / 18,
          waterTriangles: capture.waterVertices.length / 18,
          dilationTriangles: capture.dilationVertices.length / 18,
        });
        captures.push({
          key,
          group: groupKey(inputView.viewIdentity, format),
          context: capture.context,
          captureZM: capture.captureZM,
          waterVertices: capture.waterVertices,
          groundVertices: capture.groundVertices,
          dilationVertices: capture.dilationVertices,
          ...(capture.waterDraws === undefined ? {} : { waterDraws: capture.waterDraws }),
        });
      }
    if (host.supportsCompute === false) this.mode = 'raster';
    if (captures.length > 0 && this.handle === undefined) {
      const created =
        host.supportsCompute === undefined
          ? host.enableWaterInfo()
          : host.enableWaterInfo({ supportsCompute: host.supportsCompute });
      if (created.ok) {
        this.handle = created.value;
        this.mode = created.value.mode;
      } else issues.push({ kind: 'feature-failed', error: created.error });
    }
    const handle = this.handle;
    if (handle === undefined) {
      this.issues = issues;
      this.pending = { input, work: undefined, acknowledge: captures.length === 0 };
      return;
    }
    const admission = handle.set(captures);
    for (const refusal of admission.refused)
      issues.push({ kind: 'refused', capture: refusal.key, reason: refusal.reason });
    this.issues = issues;
    this.pending = {
      input,
      work: handle.frameWork(),
      acknowledge: admission.refused.length === 0,
    };
    this.setEnabled(host, captures.length > 0);
  }

  /** The frame that carried this sync's captures was submitted to the device as `frameId`. */
  submitted(frameId: number): void {
    const pending = this.pending;
    this.pending = undefined;
    this.handle?.submitted();
    if (pending === undefined) return;
    const { input, work } = pending;
    if (!pending.acknowledge || input.views.length === 0) {
      this.source.onSourceFrameDiscarded?.(input);
      return;
    }
    const written = new Set(work?.groups ?? []);
    const draws = new Map(work?.captures.map((capture) => [capture.key, capture]) ?? []);
    const feedback: WaterInfoSourceFeedback = {
      kind: 'forgeax-water-info-submitted',
      sourceSession: input.sourceSession,
      sourceFrameGeneration: input.sourceFrameGeneration,
      views: input.views.map((view) => {
        const formats = [
          ...new Set(
            view.captures.map((capture) => targetFormatForContext(capture.context.format)),
          ),
        ];
        return {
          viewIdentity: view.viewIdentity,
          receiverFrameGeneration: frameId,
          deviceGeneration: this.deviceGeneration,
          targets: formats.map((format) => ({
            targetName: `water-info-${format}`,
            targetFormat: format,
            sourceDigest: waterInfoTargetDigest(view.captures, format),
            write: written.has(groupKey(view.viewIdentity, format)),
          })),
          bodies: view.bodies.map((body) => ({
            ownerKey: body.ownerKey,
            bodyGeneration: body.bodyGeneration,
            outputGeneration: body.outputGeneration,
            zoneGeneration: body.zoneGeneration,
          })),
          // Water mesh candidates are not produced on this path.
          meshCandidates: [],
        };
      }),
    };
    const draw = (count: number) => ({
      graphics: { draws: Array.from({ length: count }, () => ({ kind: 'draw' })) },
    });
    const submission = {
      works: input.views.map((view) => {
        const passes: { name: string }[] = [];
        let index = 0;
        for (const capture of view.captures) {
          const format = targetFormatForContext(capture.context.format);
          if (!written.has(groupKey(view.viewIdentity, format))) continue;
          const encoded = draws.get(
            captureKey(view.viewIdentity, capture.worldIdentity, capture.zoneGuid, format),
          );
          if (encoded === undefined) continue;
          passes.push(
            { name: `water-info-ground-raster-${index}`, ...draw(encoded.groundDraws) },
            { name: `water-info-water-raster-${index}`, ...draw(encoded.waterDraws) },
            { name: `water-info-dilation-raster-${index}`, ...draw(encoded.dilationDraws) },
            this.mode === 'raster'
              ? { name: `water-info-merge-raster-${index}`, ...draw(1) }
              : { name: `water-info-merge-${index}`, ...{ resolvedGpuComputeDispatchCount: 1 } },
          );
          index++;
        }
        return { scope: { view: view.viewIdentity }, passes };
      }),
    } as unknown as RenderFeatureSubmission;
    this.source.onSourceFrameSubmitted?.(input, feedback, submission);
    this.source.onSourceFrameCompleted?.(
      input,
      { frameId, deviceGeneration: this.deviceGeneration, graphGeneration: 0 },
      feedback,
      submission,
    );
  }

  /** The published picture of a Zone in the rendered view. */
  published(zoneGuid: string): WaterInfoPublished | undefined {
    const key = this.zoneKeys.get(zoneGuid);
    return key === undefined || !this.enabled ? undefined : this.handle?.published(key);
  }

  /** The bed of a Zone's published picture, for a reader of this frame. */
  bed(zoneGuid: string): WaterInfoBed | undefined {
    const bed = this.published(zoneGuid)?.bed;
    if (bed !== undefined) this.bedReaders++;
    return bed;
  }

  status(): WaterInfoSyncStatus {
    const publishedZones: string[] = [];
    for (const [zone, key] of this.zoneKeys)
      if (this.handle?.published(key) !== undefined) publishedZones.push(zone);
    return {
      active: this.enabled,
      mode: this.mode,
      issues: this.issues,
      publishedZones,
      captures: this.captureFacts,
      bedReaders: Math.max(this.bedReaders, this.servedBedReaders),
      feature: this.handle?.inspect(),
    };
  }

  private setEnabled(host: WaterInfoSyncHostAdapter, enabled: boolean): void {
    if (this.enabled === enabled) return;
    host.setFeatureEnabled(WATER_INFO_KERNEL_FEATURE, enabled);
    this.enabled = enabled;
  }
}
