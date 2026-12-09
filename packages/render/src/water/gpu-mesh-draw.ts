import type { BufferId } from '@forgeax/engine-render-kernel';
import { RhiError } from '@forgeax/engine-rhi';
import { featureResourceKey, featureScopeKey } from '../features/frame-plan';
import type { RenderFeatureResolvedGpuBuffer } from '../features/prepared-gpu-work';
import type { RenderableSnapshot } from '../render-system-extract';
import {
  WATER_GPU_MESH_FEATURE,
  waterGpuMeshResource,
  waterGpuMeshViewBindingBytes,
} from './gpu-mesh-source';

export interface WaterGpuMeshExecutionPass {
  readonly name: string;
  readonly enabled?: boolean;
  readonly resolvedGpuCompute?: {
    readonly buffers: readonly RenderFeatureResolvedGpuBuffer[];
  };
}

export interface WaterGpuMeshExecutionFrame {
  readonly featureExecutions?: readonly {
    readonly featureIdentity: string;
    readonly scope: string;
    readonly passes: readonly WaterGpuMeshExecutionPass[];
  }[];
}

export interface WaterGpuMeshKernelBufferLookup {
  getBufferId?(name: string): BufferId | undefined;
}

function currentRenderFeaturePass(
  frame: WaterGpuMeshExecutionFrame,
  featureIdentity: string,
  passName: string,
  scope: string,
): WaterGpuMeshExecutionPass | undefined {
  for (const execution of frame.featureExecutions ?? []) {
    if (execution.featureIdentity !== featureIdentity || execution.scope !== scope) continue;
    for (const pass of execution.passes) {
      if (pass.name === passName) return pass;
    }
  }
  return undefined;
}

/** Reads physical resources from the admitted Feature execution, never a parallel GPU registry. */
export function waterGpuMeshDrawBuffers(
  frame: WaterGpuMeshExecutionFrame,
  source: Pick<RenderableSnapshot, 'waterGpuMesh' | 'waterOwner' | 'waterMeshTiles'>,
):
  | Readonly<{
      tiles: RenderFeatureResolvedGpuBuffer;
      args: RenderFeatureResolvedGpuBuffer;
      headerOffset: number;
      indirectOffset: number;
      bindingBytes: number;
    }>
  | undefined {
  const draw = source.waterGpuMesh;
  if (draw === undefined) return undefined;
  // Scatter writes both outputs for exactly one zone and view. Read the execution
  // being recorded, including a captured view with a different accepted plan.
  const owner = source.waterOwner?.viewIdentity ?? source.waterMeshTiles?.viewIdentity;
  const scope = owner === undefined ? undefined : { view: owner };
  const scatter =
    scope === undefined
      ? undefined
      : currentRenderFeaturePass(
          frame,
          WATER_GPU_MESH_FEATURE,
          waterGpuMeshResource(draw.zoneKey, 'scatter'),
          featureScopeKey(scope),
        );
  let tiles: RenderFeatureResolvedGpuBuffer | undefined;
  let args: RenderFeatureResolvedGpuBuffer | undefined;
  if (
    scatter?.enabled !== false &&
    scatter?.resolvedGpuCompute !== undefined &&
    scope !== undefined
  ) {
    const tileKey = featureResourceKey(scope, waterGpuMeshResource(draw.zoneKey, 'tiles'));
    const argsKey = featureResourceKey(scope, waterGpuMeshResource(draw.zoneKey, 'args'));
    for (const buffer of scatter.resolvedGpuCompute.buffers) {
      if (buffer.name === tileKey) tiles = buffer;
      else if (buffer.name === argsKey) args = buffer;
    }
  }
  if (
    !tiles ||
    !args ||
    draw.viewIndex >= draw.viewCount ||
    draw.materialBucket >= draw.materialCount
  )
    throw RhiError.unavailable(
      'the same-frame admitted Water GPU tile and indirect buffers',
      'retain the GPU Water Feature plan through all selected Water passes',
    );
  const row = draw.materialBucket;
  return {
    tiles,
    args,
    headerOffset: row * 256,
    indirectOffset: row * 20,
    bindingBytes: waterGpuMeshViewBindingBytes(draw),
  };
}

/** Reads same-frame KernelRenderGraph BufferIds from an adapted GPU Water Mesh feature runtime. */
export function waterGpuMeshKernelDrawBuffers(
  runtime: WaterGpuMeshKernelBufferLookup,
  source: Pick<RenderableSnapshot, 'waterGpuMesh' | 'waterOwner' | 'waterMeshTiles'>,
):
  | Readonly<{
      tilesBufferId: BufferId;
      argsBufferId: BufferId;
      headerOffset: number;
      indirectOffset: number;
      bindingBytes: number;
    }>
  | undefined {
  const draw = source.waterGpuMesh;
  if (draw === undefined) return undefined;
  const tilesBufferId = runtime.getBufferId?.(waterGpuMeshResource(draw.zoneKey, 'tiles'));
  const argsBufferId = runtime.getBufferId?.(waterGpuMeshResource(draw.zoneKey, 'args'));
  if (
    tilesBufferId === undefined ||
    argsBufferId === undefined ||
    draw.viewIndex >= draw.viewCount ||
    draw.materialBucket >= draw.materialCount
  ) {
    throw RhiError.unavailable(
      'the same-frame admitted Water GPU tile and indirect buffers',
      'retain the GPU Water Feature plan through all selected Water passes',
    );
  }
  const row = draw.materialBucket;
  return {
    tilesBufferId,
    argsBufferId,
    headerOffset: row * 256,
    indirectOffset: row * 20,
    bindingBytes: waterGpuMeshViewBindingBytes(draw),
  };
}
