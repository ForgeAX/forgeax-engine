import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import type { Pass } from 'three/examples/jsm/postprocessing/Pass.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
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

function renderPassOverrides(pass: RenderPass): boolean {
  return (
    pass.overrideMaterial !== null ||
    pass.clearColor !== null ||
    pass.clearAlpha !== null ||
    pass.clearDepth ||
    !pass.clear
  );
}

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

function nativeFullscreenPass(pass: Pass): pass is ThreeFullscreenPass | ShaderPass {
  return isThreeFullscreenPass(pass) || (pass instanceof ShaderPass && nativeShaderPass(pass));
}

function unrealBloomSettings(pass: UnrealBloomPass): NonNullable<ThreePostProcessing['bloom']> {
  return { intensity: pass.strength * 9, radius: pass.radius ?? 0, threshold: pass.threshold ?? 0 };
}

function nativePass(pass: Pass): boolean {
  return (
    nativeFullscreenPass(pass) ||
    pass instanceof GTAOPass ||
    pass instanceof UnrealBloomPass ||
    pass instanceof OutputPass
  );
}

class ComposerBuffers {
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

export class EffectComposer {
  readonly passes: Pass[] = [];
  renderToScreen = true;
  private readonly size: Vector2;
  private pixelRatio: number;
  private disposed = false;
  private buffers: ComposerBuffers | undefined;
  private time = 0;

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

  private pixelExtent(extent: number): number {
    return Math.max(1, Math.floor(extent * this.pixelRatio));
  }

  insertPass(pass: Pass, index: number): void {
    this.passes.splice(index, 0, pass);
    pass.setSize(this.pixelExtent(this.size.x), this.pixelExtent(this.size.y));
  }

  removePass(pass: Pass): void {
    const index = this.passes.indexOf(pass);
    if (index >= 0) this.passes.splice(index, 1);
  }

  setSize(width: number, height: number): void {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0)
      throw invalidError('EffectComposer.setSize');
    this.size.set(width, height);
    const pw = this.pixelExtent(width),
      ph = this.pixelExtent(height);
    this.buffers?.setSize(pw, ph);
    for (const pass of this.passes) pass.setSize(pw, ph);
  }

  setPixelRatio(ratio: number): void {
    if (!Number.isFinite(ratio) || ratio <= 0) throw invalidError('EffectComposer.setPixelRatio');
    this.pixelRatio = ratio;
    this.setSize(this.size.x, this.size.y);
  }

  dispose(): void {
    this.disposed = true;
    this.passes.length = 0;
    this.buffers?.dispose();
    this.buffers = undefined;
  }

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
    if (!this.renderToScreen) {
      this.runPasses(first, this.passes.length, delta);
      return;
    }
    const last = this.passes.findIndex((pass) => pass.enabled && pass instanceof OutputPass);
    const scene = this.passes[first];
    if (scene === undefined || last < 0)
      throw unsupportedError('EffectComposer requires an enabled scene pass and an OutputPass');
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
    this.buffers ??= new ComposerBuffers(
      this.pixelExtent(this.size.x),
      this.pixelExtent(this.size.y),
      this.renderTarget,
    );
    return this.buffers;
  }

  private runPasses(from: number, to: number, delta: number): void {
    const buffers = this.composerBuffers();
    const { renderer } = this;
    const target = renderer.getRenderTarget();
    const { autoClear, autoClearColor, autoClearDepth, autoClearStencil } = renderer;
    try {
      for (let index = from; index < to; index++) {
        const pass = this.passes[index];
        if (!pass?.enabled) continue;
        pass.renderToScreen = false;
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
