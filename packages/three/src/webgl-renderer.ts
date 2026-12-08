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
import { filteredEnvironmentTexture } from './environment-source';
import { ThreeCompatibilityError, unsupported } from './errors';
import { renderThreePostProcessing, type ThreePostProcessing } from './post-processing';
import { WebGPURenderer, type WebGPURendererParameters } from './renderer';
import { captureThreeCubeCamera, filterThreeEnvironment } from './webgl-environment';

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
  readonly alpha?: boolean;
  readonly premultipliedAlpha?: boolean;
  readonly preserveDrawingBuffer?: boolean;
  readonly powerPreference?: string;
  readonly failIfMajorPerformanceCaveat?: boolean;
  readonly precision?: string;
  readonly context?: unknown;
}

const DEFERRED_ATTEMPTS = 240;

const SUPPORTED_WEBGL_EXTENSIONS = new Set<string>([
  'EXT_color_buffer_float',
  'EXT_color_buffer_half_float',
  'EXT_shader_texture_lod',
  'EXT_texture_filter_anisotropic',
  'OES_standard_derivatives',
  'OES_texture_float',
  'OES_texture_float_linear',
  'OES_texture_half_float',
  'OES_texture_half_float_linear',
  'WEBGL_depth_texture',
]);

export class WebGLRenderer extends WebGPURenderer {
  override readonly coordinateSystem = WebGLCoordinateSystem;
  readonly capabilities = Object.freeze({
    isWebGL2: true,
    maxTextureSize: 8192,
    precision: 'highp' as const,
    floatFragmentTextures: true,
    getMaxAnisotropy: () => 16,
  });
  readonly extensions = Object.freeze({
    has: (name: string): boolean => SUPPORTED_WEBGL_EXTENSIONS.has(name),
    get: (name: string): object | null => (SUPPORTED_WEBGL_EXTENSIONS.has(name) ? {} : null),
    init: (): void => {},
  });
  override compile(scene: Object3D, camera: Camera, targetScene?: Scene | null): Set<unknown> {
    super.compile(scene, camera, targetScene ?? null);
    return new Set();
  }
  override async compileAsync(
    scene: Object3D,
    camera: Camera,
    targetScene?: Scene | null,
  ): Promise<void> {
    await this.operations;
    if (this.initialized) {
      await super.compileAsync(scene, camera, targetScene ?? null);
    }
  }
  readonly debug: {
    checkShaderErrors: boolean;
    onShaderError: ((...args: unknown[]) => void) | null;
  } = {
    checkShaderErrors: true,
    onShaderError: null,
  };
  protected override recordRenderCallInfo(): void {}
  private failure: unknown;
  private started = false;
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
    const defaultPolicy =
      shared.forgeax?.androidBackendPolicy ??
      shared.forgeax?.renderer?.androidBackendPolicy ??
      'conservative';
    const resolvedForgeax = {
      ...shared.forgeax,
      androidBackendPolicy: defaultPolicy,
    };
    super({
      ...shared,
      forgeax: resolvedForgeax,
      alpha,
    });
    // Per Three.js WebGLInfo.reset(), WebGLRenderer.info.reset() clears per-frame `render.calls`
    // in addition to primitive counts (unlike WebGPURenderer where `render.calls` is monotonic).
    const baseReset = this.info.reset.bind(this.info);
    this.info.reset = () => {
      baseReset();
      this.info.calls = 0;
      this.info.render.calls = 0;
      this.info.compute.calls = 0;
    };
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
  override [captureThreeCubeCamera](camera: CubeCamera, scene: Scene, sigma?: number): void {
    this.captured.add(camera.renderTarget.texture);
    this.defer(() =>
      this.captureCubeAsync(camera, scene, sigma !== undefined ? { sigma } : undefined),
    );
  }

  /**
   * r187 `PMREMGenerator.fromCubemap`. A cube camera capture already filters
   * its target; a cube target written face by face is filtered here.
   */
  override [filterThreeEnvironment](texture: Texture): Texture {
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
