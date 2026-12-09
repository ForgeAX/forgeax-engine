// Physical thin-lens Depth of Field (Diaphragm DoF) KernelRenderFeature.
// Consumes the single authoritative WGSL shaders (`DEPTH_OF_FIELD_WGSL`,
// `DEPTH_OF_FIELD_MSAA_WGSL`) from `@forgeax/engine-shader` and runs on
// `stage: 'after-transparent'` (strictly before TAA/TSR `'before-post'`) so
// temporal antialiasing / super-resolution resolves the pre-tonemap bokeh.

import {
  DEPTH_OF_FIELD_MSAA_WGSL,
  DEPTH_OF_FIELD_TILES_WGSL,
  DEPTH_OF_FIELD_WGSL,
} from '@forgeax/engine-shader';
import type { KernelOwnedAssetApi } from '../../contract.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type {
  KernelGraphTextureHandle,
  KernelRenderFeature,
  KernelRenderFeatureStage,
} from '../../graph/types.js';
import type { BindingSetId, BufferId, SamplerId, ShaderProgramId } from '../../handles.js';
import { resolveRenderScaledExtent } from '../math.js';
import type { KernelStandardDepthOfFieldInput, KernelStandardPipelineFrame } from '../types.js';

const GPU_BUF_UNIFORM = 0x40;
const GPU_BUF_COPY_DST = 0x08;
const GPU_BUF_COPY_SRC = 0x04;
const UNIFORM_RW_USAGE = GPU_BUF_UNIFORM | GPU_BUF_COPY_DST | GPU_BUF_COPY_SRC;
const DOF_PARAMS_BYTES = 64;
const DOF_TILE_SIZE = 16;

export type DepthOfFieldBlurSide = 'both' | 'near' | 'far';

export interface DepthOfFieldKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly blurSide?: DepthOfFieldBlurSide | undefined;
  readonly isMsaaDepth?: boolean | undefined;
  readonly outputWidth?: number | undefined;
  readonly outputHeight?: number | undefined;
  readonly supportsCompute?: boolean | undefined;
}

export interface DepthOfFieldKernelInspection {
  readonly enabled: boolean;
  readonly status: 'active' | 'off';
  readonly blurSide: DepthOfFieldBlurSide;
  readonly passCount: number;
  readonly outputExtent: { readonly width: number; readonly height: number };
  readonly workExtent: { readonly width: number; readonly height: number };
  readonly passNames: readonly string[];
}

export interface DepthOfFieldKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly featureName: string;
  /**
   * Synchronize graph-level DoF topology (blur side, MSAA depth, scene extent).
   * Returns `true` if the render graph needs recompilation.
   */
  configureTopology(next: {
    readonly blurSide: DepthOfFieldBlurSide;
    readonly isMsaaDepth: boolean;
    readonly outputWidth: number;
    readonly outputHeight: number;
  }): boolean;
  /** Report the real GPU DoF inspection snapshot for the last compiled/executed configuration. */
  inspect(enabled: boolean): DepthOfFieldKernelInspection;
  dispose(): void;
}

function resolveDofSceneExtent(
  surfaceWidth: number,
  surfaceHeight: number,
  renderScale: number | undefined,
): { readonly width: number; readonly height: number } {
  return resolveRenderScaledExtent(surfaceWidth, surfaceHeight, renderScale);
}

function packFallbackDofBytes(
  dof: KernelStandardDepthOfFieldInput,
  outputWidth: number,
  outputHeight: number,
): Uint8Array {
  if (dof.uboBytes.byteLength === DOF_PARAMS_BYTES) return dof.uboBytes;
  const f = new Float32Array(16);
  const focus = Math.max(1e-3, dof.focusDistance);
  const focal = Math.max(1e-4, dof.focalLength);
  const fStop = Math.max(0.1, dof.fStop);
  const sensor = Math.max(1e-4, dof.sensorHeight);
  const sideCode = dof.blurSide === 'near' ? 1 : dof.blurSide === 'far' ? 2 : 0;
  const qualCode = dof.quality === 'low' ? 0 : dof.quality === 'high' ? 2 : 1;
  const denom = Math.max(1e-6, focus - focal);
  const cocCoeff = ((focal * focal) / (fStop * denom)) * (outputHeight / sensor);
  f.set([
    focus,
    fStop,
    sensor,
    focal,
    outputHeight,
    dof.maxRadiusPixels,
    sideCode,
    qualCode,
    dof.near,
    dof.far,
    outputWidth,
    0,
    cocCoeff,
    0,
    0,
    0,
  ]);
  return new Uint8Array(f.buffer);
}

/**
 * Constructs the physical multi-pass Depth of Field `KernelRenderFeature`.
 * Runs CoC -> Tile Radius -> Tile Influence -> Prefilter (Near/Far) -> Gather -> Composite
 * directly on GPU using `@forgeax/engine-shader` WGSL entry points.
 */
export function createDepthOfFieldKernelFeature(
  assets: KernelOwnedAssetApi,
  options: DepthOfFieldKernelFeatureOptions = {},
): Result<DepthOfFieldKernelFeatureHandle, KernelError> {
  const name = options.name ?? 'kernel.depth-of-field';
  const stage: KernelRenderFeatureStage = options.stage ?? 'after-transparent';
  const hdrFormat: GPUTextureFormat = options.hdrFormat ?? 'rgba16float';
  const useComputeTiles = options.supportsCompute === true;

  let activeSide: DepthOfFieldBlurSide = options.blurSide ?? 'both';
  let activeMsaa = options.isMsaaDepth === true;
  let activeWidth = Math.max(1, options.outputWidth ?? 1);
  let activeHeight = Math.max(1, options.outputHeight ?? 1);

  const uboRes = assets.createBuffer(
    { size: DOF_PARAMS_BYTES, usage: UNIFORM_RW_USAGE, label: `${name}.params` },
    new Uint8Array(DOF_PARAMS_BYTES),
  );
  if (!uboRes.ok) return uboRes;
  const uboBuf: BufferId = uboRes.value;

  const samplerRes = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'nearest',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    label: `${name}.linear-sampler`,
  });
  if (!samplerRes.ok) {
    assets.destroyBuffer(uboBuf);
    return samplerRes;
  }
  const linearSampler: SamplerId = samplerRes.value;

  const shaderCache = new Map<string, ShaderProgramId>();
  const ensureShader = (
    key: string,
    code: string,
    fragmentEntryPoint: string,
    colorFormats: readonly GPUTextureFormat[],
  ): ShaderProgramId | 0 => {
    const cached = shaderCache.get(key);
    if (cached !== undefined) return cached;
    const res = assets.registerShaderProgram({
      code,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint,
      layoutFamilyId: 0,
      colorFormats,
      label: `${name}.${key}`,
    });
    if (!res.ok) return 0;
    shaderCache.set(key, res.value);
    return res.value;
  };

  const ensureComputeShader = (
    key: string,
    code: string,
    entryPoint: string,
  ): ShaderProgramId | 0 => {
    const cached = shaderCache.get(key);
    if (cached !== undefined) return cached;
    const res = assets.registerShaderProgram({
      code,
      computeEntryPoint: entryPoint,
      layoutFamilyId: 0,
      label: `${name}.${key}`,
    });
    if (!res.ok) return 0;
    shaderCache.set(key, res.value);
    return res.value;
  };

  let lastPassNames: readonly string[] = [];

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name,
    stage,
    // Samples `sceneColor` and writes `dof-composite-out`.
    samplesSceneColorOnly: true,
    after: ['kernel.oit', 'kernel.vfx', 'kernel.volumetric-fog', 'kernel.water-advanced'],
    before: ['standard-light-shafts', 'kernel.debug-draw'],
    install(builder, targets) {
      if (targets.sceneDepth === undefined) return ok(undefined);
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const depthView = builder.view(targets.sceneDepth, { aspect: 'depth-only' });

      const side = activeSide;
      const useNear = side === 'near' || side === 'both';
      const useFar = side === 'far' || side === 'both';
      const msaa = activeMsaa;
      const wgsl = msaa ? DEPTH_OF_FIELD_MSAA_WGSL : DEPTH_OF_FIELD_WGSL;
      const msaaKey = msaa ? 'msaa' : '1x';

      const outW = activeWidth;
      const outH = activeHeight;
      const workW = Math.max(1, Math.ceil(outW / 2));
      const workH = Math.max(1, Math.ceil(outH / 2));
      const tileW = Math.max(1, Math.ceil(outW / DOF_TILE_SIZE));
      const tileH = Math.max(1, Math.ceil(outH / DOF_TILE_SIZE));

      const cocShader = ensureShader(`coc:${msaaKey}`, wgsl, 'fs_coc', ['rgba16float']);
      const reduceTilesCompute = useComputeTiles
        ? ensureComputeShader('tiles-reduce', DEPTH_OF_FIELD_TILES_WGSL, 'reduce_tiles')
        : 0;
      const expandTilesCompute = useComputeTiles
        ? ensureComputeShader('tiles-expand', DEPTH_OF_FIELD_TILES_WGSL, 'expand_tiles')
        : 0;
      const tileRadiusShader = useComputeTiles
        ? 0
        : ensureShader('tile-radius', DEPTH_OF_FIELD_WGSL, 'fs_tile_radius', ['rgba8unorm']);
      const tileInfShader = useComputeTiles
        ? 0
        : ensureShader('tile-influence', DEPTH_OF_FIELD_WGSL, 'fs_tile_influence', ['rgba8unorm']);
      const prefilterNearShader = useNear
        ? ensureShader(`prefilter-near:${msaaKey}`, wgsl, 'fs_prefilter_near', [
            hdrFormat,
            'rgba16float',
          ])
        : 0;
      const prefilterFarShader = useFar
        ? ensureShader(`prefilter-far:${msaaKey}`, wgsl, 'fs_prefilter_far', [
            hdrFormat,
            'rgba16float',
          ])
        : 0;
      const gatherEntry =
        side === 'both' ? 'fs_gather_both' : side === 'near' ? 'fs_gather_near' : 'fs_gather_far';
      const gatherFormats: readonly GPUTextureFormat[] =
        side === 'both'
          ? [hdrFormat, hdrFormat, hdrFormat]
          : side === 'near'
            ? [hdrFormat, hdrFormat]
            : [hdrFormat];
      const gatherShader = ensureShader(
        `gather-${side}:${msaaKey}`,
        wgsl,
        gatherEntry,
        gatherFormats,
      );
      const compositeShader = ensureShader(`composite:${msaaKey}`, wgsl, 'fs_composite', [
        hdrFormat,
      ]);

      const cocRes = builder.createTexture('dof-coc-tex', {
        format: 'rgba16float',
        width: outW,
        height: outH,
      });
      if (!cocRes.ok) return cocRes;
      const tileRadRes = builder.createTexture('dof-tile-radius-tex', {
        format: 'rgba8unorm',
        width: tileW,
        height: tileH,
        ...(useComputeTiles ? { storage: true } : {}),
      });
      if (!tileRadRes.ok) return tileRadRes;
      const tileInfRes = builder.createTexture('dof-tile-influence-tex', {
        format: 'rgba8unorm',
        width: tileW,
        height: tileH,
        ...(useComputeTiles ? { storage: true } : {}),
      });
      if (!tileInfRes.ok) return tileInfRes;

      const cocTex = cocRes.value;
      const tileRadTex = tileRadRes.value;
      const tileInfTex = tileInfRes.value;

      let nearPreColor: KernelGraphTextureHandle | undefined;
      let nearPreMeta: KernelGraphTextureHandle | undefined;
      if (useNear) {
        const c = builder.createTexture('dof-prefilter-near-color', {
          format: hdrFormat,
          width: workW,
          height: workH,
        });
        if (!c.ok) return c;
        const m = builder.createTexture('dof-prefilter-near-meta', {
          format: 'rgba16float',
          width: workW,
          height: workH,
        });
        if (!m.ok) return m;
        nearPreColor = c.value;
        nearPreMeta = m.value;
      }

      let farPreColor: KernelGraphTextureHandle | undefined;
      let farPreMeta: KernelGraphTextureHandle | undefined;
      if (useFar) {
        const c = builder.createTexture('dof-prefilter-far-color', {
          format: hdrFormat,
          width: workW,
          height: workH,
        });
        if (!c.ok) return c;
        const m = builder.createTexture('dof-prefilter-far-meta', {
          format: 'rgba16float',
          width: workW,
          height: workH,
        });
        if (!m.ok) return m;
        farPreColor = c.value;
        farPreMeta = m.value;
      }

      let nearGatherTex: KernelGraphTextureHandle | undefined;
      let farGatherTex: KernelGraphTextureHandle | undefined;
      let bgGatherTex: KernelGraphTextureHandle | undefined;
      if (useNear) {
        const n = builder.createTexture('dof-gather-near-tex', {
          format: hdrFormat,
          width: workW,
          height: workH,
        });
        if (!n.ok) return n;
        const bg = builder.createTexture('dof-gather-bg-tex', {
          format: hdrFormat,
          width: workW,
          height: workH,
        });
        if (!bg.ok) return bg;
        nearGatherTex = n.value;
        bgGatherTex = bg.value;
      }
      if (useFar) {
        const f = builder.createTexture('dof-gather-far-tex', {
          format: hdrFormat,
          width: workW,
          height: workH,
        });
        if (!f.ok) return f;
        farGatherTex = f.value;
      }

      const outRes = builder.createTexture('dof-composite-out', {
        format: hdrFormat,
        width: outW,
        height: outH,
      });
      if (!outRes.ok) return outRes;
      const outColor = outRes.value;

      const installedPasses: string[] = useComputeTiles
        ? ['dof-coc', 'dof-tiles']
        : ['dof-coc', 'dof-tile-radius', 'dof-tile-influence'];

      let cocBg: BindingSetId | 0 = 0;
      let tileRadBg: BindingSetId | 0 = 0;
      let tileInfBg: BindingSetId | 0 = 0;
      let preNearBg: BindingSetId | 0 = 0;
      let preFarBg: BindingSetId | 0 = 0;
      let gatherBg: BindingSetId | 0 = 0;
      let compBg: BindingSetId | 0 = 0;
      let activeThisFrame = false;

      // Pass 1: Signed CoC + coverage
      const cocPass = builder.addRasterPass('dof-coc', {
        reads: [depthView],
        colorAttachments: [
          { target: cocTex, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
        ],
        prepare(frame, res) {
          const dof = frame.camera.depthOfField;
          activeThisFrame = dof !== undefined && dof.maxRadiusPixels > 0;
          if (!activeThisFrame || dof === undefined) {
            cocBg = 0;
            return;
          }
          const bytes = packFallbackDofBytes(dof, outW, outH);
          assets.writeBuffer(uboBuf, 0, bytes);
          const b = res.beginBindingSet();
          b.bindBuffer(2, uboBuf, 0);
          res.bindTexture(b, 3, depthView);
          cocBg = b.finish();
        },
        encode(pass) {
          if (!activeThisFrame || cocBg === 0 || cocShader === 0) return;
          pass.setShaderPipeline(cocShader, 0, 1, 0);
          pass.setBindGroup(1, cocBg as BindingSetId);
          pass.draw(3, 1, 0, 0);
        },
      });
      if (!cocPass.ok) return cocPass;

      // Pass 2: Tile max radius reduction + influence dilation
      if (useComputeTiles) {
        const tilesPass = builder.addComputePass('dof-tiles', {
          textureReads: [cocTex],
          textureWrites: [tileRadTex, tileInfTex],
          prepare(_frame, res) {
            if (!activeThisFrame) {
              tileRadBg = 0;
              tileInfBg = 0;
              return;
            }
            const b1 = res.beginBindingSet();
            res.bindTexture(b1, 0, cocTex);
            res.bindTexture(b1, 1, tileRadTex);
            b1.bindBuffer(2, uboBuf, 0);
            tileRadBg = b1.finish();

            const b2 = res.beginBindingSet();
            res.bindTexture(b2, 0, tileRadTex);
            res.bindTexture(b2, 1, tileInfTex);
            b2.bindBuffer(2, uboBuf, 0);
            tileInfBg = b2.finish();
          },
          encode(pass) {
            if (
              !activeThisFrame ||
              tileRadBg === 0 ||
              tileInfBg === 0 ||
              reduceTilesCompute === 0 ||
              expandTilesCompute === 0
            ) {
              return;
            }
            pass.dispatch(reduceTilesCompute, tileRadBg as BindingSetId, 0, 0, tileW, tileH, 1);
            pass.dispatch(
              expandTilesCompute,
              tileInfBg as BindingSetId,
              0,
              0,
              Math.max(1, Math.ceil(tileW / 8)),
              Math.max(1, Math.ceil(tileH / 8)),
              1,
            );
          },
        });
        if (!tilesPass.ok) return tilesPass;
      } else {
        // Pass 2a: Tile max radius reduction (16x16 tiles)
        const tileRadPass = builder.addRasterPass('dof-tile-radius', {
          reads: [cocTex],
          colorAttachments: [
            { target: tileRadTex, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
          ],
          prepare(_frame, res) {
            if (!activeThisFrame) {
              tileRadBg = 0;
              return;
            }
            const b = res.beginBindingSet();
            res.bindTexture(b, 0, cocTex);
            b.bindBuffer(2, uboBuf, 0);
            tileRadBg = b.finish();
          },
          encode(pass) {
            if (!activeThisFrame || tileRadBg === 0 || tileRadiusShader === 0) return;
            pass.setShaderPipeline(tileRadiusShader, 0, 1, 0);
            pass.setBindGroup(1, tileRadBg as BindingSetId);
            pass.draw(3, 1, 0, 0);
          },
        });
        if (!tileRadPass.ok) return tileRadPass;

        // Pass 2b: Tile influence dilation across tile boundaries
        const tileInfPass = builder.addRasterPass('dof-tile-influence', {
          reads: [tileRadTex],
          colorAttachments: [
            { target: tileInfTex, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
          ],
          prepare(_frame, res) {
            if (!activeThisFrame) {
              tileInfBg = 0;
              return;
            }
            const b = res.beginBindingSet();
            res.bindTexture(b, 0, tileRadTex);
            b.bindBuffer(2, uboBuf, 0);
            tileInfBg = b.finish();
          },
          encode(pass) {
            if (!activeThisFrame || tileInfBg === 0 || tileInfShader === 0) return;
            pass.setShaderPipeline(tileInfShader, 0, 1, 0);
            pass.setBindGroup(1, tileInfBg as BindingSetId);
            pass.draw(3, 1, 0, 0);
          },
        });
        if (!tileInfPass.ok) return tileInfPass;
      }

      // Pass 3a: Half-res Prefilter Near (conditional on blurSide)
      if (useNear && nearPreColor !== undefined && nearPreMeta !== undefined) {
        installedPasses.push('dof-prefilter-near');
        const p = builder.addRasterPass('dof-prefilter-near', {
          reads: [srcColor, depthView, cocTex, tileInfTex],
          colorAttachments: [
            { target: nearPreColor, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
            { target: nearPreMeta, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
          ],
          prepare(_frame, res) {
            if (!activeThisFrame) {
              preNearBg = 0;
              return;
            }
            const b = res.beginBindingSet();
            res.bindTexture(b, 0, srcColor);
            b.bindSampler(1, linearSampler);
            b.bindBuffer(2, uboBuf, 0);
            res.bindTexture(b, 3, depthView);
            res.bindTexture(b, 5, cocTex);
            res.bindTexture(b, 6, tileInfTex);
            preNearBg = b.finish();
          },
          encode(pass) {
            if (!activeThisFrame || preNearBg === 0 || prefilterNearShader === 0) return;
            pass.setShaderPipeline(prefilterNearShader, 0, 1, 0);
            pass.setBindGroup(1, preNearBg as BindingSetId);
            pass.draw(3, 1, 0, 0);
          },
        });
        if (!p.ok) return p;
      }

      // Pass 3b: Half-res Prefilter Far (conditional on blurSide)
      if (useFar && farPreColor !== undefined && farPreMeta !== undefined) {
        installedPasses.push('dof-prefilter-far');
        const p = builder.addRasterPass('dof-prefilter-far', {
          reads: [srcColor, depthView, cocTex, tileInfTex],
          colorAttachments: [
            { target: farPreColor, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
            { target: farPreMeta, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
          ],
          prepare(_frame, res) {
            if (!activeThisFrame) {
              preFarBg = 0;
              return;
            }
            const b = res.beginBindingSet();
            res.bindTexture(b, 0, srcColor);
            b.bindSampler(1, linearSampler);
            b.bindBuffer(2, uboBuf, 0);
            res.bindTexture(b, 3, depthView);
            res.bindTexture(b, 5, cocTex);
            res.bindTexture(b, 6, tileInfTex);
            preFarBg = b.finish();
          },
          encode(pass) {
            if (!activeThisFrame || preFarBg === 0 || prefilterFarShader === 0) return;
            pass.setShaderPipeline(prefilterFarShader, 0, 1, 0);
            pass.setBindGroup(1, preFarBg as BindingSetId);
            pass.draw(3, 1, 0, 0);
          },
        });
        if (!p.ok) return p;
      }

      // Pass 4: Half-res Disk Gather (near / far / both)
      const gatherPassName = `dof-gather-${side}`;
      installedPasses.push(gatherPassName);
      const gatherReads = [srcColor, depthView, cocTex, tileInfTex] as KernelGraphTextureHandle[];
      if (nearPreColor !== undefined) gatherReads.push(nearPreColor);
      if (nearPreMeta !== undefined) gatherReads.push(nearPreMeta);
      if (farPreColor !== undefined) gatherReads.push(farPreColor);
      if (farPreMeta !== undefined) gatherReads.push(farPreMeta);

      const gatherAttachments =
        side === 'both'
          ? [
              {
                target: nearGatherTex as KernelGraphTextureHandle,
                loadOp: 'clear' as const,
                storeOp: 'store' as const,
                clearColor: [0, 0, 0, 0] as readonly [number, number, number, number],
              },
              {
                target: farGatherTex as KernelGraphTextureHandle,
                loadOp: 'clear' as const,
                storeOp: 'store' as const,
                clearColor: [0, 0, 0, 0] as readonly [number, number, number, number],
              },
              {
                target: bgGatherTex as KernelGraphTextureHandle,
                loadOp: 'clear' as const,
                storeOp: 'store' as const,
                clearColor: [0, 0, 0, 0] as readonly [number, number, number, number],
              },
            ]
          : side === 'near'
            ? [
                {
                  target: nearGatherTex as KernelGraphTextureHandle,
                  loadOp: 'clear' as const,
                  storeOp: 'store' as const,
                  clearColor: [0, 0, 0, 0] as readonly [number, number, number, number],
                },
                {
                  target: bgGatherTex as KernelGraphTextureHandle,
                  loadOp: 'clear' as const,
                  storeOp: 'store' as const,
                  clearColor: [0, 0, 0, 0] as readonly [number, number, number, number],
                },
              ]
            : [
                {
                  target: farGatherTex as KernelGraphTextureHandle,
                  loadOp: 'clear' as const,
                  storeOp: 'store' as const,
                  clearColor: [0, 0, 0, 0] as readonly [number, number, number, number],
                },
              ];

      const gatherPass = builder.addRasterPass(gatherPassName, {
        reads: gatherReads,
        colorAttachments: gatherAttachments,
        prepare(_frame, res) {
          if (!activeThisFrame) {
            gatherBg = 0;
            return;
          }
          const b = res.beginBindingSet();
          // gather() statically references bindings 0,1,2,3,5,6,7,8,9,10.
          res.bindTexture(b, 0, nearPreColor ?? srcColor);
          b.bindSampler(1, linearSampler);
          b.bindBuffer(2, uboBuf, 0);
          res.bindTexture(b, 3, depthView);
          res.bindTexture(b, 5, cocTex);
          res.bindTexture(b, 6, nearPreMeta ?? cocTex);
          res.bindTexture(b, 7, farPreMeta ?? cocTex);
          res.bindTexture(b, 8, farPreColor ?? srcColor);
          res.bindTexture(b, 9, srcColor);
          res.bindTexture(b, 10, tileInfTex);
          gatherBg = b.finish();
        },
        encode(pass) {
          if (!activeThisFrame || gatherBg === 0 || gatherShader === 0) return;
          pass.setShaderPipeline(gatherShader, 0, 1, 0);
          pass.setBindGroup(1, gatherBg as BindingSetId);
          pass.draw(3, 1, 0, 0);
        },
      });
      if (!gatherPass.ok) return gatherPass;

      // Pass 5: Full-scene Composite (small-radius full-res blur + half-res gather handoff)
      installedPasses.push('dof-composite');
      const compReads = [srcColor, depthView, cocTex, tileInfTex] as KernelGraphTextureHandle[];
      if (nearGatherTex !== undefined) compReads.push(nearGatherTex);
      if (farGatherTex !== undefined) compReads.push(farGatherTex);
      if (bgGatherTex !== undefined) compReads.push(bgGatherTex);

      const compPass = builder.addRasterPass('dof-composite', {
        reads: compReads,
        colorAttachments: [
          { target: outColor, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare(_frame, res) {
          if (!activeThisFrame) {
            compBg = 0;
            return;
          }
          const b = res.beginBindingSet();
          res.bindTexture(b, 0, srcColor);
          b.bindSampler(1, linearSampler);
          b.bindBuffer(2, uboBuf, 0);
          res.bindTexture(b, 3, depthView);
          res.bindTexture(b, 5, cocTex);
          res.bindTexture(b, 6, nearGatherTex ?? cocTex);
          res.bindTexture(b, 7, farGatherTex ?? cocTex);
          res.bindTexture(b, 8, bgGatherTex ?? cocTex);
          res.bindTexture(b, 9, tileInfTex);
          compBg = b.finish();
        },
        encode(pass) {
          if (!activeThisFrame || compBg === 0 || compositeShader === 0) return;
          pass.setShaderPipeline(compositeShader, 0, 1, 0);
          pass.setBindGroup(1, compBg as BindingSetId);
          pass.draw(3, 1, 0, 0);
        },
      });
      if (!compPass.ok) return compPass;

      lastPassNames = Object.freeze(installedPasses);
      targets.setCurrentColor?.(outColor);
      return ok(undefined);
    },
  };

  return ok({
    feature,
    featureName: name,
    configureTopology(next) {
      const nextW = Math.max(1, next.outputWidth | 0);
      const nextH = Math.max(1, next.outputHeight | 0);
      const changed =
        activeSide !== next.blurSide ||
        activeMsaa !== next.isMsaaDepth ||
        activeWidth !== nextW ||
        activeHeight !== nextH;
      activeSide = next.blurSide;
      activeMsaa = next.isMsaaDepth;
      activeWidth = nextW;
      activeHeight = nextH;
      return changed;
    },
    inspect(enabled) {
      if (!enabled) {
        return Object.freeze({
          enabled: false,
          status: 'off' as const,
          blurSide: activeSide,
          passCount: 0,
          outputExtent: Object.freeze({ width: 0, height: 0 }),
          workExtent: Object.freeze({ width: 0, height: 0 }),
          passNames: Object.freeze([]),
        });
      }
      return Object.freeze({
        enabled: true,
        status: 'active' as const,
        blurSide: activeSide,
        passCount:
          lastPassNames.length > 0
            ? lastPassNames.length
            : useComputeTiles
              ? activeSide === 'both'
                ? 6
                : 5
              : activeSide === 'both'
                ? 7
                : 6,
        outputExtent: Object.freeze({ width: activeWidth, height: activeHeight }),
        workExtent: Object.freeze({
          width: Math.max(1, Math.ceil(activeWidth / 2)),
          height: Math.max(1, Math.ceil(activeHeight / 2)),
        }),
        passNames: lastPassNames,
      });
    },
    dispose() {
      for (const shaderId of shaderCache.values()) {
        assets.destroyShaderProgram(shaderId);
      }
      shaderCache.clear();
      assets.destroySampler(linearSampler);
      assets.destroyBuffer(uboBuf);
    },
  });
}

export { resolveDofSceneExtent };
