import type {
  RenderTarget as NativeTarget,
  Renderer,
  RenderTargetDescriptor,
  RenderTargetEnvironmentCapture,
  RenderTargetEnvironmentLease,
  RenderTargetEnvironmentSource,
} from '@forgeax/engine-render';
import type { MaterialTextureValue } from '@forgeax/engine-types';
import {
  CubeTexture,
  DepthTexture,
  FloatType,
  HalfFloatType,
  LinearFilter,
  LinearSRGBColorSpace,
  NearestFilter,
  NoColorSpace,
  RedFormat,
  RenderTarget,
  RGBAFormat,
  RGFormat,
  SRGBColorSpace,
  Texture,
  UnsignedByteType,
  UVMapping,
} from 'three/src/Three.Core.js';
import { invalid, ThreeCompatibilityError, unsupported } from './errors';

/** A texture a render target writes: its color, or the depth texture it was given. */
export function isTargetTexture(texture: Texture): boolean {
  return (
    texture.isRenderTargetTexture === true ||
    (texture instanceof DepthTexture && texture.renderTarget !== null)
  );
}

function unwrap<T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!result.ok) throw result.error;
  return result.value;
}

/** A filtered environment's texture and the cube target texture it was filtered from. */
const filteredSources = new WeakMap<Texture, Texture>();

/**
 * A texture that stands for the filtered environment of `source`, as r187
 * `PMREMGenerator.fromCubemap` returns one. It names the environment the
 * source's capture or preparation publishes, and none until then.
 */
export function filteredEnvironmentTexture(source: Texture): Texture {
  const texture = new Texture();
  texture.name = 'PMREM.cubeUv';
  texture.isRenderTargetTexture = true;
  filteredSources.set(texture, source);
  return texture;
}

export function filteredEnvironmentSource(texture: Texture): Texture | undefined {
  return filteredSources.get(texture);
}

/** The color attachment shape: one Red/RG/RGBA attachment of a native storage type. */
function validateTargetColor(target: RenderTarget): void {
  const texture = target.texture;
  if (
    target.textures.length !== 1 ||
    target.depth !== 1 ||
    ![RedFormat, RGFormat, RGBAFormat].some((value) => value === texture.format) ||
    ![HalfFloatType, FloatType, UnsignedByteType].some((value) => value === texture.type) ||
    ![NoColorSpace, LinearSRGBColorSpace, SRGBColorSpace].some(
      (value) => value === texture.colorSpace,
    ) ||
    texture.premultiplyAlpha ||
    (target.samples !== 0 && target.samples !== 1 && target.samples !== 4)
  )
    unsupported(
      'RenderTarget requires one Red/RG/RGBA 2D or RGBA cube color attachment of unsigned bytes, half or full floats, optional private depth/stencil, and 0/1/4 samples',
      texture.uuid,
    ).unwrap();
}

/** A sampled depth attachment: an uncompared DepthTexture on a 2D target with a depth buffer. */
function validateTargetDepth(target: RenderTarget): void {
  const depth = target.depthTexture;
  if (
    depth !== null &&
    (!(depth instanceof DepthTexture) ||
      depth.compareFunction !== null ||
      target.texture instanceof CubeTexture ||
      !target.depthBuffer)
  )
    unsupported(
      'RenderTarget.depthTexture requires an uncompared DepthTexture on a 2D target with a depth buffer',
      target.texture.uuid,
    ).unwrap();
}

/** Storage combinations the native target cannot represent. */
function validateTargetCombination(target: RenderTarget): void {
  const texture = target.texture;
  if (texture.generateMipmaps && texture instanceof CubeTexture)
    unsupported(
      'Cube RenderTarget automatic mip generation requires explicit mip writes; disable generateMipmaps',
      texture.uuid,
    ).unwrap();
  if (texture.type !== UnsignedByteType && texture.colorSpace === SRGBColorSpace)
    unsupported('HDR render targets require linear color space', texture.uuid).unwrap();
  if (texture.format !== RGBAFormat && texture.colorSpace === SRGBColorSpace)
    unsupported('sRGB render targets require RGBA storage', texture.uuid).unwrap();
  if (texture.format !== RGBAFormat && texture instanceof CubeTexture)
    unsupported('Cube render targets require RGBA storage', texture.uuid).unwrap();
  if (texture.type === FloatType && target.samples > 1)
    unsupported('Float render targets cannot be multisampled', texture.uuid).unwrap();
}

function validateTargetStorage(target: RenderTarget): void {
  validateTargetColor(target);
  validateTargetDepth(target);
  validateTargetCombination(target);
}

/** The native color format of a target's texture. */
export function targetFormat(texture: Texture): RenderTargetDescriptor['format'] {
  const size =
    texture.type === FloatType ? '32float' : texture.type === HalfFloatType ? '16float' : '8unorm';
  if (texture.format === RedFormat) return `r${size}`;
  if (texture.format === RGFormat) return `rg${size}`;
  if (size !== '8unorm') return `rgba${size}`;
  return texture.colorSpace === SRGBColorSpace ? 'rgba8unorm-srgb' : 'rgba8unorm';
}

export function targetDescriptor(target: RenderTarget): RenderTargetDescriptor {
  validateTargetStorage(target);
  const texture = target.texture;
  if (
    !Number.isSafeInteger(target.width) ||
    !Number.isSafeInteger(target.height) ||
    target.width < 1 ||
    target.height < 1
  )
    return invalid('RenderTarget extent', texture.uuid).unwrap();
  return {
    shape: texture instanceof CubeTexture ? 'cube' : '2d',
    width: target.width,
    height: target.height,
    format: targetFormat(texture),
    // CubeCamera temporarily toggles generateMipmaps; storage does not change mid-capture.
    mipLevels: 'full',
    sampleCount: target.samples === 4 ? 4 : 1,
    // Its depthTexture is read from the depth attachment.
    ...(target instanceof RenderTarget && target.depthTexture !== null
      ? { sampledDepth: true }
      : {}),
    ...(target.depthBuffer
      ? {
          depth: target.stencilBuffer
            ? ('depth24plus-stencil8' as const)
            : ('depth32float' as const),
        }
      : {}),
    sampled: true,
    readback: true,
  };
}

function sameTargetDescriptor(a: RenderTargetDescriptor, b: RenderTargetDescriptor): boolean {
  return (
    a.shape === b.shape &&
    a.width === b.width &&
    a.height === b.height &&
    a.format === b.format &&
    a.mipLevels === b.mipLevels &&
    a.sampleCount === b.sampleCount &&
    a.sampledDepth === b.sampledDepth &&
    a.depth === b.depth &&
    a.sampled === b.sampled &&
    a.readback === b.readback
  );
}

/** Source-to-native leases only. Render owns every allocation, write, resolve and fence. */
export class RenderTargets {
  private readonly entries = new Map<
    RenderTarget,
    {
      native: NativeTarget;
      written: boolean;
      /** The application selected it for writing: a draw that samples it waits for that write. */
      selected: boolean;
      descriptor: RenderTargetDescriptor;
      source: MaterialTextureValue;
      /** Full-chain view for mip-filtered sampling, created on first use. */
      chain?: MaterialTextureValue;
      /** The target's depth, for its `depthTexture`, created on first use. */
      depth?: MaterialTextureValue;
      dispose: () => void;
    }
  >();
  private readonly environments = new Map<Texture, RenderTargetEnvironmentLease>();
  /** Targets a draw sampled before anything selected them for writing. */
  private readonly unwritten = new Set<RenderTarget>();
  constructor(private readonly renderer: Renderer) {}
  private sourceTarget(texture: Texture): RenderTarget | undefined {
    if (texture.renderTarget instanceof RenderTarget && texture.renderTarget.texture === texture)
      return texture.renderTarget;
    // r187 CubeRenderTarget replaces its inherited texture without setting this back-reference.
    for (const target of this.entries.keys()) if (target.texture === texture) return target;
    return undefined;
  }
  async prepareEnvironment(texture: Texture): Promise<void> {
    const target = this.sourceTarget(texture);
    if (
      !(target instanceof RenderTarget) ||
      target.texture !== texture ||
      !(texture instanceof CubeTexture)
    )
      return unsupported(
        'GPU environment requires its owning cube render target',
        texture.uuid,
      ).unwrap();
    const native = this.target(target);
    const prepared = unwrap(await this.renderer.prepareRenderTargetEnvironment(native));
    this.publishEnvironment(target, texture, native, prepared);
  }

  async captureEnvironment(
    target: RenderTarget,
    options: RenderTargetEnvironmentCapture,
  ): Promise<void> {
    const texture = target.texture;
    const native = this.target(target);
    const prepared = unwrap(await this.renderer.captureRenderTargetEnvironment(native, options));
    this.publishEnvironment(target, texture, native, prepared);
  }

  private publishEnvironment(
    target: RenderTarget,
    texture: Texture,
    native: NativeTarget,
    prepared: RenderTargetEnvironmentLease,
  ): void {
    if (this.entries.get(target)?.native !== native || target.texture !== texture) {
      unwrap(prepared.release());
      invalid('Cube render target changed during environment preparation', texture.uuid).unwrap();
    }
    const previous = this.environments.get(texture);
    this.environments.set(texture, prepared);
    if (previous !== undefined) unwrap(previous.release());
  }

  /** Returns whether a previously projected native target environment source is still live. */
  isLiveEnvironment(source: unknown): boolean {
    for (const entry of this.environments.values()) {
      if (entry.source === source) return true;
    }
    return false;
  }

  /** Returns whether `target` already has a live, written native target for the current size. */
  isWritten(target: RenderTarget): boolean {
    const entry = this.entries.get(target);
    return (
      entry?.written === true && sameTargetDescriptor(entry.descriptor, targetDescriptor(target))
    );
  }

  /** The native environment of a target texture; `undefined` while a filtered one is pending. */
  environment(texture: Texture): RenderTargetEnvironmentSource | undefined {
    const source = filteredSources.get(texture);
    const entry = this.environments.get(source ?? texture);
    if (entry === undefined && source !== undefined) return undefined;
    if (entry === undefined)
      return unsupported(
        'Await renderer.prepareEnvironment(texture) or captureCubeAsync before assigning this GPU environment',
        texture.uuid,
      ).unwrap();
    return entry.source;
  }

  target(target: RenderTarget): NativeTarget {
    const descriptor = targetDescriptor(target);
    // WebGPU filters and blends 32-bit float color only with these device features.
    if (
      target.texture.type === FloatType &&
      !this.entries.has(target) &&
      !['float32-filterable', 'float32-blendable'].every((feature) =>
        unwrap(this.renderer.nativeDevice()).features.has(feature as GPUFeatureName),
      )
    )
      unsupported(
        'Float render targets require the float32-filterable and float32-blendable device features',
        target.texture.uuid,
      ).unwrap();
    let entry = this.entries.get(target);
    if (entry !== undefined && !sameTargetDescriptor(entry.descriptor, descriptor)) {
      unwrap(this.renderer.resizeRenderTarget(entry.native, descriptor));
      entry.written = false;
      entry.descriptor = descriptor;
      delete entry.chain;
      delete entry.depth;
      entry.source = {
        source: unwrap(
          this.renderer.createRenderTargetTextureSource(entry.native, {
            aspect: 'color',
            dimension: descriptor.shape,
            mipLevel: 0,
          }),
        ),
      };
    }
    if (entry === undefined) {
      const native = unwrap(this.renderer.createRenderTarget(descriptor));
      entry = {
        native,
        written: false,
        selected: false,
        descriptor,
        source: {
          source: unwrap(
            this.renderer.createRenderTargetTextureSource(native, {
              aspect: 'color',
              dimension: descriptor.shape,
              mipLevel: 0,
            }),
          ),
        },
        dispose: () => this.retire(target),
      };
      this.entries.set(target, entry);
      target.addEventListener('dispose', entry.dispose);
    }
    return entry.native;
  }

  /** The application's own choice of `target` as the one its next draws write. */
  select(target: RenderTarget): void {
    this.target(target);
    const entry = this.entries.get(target);
    if (entry !== undefined) entry.selected = true;
    this.unwritten.delete(target);
  }

  /**
   * WebGL allocates a target zero-filled, so one sampled before anything was
   * drawn into it reads transparent black. These are the targets the renderer
   * owes that fill; one the application selected waits for its write instead.
   */
  unwrittenSamples(): readonly RenderTarget[] {
    for (const target of this.unwritten) {
      const entry = this.entries.get(target);
      if (entry === undefined || entry.written || entry.selected) this.unwritten.delete(target);
    }
    return [...this.unwritten];
  }

  /** No write has completed yet: a readiness state of the target, as a held write is. */
  private unready(target: RenderTarget, selected: boolean, uuid: string, what: string): never {
    if (!selected) this.unwritten.add(target);
    throw new ThreeCompatibilityError(
      'renderer-not-ready',
      `${what} sampled before its first completed write`,
      'Complete a renderAsync into the target before a material samples it.',
      uuid,
    );
  }

  binding(texture: Texture): MaterialTextureValue {
    if (texture instanceof DepthTexture) return this.depthBinding(texture);
    const target = this.sourceTarget(texture);
    if (
      !(target instanceof RenderTarget) ||
      target.texture !== texture ||
      // A cube is addressed by direction: a GLSL program's `samplerCube`.
      (texture.mapping !== UVMapping && !(texture instanceof CubeTexture))
    )
      return unsupported(
        'Render-target surface sampling requires its owning target, and UVMapping on a 2D one',
        texture.uuid,
      ).unwrap();
    const mipFiltered = texture.minFilter !== LinearFilter && texture.minFilter !== NearestFilter;
    if (mipFiltered && !texture.generateMipmaps)
      return unsupported(
        'Mip-filtered render-target sampling requires generateMipmaps on its target texture',
        texture.uuid,
      ).unwrap();
    this.target(target);
    const entry = this.entries.get(target);
    if (entry === undefined) throw new Error('missing admitted render target');
    if (!entry.written) this.unready(target, entry.selected, texture.uuid, 'RenderTarget');
    if (!mipFiltered || texture instanceof CubeTexture) return entry.source;
    entry.chain ??= {
      source: unwrap(
        this.renderer.createRenderTargetTextureSource(entry.native, {
          aspect: 'color',
          dimension: '2d',
          mipLevel: 0,
          mipLevels: 'chain',
        }),
      ),
    };
    return entry.chain;
  }
  /** The depth a target's last scene write left, read through its `depthTexture`. */
  private depthBinding(texture: DepthTexture): MaterialTextureValue {
    const target = texture.renderTarget;
    if (!(target instanceof RenderTarget) || target.depthTexture !== texture)
      return unsupported(
        'A DepthTexture is sampled as the depthTexture of its render target',
        texture.uuid,
      ).unwrap();
    const native = this.target(target);
    const entry = this.entries.get(target);
    if (entry === undefined) throw new Error('missing admitted render target');
    if (!entry.written) this.unready(target, entry.selected, texture.uuid, 'RenderTarget depth');
    entry.depth ??= {
      source: unwrap(
        this.renderer.createRenderTargetTextureSource(native, {
          aspect: 'depth',
          dimension: '2d',
          mipLevel: 0,
        }),
      ),
    };
    return entry.depth;
  }
  submitted(target: RenderTarget): void {
    const entry = this.entries.get(target);
    if (entry !== undefined) entry.written = true;
  }
  private retire(target: RenderTarget): void {
    const entry = this.entries.get(target);
    if (entry === undefined) return;
    this.entries.delete(target);
    this.unwritten.delete(target);
    const environment = this.environments.get(target.texture);
    if (environment !== undefined) {
      this.environments.delete(target.texture);
      unwrap(environment.release());
    }
    target.removeEventListener('dispose', entry.dispose);
    unwrap(this.renderer.destroyRenderTarget(entry.native));
  }
  dispose(): void {
    for (const environment of this.environments.values()) unwrap(environment.release());
    this.environments.clear();
    for (const target of this.entries.keys()) this.retire(target);
  }
}
