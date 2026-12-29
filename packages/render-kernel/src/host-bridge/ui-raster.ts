import { RENDER_CORE_WGSL_ASSETS as RENDER_WGSL_ASSETS } from '@forgeax/engine-shader/internal/render-assets-core';
import type {
  UiGpuDataTexture,
  UiGpuFrame,
  UiGpuPass,
  UiGpuShaders,
  UiPaintSource,
} from '@forgeax/engine-types';

type OutputColorSpace = 'srgb' | 'display-p3';

export const STAGE_F = 0x2;
export const STAGE_VF = 0x1 | 0x2;
export function bglBuf(
  binding: number,
  visibility: number,
  type: GPUBufferBindingType = 'uniform',
  hasDynamicOffset?: boolean,
  minBindingSize?: number,
): GPUBindGroupLayoutEntry {
  return {
    binding,
    visibility,
    buffer: {
      type,
      ...(hasDynamicOffset === undefined ? {} : { hasDynamicOffset }),
      ...(minBindingSize === undefined ? {} : { minBindingSize }),
    },
  };
}
export function bglTex(
  binding: number,
  visibility: number,
  sampleType: GPUTextureSampleType = 'float',
  viewDimension: GPUTextureViewDimension = '2d',
  multisampled?: boolean,
): GPUBindGroupLayoutEntry {
  return {
    binding,
    visibility,
    texture: {
      sampleType,
      viewDimension,
      ...(multisampled === undefined ? {} : { multisampled }),
    },
  };
}
export function bglSamp(
  binding: number,
  visibility: number,
  type: GPUSamplerBindingType = 'filtering',
): GPUBindGroupLayoutEntry {
  return { binding, visibility, sampler: { type } };
}
export function bgBuf(
  binding: number,
  buffer: GPUBuffer,
  offset?: number,
  size?: number,
): GPUBindGroupEntry {
  return {
    binding,
    resource: {
      buffer,
      ...(offset === undefined ? {} : { offset }),
      ...(size === undefined ? {} : { size }),
    },
  };
}
export function bgView(binding: number, value: GPUTextureView): GPUBindGroupEntry {
  return { binding, resource: value };
}
export function bgSamp(binding: number, value: GPUSampler): GPUBindGroupEntry {
  return { binding, resource: value };
}
export function getOrInit<K, V>(
  map: { get(key: K): V | undefined; set(key: K, value: V): unknown },
  key: K,
  create: () => V,
): V {
  const existing = map.get(key);
  if (existing !== undefined) return existing;
  const created = create();
  map.set(key, created);
  return created;
}
export function createFullscreenRenderPipeline(
  device: Pick<GPUDevice, 'createRenderPipeline'>,
  options: { readonly [K in 'vertexEntry' | 'fragmentEntry']?: string } & {
    readonly label: string;
    readonly layout: GPUPipelineLayout;
    readonly module: GPUShaderModule;
    readonly targets: readonly (GPUColorTargetState | null)[];
    readonly depthStencil?: GPUDepthStencilState;
    readonly sampleCount?: 1 | 4;
    readonly topology?: GPUPrimitiveTopology;
    readonly cullMode?: GPUCullMode;
  },
): GPURenderPipeline {
  return device.createRenderPipeline({
    label: options.label,
    layout: options.layout,
    vertex: { module: options.module, entryPoint: options.vertexEntry ?? 'vs_main', buffers: [] },
    fragment: {
      module: options.module,
      entryPoint: options.fragmentEntry ?? 'fs_main',
      targets: [...options.targets],
    },
    primitive: {
      topology: options.topology ?? 'triangle-list',
      cullMode: options.cullMode ?? 'none',
    },
    ...(options.depthStencil === undefined ? {} : { depthStencil: options.depthStencil }),
    ...(options.sampleCount === undefined ? {} : { multisample: { count: options.sampleCount } }),
  });
}

const sampled = (binding: number, sampleType: 'uint' | 'float'): GPUBindGroupLayoutEntry =>
  bglTex(binding, STAGE_VF, sampleType);
const UI_GPU_PIPELINES = {
  strip: {
    stride: 24,
    formats: ['uint32', 'uint32', 'uint32', 'uint32', 'uint32', 'uint32'],
    groups: [
      [sampled(0, 'uint'), bglBuf(1, STAGE_VF, 'uniform', false, 32), sampled(2, 'float')],
      [sampled(0, 'float')],
      [sampled(0, 'uint')],
      [sampled(0, 'float')],
    ],
  },
  clear: { stride: 28, formats: ['uint32x2', 'uint32x2', 'uint32x2', 'uint32'], groups: [] },
  blend: {
    stride: 32,
    formats: Array<GPUVertexFormat>(8).fill('uint32'),
    groups: [[sampled(0, 'float'), sampled(1, 'float'), sampled(2, 'uint')]],
  },
  copy: {
    stride: 16,
    formats: Array<GPUVertexFormat>(4).fill('uint32'),
    groups: [[sampled(0, 'float')]],
  },
  filter: {
    stride: 36,
    formats: Array<GPUVertexFormat>(9).fill('uint32'),
    groups: [
      [sampled(0, 'uint')],
      [sampled(0, 'float'), bglSamp(1, STAGE_F)],
      [sampled(0, 'float')],
    ],
  },
} satisfies Record<
  UiGpuPass['kind'],
  {
    stride: number;
    formats: GPUVertexFormat[];
    groups: GPUBindGroupLayoutEntry[][];
  }
>;
function defaultFail(detail: string): Error {
  return Object.assign(new Error(`UI raster: ${detail}`), {
    code: 'renderer-contract-failure',
    detail: { operation: 'draw', cause: `UI raster: ${detail}` },
  });
}
type Image = Record<'width' | 'height', number> & {
  texture: GPUTexture;
  view: GPUTextureView;
  format: GPUTextureFormat;
};
type Pipeline = { pipeline: GPURenderPipeline; layouts: GPUBindGroupLayout[] };
type CompiledUiPass =
  | {
      readonly kind: 'clear-target';
      readonly label: string;
      readonly view: GPUTextureView;
    }
  | (Readonly<Record<'offset' | 'byteLength' | 'instanceCount', number>> & {
      readonly kind: 'draw';
      readonly label: string;
      readonly view: GPUTextureView;
      readonly pipeline: GPURenderPipeline;
      readonly groups: readonly GPUBindGroup[];
      readonly instanceBuffer: GPUBuffer;
    });
export type UiRetire = (owner: GPUDevice, release: () => void) => void;
export async function createGpuUiRaster(options: {
  readonly createContractError?: ((detail: string) => Error) | undefined;
  readonly device: GPUDevice;
  readonly shaders: UiGpuShaders;
  readonly createShaderModule: (device: GPUDevice, source: string) => Promise<GPUShaderModule>;
  readonly retire: UiRetire;
}) {
  const fail = (detail: string): never => {
    throw (options.createContractError ?? defaultFail)(detail);
  };
  let device = options.device,
    pipelines = new Map<UiGpuPass['kind'], Pipeline>();
  let sampler: GPUSampler;
  const textures = new Map<string, Image>(),
    uniforms = new Map<number, GPUBuffer>();
  let instances: GPUBuffer | undefined,
    instanceCapacity = 0;
  let compiledPasses: CompiledUiPass[] = [],
    lastFrame: UiGpuFrame | undefined,
    pending = false;
  let disposed = false;
  async function initialize(next: GPUDevice): Promise<void> {
    if (next.limits.maxBindGroups < 4 || next.limits.maxVertexAttributes < 9)
      fail('device requires four bind groups and nine vertex attributes');
    const nextPipelines = new Map<UiGpuPass['kind'], Pipeline>();
    for (const kind of Object.keys(UI_GPU_PIPELINES) as UiGpuPass['kind'][]) {
      const contract = UI_GPU_PIPELINES[kind];
      const module = await options.createShaderModule(next, options.shaders[kind]);
      const layouts = contract.groups.map((entries) => next.createBindGroupLayout({ entries }));
      let offset = 0;
      const attributes = contract.formats.map((format, shaderLocation) => {
        const attribute = { format, shaderLocation, offset };
        offset += format === 'uint32x2' ? 8 : 4;
        return attribute;
      });
      const pipeline = next.createRenderPipeline({
        label: `ui-raster-${kind}`,
        layout: next.createPipelineLayout({ bindGroupLayouts: layouts }),
        vertex: {
          module,
          entryPoint: 'vs_main',
          buffers: [{ arrayStride: contract.stride, stepMode: 'instance', attributes }],
        },
        fragment: {
          module,
          entryPoint: 'fs_main',
          targets: [
            {
              format: 'rgba8unorm',
              ...(kind === 'strip'
                ? {
                    blend: {
                      color: {
                        operation: 'add' as const,
                        srcFactor: 'one' as const,
                        dstFactor: 'one-minus-src-alpha' as const,
                      },
                      alpha: {
                        operation: 'add' as const,
                        srcFactor: 'one' as const,
                        dstFactor: 'one-minus-src-alpha' as const,
                      },
                    },
                  }
                : {}),
            },
          ],
        },
        primitive: { topology: 'triangle-strip', cullMode: 'none' },
      });
      nextPipelines.set(kind, { pipeline, layouts });
    }
    if (disposed) return;
    device = next;
    pipelines = nextPipelines;
    sampler = next.createSampler({
      minFilter: 'linear',
      magFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    });
  }
  function retireTexture(image: Image): void {
    const owner = device;
    options.retire(owner, () => image.texture.destroy());
  }
  function retireBuffer(buffer: GPUBuffer): void {
    const owner = device;
    options.retire(owner, () => buffer.destroy());
  }
  function discardCompiled(): void {
    compiledPasses = [];
  }
  function releaseResources(): void {
    discardCompiled();
    for (const image of textures.values()) retireTexture(image);
    textures.clear();
    for (const uniform of uniforms.values()) retireBuffer(uniform);
    uniforms.clear();
    if (instances !== undefined) retireBuffer(instances);
    instances = undefined;
    instanceCapacity = 0;
    pipelines.clear();
  }
  function image(
    key: string,
    width: number,
    height: number,
    format: GPUTextureFormat,
    renderable = false,
  ): Image {
    let current = textures.get(key);
    if (
      current !== undefined &&
      (current.width !== width || current.height !== height || current.format !== format)
    ) {
      retireTexture(current);
      textures.delete(key);
      current = undefined;
    }
    if (current === undefined) {
      const texture = device.createTexture({
        label: `ui-${key}`,
        format,
        size: { width, height, depthOrArrayLayers: 1 },
        usage: 0x01 | 0x02 | 0x04 | (renderable ? 0x10 : 0),
        textureBindingViewDimension: '2d',
      } as GPUTextureDescriptor);
      current = {
        texture,
        view: texture.createView({ format }),
        width,
        height,
        format,
      };
      textures.set(key, current);
    }
    return current;
  }
  function upload(target: Image, data: Uint8Array): void {
    device.queue.writeTexture(
      { texture: target.texture },
      data as BufferSource,
      {
        bytesPerRow: target.width * (target.format === 'rgba32uint' ? 16 : 4),
        rowsPerImage: target.height,
      },
      { width: target.width, height: target.height, depthOrArrayLayers: 1 },
    );
  }
  function integer(n: number, label: string, maximum = 0xffffffff): void {
    if (!Number.isSafeInteger(n) || n < 0 || n > maximum)
      fail(`${label} is outside its integer range`);
  }
  function extent(width: number, height: number): void {
    integer(width, 'width', Math.min(65535, device.limits.maxTextureDimension2D));
    integer(height, 'height', Math.min(65535, device.limits.maxTextureDimension2D));
    if (width === 0 || height === 0) fail('texture extent must be nonzero');
  }
  function dataTexture(data: UiGpuDataTexture, bytesPerPixel: number, powerOfTwo = false): void {
    extent(data.width, data.height);
    if (
      !(data.data instanceof Uint8Array) ||
      data.data.byteLength !== data.width * data.height * bytesPerPixel
    )
      fail('texture byte count differs from its extent');
    if (powerOfTwo && (data.width & (data.width - 1)) !== 0)
      fail('packed data texture width must be a power of two');
  }
  function validatePassReads(
    pass: UiGpuFrame['passes'][number],
    ids: ReadonlySet<number>,
    read: (id: number) => void,
  ): void {
    switch (pass.kind) {
      case 'strip':
        if (pass.child !== null) read(pass.child);
        if (pass.image !== null && !ids.has(pass.image)) fail('unknown image id');
        break;
      case 'clear':
        break;
      case 'blend':
        read(pass.even);
        read(pass.odd);
        break;
      case 'copy':
      case 'filter':
        read(pass.source);
        break;
    }
  }
  function validate(frame: UiGpuFrame): Set<number> {
    if (frame.version !== 1) fail('unsupported prepared scene version');
    extent(frame.width, frame.height);
    extent(frame.layerWidth, frame.layerHeight);
    if (frame.layerPages.length !== 2) fail('expected two layer parities');
    const targets = new Set([0]);
    if (frame.scratch) targets.add(1);
    for (const [parity, count] of frame.layerPages.entries()) {
      integer(count, 'layer page count', 32766);
      for (let page = 0; page < count; page++) targets.add(2 + 2 * page + parity);
    }
    dataTexture(frame.alphas, 16, true);
    dataTexture(frame.paints, 16, true);
    dataTexture(frame.filterData, 16);
    dataTexture(frame.gradients, 4);
    const ids = new Set<number>();
    for (const item of frame.images) {
      integer(item.id, 'image id');
      dataTexture(item, 4);
      if (ids.has(item.id)) fail('duplicate image id');
      ids.add(item.id);
    }
    let bytes = 0;
    const target = (id: number) => {
      if (!targets.has(id)) fail(`unknown target ${id}`);
    };
    for (const pass of frame.passes) {
      const contract = UI_GPU_PIPELINES[pass.kind];
      if (
        contract === undefined ||
        !(pass.instances instanceof Uint8Array) ||
        pass.instances.byteLength % contract.stride !== 0
      )
        fail('invalid raster pass or packed instance stride');
      bytes += pass.instances.byteLength;
      const output = pass.kind === 'blend' ? 1 : pass.target;
      target(output);
      const read = (id: number) => {
        target(id);
        if (id === output) fail('a raster pass reads its own output');
      };
      validatePassReads(pass, ids, read);
    }
    if (bytes > device.limits.maxBufferSize) fail('instance work exceeds the device buffer limit');
    return targets;
  }
  function syncFrameTexturesAndPrune(frame: UiGpuFrame, targets: ReadonlySet<number>): void {
    const live = new Set(['dummy', 'alphas', 'paints', 'gradients', 'filterData']);
    upload(image('dummy', 1, 1, 'rgba8unorm'), new Uint8Array(4));
    for (const id of targets) {
      const key = `target:${id}`;
      live.add(key);
      image(
        key,
        id === 0 ? frame.width : frame.layerWidth,
        id === 0 ? frame.height : frame.layerHeight,
        'rgba8unorm',
        true,
      );
    }
    for (const name of ['alphas', 'paints', 'gradients', 'filterData'] as const) {
      const data = frame[name];
      upload(
        image(name, data.width, data.height, name === 'gradients' ? 'rgba8unorm' : 'rgba32uint'),
        data.data,
      );
    }
    for (const item of frame.images) {
      const key = `image:${item.id}`;
      live.add(key);
      const previous = textures.get(key);
      const next = image(key, item.width, item.height, 'rgba8unorm');
      if (next !== previous) upload(next, item.data);
    }
    for (const [key, retired] of textures) {
      if (!live.has(key)) {
        textures.delete(key);
        retireTexture(retired);
      }
    }
    for (const [id, buffer] of uniforms) {
      if (!targets.has(id)) {
        uniforms.delete(id);
        retireBuffer(buffer);
      }
    }
  }
  function bindUiPassGroups(
    pass: UiGpuFrame['passes'][number],
    output: number,
    scratch: boolean,
    config: (t: number) => GPUBuffer,
    textureEntry: (b: number, k: string) => GPUBindGroupEntry,
    bind: (entries: GPUBindGroupEntry[]) => void,
  ): void {
    switch (pass.kind) {
      case 'strip': {
        const uniform = config(output);
        bind([
          textureEntry(0, 'alphas'),
          bgBuf(1, uniform, undefined, 32),
          textureEntry(2, pass.child === null ? 'dummy' : `target:${pass.child}`),
        ]);
        bind([textureEntry(0, pass.image === null ? 'dummy' : `image:${pass.image}`)]);
        bind([textureEntry(0, 'paints')]);
        bind([textureEntry(0, 'gradients')]);
        break;
      }
      case 'clear':
        break;
      case 'blend':
        bind([
          textureEntry(0, `target:${pass.even}`),
          textureEntry(1, `target:${pass.odd}`),
          textureEntry(2, 'alphas'),
        ]);
        break;
      case 'copy':
        bind([textureEntry(0, `target:${pass.source}`)]);
        break;
      case 'filter':
        bind([textureEntry(0, 'filterData')]);
        bind([textureEntry(0, `target:${pass.source}`), bgSamp(1, sampler)]);
        bind([textureEntry(0, scratch ? 'target:1' : 'dummy')]);
        break;
    }
  }
  function prepare(frame: UiGpuFrame): void {
    if (disposed) fail('raster owner is disposed');
    const targets = validate(frame);
    discardCompiled();
    syncFrameTexturesAndPrune(frame, targets);
    const total = frame.passes.reduce((sum, pass) => sum + pass.instances.byteLength, 0);
    if (instances === undefined || total > instanceCapacity) {
      if (instances !== undefined) retireBuffer(instances);
      instanceCapacity = Math.max(4, total);
      instances = device.createBuffer({
        label: 'ui-raster-instances',
        size: instanceCapacity,
        usage: 0x08 | 0x20,
      });
    }
    const instanceBuffer = instances,
      packed = new Uint8Array(total);
    let cursor = 0;
    for (const pass of frame.passes) {
      packed.set(pass.instances, cursor);
      cursor += pass.instances.byteLength;
    }
    if (total > 0) device.queue.writeBuffer(instanceBuffer, 0, packed);
    const nextPasses: CompiledUiPass[] = [];
    for (const id of targets) {
      if (id === 1) continue;
      const targetImage = textures.get(`target:${id}`) ?? fail(`missing target ${id}`);
      nextPasses.push({
        kind: 'clear-target',
        label: `ui-clear-target-${id}`,
        view: targetImage.view,
      });
    }
    const configuration = new Map<number, GPUBuffer>();
    const config = (target: number): GPUBuffer =>
      getOrInit(configuration, target, () => {
        const buffer = getOrInit(uniforms, target, () =>
          device.createBuffer({ label: `ui-config-${target}`, size: 32, usage: 0x08 | 0x40 }),
        );
        const output = textures.get(`target:${target}`) ?? fail(`missing target ${target}`);
        device.queue.writeBuffer(
          buffer,
          0,
          new Uint32Array([
            output.width,
            output.height,
            4,
            Math.log2(frame.alphas.width),
            Math.log2(frame.paints.width),
            0,
            0,
            0,
          ]),
        );
        return buffer;
      });
    cursor = 0;
    for (const [index, pass] of frame.passes.entries()) {
      const offset = cursor;
      cursor += pass.instances.byteLength;
      if (pass.instances.byteLength === 0) continue;
      const contract = UI_GPU_PIPELINES[pass.kind];
      const pipeline = pipelines.get(pass.kind) ?? fail(`missing pipeline ${pass.kind}`);
      const output = pass.kind === 'blend' ? 1 : pass.target,
        reads = new Set<string>();
      const textureEntry = (binding: number, key: string): GPUBindGroupEntry => {
        reads.add(key);
        const texture = textures.get(key) ?? fail(`missing texture ${key}`);
        return bgView(binding, texture.view);
      };
      const groups: GPUBindGroup[] = [];
      const bind = (entries: GPUBindGroupEntry[]) => {
        const layout = pipeline.layouts[groups.length] ?? fail('missing bind group layout');
        groups.push(device.createBindGroup({ layout, entries }));
      };
      bindUiPassGroups(pass, output, frame.scratch, config, textureEntry, bind);
      if (reads.has(`target:${output}`)) fail('raster pass has a sampled/attachment alias');
      const targetImage = textures.get(`target:${output}`) ?? fail(`missing target ${output}`);
      nextPasses.push({
        kind: 'draw',
        label: `ui-raster-${pass.kind}-${index}`,
        view: targetImage.view,
        pipeline: pipeline.pipeline,
        groups,
        instanceBuffer,
        offset,
        byteLength: pass.instances.byteLength,
        instanceCount: pass.instances.byteLength / contract.stride,
      });
    }
    compiledPasses = nextPasses;
    lastFrame = frame;
    pending = true;
  }
  await initialize(device);
  return {
    get texture(): GPUTexture | undefined {
      return textures.get('target:0')?.texture;
    },
    prepare,
    encode(encoder: GPUCommandEncoder): void {
      if (!pending || compiledPasses.length === 0) return;
      for (const pass of compiledPasses) {
        if (pass.kind === 'clear-target') {
          const rp = encoder.beginRenderPass({
            label: pass.label,
            colorAttachments: [
              {
                view: pass.view,
                loadOp: 'clear',
                storeOp: 'store',
                clearValue: { r: 0, g: 0, b: 0, a: 0 },
              },
            ],
          });
          rp.end();
        } else {
          const rp = encoder.beginRenderPass({
            label: pass.label,
            colorAttachments: [
              {
                view: pass.view,
                loadOp: 'load',
                storeOp: 'store',
              },
            ],
          });
          rp.setPipeline(pass.pipeline);
          for (let slot = 0; slot < pass.groups.length; slot += 1) {
            const group = pass.groups[slot];
            if (group !== undefined) rp.setBindGroup(slot, group);
          }
          rp.setVertexBuffer(0, pass.instanceBuffer, pass.offset, pass.byteLength);
          rp.draw(4, pass.instanceCount);
          rp.end();
        }
      }
      pending = false;
    },
    async recover(next: GPUDevice): Promise<void> {
      releaseResources();
      await initialize(next);
      if (!disposed && lastFrame !== undefined) prepare(lastFrame);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      releaseResources();
      lastFrame = undefined;
    },
  };
}

type SurfaceUiFailureCodeU0 = 'ui-paint-extent-mismatch' | 'ui-paint-invalid-bytes';
type SurfaceUiFailureCodeU1 = 'ui-raster-failed' | 'ui-device-operation-failed';
export type SurfaceUiFailureCode = SurfaceUiFailureCodeU0 | SurfaceUiFailureCodeU1;
export interface SurfaceUiFailed {
  readonly kind: 'failed';
  readonly frame: number;
  readonly code: SurfaceUiFailureCode;
  readonly detail: string;
}
export type SurfaceUiOutcome =
  | (Readonly<Record<'frame' | 'generation', number>> & { readonly kind: 'painted' | 'retained' })
  | SurfaceUiFailed;
export type SurfaceUiEncodeOutcome = { readonly kind: 'encoded' } | SurfaceUiFailed;
export interface UiCompositorHandle {
  readonly output: GPUTexture | undefined;
  readonly generation: number;
  recover(nextDevice: GPUDevice): Promise<void>;
  prepare(
    frame: number,
    timeMs: number,
    nextWidth: number,
    nextHeight: number,
    colorSpace: OutputColorSpace,
    capture: boolean,
  ): SurfaceUiOutcome;
  encode(
    frame: number,
    encoder: GPUCommandEncoder,
    surface: GPUTexture,
    clear: boolean,
    nativePassNames?: string[],
  ): SurfaceUiEncodeOutcome;
  dispose(): void;
}
let nextPassGeneration = 1;
function allocateRenderPassGeneration(): number {
  return nextPassGeneration++;
}
const RAW_UI_COMP_SOURCE = RENDER_WGSL_ASSETS['assembly/ui-compositor'];
function failureDetail(cause: unknown): string {
  if (
    cause &&
    typeof cause === 'object' &&
    'detail' in cause &&
    cause.detail &&
    typeof (cause.detail as { cause?: unknown }).cause === 'string'
  )
    return (cause.detail as { cause: string }).cause;
  return cause instanceof Error ? cause.message : String(cause);
}
export async function createUiCompositor(options: {
  readonly gamutWgsl?: string | undefined;
  readonly createContractError?: ((detail: string) => Error) | undefined;
  readonly source: UiPaintSource;
  readonly device: GPUDevice;
  readonly format: GPUTextureFormat;
  readonly createShaderModule: (device: GPUDevice, source: string) => Promise<GPUShaderModule>;
  readonly retire: UiRetire;
}): Promise<UiCompositorHandle> {
  let device = options.device,
    module = await options.createShaderModule(
      device,
      RAW_UI_COMP_SOURCE.replace('__FX_RTPL_0__', options.gamutWgsl ?? ''),
    );
  const raster =
    options.source.kind === 'sparse-strips'
      ? await createGpuUiRaster({
          device,
          shaders: options.source.shaders,
          createShaderModule: options.createShaderModule,
          retire: options.retire,
        })
      : undefined;
  let layout: GPUBindGroupLayout | undefined, texture: GPUTexture | undefined;
  let binding: GPUBindGroup | undefined,
    width = 0,
    height = 0,
    pixels: Uint8Array | undefined;
  let uploaded = false;
  const pipelines = new Map<OutputColorSpace, GPURenderPipeline>();
  let color: OutputColorSpace | undefined, layerPipeline: GPURenderPipeline | undefined;
  let preparedFrame: number | undefined,
    generation = 0;
  let output: { texture: GPUTexture; view: GPUTextureView; binding: GPUBindGroup } | undefined;
  let presentPipeline: GPURenderPipeline | undefined,
    disposed = false;
  function retireTexture(): void {
    const retired = texture,
      owner = device;
    texture = undefined;
    binding = undefined;
    if (retired !== undefined && raster === undefined)
      options.retire(owner, () => retired.destroy());
  }
  function retireOutput(): void {
    const retired = output,
      owner = device;
    output = undefined;
    if (retired !== undefined) options.retire(owner, () => retired.texture.destroy());
  }
  function resize(nextWidth: number, nextHeight: number): void {
    retireOutput();
    width = nextWidth;
    height = nextHeight;
    generation = 0;
  }
  type Painted = boolean | SurfaceUiFailed;
  const fail = (frame: number, code: SurfaceUiFailureCode, detail: string): SurfaceUiFailed => ({
    kind: 'failed',
    frame,
    code,
    detail,
  });
  function paintSparse(
    source: Extract<UiPaintSource, { kind: 'sparse-strips' }>,
    frame: number,
    timeMs: number,
    nextWidth: number,
    nextHeight: number,
  ): Painted {
    if (raster === undefined)
      return fail(frame, 'ui-raster-failed', 'UI GPU raster is not initialized');
    const changed = source.paint(timeMs, nextWidth, nextHeight);
    if (changed !== null) {
      if (changed.width !== nextWidth || changed.height !== nextHeight)
        return fail(
          frame,
          'ui-paint-extent-mismatch',
          'UI raster extent differs from the physical output',
        );
      try {
        raster.prepare(changed);
      } catch (cause) {
        return fail(frame, 'ui-raster-failed', failureDetail(cause));
      }
    }
    const nextTexture = raster.texture;
    if (width !== nextWidth || height !== nextHeight) resize(nextWidth, nextHeight);
    if (texture !== nextTexture) {
      binding = undefined;
      texture = nextTexture;
      generation = 0;
    }
    return changed !== null;
  }
  function paintRgba(
    source: Extract<UiPaintSource, { kind: 'rgba' }>,
    frame: number,
    timeMs: number,
    nextWidth: number,
    nextHeight: number,
  ): Painted {
    const changed = source.paint(timeMs, nextWidth, nextHeight);
    if (
      changed !== null &&
      (!(changed instanceof Uint8Array) || changed.length !== nextWidth * nextHeight * 4)
    ) {
      return fail(
        frame,
        'ui-paint-invalid-bytes',
        `UI paint must return tightly packed premultiplied sRGB RGBA8 matching the physical output extent: expected ${nextWidth} × ${nextHeight} (${nextWidth * nextHeight * 4} bytes), received ${Object.prototype.toString.call(changed)} (${ArrayBuffer.isView(changed) ? changed.byteLength : 'unknown'} bytes)`,
      );
    }
    try {
      if (width !== nextWidth || height !== nextHeight) {
        retireTexture();
        resize(nextWidth, nextHeight);
        pixels = undefined;
        uploaded = false;
      }
      if (changed !== null) {
        pixels ??= new Uint8Array(changed.byteLength);
        pixels.set(changed);
        uploaded = false;
      }
      if (pixels !== undefined && !uploaded) {
        texture ??= device.createTexture({
          label: 'screen-ui-pixels',
          size: { width, height, depthOrArrayLayers: 1 },
          format: 'rgba8unorm',
          usage: 0x02 | 0x04,
          textureBindingViewDimension: '2d',
        } as GPUTextureDescriptor);
        device.queue.writeTexture(
          { texture },
          pixels as BufferSource,
          { bytesPerRow: width * 4, rowsPerImage: height },
          { width, height, depthOrArrayLayers: 1 },
        );
        uploaded = true;
      }
    } catch (cause) {
      return fail(frame, 'ui-device-operation-failed', failureDetail(cause));
    }
    return changed !== null;
  }
  function pictureLayout(): GPUBindGroupLayout {
    layout ??= device.createBindGroupLayout({ entries: [bglTex(0, STAGE_F)] });
    return layout;
  }
  function pictureBinding(view: GPUTextureView): GPUBindGroup {
    return device.createBindGroup({ layout: pictureLayout(), entries: [bgView(0, view)] });
  }
  function createPipeline(colorSpace: OutputColorSpace, blend: boolean): GPURenderPipeline {
    const factor = {
      operation: 'add',
      srcFactor: 'one',
      dstFactor: 'one-minus-src-alpha',
    } as const;
    return createFullscreenRenderPipeline(device, {
      label: blend ? 'screen-ui-composite' : 'screen-ui-present',
      layout: device.createPipelineLayout({ bindGroupLayouts: [pictureLayout()] }),
      module,
      vertexEntry: 'vertex',
      fragmentEntry: colorSpace === 'srgb' ? 'srgb' : 'display_p3',
      targets: [
        {
          format: options.format,
          ...(blend ? { blend: { color: factor, alpha: factor } } : {}),
        },
      ],
    });
  }
  function prepareCommands(colorSpace: OutputColorSpace, capture: boolean): void {
    if (texture !== undefined) {
      layerPipeline = getOrInit(pipelines, colorSpace, () => createPipeline(colorSpace, true));
      binding ??= pictureBinding(texture.createView({ format: 'rgba8unorm' }));
    } else {
      layerPipeline = undefined;
    }
    const changeOutput = capture !== (output !== undefined);
    if (capture && output === undefined) {
      presentPipeline ??= createPipeline('srgb', false);
      const allocated = device.createTexture({
        label: 'screen-ui-output',
        format: options.format,
        size: { width, height, depthOrArrayLayers: 1 },
        usage: 0x10 | 0x04 | 0x01,
        textureBindingViewDimension: '2d',
      } as GPUTextureDescriptor);
      try {
        const view = allocated.createView({ format: options.format });
        output = { texture: allocated, view, binding: pictureBinding(view) };
      } catch (cause) {
        allocated.destroy();
        throw cause;
      }
    } else if (!capture && output !== undefined) retireOutput();
    if (generation === 0 || color !== colorSpace || changeOutput)
      generation = allocateRenderPassGeneration();
    color = colorSpace;
  }
  function drawLayer(pass: GPURenderPassEncoder): void {
    if (binding === undefined || layerPipeline === undefined) return;
    pass.setPipeline(layerPipeline);
    pass.setBindGroup(0, binding);
    pass.draw(3);
  }
  function present(pass: GPURenderPassEncoder): void {
    if (output === undefined || presentPipeline === undefined)
      throw new Error('Missing prepared UI output');
    pass.setPipeline(presentPipeline);
    pass.setBindGroup(0, output.binding);
    pass.draw(3);
  }
  return {
    get output() {
      return output?.texture;
    },
    get generation(): number {
      return generation;
    },
    async recover(nextDevice: GPUDevice): Promise<void> {
      const nextModule = await options.createShaderModule(
        nextDevice,
        RAW_UI_COMP_SOURCE.replace('__FX_RTPL_0__', options.gamutWgsl ?? ''),
      );
      if (disposed) return;
      preparedFrame = undefined;
      generation = 0;
      retireOutput();
      retireTexture();
      device = nextDevice;
      module = nextModule;
      layout = undefined;
      layerPipeline = undefined;
      pipelines.clear();
      presentPipeline = undefined;
      uploaded = false;
      await raster?.recover(nextDevice);
    },
    prepare(
      frame: number,
      timeMs: number,
      nextWidth: number,
      nextHeight: number,
      colorSpace: OutputColorSpace,
      capture: boolean,
    ): SurfaceUiOutcome {
      preparedFrame = undefined;
      if (disposed) return fail(frame, 'ui-device-operation-failed', 'UI compositor is disposed');
      const source = options.source;
      const painted =
        source.kind === 'sparse-strips'
          ? paintSparse(source, frame, timeMs, nextWidth, nextHeight)
          : paintRgba(source, frame, timeMs, nextWidth, nextHeight);
      if (typeof painted !== 'boolean') return painted;
      try {
        prepareCommands(colorSpace, capture);
      } catch (cause) {
        return fail(frame, 'ui-device-operation-failed', failureDetail(cause));
      }
      preparedFrame = frame;
      return { kind: painted ? 'painted' : 'retained', frame, generation };
    },
    encode(
      frame: number,
      encoder: GPUCommandEncoder,
      surface: GPUTexture,
      clear: boolean,
      nativePassNames?: string[],
    ): SurfaceUiEncodeOutcome {
      if (preparedFrame !== frame)
        return {
          kind: 'failed',
          frame,
          code: 'ui-raster-failed',
          detail: 'prepare the UI for this frame before encoding',
        };
      const first = nativePassNames?.length ?? 0;
      try {
        raster?.encode(encoder);
        const surfaceView = surface.createView({ format: options.format });
        const compositePass = encoder.beginRenderPass({
          label: 'screen-ui-composite',
          colorAttachments: [
            {
              view: output?.view ?? surfaceView,
              loadOp: clear ? 'clear' : 'load',
              storeOp: 'store',
              clearValue: { r: 0, g: 0, b: 0, a: 1 },
            },
          ],
        });
        drawLayer(compositePass);
        compositePass.end();
        nativePassNames?.push('screen-ui-composite');
        if (output !== undefined) {
          const presentPass = encoder.beginRenderPass({
            label: 'screen-ui-present',
            colorAttachments: [
              {
                view: surfaceView,
                loadOp: 'clear',
                storeOp: 'store',
                clearValue: { r: 0, g: 0, b: 0, a: 1 },
              },
            ],
          });
          present(presentPass);
          presentPass.end();
          nativePassNames?.push('screen-ui-present');
        }
      } catch (cause) {
        if (nativePassNames !== undefined) nativePassNames.length = first;
        return { kind: 'failed', frame, code: 'ui-raster-failed', detail: failureDetail(cause) };
      }
      return { kind: 'encoded' };
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      preparedFrame = undefined;
      generation = 0;
      retireOutput();
      retireTexture();
      pixels = undefined;
      presentPipeline = undefined;
      layerPipeline = undefined;
      layout = undefined;
      raster?.dispose();
      pipelines.clear();
    },
  };
}
