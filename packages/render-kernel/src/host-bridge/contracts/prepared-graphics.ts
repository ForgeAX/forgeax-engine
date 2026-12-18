import type {
  MaterialProgramAbi,
  MaterialProgramSystemInputs,
  MaterialRenderState,
  PrimitiveTopology,
  ShaderEntryPointReads,
  TextureFormat,
} from '@forgeax/engine-types';
import { PARTICLE_MESH_VERTEX_BUFFER } from './color-space.js';
import type { RenderFeatureGpuBufferRef } from './prepared-gpu-work.js';
export const RENDER_FEATURE_VERTEX_LAYOUTS = Object.freeze({
  clipPositionColor: 'clip-position-color',
  positionSizeColorInstance: 'position-size-color-instance',
  billboardMaterialInstance: 'billboard-material-instance',
  billboardMaterialInputInstance: 'billboard-material-input-instance',
  topologySegmentInstance: 'topology-segment-instance',
  topologySegmentMaterialInputInstance: 'topology-segment-material-input-instance',
  meshGeometryMaterialInstance: 'mesh-geometry-material-instance',
  meshGeometryMaterialInputInstance: 'mesh-geometry-material-input-instance',
  waterInfoPositionFlow: 'water-info-position-flow',
} as const);
export type RenderFeaturePipelineDescriptor = Readonly<
  Record<'shader' | 'vertexLayout', string>
> & {
  readonly preparePipelines?: boolean;
  readonly particleInputLanes?: number;
  readonly colorFormats: readonly TextureFormat[];
  readonly depthFormat?: TextureFormat;
  readonly sampleCount?: 1 | 4;
  readonly topology?: PrimitiveTopology;
  readonly indexFormat?: 'uint16' | 'uint32';
  readonly renderState?: MaterialRenderState;
};
type GeometryDataSource<Data, BufferRef> =
  | { readonly data: Data; readonly buffer?: never }
  | ({ readonly [K in 'offset' | 'size']?: number } & {
      readonly buffer: BufferRef;
      readonly data?: never;
    });
export type RenderFeatureVertexDataDescriptor<BufferRef = RenderFeatureGpuBufferRef> = {
  readonly layout: string;
} & GeometryDataSource<ArrayBufferView | readonly number[], BufferRef>;
export type RenderFeatureIndexDataDescriptor<BufferRef = RenderFeatureGpuBufferRef> = {
  readonly format: 'uint16' | 'uint32';
} & GeometryDataSource<Uint16Array | Uint32Array, BufferRef>;
export type RenderFeatureDrawCommand = Readonly<Record<'vertexCount' | 'instanceCount', number>> & {
  readonly [K in 'firstVertex' | 'firstInstance']?: number;
};
export type RenderFeatureIndexedDrawCommand = Readonly<
  Record<'indexCount' | 'instanceCount', number>
> & { readonly [K in 'firstIndex' | 'baseVertex' | 'firstInstance']?: number };

function floatLayout(
  stepMode: GPUVertexStepMode,
  formats: readonly GPUVertexFormat[],
): GPUVertexBufferLayout {
  let offset = 0;
  const attributes = formats.map((format, shaderLocation) => {
    const attr: GPUVertexAttribute = { shaderLocation, offset, format };
    offset +=
      (format.endsWith('x4') ? 4 : format.endsWith('x3') ? 3 : format.endsWith('x2') ? 2 : 1) * 4;
    return attr;
  });
  return { arrayStride: offset, stepMode, attributes };
}
function addInputLanes(base: GPUVertexBufferLayout, lanes?: number): GPUVertexBufferLayout {
  if (!lanes || lanes <= 0) return base;
  const format = (lanes === 1 ? 'float32' : `float32x${Math.min(4, lanes)}`) as GPUVertexFormat;
  const attrs = [...base.attributes];
  const loc = attrs.reduce((m, a) => Math.max(m, a.shaderLocation), -1) + 1;
  attrs.push({ shaderLocation: loc, offset: base.arrayStride, format });
  return { ...base, arrayStride: base.arrayStride + Math.min(4, lanes) * 4, attributes: attrs };
}
export function resolveCanonicalVertexLayouts(
  name: string,
  lanes?: number,
): readonly GPUVertexBufferLayout[] {
  const L = RENDER_FEATURE_VERTEX_LAYOUTS;
  if (!name || name === 'none') return [];
  if (name === L.clipPositionColor) return [floatLayout('vertex', ['float32x4', 'float32x4'])];
  if (name === L.positionSizeColorInstance)
    return [floatLayout('instance', ['float32x3', 'float32', 'float32x4'])];
  if (name === L.billboardMaterialInstance || name === L.billboardMaterialInputInstance) {
    const b = floatLayout('instance', [
      'float32x3',
      'float32',
      'float32x4',
      'float32',
      'float32',
      'float32x3',
      'float32',
      'float32x4',
    ]);
    return [name === L.billboardMaterialInputInstance ? addInputLanes(b, lanes) : b];
  }
  if (name === L.meshGeometryMaterialInstance || name === L.meshGeometryMaterialInputInstance) {
    const ml: GPUVertexBufferLayout = {
      arrayStride: PARTICLE_MESH_VERTEX_BUFFER.arrayStride,
      stepMode: 'vertex',
      attributes: PARTICLE_MESH_VERTEX_BUFFER.attributes.map((a) => ({ ...a })),
    };
    if (name === L.meshGeometryMaterialInstance) return [ml];
    const ib: GPUVertexBufferLayout = {
      arrayStride: 80,
      stepMode: 'instance',
      attributes: [
        { shaderLocation: 4, offset: 0, format: 'float32x3' },
        { shaderLocation: 5, offset: 12, format: 'float32' },
        { shaderLocation: 6, offset: 16, format: 'float32x4' },
        { shaderLocation: 7, offset: 32, format: 'float32x4' },
        { shaderLocation: 8, offset: 48, format: 'float32x3' },
        { shaderLocation: 9, offset: 60, format: 'float32' },
        { shaderLocation: 10, offset: 64, format: 'float32x4' },
      ],
    };
    return [ml, addInputLanes(ib, lanes)];
  }
  if (name === L.waterInfoPositionFlow) return [floatLayout('vertex', ['float32x3', 'float32x3'])];
  return [];
}

export interface RenderFeatureWaterMaterialInput {
  readonly bodyKey: string;
  readonly viewIdentity: string;
  readonly bodyGeneration: number;
  readonly zoneGeneration: number;
  readonly programInputs: {
    readonly gbuffer?: MaterialProgramAbi['gbuffer'] | undefined;
    readonly forwardFog?: 'height-vertex/1' | undefined;
    readonly entryPoints: readonly ShaderEntryPointReads[];
    readonly systemInputs?: MaterialProgramSystemInputs | undefined;
  };
  readonly surfaceSource?:
    | {
        readonly model: 'gerstner-fixed/1';
        readonly waveSetDigest: string;
      }
    | undefined;
}
