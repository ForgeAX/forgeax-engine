import type { MeshVertexStreamRange } from '@forgeax/engine-geometry';
import { RENDER_WGSL_ASSETS } from '@forgeax/engine-shader';
import {
  type MaterialRenderState,
  type ShaderEntryPointEffects,
  stripWgslComments,
} from '@forgeax/engine-types';
import { textureReadbackLayout } from '@forgeax/engine-types/internal/rhi';
import { bindMeshVertexStreams } from '../device/mesh-vertex-streams';
import {
  GPU_TEXTURE_USAGE_COPY_SRC,
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
} from '../gpu-texture-usage';
import { materialDepthStencil } from '../material-render-state';
import type { CameraSnapshot } from '../render-contract';
import type { ViewportHitResult } from '../viewport-hit';
import { getOrInit } from './bgl-helpers';

export interface MaterialRasterSourceRecord {
  readonly descriptor: GPURenderPipelineDescriptor;
  readonly fragmentSource: string | { readonly source: string };
  readonly fragmentEffects: ShaderEntryPointEffects | undefined;
}

const materialRasterSources = new WeakMap<GPURenderPipeline, MaterialRasterSourceRecord>();

/** Records exact admitted vertex/fragment state for a scene pipeline used by Hit Proxy. */
export function registerMaterialRasterSource(
  pipeline: GPURenderPipeline,
  source: MaterialRasterSourceRecord,
): void {
  if (!materialRasterSources.has(pipeline)) {
    materialRasterSources.set(pipeline, source);
  }
}

/** Exact admitted vertex state and rasterization facts for requested editor observations. */
export function materialRasterSource(
  pipeline: GPURenderPipeline,
): MaterialRasterSourceRecord | undefined {
  return materialRasterSources.get(pipeline);
}

type PickFailure = 'geometry-coverage' | 'material-coverage';
type PickDetail = Extract<ViewportHitResult, { kind: 'unavailable' }>['detail'];

export interface ViewportHitDraw {
  readonly entity: number | null;
  readonly pipeline: GPURenderPipeline;
  readonly state: MaterialRenderState | undefined;
  readonly bindings: readonly {
    readonly group: GPUBindGroup;
    readonly offsets?: readonly number[];
  }[];
  readonly vertex: GPUBuffer;
  readonly vertexOffset?: number | undefined;
  readonly vertexStreams?: readonly MeshVertexStreamRange[] | undefined;
  readonly indices: {
    readonly buffer: GPUBuffer;
    readonly format: 'uint16' | 'uint32';
    readonly offset?: number | undefined;
  } | null;
  readonly first: number;
  readonly count: number;
  readonly baseVertex: number;
  readonly instanceCount: number;
  readonly firstInstance: number;
}

type HitPipeline = Pick<ViewportHitDraw, 'pipeline' | 'state'>;

export function createViewportHitCapture(camera: CameraSnapshot, warmup = false) {
  const draws: ViewportHitDraw[] = [];
  const recipes: HitPipeline[] = [];
  const seen = warmup ? new Map<GPURenderPipeline, Set<string>>() : undefined;
  let failure: PickFailure | undefined;
  let detail: PickDetail;
  return {
    camera,
    draws,
    warmup,
    recipes,
    get failure() {
      return failure;
    },
    get detail() {
      return detail;
    },
    reject(reason: PickFailure, evidence?: PickDetail) {
      if (failure === undefined) {
        failure = reason;
        detail = evidence;
      }
    },
    recordPipeline({ pipeline, state }: HitPipeline) {
      if (seen === undefined || failure !== undefined || recipes.length === MAX_WARMUP_PIPELINES)
        return;
      const key = JSON.stringify(hitDepth(state));
      const variants = getOrInit(seen, pipeline, () => new Set<string>());
      if (variants.has(key)) return;
      variants.add(key);
      recipes.push({ pipeline, state });
    },
    registerSource(pipeline: GPURenderPipeline, source: MaterialRasterSourceRecord) {
      registerMaterialRasterSource(pipeline, source);
    },
    record(draw: ViewportHitDraw) {
      if (failure !== undefined) return;
      if (draws.length === MAX_DRAWS) failure = 'geometry-coverage';
      else draws.push(draw);
    },
  };
}

export type ViewportHitCapture = ReturnType<typeof createViewportHitCapture>;

export interface ViewportHitPixel {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

// The blend constant supplies the draw's ID without changing the vertex ABI.
const SHADER = RENDER_WGSL_ASSETS['assembly__viewport_hit_proxy/001'];
const MAX_ATTACHMENT_BYTES = 64 * 1024 * 1024;
const MAX_DRAWS = 16384;
const MAX_WARMUP_PIPELINES = 32;
const WARMUP_CONCURRENCY = 2;
const row = textureReadbackLayout(1, 1, { blockWidth: 1, blockHeight: 1, bytesPerBlock: 4 });

/** Keep evaluation of the actual fragment, including discards, and replace its color only. */
export function viewportHitFragmentSource(source: string, entry: string): string | undefined {
  if (!/^[A-Za-z_][A-Za-z_0-9]*$/u.test(entry)) return undefined;
  const code = stripWgslComments(source);
  const declaration = new RegExp(`\\bfn\\s+${entry}\\s*\\(`, 'u').exec(code);
  if (declaration === null) return undefined;
  const close = code.indexOf('->', declaration.index + declaration[0].length);
  const bodyStart = code.indexOf('{', declaration.index + declaration[0].length);
  if (bodyStart < 0 || close < 0 || close > bodyStart) return undefined;
  let nesting = 1;
  let end = bodyStart + 1;
  while (end < code.length && nesting > 0) {
    if (code[end] === '{') nesting++;
    if (code[end] === '}') nesting--;
    end++;
  }
  if (nesting !== 0) return undefined;
  const body = code.slice(bodyStart + 1, end - 1);
  const returns = /\breturn\s+([^;]+);/gu;
  if (!returns.test(body)) return undefined;
  return `${code.slice(0, close)}-> @location(0) vec4f {
${body.replace(returns, (_statement, expression) => `{ _ = ${expression}; return vec4f(1.0); }`)}
}${code.slice(end)}`;
}

type Preparation<T> =
  | { readonly kind: 'pending'; readonly completion: Promise<void> }
  | { readonly kind: 'failed'; readonly reason: 'material-coverage' | 'hit-pass' }
  | { readonly kind: 'ready'; readonly value: T };
const PENDING = { kind: 'pending' } as const;
const COVERAGE_FAILED = { kind: 'failed', reason: 'material-coverage' } as const;
const PIPELINE_FAILED = { kind: 'failed', reason: 'hit-pass' } as const;

// Fresh depth uses the authored comparison, before display depth priming.
const hitDepth = (state: MaterialRenderState | undefined) =>
  materialDepthStencil('depth32float', state);

/** Device-local Hit Proxy pipeline cache shared by observation and optional warmup. */
export function createViewportHitProxy(
  device: GPUDevice,
  createShader: (code: string) => Promise<GPUShaderModule>,
) {
  let shader: Promise<GPUShaderModule> | undefined;
  const coverageModules = new WeakMap<GPUShaderModule, Map<string, Preparation<GPUShaderModule>>>();
  const pipelines = new WeakMap<GPURenderPipeline, Map<string, Preparation<GPURenderPipeline>>>();
  const prepare = () =>
    (shader ??= createShader(SHADER).catch((error) => {
      shader = undefined;
      throw error;
    }));

  const trackPending = <T>(
    map: Map<string, Preparation<T>>,
    key: string,
    promise: Promise<T>,
    failed: Preparation<T>,
  ): Preparation<T> => {
    const pending: Preparation<T> = {
      kind: 'pending',
      completion: promise.then(
        (value) => {
          map.set(key, { kind: 'ready', value });
        },
        () => {
          map.set(key, failed);
        },
      ),
    };
    map.set(key, pending);
    return pending;
  };

  function coverage(
    source: NonNullable<ReturnType<typeof materialRasterSource>>,
  ): Preparation<GPUShaderModule> {
    const fragment = source.descriptor.fragment;
    const entry = fragment?.entryPoint;
    if (fragment === undefined || entry === undefined) return COVERAGE_FAILED;
    const entries = getOrInit(
      coverageModules,
      fragment.module,
      () => new Map<string, Preparation<GPUShaderModule>>(),
    );
    const existing = entries.get(entry);
    if (existing !== undefined) return existing;
    const fragmentSource = viewportHitFragmentSource(
      typeof source.fragmentSource === 'string'
        ? source.fragmentSource
        : source.fragmentSource.source,
      entry,
    );
    if (fragmentSource === undefined) {
      entries.set(entry, COVERAGE_FAILED);
      return COVERAGE_FAILED;
    }
    return trackPending(entries, entry, createShader(fragmentSource), COVERAGE_FAILED);
  }

  function pipeline(module: GPUShaderModule, draw: HitPipeline): Preparation<GPURenderPipeline> {
    const source = materialRasterSource(draw.pipeline);
    if (source === undefined || source.descriptor.layout === 'auto') return PIPELINE_FAILED;
    const depth = hitDepth(draw.state);
    const key = JSON.stringify(depth);
    const variants = getOrInit(
      pipelines,
      draw.pipeline,
      () => new Map<string, Preparation<GPURenderPipeline>>(),
    );
    const cached = variants.get(key);
    if (cached !== undefined) return cached;
    const actualFragment = source.descriptor.fragment;
    const useCoverage = source.fragmentEffects?.mayDiscard === true;
    const specialized = useCoverage ? coverage(source) : undefined;
    if (specialized !== undefined && specialized.kind !== 'ready') return specialized;
    const descriptor: GPURenderPipelineDescriptor = {
      label: 'viewport-hit-proxy',
      layout: source.descriptor.layout,
      vertex: source.descriptor.vertex,
      ...(source.descriptor.primitive === undefined
        ? {}
        : { primitive: source.descriptor.primitive }),
      fragment: {
        module: specialized?.value ?? module,
        ...(useCoverage
          ? {
              ...(actualFragment?.entryPoint === undefined
                ? {}
                : { entryPoint: actualFragment.entryPoint }),
              ...(actualFragment?.constants === undefined
                ? {}
                : { constants: actualFragment.constants }),
            }
          : { entryPoint: 'fs' }),
        targets: [
          {
            format: 'rgba8unorm',
            blend: {
              color: { operation: 'add', srcFactor: 'constant', dstFactor: 'zero' },
              alpha: { operation: 'add', srcFactor: 'constant', dstFactor: 'zero' },
            },
          },
        ],
      },
      depthStencil: depth,
    };
    return trackPending(
      variants,
      key,
      Promise.resolve().then(async () =>
        device.createRenderPipelineAsync === undefined
          ? device.createRenderPipeline(descriptor)
          : await device.createRenderPipelineAsync(descriptor),
      ),
      PIPELINE_FAILED,
    );
  }

  function prepareDraws(module: GPUShaderModule, draws: readonly ViewportHitDraw[]) {
    const ready: GPURenderPipeline[] = [];
    let pending = false;
    for (const draw of draws) {
      const result = pipeline(module, draw);
      if (result.kind === 'failed') return result;
      if (result.kind === 'pending') pending = true;
      else ready.push(result.value);
    }
    return pending ? PENDING : { kind: 'ready' as const, value: ready };
  }

  async function warm(recipes: readonly HitPipeline[], signal: AbortSignal): Promise<void> {
    if (signal.aborted || device.createRenderPipelineAsync === undefined || recipes.length === 0)
      return;
    const module = await prepare();
    let next = 0;
    const compile = async () => {
      while (!signal.aborted && next < recipes.length) {
        const recipe = recipes[next++];
        if (recipe === undefined) break;
        let result = pipeline(module, recipe);
        while (!signal.aborted && result.kind === 'pending') {
          await result.completion;
          if (!signal.aborted) result = pipeline(module, recipe);
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(WARMUP_CONCURRENCY, recipes.length) }, compile),
    );
  }

  /** Encode and submit synchronously. The returned promise owns only completion and readback. */
  function submit(
    pixel: ViewportHitPixel,
    draws: readonly ViewportHitDraw[],
    drawPipelines: readonly GPURenderPipeline[],
    trackMeshes: (completion: Promise<unknown>) => void,
  ): Promise<number | null> {
    const { x, y, width, height } = pixel;
    if (
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width <= 0 ||
      height <= 0 ||
      !Number.isInteger(x) ||
      !Number.isInteger(y) ||
      x < 0 ||
      y < 0 ||
      x >= width ||
      y >= height ||
      width * height * 8 > MAX_ATTACHMENT_BYTES ||
      draws.length > MAX_DRAWS
    )
      throw new Error('Hit Proxy pixel or allocation exceeds its supported range');
    if (draws.length === 0) return Promise.resolve(null);
    const size = { width, height, depthOrArrayLayers: 1 };
    let color: GPUTexture | undefined;
    let depth: GPUTexture | undefined;
    let readback: GPUBuffer | undefined;
    const destroy = () => {
      readback?.destroy();
      depth?.destroy();
      color?.destroy();
    };
    try {
      color = device.createTexture({
        label: 'viewport-hit-id',
        size,
        format: 'rgba8unorm',
        usage: GPU_TEXTURE_USAGE_RENDER_ATTACHMENT | GPU_TEXTURE_USAGE_COPY_SRC,
      });
      depth = device.createTexture({
        label: 'viewport-hit-depth',
        size,
        format: 'depth32float',
        usage: GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
      });
      const buffer = device.createBuffer({
        label: 'viewport-hit-readback',
        size: row.byteLength,
        usage: 0x01 | 0x08,
      });
      readback = buffer;
      const encoder = device.createCommandEncoder({ label: 'viewport-hit-encoder' });
      const pass = encoder.beginRenderPass({
        label: 'viewport-hit-pass',
        colorAttachments: [
          {
            view: color.createView(),
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
          },
        ],
        depthStencilAttachment: {
          view: depth.createView(),
          depthLoadOp: 'clear',
          depthStoreOp: 'discard',
          depthClearValue: 0,
        },
      });
      pass.setScissorRect(x, y, 1, 1);
      draws.forEach((draw, index) => {
        const pso = drawPipelines[index];
        if (pso === undefined) throw new Error('Missing Hit Proxy pipeline');
        pass.setPipeline(pso);
        const id = draw.entity === null ? 0 : index + 1;
        pass.setBlendConstant({
          r: (id & 255) / 255,
          g: ((id >>> 8) & 255) / 255,
          b: ((id >>> 16) & 255) / 255,
          a: (id >>> 24) / 255,
        });
        draw.bindings.forEach(({ group, offsets }, slot) => {
          if (offsets !== undefined && offsets.length > 0) {
            pass.setBindGroup(slot, group, offsets);
          } else {
            pass.setBindGroup(slot, group);
          }
        });
        if (
          draw.vertexStreams === undefined &&
          draw.vertexOffset !== undefined &&
          draw.vertexOffset !== 0
        )
          pass.setVertexBuffer(0, draw.vertex, draw.vertexOffset);
        else bindMeshVertexStreams(pass, draw.vertex, draw.vertexStreams);
        if (draw.indices === null)
          pass.draw(draw.count, draw.instanceCount, draw.first, draw.firstInstance);
        else {
          pass.setIndexBuffer(draw.indices.buffer, draw.indices.format, draw.indices.offset);
          pass.drawIndexed(
            draw.count,
            draw.instanceCount,
            draw.first,
            draw.baseVertex,
            draw.firstInstance,
          );
        }
      });
      pass.end();
      encoder.copyTextureToBuffer(
        { texture: color, origin: { x, y, z: 0 } },
        { buffer, bytesPerRow: row.bytesPerRow },
        { width: 1, height: 1, depthOrArrayLayers: 1 },
      );
      device.queue.submit([encoder.finish()]);
      const completion = device.queue.onSubmittedWorkDone();
      trackMeshes(completion);
      return buffer
        .mapAsync(1)
        .then(() => {
          try {
            const index = new DataView(buffer.getMappedRange(0, 4)).getUint32(0, true);
            if (index === 0) return null;
            const hit = draws[index - 1];
            if (hit === undefined) throw new Error('Hit Proxy read an unknown draw ID');
            return hit.entity;
          } finally {
            buffer.unmap();
          }
        })
        .finally(async () => {
          try {
            await completion;
          } finally {
            destroy();
          }
        });
    } catch (cause) {
      destroy();
      throw cause;
    }
  }

  return { prepare, prepareDraws, submit, warm };
}
