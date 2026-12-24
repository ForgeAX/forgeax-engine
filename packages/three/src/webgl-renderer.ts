import {
  type Camera,
  type Object3D,
  type RenderTarget,
  type Scene,
  WebGLCoordinateSystem,
} from 'three/src/Three.Core.js';
import { ThreeCompatibilityError, unsupported } from './errors';
import { renderThreePostProcessing, type ThreePostProcessing } from './post-processing';
import { WebGPURenderer, type WebGPURendererParameters } from './renderer';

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

const DYNAMIC_WEBGL_EXTENSION_FEATURES: Readonly<Record<string, string>> = {
  WEBGL_compressed_texture_astc: 'texture-compression-astc',
  WEBGL_compressed_texture_etc: 'texture-compression-etc2',
  WEBGL_compressed_texture_etc1: 'texture-compression-etc2',
  WEBGL_compressed_texture_s3tc: 'texture-compression-bc',
  WEBGL_compressed_texture_s3tc_srgb: 'texture-compression-bc',
  EXT_texture_compression_bptc: 'texture-compression-bc',
  EXT_texture_compression_rgtc: 'texture-compression-bc',
  EXT_disjoint_timer_query_webgl2: 'timestamp-query',
};

const SUPPORTED_WEBGL_EXTENSIONS = new Set([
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
    has: (name: string) => {
      if (SUPPORTED_WEBGL_EXTENSIONS.has(name)) return true;
      const feat = DYNAMIC_WEBGL_EXTENSION_FEATURES[name];
      return feat !== undefined ? this.hasFeature(feat) : false;
    },
    get: (name: string) => (this.extensions.has(name) ? {} : null),
    init: () => {},
  });
  readonly debug: {
    checkShaderErrors: boolean;
    onShaderError: ((...args: unknown[]) => void) | null;
  } = {
    checkShaderErrors: true,
    onShaderError: null,
  };
  declare readonly shadowMap: WebGPURenderer['shadowMap'] & {
    autoUpdate: boolean;
    needsUpdate: boolean;
  };
  protected override recordRenderCallInfo(): void {}
  private initFailure: unknown;
  private started = false;
  private readonly bootOps: Promise<void>;

  constructor(parameters: WebGLRendererParameters = {}) {
    const {
      alpha = false,
      premultipliedAlpha = true,
      preserveDrawingBuffer = false,
      context,
      powerPreference,
      ...rest
    } = parameters;
    if (context !== undefined)
      unsupported('WebGLRenderer context: a caller-owned WebGL context').unwrap();
    if (!premultipliedAlpha) unsupported('WebGLRenderer premultipliedAlpha=false').unwrap();
    if (preserveDrawingBuffer) unsupported('WebGLRenderer preserveDrawingBuffer=true').unwrap();
    const policy =
      rest.forgeax?.androidBackendPolicy ??
      rest.forgeax?.renderer?.androidBackendPolicy ??
      'conservative';
    super({
      ...rest,
      ...(powerPreference === 'low-power' || powerPreference === 'high-performance'
        ? { powerPreference }
        : {}),
      alpha,
      forgeax: { ...rest.forgeax, androidBackendPolicy: policy },
    });
    const baseReset = this.info.reset.bind(this.info);
    this.info.reset = () => {
      baseReset();
      this.info.calls = this.info.render.calls = this.info.compute.calls = 0;
    };
    Object.assign(this.shadowMap, { autoUpdate: true, needsUpdate: false });
    this.bootOps = this.init().then(
      () => {
        this.started = true;
      },
      (error: unknown) => {
        this.initFailure = error;
      },
    );
  }

  override compile(scene: Object3D, camera: Camera, targetScene?: Scene | null): Set<unknown> {
    super.compile(scene, camera, targetScene ?? null);
    return new Set();
  }
  override async compileAsync(
    scene: Object3D,
    camera: Camera,
    targetScene?: Scene | null,
  ): Promise<void> {
    await this.bootOps;
    if (this.initialized) await super.compileAsync(scene, camera, targetScene ?? null);
  }
  override render(scene: Object3D, camera: Camera): void {
    if (this.canDraw()) this.runDraw(() => super.render(scene, camera));
  }
  override [renderThreePostProcessing](
    scene: Object3D,
    camera: Camera,
    post: ThreePostProcessing,
  ): void {
    if (this.canDraw()) this.runDraw(() => super[renderThreePostProcessing](scene, camera, post));
  }
  override clear(color = true, depth = true, stencil = true): void {
    if (this.canDraw()) this.tryDraw(() => super.clear(color, depth, stencil));
  }
  override setRenderTarget(target: RenderTarget | null, face = 0, mip = 0): void {
    if (this.canDraw()) super.setRenderTarget(target, face, mip);
  }
  override async waitForGPU(): Promise<void> {
    await this.bootOps;
    if (this.initFailure !== undefined) throw this.initFailure;
    await super.waitForGPU();
  }
  override getContext(): never {
    return unsupported('WebGLRenderer.getContext: the renderer has no WebGL context').unwrap();
  }

  private canDraw(): boolean {
    if (this.initFailure !== undefined) throw this.initFailure;
    if (this.st.envErr !== undefined) throw this.st.envErr;
    return this.started && this.st.envPend === 0;
  }
  private tryDraw(fn: () => void): void {
    try {
      fn();
    } catch (error) {
      if (!(error instanceof ThreeCompatibilityError) || error.code !== 'renderer-not-ready')
        throw error;
    }
  }
  private runDraw(fn: () => void): void {
    if (this.info.autoReset) this.info.reset();
    this.tryDraw(fn);
    const counts = this.directRenderCounts();
    if (counts) {
      this.info.render.calls += counts.calls;
      this.info.render.triangles += counts.triangles;
    }
    if (this.getRenderTarget() === null) this.info.render.frame++;
  }
}
