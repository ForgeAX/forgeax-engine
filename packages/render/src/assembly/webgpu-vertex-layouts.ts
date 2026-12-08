import {
  buildMeshAttributeMapForUvSets,
  DEFAULT_VERTEX_ATTRIBUTE_MAP,
  deriveVertexBufferLayout,
  deriveVertexBufferLayoutFromProjection,
  type GpuVertexBufferLayoutEntry,
  SKIN_VERTEX_ATTRIBUTE_MAP,
  type VertexLayoutProjection,
} from '@forgeax/engine-geometry';
import type { VertexAttributeMap } from '@forgeax/engine-types';
import { PARTICLE_MESH_VERTEX_BUFFER } from '../features/particle-mesh-layout';
import { RENDER_FEATURE_VERTEX_LAYOUTS } from '../features/prepared-graphics';

type FeatureFloatVertexFormat = 'float32x2' | 'float32x3' | 'float32x4';

const FLOAT32_COMPONENT_COUNT: Readonly<Record<FeatureFloatVertexFormat, number>> = {
  float32x2: 2,
  float32x3: 3,
  float32x4: 4,
};

function defineFeatureVertexBuffer(
  stepMode: 'vertex' | 'instance',
  formats: readonly FeatureFloatVertexFormat[],
  firstLocation = 0,
): GPUVertexBufferLayout {
  let offsetFloats = 0;
  const attributes = formats.map((format, index) => {
    const attribute = {
      shaderLocation: firstLocation + index,
      offset: offsetFloats * Float32Array.BYTES_PER_ELEMENT,
      format,
    };
    offsetFloats += FLOAT32_COMPONENT_COUNT[format];
    return attribute;
  });
  return { arrayStride: offsetFloats * Float32Array.BYTES_PER_ELEMENT, stepMode, attributes };
}

export const CLIP_POSITION_COLOR_VERTEX_BUFFERS: readonly GPUVertexBufferLayout[] = Object.freeze([
  defineFeatureVertexBuffer('vertex', ['float32x4', 'float32x4']),
]);

/** Geometry-owned maps retained here only as feature-pipeline aliases. */
export const PREPARED_INSTANCE_VERTEX_ATTRS = buildMeshAttributeMapForUvSets(2);
export const PREPARED_MATERIAL_INSTANCE_VERTEX_ATTRS = SKIN_VERTEX_ATTRIBUTE_MAP;

export const POSITION_SIZE_COLOR_INSTANCE_VERTEX_BUFFERS = [
  defineFeatureVertexBuffer('instance', ['float32x3', 'float32x2', 'float32x4']),
] satisfies readonly GPUVertexBufferLayout[];

export const BILLBOARD_MATERIAL_INSTANCE_VERTEX_BUFFERS = [
  defineFeatureVertexBuffer('instance', [
    'float32x3',
    'float32x2',
    'float32x2',
    'float32x4',
    'float32x4',
    'float32x4',
    'float32x4',
    'float32x4',
    'float32x4',
  ]),
] satisfies readonly GPUVertexBufferLayout[];

export const TOPOLOGY_SEGMENT_INSTANCE_VERTEX_BUFFERS = [
  defineFeatureVertexBuffer('instance', ['float32x3', 'float32x3', 'float32x4', 'float32x2']),
] satisfies readonly GPUVertexBufferLayout[];

export const MESH_GEOMETRY_MATERIAL_INSTANCE_VERTEX_BUFFERS = [
  PARTICLE_MESH_VERTEX_BUFFER,
  defineFeatureVertexBuffer(
    'instance',
    ['float32x3', 'float32x3', 'float32x3', 'float32x3', 'float32x4', 'float32x2'],
    4,
  ),
] satisfies readonly GPUVertexBufferLayout[];

export const WATER_INFO_POSITION_FLOW_VERTEX_BUFFERS = [
  defineFeatureVertexBuffer('vertex', ['float32x4', 'float32x2']),
] satisfies readonly GPUVertexBufferLayout[];

const PARTICLE_INPUT_BASE_BUFFERS: Readonly<Record<string, readonly GPUVertexBufferLayout[]>> = {
  [RENDER_FEATURE_VERTEX_LAYOUTS.billboardMaterialInputInstance]:
    BILLBOARD_MATERIAL_INSTANCE_VERTEX_BUFFERS,
  [RENDER_FEATURE_VERTEX_LAYOUTS.topologySegmentMaterialInputInstance]:
    TOPOLOGY_SEGMENT_INSTANCE_VERTEX_BUFFERS,
  [RENDER_FEATURE_VERTEX_LAYOUTS.meshGeometryMaterialInputInstance]:
    MESH_GEOMETRY_MATERIAL_INSTANCE_VERTEX_BUFFERS,
};

const NAMED_FEATURE_VERTEX_BUFFERS: Readonly<Record<string, readonly GPUVertexBufferLayout[]>> = {
  [RENDER_FEATURE_VERTEX_LAYOUTS.positionSizeColorInstance]:
    POSITION_SIZE_COLOR_INSTANCE_VERTEX_BUFFERS,
  [RENDER_FEATURE_VERTEX_LAYOUTS.billboardMaterialInstance]:
    BILLBOARD_MATERIAL_INSTANCE_VERTEX_BUFFERS,
  [RENDER_FEATURE_VERTEX_LAYOUTS.topologySegmentInstance]: TOPOLOGY_SEGMENT_INSTANCE_VERTEX_BUFFERS,
  [RENDER_FEATURE_VERTEX_LAYOUTS.meshGeometryMaterialInstance]:
    MESH_GEOMETRY_MATERIAL_INSTANCE_VERTEX_BUFFERS,
  [RENDER_FEATURE_VERTEX_LAYOUTS.waterInfoPositionFlow]: WATER_INFO_POSITION_FLOW_VERTEX_BUFFERS,
};

const PREPARED_MATERIAL_VERTEX_LAYOUTS: ReadonlySet<string> = new Set([
  'none',
  RENDER_FEATURE_VERTEX_LAYOUTS.billboardMaterialInstance,
  RENDER_FEATURE_VERTEX_LAYOUTS.billboardMaterialInputInstance,
  RENDER_FEATURE_VERTEX_LAYOUTS.topologySegmentInstance,
  RENDER_FEATURE_VERTEX_LAYOUTS.topologySegmentMaterialInputInstance,
  RENDER_FEATURE_VERTEX_LAYOUTS.meshGeometryMaterialInstance,
  RENDER_FEATURE_VERTEX_LAYOUTS.meshGeometryMaterialInputInstance,
]);

/** Vertex attributes a material PSO declares when the caller supplies no mesh map. */
export function materialPipelineVertexAttributes(
  meshAttributes: VertexAttributeMap | undefined,
  vertexLayout: string | undefined,
): VertexAttributeMap {
  if (meshAttributes !== undefined) return meshAttributes;
  if (vertexLayout === 'none') return {};
  if (vertexLayout === RENDER_FEATURE_VERTEX_LAYOUTS.positionSizeColorInstance)
    return PREPARED_INSTANCE_VERTEX_ATTRS;
  return isPreparedMaterialVertexLayout(vertexLayout)
    ? PREPARED_MATERIAL_INSTANCE_VERTEX_ATTRS
    : DEFAULT_VERTEX_ATTRIBUTE_MAP;
}

export function isPreparedMaterialVertexLayout(layout: string | undefined): boolean {
  return layout !== undefined && PREPARED_MATERIAL_VERTEX_LAYOUTS.has(layout);
}

export function particleMaterialInputVertexBuffers(
  vertexLayout: string | undefined,
  lanes?: number,
): readonly GPUVertexBufferLayout[] | undefined {
  const buffers =
    vertexLayout === undefined ? undefined : PARTICLE_INPUT_BASE_BUFFERS[vertexLayout];
  if (buffers === undefined || lanes === undefined) return undefined;
  if (!Number.isInteger(lanes) || lanes < 1 || lanes > 4)
    throw new RangeError('Particle material input layouts require 1 through 4 lanes');
  return buffers.map((buffer, index) => {
    if (index !== buffers.length - 1) return buffer;
    const attributes = [...buffer.attributes];
    const firstLocation = Math.max(...attributes.map((attribute) => attribute.shaderLocation)) + 1;
    return {
      ...buffer,
      arrayStride: buffer.arrayStride + lanes * 16,
      attributes: [
        ...attributes,
        ...Array.from({ length: lanes }, (_, lane) => ({
          shaderLocation: firstLocation + lane,
          offset: buffer.arrayStride + lane * 16,
          format: 'float32x4' as const,
        })),
      ],
    };
  });
}

const VALID_GPU_VERTEX_FORMATS = new Set<string>([
  'float32x2',
  'float32x3',
  'float32x4',
  'uint16x4',
  'unorm8x4',
  'unorm16x4',
  'uint32',
]);

function toGpuVertexFormat(
  format: GpuVertexBufferLayoutEntry['attributes'][number]['format'],
): GPUVertexFormat {
  if (VALID_GPU_VERTEX_FORMATS.has(format)) return format as GPUVertexFormat;
  throw new Error(`Unsupported geometry vertex format: ${format}`);
}

export function toGpuVertexBufferLayouts(
  entries: readonly GpuVertexBufferLayoutEntry[],
): readonly GPUVertexBufferLayout[] {
  return entries.map((entry) => ({
    arrayStride: entry.arrayStride,
    ...(entry.stepMode === undefined ? {} : { stepMode: entry.stepMode }),
    attributes: entry.attributes.map((attribute) => ({
      shaderLocation: attribute.shaderLocation,
      offset: attribute.offset,
      format: toGpuVertexFormat(attribute.format),
    })),
  }));
}

export function resolveWebGPUVertexBufferLayouts(options: {
  vertexInputContract: 'none' | 'render-material';
  vertexLayout: string | undefined;
  vertexLayoutProjection: VertexLayoutProjection | undefined;
  resolvedUvSetCount: number | undefined;
  layoutKind: string;
  meshAttributes: VertexAttributeMap | undefined;
  particleInputLanes: number | undefined;
}): readonly GPUVertexBufferLayout[] {
  const { vertexInputContract, vertexLayout, particleInputLanes } = options;
  if (vertexLayout === RENDER_FEATURE_VERTEX_LAYOUTS.clipPositionColor)
    return CLIP_POSITION_COLOR_VERTEX_BUFFERS;
  if (vertexInputContract === 'none') return [];
  const inputVertexBuffers = particleMaterialInputVertexBuffers(vertexLayout, particleInputLanes);
  if (inputVertexBuffers !== undefined) return inputVertexBuffers;
  const named = vertexLayout === undefined ? undefined : NAMED_FEATURE_VERTEX_BUFFERS[vertexLayout];
  if (named !== undefined) return named;
  return resolveGeometryVertexBufferLayouts(options);
}

function resolveGeometryVertexBufferLayouts(options: {
  vertexLayoutProjection: VertexLayoutProjection | undefined;
  resolvedUvSetCount: number | undefined;
  layoutKind: string;
  meshAttributes: VertexAttributeMap | undefined;
}): readonly GPUVertexBufferLayout[] {
  const { vertexLayoutProjection, resolvedUvSetCount, layoutKind, meshAttributes } = options;
  const uvOpts =
    resolvedUvSetCount !== undefined ? { shaderUvSetCount: resolvedUvSetCount } : undefined;
  if (vertexLayoutProjection !== undefined)
    return toGpuVertexBufferLayouts(
      deriveVertexBufferLayoutFromProjection(vertexLayoutProjection, uvOpts),
    );
  const isSkin = layoutKind === 'pbr-skin' || layoutKind === 'gpu-driven-cluster-skin';
  const attrs =
    meshAttributes ?? (isSkin ? SKIN_VERTEX_ATTRIBUTE_MAP : DEFAULT_VERTEX_ATTRIBUTE_MAP);
  const passUv = isSkin || (resolvedUvSetCount !== undefined && resolvedUvSetCount > 1);
  return toGpuVertexBufferLayouts(deriveVertexBufferLayout(attrs, passUv ? uvOpts : undefined));
}
