import {
  type BindingSetId,
  type BufferId,
  type KernelAssetApi,
  type KernelError,
  type KernelGraphBufferHandle,
  type KernelRenderGraphBuilderLike,
  type KernelStandardPipelineFrame,
  ok,
  type Result,
  type ShaderProgramId,
  TEXTURE_FORMAT_RGBA32_UINT,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { writeUintTableRangeWithWriter } from '../device/uint-table';
import type { RenderFeaturePassDeclaration } from '../features/plan';
import { deformationRasterExtent } from './raster-layout';
import { deformationRasterShader } from './shader';

const GPU_TEX_COPY_DST = 0x02;
const GPU_TEX_TEXTURE_BINDING = 0x04;
const VB_SLOT_BUFFER_FLAG = 0x8000_0000;

export type DeformationTexturePassDecl = Extract<
  RenderFeaturePassDeclaration,
  { readonly kind: 'deformation-texture' }
>;

export interface DeformationTextureResourceStore {
  readonly assets: KernelAssetApi;
  ensureDeformationRasterShader(volume: boolean): ShaderProgramId | undefined;
  ensureDeformationNodesTexture(key: string, width: number, height: number): TextureId | undefined;
}

export const DEFORMATION_RASTER_VERTEX_LAYOUTS: readonly GPUVertexBufferLayout[] = [
  {
    arrayStride: 64,
    stepMode: 'instance',
    attributes: Array.from({ length: 4 }, (_, i) => ({
      shaderLocation: i,
      offset: i * 16,
      format: 'float32x4' as const,
    })),
  },
  {
    arrayStride: 48,
    stepMode: 'instance',
    attributes: [
      { shaderLocation: 4, offset: 12, format: 'float32x3' },
      { shaderLocation: 5, offset: 24, format: 'float32x2' },
      { shaderLocation: 6, offset: 32, format: 'float32x4' },
    ],
  },
];

export function registerDeformationRasterShader(
  assets: KernelAssetApi,
  volume: boolean,
): ShaderProgramId | undefined {
  const label = volume ? 'flesh-texture-vertex' : 'cloth-texture-vertex';
  const res = assets.registerShaderProgram({
    code: deformationRasterShader(volume),
    vertexEntryPoint: 'deform',
    fragmentEntryPoint: 'publish',
    layoutFamilyId: 0,
    primitiveTopology: 'point-list',
    colorFormats: ['rgba32uint'],
    vertexBufferLayouts: DEFORMATION_RASTER_VERTEX_LAYOUTS,
    label,
  });
  return res.ok ? res.value : undefined;
}

export function createDeformationNodesTexture(
  assets: KernelAssetApi,
  label: string,
  width: number,
  height: number,
): TextureId | undefined {
  const res = assets.createTexture({
    width: Math.max(1, width),
    height: Math.max(1, height),
    format: TEXTURE_FORMAT_RGBA32_UINT,
    usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_DST,
    label,
  });
  return res.ok ? res.value : undefined;
}

/**
 * WebGL 2 / storage-less fallback: reads unsigned texels in the vertex stage and publishes the
 * packed GPU vertex output once per changed pose for every ordinary surface and shadow draw.
 * Uses RenderKernel's transient texture pool for the intermediate `rgba32uint` rows attachment.
 */
export function addDeformationTextureGraph(
  graph: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  store: DeformationTextureResourceStore,
  options: {
    readonly passName: string;
    readonly work: DeformationTexturePassDecl;
    readonly bindingHandle: KernelGraphBufferHandle;
    readonly outputHandle: KernelGraphBufferHandle;
    readonly resolveBindingBufferId: () => BufferId | undefined;
    readonly resolveOutputBufferId: () => BufferId | undefined;
    readonly resolveCurrentPass: () => DeformationTexturePassDecl | undefined;
    readonly isActive: () => boolean;
  },
): Result<void, KernelError> {
  const { passName, work, bindingHandle, outputHandle } = options;
  const shaderId = store.ensureDeformationRasterShader(work.volume);
  if (shaderId === undefined) return ok(undefined);
  const nodesKey = `${passName}.nodes`;
  const initialNodesId = store.ensureDeformationNodesTexture(nodesKey, work.width, work.height);
  if (initialNodesId === undefined) return ok(undefined);
  const nodes = graph.importTexture(
    nodesKey,
    { format: 'rgba32uint', width: work.width, height: work.height },
    () => store.ensureDeformationNodesTexture(nodesKey, work.width, work.height) ?? initialNodesId,
  );
  if (!nodes.ok) return nodes;
  const size = deformationRasterExtent(work.vertexCount);
  const rows = graph.createTexture(`${passName}.rows`, {
    format: 'rgba32uint',
    width: size.width,
    height: size.height,
  });
  if (!rows.ok) return rows;

  const shouldRun = (): boolean => {
    if (!options.isActive()) return false;
    const current = options.resolveCurrentPass() ?? work;
    return current.enabled !== false && current.pose !== undefined;
  };

  let bgId = 0;
  const draw = graph.addRasterPass(passName, {
    when: shouldRun,
    reads: [nodes.value],
    bufferReads: [bindingHandle, outputHandle],
    colorAttachments: [{ target: rows.value, loadOp: 'clear', storeOp: 'store' }],
    prepare(_frame, res) {
      const current = options.resolveCurrentPass() ?? work;
      const data = current.pose;
      const nodesTexId =
        store.ensureDeformationNodesTexture(nodesKey, current.width, current.height) ??
        initialNodesId;
      if (data !== undefined && store.assets.writeTextureRegion !== undefined) {
        const writeTex = store.assets.writeTextureRegion;
        writeUintTableRangeWithWriter(
          (buf, layout, origin, extent) => writeTex(nodesTexId, buf, layout, origin, extent),
          current.width,
          data.buffer as ArrayBuffer,
          data.byteOffset,
          data.byteLength,
        );
      }
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, nodes.value);
      bgId = b.finish();
    },
    encode(encoder) {
      const current = options.resolveCurrentPass() ?? work;
      const bindingBufId = options.resolveBindingBufferId();
      const outputBufId = options.resolveOutputBufferId();
      if (bindingBufId === undefined || outputBufId === undefined) return;
      encoder.setShaderPipeline(shaderId, 0, 0, 0);
      encoder.setBindGroup(0, bgId as BindingSetId);
      encoder.setVertexBuffer((0 | VB_SLOT_BUFFER_FLAG) >>> 0, bindingBufId, 0);
      encoder.setVertexBuffer((1 | VB_SLOT_BUFFER_FLAG) >>> 0, outputBufId, 0);
      encoder.draw(3, current.vertexCount);
    },
  });
  if (!draw.ok) return draw;

  if (graph.addCopyTextureToBufferPass === undefined) return ok(undefined);
  return graph.addCopyTextureToBufferPass(`${passName}.publish`, {
    when: shouldRun,
    source: rows.value,
    destination: outputHandle,
    width: size.width,
    height: size.height,
    bytesPerRow: size.width * 16,
  });
}
