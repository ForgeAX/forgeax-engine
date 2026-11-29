import {
  HalfFloatType,
  Mesh,
  MeshBasicMaterial,
  OrthographicCamera,
  PlaneGeometry,
  RenderTarget,
  Vector2,
  WebGLRenderTarget,
} from 'three/src/Three.Core.js';
import { invalidError, ThreeCompatibilityError, unsupportedError } from '../../compatibility-error';
import type { ThreeFullscreenEntry, ThreeFullscreenPass } from '../../fullscreen-pass';
import {
  isThreeFullscreenPass,
  renderThreePostProcessing,
  type ThreePostProcessing,
} from '../../post-processing';
import type { WebGPURenderer } from '../../renderer';
import { GTAOPass } from './GTAOPass';
import { OutputPass } from './OutputPass';
import type { Pass } from './Pass';
import { RenderPass } from './RenderPass';
import { ShaderPass } from './ShaderPass';
import { UnrealBloomPass } from './UnrealBloomPass';

function aoSettings(pass: GTAOPass, surfaceWidth: number): ThreePostProcessing['ao'] {
  const { defines, uniforms } = pass.gtaoMaterial;
  const samples: unknown = defines?.SAMPLES;
  const scalar = (name: string): number => {
    const value: unknown = uniforms[name]?.value;
    if (typeof value !== 'number' || !Number.isFinite(value))
      throw invalidError(`GTAOPass.${name}`);
    return value;
  };
  return {
    radius: scalar('radius'),
    intensity: Math.min(1, scalar('scale') * pass.blendIntensity),
    downsample: pass.width * 2 <= surfaceWidth,
    samples: typeof samples === 'number' ? samples : undefined,
  };
}

function validateAoPass(pass: GTAOPass, render: RenderPass): void {
  if (
    pass.scene !== render.scene ||
    pass.camera !== render.camera ||
    pass.output !== GTAOPass.OUTPUT.Default ||
    ('_renderGBuffer' in pass && pass._renderGBuffer !== true) ||
    pass.gtaoMaterial.defines?.SCENE_CLIP_BOX === 1 ||
    pass.gtaoMaterial.defines?.SCREEN_SPACE_RADIUS === 1
  )
    throw unsupportedError(
      'GTAOPass requires the RenderPass scene/camera, internal G-buffer and world-space default output',
    );
}

/** r187 RenderPass state the native frame does not take from a leading scene pass. */
function renderPassOverrides(pass: RenderPass): boolean {
  return (
    pass.overrideMaterial !== null ||
    pass.clearColor !== null ||
    pass.clearAlpha !== null ||
    pass.clearDepth ||
    !pass.clear
  );
}

/**
 * The native frame binds a ShaderPass's input texture alone; one that samples
 * any other texture, as LUTPass does, draws for itself.
 */
function nativeShaderPass(pass: ShaderPass): boolean {
  return Object.entries(pass.uniforms).every(
    ([name, uniform]) =>
      name === pass.textureID ||
      !(
        uniform?.value !== null &&
        typeof uniform?.value === 'object' &&
        'isTexture' in uniform.value
      ),
  );
}

/** A fullscreen effect the native frame runs between its own stages. */
function nativeFullscreenPass(pass: Pass): pass is ThreeFullscreenPass | ShaderPass {
  return isThreeFullscreenPass(pass) || (pass instanceof ShaderPass && nativeShaderPass(pass));
}

/** Native Bloom settings for r187's UnrealBloomPass. */
function unrealBloomSettings(pass: UnrealBloomPass): NonNullable<ThreePostProcessing['bloom']> {
  return {
    // Three r187 composites with 3 * strength; native Bloom uses intensity / 3.
    intensity: pass.strength * 9,
    radius: pass.radius ?? 0,
    threshold: pass.threshold ?? 0,
  };
}

/** A pass the native frame expresses itself: an effect on its color, not a draw of its own. */
function nativePass(pass: Pass): boolean {
  return (
    nativeFullscreenPass(pass) ||
    pass instanceof GTAOPass ||
    pass instanceof UnrealBloomPass ||
    pass instanceof OutputPass
  );
}

/** The buffers and final draw of a chain whose leading passes render for themselves. */
class ComposerBuffers {
  /** r187 names: the pass being run writes `write` and reads `read`. */
  write: RenderTarget;
  read: RenderTarget;
  private readonly material = new MeshBasicMaterial({ fog: false });
  readonly quad = new Mesh(new PlaneGeometry(2, 2), this.material);
  readonly camera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);

  constructor(width: number, height: number, supplied?: RenderTarget) {
    this.write = supplied ?? new WebGLRenderTarget(width, height, { type: HalfFloatType });
    this.read = this.write.clone();
  }

  setSize(width: number, height: number): void {
    this.write.setSize(width, height);
    this.read.setSize(width, height);
  }

  swap(): void {
    [this.read, this.write] = [this.write, this.read];
  }

  /** The quad that carries the leading passes' result into the native frame. */
  present(): Mesh {
    if (this.material.map !== this.read.texture) {
      this.material.map = this.read.texture;
      this.material.needsUpdate = true;
    }
    return this.quad;
  }

  dispose(): void {
    this.write.dispose();
    this.read.dispose();
    this.material.dispose();
    this.quad.geometry.dispose();
  }
}

/**
 * Run a Three pass sequence as one Forgeax display frame. Passes that draw for
 * themselves run as written into the composer's buffers; the passes after
 * them are effects of the native frame that presents the result.
 */
export class EffectComposer {
  readonly passes: Pass[] = [];
  renderToScreen = true;
  private readonly size: Vector2;
  private pixelRatio: number;
  private disposed = false;
  private buffers: ComposerBuffers | undefined;
  private time = 0;

  /** A supplied render target is r187's first buffer, and its clone the second. */
  constructor(
    readonly renderer: WebGPURenderer,
    private readonly renderTarget?: RenderTarget,
  ) {
    if (renderTarget !== undefined && !(renderTarget instanceof RenderTarget))
      throw invalidError('EffectComposer render target');
    this.size = renderer.getSize(new Vector2());
    this.pixelRatio = renderer.getPixelRatio();
  }

  addPass(pass: Pass): void {
    this.insertPass(pass, this.passes.length);
  }

  private pixelWidth(width = this.size.x): number {
    return Math.max(1, Math.floor(width * this.pixelRatio));
  }

  private pixelHeight(height = this.size.y): number {
    return Math.max(1, Math.floor(height * this.pixelRatio));
  }

  insertPass(pass: Pass, index: number): void {
    this.passes.splice(index, 0, pass);
    pass.setSize(this.pixelWidth(), this.pixelHeight());
  }

  removePass(pass: Pass): void {
    const index = this.passes.indexOf(pass);
    if (index >= 0) this.passes.splice(index, 1);
  }

  setSize(width: number, height: number): void {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0)
      throw invalidError('EffectComposer.setSize');
    this.size.set(width, height);
    const pw = this.pixelWidth(width);
    const ph = this.pixelHeight(height);
    this.buffers?.setSize(pw, ph);
    for (const pass of this.passes) pass.setSize(pw, ph);
  }

  setPixelRatio(ratio: number): void {
    if (!Number.isFinite(ratio) || ratio <= 0) throw invalidError('EffectComposer.setPixelRatio');
    this.pixelRatio = ratio;
    this.setSize(this.size.x, this.size.y);
  }

  dispose(): void {
    // The renderer owns GPU targets. As in Three, callers dispose their own passes.
    this.disposed = true;
    this.passes.length = 0;
    this.buffers?.dispose();
    this.buffers = undefined;
  }

  /** r187 `readBuffer`: an offscreen composer's result, after `render`. */
  get readBuffer(): RenderTarget {
    return this.composerBuffers().read;
  }

  get writeBuffer(): RenderTarget {
    return this.composerBuffers().write;
  }

  render(deltaTime?: number): void {
    if (this.disposed) throw invalidError('EffectComposer is disposed');
    const now = typeof performance === 'undefined' ? 0 : performance.now() / 1000;
    const delta = deltaTime ?? (this.time === 0 ? 0 : now - this.time);
    this.time = now;
    const first = this.passes.findIndex((pass) => pass.enabled);
    if (first < 0) throw unsupportedError('EffectComposer requires an enabled pass');
    // Offscreen, every pass runs as r187 runs it and the result stays in readBuffer.
    if (!this.renderToScreen) {
      this.runPasses(first, this.passes.length, delta);
      return;
    }
    const last = this.passes.findIndex((pass) => pass.enabled && pass instanceof OutputPass);
    const scene = this.passes[first];
    if (scene === undefined || last < 0)
      throw unsupportedError('EffectComposer requires an enabled scene pass and an OutputPass');
    // A plain RenderPass leads a native frame; one with overrides draws for itself.
    const native = scene instanceof RenderPass && !renderPassOverrides(scene) ? scene : undefined;
    const { tail, post } = this.nativeTail(first, last, native);
    if (native !== undefined && tail === first + 1) {
      this.renderer[renderThreePostProcessing](native.scene, native.camera, post);
      return;
    }
    if (last < tail) throw unsupportedError('EffectComposer OutputPass before a custom pass');
    this.runPasses(first, tail, delta);
    this.renderer[renderThreePostProcessing](
      this.composerBuffers().present(),
      this.composerBuffers().camera,
      post,
    );
  }

  /**
   * The first pass of the native frame. Passes before it draw for themselves:
   * a pass the frame cannot express, and any pass ahead of one in an order the
   * frame does not have. Native ambient occlusion shades the scene the frame
   * itself draws, so behind any other lead GTAOPass draws for itself too.
   */
  private nativeTail(
    first: number,
    last: number,
    scene: RenderPass | undefined,
  ): { readonly tail: number; readonly post: ThreePostProcessing } {
    const native = (pass: Pass) =>
      nativePass(pass) && !(pass instanceof GTAOPass && scene === undefined);
    let tail = this.passes.length;
    while (
      tail > first &&
      (!this.passes[tail - 1]?.enabled || native(this.passes[tail - 1] as Pass))
    )
      tail--;
    for (; tail <= last; tail++) {
      try {
        const post = this.collectPostProcessing(
          tail === first + 1 ? scene : undefined,
          tail - 1,
          last,
        );
        return { tail, post };
      } catch (error) {
        if (!(error instanceof ThreeCompatibilityError) || tail === last) throw error;
      }
    }
    return { tail, post: {} };
  }

  private composerBuffers(): ComposerBuffers {
    this.buffers ??= new ComposerBuffers(this.pixelWidth(), this.pixelHeight(), this.renderTarget);
    return this.buffers;
  }

  /** Run passes `from..to` as r187 does, each into the composer's buffers. */
  private runPasses(from: number, to: number, delta: number): void {
    const buffers = this.composerBuffers();
    const { renderer } = this;
    const target = renderer.getRenderTarget();
    // r187 passes restore the clear flags they change only when they return:
    // a frame skipped while targets are prepared must leave them as they were.
    const { autoClear, autoClearColor, autoClearDepth, autoClearStencil } = renderer;
    try {
      for (let index = from; index < to; index++) {
        const pass = this.passes[index];
        if (!pass?.enabled) continue;
        pass.renderToScreen = false;
        // The compatibility renderer stands in for r187's WebGLRenderer here.
        pass.render(renderer as never, buffers.write as never, buffers.read as never, delta, false);
        if (pass.needsSwap) buffers.swap();
      }
    } finally {
      renderer.setRenderTarget(target);
      Object.assign(renderer, { autoClear, autoClearColor, autoClearDepth, autoClearStencil });
    }
  }

  private collectPostProcessing(
    scene: RenderPass | undefined,
    first: number,
    last: number,
  ): ThreePostProcessing {
    let ao: ThreePostProcessing['ao'];
    let bloom: ThreePostProcessing['bloom'];
    // Native order is AO, Bloom, linear fullscreen passes, the output transform,
    // then display fullscreen passes; the composer order must agree with it.
    const fullscreen: ThreeFullscreenEntry[] = [];
    for (let i = first + 1; i < this.passes.length; i++) {
      const pass = this.passes[i];
      if (!pass?.enabled || i === last) continue;
      if (nativeFullscreenPass(pass)) {
        fullscreen.push({ pass, stage: i < last ? 'before-output' : 'after-output' });
      } else if (
        i < last &&
        scene !== undefined &&
        pass instanceof GTAOPass &&
        ao === undefined &&
        bloom === undefined &&
        fullscreen.length === 0
      ) {
        validateAoPass(pass, scene);
        ao = aoSettings(pass, this.size.x * this.pixelRatio);
      } else if (
        i < last &&
        pass instanceof UnrealBloomPass &&
        bloom === undefined &&
        fullscreen.length === 0
      ) {
        bloom = unrealBloomSettings(pass);
      } else {
        throw unsupportedError(`EffectComposer pass or ordering: ${pass.constructor.name}`);
      }
    }
    return {
      ...(fullscreen.length === 0 ? {} : { fullscreen }),
      ...(ao === undefined ? {} : { ao }),
      ...(bloom === undefined ? {} : { bloom }),
    };
  }
}
