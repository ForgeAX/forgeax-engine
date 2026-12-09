// GPU Histogram Auto-Exposure KernelRenderFeature (Legacy 256-bin + UE 5 Eye Adaptation 64-bin).
// Consumes `@forgeax/engine-shader` `AUTO_EXPOSURE_METER_WGSL` (compute) and
// `AUTO_EXPOSURE_FRAGMENT_WGSL` (raster fallback) directly with zero inline WGSL.
// Meters AFTER MotionBlur (sharing `post-scene-color-half`) and publishes the GPU exposure
// candidate into Grade/Tonemap without destructively multiplying HDR `currentColor`.

import {
  AUTO_EXPOSURE_FRAGMENT_WGSL,
  AUTO_EXPOSURE_METER_WGSL,
  POST_SCENE_COLOR_HALF_WGSL,
} from '@forgeax/engine-shader';
import type { KernelOwnedAssetApi } from '../../contract.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type {
  KernelGraphTextureHandle,
  KernelRenderFeature,
  KernelRenderFeatureStage,
} from '../../graph/types.js';
import type { BindingSetId, BufferId, ShaderProgramId } from '../../handles.js';
import type { KernelStandardAutoExposureMode, KernelStandardPipelineFrame } from '../types.js';

const GPU_BUFFER_COPY_SRC = 0x04;
const GPU_BUFFER_COPY_DST = 0x08;
const GPU_BUFFER_UNIFORM = 0x40;
const GPU_BUFFER_STORAGE = 0x80;

export interface AutoExposureKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly supportsCompute?: boolean | undefined;
  readonly mode?: KernelStandardAutoExposureMode | undefined;
  readonly compensationEv?: number | undefined;
  readonly rangeEv?: readonly [number, number] | undefined;
  readonly rates?: readonly [number, number] | undefined;
  readonly fallback?: number | undefined;
}

export interface AutoExposureInspection {
  readonly mode: KernelStandardAutoExposureMode;
  readonly actualState: 'manual' | 'preparing' | 'gpu-resident';
  readonly compensationEv: number;
  readonly rangeEv: readonly [number, number];
  readonly rates: readonly [number, number];
  readonly historyGeneration: number;
}

export interface AutoExposureKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly halfResFeature?: KernelRenderFeature<KernelStandardPipelineFrame> | undefined;
  setParams(params: {
    readonly mode?: KernelStandardAutoExposureMode | undefined;
    readonly compensationEv?: number | undefined;
    readonly rangeEv?: readonly [number, number] | undefined;
    readonly rates?: readonly [number, number] | undefined;
    readonly fallback?: number | undefined;
  }): void;
  setViewport?(width: number, height: number): boolean;
  resetHistory(): void;
  /** Returns the GPU storage buffer (`array<vec4<f32>>`, `.x = adaptedExposure`, `.y = validFlag`) holding the latest finalized eye adaptation state. */
  getReadStateBuffer(): BufferId;
  inspect(): AutoExposureInspection;
  dispose(): void;
}

export function createAutoExposureKernelFeature(
  assets: KernelOwnedAssetApi,
  options: AutoExposureKernelFeatureOptions = {},
): Result<AutoExposureKernelFeatureHandle, KernelError> {
  const name = options.name ?? 'kernel.auto-exposure';
  const stage: KernelRenderFeatureStage = options.stage ?? 'after-motion-blur';
  const hdrFormat: GPUTextureFormat = options.hdrFormat ?? 'rgba16float';
  const useCompute = options.supportsCompute !== false;

  const halfDownsampleRes = assets.registerShaderProgram({
    code: POST_SCENE_COLOR_HALF_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: 'post-scene-color-half',
  });
  const halfDownsampleShader: ShaderProgramId | undefined = halfDownsampleRes.ok
    ? halfDownsampleRes.value
    : undefined;

  let clearShader: ShaderProgramId = 0 as ShaderProgramId;
  let histShader: ShaderProgramId = 0 as ShaderProgramId;
  let histHalfShader: ShaderProgramId = 0 as ShaderProgramId;
  let hasHistHalfShader = false;
  let adaptShader: ShaderProgramId = 0 as ShaderProgramId;
  let histBuf: BufferId = 0 as BufferId;
  let paramBuf: BufferId = 0 as BufferId;
  let stateBufs: readonly [BufferId, BufferId] = [0 as BufferId, 0 as BufferId];

  let rasterClassifyShader: ShaderProgramId = 0 as ShaderProgramId;
  let rasterClassifyHalfShader: ShaderProgramId = 0 as ShaderProgramId;
  let rasterTileHistShader: ShaderProgramId = 0 as ShaderProgramId;
  let rasterReduceTilesShader: ShaderProgramId = 0 as ShaderProgramId;
  let rasterReduceHistShader: ShaderProgramId = 0 as ShaderProgramId;
  let rasterAdaptShader: ShaderProgramId = 0 as ShaderProgramId;

  if (useCompute) {
    const clearRes = assets.registerShaderProgram({
      code: AUTO_EXPOSURE_METER_WGSL,
      computeEntryPoint: 'auto_exposure_clear',
      layoutFamilyId: 0,
      label: `${name}.clear`,
    });
    if (!clearRes.ok) return clearRes;

    const histRes = assets.registerShaderProgram({
      code: AUTO_EXPOSURE_METER_WGSL,
      computeEntryPoint: 'auto_exposure_histogram',
      layoutFamilyId: 0,
      label: `${name}.histogram`,
    });
    if (!histRes.ok) {
      assets.destroyShaderProgram(clearRes.value);
      return histRes;
    }

    const histHalfRes = assets.registerShaderProgram({
      code: AUTO_EXPOSURE_METER_WGSL,
      computeEntryPoint: 'auto_exposure_histogram_half',
      layoutFamilyId: 0,
      label: `${name}.histogram-half`,
    });

    const adaptRes = assets.registerShaderProgram({
      code: AUTO_EXPOSURE_METER_WGSL,
      computeEntryPoint: 'auto_exposure_adapt',
      layoutFamilyId: 0,
      label: `${name}.adapt`,
    });
    if (!adaptRes.ok) {
      assets.destroyShaderProgram(clearRes.value);
      assets.destroyShaderProgram(histRes.value);
      if (histHalfRes.ok) assets.destroyShaderProgram(histHalfRes.value);
      return adaptRes;
    }

    const storageUsage = GPU_BUFFER_STORAGE | GPU_BUFFER_COPY_DST | GPU_BUFFER_COPY_SRC;
    const stateUsage = storageUsage | GPU_BUFFER_UNIFORM;
    const histBufRes = assets.createBuffer(
      { size: 256 * 4, usage: storageUsage, label: `${name}.histogram` },
      new Uint8Array(256 * 4),
    );
    if (!histBufRes.ok) return histBufRes;
    const paramBufRes = assets.createBuffer(
      { size: 48, usage: GPU_BUFFER_STORAGE | GPU_BUFFER_COPY_DST, label: `${name}.params` },
      new Uint8Array(48),
    );
    if (!paramBufRes.ok) {
      assets.destroyBuffer(histBufRes.value);
      return paramBufRes;
    }
    const stateARes = assets.createBuffer(
      { size: 32, usage: stateUsage, label: `${name}.state-a` },
      new Uint8Array(32),
    );
    if (!stateARes.ok) {
      assets.destroyBuffer(histBufRes.value);
      assets.destroyBuffer(paramBufRes.value);
      return stateARes;
    }
    const stateBRes = assets.createBuffer(
      { size: 32, usage: stateUsage, label: `${name}.state-b` },
      new Uint8Array(32),
    );
    if (!stateBRes.ok) {
      assets.destroyBuffer(histBufRes.value);
      assets.destroyBuffer(paramBufRes.value);
      assets.destroyBuffer(stateARes.value);
      return stateBRes;
    }

    clearShader = clearRes.value;
    histShader = histRes.value;
    hasHistHalfShader = histHalfRes.ok;
    histHalfShader = histHalfRes.ok ? histHalfRes.value : histShader;
    adaptShader = adaptRes.value;
    histBuf = histBufRes.value;
    paramBuf = paramBufRes.value;
    stateBufs = [stateARes.value, stateBRes.value];
  } else {
    const regRaster = (entry: string, format: GPUTextureFormat) =>
      assets.registerShaderProgram({
        code: AUTO_EXPOSURE_FRAGMENT_WGSL,
        vertexEntryPoint: 'auto_exposure_fullscreen',
        fragmentEntryPoint: entry,
        layoutFamilyId: 0,
        colorFormats: [format],
        label: `${name}.${entry}`,
      });
    const cFull = regRaster('auto_exposure_classify', 'rgba32uint');
    if (!cFull.ok) return cFull;
    const cHalf = regRaster('auto_exposure_classify_half', 'rgba32uint');
    if (!cHalf.ok) return cHalf;
    const tileH = regRaster('auto_exposure_tile_histogram', 'rgba32uint');
    if (!tileH.ok) return tileH;
    const redT = regRaster('auto_exposure_reduce_tiles', 'rgba32uint');
    if (!redT.ok) return redT;
    const redH = regRaster('auto_exposure_reduce_histogram', 'rgba32uint');
    if (!redH.ok) return redH;
    const adaptR = regRaster('auto_exposure_adapt_fragment', 'rgba16float');
    if (!adaptR.ok) return adaptR;
    rasterClassifyShader = cFull.value;
    rasterClassifyHalfShader = cHalf.value;
    rasterTileHistShader = tileH.value;
    rasterReduceTilesShader = redT.value;
    rasterReduceHistShader = redH.value;
    rasterAdaptShader = adaptR.value;
  }

  let viewportW = 64;
  let viewportH = 64;
  const prevStateF32 = new Float32Array(4);
  const prevStateBytes = new Uint8Array(prevStateF32.buffer);

  const cfg = {
    mode: options.mode as KernelStandardAutoExposureMode | undefined,
    compensationEv: options.compensationEv,
    rangeEv: options.rangeEv,
    rates: options.rates,
    fallback: options.fallback,
  };
  let parity: 0 | 1 = 0;
  let pendingFlip = false;
  let activeCandidateBuf: BufferId = 0 as BufferId;
  let generation = 1;
  let lastViewKey = '';
  let hasCommitted = false;
  let lastMode: KernelStandardAutoExposureMode = options.mode ?? 'manual';
  let lastCompEv = options.compensationEv ?? 0;
  let lastRangeEv: readonly [number, number] = options.rangeEv ?? [-8, 8];
  let lastRates: readonly [number, number] = options.rates ?? [3, 1];

  const meterF32 = new Float32Array(12);
  const meterBytes = new Uint8Array(meterF32.buffer);

  function resolveAutoConfig(frame: KernelStandardPipelineFrame): {
    readonly mode: KernelStandardAutoExposureMode;
    readonly compEv: number;
    readonly rangeMin: number;
    readonly rangeMax: number;
    readonly upRate: number;
    readonly downRate: number;
    readonly fallback: number;
  } {
    const camAe = frame.camera.autoExposure;
    const mode: KernelStandardAutoExposureMode = cfg.mode ?? camAe?.mode ?? 'manual';
    const compEv = cfg.compensationEv ?? camAe?.compensationEv ?? 0;
    const range = cfg.rangeEv ?? camAe?.rangeEv ?? [-8, 8];
    const rates = cfg.rates ?? camAe?.rates ?? [3, 1];
    const fallback = Math.max(1e-4, cfg.fallback ?? camAe?.fallback ?? 1.0);
    return {
      mode,
      compEv,
      rangeMin: range[0],
      rangeMax: range[1],
      upRate: rates[0],
      downRate: rates[1],
      fallback,
    };
  }

  const halfResFeature: KernelRenderFeature<KernelStandardPipelineFrame> | undefined =
    halfDownsampleShader !== undefined
      ? {
          name: `${name}.half`,
          stage,
          after: ['kernel.gtao', 'kernel.taa', 'kernel.tsr'],
          before: [name, 'kernel.outline', 'kernel.camera-post-effects'],
          enabled: options.mode === 'ue-eye-adaptation',
          install(builder, targets) {
            if (targets.extras?.['post-scene-color-half'] !== undefined) {
              return ok(undefined);
            }
            const srcColor = targets.currentColor ?? targets.sceneColor;
            const halfOutRes = builder.createTexture('post-scene-color-half', {
              format: hdrFormat,
              scale: 0.5,
            });
            if (!halfOutRes.ok) return halfOutRes;
            let halfBg = 0;
            const passRes = builder.addRasterPass('post-scene-color-half', {
              reads: [srcColor],
              colorAttachments: [
                {
                  target: halfOutRes.value,
                  loadOp: 'clear',
                  storeOp: 'store',
                  clearColor: [0, 0, 0, 1],
                },
              ],
              prepare(_frame, res) {
                const b = res.beginBindingSet();
                res.bindTexture(b, 0, srcColor);
                halfBg = b.finish();
              },
              encode(pass) {
                if (halfBg === 0) return;
                pass.setShaderPipeline(halfDownsampleShader, 0, 1, 0);
                pass.setBindGroup(1, halfBg as BindingSetId);
                pass.draw(3, 1, 0, 0);
              },
            });
            if (!passRes.ok) return passRes;
            targets.setExtra?.('post-scene-color-half', halfOutRes.value);
            return ok(undefined);
          },
        }
      : undefined;

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name,
    stage,
    after: ['kernel.gtao', 'kernel.taa', 'kernel.tsr', `${name}.half`],
    before: ['kernel.outline', 'kernel.camera-post-effects'],
    install(builder, targets) {
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const halfColor = targets.extras?.['post-scene-color-half'];
      const histSource = halfColor ?? srcColor;
      const useHalfHist = halfColor !== undefined && (useCompute ? hasHistHalfShader : true);

      if (!useCompute) {
        const sampleW = Math.max(1, Math.ceil(viewportW / 4));
        const sampleH = Math.max(1, Math.ceil(viewportH / 4));
        const tileCount = Math.max(1, Math.ceil(sampleW / 16) * Math.ceil(sampleH / 16));
        const rows: number[] = [tileCount];
        while ((rows[rows.length - 1] ?? 0) > 1) {
          rows.push(Math.max(1, Math.ceil((rows[rows.length - 1] ?? 1) / 16)));
        }
        const classifiedRes = builder.createTexture(`${name}.classified`, {
          format: 'rgba32uint',
          width: sampleW,
          height: sampleH,
        });
        if (!classifiedRes.ok) return classifiedRes;
        const adaptedRes = builder.createTexture(`${name}.adapted`, {
          format: 'rgba16float',
          width: 1,
          height: 1,
        });
        if (!adaptedRes.ok) return adaptedRes;

        let isAutoThisFrame = false;
        let classifyBg: BindingSetId | 0 = 0;
        let paramSlice = { offset: 0, length: 0 };

        const classifyPass = builder.addRasterPass(`${name}.classify`, {
          reads: [histSource],
          colorAttachments: [
            {
              target: classifiedRes.value,
              loadOp: 'clear',
              storeOp: 'store',
              clearColor: [0, 0, 0, 0],
            },
          ],
          prepare(frame, res) {
            const resolved = resolveAutoConfig(frame);
            lastMode = resolved.mode;
            lastCompEv = resolved.compEv;
            lastRangeEv = [resolved.rangeMin, resolved.rangeMax];
            lastRates = [resolved.upRate, resolved.downRate];
            isAutoThisFrame = resolved.mode !== 'manual';
            if (!isAutoThisFrame) {
              classifyBg = 0;
              return;
            }
            const isUe = resolved.mode === 'ue-eye-adaptation';
            const viewKey = `${frame.width}x${frame.height}:${resolved.fallback}:${isUe ? 1 : 0}`;
            if (viewKey !== lastViewKey) {
              lastViewKey = viewKey;
              generation += 1;
            }
            meterF32[0] = resolved.compEv;
            meterF32[1] = resolved.rangeMin;
            meterF32[2] = resolved.rangeMax;
            meterF32[3] = resolved.upRate;
            meterF32[4] = resolved.downRate;
            meterF32[5] = Math.max(0, frame.deltaSeconds ?? 1 / 60);
            meterF32[6] = resolved.fallback;
            meterF32[7] = generation;
            meterF32[8] = isUe ? 1 : 0;
            meterF32[9] = 0;
            meterF32[10] = 0;
            meterF32[11] = 0;
            paramSlice = res.writeUniform(meterBytes);
            prevStateF32[0] = resolved.fallback;
            prevStateF32[1] = hasCommitted ? 1 : 0;
            prevStateF32[2] = generation;
            prevStateF32[3] = 0;
            const b = res.beginBindingSet();
            res.bindTexture(b, 0, histSource);
            b.bindUniformSlice(4, paramSlice.offset, paramSlice.length);
            classifyBg = b.finish();
          },
          encode(pass) {
            if (!isAutoThisFrame || classifyBg === 0) return;
            pass.setViewport(0, 0, sampleW, sampleH, 0, 1);
            pass.setScissor(0, 0, sampleW, sampleH);
            pass.drawFullscreen(
              useHalfHist ? rasterClassifyHalfShader : rasterClassifyShader,
              classifyBg,
            );
          },
        });
        if (!classifyPass.ok) return classifyPass;

        let prevHistTex: KernelGraphTextureHandle = classifiedRes.value;
        for (let level = 0; level < rows.length; level++) {
          const rowCount = rows[level] ?? 1;
          const levelTexRes = builder.createTexture(`${name}.hist-l${level}`, {
            format: 'rgba32uint',
            width: 64,
            height: rowCount,
          });
          if (!levelTexRes.ok) return levelTexRes;
          const srcTex = prevHistTex;
          const dstTex = levelTexRes.value;
          const shader =
            level === 0
              ? rasterTileHistShader
              : level === 1
                ? rasterReduceTilesShader
                : rasterReduceHistShader;
          const srcSlot = level === 0 ? 1 : 2;
          const needsParams = level <= 1;
          let levelBg: BindingSetId | 0 = 0;
          const levelPass = builder.addRasterPass(`${name}.reduce-${level}`, {
            reads: [srcTex],
            colorAttachments: [
              { target: dstTex, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
            ],
            prepare(_frame, res) {
              if (!isAutoThisFrame) {
                levelBg = 0;
                return;
              }
              const b = res.beginBindingSet();
              res.bindTexture(b, srcSlot, srcTex);
              if (needsParams) {
                b.bindUniformSlice(4, paramSlice.offset, paramSlice.length);
              }
              levelBg = b.finish();
            },
            encode(pass) {
              if (!isAutoThisFrame || levelBg === 0) return;
              pass.setViewport(0, 0, 64, rowCount, 0, 1);
              pass.setScissor(0, 0, 64, rowCount);
              pass.drawFullscreen(shader, levelBg);
            },
          });
          if (!levelPass.ok) return levelPass;
          prevHistTex = dstTex;
        }

        let adaptBg: BindingSetId | 0 = 0;
        const adaptPass = builder.addRasterPass(`${name}.adapt`, {
          reads: [prevHistTex],
          colorAttachments: [
            // Neutral 1.0 candidate on clear so manual mode needs no separate apply pass.
            {
              target: adaptedRes.value,
              loadOp: 'clear',
              storeOp: 'store',
              clearColor: [1, 0, 0, 0],
            },
          ],
          prepare(_frame, res) {
            if (!isAutoThisFrame) {
              adaptBg = 0;
              return;
            }
            const prevSlice = res.writeUniform(prevStateBytes);
            const b = res.beginBindingSet();
            res.bindTexture(b, 2, prevHistTex);
            b.bindUniformSlice(3, prevSlice.offset, prevSlice.length);
            b.bindUniformSlice(4, paramSlice.offset, paramSlice.length);
            adaptBg = b.finish();
            hasCommitted = true;
          },
          encode(pass) {
            if (!isAutoThisFrame || adaptBg === 0) return;
            pass.setViewport(0, 0, 1, 1, 0, 1);
            pass.setScissor(0, 0, 1, 1);
            pass.drawFullscreen(rasterAdaptShader, adaptBg);
          },
        });
        if (!adaptPass.ok) return adaptPass;

        targets.setExtra?.('auto-exposure-candidate-tex', adaptedRes.value);
        return ok(undefined);
      }

      const histBufHandleRes = builder.importBuffer(`${name}.hist-buf`, () => histBuf);
      if (!histBufHandleRes.ok) return histBufHandleRes;
      const stateReadHandleRes = builder.importBuffer(
        `${name}.state-read`,
        () => stateBufs[parity],
      );
      if (!stateReadHandleRes.ok) return stateReadHandleRes;
      const stateWriteHandleRes = builder.importBuffer(
        `${name}.state-write`,
        () => stateBufs[parity === 0 ? 1 : 0],
      );
      if (!stateWriteHandleRes.ok) return stateWriteHandleRes;
      const histBufHandle = histBufHandleRes.value;
      const stateReadHandle = stateReadHandleRes.value;
      const stateWriteHandle = stateWriteHandleRes.value;

      let clearBg: BindingSetId | 0 = 0;
      let histBg: BindingSetId | 0 = 0;
      let adaptBg: BindingSetId | 0 = 0;
      let isAutoThisFrame = false;

      const clearPass = builder.addComputePass(`${name}.clear`, {
        bufferWrites: [histBufHandle],
        prepare(frame, res) {
          if (pendingFlip) {
            parity = parity === 0 ? 1 : 0;
            pendingFlip = false;
          }
          const resolved = resolveAutoConfig(frame);
          lastMode = resolved.mode;
          lastCompEv = resolved.compEv;
          lastRangeEv = [resolved.rangeMin, resolved.rangeMax];
          lastRates = [resolved.upRate, resolved.downRate];
          isAutoThisFrame = resolved.mode !== 'manual';
          if (!isAutoThisFrame) {
            clearBg = 0;
            histBg = 0;
            adaptBg = 0;
            activeCandidateBuf = 0 as BufferId;
            return;
          }
          const isUe = resolved.mode === 'ue-eye-adaptation';
          const viewKey = `${frame.width}x${frame.height}:${resolved.fallback}:${isUe ? 1 : 0}`;
          if (viewKey !== lastViewKey) {
            lastViewKey = viewKey;
            generation += 1;
          }
          meterF32[0] = resolved.compEv;
          meterF32[1] = resolved.rangeMin;
          meterF32[2] = resolved.rangeMax;
          meterF32[3] = resolved.upRate;
          meterF32[4] = resolved.downRate;
          meterF32[5] = Math.max(0, frame.deltaSeconds ?? 1 / 60);
          meterF32[6] = resolved.fallback;
          meterF32[7] = generation;
          meterF32[8] = isUe ? 1 : 0;
          meterF32[9] = 0;
          meterF32[10] = 0;
          meterF32[11] = 0;
          assets.writeBuffer(paramBuf, 0, meterBytes);

          const readState = stateBufs[parity];
          const writeState = stateBufs[parity === 0 ? 1 : 0];
          activeCandidateBuf = writeState;
          pendingFlip = true;
          hasCommitted = true;

          // Bind slots directly matching `AUTO_EXPOSURE_METER_WGSL` (`auto-exposure-meter.wgsl`).
          clearBg = res.beginBindingSet().bindBuffer(1, histBuf).finish();

          const hb = res.beginBindingSet();
          res.bindTexture(hb, 0, histSource);
          hb.bindBuffer(1, histBuf);
          hb.bindBuffer(4, paramBuf);
          histBg = hb.finish();

          adaptBg = res
            .beginBindingSet()
            .bindBuffer(1, histBuf)
            .bindBuffer(2, readState)
            .bindBuffer(3, writeState)
            .bindBuffer(4, paramBuf)
            .finish();
        },
        encode(pass) {
          if (!isAutoThisFrame || clearBg === 0) return;
          pass.dispatch(clearShader, clearBg, 0, 0, 1, 1, 1);
        },
      });
      if (!clearPass.ok) return clearPass;

      const histPass = builder.addComputePass(`${name}.histogram`, {
        textureReads: [histSource],
        bufferWrites: [histBufHandle],
        encode(pass) {
          if (!isAutoThisFrame || histBg === 0) return;
          pass.dispatch(useHalfHist ? histHalfShader : histShader, histBg, 0, 0, 4, 8, 1);
        },
      });
      if (!histPass.ok) return histPass;

      const adaptPass = builder.addComputePass(`${name}.adapt`, {
        bufferReads: [histBufHandle, stateReadHandle],
        bufferWrites: [stateWriteHandle],
        encode(pass) {
          if (!isAutoThisFrame || adaptBg === 0) return;
          pass.dispatch(adaptShader, adaptBg, 0, 0, 1, 1, 1);
        },
      });
      if (!adaptPass.ok) return adaptPass;

      targets.setExtraBuffer?.(
        'auto-exposure-candidate',
        stateWriteHandle,
        () => activeCandidateBuf,
      );
      return ok(undefined);
    },
  };

  return ok({
    feature,
    halfResFeature,
    setParams(params): void {
      if (params.mode !== undefined) cfg.mode = params.mode;
      if (params.compensationEv !== undefined) cfg.compensationEv = params.compensationEv;
      if (params.rangeEv !== undefined) cfg.rangeEv = params.rangeEv;
      if (params.rates !== undefined) cfg.rates = params.rates;
      if (params.fallback !== undefined) cfg.fallback = params.fallback;
    },
    setViewport(width: number, height: number): boolean {
      const w = Math.max(1, Math.trunc(width));
      const h = Math.max(1, Math.trunc(height));
      if (w === viewportW && h === viewportH) return false;
      const prevSampleW = Math.max(1, Math.ceil(viewportW / 4));
      const prevSampleH = Math.max(1, Math.ceil(viewportH / 4));
      viewportW = w;
      viewportH = h;
      if (useCompute) return false;
      return (
        Math.max(1, Math.ceil(w / 4)) !== prevSampleW ||
        Math.max(1, Math.ceil(h / 4)) !== prevSampleH
      );
    },
    resetHistory(): void {
      generation += 1;
      hasCommitted = false;
    },
    getReadStateBuffer(): BufferId {
      return activeCandidateBuf !== 0 ? activeCandidateBuf : stateBufs[parity];
    },
    inspect(): AutoExposureInspection {
      return {
        mode: lastMode,
        actualState: lastMode === 'manual' ? 'manual' : hasCommitted ? 'gpu-resident' : 'preparing',
        compensationEv: lastCompEv,
        rangeEv: lastRangeEv,
        rates: lastRates,
        historyGeneration: generation,
      };
    },
    dispose(): void {
      if (useCompute) {
        assets.destroyShaderProgram(clearShader);
        assets.destroyShaderProgram(histShader);
        if (hasHistHalfShader) assets.destroyShaderProgram(histHalfShader);
        assets.destroyShaderProgram(adaptShader);
        assets.destroyBuffer(histBuf);
        assets.destroyBuffer(paramBuf);
        assets.destroyBuffer(stateBufs[0]);
        assets.destroyBuffer(stateBufs[1]);
      } else {
        assets.destroyShaderProgram(rasterClassifyShader);
        assets.destroyShaderProgram(rasterClassifyHalfShader);
        assets.destroyShaderProgram(rasterTileHistShader);
        assets.destroyShaderProgram(rasterReduceTilesShader);
        assets.destroyShaderProgram(rasterReduceHistShader);
        assets.destroyShaderProgram(rasterAdaptShader);
      }
      if (halfDownsampleShader !== undefined) assets.destroyShaderProgram(halfDownsampleShader);
    },
  });
}
