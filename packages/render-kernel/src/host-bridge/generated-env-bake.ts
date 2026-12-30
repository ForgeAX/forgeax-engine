// 100% GPU `before-scene` RenderGraph baker for `Skylight.generatedEquirect` and
// `SkyboxBackground.generatedEquirect` (`GpuTextureAsset` 2D HDR equirectangular maps).
//
// Executes strictly after `FEATURE_GPU_TEXTURE_BAKE` on the same GPU command buffer so
// Frame 1 renders with a fully populated 6-layer `rgba16float` PMREM cubemap (mips 0..specMaxMip
// filtered importance-sampled GGX specular + mip irrMip cosine diffuse irradiance) and 2D CubeUV
// prefilter atlas, with zero CPU readback and zero WebGL2 texture feedback loops.

import { RENDER_GPU_TEXTURE_WGSL_ASSETS as RENDER_WGSL_ASSETS } from '@forgeax/engine-shader/internal/render-assets-gpu-texture';
import {
  type BindingSetId,
  type KernelAssetApi,
  type KernelError,
  type KernelGraphTextureHandle,
  type KernelOwnedAssetApi,
  type KernelRenderFeature,
  type KernelRenderGraphBuilderLike,
  type KernelStandardPipelineFrame,
  ok,
  type Result,
  type SamplerId,
  type ShaderProgramId,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  type TextureId,
} from '../core-index.js';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_COPY_SRC,
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from './contracts/gpu-texture-usage.js';
import { FEATURE_GPU_TEXTURE_BAKE } from './gpu-texture-sync.js';
import { pmremExtent } from './pmrem.js';

export const FEATURE_GENERATED_ENV_BAKE = 'kernel.generated-env-bake';

const GPU_TEX_USAGE_CUBE_SCRATCH =
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT |
  GPU_TEXTURE_USAGE_TEXTURE_BINDING |
  GPU_TEXTURE_USAGE_COPY_SRC |
  GPU_TEXTURE_USAGE_COPY_DST;

const EQUIRECT_TO_CUBE_WGSL = RENDER_WGSL_ASSETS['ecs/gpu-texture/env-equirect-to-cube'];
const CUBE_PREFILTER_WGSL = RENDER_WGSL_ASSETS['ecs/gpu-texture/env-cube-prefilter'];
const CUBE_TO_PMREM2D_WGSL = RENDER_WGSL_ASSETS['ecs/gpu-texture/env-cube-to-pmrem2d'];

export interface GeneratedEnvBakeJob {
  readonly key: number;
  readonly srcTextureId: TextureId;
  readonly srcWidth: number;
  readonly srcHeight: number;
  readonly cubeTextureId: TextureId;
  readonly prefilter2dTextureId: TextureId | undefined;
  readonly faceSize: number;
  readonly mipCount: number;
}

export interface GeneratedEnvBakeHostLike {
  readonly rgba16floatRenderable?: boolean | undefined;
  installKernelFeature(
    feature: KernelRenderFeature<KernelStandardPipelineFrame>,
  ): Result<void, KernelError>;
  uninstallKernelFeature?(name: string): boolean;
}

interface BakePrograms {
  readonly format: GPUTextureFormat;
  readonly equirectToCube: ShaderProgramId;
  readonly cubePrefilter: ShaderProgramId;
  readonly cubeToPmrem2d: ShaderProgramId;
  readonly equirectSampler: SamplerId;
  readonly cubeSampler: SamplerId;
}

function pmremTileRoughness(mip: number, maxMip: number): number {
  if (mip >= maxMip) return 0;
  if (mip <= -1) return Math.min(1, Math.max(0.8, 1 - (mip + 2) / 5));
  if (mip <= 2) return 0.8 - (mip + 1) / 7.5;
  if (mip <= 3) return 0.4 - (mip - 2) * 0.095;
  if (mip <= 4) return 0.305 - (mip - 3) * 0.095;
  return Math.max(0, Math.min(0.21, 2 ** (-mip * 0.5) / 1.16));
}

function specularRoughnessForMip(mip: number, specMaxMip: number): number {
  if (mip <= 0) return 0;
  const t = specMaxMip > 0 ? mip / specMaxMip : 1;
  return t >= 1 ? 1 : (1.7 - Math.sqrt(Math.max(2.89 - 2.8 * t, 0))) / 1.4;
}

type BakeBuilder = KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;

function addEquirectToRawCubePasses(
  builder: BakeBuilder,
  prefix: string,
  srcTex: KernelGraphTextureHandle,
  rawCube: KernelGraphTextureHandle,
  faceSize: number,
  programs: BakePrograms,
): Result<void, KernelError> {
  for (let face = 0; face < 6; face++) {
    const params = new Float32Array([face, faceSize, 0, 0]);
    let bindingSet: BindingSetId | 0 = 0;
    const res = builder.addRasterPass(`${prefix}/eq2cube-f${face}`, {
      reads: [srcTex],
      colorAttachments: [
        {
          target: rawCube,
          mipLevel: 0,
          arrayLayer: face,
          loadOp: 'clear',
          storeOp: 'store',
          clearColor: [0, 0, 0, 1],
        },
      ],
      prepare: (_frame, resources) => {
        const slice = resources.writeUniform(params);
        const b = resources.beginBindingSet();
        b.bindUniformSlice(0, slice.offset, slice.length);
        resources.bindTexture(b, 1, srcTex);
        b.bindSampler(2, programs.equirectSampler);
        bindingSet = b.finish();
      },
      encode: (pass) => pass.drawFullscreen(programs.equirectToCube, bindingSet),
    });
    if (!res.ok) return res;
  }
  return builder.addMipGenPass(`${prefix}/raw-mips`, rawCube);
}

function addCubePrefilterPasses(
  builder: BakeBuilder,
  prefix: string,
  rawCube: KernelGraphTextureHandle,
  dstCube: KernelGraphTextureHandle,
  faceSize: number,
  mipCount: number,
  rawMaxMip: number,
  programs: BakePrograms,
): Result<void, KernelError> {
  const specMaxMip = Math.max(0, mipCount - 2);
  const irrMip = mipCount - 1;
  for (let mip = 0; mip < mipCount; mip++) {
    const dstSize = Math.max(1, faceSize >> mip);
    const roughness = mip === irrMip ? -1.0 : specularRoughnessForMip(mip, specMaxMip);
    for (let face = 0; face < 6; face++) {
      const params = new Float32Array([face, roughness, dstSize, rawMaxMip]);
      let bindingSet: BindingSetId | 0 = 0;
      const res = builder.addRasterPass(`${prefix}/pf-m${mip}-f${face}`, {
        reads: [rawCube],
        colorAttachments: [
          {
            target: dstCube,
            mipLevel: mip,
            arrayLayer: face,
            loadOp: 'clear',
            storeOp: 'store',
            clearColor: [0, 0, 0, 1],
          },
        ],
        prepare: (_frame, resources) => {
          const slice = resources.writeUniform(params);
          const b = resources.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          b.bindTextureView(1, resources.texture(rawCube), { dimension: 'cube' });
          b.bindSampler(2, programs.cubeSampler);
          bindingSet = b.finish();
        },
        encode: (pass) => pass.drawFullscreen(programs.cubePrefilter, bindingSet),
      });
      if (!res.ok) return res;
    }
  }
  return ok(undefined);
}

function addCubeToPmrem2dPass(
  builder: BakeBuilder,
  prefix: string,
  dstCube: KernelGraphTextureHandle,
  pf2dTex: KernelGraphTextureHandle,
  faceSize: number,
  mipCount: number,
  programs: BakePrograms,
): Result<void, KernelError> {
  const specMaxMip = Math.max(0, mipCount - 2);
  const baseSize = Math.max(64, Math.min(512, faceSize));
  const maxCubeUvMip = Math.round(Math.log2(baseSize));
  interface TileSpec {
    readonly x: number;
    readonly y: number;
    readonly size: number;
    readonly params: Float32Array;
  }
  const tiles: TileSpec[] = [];
  for (let mip = maxCubeUvMip; mip >= -2; mip--) {
    const tileSize = Math.round(2 ** Math.max(mip, 4));
    const originX = Math.round(Math.max(4 - mip, 0) * 48);
    const originY = Math.round(4 * (baseSize - tileSize));
    const roughness = pmremTileRoughness(mip, maxCubeUvMip);
    const specMip = Math.max(
      0,
      Math.min(specMaxMip, roughness * (1.7 - 0.7 * roughness) * specMaxMip),
    );
    for (let face = 0; face < 6; face++) {
      const tx = originX + (face % 3) * tileSize;
      const ty = originY + Math.floor(face / 3) * tileSize;
      tiles.push({
        x: tx,
        y: ty,
        size: tileSize,
        params: new Float32Array([face, specMip, tx, ty, tileSize, 0, 0, 0]),
      });
    }
  }
  const bindings: (BindingSetId | 0)[] = new Array(tiles.length).fill(0);
  return builder.addRasterPass(`${prefix}/cube-to-pmrem2d`, {
    reads: [dstCube],
    colorAttachments: [
      {
        target: pf2dTex,
        mipLevel: 0,
        arrayLayer: 0,
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [0, 0, 0, 1],
      },
    ],
    prepare: (_frame, resources) => {
      for (let i = 0; i < tiles.length; i++) {
        const tile = tiles[i] as TileSpec;
        const slice = resources.writeUniform(tile.params);
        const b = resources.beginBindingSet();
        b.bindUniformSlice(0, slice.offset, slice.length);
        b.bindTextureView(1, resources.texture(dstCube), { dimension: 'cube' });
        b.bindSampler(2, programs.cubeSampler);
        bindings[i] = b.finish();
      }
    },
    encode: (pass) => {
      pass.setShaderPipeline(programs.cubeToPmrem2d);
      for (let i = 0; i < tiles.length; i++) {
        const tile = tiles[i] as TileSpec;
        const bs = bindings[i] as BindingSetId;
        pass.setBindGroup(0, bs);
        pass.setViewport(tile.x, tile.y, tile.size, tile.size, 0, 1);
        pass.setScissor(tile.x, tile.y, tile.size, tile.size);
        pass.draw(3);
      }
    },
  });
}

function installSingleJob(
  builder: BakeBuilder,
  job: GeneratedEnvBakeJob,
  rawCubeTextureId: TextureId,
  programs: BakePrograms,
): Result<void, KernelError> {
  const prefix = `gen-env-bake-${job.key}`;
  const rawMipCount = Math.floor(Math.log2(job.faceSize)) + 1;
  const srcRes = builder.importTexture(
    `${prefix}/src`,
    {
      format: programs.format,
      width: Math.max(1, job.srcWidth),
      height: Math.max(1, job.srcHeight),
      dimension: '2d',
      arrayLayerCount: 1,
      mipLevelCount: 1,
    },
    () => job.srcTextureId,
  );
  if (!srcRes.ok) return srcRes;
  const rawRes = builder.importTexture(
    `${prefix}/raw-cube`,
    {
      format: programs.format,
      width: job.faceSize,
      height: job.faceSize,
      dimension: '2d',
      arrayLayerCount: 6,
      mipLevelCount: rawMipCount,
    },
    () => rawCubeTextureId,
  );
  if (!rawRes.ok) return rawRes;
  const dstRes = builder.importTexture(
    `${prefix}/dst-cube`,
    {
      format: programs.format,
      width: job.faceSize,
      height: job.faceSize,
      dimension: '2d',
      arrayLayerCount: 6,
      mipLevelCount: job.mipCount,
    },
    () => job.cubeTextureId,
  );
  if (!dstRes.ok) return dstRes;

  const eqRes = addEquirectToRawCubePasses(
    builder,
    prefix,
    srcRes.value,
    rawRes.value,
    job.faceSize,
    programs,
  );
  if (!eqRes.ok) return eqRes;
  const pfRes = addCubePrefilterPasses(
    builder,
    prefix,
    rawRes.value,
    dstRes.value,
    job.faceSize,
    job.mipCount,
    rawMipCount - 1,
    programs,
  );
  if (!pfRes.ok) return pfRes;

  if (job.prefilter2dTextureId !== undefined) {
    const pf2dBaseSize = Math.max(64, Math.min(512, job.faceSize));
    const ext = pmremExtent(pf2dBaseSize);
    const pf2dRes = builder.importTexture(
      `${prefix}/pmrem2d`,
      {
        format: programs.format,
        width: ext.width,
        height: ext.height,
        dimension: '2d',
        arrayLayerCount: 1,
        mipLevelCount: 1,
      },
      () => job.prefilter2dTextureId as TextureId,
    );
    if (!pf2dRes.ok) return pf2dRes;
    const atlasRes = addCubeToPmrem2dPass(
      builder,
      prefix,
      dstRes.value,
      pf2dRes.value,
      pf2dBaseSize,
      job.mipCount,
      programs,
    );
    if (!atlasRes.ok) return atlasRes;
  }
  return ok(undefined);
}

/** Manages one-shot `before-scene` GPU projection + PMREM prefiltering for generated equirects. */
export class GeneratedEnvBakeRunner {
  private programs: BakePrograms | undefined;
  private readonly pending = new Map<number, GeneratedEnvBakeJob>();
  private readonly scratchRawCubes = new Map<number, TextureId>();
  private pendingChanged = false;
  private featureInstalled = false;

  enqueue(job: GeneratedEnvBakeJob): void {
    this.pending.set(job.key, job);
    this.pendingChanged = true;
  }

  private ensurePrograms(
    assets: KernelAssetApi & KernelOwnedAssetApi,
    format: GPUTextureFormat,
  ): BakePrograms | undefined {
    if (this.programs !== undefined && this.programs.format === format) return this.programs;
    this.destroyPrograms(assets);
    const eq = assets.registerShaderProgram({
      code: EQUIRECT_TO_CUBE_WGSL,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [format],
      colorTargets: [{ format }],
      label: 'ecs.gen-env.eq2cube',
    });
    if (!eq.ok) return undefined;
    const pf = assets.registerShaderProgram({
      code: CUBE_PREFILTER_WGSL,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [format],
      colorTargets: [{ format }],
      label: 'ecs.gen-env.prefilter',
    });
    if (!pf.ok) {
      assets.destroyShaderProgram(eq.value);
      return undefined;
    }
    const p2d = assets.registerShaderProgram({
      code: CUBE_TO_PMREM2D_WGSL,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [format],
      colorTargets: [{ format }],
      label: 'ecs.gen-env.cube2pmrem2d',
    });
    if (!p2d.ok) {
      assets.destroyShaderProgram(eq.value);
      assets.destroyShaderProgram(pf.value);
      return undefined;
    }
    const eqSmp = assets.createSampler({
      label: 'ecs.gen-env.eq-sampler',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      addressModeU: 'repeat',
      addressModeV: 'clamp-to-edge',
      addressModeW: 'clamp-to-edge',
    });
    const cubeSmp = assets.createSampler({
      label: 'ecs.gen-env.cube-sampler',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      addressModeW: 'clamp-to-edge',
    });
    if (!eqSmp.ok || !cubeSmp.ok) {
      if (eqSmp.ok) assets.destroySampler(eqSmp.value);
      if (cubeSmp.ok) assets.destroySampler(cubeSmp.value);
      assets.destroyShaderProgram(eq.value);
      assets.destroyShaderProgram(pf.value);
      assets.destroyShaderProgram(p2d.value);
      return undefined;
    }
    this.programs = {
      format,
      equirectToCube: eq.value,
      cubePrefilter: pf.value,
      cubeToPmrem2d: p2d.value,
      equirectSampler: eqSmp.value,
      cubeSampler: cubeSmp.value,
    };
    return this.programs;
  }

  prepareFrame(assets: KernelAssetApi & KernelOwnedAssetApi, host: GeneratedEnvBakeHostLike): void {
    if (!this.pendingChanged || this.pending.size === 0) return;
    this.removeFeature(host);
    const format: GPUTextureFormat =
      host.rgba16floatRenderable === false ? 'rgba8unorm' : 'rgba16float';
    const formatCode =
      format === 'rgba16float' ? TEXTURE_FORMAT_RGBA16_FLOAT : TEXTURE_FORMAT_RGBA8_UNORM;
    const programs = this.ensurePrograms(assets, format);
    if (programs === undefined) return;
    const jobs = Array.from(this.pending.values());
    const pairs: { readonly job: GeneratedEnvBakeJob; readonly rawCubeId: TextureId }[] = [];
    for (const job of jobs) {
      let rawCubeId = this.scratchRawCubes.get(job.key);
      if (rawCubeId === undefined) {
        const rawMipCount = Math.floor(Math.log2(job.faceSize)) + 1;
        const created = assets.createTexture({
          width: job.faceSize,
          height: job.faceSize,
          format: formatCode,
          usage: GPU_TEX_USAGE_CUBE_SCRATCH,
          mipLevelCount: rawMipCount,
          arrayLayerCount: 6,
          textureBindingViewDimension: 'cube',
          label: `ecs.gen-env.raw.${job.key}`,
        });
        if (!created.ok) return;
        rawCubeId = created.value;
        this.scratchRawCubes.set(job.key, rawCubeId);
      }
      pairs.push({ job, rawCubeId });
    }
    const installed = host.installKernelFeature({
      name: FEATURE_GENERATED_ENV_BAKE,
      stage: 'before-scene',
      after: [FEATURE_GPU_TEXTURE_BAKE],
      install: (builder) => {
        for (const pair of pairs) {
          const res = installSingleJob(builder, pair.job, pair.rawCubeId, programs);
          if (!res.ok) return res;
        }
        return ok(undefined);
      },
    });
    this.featureInstalled = installed.ok;
    this.pendingChanged = !installed.ok;
  }

  notifyFrameSubmitted(assets: KernelOwnedAssetApi, host: GeneratedEnvBakeHostLike): void {
    if (!this.featureInstalled) return;
    this.pending.clear();
    this.removeFeature(host);
    for (const texId of this.scratchRawCubes.values()) assets.destroyTexture(texId);
    this.scratchRawCubes.clear();
  }

  private removeFeature(host: GeneratedEnvBakeHostLike): void {
    if (!this.featureInstalled) return;
    host.uninstallKernelFeature?.(FEATURE_GENERATED_ENV_BAKE);
    this.featureInstalled = false;
  }

  private destroyPrograms(assets: KernelOwnedAssetApi): void {
    if (this.programs === undefined) return;
    assets.destroyShaderProgram(this.programs.equirectToCube);
    assets.destroyShaderProgram(this.programs.cubePrefilter);
    assets.destroyShaderProgram(this.programs.cubeToPmrem2d);
    assets.destroySampler(this.programs.equirectSampler);
    assets.destroySampler(this.programs.cubeSampler);
    this.programs = undefined;
  }

  dispose(assets: KernelOwnedAssetApi, host?: GeneratedEnvBakeHostLike): void {
    if (host !== undefined) this.removeFeature(host);
    else this.featureInstalled = false;
    this.pending.clear();
    this.pendingChanged = false;
    for (const texId of this.scratchRawCubes.values()) assets.destroyTexture(texId);
    this.scratchRawCubes.clear();
    this.destroyPrograms(assets);
  }
}
