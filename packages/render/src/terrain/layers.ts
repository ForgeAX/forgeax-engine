import type { AssetChange } from '@forgeax/engine-assets-runtime/internal';
import type {
  BindGroupLayout,
  Buffer,
  ComputePipeline,
  RenderPipeline,
  RhiCommandEncoder,
  RhiDevice,
  Sampler,
  Texture,
  TextureView,
} from '@forgeax/engine-rhi';
import { RhiError } from '@forgeax/engine-rhi';
import { terrainMaterialChannels } from '@forgeax/engine-terrain';
import { type MaterialAsset, numMipLevels, type TextureAsset } from '@forgeax/engine-types';
import {
  bgBuf,
  bglBuf,
  bglSamp,
  bglStorageTex,
  bglTex,
  bgSamp,
  bgView,
  STAGE_C,
  STAGE_F,
} from '../assembly/bgl-helpers';
import type { GpuResidencyCache } from '../device/gpu-residency';
import type { ImagePages, ImageVersion } from '../device/image-pages';
import {
  completeEncodedBuffers,
  type ResidencyLease,
  ResidencyLifetime,
} from '../device/residency-lifetime';
import type { PipelineBuilderShaderModuleFactory } from '../pipeline-builder';
import { type RenderResourceScope, renderAsset } from '../publication/resource-scope';
import type { MaterialSnapshot } from '../render-system-extract';
import { TERRAIN_LAYER_BAKE_FRAGMENT_SHADER, TERRAIN_LAYER_BAKE_SHADER } from './layer-bake';
import { type TerrainDrawSource, terrainSourceError } from './source';

interface TerrainLayerInput {
  readonly id: number;
  readonly values: Float32Array;
  readonly images: readonly ImageVersion[];
}
interface TerrainLayerSelection {
  readonly index: number;
  readonly input: TerrainLayerInput;
  readonly height?: ImageVersion;
  readonly heightRange?: readonly [number, number];
}
interface TerrainLayerArrays {
  readonly selection: readonly TerrainLayerSelection[];
  readonly width: number;
  readonly height: number;
  readonly depth: number;
  readonly mipLevelCount: number;
  readonly textures: readonly Texture[];
  readonly bindings: readonly Binding[];
  readonly life: ResidencyLifetime;
  release(completed?: Promise<unknown>): void;
}
interface BakeWork {
  readonly output: TerrainLayerArrays;
  readonly before?: TerrainLayerArrays;
  readonly source: ReturnType<ImagePages['texture']['capture']>;
  readonly uniforms: readonly Float32Array[];
  readonly leases: readonly ResidencyLease[];
}
const BAKE_NAMES = ['color', 'normal-height', 'orm', 'emission'] as const;

interface MaterialRow {
  readonly id: number;
  readonly values: Float32Array;
}
interface Declaration {
  readonly heights: readonly number[];
}
interface LayerFrame {
  readonly selection: readonly TerrainLayerSelection[];
  readonly previous?: WeakRef<LayerFrame>;
}
interface Binding {
  readonly textureView: TextureView;
  readonly sampler: Sampler;
}
const CHANNELS = [
  'terrainColorLayers',
  'terrainNormalHeightLayers',
  'terrainOrmLayers',
  'terrainEmissionLayers',
] as const;
interface GpuFrame {
  readonly arrays: TerrainLayerArrays;
  track(completed: Promise<unknown>): void;
  release(completed?: Promise<unknown>): void;
}

/** Shared material facts follow the asset stream. Terrain instances hold no reverse dependencies. */
export class TerrainLayers {
  static readonly textureParameters: ReadonlySet<string> = new Set(CHANNELS);
  private sourceScope: RenderResourceScope | undefined;
  private materials = new Map<number, MaterialRow>();
  private current = 0;
  private nextId = 1;
  private declarations = new WeakMap<TerrainDrawSource, Declaration>();
  private frames = new WeakMap<
    TerrainDrawSource,
    {
      readonly materials: number;
      readonly images: number;
      readonly frame: LayerFrame;
    }
  >();
  private readonly snapshots = new WeakMap<MaterialSnapshot, LayerFrame>();
  private readonly inputCache = new WeakMap<MaterialRow, TerrainLayerInput>();
  private readonly neutral: MaterialRow = {
    id: 0,
    values: new Float32Array([1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0.5, 0, 1, 0, 0, 0, 0, 0, 0, 0]),
  };
  private device: RhiDevice | undefined;
  private gpu: LayerGpu | undefined;
  private store: GpuResidencyCache;
  constructor(
    private readonly getStore: () => GpuResidencyCache,
    private readonly getDevice: () => RhiDevice,
    private readonly shader: PipelineBuilderShaderModuleFactory,
  ) {
    this.store = getStore();
  }

  private resetScope(scope?: RenderResourceScope): void {
    this.sourceScope = scope;
    this.materials.clear();
    this.declarations = new WeakMap();
    this.frames = new WeakMap();
    this.current++;
  }

  private syncStore(): void {
    const store = this.getStore();
    if (store === this.store) return;
    this.dispose();
    this.store = store;
    this.resetScope();
  }

  adopt(scope: RenderResourceScope, changes: readonly AssetChange[]): void {
    this.syncStore();
    if (this.sourceScope !== scope) return;
    const materials = this.materials;
    for (const change of changes) {
      const before = materials.get(change.handle);
      if (before === undefined) continue;
      if (change.removed) materials.delete(change.handle);
      else materials.set(change.handle, this.material(scope, change.handle, before.id));
      this.current++;
    }
  }

  capture(scope: RenderResourceScope, source: TerrainDrawSource): LayerFrame {
    this.syncStore();
    if (this.sourceScope !== scope) this.resetScope(scope);
    let declaration = this.declarations.get(source);
    if (declaration === undefined) {
      const heights = Array<number>(source.layers.length).fill(0);
      for (let i = 0; i < source.layers.length; i++) {
        const layer = source.layers[i];
        if (layer === undefined) continue;
        const handle = Number(layer.material);
        const materials = this.materials;
        let row = materials.get(handle);
        if (row === undefined) {
          row = this.material(scope, handle, this.nextId++);
          materials.set(handle, row);
          this.current++;
        }
        if (layer.blend === 'height') {
          heights[i] = this.image(scope, Number(layer.height));
        }
      }
      declaration = { heights };
      this.declarations.set(source, declaration);
    }
    const images = this.store.imagePages.revision;
    const cached = this.frames.get(source);
    if (cached !== undefined && cached.materials === this.current && cached.images === images)
      return cached.frame;
    // Bounded author-roster admission, performed once per changed shared root;
    // there is no Material/Texture -> Terrain notification or section rebuilding.
    const referenced = new Set<number>();
    let bytes = 0;
    const selection: TerrainLayerSelection[] = [];
    const admit = (id: number, linear: boolean) => {
      if (id === 0) return;
      const image = this.store.imagePages.get(id);
      if (image === undefined || (linear && image.srgb))
        terrainSourceError(
          'terrain-layer-invalid',
          'layer image',
          'a resident source image, linear for data channels',
        );
      if (!referenced.has(id)) {
        referenced.add(id);
        bytes += image.width * image.height * 4;
      }
      return image;
    };
    for (const index of source.activeLayers) {
      const row = this.materials.get(Number(source.layers[index]?.material));
      if (row === undefined)
        terrainSourceError(
          'terrain-layer-invalid',
          'layer material',
          'a resident Standard material',
        );
      for (let channel = 0; channel < 5; channel++)
        admit(row.values[channel === 4 ? 13 : 16 + channel] ?? 0, channel > 0 && channel < 4);
      const heightId = declaration.heights[index] ?? 0;
      const height = admit(heightId, true);
      const layer = source.layers[index];
      if (layer === undefined)
        terrainSourceError('terrain-layer-invalid', 'layer index', 'an admitted author layer');
      selection.push({
        index,
        input: this.input(row),
        ...(height === undefined
          ? {}
          : {
              height,
              ...(layer.blend === 'height' ? { heightRange: layer.heightRange } : {}),
            }),
      });
    }
    if (bytes > 128 * 1024 * 1024)
      terrainSourceError(
        'terrain-layer-budget-exceeded',
        'layer image bytes',
        'at most 128 MiB of distinct active source images per Terrain',
      );
    selection.push({ index: -1, input: this.input(this.neutral) });
    const previous = cached?.frame;
    const frame =
      previous !== undefined &&
      previous.selection.length === selection.length &&
      selection.every((layer, index) => {
        const before = previous.selection[index];
        return (
          before !== undefined &&
          layer.index === before.index &&
          layer.input === before.input &&
          layer.height === before.height &&
          layer.heightRange === before.heightRange
        );
      })
        ? previous
        : { selection, ...(previous === undefined ? {} : { previous: new WeakRef(previous) }) };
    this.frames.set(source, { materials: this.current, images, frame });
    return frame;
  }

  bind(snapshot: MaterialSnapshot, frame: LayerFrame): void {
    this.snapshots.set(snapshot, frame);
  }
  /** Whether this exact material snapshot already owns this captured layer frame. */
  isBound(snapshot: MaterialSnapshot, frame: object): boolean {
    return this.snapshots.get(snapshot) === frame;
  }
  texture(snapshot: MaterialSnapshot, parameter: string): Binding | undefined {
    const channel = CHANNELS.indexOf(parameter as (typeof CHANNELS)[number]);
    if (channel < 0) return undefined;
    const frame = this.snapshots.get(snapshot);
    return frame === undefined ? undefined : this.owner().capture(frame).arrays.bindings[channel];
  }
  detach(scope: RenderResourceScope): void {
    if (this.sourceScope === scope) this.resetScope();
    this.store.releaseImagePages(scope);
  }
  dispose(): void {
    this.gpu?.dispose();
    this.gpu = undefined;
    this.device = undefined;
  }

  private owner(): LayerGpu {
    this.syncStore();
    const device = this.getDevice();
    if (this.gpu === undefined || this.device !== device) {
      this.gpu?.dispose();
      this.device = device;
      this.gpu = new LayerGpu(device, this.store, this.shader);
    }
    return this.gpu;
  }
  private input(row: MaterialRow): TerrainLayerInput {
    const selected = Array.from({ length: 5 }, (_, channel) => {
      const image = this.store.imagePages.get(row.values[channel === 4 ? 13 : 16 + channel] ?? 0);
      if (image === undefined)
        terrainSourceError('terrain-layer-invalid', 'layer image', 'an admitted source image');
      return image;
    });
    const before = this.inputCache.get(row);
    if (before !== undefined && selected.every((image, index) => image === before.images[index]))
      return before;
    const input = { id: row.id, values: row.values, images: selected };
    this.inputCache.set(row, input);
    return input;
  }
  private material(scope: RenderResourceScope, handle: number, id: number): MaterialRow {
    const source = renderAsset<MaterialAsset>(scope, handle);
    if (source?.kind !== 'material')
      terrainSourceError(
        'terrain-layer-invalid',
        'layer material',
        'an admitted ordinary Standard material',
      );
    const channels = terrainMaterialChannels(source).unwrap();
    const values = new Float32Array(20);
    values.set(channels.values);
    if (channels.textures[1] === undefined) {
      values[8] = 0;
      values[9] = 0;
    }
    for (let index = 0; index < channels.textures.length; index++) {
      const reference = channels.textures[index];
      if (reference !== undefined)
        values[index === 4 ? 13 : 16 + index] = this.image(scope, Number(reference));
    }
    return { id, values };
  }
  private image(scope: RenderResourceScope, handle: number): number {
    const texture = renderAsset<TextureAsset>(scope, handle);
    if (texture?.kind !== 'texture')
      terrainSourceError('terrain-layer-invalid', 'layer image', 'an admitted Texture reference');
    return this.store.ensureImagePage(handle, texture, scope);
  }
}

/** Only actual prepared frames and queued GPU work retain derived arrays. */
class LayerGpu {
  private readonly cache: TerrainLayerCache;
  private readonly frames = new Map<LayerFrame, GpuFrame>();
  private used = new Map<LayerFrame, GpuFrame>();
  /** Prior actual uses become retirement candidates; reuse removes one in O(1). */
  private retiring = new Map<LayerFrame, GpuFrame>();
  private disposed = false;
  private readonly identities = new WeakMap<object, number>();
  private nextIdentity = 1;
  private readonly arrays = new Map<string, { arrays: TerrainLayerArrays; references: number }>();
  constructor(
    private readonly device: RhiDevice,
    private readonly store: GpuResidencyCache,
    shader: PipelineBuilderShaderModuleFactory,
  ) {
    this.cache = new TerrainLayerCache(device, store.imagePages, shader);
  }
  capture(frame: LayerFrame): GpuFrame {
    const cached = this.frames.get(frame);
    if (cached !== undefined) return this.use(frame, cached);
    const identity = (value: object | undefined) => {
      if (value === undefined) return 0;
      let id = this.identities.get(value);
      if (id === undefined) {
        id = this.nextIdentity++;
        this.identities.set(value, id);
      }
      return id;
    };
    const key = frame.selection
      .map((layer) =>
        [
          layer.index,
          identity(layer.input),
          identity(layer.height),
          ...(layer.heightRange ?? []),
        ].join(':'),
      )
      .join('/');
    let resident = this.arrays.get(key);
    if (resident === undefined) {
      const previous = frame.previous?.deref();
      resident = {
        arrays: this.cache.prepare(
          frame.selection,
          previous === undefined ? undefined : this.frames.get(previous)?.arrays,
        ),
        references: 0,
      };
      this.arrays.set(key, resident);
    }
    resident.references++;
    const selected = resident,
      arrays = resident.arrays;
    let submission: Promise<unknown> | undefined;
    let released = false;
    const result = {
      arrays,
      track: (done: Promise<unknown>) => {
        submission = done;
        arrays.life.track(done);
      },
      release: (done?: Promise<unknown>) => {
        if (released) return;
        released = true;
        done ??= submission;
        if (done !== undefined) arrays.life.track(done);
        if (--selected.references === 0) {
          this.arrays.delete(key);
          arrays.release();
        }
      },
    };
    this.frames.set(frame, result);
    return this.use(frame, result);
  }
  private use(frame: LayerFrame, gpu: GpuFrame): GpuFrame {
    this.retiring.delete(frame);
    this.used.set(frame, gpu);
    this.store.queueTextureProjection(this, this.device);
    return gpu;
  }
  encode(encoder: () => RhiCommandEncoder): { complete(submitted: boolean): void } | undefined {
    if (this.disposed || (this.used.size === 0 && this.retiring.size === 0 && !this.cache.pending))
      return undefined;
    const work = this.cache.pending ? this.cache.encode(encoder()) : undefined;
    const used = this.used,
      retiring = this.retiring;
    this.used = new Map();
    this.retiring = new Map();
    let settled = false;
    return {
      complete: (submitted) => {
        if (settled) return;
        settled = true;
        work?.complete(submitted);
        if (this.disposed) return;
        const completed = submitted ? this.device.queue.onSubmittedWorkDone() : undefined;
        // A binding made after preparation owns its use in the next transaction.
        // Only the prior-use candidates left untouched by actual bindings retire.
        for (const [frame, gpu] of retiring) {
          if (this.used.has(frame)) continue;
          this.frames.delete(frame);
          gpu.release(completed);
        }
        for (const [frame, gpu] of used) {
          if (completed !== undefined) gpu.track(completed);
          if (!this.used.has(frame)) this.retiring.set(frame, gpu);
        }
        if (this.retiring.size > 0 || this.used.size > 0 || this.cache.pending)
          this.store.queueTextureProjection(this, this.device);
      },
    };
  }
  dispose(): void {
    this.disposed = true;
    this.store.cancelTextureProjection(this);
    for (const gpu of this.frames.values()) gpu.release();
    this.frames.clear();
    this.used.clear();
    this.retiring.clear();
    this.cache.dispose();
  }
}

function layerDimensions(selection: readonly TerrainLayerSelection[], webgl2: boolean) {
  let width = 1,
    height = 1,
    depth = webgl2 ? 2 : 1;
  for (const layer of selection) {
    depth = Math.max(depth, layer.index + 2);
    for (const image of [
      ...layer.input.images,
      ...(layer.height === undefined ? [] : [layer.height]),
    ]) {
      width = Math.max(width, image.width);
      height = Math.max(height, image.height);
    }
  }
  return { width, height, depth };
}

function layerUniform(
  layer: TerrainLayerSelection,
  images: readonly ArrayLike<number>[],
  heightImage: ArrayLike<number> | undefined,
  width: number,
  height: number,
): Float32Array {
  const bytes = new Float32Array(52);
  bytes.set(layer.input.values);
  for (const [channel, image] of images.entries()) bytes.set(image, 20 + channel * 4);
  if (heightImage !== undefined) bytes.set(heightImage, 40);
  bytes.set(
    [
      layer.heightRange?.[0] ?? 0,
      layer.heightRange?.[1] ?? 1,
      heightImage === undefined ? 0 : 1,
      0,
    ],
    44,
  );
  new Uint32Array(bytes.buffer).set([layer.index + 1, width, height, 0], 48);
  return bytes;
}

/** Actual selected frames own four derived arrays. Edits copy a retained frame
 * on GPU and bake only changed layers; there is no consumer list or CPU atlas. */
class TerrainLayerCache {
  private readonly sampler: Sampler;
  private pipeline:
    | { readonly kind: 'compute'; readonly value: ComputePipeline }
    | { readonly kind: 'raster'; readonly value: RenderPipeline }
    | undefined;
  private layout: BindGroupLayout | undefined;
  private readonly work: BakeWork[] = [];
  constructor(
    private readonly device: RhiDevice,
    private readonly source: ImagePages,
    private readonly shader: PipelineBuilderShaderModuleFactory,
  ) {
    this.sampler = device
      .createSampler({
        minFilter: 'linear',
        magFilter: 'linear',
        mipmapFilter: 'linear',
        addressModeU: 'repeat',
        addressModeV: 'repeat',
        // Grazing ground views dominate Terrain; anisotropy keeps their detail.
        maxAnisotropy: 8,
      })
      .unwrap();
  }
  get pending(): boolean {
    return this.work.length > 0;
  }
  prepare(
    selection: readonly TerrainLayerSelection[],
    previous?: TerrainLayerArrays,
  ): TerrainLayerArrays {
    this.initialize();
    const { width, height, depth } = layerDimensions(
      selection,
      this.device.caps.backendKind === 'wgpu-webgl2',
    );
    const before =
      previous?.width === width && previous.height === height && previous.depth === depth
        ? previous
        : undefined;
    const mipLevelCount = numMipLevels({ width, height });
    const textures: Texture[] = [];
    const bindings: Binding[] = [];
    const sources = new Map<ImageVersion, ReturnType<ImagePages['retain']>>();
    let capture: ReturnType<ImagePages['texture']['capture']> | undefined;
    let life: ResidencyLifetime | undefined;
    let frameLease: ResidencyLease | undefined;
    const workLeases: ResidencyLease[] = [];
    try {
      for (const name of BAKE_NAMES) {
        const texture = this.device
          .createTexture({
            label: `terrain-layer-${name}`,
            size: { width, height, depthOrArrayLayers: depth },
            mipLevelCount,
            format: 'rgba16float',
            usage: 1 | 2 | 4 | (this.pipeline?.kind === 'compute' ? 8 : 16),
            textureBindingViewDimension: '2d-array',
          })
          .unwrap();
        textures.push(texture);
        bindings.push({
          textureView: this.device.createTextureView(texture, { dimension: '2d-array' }).unwrap(),
          sampler: this.sampler,
        });
      }
      const retain = (image: ImageVersion) => {
        let row = sources.get(image);
        if (row === undefined) {
          row = this.source.retain(image);
          sources.set(image, row);
        }
        return row.values;
      };
      const uniforms: Float32Array[] = [];
      for (const [i, layer] of selection.entries()) {
        const images = layer.input.images.map(retain);
        const heightImage = layer.height === undefined ? undefined : retain(layer.height);
        const old = before?.selection[i];
        if (
          old?.index === layer.index &&
          old.input === layer.input &&
          old.height === layer.height &&
          old.heightRange === layer.heightRange
        )
          continue;
        uniforms.push(layerUniform(layer, images, heightImage, width, height));
      }
      capture = this.source.texture.capture();
      life = new ResidencyLifetime(() => {
        for (const texture of textures) this.device.destroyTexture(texture);
        for (const source of sources.values()) source.release();
      });
      frameLease = life.retain(() => {});
      workLeases.push(life.retain(() => {}));
      if (before !== undefined) workLeases.push(before.life.retain(() => {}));
      const lease = frameLease;
      const result: TerrainLayerArrays = {
        selection,
        width,
        height,
        depth,
        mipLevelCount,
        textures,
        bindings,
        life,
        release: (completed) => {
          if (completed !== undefined) lease.track(completed);
          void lease.release(false);
        },
      };
      life.retire();
      this.work.push({
        output: result,
        ...(before === undefined ? {} : { before }),
        source: capture,
        uniforms,
        leases: workLeases,
      });
      return result;
    } catch (cause) {
      capture?.release();
      for (const lease of workLeases) void lease.release(false);
      void frameLease?.release(false);
      if (life === undefined) {
        for (const texture of textures) this.device.destroyTexture(texture);
        for (const source of sources.values()) source.release();
      } else life.retire();
      throw cause;
    }
  }
  encode(encoder: RhiCommandEncoder): { complete(submitted: boolean): void } {
    const work = this.work.slice();
    const buffers: Buffer[] = [];
    const layout = this.layout;
    const pipeline = this.pipeline;
    try {
      for (const item of work) {
        if (layout === undefined || pipeline === undefined)
          throw new Error('missing prepared Terrain bake pipeline');
        const levels = Array.from({ length: item.output.mipLevelCount }, (_, mipLevel) => ({
          mipLevel,
          width: Math.max(1, item.output.width >> mipLevel),
          height: Math.max(1, item.output.height >> mipLevel),
        }));
        if (item.before !== undefined)
          for (let channel = 0; channel < 4; channel++)
            for (const { mipLevel, width, height } of levels)
              encoder.copyTextureToTexture(
                { texture: item.before.textures[channel] as Texture, mipLevel },
                { texture: item.output.textures[channel] as Texture, mipLevel },
                { width, height, depthOrArrayLayers: item.output.depth },
              );
        const bakes = item.uniforms.flatMap((bytes) => {
          const uniform = this.device.createBuffer({ size: bytes.byteLength, usage: 72 }).unwrap();
          buffers.push(uniform);
          this.device.queue.writeBuffer(uniform, 0, bytes).unwrap();
          const plane = new Uint32Array(bytes.buffer)[48] as number;
          return levels.map((level) => ({ uniform, plane, level }));
        });
        for (const { uniform, plane, level } of bakes) {
          const destination = this.device.createBuffer({ size: 16, usage: 72 }).unwrap();
          buffers.push(destination);
          this.device.queue
            .writeBuffer(
              destination,
              0,
              Uint32Array.of(plane, level.width, level.height, level.mipLevel),
            )
            .unwrap();
          const group = this.device
            .createBindGroup({
              layout,
              entries: [
                bgBuf(0, uniform),
                bgView(1, item.source.textureView),
                bgSamp(2, item.source.sampler),
                bgBuf(7, destination),
                ...(pipeline.kind === 'compute'
                  ? item.output.textures.map((texture, i) =>
                      bgView(
                        i + 3,
                        this.device
                          .createTextureView(texture, {
                            dimension: '2d-array',
                            baseMipLevel: level.mipLevel,
                            mipLevelCount: 1,
                          })
                          .unwrap(),
                      ),
                    )
                  : []),
              ],
            })
            .unwrap();
          if (pipeline.kind === 'compute') {
            const pass = encoder.beginComputePass({ label: 'terrain-layer-bake' });
            pass.setPipeline(pipeline.value);
            pass.setBindGroup(0, group);
            pass.dispatchWorkgroups(Math.ceil(level.width / 8), Math.ceil(level.height / 8));
            pass.end();
          } else {
            const pass = encoder.beginRenderPass({
              label: 'terrain-layer-bake-raster',
              colorAttachments: item.output.textures.map((texture) => ({
                view: this.device
                  .createTextureView(texture, {
                    dimension: '2d',
                    baseArrayLayer: plane,
                    arrayLayerCount: 1,
                    baseMipLevel: level.mipLevel,
                    mipLevelCount: 1,
                  })
                  .unwrap(),
                loadOp: 'clear' as const,
                storeOp: 'store' as const,
                clearValue: { r: 0, g: 0, b: 0, a: 0 },
              })),
            });
            pass.setPipeline(pipeline.value);
            pass.setBindGroup(0, group);
            pass.draw(3);
            pass.end();
          }
        }
      }
    } catch (cause) {
      for (const buffer of buffers) this.device.destroyBuffer(buffer);
      throw cause;
    }
    return completeEncodedBuffers(this.device, buffers, (done) => {
      this.work.splice(0, work.length);
      for (const item of work) this.release(item, done);
    });
  }
  dispose(): void {
    for (const item of this.work) this.release(item);
    this.work.length = 0;
  }
  private release(work: BakeWork, done?: Promise<unknown>): void {
    work.source.release(done);
    for (const lease of work.leases) {
      if (done !== undefined) lease.track(done);
      void lease.release(false);
    }
  }
  private initialize(): void {
    if (this.pipeline !== undefined) return;
    const compute = this.device.caps.compute;
    if (
      !compute &&
      (!this.device.caps.rgba16floatRenderable ||
        this.device.caps.maxColorAttachments < 4 ||
        (this.device.limits.maxColorAttachmentBytesPerSample ?? 32) < 32)
    )
      throw RhiError.featureNotEnabled(
        'Terrain layer baking with four renderable RGBA16F attachments (32 bytes per sample)',
        'Use a device with floating-point color attachment support.',
      );
    const vis = compute ? STAGE_C : STAGE_F;
    const layout = this.device
      .createBindGroupLayout({
        entries: [
          bglBuf(0, vis, 'uniform'),
          bglTex(1, vis, 'float', '2d-array'),
          bglSamp(2, vis),
          bglBuf(7, vis, 'uniform'),
          ...(compute
            ? BAKE_NAMES.map((_, i) => bglStorageTex(i + 3, vis, 'rgba16float', '2d-array'))
            : []),
        ],
      })
      .unwrap();
    const pipelineLayout = this.device
      .createPipelineLayout({ bindGroupLayouts: [layout] })
      .unwrap();
    const module = this.shader
      .createShaderModule({
        code: compute ? TERRAIN_LAYER_BAKE_SHADER : TERRAIN_LAYER_BAKE_FRAGMENT_SHADER,
        label: compute ? 'terrain-layer-bake' : 'terrain-layer-bake-raster',
      })
      .unwrap();
    this.pipeline = compute
      ? {
          kind: 'compute',
          value: this.device
            .createComputePipeline({
              layout: pipelineLayout,
              compute: { module, entryPoint: 'bakeLayers' },
            })
            .unwrap(),
        }
      : {
          kind: 'raster',
          value: this.device
            .createRenderPipeline({
              label: 'terrain-layer-bake-raster',
              layout: pipelineLayout,
              vertex: { module, entryPoint: 'vs', buffers: [] },
              fragment: {
                module,
                entryPoint: 'fs',
                targets: BAKE_NAMES.map(() => ({ format: 'rgba16float' })),
              },
              primitive: { topology: 'triangle-list' },
            })
            .unwrap(),
        };
    this.layout = layout;
  }
}
