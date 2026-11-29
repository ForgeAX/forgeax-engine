import { RHI_COMMAND_COUNTS } from '@forgeax/engine-rhi-webgpu';
import {
  type Camera,
  type CubeCamera,
  CubeTexture,
  type Object3D,
  type RenderTarget,
  type Scene,
  type Texture,
  WebGLCoordinateSystem,
} from 'three/src/Three.Core.js';
import { ThreeCompatibilityError, unsupported } from './errors';
import { renderThreePostProcessing, type ThreePostProcessing } from './post-processing';
import { filteredEnvironmentTexture } from './render-targets';
import { WebGPURenderer, type WebGPURendererParameters } from './renderer';
import { captureThreeCubeCamera, filterThreeEnvironment } from './webgl-environment';

/**
 * r187 `WebGLRenderer` construction options. Device hints carry no meaning for
 * the native renderer and are accepted; options that select WebGL-only
 * behavior are rejected instead of being dropped.
 */
export interface WebGLRendererParameters
  extends Pick<
    WebGPURendererParameters,
    | 'canvas'
    | 'antialias'
    | 'depth'
    | 'stencil'
    | 'logarithmicDepthBuffer'
    | 'reversedDepthBuffer'
    | 'outputBufferType'
    | 'forgeax'
  > {
  /** Default false, as in WebGL: the page does not show through the canvas. */
  readonly alpha?: boolean;
  /** Only the WebGL default `true` is presentable. */
  readonly premultipliedAlpha?: boolean;
  /** Only the WebGL default `false` is presentable; read frames with `captureFrame`. */
  readonly preserveDrawingBuffer?: boolean;
  /** Device hint; the native backend selects its own adapter. */
  readonly powerPreference?: string;
  /** Device hint; the native backend reports adapter failure through `init()`. */
  readonly failIfMajorPerformanceCaveat?: boolean;
  /** Shader precision hint; native programs fix their own precision. */
  readonly precision?: string;
  /** A caller-owned WebGL context cannot back the native renderer. */
  readonly context?: unknown;
}

/** Frames a deferred operation may wait for a target it samples to be written. */
const DEFERRED_ATTEMPTS = 240;

/**
 * The r187 `WebGLRenderer` name over the native renderer. WebGL draws from its
 * first synchronous call; the native renderer starts, compiles and captures
 * asynchronously. This class reconciles the two the way a WebGL application
 * already tolerates a slow first frame: work requested before the renderer
 * can do it is skipped or deferred, never thrown, and a real failure is thrown
 * from the next frame. Every WebGL-only entry stays a structured rejection.
 */
export class WebGLRenderer extends WebGPURenderer {
  /** Cameras keep the projection matrices WebGL code computes with. */
  override readonly coordinateSystem = WebGLCoordinateSystem;
  /** WebGPU guarantees 8192+ 2D texture dimensions and 16× sampler anisotropy. */
  readonly capabilities = Object.freeze({
    isWebGL2: true,
    maxTextureSize: 8192,
    precision: 'highp' as const,
    floatFragmentTextures: true,
    getMaxAnisotropy: () => 16,
  });
  /** r187 `renderer.debug` surface; shader validation errors throw directly on the native path. */
  readonly debug: {
    checkShaderErrors: boolean;
    onShaderError: ((...args: unknown[]) => void) | null;
  } = {
    checkShaderErrors: true,
    onShaderError: null,
  };
  /**
   * `WebGLRenderer` inherits `renderer.info` from `WebGPURenderer` and owns exact
   * per-call `RHI_COMMAND_COUNTS` / `directRenderCounts()` accounting inside `renderCall`.
   */
  protected override recordRenderCallInfo(): void {
    // Accounted by `renderCall` so `autoReset` and `render.calls` are never double-counted.
  }
  private failure: unknown;
  private started = false;
  /** Deferred environment work; frames wait for it, as it owns the target queue. */
  private operations: Promise<void>;
  private pending = 0;
  private readonly captured = new WeakSet<Texture>();
  private readonly waiting: { operation: () => Promise<void>; attempts: number }[] = [];

  constructor(parameters: WebGLRendererParameters = {}) {
    const {
      alpha = false,
      premultipliedAlpha = true,
      preserveDrawingBuffer = false,
      powerPreference: _powerPreference,
      failIfMajorPerformanceCaveat: _failIfMajorPerformanceCaveat,
      precision: _precision,
      context,
      ...shared
    } = parameters;
    if (context !== undefined)
      unsupported('WebGLRenderer context: a caller-owned WebGL context').unwrap();
    if (!premultipliedAlpha) unsupported('WebGLRenderer premultipliedAlpha=false').unwrap();
    if (preserveDrawingBuffer) unsupported('WebGLRenderer preserveDrawingBuffer=true').unwrap();
    const hasEcsOptions =
      shared.forgeax?.renderer !== undefined ||
      shared.forgeax?.bundler !== undefined ||
      shared.forgeax?.materialPrograms !== undefined ||
      shared.forgeax?.fullscreenPrograms !== undefined;
    const resolvedForgeax =
      shared.forgeax?.mode !== undefined || hasEcsOptions
        ? shared.forgeax
        : { ...shared.forgeax, mode: 'direct-kernel' as const };
    super({
      ...shared,
      ...(resolvedForgeax === undefined ? {} : { forgeax: resolvedForgeax }),
      alpha,
    });
    // Shadow refresh is native; WebGL's manual cadence flags are accepted as written.
    Object.assign(this.shadowMap, { autoUpdate: true, needsUpdate: false });
    this.operations = this.init().then(
      () => {
        this.started = true;
      },
      (error: unknown) => {
        this.failure = error;
      },
    );
  }

  declare readonly shadowMap: WebGPURenderer['shadowMap'] & {
    autoUpdate: boolean;
    needsUpdate: boolean;
  };

  /**
   * A frame, to the display or to a render target, is skipped until the
   * renderer has started and its deferred environment work has finished; the
   * next one draws. So is a target write that is still being prepared, and a
   * draw that samples a target no write has reached yet. A failed startup or
   * deferred operation is thrown here instead of skipping forever.
   */
  override render(scene: Object3D, camera: Camera): void {
    if (this.frameReady()) this.renderCall(() => super.render(scene, camera));
  }

  override [renderThreePostProcessing](
    scene: Object3D,
    camera: Camera,
    post: ThreePostProcessing,
  ): void {
    if (this.frameReady())
      this.renderCall(() => super[renderThreePostProcessing](scene, camera, post));
  }

  override clear(color = true, depth = true, stencil = true): void {
    if (this.frameReady()) this.skipUnprepared(() => super.clear(color, depth, stencil));
  }

  /** Before startup there is no target to select; the frames that would use it are skipped. */
  override setRenderTarget(
    target: RenderTarget | null,
    activeCubeFace = 0,
    activeMipmapLevel = 0,
  ): void {
    if (this.frameReady()) super.setRenderTarget(target, activeCubeFace, activeMipmapLevel);
  }

  /** Include environment captures accepted before their native commands were submitted. */
  override async waitForGPU(): Promise<void> {
    await this.operations;
    if (this.failure !== undefined) throw this.failure;
    await super.waitForGPU();
  }

  private frameReady(): boolean {
    if (this.failure !== undefined) throw this.failure;
    return this.started && this.pending === 0;
  }

  /** One r187 render call: its native commands are what `info.render` reports. */
  private renderCall(draw: () => void): void {
    const { info } = this;
    if (info.autoReset) info.reset();
    const draws = RHI_COMMAND_COUNTS.draws;
    const vertices = RHI_COMMAND_COUNTS.drawVertices;
    this.skipUnprepared(draw);
    const direct = this.directRenderCounts();
    if (direct !== undefined) {
      info.render.calls += direct.calls;
      info.render.triangles += direct.triangles;
    } else {
      // Native passes draw triangle lists; commands are encoded within the call.
      info.render.calls += RHI_COMMAND_COUNTS.draws - draws;
      info.render.triangles += Math.floor((RHI_COMMAND_COUNTS.drawVertices - vertices) / 3);
    }
    if (this.getRenderTarget() !== null) return;
    info.render.frame++;
    // Deferred work that met an unprepared target runs again now that a frame has drawn.
    for (const { operation, attempts } of this.waiting.splice(0)) this.defer(operation, attempts);
  }

  private skipUnprepared(draw: () => void): void {
    try {
      draw();
    } catch (error) {
      if (!(error instanceof ThreeCompatibilityError) || error.code !== 'renderer-not-ready')
        throw error;
    }
  }

  private defer(operation: () => Promise<void>, attempts = 0): void {
    this.pending++;
    this.operations = this.operations
      .then(() => (this.failure === undefined ? operation() : undefined))
      .catch((error: unknown) => {
        // What the operation draws may sample a target the frames have yet to
        // write, while the frames wait for the operation. It steps aside for
        // one frame; an operation that never becomes ready fails as itself.
        if (
          error instanceof ThreeCompatibilityError &&
          error.code === 'renderer-not-ready' &&
          attempts < DEFERRED_ATTEMPTS
        )
          this.waiting.push({ operation, attempts: attempts + 1 });
        else this.failure ??= error;
      })
      .finally(() => {
        this.pending--;
      });
  }

  /**
   * r187 `CubeCamera.update`: the six faces and their filtering run as one
   * native capture, in call order, with the scene as it is when the capture
   * runs. A second update of the same camera sees the first one's result.
   */
  [captureThreeCubeCamera](camera: CubeCamera, scene: Scene): void {
    this.captured.add(camera.renderTarget.texture);
    this.defer(() => this.captureCubeAsync(camera, scene));
  }

  /**
   * r187 `PMREMGenerator.fromCubemap`. A cube camera capture already filters
   * its target; a cube target written face by face is filtered here.
   */
  [filterThreeEnvironment](texture: Texture): Texture {
    if (!(texture instanceof CubeTexture) || !texture.isRenderTargetTexture)
      unsupported(
        'PMREMGenerator.fromCubemap requires the texture of a cube render target',
        texture.uuid,
      ).unwrap();
    if (!this.captured.has(texture)) this.defer(() => this.prepareEnvironment(texture));
    return filteredEnvironmentTexture(texture);
  }

  /** There is no WebGL context; read pixels with `captureFrame` or `readRenderTargetPixelsAsync`. */
  override getContext(): never {
    return unsupported('WebGLRenderer.getContext: the renderer has no WebGL context').unwrap();
  }
}
