import type { GraphResourceResolver, GraphTextureView } from '@forgeax/engine-render-graph';
import {
  type BindGroup,
  type BindGroupEntry,
  type BindGroupLayout,
  type Buffer,
  RhiError,
  type RhiRenderPassEncoder,
  type Sampler,
  type TextureView,
} from '@forgeax/engine-rhi';
import { bgBuf, bgSamp, bgView } from '../assembly/bgl-helpers';
import { BLOOM_UNIFORM_PARAMS_STRIDE_BYTES } from '../assembly/webgpu-ready-contract';
import { standardBloomAdmitted } from '../bloom-admission';
import { unwrapRhi } from './helpers';
import type { _InternalRenderPipelineContext } from './render-context';

const ports = {
  horizontal: {
    pipeline: 'bloomHorizontalPipeline',
    layout: 'bloomHorizontalBindGroupLayout',
    buffer: 'bloomHorizontalParamsBuffer',
  },
  vertical: {
    pipeline: 'bloomVerticalPipeline',
    layout: 'bloomVerticalBindGroupLayout',
    buffer: 'bloomVerticalParamsBuffer',
  },
  composite: {
    pipeline: 'bloomCompositePipeline',
    layout: 'bloomCompositeBindGroupLayout',
    buffer: 'bloomCompositeParamsBuffer',
  },
} as const;

export type BloomStage = keyof typeof ports;

/** One physical draw owns its input slots, current binding and uniform upload bytes. */
export class BloomDraw {
  private readonly views: TextureView[] = [];
  private readonly uniform = new Float32Array(4);
  private readonly offset: number;
  private readonly ports: (typeof ports)[BloomStage];
  private group?: BindGroup | undefined;
  private layout?: BindGroupLayout;
  private buffer?: Buffer;
  private sampler?: Sampler;

  constructor(
    private readonly name: string,
    private readonly stage: BloomStage,
    private readonly inputs: readonly GraphTextureView[],
    private readonly level: number,
    private readonly levelCount: number,
    private readonly packed: boolean,
  ) {
    this.ports = ports[stage];
    this.offset = level * BLOOM_UNIFORM_PARAMS_STRIDE_BYTES;
    this.uniform[0] = level;
    this.uniform[3] = Number(packed);
  }

  private writeWeights(radius: number): void {
    const factor = 1 - 0.2 * this.level;
    const scale = 1 - 2 * radius;
    const first = this.packed ? this.level : 0;
    const count = this.levelCount - first;
    const sum = count * (1 - 0.2 * first - 0.1 * (count - 1));
    const weight = (factor * scale + 1.2 * radius) / (sum * scale + 1.2 * count * radius);
    this.uniform[1] = weight;
    this.uniform[2] = this.inputs.length === 2 ? (this.packed ? 1 - weight : 1) : 0;
  }

  private bindGroupEntries(buffer: Buffer, sampler: Sampler): BindGroupEntry[] {
    const entries: BindGroupEntry[] = this.views.map((view, i) => bgView(i, view));
    const filterInput = this.views[0];
    if (this.stage === 'vertical' && this.views.length === 1 && filterInput !== undefined)
      entries.push(bgView(1, filterInput));
    entries.push(
      bgSamp(entries.length, sampler),
      bgBuf(entries.length + 1, buffer, this.offset, this.uniform.byteLength),
    );
    return entries;
  }

  encode(
    frame: _InternalRenderPipelineContext,
    pass: RhiRenderPassEncoder,
    resources: Pick<GraphResourceResolver, 'textureView'>,
  ): void {
    const { camera, bloomResources: owner } = frame;
    if (!standardBloomAdmitted(camera) || !frame.tonemapActive) return;
    const pipeline = owner?.[this.ports.pipeline];
    const layout = owner?.[this.ports.layout];
    const buffer = owner?.[this.ports.buffer];
    const sampler = owner?.bloomSampler;
    if (!pipeline || !layout || !buffer || !sampler)
      throw RhiError.runtimeFailure(
        `Bloom resources for ${this.name} are ready before encoding`,
        'repair the Bloom candidate resources before retrying the frame',
      );
    for (let i = 0; i < this.inputs.length; i++) {
      const view = unwrapRhi(resources.textureView(this.inputs[i] as GraphTextureView));
      if (view !== this.views[i]) {
        this.group = undefined;
        this.views[i] = view;
      }
    }
    if (this.stage === 'vertical') this.writeWeights(camera.bloomRadius);
    else if (this.stage === 'composite') this.uniform[0] = camera.bloomIntensity;
    const device = frame.runtime.device;
    unwrapRhi(device.queue.writeBuffer(buffer, this.offset, this.uniform));
    frame.frameState.bloomFrameReceipts ??= {
      uploadCount: 0,
      bindGroupCount: 0,
      encodeCount: 0,
    };
    const receipts = frame.frameState.bloomFrameReceipts;
    receipts.uploadCount++;
    if (
      !this.group ||
      this.layout !== layout ||
      this.buffer !== buffer ||
      this.sampler !== sampler
    ) {
      this.group = unwrapRhi(
        device.createBindGroup({
          label: `${this.name}-bg`,
          layout,
          entries: this.bindGroupEntries(buffer, sampler),
        }),
      );
      this.layout = layout;
      this.buffer = buffer;
      this.sampler = sampler;
      frame.bindGroupCounts.createBindGroup++;
      frame.bindGroupCounts.keys.push(this.name);
    }
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, this.group);
    receipts.bindGroupCount++;
    pass.draw(3, 1, 0, 0);
    receipts.encodeCount++;
  }
}
