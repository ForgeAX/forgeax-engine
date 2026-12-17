import {
  type BindingSetId,
  type KernelError,
  type KernelGraphTextureHandle,
  type KernelOwnedAssetApi,
  type KernelStandardSceneRenderer,
  ok,
  type Result,
  type ShaderProgramId,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { LIGHT_TEXTURE_RESAMPLE_RASTER_WGSL } from '@forgeax/engine-shader';
import { mipDimension, type TextureAsset } from '@forgeax/engine-types';
import { COOKIE_MIP_LEVEL_COUNT, COOKIE_SLICE_SIZE } from '../prepare/extended-lighting/resources';

const FEATURE = 'light-cookie-resample';

interface ResampleJob {
  readonly source: TextureId;
  readonly asset: TextureAsset;
  readonly slice: number;
}

/**
 * Reconstructs the published linear cookie chain from a compressed texture, as passes of the
 * frame that first needs it. Each level writes a float texture for the next reduction and the
 * normalised level of the cookie slice.
 */
export class KernelIdLightCookieResampler {
  private program: ShaderProgramId | undefined;
  private readonly jobs: ResampleJob[] = [];
  private changed = false;
  private installed = false;

  constructor(
    private readonly assets: KernelOwnedAssetApi,
    private readonly renderer: KernelStandardSceneRenderer,
  ) {}

  /** Schedules `asset` into `slice` of the cookie array for the next frame. */
  queue(source: TextureId, asset: TextureAsset, slice: number): boolean {
    if (this.program === undefined) {
      const program = this.assets.registerShaderProgram({
        label: 'light-texture-resample',
        code: LIGHT_TEXTURE_RESAMPLE_RASTER_WGSL,
        vertexEntryPoint: 'light_texture_fullscreen',
        fragmentEntryPoint: 'light_texture_resample_fragment',
        layoutFamilyId: 0,
        // Level 0 reads only the source and the others only the previous level.
        bindGroupLayouts: [
          [
            { binding: 0, buffer: { type: 'uniform' } },
            { binding: 1, texture: { sampleType: 'unfilterable-float' } },
            { binding: 2, texture: { sampleType: 'unfilterable-float' } },
          ],
        ],
        colorFormats: ['rgba32float', 'rgba8unorm'],
        cullMode: 'none',
      });
      if (!program.ok) return false;
      this.program = program.value;
    }
    const pending = this.jobs.findIndex((job) => job.slice === slice);
    if (pending >= 0) this.jobs.splice(pending, 1);
    this.jobs.push({ source, asset, slice });
    this.changed = true;
    return true;
  }

  /** Installs the passes of the queued jobs; `cookies` is the array they write. */
  prepareFrame(cookies: TextureId): void {
    if (!this.changed) return;
    this.remove();
    const program = this.program;
    if (program === undefined) return;
    const jobs = this.jobs.slice();
    const result = this.renderer.registerFeature({
      name: FEATURE,
      stage: 'before-scene',
      install: (builder): Result<void, KernelError> => {
        const target = builder.importTexture(
          `${FEATURE}/cookies`,
          {
            format: 'rgba8unorm',
            width: COOKIE_SLICE_SIZE,
            height: COOKIE_SLICE_SIZE,
            mipLevelCount: COOKIE_MIP_LEVEL_COUNT,
          },
          () => cookies,
        );
        if (!target.ok) return target;
        // One float texture per level: a pass may not sample the texture it renders to.
        const levels: KernelGraphTextureHandle[] = [];
        for (let level = 0; level < COOKIE_MIP_LEVEL_COUNT; level++) {
          const size = mipDimension(COOKIE_SLICE_SIZE, level);
          const floating = builder.createTexture(`${FEATURE}/level-${level}`, {
            format: 'rgba32float',
            width: size,
            height: size,
          });
          if (!floating.ok) return floating;
          levels.push(floating.value);
        }
        for (const [index, job] of jobs.entries()) {
          const { width, height } = job.asset.shape.extent;
          const source = builder.importTexture(
            `${FEATURE}/source-${index}`,
            { format: job.asset.format as GPUTextureFormat, width, height },
            () => job.source,
          );
          if (!source.ok) return source;
          for (let level = 0; level < COOKIE_MIP_LEVEL_COUNT; level++) {
            const floating = levels[level];
            const previous = level === 0 ? source.value : levels[level - 1];
            if (floating === undefined || previous === undefined) continue;
            const params = new Uint32Array(8);
            params[0] = width;
            params[1] = height;
            params[2] =
              job.asset.format.startsWith('bc4-') || job.asset.format.startsWith('eac-r11') ? 1 : 0;
            params[3] = level;
            params[6] = mipDimension(COOKIE_SLICE_SIZE, level);
            let bindings: BindingSetId | 0 = 0;
            const added = builder.addRasterPass(`${FEATURE}/slice-${job.slice}/mip-${level}`, {
              colorAttachments: [
                { target: floating, loadOp: 'clear', storeOp: 'store' },
                {
                  target: target.value,
                  mipLevel: level,
                  arrayLayer: job.slice,
                  loadOp: 'clear',
                  storeOp: 'store',
                },
              ],
              reads: [source.value, previous],
              prepare: (_frame, resources) => {
                const uniform = resources.writeUniform(params);
                const set = resources.beginBindingSet();
                set.bindUniformSlice(0, uniform.offset, uniform.length);
                resources.bindTexture(set, 1, source.value);
                resources.bindTexture(set, 2, previous);
                bindings = set.finish();
              },
              encode: (pass) => pass.drawFullscreen(program, bindings),
            });
            if (!added.ok) return added;
          }
        }
        return ok(undefined);
      },
    });
    this.installed = result.ok;
    this.changed = !result.ok;
  }

  /** The frame carrying the queued passes was submitted. */
  submitted(): void {
    if (!this.installed) return;
    this.jobs.length = 0;
    this.remove();
  }

  private remove(): void {
    if (!this.installed) return;
    this.renderer.unregisterFeature(FEATURE);
    this.installed = false;
  }

  dispose(): void {
    this.remove();
    if (this.program !== undefined) this.assets.destroyShaderProgram(this.program);
    this.program = undefined;
    this.jobs.length = 0;
  }
}
