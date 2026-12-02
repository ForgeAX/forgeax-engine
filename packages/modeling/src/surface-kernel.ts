import { err, ok, type Result, type TextureAsset } from '@forgeax/engine-types';
import {
  createRustImageBufferFromFloat32,
  createRustPbrSurface,
  generateBrick,
  generateBrushed,
  generatePerlinFbm,
  generateWood,
  generateWorley,
  getModelingKernelWasm,
  liveRustImageCount,
  type PbrLayerOptions,
  type RustImageBuffer,
  type RustPbrSurface,
  type StandardPbrTextureSet,
  type SurfaceBlendModeName,
  type WebGpuDeviceLike,
  WebGpuSurfaceAccelerator,
  type WorleyModeName,
} from '@forgeax/modeling-kernel';
import { invalidArgument, ModelingError, modelingError } from './errors';
import {
  type BakedMeshMapSet,
  type BakeMeshMapsOptions,
  kernelBakeMeshMaps,
  kernelFbmAtImage,
  kernelProjectImage,
  kernelResizeImage,
} from './kernel-capabilities';
import type { EditMesh } from './mesh';
import { kernelErrorToModelingError, RustEditMeshStore, syncTsToRust } from './mesh-store-rust';
import type { Model } from './model';
import { decodeSrgb, packFloat32Texture, type TextureOptions } from './texture';

/** Finished RGBA8 level-0 bytes as a texture with the shared delivery mip filters. */
function packRgba8Texture(
  width: number,
  height: number,
  bytes: Uint8Array,
  srgb: boolean,
  content: 'color' | 'normal',
  mips: boolean | undefined,
): Result<TextureAsset, ModelingError> {
  const values = new Float32Array(bytes.length);
  if (srgb) {
    const decode = new Float32Array(256);
    for (let v = 0; v < 256; v++) decode[v] = decodeSrgb(v / 255);
    for (let i = 0; i < bytes.length; i += 4) {
      values[i] = decode[bytes[i] as number] as number;
      values[i + 1] = decode[bytes[i + 1] as number] as number;
      values[i + 2] = decode[bytes[i + 2] as number] as number;
      values[i + 3] = (bytes[i + 3] as number) / 255;
    }
  } else {
    for (let i = 0; i < bytes.length; i++) values[i] = (bytes[i] as number) / 255;
  }
  return packFloat32Texture(
    width,
    height,
    values,
    { ...(srgb ? { colorSpace: 'srgb' as const } : {}), ...(mips === undefined ? {} : { mips }) },
    content,
  );
}

export type {
  BakedMeshMapSet,
  BakeMeshMapsOptions,
  PbrLayerOptions,
  RustImageBuffer,
  RustPbrSurface,
  StandardPbrTextureSet,
  SurfaceBlendModeName,
  WebGpuDeviceLike,
  WorleyModeName,
};

export {
  generateBrick,
  generateBrushed,
  generatePerlinFbm,
  generateWood,
  generateWorley,
  WebGpuSurfaceAccelerator,
};

export interface BakeModelMapsOptions extends BakeMeshMapsOptions {
  /** Optional material slot name (resolved to its slot index on the model/mesh). */
  readonly materialSlotName?: string;
  /**
   * Material slots whose faces are rasterized, by name (default: every face). The whole
   * mesh occludes either way, so a part baked alone keeps its neighbours' contact shadows.
   */
  readonly slotNames?: readonly string[];
}

function scopedOptions(
  options: BakeModelMapsOptions,
  materialNames: readonly string[],
): Result<BakeMeshMapsOptions, ModelingError> {
  const unknown = (name: string) =>
    err(
      modelingError(
        'model-invalid-argument',
        `material slot "${name}" is one of the mesh's slots`,
        { slot: name, slots: [...materialNames] },
      ),
    );
  let materialSlot = options.materialSlot ?? 0;
  if (options.materialSlotName !== undefined) {
    materialSlot = materialNames.indexOf(options.materialSlotName);
    if (materialSlot < 0) return unknown(options.materialSlotName);
  }
  if (options.slotNames === undefined) return ok({ ...options, materialSlot });
  const slots: number[] = [];
  for (const name of options.slotNames) {
    const index = materialNames.indexOf(name);
    if (index < 0) return unknown(name);
    slots.push(index);
  }
  return ok({ ...options, materialSlot, slots });
}

/**
 * Bake mesh-driven maps (`ao`, `curvature`, tangent-space `normal`, `materialMask`)
 * directly from a `Model` or `EditMesh` using the Rust WASM UV-space BVH baker.
 *
 * When given a `Model` already backed by Rust authority, baking reads the live WASM
 * `EditMesh` directly with zero geometry transfer.
 */
export function bakeModelMaps(
  source: Model | EditMesh,
  options: BakeModelMapsOptions,
): Result<BakedMeshMapSet, ModelingError> {
  if ('store' in source) {
    if (source.poisoned !== undefined) {
      return err(source.poisoned);
    }
    const store = source.store;
    if (store instanceof RustEditMeshStore) {
      const scoped = scopedOptions(options, store.materialNames);
      if (!scoped.ok) return scoped;
      return kernelBakeMeshMaps(store.rustMesh, scoped.value);
    }
    return bakeEditMeshMaps(source.editMesh, options);
  }
  return bakeEditMeshMaps(source, options);
}

function bakeEditMeshMaps(
  mesh: EditMesh,
  options: BakeModelMapsOptions,
): Result<BakedMeshMapSet, ModelingError> {
  const scoped = scopedOptions(options, mesh.materialNames);
  if (!scoped.ok) return scoped;
  const synced = syncTsToRust(mesh);
  if (!synced.ok) return synced;
  const rustStore = synced.value;
  try {
    return kernelBakeMeshMaps(rustStore.rustMesh, scoped.value);
  } finally {
    rustStore.dispose();
  }
}

export interface PbrTextureAssets {
  readonly width: number;
  readonly height: number;
  readonly baseColor: TextureAsset;
  readonly normal: TextureAsset;
  readonly orm: TextureAsset;
  readonly emissive?: TextureAsset;
}

/**
 * Convert a retained Rust `f32` image buffer (1, 3, or 4 channels) into a standard
 * `TextureAsset` with full `mipChain` filtering (`packFloat32Texture`).
 * When `content === 'normal'`, signed `[-1, 1]` tangent-space XYZ values are encoded to `[0, 1]`.
 */
export function rustImageToTextureAsset(
  image: RustImageBuffer,
  options: TextureOptions & { readonly content?: 'color' | 'normal' | 'id' } = {},
): Result<TextureAsset, ModelingError> {
  const view = image.dataView();
  if (!view.ok) return err(kernelErrorToModelingError(view.error));
  const { width, height, channels } = image;
  const texels = width * height;
  const rgba = new Float32Array(texels * 4);
  const src = view.value;
  const content = options.content ?? 'color';
  const signedNormal = content === 'normal';
  for (let i = 0; i < texels; i++) {
    const o = i * 4;
    if (channels === 1) {
      const v = src[i] ?? 0;
      rgba[o] = v;
      rgba[o + 1] = v;
      rgba[o + 2] = v;
      rgba[o + 3] = 1;
    } else if (channels === 3) {
      const s = i * 3;
      const x = src[s] ?? 0;
      const y = src[s + 1] ?? 0;
      const z = src[s + 2] ?? 0;
      rgba[o] = signedNormal ? x * 0.5 + 0.5 : x;
      rgba[o + 1] = signedNormal ? y * 0.5 + 0.5 : y;
      rgba[o + 2] = signedNormal ? z * 0.5 + 0.5 : z;
      rgba[o + 3] = 1;
    } else {
      const s = i * channels;
      const x = src[s] ?? 0;
      const y = src[s + 1] ?? 0;
      const z = src[s + 2] ?? 0;
      rgba[o] = signedNormal ? x * 0.5 + 0.5 : x;
      rgba[o + 1] = signedNormal ? y * 0.5 + 0.5 : y;
      rgba[o + 2] = signedNormal ? z * 0.5 + 0.5 : z;
      rgba[o + 3] = src[s + 3] ?? 1;
    }
  }
  return packFloat32Texture(width, height, rgba, options, content);
}

/**
 * Upload level 0 of an uncompressed 2D `TextureAsset` (`rgba8unorm`, `rgba8unorm-srgb`, or `r16unorm`)
 * into a Rust WASM `f32` `RustImageBuffer` for `PbrSurfaceStack` composition or filtering.
 */
export function textureAssetToRustImage(
  texture: TextureAsset,
  options: { readonly channels?: 1 | 3 | 4; readonly signedNormal?: boolean } = {},
): Result<RustImageBuffer, ModelingError> {
  if (texture.shape.viewDimension !== '2d' || texture.encoding !== undefined) {
    return invalidArgument('textureAssetToRustImage requires an unencoded 2d TextureAsset');
  }
  const { width, height } = texture.shape.extent;
  const texels = width * height;
  const channels = options.channels ?? (texture.format === 'r16unorm' ? 1 : 4);
  const signedNormal = options.signedNormal === true;
  const srgb = texture.colorSpace === 'srgb';
  const out = new Float32Array(texels * channels);

  if (texture.format === 'r16unorm') {
    const view = new Uint16Array(texture.data.buffer, texture.data.byteOffset, texels);
    for (let i = 0; i < texels; i++) {
      const v = (view[i] ?? 0) / 65535;
      if (channels === 1) {
        out[i] = v;
      } else {
        out[i * channels] = v;
        out[i * channels + 1] = v;
        out[i * channels + 2] = v;
        if (channels === 4) out[i * 4 + 3] = 1;
      }
    }
  } else {
    const src = texture.data;
    for (let i = 0; i < texels; i++) {
      const r0 = (src[i * 4] ?? 0) / 255;
      const g0 = (src[i * 4 + 1] ?? 0) / 255;
      const b0 = (src[i * 4 + 2] ?? 0) / 255;
      const a0 = (src[i * 4 + 3] ?? 255) / 255;
      const r = signedNormal ? r0 * 2 - 1 : srgb ? decodeSrgb(r0) : r0;
      const g = signedNormal ? g0 * 2 - 1 : srgb ? decodeSrgb(g0) : g0;
      const b = signedNormal ? b0 * 2 - 1 : srgb ? decodeSrgb(b0) : b0;
      if (channels === 1) {
        out[i] = r;
      } else if (channels === 3) {
        out[i * 3] = r;
        out[i * 3 + 1] = g;
        out[i * 3 + 2] = b;
      } else {
        out[i * 4] = r;
        out[i * 4 + 1] = g;
        out[i * 4 + 2] = b;
        out[i * 4 + 3] = a0;
      }
    }
  }

  const created = createRustImageBufferFromFloat32(width, height, channels, out);
  return created.ok ? ok(created.value) : err(kernelErrorToModelingError(created.error));
}

function rgba8BytesToLinearFloat32(
  bytes: Uint8Array,
  texels: number,
  decodeSrgbBytes: boolean,
): Float32Array {
  const out = new Float32Array(texels * 4);
  for (let i = 0; i < texels; i++) {
    const o = i * 4;
    const r = (bytes[o] ?? 0) / 255;
    const g = (bytes[o + 1] ?? 0) / 255;
    const b = (bytes[o + 2] ?? 0) / 255;
    const a = (bytes[o + 3] ?? 255) / 255;
    out[o] = decodeSrgbBytes ? decodeSrgb(r) : r;
    out[o + 1] = decodeSrgbBytes ? decodeSrgb(g) : g;
    out[o + 2] = decodeSrgbBytes ? decodeSrgb(b) : b;
    out[o + 3] = a;
  }
  return out;
}

/**
 * Create a Rust WASM f32 PBR layer stack that compiles down to standard 8-bit game PBR textures
 * (`baseColor` sRGB, `normal` linear, `orm` linear R=AO/G=Roughness/B=Metallic, optional `emissive` sRGB).
 */
export function createModelPbrSurface(
  width: number,
  height: number,
): Result<RustPbrSurface, ModelingError> {
  const res = createRustPbrSurface(width, height);
  return res.ok ? ok(res.value) : err(kernelErrorToModelingError(res.error));
}

/**
 * Export a `RustPbrSurface` stack directly into `TextureAsset`s packed with canonical `mipChain`
 * filtering (`srgb` albedo/emissive, unit-renormalized `normal`, linear `orm`).
 */
export function exportPbrTextureAssets(
  surface: RustPbrSurface,
  options: {
    readonly heightNormalStrength?: number;
    readonly mips?: boolean;
    readonly dispose?: boolean;
  } = {},
): Result<PbrTextureAssets, ModelingError> {
  const raw = surface.exportStandardPbr({
    ...(options.heightNormalStrength === undefined
      ? {}
      : { heightNormalStrength: options.heightNormalStrength }),
    ...(options.dispose === undefined ? {} : { dispose: options.dispose }),
  });
  if (!raw.ok) return err(kernelErrorToModelingError(raw.error));
  const { width, height, baseColor, normal, orm, emissive } = raw.value;
  const texels = width * height;
  const mips = options.mips !== false;

  const bcTex = packFloat32Texture(
    width,
    height,
    rgba8BytesToLinearFloat32(baseColor, texels, true),
    { colorSpace: 'srgb', mips },
    'color',
  );
  if (!bcTex.ok) return bcTex;

  const nTex = packFloat32Texture(
    width,
    height,
    rgba8BytesToLinearFloat32(normal, texels, false),
    { colorSpace: 'linear', mips },
    'normal',
  );
  if (!nTex.ok) return nTex;

  const ormTex = packFloat32Texture(
    width,
    height,
    rgba8BytesToLinearFloat32(orm, texels, false),
    { colorSpace: 'linear', mips },
    'color',
  );
  if (!ormTex.ok) return ormTex;

  let emTex: TextureAsset | undefined;
  if (emissive !== undefined) {
    const packedEm = packFloat32Texture(
      width,
      height,
      rgba8BytesToLinearFloat32(emissive, texels, true),
      { colorSpace: 'srgb', mips },
      'color',
    );
    if (!packedEm.ok) return packedEm;
    emTex = packedEm.value;
  }

  return ok({
    width,
    height,
    baseColor: bcTex.value,
    normal: nTex.value,
    orm: ormTex.value,
    ...(emTex === undefined ? {} : { emissive: emTex }),
  });
}

/** The failure of one step inside `composeSurface`; it never leaves that function. */
class SurfaceFailure {
  readonly error: ModelingError;
  constructor(error: ModelingError) {
    this.error = error;
  }
}

type KernelOutcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

/** Where a step of a composition runs: its operation, and the stack layer or slot it serves. */
interface SurfaceStep {
  readonly operation: string;
  readonly layer?: number;
  readonly slot?: string;
}

interface Shape {
  readonly width: number;
  readonly height: number;
  readonly channels: number;
}

/** How an image is made: its operation, the images it reads and the kernel call over their buffers. */
interface Recipe {
  readonly operation: string;
  readonly slot?: string;
  readonly inputs: readonly SurfaceImage[];
  readonly run: (inputs: readonly RustImageBuffer[]) => KernelOutcome<RustImageBuffer>;
}

const square = (size: number, channels: number): Shape => ({ width: size, height: size, channels });
const megabytes = (shape: Shape) => (shape.width * shape.height * shape.channels * 4) / 1_048_576;

/**
 * Image megabytes one composition holds at once, checked before the kernel allocates: the
 * kernel's 4 GB address space less room for meshes and operation scratch (a blur holds two
 * more copies of its image, an export the four RGBA8 maps).
 */
const SURFACE_IMAGE_BUDGET_MB = 3072;

const BUDGET_HINT =
  'compose each atlas in its own composeSurface call, read fewer images after they are made, or reduce the map size; a 2048 map is 16 MB per channel';

/** The order a set of finished reads computes and releases images in. */
interface Walk {
  /** Whether `image` is computed and held. */
  readonly holds: (image: SurfaceImage) => boolean;
  readonly make: (image: SurfaceImage, step: SurfaceStep) => void;
  readonly drop: (image: SurfaceImage) => void;
  readonly use: (index: number) => void;
}

/**
 * The resources of one `composeSurface` call. Baked maps live until the call returns. Every other
 * image is a recipe, computed when a finished asset needs it (`textures()`, `values()`) and
 * released after its last reader in that evaluation, so the images alive at once are the width
 * of the recipe graph, not every image the body named.
 */
class Composition {
  private readonly owned: { dispose(): void }[] = [];
  private bakedMegabytes = 0;
  private step: SurfaceStep = { operation: 'composeSurface' };

  own<T extends { dispose(): void }>(resource: T, megabytesHeld = 0): T {
    this.owned.push(resource);
    this.bakedMegabytes += megabytesHeld;
    return resource;
  }

  /** The value of a kernel result, or the composition's failure at the current step. */
  take<T>(result: KernelOutcome<T>, step?: SurfaceStep): T {
    if (result.ok) return result.value;
    const error =
      result.error instanceof ModelingError
        ? result.error
        : kernelErrorToModelingError(
            result.error as Parameters<typeof kernelErrorToModelingError>[0],
          );
    throw new SurfaceFailure(this.located(error, step ?? this.step));
  }

  fail(step: SurfaceStep, expected: string, detail: Record<string, unknown>): never {
    throw new SurfaceFailure(
      modelingError('model-invalid-argument', expected, { ...detail, ...step }),
    );
  }

  /** `error` with the step it failed in and, for a budget failure, the images alive. */
  private located(error: ModelingError, step: SurfaceStep): ModelingError {
    const budget = error.code === 'model-work-budget';
    return new ModelingError({
      code: error.code,
      expected: error.expected,
      detail: { ...error.detail, ...step, ...(budget ? { liveImages: liveRustImageCount() } : {}) },
      hint: budget ? BUDGET_HINT : error.hint,
    });
  }

  /** The current step, for a kernel trap that carries no structured error. */
  get current(): SurfaceStep {
    return this.step;
  }

  setStep(step: SurfaceStep): void {
    this.step = step;
  }

  private walk(
    roots: readonly (readonly (SurfaceImage | undefined)[])[],
    layered: boolean,
    walk: Walk,
  ) {
    // Explicit stacks, not recursion: a recipe chain may be thousands of steps deep.
    const readers = new Map<SurfaceImage, number>();
    const counting = roots.flat().filter((image) => image !== undefined);
    for (let image = counting.pop(); image !== undefined; image = counting.pop()) {
      const seen = readers.has(image);
      readers.set(image, (readers.get(image) ?? 0) + 1);
      if (!seen) for (const input of image._recipe?.inputs ?? []) counting.push(input);
    }
    const release = (image: SurfaceImage) => {
      const left = (readers.get(image) as number) - 1;
      readers.set(image, left);
      if (left === 0 && image._recipe !== undefined && walk.holds(image)) walk.drop(image);
    };
    let at = 0;
    const expanded = new Set<SurfaceImage>();
    const compute = (root: SurfaceImage) => {
      const pending = [root];
      while (pending.length > 0) {
        const image = pending[pending.length - 1] as SurfaceImage;
        const recipe = image._recipe;
        if (recipe === undefined || walk.holds(image)) {
          pending.pop();
        } else if (!expanded.has(image)) {
          expanded.add(image);
          for (let i = recipe.inputs.length - 1; i >= 0; i--) {
            pending.push(recipe.inputs[i] as SurfaceImage);
          }
        } else {
          pending.pop();
          expanded.delete(image);
          walk.make(image, {
            operation: recipe.operation,
            ...(layered ? { layer: at } : {}),
            ...(recipe.slot === undefined ? {} : { slot: recipe.slot }),
          });
          for (const input of recipe.inputs) release(input);
        }
      }
    };
    roots.forEach((group, index) => {
      at = index;
      for (const image of group) if (image !== undefined) compute(image);
      walk.use(index);
      for (const image of group) if (image !== undefined) release(image);
    });
  }

  /**
   * Compute each group of `roots` in order for one `use` of its buffers, computing each recipe
   * once and releasing it after its last reader. The walk is first played without the kernel:
   * when the images alive at once, with the baked maps and `extraMegabytes`, exceed
   * `SURFACE_IMAGE_BUDGET_MB`, it fails at that step before anything is allocated.
   */
  evaluate<R>(
    roots: readonly (readonly (SurfaceImage | undefined)[])[],
    options: { readonly layered: boolean; readonly extraMegabytes: number },
    use: (index: number, buffers: readonly (RustImageBuffer | undefined)[]) => void,
    finish: () => R,
  ): R {
    const planned = new Set<SurfaceImage>();
    let live = this.bakedMegabytes + options.extraMegabytes;
    this.walk(roots, options.layered, {
      holds: (image) => planned.has(image),
      make: (image, step) => {
        planned.add(image);
        live += megabytes(image);
        if (live <= SURFACE_IMAGE_BUDGET_MB) return;
        throw new SurfaceFailure(
          modelingError(
            'model-work-budget',
            `the images one composition holds at once fit in ${SURFACE_IMAGE_BUDGET_MB} MB of kernel memory`,
            {
              ...step,
              liveImages: planned.size,
              liveMegabytes: Math.ceil(live),
              bakedMegabytes: Math.round(this.bakedMegabytes),
              budgetMegabytes: SURFACE_IMAGE_BUDGET_MB,
            },
            BUDGET_HINT,
          ),
        );
      },
      drop: (image) => {
        planned.delete(image);
        live -= megabytes(image);
      },
      use: () => {},
    });
    const made = new Map<SurfaceImage, RustImageBuffer>();
    const buffer = (image: SurfaceImage) =>
      image._recipe === undefined ? image._source : made.get(image);
    try {
      this.walk(roots, options.layered, {
        holds: (image) => made.has(image),
        make: (image, step) => {
          const recipe = image._recipe as Recipe;
          this.step = step;
          const inputs = recipe.inputs.map((input) => buffer(input) as RustImageBuffer);
          made.set(image, this.take(recipe.run(inputs)));
        },
        drop: (image) => {
          made.get(image)?.dispose();
          made.delete(image);
        },
        use: (index) =>
          use(
            index,
            (roots[index] as readonly (SurfaceImage | undefined)[]).map((image) =>
              image === undefined ? undefined : buffer(image),
            ),
          ),
      });
      return finish();
    } finally {
      for (const held of made.values()) held.dispose();
    }
  }

  release(): void {
    for (const resource of this.owned.reverse()) resource.dispose();
    this.owned.length = 0;
    this.bakedMegabytes = 0;
  }
}

/**
 * One float image of a surface composition: a mask, a baked map or a generated pattern.
 * Every method returns a new image owned by the same `composeSurface` call. Images are recipes:
 * the kernel computes one when a finished asset reads it and releases it after its last reader.
 */
export class SurfaceImage implements Shape {
  private readonly composition: Composition;
  readonly width: number;
  readonly height: number;
  readonly channels: number;
  /** @internal A baked map, alive until the composition returns. */
  readonly _source: RustImageBuffer | undefined;
  /** @internal How a derived image is computed. */
  readonly _recipe: Recipe | undefined;

  /** @internal */
  constructor(composition: Composition, shape: Shape, made: RustImageBuffer | Recipe) {
    this.composition = composition;
    this.width = shape.width;
    this.height = shape.height;
    this.channels = shape.channels;
    const baked = 'dispose' in made;
    this._source = baked ? made : undefined;
    this._recipe = baked ? undefined : made;
  }

  private derive(
    operation: string,
    inputs: readonly SurfaceImage[],
    run: Recipe['run'],
    shape: Shape = this,
  ): SurfaceImage {
    return new SurfaceImage(this.composition, shape, { operation, inputs: [this, ...inputs], run });
  }

  private requireChannels(operation: string, channels: number): void {
    if (this.channels !== channels) {
      this.composition.fail({ operation }, `${operation} reads a ${channels}-channel map`, {
        channels: this.channels,
      });
    }
  }

  private requireSize(operation: string, other: SurfaceImage): void {
    if (other.width !== this.width || other.height !== this.height) {
      this.composition.fail({ operation }, `${operation} reads images of one size`, {
        size: [this.width, this.height],
        other: [other.width, other.height],
      });
    }
  }

  /** Remap `[from, to]` to `[0, 1]` (clamped); `from > to` maps the high end to 0. */
  range(from: number, to: number, gamma = 1): SurfaceImage {
    return this.derive('range', [], ([image]) =>
      from <= to
        ? (image as RustImageBuffer).levels(from, to, gamma, 0, 1)
        : (image as RustImageBuffer).levels(to, from, gamma, 1, 0),
    );
  }
  /** Map `[inMin, inMax]` linearly onto `[outMin, outMax]`, clamped at both ends. */
  remap(inMin: number, inMax: number, outMin: number, outMax: number): SurfaceImage {
    return this.derive('remap', [], ([image]) =>
      (image as RustImageBuffer).levels(inMin, inMax, 1, outMin, outMax),
    );
  }
  invert(): SurfaceImage {
    return this.derive('invert', [], ([image]) => (image as RustImageBuffer).invert());
  }
  /** Bilinear resample to `size` texels square. */
  resize(size: number): SurfaceImage {
    return this.derive(
      'resize',
      [],
      ([image]) => kernelResizeImage(image as RustImageBuffer, size, size),
      {
        width: size,
        height: size,
        channels: this.channels,
      },
    );
  }
  /** Tileable Gaussian blur, radius in texels. */
  blur(radius: number): SurfaceImage {
    return this.derive('blur', [], ([image]) => (image as RustImageBuffer).blur(radius));
  }
  /** Blend `top` over this image. */
  blend(
    top: SurfaceImage,
    mode: SurfaceBlendModeName = 'normal',
    options: { readonly opacity?: number; readonly mask?: SurfaceImage } = {},
  ): SurfaceImage {
    const operation = `blend ${mode}`;
    this.requireSize(operation, top);
    if (options.mask !== undefined) this.requireSize(operation, options.mask);
    const inputs = options.mask === undefined ? [top] : [top, options.mask];
    return this.derive(operation, inputs, ([base, over, mask]) =>
      (base as RustImageBuffer).blend(over as RustImageBuffer, {
        mode,
        ...(options.opacity === undefined ? {} : { opacity: options.opacity }),
        ...(mask === undefined ? {} : { mask }),
      }),
    );
  }
  times(other: SurfaceImage): SurfaceImage {
    return this.blend(other, 'multiply');
  }
  plus(other: SurfaceImage): SurfaceImage {
    return this.blend(other, 'add');
  }
  max(other: SurfaceImage): SurfaceImage {
    return this.blend(other, 'max');
  }
  min(other: SurfaceImage): SurfaceImage {
    return this.blend(other, 'min');
  }
  /**
   * Fractal noise in `[0, 1]` at the object-space point each texel of this position map
   * holds, so it is continuous across UV seams. `frequency` is cycles per mesh unit; a
   * triple stretches the pattern along its low-frequency axis (runs, streaks).
   */
  fbm(options: {
    readonly frequency: number | readonly [number, number, number];
    readonly offset?: readonly [number, number, number];
    readonly octaves?: number;
    readonly persistence?: number;
    readonly seed?: number;
  }): SurfaceImage {
    this.requireChannels('fbm', 3);
    return this.derive(
      'fbm',
      [],
      ([image]) => kernelFbmAtImage(image as RustImageBuffer, options),
      {
        width: this.width,
        height: this.height,
        channels: 1,
      },
    );
  }
  /**
   * This 3-channel map along `axis`, plus `bias`: how far a normal map faces a direction, or
   * a position map's coordinate along it. Unclamped; follow with `range`.
   */
  along(axis: readonly [number, number, number], bias = 0): SurfaceImage {
    this.requireChannels('along', 3);
    return this.derive(
      'along',
      [],
      ([image]) => kernelProjectImage(image as RustImageBuffer, axis, bias),
      {
        width: this.width,
        height: this.height,
        channels: 1,
      },
    );
  }
  /** A copy of the float values, row-major, `channels` per texel. */
  values(): Float32Array {
    let copy: Float32Array | undefined;
    return this.composition.evaluate(
      [[this]],
      { layered: false, extraMegabytes: 0 },
      (_, [buffer]) => {
        copy = this.composition
          .take((buffer as RustImageBuffer).dataView(), {
            operation: 'values',
          })
          .slice();
      },
      () => copy as Float32Array,
    );
  }
}

export interface SurfaceBakeOptions {
  /** Square map size in texels. */
  readonly size: number;
  /** Material slots to rasterize (default: every face laid out in the unit square). */
  readonly slots?: readonly string[];
  /**
   * Ambient occlusion rays per texel, reach in mesh units and surface offset. Occlusion is
   * low-frequency and the costliest map: `size` bakes it smaller and resamples it to the map size.
   */
  readonly ao?: {
    readonly size?: number;
    readonly samples?: number;
    readonly distance?: number;
    readonly bias?: number;
  };
  readonly curvatureGain?: number;
  /** Distance from an edge, in mesh units, over which its curvature fades (default 0.02). */
  readonly curvatureWidth?: number;
  /** Edges sharper than this many degrees stay hard in the baked normals (default 60). */
  readonly smoothAngle?: number;
  /** Gutter dilation in texels (default 8). */
  readonly padding?: number;
}

/** The mesh-driven maps of one atlas, each `size` square. */
export interface BakedSurface {
  readonly size: number;
  readonly coveredTexels: number;
  /** 1 open, 0 occluded. */
  readonly ao: SurfaceImage;
  /** 0.5 flat, above convex, below concave. */
  readonly curvature: SurfaceImage;
  /** Tangent-space smooth normal (3 channels). */
  readonly normal: SurfaceImage;
  /** Object-space position (3 channels). */
  readonly position: SurfaceImage;
  /** Object-space smooth normal (3 channels). */
  readonly worldNormal: SurfaceImage;
}

export interface SurfaceLayer {
  /** Linear RGB. */
  readonly color: readonly [number, number, number];
  readonly roughness: number;
  readonly metallic?: number;
  /** Relief of this layer in `[0, 1]` (0.5 is the neutral level); becomes normal detail. */
  readonly height?: number;
  readonly emissive?: readonly [number, number, number];
  /** Where the layer covers what is below (default: everywhere). */
  readonly mask?: SurfaceImage;
  /** Multiplies `height` per texel. */
  readonly heightMap?: SurfaceImage;
  /** Multiplies `roughness` per texel. */
  readonly roughnessMap?: SurfaceImage;
  readonly opacity?: number;
}

export interface SurfaceTextures {
  readonly baseColor: TextureAsset;
  readonly normal: TextureAsset;
  /** R occlusion, G roughness, B metallic. */
  readonly orm: TextureAsset;
  readonly emissive?: TextureAsset;
}

type StackStep =
  | { readonly kind: 'layer'; readonly layer: SurfaceLayer }
  | { readonly kind: 'occlusion'; readonly ao: SurfaceImage; readonly strength: number }
  | { readonly kind: 'baseNormal'; readonly normal: SurfaceImage };

/** A stack of material layers that exports the standard texture set. */
export class SurfaceStack {
  private readonly composition: Composition;
  private readonly size: number;
  private readonly steps: StackStep[] = [];

  /** @internal */
  constructor(composition: Composition, size: number) {
    this.composition = composition;
    this.size = size;
  }

  private requireSize(operation: string, image: SurfaceImage | undefined): void {
    if (image === undefined || (image.width === this.size && image.height === this.size)) return;
    this.composition.fail(
      { operation, layer: this.steps.length },
      `${operation} reads images of the stack size`,
      { size: this.size, image: [image.width, image.height] },
    );
  }

  layer(layer: SurfaceLayer): this {
    this.requireSize('layer', layer.mask);
    this.requireSize('layer', layer.heightMap);
    this.requireSize('layer', layer.roughnessMap);
    this.steps.push({ kind: 'layer', layer });
    return this;
  }
  /** Multiply a baked occlusion map into the occlusion channel. */
  occlusion(ao: SurfaceImage, strength = 1): this {
    this.requireSize('occlusion', ao);
    this.steps.push({ kind: 'occlusion', ao, strength });
    return this;
  }
  /** The baked tangent-space normal the layers' relief is added to. */
  baseNormal(normal: SurfaceImage): this {
    this.requireSize('baseNormal', normal);
    this.steps.push({ kind: 'baseNormal', normal });
    return this;
  }
  /**
   * Export the standard texture set with delivery mips. The layers' images are computed here,
   * in layer order, each released after the last layer that reads it.
   */
  textures(options: { readonly relief?: number; readonly mips?: boolean } = {}): SurfaceTextures {
    const c = this.composition;
    let made: RustPbrSurface | undefined;
    const surface = () => {
      made ??= c.take(createRustPbrSurface(this.size, this.size), { operation: 'stack' });
      return made;
    };
    const reads = this.steps.map((step) =>
      step.kind === 'layer'
        ? [step.layer.mask, step.layer.heightMap, step.layer.roughnessMap]
        : [step.kind === 'occlusion' ? step.ao : step.normal],
    );
    try {
      const set = c.evaluate(
        reads,
        { layered: true, extraMegabytes: megabytes(square(this.size, 12)) },
        (index, [first, heightMap, roughnessMap]) => {
          const step = this.steps[index] as StackStep;
          const at: SurfaceStep = { operation: step.kind, layer: index };
          c.setStep(at);
          if (step.kind === 'occlusion') {
            c.take(surface().applyAo(first as RustImageBuffer, step.strength), at);
          } else if (step.kind === 'baseNormal') {
            c.take(surface().applyBaseNormal(first as RustImageBuffer), at);
          } else {
            const layer = step.layer;
            c.take(
              surface().addLayer({
                baseColor: layer.color,
                roughness: layer.roughness,
                metallic: layer.metallic ?? 0,
                ...(layer.height === undefined ? {} : { height: layer.height }),
                ...(layer.emissive === undefined ? {} : { emissive: layer.emissive }),
                ...(first === undefined ? {} : { mask: first }),
                ...(heightMap === undefined ? {} : { heightMap }),
                ...(roughnessMap === undefined ? {} : { roughnessMap }),
                ...(layer.opacity === undefined ? {} : { opacity: layer.opacity }),
              }),
              at,
            );
          }
        },
        () => {
          const at: SurfaceStep = { operation: 'textures' };
          c.setStep(at);
          return c.take(
            surface().exportStandardPbr({ heightNormalStrength: options.relief ?? 2 }),
            at,
          );
        },
      );
      const pack = (bytes: Uint8Array, srgb: boolean, content: 'color' | 'normal') =>
        c.take(packRgba8Texture(set.width, set.height, bytes, srgb, content, options.mips), {
          operation: 'textures',
        });
      return {
        baseColor: pack(set.baseColor, true, 'color'),
        normal: pack(set.normal, false, 'normal'),
        orm: pack(set.orm, false, 'color'),
        ...(set.emissive === undefined ? {} : { emissive: pack(set.emissive, true, 'color') }),
      };
    } finally {
      made?.dispose();
    }
  }
}

/** The operations available inside `composeSurface`. */
export interface SurfaceSession {
  /** Bake the mesh-driven maps of the faces laid out in the unit square of `uv0`. */
  bake(source: Model | EditMesh, options: SurfaceBakeOptions): BakedSurface;
  /** 1 on the faces of one material slot, 0 elsewhere (same layout rules as `bake`). */
  slotMask(
    source: Model | EditMesh,
    options: { readonly size: number; readonly slot: string; readonly padding?: number },
  ): SurfaceImage;
  /** A new layer stack, `size` texels square. */
  stack(size: number): SurfaceStack;
  /** Tileable fractal noise in UV space (for tiling materials; atlases use `position.fbm`). */
  fbm(options: Parameters<typeof generatePerlinFbm>[0]): SurfaceImage;
  worley(options: Parameters<typeof generateWorley>[0]): SurfaceImage;
  brushed(options: Parameters<typeof generateBrushed>[0]): SurfaceImage;
}

/**
 * Compose textures from baked maps, masks and material layers.
 *
 * Inside `body` every step returns its value directly; the first step that fails ends the
 * composition and becomes this function's error, with the step (`operation`, and the stack
 * `layer` or material `slot`) in its detail. Bakes run where they are called; every other
 * image is computed when a finished asset reads it (`stack.textures()`, `image.values()`) and
 * released after its last reader. Everything is released when the call returns, so `body`
 * returns finished assets, never images. Calls nest: compose each atlas in its own call.
 */
export function composeSurface<T>(body: (surface: SurfaceSession) => T): Result<T, ModelingError> {
  if (getModelingKernelWasm() === undefined) {
    return err(
      modelingError(
        'model-capability-unavailable',
        'the modeling kernel payload is initialized before composing a surface',
        { capability: 'modeling-kernel-wasm' },
        'a cooked MeshJob initializes it; elsewhere call initModelingKernel() from @forgeax/engine/modeling/tools first',
      ),
    );
  }
  const c = new Composition();
  const generated = (
    operation: string,
    shape: Shape,
    run: () => KernelOutcome<RustImageBuffer>,
    slot?: string,
  ): SurfaceImage =>
    new SurfaceImage(c, shape, {
      operation,
      inputs: [],
      run,
      ...(slot === undefined ? {} : { slot }),
    });
  const session: SurfaceSession = {
    bake(source, options) {
      const coarse =
        options.ao?.size !== undefined && options.ao.size < options.size
          ? options.ao.size
          : undefined;
      const scope = {
        ...(options.slots === undefined ? {} : { slotNames: options.slots }),
        ...(options.padding === undefined ? {} : { gutterPadding: options.padding }),
        ...(options.smoothAngle === undefined ? {} : { smoothAngle: options.smoothAngle }),
      };
      const occlusion = {
        ...(options.ao?.samples === undefined ? {} : { aoSamples: options.ao.samples }),
        ...(options.ao?.distance === undefined ? {} : { aoMaxDistance: options.ao.distance }),
        ...(options.ao?.bias === undefined ? {} : { aoBias: options.ao.bias }),
      };
      const step: SurfaceStep =
        options.slots === undefined
          ? { operation: 'bake' }
          : { operation: 'bake', slot: options.slots.join(', ') };
      c.setStep(step);
      const size = options.size;
      const baked = c.own(
        c.take(
          bakeModelMaps(source, {
            width: size,
            height: size,
            ao: coarse === undefined,
            curvature: true,
            normal: true,
            position: true,
            worldNormal: true,
            ...scope,
            ...occlusion,
            ...(options.curvatureGain === undefined
              ? {}
              : { curvatureGain: options.curvatureGain }),
            ...(options.curvatureWidth === undefined
              ? {}
              : { curvatureWidth: options.curvatureWidth }),
          }),
          step,
        ),
        megabytes(square(size, coarse === undefined ? 11 : 10)),
      );
      const map = (buffer: RustImageBuffer | undefined, channels: number) =>
        new SurfaceImage(c, square(size, channels), buffer as RustImageBuffer);
      let ao: SurfaceImage;
      if (coarse === undefined) {
        ao = map(baked.ao, 1);
      } else {
        const low = c.own(
          c.take(
            bakeModelMaps(source, {
              width: coarse,
              height: coarse,
              ao: true,
              curvature: false,
              ...scope,
              ...occlusion,
            }),
            step,
          ),
          megabytes(square(coarse, 1)),
        );
        ao = new SurfaceImage(c, square(coarse, 1), low.ao as RustImageBuffer).resize(size);
      }
      return {
        size,
        coveredTexels: baked.coveredTexels,
        ao,
        curvature: map(baked.curvature, 1),
        normal: map(baked.normal, 3),
        position: map(baked.position, 3),
        worldNormal: map(baked.worldNormal, 3),
      };
    },
    slotMask(source, options) {
      const run = (): KernelOutcome<RustImageBuffer> => {
        const baked = bakeModelMaps(source, {
          width: options.size,
          height: options.size,
          ao: false,
          curvature: false,
          materialMask: true,
          materialSlotName: options.slot,
          slotNames: [options.slot],
          ...(options.padding === undefined ? {} : { gutterPadding: options.padding }),
        });
        return baked.ok ? { ok: true, value: baked.value.materialMask as RustImageBuffer } : baked;
      };
      return generated('slotMask', square(options.size, 1), run, options.slot);
    },
    stack: (size) => new SurfaceStack(c, size),
    fbm: (options) =>
      generated('fbm', { width: options.width, height: options.height, channels: 1 }, () =>
        generatePerlinFbm(options),
      ),
    worley: (options) =>
      generated('worley', { width: options.width, height: options.height, channels: 1 }, () =>
        generateWorley(options),
      ),
    brushed: (options) =>
      generated('brushed', { width: options.width, height: options.height, channels: 1 }, () =>
        generateBrushed(options),
      ),
  };
  try {
    return ok(body(session));
  } catch (cause) {
    if (cause instanceof SurfaceFailure) return err(cause.error);
    // An abort inside the kernel: image storage fails with a structured budget error, so this
    // is memory exhausted by smaller allocations, or a kernel defect.
    if (cause instanceof WebAssembly.RuntimeError) {
      return err(
        modelingError(
          'model-internal',
          'kernel operations return a result instead of aborting',
          { ...c.current, cause: cause.message, liveImages: liveRustImageCount() },
          'report the operation; if many large images are alive, compose each atlas in its own composeSurface call',
        ),
      );
    }
    throw cause;
  } finally {
    c.release();
  }
}
