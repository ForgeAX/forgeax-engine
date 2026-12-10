// Runs the World's spectral ocean patch on the kernel ocean FFT feature.
//
// The water system owns the request, clock, generation and receipts. Each frame this takes the
// patch's pending frame, hands it to the feature, and reports allocation, submission and
// completion back, so the patch state follows what the device was actually given.
//
// Completion is reported when the frame's commands were submitted: later work on the same queue
// reads the output after them.
//
// `ocean-spectrum-fft/2` runs as a wind spectrum. `mode-projected-gravity/1` runs as linear
// gravity waves at the recipe's reference depth: wave impulses enter the field, and a query
// region is copied to a tile, read back and handed to the patch. The waves of up to two
// receivers are evolved beside the whole field, and the plane of such a receiver leaves its own
// waves out; a receiver field is given up once its last impulse has decayed. A further receiver
// that makes waves has no field: frames that query it are reported unavailable. An absorbing
// boundary damps the waves in a band along the domain edge, and foam gathers where the surface is
// steep. A `WaterShallowCollider` body that stands in the water presses the surface down by its
// draft under it: each frame the change of that depression is a source, carried from where the
// body was to where it is, and, for full displacement, deepened as it sinks. A version 2 recipe's visual
// normal detail is a second, wind-spectrum field of its own feature. Source slabs are not run.

import type { World } from '@forgeax/engine-ecs';
import type { KernelError, Result, TextureId } from '@forgeax/engine-render-kernel';
import {
  WATER_SYSTEM_RESOURCE,
  type WaterAdvancedError,
  type WaterOceanPatch,
  type WaterOceanPatchFrame,
  type WaterSystem,
  waterOceanPatchOutputNames,
} from '@forgeax/engine-water';
import {
  MAX_WATER_OCEAN_QUERY_PLANES,
  MAX_WATER_OCEAN_RECEIVER_FIELDS,
  MAX_WATER_OCEAN_WAVE_IMPULSES,
  WATER_OCEAN_FFT_KERNEL_FEATURE,
  WATER_OCEAN_VISUAL_KERNEL_FEATURE,
  type WaterOceanDispersiveInput,
  type WaterOceanFftExecutionMode,
  type WaterOceanFftInspection,
  type WaterOceanFftKernelFeatureHandle,
  type WaterOceanFftKernelFeatureOptions,
  type WaterOceanFftOutput,
  type WaterOceanFftRefusal,
  type WaterOceanWaveImpulse,
} from '../water/ocean-fft-kernel-feature';
import { waterShallowColliders } from './ecs-water-fluid-sync';

export interface WaterOceanSyncHostAdapter {
  /** Whether the active device supports WebGPU compute shaders; `false` triggers `gerstner-fallback`. */
  readonly supportsCompute?: boolean | undefined;
  /** `name`: the feature of a second field; omitted, the patch's own. */
  enableWaterOceanFft(
    name?: string,
    options?: WaterOceanFftKernelFeatureOptions,
  ): Result<WaterOceanFftKernelFeatureHandle, KernelError>;
  setFeatureEnabled(name: string, enabled: boolean): boolean;
  /** The uploaded noise texture of a recipe, when the World holds that asset. */
  waterOceanNoise(world: World, guid: string): TextureId | undefined;
  /** The pixels of a texture named in `readbacks()` for the submitted frame. */
  readbackTicket(
    ticketId: number,
  ): Promise<
    Result<
      { readonly width: number; readonly height: number; readonly pixels: Uint8Array },
      KernelError
    >
  >;
}

/** A texture the host reads back with the frame, for `readbackTicket`. */
export interface WaterOceanReadback {
  readonly textureId: TextureId;
  readonly ticketId: number;
  readonly format: 'r32float';
}
const NO_READBACKS: readonly WaterOceanReadback[] = Object.freeze([]);
// Tickets of this sync's own readbacks; far from the small ids callers pick.
const QUERY_TICKET_BASE = 0x7b000000;

export type WaterOceanSyncIssue =
  /** The recipe's noise texture is not loaded; the random pairs come from a hash. */
  | { readonly kind: 'noise-unavailable'; readonly guid: string }
  | { readonly kind: 'refused'; readonly reason: WaterOceanFftRefusal }
  /** The version 2 visual detail field was refused or its feature could not be made. */
  | { readonly kind: 'visual-detail-failed'; readonly reason: string }
  /** A queried receiver made waves while every receiver field was taken; no tile was sent. */
  | { readonly kind: 'query-receiver-waves-unsupported'; readonly receivers: number }
  /** The query tile could not be read back or was rejected by the patch. */
  | { readonly kind: 'query-readback-failed'; readonly reason: string }
  | { readonly kind: 'feature-failed'; readonly error: KernelError }
  /** Opted-in bodies that made no waves: past the column or impulse capacity, or of a shape without a column. */
  | { readonly kind: 'collider-sources-ignored'; readonly capacity: number; readonly shape: number }
  /** The water system rejected a submitted or completed frame as stale. */
  | { readonly kind: 'receipt-failed'; readonly error: WaterAdvancedError }
  /** Device lacks compute shaders; FFT ocean skipped cleanly for analytical Gerstner waves. */
  | { readonly kind: 'gerstner-fallback' };

export interface WaterOceanSyncStatus {
  readonly active: boolean;
  readonly mode: WaterOceanFftExecutionMode;
  /** Water bodies whose material was given the field in the last frame. */
  readonly consumers: number;
  readonly issues: readonly WaterOceanSyncIssue[];
  readonly feature: WaterOceanFftInspection | undefined;
  /** The version 2 visual normal detail field, while it runs. */
  readonly visualDetail: WaterOceanFftInspection | undefined;
}

const NO_ISSUES: readonly WaterOceanSyncIssue[] = Object.freeze([]);
// A new sync means a new device: frames of an earlier one must not complete on it.
let nextDeviceGeneration = 1;

type GravityConfig = Extract<
  WaterOceanPatch['recipe']['asset']['oceanPatchConfig'],
  { algorithm: 'mode-projected-gravity/1' }
>;
type GravityVisualDetail = NonNullable<
  Extract<GravityConfig, { visualNormalDetailFft?: unknown }>['visualNormalDetailFft']
>;
type GravityFrame = NonNullable<ReturnType<WaterOceanPatch['frame']>>;

export class EcsWaterOceanSync {
  private readonly deviceGeneration = nextDeviceGeneration++;
  private handle: WaterOceanFftKernelFeatureHandle | undefined;
  private mode: WaterOceanFftExecutionMode = 'compute';
  private enabled = false;
  private issues: readonly WaterOceanSyncIssue[] = NO_ISSUES;
  private patch: WaterOceanPatch | undefined;
  private pending: WaterOceanPatchFrame | undefined;
  private sourceFrame = 0;
  private allocatedGeneration = -1;
  private allocatedSize = 0;
  private consumers = 0;
  private servedConsumers = 0;
  // Where the gravity-wave field lies in the world; a wind spectrum has no place.
  private originXZ: readonly [number, number] | undefined;
  private namesKey = '';
  private names: readonly string[] = [];
  private foamName = '';
  private visualName = '';
  /** The version 2 visual normal detail field: a wind spectrum beside the gravity waves. */
  private visual: WaterOceanFftKernelFeatureHandle | undefined;
  private visualEnabled = false;
  /** Resolution of the visual field set for the pending frame, or 0. */
  private visualSize = 0;
  private waveGeneration = -1;
  private waveTimeSeconds = 0;
  // Receivers whose waves are evolved on their own, by field index.
  private waveSlots: ({ key: string; lastSeconds: number; fresh: boolean } | undefined)[] = [];
  // Receivers that made waves while no field was free, with the time of their last impulse.
  private readonly unslotted = new Map<string, number>();
  /** Where each collider column stood in the last frame, and how deep. */
  private columns = new Map<number, { x: number; z: number; draft: number }>();
  private queryReadbacks: readonly WaterOceanReadback[] = NO_READBACKS;
  private queryTicket = 0;
  private nextTicket = QUERY_TICKET_BASE;
  private host: WaterOceanSyncHostAdapter | undefined;
  private lateIssues: WaterOceanSyncIssue[] = [];

  sync(world: World, host: WaterOceanSyncHostAdapter, sourceFrame: number): void {
    this.issues = this.lateIssues.length === 0 ? NO_ISSUES : this.lateIssues;
    this.lateIssues = [];
    this.host = host;
    this.queryReadbacks = NO_READBACKS;
    this.queryTicket = 0;
    this.servedConsumers = this.consumers;
    this.consumers = 0;
    // A frame taken last time that never reached the device goes back to the patch.
    if (this.pending !== undefined) this.patch?.discarded(this.pending);
    this.pending = undefined;
    this.sourceFrame = sourceFrame;
    const patch = world.hasResource(WATER_SYSTEM_RESOURCE)
      ? world.getResource<WaterSystem>(WATER_SYSTEM_RESOURCE).oceanPatch()
      : undefined;
    this.patch = patch;
    const status = patch?.inspect().state.status;
    if (patch === undefined || status === 'retired' || status === 'disabled') {
      this.retire(host);
      return;
    }
    if (host.supportsCompute === false) {
      this.enterGerstnerFallback(host);
      return;
    }
    const namesKey = `${patch.recipe.guid}|${world.identity}`;
    if (namesKey !== this.namesKey) {
      const names = waterOceanPatchOutputNames(patch.recipe.guid, world.identity);
      this.namesKey = namesKey;
      this.names = [names.normal, names.materialNormal];
      this.foamName = names.foam;
      this.visualName = names.visualNormal;
    }
    const config = patch.recipe.asset.oceanPatchConfig;
    if (config.algorithm === 'mode-projected-gravity/1') {
      this.originXZ = [
        config.centerXZ[0] - config.domainLengthM / 2,
        config.centerXZ[1] - config.domainLengthM / 2,
      ];
      this.syncGravityWaves(world, patch, host);
      return;
    }
    this.originXZ = undefined;
    this.setVisualEnabled(host, false);
    const noise = host.waterOceanNoise(world, config.noiseTextureGuid);
    if (noise === undefined)
      this.issues = [{ kind: 'noise-unavailable', guid: config.noiseTextureGuid }];
    patch.bindNoiseRevision(noise ?? null);
    const frame = patch.frame();
    // No frame: the World has not advanced the patch clock, or the patch is unavailable. The
    // feature keeps what it has and runs nothing.
    if (frame === undefined) {
      this.setEnabled(host, false);
      return;
    }
    const handle = this.ensureHandle(host);
    if (handle === undefined) return;
    const admitted = handle.set({
      config,
      displacementScale: config.chopHack,
      timeSeconds: frame.timeSeconds,
      // The spectrum depends on the recipe and the noise alone, so a reset replays the same sea
      // from time zero without rebuilding it.
      revision: 1,
      noise,
      paused: frame.paused,
    });
    if (!admitted.ok) {
      this.handleRefusal(host, admitted.error);
      return;
    }
    patch.retain(frame);
    this.pending = frame;
    this.setEnabled(host, true);
  }

  /** Binds the visual detail's noise texture to the patch; reports it while unavailable. */
  private bindDetailNoise(
    world: World,
    patch: WaterOceanPatch,
    host: WaterOceanSyncHostAdapter,
    detail: GravityVisualDetail | undefined,
  ): ReturnType<WaterOceanSyncHostAdapter['waterOceanNoise']> {
    if (detail === undefined) return undefined;
    const detailNoise = host.waterOceanNoise(world, detail.noiseTextureGuid);
    if (detailNoise === undefined)
      this.issues = [...this.issues, { kind: 'noise-unavailable', guid: detail.noiseTextureGuid }];
    patch.bindVisualNormalDetailNoiseRevision(detailNoise ?? null);
    return detailNoise;
  }

  /** Runs the visual normal detail producer for this frame, or reports why it cannot. */
  private syncVisualDetail(
    patch: WaterOceanPatch,
    host: WaterOceanSyncHostAdapter,
    detail: GravityVisualDetail,
    detailNoise: ReturnType<WaterOceanSyncHostAdapter['waterOceanNoise']>,
    frame: GravityFrame,
  ): void {
    const failed = (reason: string) => {
      this.issues = [...this.issues, { kind: 'visual-detail-failed', reason }];
      patch.unavailableVisualNormalDetailFft(
        patch.failure('water-advanced-unsupported', 'a visual normal detail producer'),
      );
      this.setVisualEnabled(host, false);
    };
    if (this.visual === undefined) {
      const created = host.enableWaterOceanFft(WATER_OCEAN_VISUAL_KERNEL_FEATURE, {
        supportsCompute: host.supportsCompute,
      });
      if (created.ok) this.visual = created.value;
      else failed(created.error.code);
    }
    if (this.visual !== undefined && this.visual.mode === 'gerstner-fallback') {
      failed('gerstner-fallback');
      return;
    }
    if (this.visual !== undefined) {
      const admitted = this.visual.set({
        config: {
          fftResolution: detail.fftResolution,
          domainLengthM: detail.domainLengthM,
          normalDomainSizeM: detail.normalDomainSizeM,
          gravityMPerSec2: detail.gravityMPerSec2,
          phillipsAmplitude: detail.phillipsAmplitude,
          windAngleDegrees: detail.windAngleDegrees,
          windSpeedMPerSec: detail.windSpeedMPerSec,
          windAlignment: detail.windAlignment,
          timeScale: detail.timeScale,
        },
        displacementScale: 0,
        timeSeconds: frame.timeSeconds,
        revision: 1,
        noise: detailNoise,
        paused: frame.paused,
      });
      if (admitted.ok) {
        this.visualSize = detail.fftResolution;
        this.setVisualEnabled(host, true);
      } else failed(admitted.error);
    }
  }

  /** Forgets receiver wave fields that have decayed, and everything on a fresh generation. */
  private retireQuietWaves(config: GravityConfig, timeSeconds: number, fresh: boolean): void {
    if (fresh) {
      this.columns.clear();
      this.waveSlots = [];
      this.unslotted.clear();
    }
    const damping = config.waveDampingPerSecond ?? 0.35;
    // After this long a wave has decayed by exp(-12); its receiver then reads the whole field.
    const quiet = damping > 0 ? 12 / damping : Number.POSITIVE_INFINITY;
    for (let slot = 0; slot < MAX_WATER_OCEAN_RECEIVER_FIELDS; slot++) {
      const held = this.waveSlots[slot];
      if (held !== undefined && timeSeconds - held.lastSeconds > quiet)
        this.waveSlots[slot] = undefined;
    }
    for (const [key, seconds] of this.unslotted)
      if (timeSeconds - seconds > quiet) this.unslotted.delete(key);
  }

  /** Bodies in the water displace it: one impulse where a body was and one where it is now. */
  private appendColliderImpulses(
    world: World,
    config: GravityConfig,
    origin: readonly [number, number],
    spacing: number,
    impulses: WaterOceanWaveImpulse[],
  ): void {
    const gain = config.entryWaveMultiplier ?? 1;
    const bodies = waterShallowColliders(world);
    const transport = config.surfaceTransportMultiplier ?? 1;
    const stood = this.columns;
    this.columns = new Map();
    let dropped = bodies.overCapacity;
    for (const body of bodies.colliders) {
      const height = body.topY - body.bottomY;
      const draft = Math.min(Math.max(config.baseHeightM - body.bottomY, 0), height);
      const now = { x: body.centerXZ[0] - origin[0], z: body.centerXZ[1] - origin[1], draft };
      this.columns.set(body.entity, now);
      const before = stood.get(body.entity);
      // A body seen for the first time only takes its place.
      if (before === undefined) continue;
      const radiusM = Math.max(spacing, (body.halfExtentXZ[0] + body.halfExtentXZ[1]) / 2);
      const carried = before.x !== now.x || before.z !== now.z ? transport * before.draft : 0;
      const entered = body.surfaceTransport ? 0 : gain * (draft - before.draft);
      for (const [at, heightM] of [
        [before, carried],
        [now, -carried - entered],
      ] as const) {
        if (Math.abs(heightM) < 1e-7) continue;
        if (impulses.length === MAX_WATER_OCEAN_WAVE_IMPULSES) {
          dropped++;
          break;
        }
        impulses.push({ x: at.x, z: at.z, radiusM, velocityMps: 0, heightM, ageSeconds: 0 });
      }
    }
    if (dropped > 0 || bodies.unsupported > 0)
      this.issues = [
        ...this.issues,
        { kind: 'collider-sources-ignored', capacity: dropped, shape: bodies.unsupported },
      ];
  }

  /** The feedback tile the query reads, when every receiver's waves have a field. */
  private queryTile(frame: GravityFrame, slotOf: (key: string) => number) {
    const feedback = frame.queryFeedback;
    const receivers = feedback?.receivers ?? [];
    const waving = receivers.filter((r) =>
      this.unslotted.has(`${r.entity}:${r.generation}`),
    ).length;
    const planes = 1 + receivers.length;
    const tile =
      feedback === undefined || waving > 0 || planes > MAX_WATER_OCEAN_QUERY_PLANES
        ? undefined
        : {
            offset: feedback.offset,
            size: feedback.size,
            planes,
            planeReceivers: receivers.map((r) => slotOf(`${r.entity}:${r.generation}`)),
          };
    if (waving > 0)
      this.issues = [
        ...this.issues,
        { kind: 'query-receiver-waves-unsupported', receivers: waving },
      ];
    return tile;
  }

  private syncGravityWaves(
    world: World,
    patch: WaterOceanPatch,
    host: WaterOceanSyncHostAdapter,
  ): void {
    const config = patch.recipe.asset.oceanPatchConfig;
    if (config.algorithm !== 'mode-projected-gravity/1') return;
    const detail =
      patch.recipe.asset.configurationVersion === 2 && 'visualNormalDetailFft' in config
        ? config.visualNormalDetailFft
        : undefined;
    const detailNoise = this.bindDetailNoise(world, patch, host, detail);
    const frame = patch.frame();
    this.visualSize = 0;
    if (frame === undefined) {
      this.setEnabled(host, false);
      this.setVisualEnabled(host, false);
      return;
    }
    if (detail === undefined) this.setVisualEnabled(host, false);
    else {
      this.syncVisualDetail(patch, host, detail, detailNoise, frame);
    }
    const handle = this.ensureHandle(host);
    if (handle === undefined) return;
    const fresh = frame.generation !== this.waveGeneration || frame.reset;
    this.retireQuietWaves(config, frame.timeSeconds, fresh);
    const own: WaterOceanWaveImpulse[][] = Array.from(
      { length: MAX_WATER_OCEAN_RECEIVER_FIELDS },
      () => [],
    );
    const slotOf = (key: string) => this.waveSlots.findIndex((held) => held?.key === key);
    const spacing = config.domainLengthM / config.fftResolution;
    const origin = [
      config.centerXZ[0] - config.domainLengthM / 2 + spacing / 2,
      config.centerXZ[1] - config.domainLengthM / 2 + spacing / 2,
    ] as const;
    const gain = config.entryWaveMultiplier ?? 1;
    const impulses: WaterOceanWaveImpulse[] = (frame.waveImpulses ?? []).map((impulse) => {
      const wave = {
        x: impulse.positionXZ[0] - origin[0],
        z: impulse.positionXZ[1] - origin[1],
        radiusM: impulse.radiusM,
        velocityMps: impulse.velocityImpulseMps * gain,
        ageSeconds: frame.timeSeconds - impulse.timeSeconds,
      };
      if (impulse.sourceReceiver === undefined) return wave;
      const key = `${impulse.sourceReceiver.entity}:${impulse.sourceReceiver.generation}`;
      let slot = slotOf(key);
      if (slot < 0 && !this.unslotted.has(key)) {
        for (let free = 0; free < MAX_WATER_OCEAN_RECEIVER_FIELDS && slot < 0; free++)
          if (this.waveSlots[free] === undefined) slot = free;
        if (slot >= 0)
          this.waveSlots[slot] = { key, lastSeconds: impulse.timeSeconds, fresh: true };
      }
      const held = this.waveSlots[slot];
      if (held === undefined) this.unslotted.set(key, impulse.timeSeconds);
      else {
        held.lastSeconds = Math.max(held.lastSeconds, impulse.timeSeconds);
        own[slot]?.push(wave);
      }
      return wave;
    });
    this.appendColliderImpulses(world, config, origin, spacing, impulses);
    const tile = this.queryTile(frame, slotOf);
    const dispersive: WaterOceanDispersiveInput = {
      referenceDepthM: config.referenceDepthM,
      dampingPerSecond: config.waveDampingPerSecond ?? 0.35,
      deltaSeconds: fresh ? 0 : frame.timeSeconds - this.waveTimeSeconds,
      reset: fresh,
      impulses,
      receivers: Array.from({ length: MAX_WATER_OCEAN_RECEIVER_FIELDS }, (_, slot) => {
        const held = this.waveSlots[slot];
        return held === undefined ? undefined : { reset: held.fresh, impulses: own[slot] ?? [] };
      }),
      query: tile,
      ...(config.foam.emissionPerSecond > 0 ? { foam: config.foam } : {}),
      ...(config.boundary.kind === 'absorbing'
        ? {
            absorbing: {
              widthM: config.boundary.widthM,
              dampingPerSecond: config.boundary.dampingPerSecond,
            },
          }
        : {}),
    };
    const admitted = handle.set({
      config: {
        fftResolution: config.fftResolution,
        domainLengthM: config.domainLengthM,
        normalDomainSizeM: config.domainLengthM,
        gravityMPerSec2: config.gravityMPerSec2,
        phillipsAmplitude: 0,
        windAngleDegrees: 0,
        windSpeedMPerSec: 0,
        windAlignment: 0,
        timeScale: 1,
      },
      displacementScale: 0,
      timeSeconds: frame.timeSeconds,
      revision: 1,
      noise: undefined,
      paused: frame.paused,
      dispersive,
    });
    if (!admitted.ok) {
      this.handleRefusal(host, admitted.error);
      return;
    }
    const query = tile === undefined ? undefined : handle.output()?.query;
    if (query !== undefined) {
      this.queryTicket = this.nextTicket++;
      this.queryReadbacks = [
        { textureId: query.texture, ticketId: this.queryTicket, format: 'r32float' },
      ];
    }
    patch.retain(frame);
    this.pending = frame;
    this.setEnabled(host, true);
  }

  /** Textures the host reads back with this frame. */
  readbacks(): readonly WaterOceanReadback[] {
    return this.queryReadbacks;
  }

  // The tile of a submitted frame goes to the patch once its pixels arrive; a frame that asked
  // for one and got none is reported so its reservation is released.
  private deliverQuery(patch: WaterOceanPatch, frame: WaterOceanPatchFrame): void {
    const feedback = frame.queryFeedback;
    const host = this.host;
    if (feedback === undefined) return;
    const ticket = this.queryTicket;
    const completion = {
      frameId: this.sourceFrame,
      deviceGeneration: this.deviceGeneration,
      graphGeneration: 0,
    };
    const report = (reason: string) => {
      this.lateIssues.push({ kind: 'query-readback-failed', reason });
    };
    if (ticket === 0 || host === undefined) {
      patch.acceptQueryReadback(frame, undefined);
      return;
    }
    patch.submittedQueryReadback(frame);
    void host.readbackTicket(ticket).then(
      (read) => {
        if (!read.ok) {
          patch.acceptQueryReadback(frame, undefined);
          report(read.error.code);
          return;
        }
        const accepted = patch.acceptQueryReadback(frame, {
          width: read.value.width,
          height: read.value.height,
          bytesPerRow: read.value.width * 4,
          bytes: read.value.pixels,
          completion,
        });
        if (!accepted.ok) report(accepted.error.code);
      },
      (cause: unknown) => {
        patch.acceptQueryReadback(frame, undefined);
        report(String(cause));
      },
    );
  }

  /** The frame that carried this sync's work was submitted to the device. */
  submitted(): void {
    const frame = this.pending;
    const patch = this.patch;
    this.pending = undefined;
    if (frame === undefined || patch === undefined) return;
    if (frame.recipe.asset.oceanPatchConfig.algorithm === 'mode-projected-gravity/1') {
      this.waveGeneration = frame.generation;
      this.waveTimeSeconds = frame.timeSeconds;
      for (const held of this.waveSlots) if (held !== undefined) held.fresh = false;
    }
    const size = frame.recipe.asset.oceanPatchConfig.fftResolution;
    const allocation = this.allocatedGeneration !== frame.generation || this.allocatedSize !== size;
    if (allocation) {
      patch.allocated(size, this.deviceGeneration);
      this.allocatedGeneration = frame.generation;
      this.allocatedSize = size;
    }
    const submitted = patch.submitted(frame);
    if (submitted.ok && this.visualSize > 0) {
      const visual = patch.visualNormalDetailFftSubmitted(
        frame,
        this.visualSize,
        this.deviceGeneration,
      );
      if (!visual.ok)
        this.issues = [...this.issues, { kind: 'receipt-failed', error: visual.error }];
    }
    const completed = submitted.ok
      ? patch.completed(
          frame,
          {
            frameId: this.sourceFrame,
            deviceGeneration: this.deviceGeneration,
            graphGeneration: 0,
          },
          size,
          allocation,
        )
      : submitted;
    if (!completed.ok)
      this.issues = [...this.issues, { kind: 'receipt-failed', error: completed.error }];
    else this.deliverQuery(patch, frame);
  }

  /** The field of the current patch once a transform of it has been encoded. */
  output(): WaterOceanFftOutput | undefined {
    const output = this.handle?.output();
    return output?.valid ? output : undefined;
  }

  /**
   * The field under one of the patch's output names, as `waterOceanPatchOutputNames` gives
   * them: `normal` and `materialNormal` both name the +Y-up normal and height texture.
   */
  published(name: string):
    | {
        texture: TextureId;
        domainLengthM: number;
        /** World position of the corner of the field's first texel, for a field with a place. */
        originXZ?: readonly [number, number] | undefined;
      }
    | undefined {
    if (!this.enabled) return undefined;
    if (name === this.foamName) {
      const made = this.output();
      return made?.foam === undefined
        ? undefined
        : { texture: made.foam, domainLengthM: made.domainLengthM, originXZ: this.originXZ };
    }
    if (name === this.visualName) {
      const made = this.visualEnabled ? this.visual?.output() : undefined;
      return made?.valid
        ? { texture: made.normalHeight, domainLengthM: made.domainLengthM }
        : undefined;
    }
    if (!this.names.includes(name)) return undefined;
    const output = this.output();
    if (output !== undefined) this.consumers++;
    return output === undefined
      ? undefined
      : {
          texture: output.normalHeight,
          domainLengthM: output.domainLengthM,
          originXZ: this.originXZ,
        };
  }

  status(): WaterOceanSyncStatus {
    return {
      active: this.enabled,
      mode: this.handle?.mode ?? this.mode,
      consumers: Math.max(this.consumers, this.servedConsumers),
      issues: this.issues,
      feature: this.handle?.inspect(),
      visualDetail: this.visualEnabled ? this.visual?.inspect() : undefined,
    };
  }

  private ensureHandle(
    host: WaterOceanSyncHostAdapter,
  ): WaterOceanFftKernelFeatureHandle | undefined {
    if (host.supportsCompute === false) {
      this.enterGerstnerFallback(host);
      return undefined;
    }
    if (this.handle === undefined) {
      const created = host.enableWaterOceanFft(undefined, {
        supportsCompute: host.supportsCompute,
      });
      if (!created.ok) {
        this.issues = [...this.issues, { kind: 'feature-failed', error: created.error }];
        return undefined;
      }
      this.handle = created.value;
    }
    if (this.handle.mode === 'gerstner-fallback') {
      this.enterGerstnerFallback(host);
      return undefined;
    }
    this.mode = 'compute';
    return this.handle;
  }

  private handleRefusal(host: WaterOceanSyncHostAdapter, reason: WaterOceanFftRefusal): void {
    if (reason === 'gerstner-fallback') {
      this.enterGerstnerFallback(host);
      return;
    }
    this.issues = [...this.issues, { kind: 'refused', reason }];
    this.allocatedSize = 0;
    this.setEnabled(host, false);
  }

  private enterGerstnerFallback(host: WaterOceanSyncHostAdapter): void {
    this.mode = 'gerstner-fallback';
    this.allocatedSize = 0;
    this.visualSize = 0;
    this.setEnabled(host, false);
    if (!this.issues.some((issue) => issue.kind === 'gerstner-fallback')) {
      this.issues = [...this.issues, { kind: 'gerstner-fallback' }];
    }
  }

  private retire(host: WaterOceanSyncHostAdapter): void {
    this.handle?.set(undefined);
    this.allocatedSize = 0;
    this.setEnabled(host, false);
  }

  private setVisualEnabled(host: WaterOceanSyncHostAdapter, enabled: boolean): void {
    if (this.visualEnabled === enabled) return;
    host.setFeatureEnabled(WATER_OCEAN_VISUAL_KERNEL_FEATURE, enabled);
    this.visualEnabled = enabled;
  }

  private setEnabled(host: WaterOceanSyncHostAdapter, enabled: boolean): void {
    if (!enabled) this.setVisualEnabled(host, false);
    if (this.enabled === enabled) return;
    host.setFeatureEnabled(WATER_OCEAN_FFT_KERNEL_FEATURE, enabled);
    this.enabled = enabled;
  }
}
