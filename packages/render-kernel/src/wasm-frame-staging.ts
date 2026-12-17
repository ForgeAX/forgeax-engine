// Linear-memory staging between TypeScript and the kernel's WASM object: scene deltas, frame
// command streams and cull results are written and read in place.

import { bitsToF32, FrameRecorder } from './command-stream.js';
import {
  CULL_FLAG_COMPUTE_VISIBLE_BOUNDS,
  CULL_FLAG_CULL_LIGHTS,
  type KernelCullParams,
  type KernelCullSummary,
  type KernelVisibleLightSummary,
} from './contract.js';
import { type KernelError, kernelErr, ok, parseKernelErrorCode, type Result } from './errors.js';
import type { CullId, LightId } from './handles.js';
import { SceneDeltaWriter } from './scene-delta.js';

export function wrapWasmCall<T>(
  owner: string,
  fn: () => T,
  handle?: number,
): Result<T, KernelError> {
  try {
    return ok(fn());
  } catch (cause) {
    return kernelErr(
      parseKernelErrorCode(cause),
      owner,
      'valid kernel operation',
      typeof cause === 'string' ? cause : cause instanceof Error ? cause.message : String(cause),
      handle,
    );
  }
}

/** The frame-staging and cull entry points of the kernel's WASM object. */
interface FrameAbi {
  ensure_delta_buffer(minBytes: number): number;
  delta_buffer_capacity(): number;
  begin_frame(frameId: number, surfaceWidth: number, surfaceHeight: number): void;
  ensure_cmd_buffer(minWords: number): number;
  cmd_buffer_capacity(): number;
  cull_vp_ptr(): number;
  cull(
    cameraX: number,
    cameraY: number,
    cameraZ: number,
    layerMask: number,
    flags: number,
    lodBias: number,
  ): number;
  cull_summary_ptr(): number;
  cull_lights_ptr(): number;
}

/** Linear-memory staging of scene deltas and frame commands, and the cull-result layout. */
export abstract class WasmFrameStaging<Raw extends FrameAbi> {
  protected abstract readonly raw: Raw;
  protected abstract mem(): ArrayBuffer;
  private readonly deltaWriter = new SceneDeltaWriter(64 * 1024);
  private readonly recorder = new FrameRecorder();
  protected activeFrameId: number | undefined;
  protected disposed = false;

  beginSceneDelta(minBytes = 64 * 1024): SceneDeltaWriter {
    const ptr = this.raw.ensure_delta_buffer(minBytes);
    const cap = this.raw.delta_buffer_capacity();
    this.deltaWriter.bindExternal(new Uint8Array(this.mem(), ptr, cap), (needed) => {
      const nextPtr = this.raw.ensure_delta_buffer(needed);
      const nextCap = this.raw.delta_buffer_capacity();
      return new Uint8Array(this.mem(), nextPtr, nextCap);
    });
    return this.deltaWriter;
  }

  protected beginWasmFrame(
    owner: string,
    operation: string,
    frameId: number,
    surfaceWidth: number,
    surfaceHeight: number,
  ): Result<FrameRecorder, KernelError> {
    if (this.disposed) return kernelErr('kernel-disposed', owner, 'live kernel', 'disposed');
    const res = wrapWasmCall(operation, () =>
      this.raw.begin_frame(frameId, surfaceWidth, surfaceHeight),
    );
    if (!res.ok) return res;
    this.activeFrameId = frameId;
    const ptr = this.raw.ensure_cmd_buffer(8192);
    const cap = this.raw.cmd_buffer_capacity();
    this.recorder.bindExternalCmds(new Uint32Array(this.mem(), ptr, cap), (needed) => {
      const nextPtr = this.raw.ensure_cmd_buffer(needed);
      const nextCap = this.raw.cmd_buffer_capacity();
      return new Uint32Array(this.mem(), nextPtr, nextCap);
    });
    this.recorder.reset();
    return ok(this.recorder);
  }

  protected cullWasm(
    params: KernelCullParams,
    operation: string,
    reuseLights?: KernelVisibleLightSummary[],
  ): Result<KernelCullSummary, KernelError> {
    if (this.disposed) {
      return kernelErr('kernel-disposed', operation, 'live kernel', 'disposed');
    }
    const vpPtr = this.raw.cull_vp_ptr();
    new Float32Array(this.mem(), vpPtr, 16).set(params.viewProj.subarray(0, 16));
    const layerMask = (params.layerMask ?? 0xffff_ffff) >>> 0;
    const flags = (params.flags ?? CULL_FLAG_CULL_LIGHTS | CULL_FLAG_COMPUTE_VISIBLE_BOUNDS) >>> 0;
    const res = wrapWasmCall(operation, () =>
      this.raw.cull(
        params.cameraPos[0],
        params.cameraPos[1],
        params.cameraPos[2],
        layerMask,
        flags,
        params.lodBias ?? 0,
      ),
    );
    if (!res.ok) return res;

    const sumPtr = this.raw.cull_summary_ptr();
    const sum = new Uint32Array(this.mem(), sumPtr, 14);
    const lightCount = sum[12] as number;
    const visibleLights = reuseLights ?? [];
    if (reuseLights !== undefined) reuseLights.length = 0;
    if (lightCount > 0) {
      const lPtr = this.raw.cull_lights_ptr();
      const lWords = new Uint32Array(this.mem(), lPtr, lightCount * 3);
      for (let i = 0; i < lightCount; i++) {
        const b = i * 3;
        const meta = lWords[b + 1] as number;
        visibleLights.push({
          lightId: lWords[b] as number as LightId,
          kind: (meta & 0xff) as 0 | 1 | 2,
          castShadow: ((meta >>> 8) & 1) !== 0,
          cascadeCount: (meta >>> 16) & 0xff,
          screenCoverage: bitsToF32(lWords[b + 2] as number),
        });
      }
    }

    return ok({
      cullId: sum[0] as number as CullId,
      candidateCount: sum[1] as number,
      visibleOpaqueCount: sum[2] as number,
      visibleMaskedCount: sum[3] as number,
      visibleTransparentCount: sum[4] as number,
      visibleShadowCasterCount: sum[5] as number,
      visibleBoundsMin: [
        bitsToF32(sum[6] as number),
        bitsToF32(sum[7] as number),
        bitsToF32(sum[8] as number),
      ],
      visibleBoundsMax: [
        bitsToF32(sum[9] as number),
        bitsToF32(sum[10] as number),
        bitsToF32(sum[11] as number),
      ],
      visibleLights,
    });
  }
}
