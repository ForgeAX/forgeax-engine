import type { rhi } from '../../../../scripts/test/webgpu-test-harness';

type OkValue<T> = T extends { readonly ok: true; readonly value: infer V } ? V : never;

export type RhiInstance = typeof rhi;
export type RhiAdapter = OkValue<Awaited<ReturnType<RhiInstance['requestAdapter']>>>;
export type RequestDeviceOptions = NonNullable<Parameters<RhiAdapter['requestDevice']>[0]>;
export type RhiDevice = OkValue<Awaited<ReturnType<RhiAdapter['requestDevice']>>>;
export type RhiQueue = RhiDevice['queue'];
export type Buffer = OkValue<ReturnType<RhiDevice['createBuffer']>>;
export type BufferDescriptor = Parameters<RhiDevice['createBuffer']>[0];
export type Texture = OkValue<ReturnType<RhiDevice['createTexture']>>;
export type TextureDescriptor = Parameters<RhiDevice['createTexture']>[0];
export type TextureView = OkValue<ReturnType<RhiDevice['createTextureView']>>;
export type TextureViewDescriptor = NonNullable<Parameters<RhiDevice['createTextureView']>[1]>;
export type Sampler = OkValue<ReturnType<RhiDevice['createSampler']>>;
export type SamplerDescriptor = NonNullable<Parameters<RhiDevice['createSampler']>[0]>;
export type BindGroupLayout = OkValue<ReturnType<RhiDevice['createBindGroupLayout']>>;
export type BindGroupLayoutDescriptor = Parameters<RhiDevice['createBindGroupLayout']>[0];
export type BindGroupLayoutEntry = BindGroupLayoutDescriptor['entries'][number];
export type PipelineLayout = OkValue<ReturnType<RhiDevice['createPipelineLayout']>>;
export type PipelineLayoutDescriptor = Parameters<RhiDevice['createPipelineLayout']>[0];
export type BindGroup = OkValue<ReturnType<RhiDevice['createBindGroup']>>;
export type BindGroupDescriptor = Parameters<RhiDevice['createBindGroup']>[0];
export type BindGroupEntry = BindGroupDescriptor['entries'][number];
export type RenderPipeline = OkValue<ReturnType<RhiDevice['createRenderPipeline']>>;
export type RenderPipelineDescriptor = Parameters<RhiDevice['createRenderPipeline']>[0];
export type ShaderModule = RenderPipelineDescriptor['vertex']['module'];
export type RhiCommandEncoder = OkValue<ReturnType<RhiDevice['createCommandEncoder']>>;
export type CommandEncoderDescriptor = NonNullable<
  Parameters<RhiDevice['createCommandEncoder']>[0]
>;
export type CommandBuffer = OkValue<ReturnType<RhiCommandEncoder['finish']>>;
export type RenderPassDescriptor = Parameters<RhiCommandEncoder['beginRenderPass']>[0];
export type RhiRenderPassEncoder = ReturnType<RhiCommandEncoder['beginRenderPass']>;
export type RhiRenderCommands = Pick<
  RhiRenderPassEncoder,
  | 'setPipeline'
  | 'setBindGroup'
  | 'setVertexBuffer'
  | 'setIndexBuffer'
  | 'draw'
  | 'drawIndexed'
  | 'drawIndirect'
  | 'drawIndexedIndirect'
>;
export type RenderBundle = OkValue<
  ReturnType<OkValue<ReturnType<RhiDevice['createRenderBundleEncoder']>>['finish']>
>;
export type CanvasConfiguration = Parameters<
  OkValue<ReturnType<RhiDevice['configureCanvas']>>['reconfigure']
>[0];
export interface RhiRenderPipelineOps {
  getBindGroupLayout?(index: number): BindGroupLayout;
}
export type ShaderModuleDescriptor = Parameters<RhiDevice['createShaderModule']>[0];
