// Core types, capacity/2D-workgroup validation, inspection buffer handles, and
// structured whole-view diagnostics for Visibility Buffer v1 in Compact Deferred.

import type { BufferId, MaterialId, MeshId, ShaderProgramId } from '../kernel-primitives.js';
import type {
  CompactShadeBindingEntry,
  CompactShadeHdrStorageFormat,
} from './compact-shade-shader.js';
import type {
  VisibilityMaterialRejection,
  VisibilityRequiredStageLimits,
} from './material-eligibility.js';

export type VisibilityBufferShadeMode = 'surface' | 'fixed-value';
export type VisibilityBufferRasterMode = 'primitive-index' | 'manual-index' | 'none';

export type VisibilityBufferFailureStage =
  | 'view-admission'
  | 'draw-admission'
  | 'material-eligibility'
  | 'capacity-validation'
  | 'shader-compilation';

export interface VisibilityBufferActualLimits {
  readonly supportsCompute: boolean;
  readonly supportsPrimitiveIndex: boolean;
  readonly storageTextures: number;
  readonly storageBuffers: number;
  readonly sampledTextures: number;
  readonly samplers: number;
  readonly uniformBuffers: number;
  readonly maxWorkgroupsPerDimension: number;
  readonly maxStorageBufferBindingSize: number;
  readonly maxBufferSize: number;
}

export interface VisibilityBufferRequiredLimits extends VisibilityRequiredStageLimits {
  readonly maxWorkgroupsPerDimension: number;
  readonly workBufferBytes: number;
  readonly binBufferBytes: number;
  readonly drawRowBufferBytes: number;
  readonly meshSliceBufferBytes: number;
}

export interface VisibilityBufferFallbackTrigger {
  readonly objectId: number;
  readonly sceneRow: number;
  readonly meshId: MeshId;
  readonly submeshIndex: number;
  readonly materialId: MaterialId;
}

export interface VisibilityBufferFrameDiagnostics {
  readonly view: string;
  readonly requested: boolean;
  readonly active: boolean;
  readonly selectedPipeline: 'visibility-buffer' | 'standard-deferred' | 'forward';
  readonly shadeMode: VisibilityBufferShadeMode;
  readonly rasterMode: VisibilityBufferRasterMode;
  readonly firstFailingStage?: VisibilityBufferFailureStage | undefined;
  readonly reason?: string | undefined;
  readonly detail?: string | undefined;
  readonly rejection?: VisibilityMaterialRejection | undefined;
  readonly trigger?: VisibilityBufferFallbackTrigger | undefined;
  readonly requiredLimits: VisibilityBufferRequiredLimits;
  readonly actualLimits: VisibilityBufferActualLimits;
  readonly drawRowCount: number;
  readonly meshSliceCount: number;
  readonly shaderProgramCount: number;
  readonly bindingComboCount: number;
  readonly pageComboCount: number;
  readonly finalBinCount: number;
  /** Number of Compact GBuffer compute WGSL programs generated during this frame (0 on steady-state cache hit). */
  readonly wgslBuildCount: number;
  readonly peakMeshRetiringBytes: number;
}

export interface VisibilityBufferInspectionBuffers {
  readonly width: number;
  readonly height: number;
  readonly binCount: number;
  readonly drawRowCount: number;
  readonly meshSliceCount: number;
  readonly countBuffer: BufferId;
  readonly cursorBuffer: BufferId;
  /** 16-byte storage buffer `{ allocator: u32, fault: u32, reserved0: u32, reserved1: u32 }`. */
  readonly stateBuffer: BufferId;
  /** 16-byte/bin `{ start: u32, count: u32, gx: u32, flags: u32 }`. */
  readonly binMetaBuffer: BufferId;
  /** 16-byte/bin `{ gx: u32, gy: u32, gz: u32, pad: u32 }`. */
  readonly indirectArgsBuffer: BufferId;
  /** `4 * width * height` bytes of linear local pixel indices `localY * width + localX`. */
  readonly workBuffer: BufferId;
  readonly drawRowsBuffer: BufferId;
  readonly meshSlicesBuffer: BufferId;
}

export interface PreparedVisibilityRasterDraw {
  readonly drawRowIndex: number;
  readonly instanceRow?: number | undefined;
  readonly binIndex: number;
  readonly meshId: MeshId;
  readonly vertexStrideBytes: number;
  readonly hasSplitStreams: boolean;
  readonly isUint32Index: boolean;
  readonly indexKind: 0 | 1 | 2;
  readonly indexCount: number;
  readonly firstIndex: number;
  readonly baseVertex: number;
  readonly firstVertex: number;
  readonly vertexCount: number;
  readonly renderStateBits: number;
  readonly rawIndexBufferId?: BufferId | undefined;
  readonly indirectBuffer?: BufferId | undefined;
  readonly indirectByteOffset?: number | undefined;
}

export interface PreparedVisibilityShadeCommand {
  readonly binIndex: number;
  readonly shaderId: ShaderProgramId;
  readonly materialId: MaterialId;
  readonly meshId: MeshId;
  readonly rawIndexBufferId?: BufferId | undefined;
  readonly includeIndexBuffer: boolean;
  readonly frontFace: 'ccw' | 'cw';
  readonly hdrStorageFormat: CompactShadeHdrStorageFormat;
  readonly materialBindings: readonly CompactShadeBindingEntry[];
  readonly shadeUniformBytes: Uint8Array;
}

export interface VisibilityCapacityValidationInput {
  readonly width: number;
  readonly height: number;
  readonly binCount: number;
  readonly drawRowCount: number;
  readonly meshSliceCount: number;
  readonly requiredStageLimits: VisibilityRequiredStageLimits;
  readonly actualLimits: VisibilityBufferActualLimits;
}

export interface VisibilityCapacityValidationResult {
  readonly ok: boolean;
  readonly reason?: string | undefined;
  readonly detail?: string | undefined;
  readonly pixelCount: number;
  readonly maxGroups: number;
  readonly maxGx: number;
  readonly maxGy: number;
  readonly requiredLimits: VisibilityBufferRequiredLimits;
}

export function compute2DIndirectDispatch(
  itemCount: number,
  maxWorkgroupsPerDimension: number,
  workgroupSize = 64,
): { readonly groups: number; readonly gx: number; readonly gy: number; readonly fits: boolean } {
  const safeItems = Math.max(0, Math.trunc(itemCount));
  const limit = Math.max(1, Math.trunc(maxWorkgroupsPerDimension));
  const groups = Math.ceil(safeItems / workgroupSize);
  if (groups === 0) {
    return { groups: 0, gx: 0, gy: 1, fits: true };
  }
  const gx = Math.min(groups, limit);
  const gy = Math.ceil(groups / gx);
  return { groups, gx, gy, fits: gy <= limit };
}

export function validateVisibilityBufferCapacity(
  input: VisibilityCapacityValidationInput,
): VisibilityCapacityValidationResult {
  const w = Math.trunc(input.width);
  const h = Math.trunc(input.height);
  const b = Math.max(0, Math.trunc(input.binCount));
  const d = Math.max(0, Math.trunc(input.drawRowCount));
  const m = Math.max(0, Math.trunc(input.meshSliceCount));
  const actual = input.actualLimits;

  const pixelCount = w * h;
  const workBufferBytes = Math.max(16, pixelCount * 4);
  const binBufferBytes = Math.max(16, b * 16);
  const drawRowBufferBytes = Math.max(16, d * 16);
  const meshSliceBufferBytes = Math.max(32, m * 32);

  const requiredLimits: VisibilityBufferRequiredLimits = {
    ...input.requiredStageLimits,
    maxWorkgroupsPerDimension: 1,
    workBufferBytes,
    binBufferBytes,
    drawRowBufferBytes,
    meshSliceBufferBytes,
  };

  if (
    w <= 0 ||
    h <= 0 ||
    b > 0xffff_fffe ||
    d > 0xffff_fffe ||
    !Number.isSafeInteger(pixelCount) ||
    !Number.isSafeInteger(pixelCount * 8) ||
    pixelCount > 0x7fff_ffff
  ) {
    return {
      ok: false,
      reason: 'viewport-pixel-overflow',
      detail: `Viewport ${w}x${h} exceeds 32-bit safe pixel capacity`,
      pixelCount: 0,
      maxGroups: 0,
      maxGx: 0,
      maxGy: 0,
      requiredLimits,
    };
  }

  const dispatch2d = compute2DIndirectDispatch(pixelCount, actual.maxWorkgroupsPerDimension, 64);
  const fullReq: VisibilityBufferRequiredLimits = {
    ...requiredLimits,
    maxWorkgroupsPerDimension: Math.max(
      dispatch2d.gx,
      dispatch2d.gy,
      Math.ceil(w / 8),
      Math.ceil(h / 8),
    ),
  };

  if (
    !dispatch2d.fits ||
    Math.ceil(w / 8) > actual.maxWorkgroupsPerDimension ||
    Math.ceil(h / 8) > actual.maxWorkgroupsPerDimension ||
    Math.ceil(Math.max(1, b) / 64) > actual.maxWorkgroupsPerDimension
  ) {
    return {
      ok: false,
      reason: 'workgroup-dimension-exceeded',
      detail: `2D indirect dispatch (${dispatch2d.gx}x${dispatch2d.gy}) or screen grid exceeds maxComputeWorkgroupsPerDimension=${actual.maxWorkgroupsPerDimension}`,
      pixelCount,
      maxGroups: dispatch2d.groups,
      maxGx: dispatch2d.gx,
      maxGy: dispatch2d.gy,
      requiredLimits: fullReq,
    };
  }

  const maxStorageBytes = Math.min(actual.maxStorageBufferBindingSize, actual.maxBufferSize);
  const largestBuffer = Math.max(
    workBufferBytes,
    binBufferBytes,
    drawRowBufferBytes,
    meshSliceBufferBytes,
  );
  if (maxStorageBytes > 0 && largestBuffer > maxStorageBytes) {
    return {
      ok: false,
      reason: 'storage-buffer-size-exceeded',
      detail: `Required Visibility Buffer storage (${largestBuffer} B) exceeds device limit (${maxStorageBytes} B)`,
      pixelCount,
      maxGroups: dispatch2d.groups,
      maxGx: dispatch2d.gx,
      maxGy: dispatch2d.gy,
      requiredLimits: fullReq,
    };
  }

  return {
    ok: true,
    pixelCount,
    maxGroups: dispatch2d.groups,
    maxGx: dispatch2d.gx,
    maxGy: dispatch2d.gy,
    requiredLimits: fullReq,
  };
}
