import {
  type FrameRecorder,
  type KernelAssetApi,
  type KernelOwnedAssetApi,
  MAX_SCENE_REFLECTION_PROBES,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  type TextureFormatCode,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import type {
  RenderPassDescriptor,
  RhiCommandEncoder,
  RhiDevice,
  RhiError,
  RhiRenderPassEncoder,
  Texture,
  TextureFormat,
  TextureView,
} from '@forgeax/engine-rhi';
import { ok, type Result, textureFormatBlock } from '@forgeax/engine-types';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_COPY_SRC,
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from '../gpu-texture-usage';
import { createPmremAtlas, type PmremAtlas, pmremExtent } from '../ibl/pmrem';

export type PmremGraphPass =
  | {
      readonly kind: 'copy';
      readonly name: string;
      readonly profileName?: string;
      readonly encode: (encoder: RhiCommandEncoder) => void;
    }
  | {
      readonly kind: 'raster';
      readonly name: string;
      readonly profileName?: string;
      readonly descriptor: RenderPassDescriptor;
      readonly encode: (pass: RhiRenderPassEncoder) => void;
    };

export interface PmremGraphFrame {
  readonly encoder: RhiCommandEncoder;
  readonly probeFilterWork?: unknown;
}

export interface CompiledPmremCommandGraph {
  execute(frame: PmremGraphFrame): Result<void, RhiError>;
  retire(): Promise<Result<void, RhiError>>;
}

/** Lightweight RHI command-pass graph for PMREM array migrations and incremental filter steps. */
export class PmremCommandGraph<Frame extends PmremGraphFrame = PmremGraphFrame> {
  private readonly steps: ((frame: Frame) => void)[] = [];

  addCopyPass(
    _name: string,
    pass: { readonly encodeDirect: (encoder: RhiCommandEncoder, frame: Frame) => void },
  ): Result<void, RhiError> {
    this.steps.push((frame) => pass.encodeDirect(frame.encoder, frame));
    return ok(undefined);
  }

  addRasterPass(
    _name: string,
    pass: {
      readonly descriptor: RenderPassDescriptor;
      readonly encodeDirect: (pass: RhiRenderPassEncoder, frame: Frame) => void;
    },
  ): Result<void, RhiError> {
    this.steps.push((frame) => {
      const rp = frame.encoder.beginRenderPass(pass.descriptor);
      pass.encodeDirect(rp, frame);
      rp.end();
    });
    return ok(undefined);
  }

  addSubgraphPass(
    _name: string,
    pass: {
      readonly executeIf?: (frame: Frame) => boolean;
      readonly commandsDirect: (
        frame: Frame,
        issue: (encoder: RhiCommandEncoder, cmd: PmremGraphPass) => void,
      ) => void;
    },
  ): Result<void, RhiError> {
    this.steps.push((frame) => {
      if (pass.executeIf !== undefined && !pass.executeIf(frame)) return;
      pass.commandsDirect(frame, (encoder, cmd) => {
        if (cmd.kind === 'copy') {
          cmd.encode(encoder);
        } else {
          const rp = encoder.beginRenderPass(cmd.descriptor);
          cmd.encode(rp);
          rp.end();
        }
      });
    });
    return ok(undefined);
  }

  compile(_options?: {
    readonly device?: RhiDevice;
    readonly surfaceSize?: { readonly width: number; readonly height: number };
  }): Result<CompiledPmremCommandGraph, RhiError> {
    const steps = this.steps.slice();
    return ok({
      execute: (frame) => {
        for (const step of steps) step(frame as Frame);
        return ok(undefined);
      },
      retire: async () => ok(undefined),
    });
  }
}

/** One immutable physical generation. A layer view is also the ordinary Forward PMREM input. */
export interface PmremArrayLayer extends PmremAtlas {
  readonly classKey: string;
  readonly arrayView: TextureView;
  readonly baseArrayLayer: number;
  readonly arrayLayerCount: number;
  readonly generation: number;
}

export interface PmremArrayLease {
  readonly classKey: string;
  readonly key: string;
  readonly layer: number;
}

interface Storage {
  readonly texture: Texture;
  readonly view: TextureView;
  readonly capacity: number;
  readonly generation: number;
  readonly bytes: number;
  readonly layers: Map<number, PmremArrayLayer>;
}

interface ClassState {
  readonly key: string;
  readonly size: number;
  readonly format: TextureFormat;
  readonly layerBytes: number;
  readonly scratch: PmremAtlas;
  readonly leases: Map<string, PmremArrayLease>;
  current: Storage;
  growth?: { readonly ticket: PmremArrayMigration; inFlight: boolean };
}

export interface PmremArrayMigration {
  readonly key: string;
  readonly size: number;
  readonly format: TextureFormat;
  readonly source: Storage;
  readonly target: Storage;
  readonly layers: readonly number[];
}

export interface PmremArrayPoolInspection {
  readonly activeBytes: number;
  readonly migrationBytes: number;
  readonly retiringBytes: number;
  readonly scratchBytes: number;
  readonly totalBytes: number;
  readonly classes: readonly {
    readonly key: string;
    readonly size: number;
    readonly capacity: number;
    readonly leasedLayers: number;
    readonly generation: number;
    readonly pendingGrowth: boolean;
  }[];
  readonly admissionFailure?: 'byte-budget' | 'layer-limit' | 'native-resource-failed';
}

/** Physical arrays, bounded scratch and migration remain with the existing probe producer. */
export class PmremArrayPool {
  private readonly classes = new Map<string, ClassState>();
  private readonly retiring = new Set<Pick<Storage, 'texture' | 'bytes'>>();
  private disposed = false;
  private nextGeneration = 1;
  private admissionFailure: PmremArrayPoolInspection['admissionFailure'];

  constructor(
    private readonly device: RhiDevice,
    private readonly onError: (error: RhiError) => void,
  ) {}

  inspect(): PmremArrayPoolInspection {
    let activeBytes = 0,
      migrationBytes = 0,
      scratchBytes = 0,
      retiringBytes = 0;
    for (const state of this.classes.values()) {
      activeBytes += state.current.bytes;
      migrationBytes += state.growth?.ticket.target.bytes ?? 0;
      scratchBytes += state.layerBytes;
    }
    for (const storage of this.retiring) retiringBytes += storage.bytes;
    return {
      activeBytes,
      migrationBytes,
      retiringBytes,
      scratchBytes,
      totalBytes: activeBytes + migrationBytes + retiringBytes + scratchBytes,
      classes: [...this.classes.values()].map((state) => ({
        key: state.key,
        size: state.size,
        capacity: state.current.capacity,
        leasedLayers: state.leases.size,
        generation: state.current.generation,
        pendingGrowth: state.growth !== undefined,
      })),
      ...(this.admissionFailure === undefined ? {} : { admissionFailure: this.admissionFailure }),
    };
  }

  private failAdmission(
    reason: NonNullable<PmremArrayPoolInspection['admissionFailure']>,
    error?: RhiError,
  ): undefined {
    if (error !== undefined) this.onError(error);
    this.admissionFailure = reason;
    return undefined;
  }

  private forEachClassStorage(
    state: ClassState,
    action: (storage: Pick<Storage, 'texture' | 'bytes'>) => void,
  ): void {
    action(state.current);
    if (state.growth !== undefined) action(state.growth.ticket.target);
    action({ texture: state.scratch.texture, bytes: state.layerBytes });
  }

  acquire(
    key: string,
    size: number,
    format: TextureFormat,
    capacity: number,
    budgetBytes: number,
  ): PmremArrayLease | undefined {
    if (this.disposed) return undefined;
    const classKey = `${format}:${size}`;
    let state = this.classes.get(classKey);
    if (
      !Number.isSafeInteger(capacity) ||
      capacity < 1 ||
      capacity > this.device.limits.maxTextureArrayLayers
    )
      return this.failAdmission('layer-limit');
    const extent = pmremExtent(size);
    const layerBytes = extent.width * extent.height * textureFormatBlock(format).bytesPerBlock;
    if (state === undefined) {
      if (this.inspect().totalBytes + layerBytes * (capacity + 1) > budgetBytes)
        return this.failAdmission('byte-budget');
      const current = this.createStorage(
        classKey,
        size,
        format,
        capacity,
        this.nextGeneration++,
        layerBytes,
      );
      if (current === undefined) return undefined;
      const scratch = createPmremAtlas(
        this.device,
        `reflection-pmrem.${classKey}.scratch`,
        size,
        format,
      );
      if (!scratch.ok) {
        this.destroy(current);
        return this.failAdmission('native-resource-failed', scratch.error);
      }
      state = {
        key: classKey,
        size,
        format,
        layerBytes,
        scratch: scratch.value,
        leases: new Map(),
        current,
      };
      this.classes.set(classKey, state);
    }
    if (capacity > state.current.capacity && state.growth === undefined) {
      // Old, new, scratch and not-yet-retired arrays all count during growth.
      if (this.inspect().totalBytes + layerBytes * capacity > budgetBytes)
        return this.failAdmission('byte-budget');
      const target = this.createStorage(
        classKey,
        size,
        format,
        capacity,
        this.nextGeneration++,
        layerBytes,
      );
      if (target === undefined) return undefined;
      state.growth = {
        inFlight: false,
        ticket: {
          key: classKey,
          size,
          format,
          source: state.current,
          target,
          layers: Object.freeze([...state.leases.values()].map((lease) => lease.layer)),
        },
      };
    }
    // Freeze writes while an immutable old generation is copied. Sampling keeps its LKG.
    if (state.growth !== undefined) return undefined;
    const existing = state.leases.get(key);
    if (existing !== undefined) return existing;
    const occupied = new Set([...state.leases.values()].map((lease) => lease.layer));
    let layer = 0;
    while (occupied.has(layer)) layer++;
    if (layer >= state.current.capacity) return undefined;
    const lease = Object.freeze({ classKey, key, layer });
    state.leases.set(key, lease);
    this.admissionFailure = undefined;
    return lease;
  }

  snapshot(lease: PmremArrayLease): PmremArrayLayer | undefined {
    const state = this.classes.get(lease.classKey);
    if (state?.leases.get(lease.key) !== lease) return undefined;
    const storage = state.current;
    let layer = storage.layers.get(lease.layer);
    if (layer !== undefined) return layer;
    const view = this.device.createTextureView(storage.texture, {
      dimension: '2d',
      baseArrayLayer: lease.layer,
      arrayLayerCount: 1,
      label: `reflection-pmrem.${lease.classKey}.${storage.generation}.layer-${lease.layer}`,
    });
    if (!view.ok) {
      this.onError(view.error);
      return undefined;
    }
    layer = Object.freeze({
      texture: storage.texture,
      view: view.value,
      size: state.size,
      classKey: state.key,
      arrayView: storage.view,
      baseArrayLayer: lease.layer,
      arrayLayerCount: storage.capacity,
      generation: storage.generation,
    });
    storage.layers.set(lease.layer, layer);
    return layer;
  }

  scratch(lease: PmremArrayLease): PmremAtlas | undefined {
    return this.classes.get(lease.classKey)?.scratch;
  }
  canWrite(lease: PmremArrayLease): boolean {
    const state = this.classes.get(lease.classKey);
    return state?.growth === undefined && state?.leases.get(lease.key) === lease;
  }
  release(lease: PmremArrayLease): void {
    const state = this.classes.get(lease.classKey);
    if (state?.leases.get(lease.key) === lease) state.leases.delete(lease.key);
  }

  takeMigrations(): readonly PmremArrayMigration[] {
    const tickets: PmremArrayMigration[] = [];
    for (const state of this.classes.values()) {
      if (state.growth === undefined || state.growth.inFlight) continue;
      state.growth.inFlight = true;
      tickets.push(state.growth.ticket);
    }
    return tickets;
  }

  complete(migration: PmremArrayMigration, submitted: boolean): void {
    const state = this.classes.get(migration.key);
    if (state?.growth?.ticket !== migration) return;
    if (!submitted) {
      state.growth.inFlight = false;
      return;
    }
    state.current = migration.target;
    delete state.growth;
    this.retire(migration.source);
  }

  prune(): void {
    for (const [key, state] of this.classes) {
      if (state.leases.size !== 0) continue;
      this.classes.delete(key);
      this.forEachClassStorage(state, (storage) => this.retire(storage));
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const state of this.classes.values())
      this.forEachClassStorage(state, (storage) => {
        this.destroy(storage);
      });
    for (const storage of this.retiring) this.destroy(storage);
    this.retiring.clear();
    this.classes.clear();
  }

  private createStorage(
    key: string,
    size: number,
    format: TextureFormat,
    capacity: number,
    generation: number,
    layerBytes: number,
  ): Storage | undefined {
    const texture = this.device.createTexture({
      label: `reflection-pmrem.${key}.${generation}`,
      format,
      size: { ...pmremExtent(size), depthOrArrayLayers: capacity },
      textureBindingViewDimension: '2d-array',
      usage: 0x17,
    });
    if (!texture.ok) return this.failAdmission('native-resource-failed', texture.error);
    const view = this.device.createTextureView(texture.value, {
      dimension: '2d-array',
      arrayLayerCount: capacity,
    });
    if (!view.ok) {
      this.destroy({ texture: texture.value, bytes: capacity * layerBytes });
      return this.failAdmission('native-resource-failed', view.error);
    }
    return {
      texture: texture.value,
      view: view.value,
      capacity,
      generation,
      bytes: capacity * layerBytes,
      layers: new Map(),
    };
  }
  private retire(storage: Pick<Storage, 'texture' | 'bytes'>): void {
    this.retiring.add(storage);
    const release = () => {
      if (this.retiring.has(storage) && this.destroy(storage)) this.retiring.delete(storage);
    };
    void this.device.queue.onSubmittedWorkDone().then(release, release);
  }
  private destroy(storage: Pick<Storage, 'texture' | 'bytes'>): boolean {
    const result = this.device.destroyTexture(storage.texture);
    if (result.ok) return true;
    this.retiring.add(storage);
    this.admissionFailure = 'native-resource-failed';
    this.onError(result.error);
    return false;
  }
}

export function pmremMigrationName(migration: PmremArrayMigration): string {
  return `reflection-pmrem.${migration.key}.migrate-${migration.target.generation}`;
}

/** Only the migration ticket's live layers move to the new physical array. */
export function copyPmremLayers(
  encoder: RhiCommandEncoder,
  migration: PmremArrayMigration,
  source: Texture,
  target: Texture,
): void {
  const size = { ...pmremExtent(migration.size), depthOrArrayLayers: 1 };
  for (const layer of migration.layers)
    encoder.copyTextureToTexture(
      { texture: source, origin: [0, 0, layer] },
      { texture: target, origin: [0, 0, layer] },
      size,
    );
}

/** GPU copies share the physical frame encoder; no readback or detached submission. */
export function addPmremArrayMigrations<Frame extends PmremGraphFrame>(
  graph: PmremCommandGraph<Frame>,
  migrations: readonly PmremArrayMigration[],
): Result<void, RhiError> {
  for (const migration of migrations) {
    const added = graph.addCopyPass(pmremMigrationName(migration), {
      encodeDirect: (encoder) => {
        copyPmremLayers(encoder, migration, migration.source.texture, migration.target.texture);
      },
    });
    if (!added.ok) return added;
  }
  return ok(undefined);
}

/** Maximum simultaneous reflection probes housed in `ReflectionPmremArray` (Forward & Deferred). */
export const MAX_REFLECTION_PMREM_ARRAY_SLOTS = MAX_SCENE_REFLECTION_PROBES;

export interface ReflectionPmremArraySlot {
  readonly key: string;
  readonly layer: number;
  readonly arrayTextureId: TextureId;
  readonly previousLevelsTextureId: TextureId;
  readonly cubeSize: number;
  readonly width: number;
  readonly height: number;
}

export interface ReflectionPmremArrayInspection {
  readonly cubeSize: number;
  readonly width: number;
  readonly height: number;
  readonly format: 'rgba16float' | 'rgba8unorm';
  readonly capacity: number;
  readonly leasedSlots: number;
  readonly arrayTextureId: TextureId | undefined;
  readonly previousLevelsTextureId: TextureId | undefined;
}

/**
 * Kernel-ID 16-probe CubeUV PMREM `texture_2d_array<f32>` owner (`width = 3 * max(cubeSize, 112)`,
 * `height = 4 * cubeSize`) paired with a strictly distinct ping-pong `previousLevels` texture so
 * GPU raster progressive GGX prefiltering never aliases its render target on WebGPU or WebGL2.
 */
export class ReflectionPmremArray {
  readonly cubeSize: number;
  readonly extent: { readonly width: number; readonly height: number };
  readonly format: 'rgba16float' | 'rgba8unorm';
  readonly capacity: number;
  private arrayTextureId: TextureId | undefined;
  private previousLevelsTextureId: TextureId | undefined;
  private readonly slots = new Map<string, number>();
  private disposed = false;

  constructor(
    private readonly assets: KernelAssetApi & KernelOwnedAssetApi,
    options: {
      readonly cubeSize: number;
      readonly capacity?: number | undefined;
      readonly format?: GPUTextureFormat | undefined;
      readonly label?: string | undefined;
    },
  ) {
    this.cubeSize = Math.max(16, options.cubeSize | 0);
    this.extent = pmremExtent(this.cubeSize);
    this.format = options.format === 'rgba8unorm' ? 'rgba8unorm' : 'rgba16float';
    this.capacity = Math.max(
      1,
      Math.min(MAX_REFLECTION_PMREM_ARRAY_SLOTS, Math.floor(options.capacity ?? 16)),
    );
    const label = options.label ?? `reflection-pmrem-array.${this.cubeSize}`;
    const formatCode: TextureFormatCode =
      this.format === 'rgba16float' ? TEXTURE_FORMAT_RGBA16_FLOAT : TEXTURE_FORMAT_RGBA8_UNORM;

    const arrRes = this.assets.createTexture({
      width: this.extent.width,
      height: this.extent.height,
      arrayLayerCount: this.capacity,
      format: formatCode,
      usage:
        GPU_TEXTURE_USAGE_RENDER_ATTACHMENT |
        GPU_TEXTURE_USAGE_TEXTURE_BINDING |
        GPU_TEXTURE_USAGE_COPY_SRC |
        GPU_TEXTURE_USAGE_COPY_DST,
      label,
    });
    if (!arrRes.ok) return;

    const prevRes = this.assets.createTexture({
      width: this.extent.width,
      height: this.extent.height,
      arrayLayerCount: 1,
      format: formatCode,
      usage: GPU_TEXTURE_USAGE_TEXTURE_BINDING | GPU_TEXTURE_USAGE_COPY_DST,
      label: `${label}.previous-levels`,
    });
    if (!prevRes.ok) {
      this.assets.destroyTexture(arrRes.value);
      return;
    }

    this.arrayTextureId = arrRes.value;
    this.previousLevelsTextureId = prevRes.value;
  }

  get ready(): boolean {
    return (
      !this.disposed &&
      this.arrayTextureId !== undefined &&
      this.previousLevelsTextureId !== undefined &&
      this.arrayTextureId !== this.previousLevelsTextureId
    );
  }

  getTextureId(): TextureId | undefined {
    return this.arrayTextureId;
  }

  getPreviousLevelsTextureId(): TextureId | undefined {
    return this.previousLevelsTextureId;
  }

  acquireSlot(key: string): ReflectionPmremArraySlot | undefined {
    if (
      !this.ready ||
      this.arrayTextureId === undefined ||
      this.previousLevelsTextureId === undefined
    ) {
      return undefined;
    }
    const existing = this.slots.get(key);
    if (existing !== undefined) {
      return this.makeSlot(key, existing);
    }
    const occupied = new Set(this.slots.values());
    let layer = 0;
    while (occupied.has(layer)) layer += 1;
    if (layer >= this.capacity) return undefined;
    this.slots.set(key, layer);
    return this.makeSlot(key, layer);
  }

  getSlot(key: string): ReflectionPmremArraySlot | undefined {
    const layer = this.slots.get(key);
    return layer === undefined ? undefined : this.makeSlot(key, layer);
  }

  releaseSlot(key: string): boolean {
    return this.slots.delete(key);
  }

  /** Copies a completed CubeUV PMREM atlas texture into the owning probe slot layer. */
  copyAtlasToSlot(
    rec: FrameRecorder,
    srcAtlasTextureId: TextureId,
    slot: ReflectionPmremArraySlot,
    srcArrayLayer = 0,
  ): boolean {
    if (!this.ready || this.arrayTextureId === undefined) return false;
    if (srcAtlasTextureId === this.arrayTextureId && srcArrayLayer === slot.layer) return true;
    rec.copyTexture(
      srcAtlasTextureId,
      this.arrayTextureId,
      this.extent.width,
      this.extent.height,
      1,
      0,
      srcArrayLayer,
      0,
      slot.layer,
    );
    return true;
  }

  inspect(): ReflectionPmremArrayInspection {
    return {
      cubeSize: this.cubeSize,
      width: this.extent.width,
      height: this.extent.height,
      format: this.format,
      capacity: this.capacity,
      leasedSlots: this.slots.size,
      arrayTextureId: this.arrayTextureId,
      previousLevelsTextureId: this.previousLevelsTextureId,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.slots.clear();
    if (this.arrayTextureId !== undefined) {
      this.assets.destroyTexture(this.arrayTextureId);
      this.arrayTextureId = undefined;
    }
    if (this.previousLevelsTextureId !== undefined) {
      this.assets.destroyTexture(this.previousLevelsTextureId);
      this.previousLevelsTextureId = undefined;
    }
  }

  private makeSlot(key: string, layer: number): ReflectionPmremArraySlot {
    return {
      key,
      layer,
      arrayTextureId: this.arrayTextureId as TextureId,
      previousLevelsTextureId: this.previousLevelsTextureId as TextureId,
      cubeSize: this.cubeSize,
      width: this.extent.width,
      height: this.extent.height,
    };
  }
}
