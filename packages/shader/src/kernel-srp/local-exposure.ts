import { LOCAL_EXPOSURE_WGSL as code } from '../embedded-wgsl.js';
import {
  AUTO_EXPOSURE_DEFAULT_BIAS_EV,
  FAST_BLUR_THRESHOLD,
  gaussianBlurRadius,
} from './feature-keys.js';
import type {
  KernelGraphTextureHandle,
  KernelOwnedAssetApi,
  KernelRenderGraphBuilderLike,
  MutableKernelPipelineTargets,
} from './kernel-interfaces.js';
import type {
  BindingSetId,
  BufferId,
  KernelError,
  Result,
  ShaderProgramId,
} from './kernel-primitives.js';
import { ok } from './kernel-primitives.js';
import { resolveOutputPremultipliedAlpha } from './output-effects.js';
import type { KernelStandardGraphTopology } from './standard-graph-passes.js';
import {
  bindV2CandidateBuffer,
  resolveV2AutoExposureCandidate,
} from './standard-output-v2-passes.js';
import type { KernelStandardPipelineFrame as Frame } from './types.js';

export interface LocalExposureSettings {
  readonly highlightContrastScale: number;
  readonly shadowContrastScale: number;
  readonly detailStrength: number;
  readonly blurredLuminanceBlend: number;
  readonly blurredLuminanceKernelSizePercent: number;
  readonly middleGreyBias: number;
  /** Effective post-processing tier. Unbudgeted views keep the original radius threshold. */
  readonly blurTier?: 0 | 1 | 2 | 3 | 4 | undefined;
}

export function localExposureActive(
  s: LocalExposureSettings | undefined,
): s is LocalExposureSettings {
  return (
    s !== undefined &&
    (s.highlightContrastScale !== 1 || s.shadowContrastScale !== 1 || s.detailStrength !== 1) &&
    s.highlightContrastScale >= 0 &&
    s.highlightContrastScale <= 1 &&
    s.shadowContrastScale >= 0 &&
    s.shadowContrastScale <= 1 &&
    Number.isFinite(s.detailStrength) &&
    s.detailStrength >= 0 &&
    s.blurredLuminanceBlend >= 0 &&
    s.blurredLuminanceBlend <= 1 &&
    s.blurredLuminanceKernelSizePercent > 0 &&
    s.blurredLuminanceKernelSizePercent <= 100 &&
    Number.isFinite(s.middleGreyBias)
  );
}

export type LocalExposureStatus =
  | 'off'
  | 'invalid-settings'
  | 'unsupported-target'
  | 'unsupported-device'
  | 'resource-failed'
  | 'bilateral';

export function localExposureRoute(
  settings: LocalExposureSettings | undefined,
  host: Pick<
    import('./standard-renderer-pass-host.js').StandardRendererPassHost,
    | 'supportsCompute'
    | 'supportsScene4Bgl'
    | 'float16Filterable'
    | 'r16floatRenderable'
    | 'rgba16floatRenderable'
  >,
  format: GPUTextureFormat,
  post: boolean,
): LocalExposureStatus {
  if (
    !settings ||
    (settings.highlightContrastScale === 1 &&
      settings.shadowContrastScale === 1 &&
      settings.detailStrength === 1)
  )
    return 'off';
  if (!localExposureActive(settings)) return 'invalid-settings';
  if (!post || (format !== 'rgba16float' && format !== 'rg11b10ufloat'))
    return 'unsupported-target';
  if (
    !host.supportsCompute ||
    !host.supportsScene4Bgl ||
    !host.float16Filterable ||
    !host.r16floatRenderable ||
    !host.rgba16floatRenderable
  )
    return 'unsupported-device';
  return 'bilateral';
}

type Raster = 'reduce_color' | 'setup_log' | 'gaussian' | 'apply_local';
type Entry = Raster | 'build_grid';
export interface LocalExposureHandles {
  readonly shaders: Record<Entry, ShaderProgramId>;
  readonly grid: BufferId;
}
export function localExposureExtent(w: number, h: number) {
  const width = Math.ceil(w / 2),
    height = Math.ceil(h / 2);
  const x = Math.ceil(width / 64),
    y = Math.ceil(height / 64);
  return { width, height, x, y, bytes: x * y * 32 * 8 };
}

export class LocalExposureResources {
  status: LocalExposureStatus = 'off';
  active: LocalExposureHandles | undefined;

  prepareGraph<
    T extends { readonly topology: KernelStandardGraphTopology; readonly topoKey: string },
  >(
    base: T,
    host: import('./standard-renderer-pass-host.js').StandardRendererPassHost,
    input: Omit<import('./types.js').KernelStandardFrameInput, 'objects'>,
    features: readonly import('./kernel-interfaces.js').KernelRenderFeature<Frame>[],
    format: GPUTextureFormat,
  ): T {
    this.active = undefined;
    const local = input.camera.localExposure;
    this.status = localExposureRoute(
      local,
      host,
      format,
      input.camera.postProcessing !== false &&
        !input.compositeOnly &&
        !base.topology.directTargetOutput &&
        !features.some((f) => f.enabled !== false && f.replacesTonemap === true),
    );
    if (!local || this.status !== 'bilateral') return base;
    const w = base.topology.surfaceWidth ?? input.width;
    const h = base.topology.surfaceHeight ?? input.height;
    const resources = this.prepare(w, h);
    if (!resources.ok) {
      this.status = 'resource-failed';
      return base;
    }
    this.active = resources.value;
    // UE 5.9 GetBlurRadius and r.FastBlurThreshold switch the horizontal extent.
    const radius = gaussianBlurRadius(Math.ceil(w / 32), local.blurredLuminanceKernelSizePercent);
    const threshold = local.blurTier === undefined ? 7 : FAST_BLUR_THRESHOLD[local.blurTier];
    const mode = local.blurredLuminanceBlend === 0 ? 'grid' : radius >= threshold ? 'fast' : 'full';
    return {
      ...base,
      topology: { ...base.topology, localExposure: mode },
      topoKey: `${base.topoKey}:local-${mode}`,
    };
  }
  private current: LocalExposureHandles | undefined;
  private capacity = 0;
  constructor(private readonly assets: KernelOwnedAssetApi) {}
  prepare(w: number, h: number): Result<LocalExposureHandles, KernelError> {
    const { bytes } = localExposureExtent(w, h);
    if (this.current && this.capacity >= bytes) return ok(this.current);
    const grid = this.assets.createBuffer({
      size: bytes,
      usage: 0x80,
      label: 'local-exposure-grid',
    });
    if (!grid.ok) return grid;
    const shaders = this.current?.shaders ?? ({} as Record<Entry, ShaderProgramId>);
    if (!this.current) {
      for (const entry of [
        'build_grid',
        'reduce_color',
        'setup_log',
        'gaussian',
        'apply_local',
      ] as const) {
        const reg = this.assets.registerShaderProgram({
          code,
          layoutFamilyId: 0,
          label: `local-exposure-${entry}`,
          ...(entry === 'build_grid'
            ? { computeEntryPoint: entry }
            : {
                vertexEntryPoint: 'fullscreen',
                fragmentEntryPoint: entry,
                colorFormats: [
                  entry === 'gaussian' || entry === 'setup_log'
                    ? ('r16float' as const)
                    : ('rgba16float' as const),
                ],
              }),
        });
        if (!reg.ok) {
          for (const id of Object.values(shaders)) this.assets.destroyShaderProgram(id);
          this.assets.destroyBuffer(grid.value);
          return reg;
        }
        shaders[entry] = reg.value;
      }
    } else this.assets.destroyBuffer(this.current.grid);
    this.capacity = bytes;
    this.current = { grid: grid.value, shaders };
    return ok(this.current);
  }
  dispose() {
    this.status = 'off';
    this.active = undefined;
    if (!this.current) return;
    this.assets.destroyBuffer(this.current.grid);
    for (const id of Object.values(this.current.shaders)) this.assets.destroyShaderProgram(id);
    this.current = undefined;
    this.capacity = 0;
  }
}

function handles(frame: Frame): LocalExposureHandles {
  if (!frame.localExposure) throw new Error('Missing local exposure resources on an active graph');
  return frame.localExposure;
}
type Texture = KernelGraphTextureHandle;
export function addLocalExposurePasses(
  builder: KernelRenderGraphBuilderLike<Frame>,
  topology: KernelStandardGraphTopology,
  targets: MutableKernelPipelineTargets,
  half: Texture,
): Result<{ scene: Texture; bloom: Texture }, KernelError> {
  const w = topology.surfaceWidth ?? 1,
    h = topology.surfaceHeight ?? 1;
  const ext = localExposureExtent(w, h);
  const grid = builder.importBuffer('local-exposure-grid', (frame) => handles(frame).grid);
  if (!grid.ok) return grid;
  const ae = resolveV2AutoExposureCandidate(targets);
  const logWidth = Math.ceil(w / 32);
  function uniforms(frame: Frame, f: Float32Array) {
    const s = frame.camera.localExposure;
    if (!s) throw new Error('Missing local exposure settings on an active graph');
    f[0] = frame.oneOverPreExposure ?? 1;
    f[1] = frame.camera.exposure ?? 1;
    f[2] = s.middleGreyBias;
    f[3] =
      frame.camera.autoExposure?.compensationEv ??
      (frame.camera.autoExposure?.mode === 'auto' ? AUTO_EXPOSURE_DEFAULT_BIAS_EV : 0);
    f[4] = s.highlightContrastScale;
    f[5] = s.shadowContrastScale;
    f[6] = s.detailStrength;
    f[7] = s.blurredLuminanceBlend;
    f[8] = ext.width;
    f[9] = ext.height;
    f[12] = Math.min(31, gaussianBlurRadius(logWidth, s.blurredLuminanceKernelSizePercent));
    f[14] = resolveOutputPremultipliedAlpha(frame.camera) ? 1 : 0;
  }
  const gridParams = new Float32Array(16);
  let compute = 0;
  const meter = builder.addComputePass('local-exposure-grid-build', {
    textureReads: [half],
    bufferWrites: [grid.value],
    prepare(frame, res) {
      uniforms(frame, gridParams);
      const u = res.writeUniform(gridParams);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, half);
      compute = b
        .bindUniformSlice(1, u.offset, u.length)
        .bindBuffer(2, handles(frame).grid)
        .finish();
    },
    encode(pass, frame) {
      pass.dispatch(
        handles(frame).shaders.build_grid,
        compute as BindingSetId,
        0,
        0,
        ext.x,
        ext.y,
        1,
      );
    },
  });
  if (!meter.ok) return meter;
  const raster = (
    name: string,
    entry: Raster,
    src: Texture,
    width: number,
    height: number,
    blur?: Texture,
  ): Result<Texture, KernelError> => {
    const dst = builder.createTexture(`local-exposure-${name}`, {
      width,
      height,
      format: entry === 'gaussian' || entry === 'setup_log' ? 'r16float' : 'rgba16float',
    });
    if (!dst.ok) return dst;
    const params = new Float32Array(16);
    params[10] = width;
    params[11] = height;
    params[13] = name === 'blur-x' ? 1 : 0;
    let bg = 0;
    const pass = builder.addRasterPass(`local-exposure-${name}`, {
      reads: blur ? [src, blur] : [src],
      ...(entry === 'apply_local'
        ? {
            bufferReads:
              ae.bufferHandle === undefined ? [grid.value] : [grid.value, ae.bufferHandle],
          }
        : {}),
      colorAttachments: [
        { target: dst.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      ],
      prepare(frame, res) {
        const b = res.beginBindingSet();
        res.bindTexture(b, 0, src);
        if (entry !== 'reduce_color') {
          uniforms(frame, params);
          const u = res.writeUniform(params);
          b.bindUniformSlice(1, u.offset, u.length);
        }
        if (entry === 'apply_local') {
          bindV2CandidateBuffer(b, frame, res, ae);
          b.bindBuffer(4, handles(frame).grid);
          // The grid-only path keeps the binding layout but never samples slot 5.
          res.bindTexture(b, 5, blur ?? src);
        }
        b.bindSampler(6, frame.postSampler);
        bg = b.finish();
      },
      encode(pass, frame) {
        pass.drawFullscreen(handles(frame).shaders[entry], bg as BindingSetId);
      },
    });
    return pass.ok ? dst : pass;
  };
  let blur: Texture | undefined;
  if (topology.localExposure !== 'grid') {
    let source = half;
    for (const factor of [4, 8, 16]) {
      const down = raster(
        `down-${factor}`,
        'reduce_color',
        source,
        Math.ceil(w / factor),
        Math.ceil(h / factor),
      );
      if (!down.ok) return down;
      source = down.value;
    }
    const height = Math.ceil(h / 32);
    const log = raster('log', 'setup_log', source, logWidth, height);
    if (!log.ok) return log;
    const x = raster(
      'blur-x',
      'gaussian',
      log.value,
      topology.localExposure === 'fast' ? Math.ceil(logWidth / 2) : logWidth,
      height,
    );
    if (!x.ok) return x;
    const y = raster('blur-y', 'gaussian', x.value, logWidth, height);
    if (!y.ok) return y;
    blur = y.value;
  }
  const scene = raster('scene', 'apply_local', targets.currentColor, w, h, blur);
  if (!scene.ok) return scene;
  if (!topology.bloomEnabled) return ok({ scene: scene.value, bloom: half });
  const bloom = raster('bloom', 'apply_local', half, ext.width, ext.height, blur);
  return bloom.ok ? ok({ scene: scene.value, bloom: bloom.value }) : bloom;
}
