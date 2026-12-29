import { RENDER_CORE_WGSL_ASSETS as RENDER_WGSL_ASSETS } from '@forgeax/engine-shader/internal/render-assets-core';
import type { KernelStandardPipelineFrame } from '@forgeax/engine-shader/kernel-srp';
import type { KernelAssetApi } from '../contract.js';
import { TEXTURE_FORMAT_RGBA32_UINT } from '../dynamic-texture.js';
import type { KernelError } from '../errors.js';
import { ok, type Result } from '../errors.js';
import type { KernelGraphBufferHandle, KernelRenderGraphBuilderLike } from '../graph/types.js';
import type { BindingSetId, BufferId, ShaderProgramId, TextureId } from '../handles.js';
import { buildKernelSubmeshes } from './scene-helpers.js';

const TEXEL_BYTES = 16;
export function writeUintTableRangeWithWriter<E>(
  writeTexture: (
    data: ArrayBuffer,
    layout: Readonly<Record<'offset' | 'bytesPerRow' | 'rowsPerImage', number>>,
    origin: Readonly<Record<'x' | 'y' | 'z', number>>,
    size: Readonly<Record<'width' | 'height' | 'depthOrArrayLayers', number>>,
  ) => Result<unknown, E>,
  rowWidth: number,
  source: ArrayBuffer,
  offset: number,
  size: number,
): Result<number, E> {
  const [first, end] = [Math.floor(offset / TEXEL_BYTES), Math.ceil((offset + size) / TEXEL_BYTES)];
  let texel = first;
  while (texel < end) {
    const [x, y] = [texel % rowWidth, Math.floor(texel / rowWidth)];
    const lineEnd = (y + 1) * rowWidth;
    const rows = x === 0 && end >= lineEnd ? Math.floor((end - texel) / rowWidth) : 1;
    const width = Math.min(end, lineEnd) - texel;
    const written = writeTexture(
      source,
      { offset: texel * TEXEL_BYTES, bytesPerRow: rowWidth * TEXEL_BYTES, rowsPerImage: rows },
      { x, y, z: 0 },
      { width, height: rows, depthOrArrayLayers: 1 },
    );
    if (!written.ok) return written;
    texel += rows > 1 ? rows * rowWidth : width;
  }
  return ok((end - first) * TEXEL_BYTES);
}

export function deformationRasterExtent(count: number) {
  const verticesPerRow = Math.ceil(Math.sqrt(count / 3) / 16) * 16;
  return { width: verticesPerRow * 3, height: Math.ceil(count / verticesPerRow) };
}
export function deformationRasterBindings(bindings: Float32Array, stride = 12) {
  const count = bindings.length / stride,
    { width, height } = deformationRasterExtent(count);
  const rows = new Float32Array(count * 16);
  for (let v = 0; v < count; v++) {
    const src = v * stride,
      dst = v * 16;
    rows.set(bindings.subarray(src, src + 12), dst);
    rows[dst + 12] = (2 * (((v * 3) % width) + 0.5)) / width - 1;
    rows[dst + 13] = 1 - (2 * (Math.floor((v * 3) / width) + 0.5)) / height;
    rows[dst + 14] = 2 / width;
    if (stride === 13) rows[dst + 15] = Number(bindings[src + 12]);
  }
  return rows;
}
function nodePalette(binding: number, texture: boolean, volume: boolean) {
  const source = texture
    ? RENDER_WGSL_ASSETS['deformation/load-vector']
        .replaceAll('__FX_RTPL_0__', String(binding))
        .replaceAll(
          '__FX_RTPL_1__',
          String(volume ? 'loadVector(i),vec3f(0)' : 'loadVector(i*2u),loadVector(i*2u+1u)'),
        )
    : `@group(0) @binding(${binding}) var<storage, read> palette: array<f32>;
fn loadVector(i:u32) -> vec3f {return vec3f(palette[i],palette[i+1u],palette[i+2u]);}
fn loadNode(i:u32) -> ControlNode {return ControlNode(${volume ? 'loadVector(i*3u),vec3f(0)' : 'loadVector(i*6u),loadVector(i*6u+3u)'});}`;
  return RENDER_WGSL_ASSETS['deformation/endpoint']
    .replaceAll('__FX_RTPL_0__', String(source))
    .replaceAll(
      '__FX_RTPL_1__',
      String(
        volume
          ? `
  let origin = loadNode(ids.x).position;
  let edges = mat3x3f(loadNode(ids.y).position-origin,loadNode(ids.z).position-origin,loadNode(fourth).position-origin);
  let t = edges * normalWeights;
  let n = handedness * cross(t, edges * tangentWeights);
  var normal = fallbackNormal; var tangent = fallbackTangent;
  if (dot(n,n)>1e-12 && dot(t,t)>1e-12) {normal=normalize(n); tangent=normalize(t);}
  return DeformedFrame(origin+edges*positionWeights,normal,tangent);`
          : `
  let a = loadNode(ids.x); let b = loadNode(ids.y); let c = loadNode(ids.z);
  let wb = positionWeights.x; let wc = positionWeights.y; let lift = positionWeights.z;
  let wa = 1.0 - wb - wc;
  let nBar = wa * a.normal + wb * b.normal + wc * c.normal;
  let p = wa * a.position + wb * b.position + wc * c.position + lift * nBar;
  let e1 = (b.position - a.position) + lift * (b.normal - a.normal);
  let e2 = (c.position - a.position) + lift * (c.normal - a.normal);
  let dn = normalWeights - positionWeights;
  let normal = dn.x * e1 + dn.y * e2 + dn.z * nBar;
  var n = fallbackNormal;
  var t = fallbackTangent;
  if (dot(normal, normal) > 1e-12) {
    n = normalize(normal);
    let dt = tangentWeights - positionWeights;
    let tangent = dt.x * e1 + dt.y * e2 + dt.z * nBar;
    let projected = tangent - n*dot(n, tangent);
    if (dot(projected, projected) > 1e-12) { t = normalize(projected); }
  }
  return DeformedFrame(p, n, t);`,
      ),
    );
}
export function deformationComputeShader(volume: boolean, influences = 1) {
  const multi = !volume && influences > 1;
  const stride = multi ? influences * 13 : volume ? 13 : 12;
  const body = multi
    ? `
  var posSum = vec3f(0.0);
  var nrmSum = vec3f(0.0);
  var tanSum = vec3f(0.0);
  let fallbackNormal = current(out+3u);
  let fallbackTangent = current(out+8u);
  for (var j: u32 = 0u; j < ${influences}u; j = j + 1u) {
    let base = i + j * 13u;
    let w = bindingRows[base + 12u];
    if (w <= 0.0) { continue; }
    let frame = reconstruct(vec3u(row(base)), row(base+3u), row(base+6u), row(base+9u), fallbackNormal, fallbackTangent, vertices[out+11u], 0u);
    posSum = posSum + w * frame.position;
    nrmSum = nrmSum + w * frame.normal;
    tanSum = tanSum + w * frame.tangent;
  }
  var n = fallbackNormal;
  var t = fallbackTangent;
  if (dot(nrmSum, nrmSum) > 1e-12) {
    n = normalize(nrmSum);
    let projected = tanSum - n * dot(n, tanSum);
    if (dot(projected, projected) > 1e-12) { t = normalize(projected); }
  }
  store3(out, posSum); store3(out+3u, n); store3(out+8u, t);`
    : `let frame = reconstruct(vec3u(row(i)), row(i+3u), row(i+6u), row(i+9u), current(out+3u), current(out+8u), vertices[out+11u], ${volume ? 'u32(bindingRows[i+12u])' : '0u'});
  store3(out, frame.position); store3(out+3u, frame.normal); store3(out+8u, frame.tangent);`;
  return RENDER_WGSL_ASSETS['deformation/projected']
    .replaceAll('__FX_RTPL_0__', String(nodePalette(1, false, volume)))
    .replaceAll('__FX_RTPL_1__', String(stride))
    .replaceAll('__FX_RTPL_2__', body);
}
export function deformationRasterShader(volume: boolean) {
  return RENDER_WGSL_ASSETS['deformation/deform'].replaceAll(
    '__FX_RTPL_0__',
    String(nodePalette(0, true, volume)),
  );
}
const GPU_TEX_COPY_DST = 0x02,
  GPU_TEX_TEXTURE_BINDING = 0x04;
const VB_SLOT_BUFFER_FLAG = 0x8000_0000;
export interface DeformationTexturePassDecl {
  readonly kind: 'deformation-texture';
  readonly name: string;
  readonly bindings: string;
  readonly destination: string;
  readonly vertexCount: number;
  readonly width: number;
  readonly height: number;
  readonly volume: boolean;
  readonly enabled?: boolean | undefined;
  readonly pose?: Uint32Array | Float32Array | undefined;
}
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
export function addDeformationTextureGraph(
  graph: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  store: DeformationTextureResourceStore,
  options: Readonly<Record<'bindingHandle' | 'outputHandle', KernelGraphBufferHandle>> &
    Readonly<Record<'resolveBindingBufferId', () => BufferId | undefined>> & {
      readonly passName: string;
      readonly work: DeformationTexturePassDecl;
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
      const current = options.resolveCurrentPass() ?? work,
        data = current.pose;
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

import type { Asset, ClothAsset, FleshAsset, MeshAsset } from '@forgeax/engine-types';
import { err as typeErr, ok as typeOk } from '@forgeax/engine-types';
import {
  featureResourceKey,
  type RenderFeaturePassDeclaration,
  type RenderFeaturePlan,
  type RenderFeatureResourceDeclaration,
  RenderFeatureStageFailedError,
} from './contracts/index.js';

export type DeformationSurfaceRow = Readonly<
  Record<'binding' | 'mesh' | 'bindingRevision' | 'meshRevision', number>
> & {
  readonly positions: Float32Array;
  readonly name: string;
};

export interface DeformationObserveVertex {
  readonly index: number;
  readonly requested: () => boolean;
  readonly accept: (surface: string, position: Float32Array) => void;
}

export interface BakedDeformationBuffers {
  readonly vertices: Float32Array;
  readonly bindings: Float32Array;
  readonly outputBytes: number;
  readonly influences?: number | undefined;
}

export interface DeformationPlanContextLike {
  readonly caps: { readonly compute: boolean; readonly storageBuffer: boolean };
  readonly limits?: Readonly<Partial<GPUSupportedLimits>> | undefined;
  readonly generation: number;
  readonly deviceGeneration?: number | undefined;
  readonly resolveAsset?:
    | ((handle: number, revision?: number) => Result<Asset, unknown>)
    | undefined;
}

function emitComputeDeformRow(
  resources: RenderFeatureResourceDeclaration[],
  passes: RenderFeaturePassDeclaration[],
  rowName: string,
  key: string,
  program: string,
  nodeBytes: number,
  data: Float32Array | undefined,
  source: { readonly vertices: Float32Array; readonly outputBytes: number },
): void {
  resources.push(
    {
      kind: 'buffer',
      name: `${rowName}-nodes`,
      size: nodeBytes,
      usage: ['storage'],
      ...(data === undefined ? {} : { data }),
    },
    {
      kind: 'buffer',
      name: rowName,
      allocationKey: key,
      size: source.outputBytes,
      usage: ['vertex', 'storage', 'copy-src'],
      initialization: initialDeformData(key, source.vertices),
    },
    {
      kind: 'compute-bindings',
      name: `${rowName}-bindings`,
      program,
      entries: [
        { binding: 0, resource: `binding-${key}` },
        { binding: 1, resource: `${rowName}-nodes` },
        { binding: 2, resource: rowName },
      ],
    },
  );
  passes.push({
    kind: 'compute',
    name: `${rowName}-deform`,
    program,
    bindings: `${rowName}-bindings`,
    dispatches: [
      {
        kind: 'direct',
        entryPoint: 'deform',
        workgroups: [data ? Math.ceil(source.vertices.length / 12 / 64) : 0],
      },
    ],
  });
}
function resolveDeformationRowAssets(
  ctx: DeformationPlanContextLike,
  row: DeformationSurfaceRow,
  kind: 'cloth' | 'flesh',
) {
  const binding = ctx.resolveAsset?.(row.binding, row.bindingRevision);
  const mesh = ctx.resolveAsset?.(row.mesh, row.meshRevision);
  if (!binding?.ok || binding.value.kind !== kind || !mesh?.ok || mesh.value.kind !== 'mesh') {
    return undefined;
  }
  return { a: binding.value, m: mesh.value };
}
export function createKernelDeformationFeaturePlanner(opts: {
  readonly volume: boolean;
  readonly identity: string;
  readonly observeVertex?: DeformationObserveVertex | undefined;
  readonly bakeBuffers: (
    asset: ClothAsset | FleshAsset,
    mesh: MeshAsset,
    compute: boolean,
  ) => BakedDeformationBuffers | undefined;
  readonly clothNodeFrame: (
    asset: ClothAsset,
    positions: ArrayLike<number>,
    stride: 3 | 4,
  ) => Result<Float32Array, { readonly expected: string }>;
}) {
  const { volume, identity, observeVertex } = opts;
  const kind = volume ? 'flesh' : 'cloth';
  const shaders = new Map<number, string>([[1, deformationComputeShader(volume, 1)]]);
  const shaderFor = (inf: number) => {
    let s = shaders.get(inf);
    if (!s) {
      s = deformationComputeShader(volume, inf);
      shaders.set(inf, s);
    }
    return s;
  };
  const fail = (expected: string) =>
    typeErr(new RenderFeatureStageFailedError(identity, -1, 'plan', 'next-frame', { expected }));
  const reading = new Set<string>();
  const requests = new WeakMap<readonly DeformationSurfaceRow[], readonly string[]>();
  const buffers = new Map<string, BakedDeformationBuffers>();
  const submitted = new Map<string, { key: string; positions: Float32Array }>();
  const pending = new WeakMap<
    readonly DeformationSurfaceRow[],
    Map<string, { key: string; positions: Float32Array }>
  >();

  return {
    fail,
    plan(
      rows: readonly DeformationSurfaceRow[],
      ctx: DeformationPlanContextLike,
    ): Result<RenderFeaturePlan, RenderFeatureStageFailedError> {
      if (!rows.length) {
        buffers.clear();
        submitted.clear();
        return typeOk({ work: [] });
      }
      const resources: RenderFeatureResourceDeclaration[] = [];
      const compute = ctx.caps.compute && ctx.caps.storageBuffer;
      const emittedPrograms = new Set<string>();
      const passes: RenderFeaturePassDeclaration[] = [];
      const readbacks: { resource: string; tag: string }[] = [];
      const live = new Set<string>();
      const next = new Map<string, { key: string; positions: Float32Array }>();
      for (const row of rows) {
        const key = [
          compute ? 'compute' : 'vertex',
          row.binding,
          row.bindingRevision,
          row.mesh,
          row.meshRevision,
        ].join('-');
        const resolved = resolveDeformationRowAssets(ctx, row, kind);
        if (!resolved) return fail('resolved deformation and mesh versions');
        const { a, m } = resolved;
        const table = deformControlTableLayout(ctx, a, compute);
        if (!table.ok) return fail(table.error);
        const { width, height, nodeBytes } = table.value;
        let source = buffers.get(key);
        if (!source) {
          source = opts.bakeBuffers(a, m, compute);
          if (!source) {
            return fail('matching deformation binding and position/normal/UV/tangent mesh');
          }
          buffers.set(key, source);
        }
        const inf = source.influences ?? 1;
        const program = inf > 1 ? `${kind}-deformer-storage-${inf}` : `${kind}-deformer-storage`;
        if (compute && !emittedPrograms.has(program)) {
          resources.push(computeDeformProgram(program, shaderFor(inf)));
          emittedPrograms.add(program);
        }
        if (!live.has(key)) {
          resources.push({
            kind: 'buffer',
            name: `binding-${key}`,
            allocationKey: key,
            size: source.bindings.byteLength,
            usage: [compute ? 'storage' : 'vertex'],
            initialization: initialDeformData(key, source.bindings),
          });
        }
        live.add(key);
        const domain = `${key}-${program}-${ctx.generation}-${ctx.deviceGeneration}`;
        const pose = changedDeformPose(
          a,
          row.positions,
          domain,
          submitted.get(row.name),
          compute,
          opts.clothNodeFrame,
        );
        if (!pose.ok) return fail(pose.error);
        const data = pose.value;
        const vertexCount = source.vertices.length / 12;
        if (compute) {
          emitComputeDeformRow(resources, passes, row.name, key, program, nodeBytes, data, source);
        } else {
          resources.push({
            kind: 'buffer',
            name: row.name,
            allocationKey: key,
            size: source.outputBytes,
            usage: ['vertex', 'copy-src'],
            initialization: initialDeformData(key, source.vertices),
          });
          passes.push({
            kind: 'deformation-texture',
            name: `${row.name}-deform`,
            width,
            height,
            volume,
            pose: data,
            bindings: `binding-${key}`,
            destination: row.name,
            vertexCount,
          });
        }
        addDeformObservation(
          observeVertex,
          reading,
          row.name,
          vertexCount,
          resources,
          passes,
          readbacks,
        );
        next.set(row.name, { key: domain, positions: row.positions });
      }
      for (const key of buffers.keys()) if (!live.has(key)) buffers.delete(key);
      requests.set(
        rows,
        readbacks.map((entry) => entry.tag),
      );
      pending.set(rows, next);
      return typeOk({
        work: [{ scope: 'frame', submission: 'atomic', resources, passes }],
        readbacks,
      });
    },
    onFrameSubmitted(rows: readonly DeformationSurfaceRow[]) {
      for (const name of requests.get(rows) ?? []) reading.add(name);
      const next = pending.get(rows);
      if (next) {
        submitted.clear();
        for (const [name, row] of next) submitted.set(name, row);
      }
    },
    onBufferReadback(
      _rows: readonly DeformationSurfaceRow[],
      result: { readonly tag: unknown; readonly bytes?: Uint8Array },
    ) {
      if (typeof result.tag === 'string') reading.delete(result.tag);
      if (result.bytes && typeof result.tag === 'string') {
        observeVertex?.accept(result.tag, new Float32Array(result.bytes.slice().buffer));
      }
    },
  };
}

function deformControlTableLayout(
  ctx: DeformationPlanContextLike,
  asset: ClothAsset | FleshAsset,
  compute: boolean,
) {
  const nodes = asset.rest.length / 3;
  const vectors = nodes * (asset.kind === 'cloth' ? 2 : 1);
  const limit = ctx.limits?.maxTextureDimension2D ?? 2048;
  const width = Math.min(1024, limit, vectors);
  const height = Math.ceil(vectors / width);
  const nodeBytes = vectors * 12;
  if (!compute && height > limit) return typeErr('control table within the 2D texture limit');
  if (
    compute &&
    nodeBytes > (ctx.limits?.maxStorageBufferBindingSize ?? Number.POSITIVE_INFINITY)
  ) {
    return typeErr('control table within the storage binding limit');
  }
  return typeOk({ width, height, nodeBytes });
}

function changedDeformPose(
  asset: ClothAsset | FleshAsset,
  current: Float32Array,
  domain: string,
  previous: { key: string; positions: Float32Array } | undefined,
  compute: boolean,
  clothNodeFrame: (
    asset: ClothAsset,
    positions: ArrayLike<number>,
    stride: 3 | 4,
  ) => Result<Float32Array, { readonly expected: string }>,
) {
  if (
    previous?.key === domain &&
    previous.positions.length === current.length &&
    current.every((value, i) => value === previous.positions[i])
  ) {
    return typeOk(undefined);
  }
  const positions = current.length ? current : asset.rest;
  if (positions.length !== asset.rest.length || !positions.every(Number.isFinite)) {
    return typeErr('finite complete control positions');
  }
  if (asset.kind === 'flesh') return typeOk(deformVolumePositions(positions, compute));
  const pose = clothNodeFrame(asset, positions, compute ? 3 : 4);
  return pose.ok ? typeOk(pose.value) : typeErr(pose.error.expected);
}

function computeDeformProgram(program: string, shader: string): RenderFeatureResourceDeclaration {
  return {
    kind: 'compute-program',
    name: program,
    preparePipelines: true,
    program: {
      wgsl: shader,
      entryPoints: ['deform'],
      bindings: [
        {
          entries: [0, 1, 2].map((binding) => ({
            binding,
            visibility: 4,
            buffer: { type: binding === 2 ? 'storage' : 'read-only-storage' },
          })),
        },
      ],
    },
  };
}

function addDeformObservation(
  observer: DeformationObserveVertex | undefined,
  reading: ReadonlySet<string>,
  name: string,
  vertexCount: number,
  resources: RenderFeatureResourceDeclaration[],
  passes: RenderFeaturePassDeclaration[],
  readbacks: { resource: string; tag: string }[],
) {
  if (
    observer?.requested() &&
    !reading.has(name) &&
    observer.index >= 0 &&
    observer.index < vertexCount
  ) {
    const staging = `${name}-observation`;
    resources.push({ kind: 'buffer', name: staging, size: 12, usage: ['map-read'] });
    passes.push({
      kind: 'copy',
      name: `${staging}-copy`,
      copies: [
        {
          source: name,
          sourceOffset: observer.index * 48,
          destination: staging,
          size: 12,
        },
      ],
    });
    readbacks.push({ resource: featureResourceKey('frame', staging), tag: name });
  }
}

function initialDeformData(version: string, data: Float32Array) {
  return {
    version,
    byteLength: data.byteLength,
    copyInto(out: Uint8Array) {
      out.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      return true;
    },
  };
}

function deformVolumePositions(positions: ArrayLike<number>, compute: boolean) {
  if (compute) return Float32Array.from(positions);
  const data = new Float32Array((positions.length / 3) * 4);
  for (let i = 0; i < positions.length / 3; i++) {
    for (let k = 0; k < 3; k++) data[i * 4 + k] = Number(positions[i * 3 + k]);
  }
  return data;
}

function expandMultiInfluenceClothBindings(
  rawBindings: ArrayLike<number>,
  cells: ArrayLike<number>,
  weights: ArrayLike<number> | undefined,
  vertices: Float32Array,
  vCount: number,
  influences: number,
) {
  if (!weights || weights.length !== vCount * influences) return undefined;
  const bindings = new Float32Array(vCount * influences * 13);
  for (let idx = 0; idx < vCount * influences; idx++) {
    const cell = rawBindings[idx * 10];
    if (cell === undefined) return undefined;
    const tri = cell * 3;
    const dst = idx * 13;
    for (let i = 0; i < 3; i++) bindings[dst + i] = Number(cells[tri + i]);
    for (let k = 0; k < 9; k++) bindings[dst + 3 + k] = Number(rawBindings[idx * 10 + 1 + k]);
    bindings[dst + 12] = Number(weights[idx]);
  }
  return { vertices, bindings, outputBytes: vertices.byteLength, influences };
}
export function expandDeformationCellBindings(
  asset: {
    readonly kind: 'cloth' | 'flesh';
    readonly bindings: ArrayLike<number>;
    readonly triangles?: ArrayLike<number>;
    readonly tetrahedra?: ArrayLike<number>;
    readonly influencesPerVertex?: number | undefined;
    readonly bindingWeights?: ArrayLike<number> | undefined;
  },
  vertices: Float32Array,
  compute: boolean,
):
  | {
      readonly vertices: Float32Array;
      readonly bindings: Float32Array;
      readonly outputBytes: number;
      readonly influences: number;
    }
  | undefined {
  const volume = asset.kind === 'flesh';
  const influences = volume ? 1 : (asset.influencesPerVertex ?? 1);
  const vCount = vertices.length / 12;
  if (
    !Number.isInteger(influences) ||
    influences < 1 ||
    influences > 5 ||
    asset.bindings.length !== vCount * influences * 10
  ) {
    return undefined;
  }
  const cells = (volume ? asset.tetrahedra : asset.triangles) ?? [];
  if (compute && !volume && influences > 1) {
    return expandMultiInfluenceClothBindings(
      asset.bindings,
      cells,
      asset.bindingWeights,
      vertices,
      vCount,
      influences,
    );
  }
  const stride = volume ? 13 : 12;
  const bindings = new Float32Array(vCount * stride);
  for (let v = 0; v < vCount; v++) {
    const src = v * influences * 10;
    const cell = asset.bindings[src];
    if (cell === undefined) return undefined;
    const tri = cell * (volume ? 4 : 3);
    for (let i = 0; i < 3; i++) bindings[v * stride + i] = Number(cells[tri + i]);
    if (volume) bindings[v * stride + 12] = Number(cells[tri + 3]);
    for (let k = 0; k < 9; k++) bindings[v * stride + 3 + k] = Number(asset.bindings[src + 1 + k]);
  }
  if (compute) return { vertices, bindings, outputBytes: vertices.byteLength, influences: 1 };
  const extent = deformationRasterExtent(vCount);
  return {
    vertices,
    bindings: deformationRasterBindings(bindings, stride),
    outputBytes: extent.width * extent.height * 16,
    influences: 1,
  };
}

export interface DeformationEvaluatorLike {
  readonly nodeCount: number;
  readonly vertices: Float32Array;
  readonly bounds: Float32Array;
  evaluate(pose: Float32Array): boolean;
}

export interface KernelDeformationSyncHooks {
  readonly Cloth: { readonly name: string };
  readonly Flesh: { readonly name: string };
  readonly MeshFilter: unknown;
  readonly MeshRenderer: unknown;
  deformationMeshSignature(mesh: MeshAsset): string;
  createDeformationEvaluator(
    binding: ClothAsset | FleshAsset,
    restVertices: Float32Array,
  ): DeformationEvaluatorLike | undefined;
  packDeformableMesh(
    mesh: MeshAsset,
  ): { readonly restVertices: Float32Array; readonly packedColorSlots?: Float32Array } | undefined;
}

interface DeformedEntityRecord {
  readonly key: string;
  readonly kind: 'cloth' | 'flesh';
  readonly bindingHandle: number;
  readonly bindingRevision: number;
  readonly meshHandle: number;
  readonly meshRevision: number;
  readonly evaluator: DeformationEvaluatorLike;
  readonly packedColorSlots?: Float32Array | undefined;
  readonly pose: Float32Array;
  readonly published: Float32Array;
  poseRevision: number;
  sequence: number;
}

interface RejectedDeformRecord {
  readonly bindingHandle: number;
  readonly bindingRevision: number;
  readonly meshHandle: number;
  readonly meshRevision: number;
  readonly reason: import('./contracts/inspection-types.js').DeformationRejection;
}

interface DeformRegistryLike {
  revision(h: unknown): { readonly ok: boolean; readonly value?: number };
  snapshot?(h: unknown): {
    readonly ok: boolean;
    readonly value?: {
      read<T>(h: number): { readonly ok: boolean; readonly value?: T };
      dispose(): void;
    };
  };
  read?<T>(h: unknown): { readonly ok: boolean; readonly value?: T };
}

interface DeformWorldReadLike {
  getFieldValue(entity: unknown, comp: unknown, field: string): number | undefined;
  copyArray(entity: unknown, comp: unknown, field: string, out: Float32Array): number;
}

interface DeformWorldLike {
  readonly assets?: DeformRegistryLike | undefined;
  readonly components: { resolve(name: string): unknown };
  hasComponent(entity: unknown, comp: unknown): boolean;
  querySpans?(spec: unknown): {
    readonly ok: boolean;
    readonly value?: Iterable<{ readonly length: number; readonly entities: ArrayLike<unknown> }>;
  };
  query(spec: unknown): {
    readonly ok: boolean;
    readonly value?: { forEach(fn: (row: { readonly entity: unknown }) => void): void };
  };
}

const SOURCE_REV_SYM = Symbol.for('forgeax.receivedSourceRevisionOf');

function sameDeformSources(
  rec: Omit<RejectedDeformRecord, 'reason'>,
  bh: number,
  bRev: number,
  mh: number,
  mRev: number,
): boolean {
  return (
    rec.bindingHandle === bh &&
    rec.bindingRevision === bRev &&
    rec.meshHandle === mh &&
    rec.meshRevision === mRev
  );
}

function padDeformBounds(out: Float32Array, b: ArrayLike<number>): void {
  for (let axis = 0; axis < 3; axis++) {
    const lo = b[axis] ?? 0;
    const hi = b[axis + 3] ?? 0;
    const pad = Math.max((hi - lo) * 0.25, 1e-3);
    out[axis] = lo - pad;
    out[axis + 3] = hi + pad;
  }
}

function boundsEscapePad(pub: ArrayLike<number>, b: ArrayLike<number>): boolean {
  for (let a = 0; a < 3; a++) {
    if ((b[a] ?? 0) < (pub[a] ?? 0) || (b[a + 3] ?? 0) > (pub[a + 3] ?? 0)) return true;
  }
  return false;
}

function applyDeformColorSlots(verts: Float32Array, slots: Float32Array): void {
  const n = slots.length >>> 2;
  for (let i = 0; i < n; i++) {
    const [s, d] = [i * 4, i * 12 + 8];
    verts[d] = slots[s] ?? 1;
    verts[d + 1] = slots[s + 1] ?? 1;
    verts[d + 2] = slots[s + 2] ?? 1;
    verts[d + 3] = slots[s + 3] ?? 4;
  }
}

function readDeformAsset<T extends { readonly kind: string }>(
  reg: DeformRegistryLike,
  handle: number,
  expectedKind: string,
): T | undefined {
  if (!(handle > 0)) return undefined;
  if (typeof reg.snapshot === 'function') {
    const sn = reg.snapshot(handle);
    if (!sn.ok || !sn.value) return undefined;
    try {
      const r = sn.value.read<T>(handle);
      return r.ok && r.value?.kind === expectedKind ? r.value : undefined;
    } finally {
      sn.value.dispose();
    }
  }
  const r = reg.read?.<T>(handle);
  return r?.ok && r.value?.kind === expectedKind ? r.value : undefined;
}

function toTupleBounds(b: ArrayLike<number>) {
  return {
    boundsMin: [b[0] ?? -1, b[1] ?? -1, b[2] ?? -1] as const,
    boundsMax: [b[3] ?? 1, b[4] ?? 1, b[5] ?? 1] as const,
  };
}

export class KernelEcsDeformationSync {
  private readonly records = new Map<number, DeformedEntityRecord>();
  private readonly rejections = new Map<number, RejectedDeformRecord>();
  private uploads = 0;

  get activeCount(): number {
    return this.records.size + this.rejections.size;
  }

  getDeformedMeshKey(entity: unknown): string | undefined {
    return this.records.get(Number(entity))?.key;
  }

  rejectionOf(
    entity: unknown,
  ): import('./contracts/inspection-types.js').DeformationRejection | undefined {
    return this.rejections.get(Number(entity))?.reason;
  }

  verticesOf(entity: unknown): Float32Array | undefined {
    return this.records.get(Number(entity))?.evaluator.vertices;
  }

  inspect(): import('./contracts/index.js').DeformationInspection | undefined {
    if (this.records.size === 0 && this.rejections.size === 0 && this.uploads === 0) {
      return undefined;
    }
    return {
      posed: this.records.size,
      uploads: this.uploads,
      rejected: Array.from(this.rejections, ([entity, rec]) => ({
        entity,
        reason: rec.reason,
      })),
    };
  }

  getDeformedMeshInfo(
    eNum: number,
  ): { readonly key: string; readonly hasVertexColors: boolean } | undefined {
    const rec = this.records.get(eNum);
    return rec ? { key: rec.key, hasVertexColors: rec.packedColorSlots !== undefined } : undefined;
  }

  clear(source?: import('@forgeax/engine-shader/kernel-srp').KernelSceneSource): void {
    if (source) {
      const rm = (source as { removeMesh?: (k: string) => void }).removeMesh;
      for (const rec of this.records.values()) rm?.call(source, rec.key);
    }
    this.records.clear();
    this.rejections.clear();
  }

  private releaseEntity(
    eNum: number,
    source: import('@forgeax/engine-shader/kernel-srp').KernelSceneSource,
    setOverride: (eNum: number, key: string | undefined) => void,
    changed: number[],
  ): void {
    const rec = this.records.get(eNum);
    if (!rec) return;
    (source as { removeMesh?: (k: string) => void }).removeMesh?.(rec.key);
    this.records.delete(eNum);
    setOverride(eNum, undefined);
    changed.push(eNum);
  }

  private collectKindEntities(
    world: DeformWorldLike,
    comp: unknown,
    mf: unknown,
    mr: unknown,
  ): unknown[] | undefined {
    let out: unknown[] | undefined;
    if (typeof world.querySpans === 'function') {
      const sp = world.querySpans({ with: [comp, mf, mr] });
      if (sp.ok && sp.value) {
        for (const s of sp.value) {
          for (let i = 0; i < s.length; i++) {
            out ??= [];
            out.push(s.entities[i]);
          }
        }
      }
      return out;
    }
    const q = world.query({ with: [comp, mf, mr] });
    if (q.ok && q.value) {
      q.value.forEach((r) => {
        out ??= [];
        out.push(r.entity);
      });
    }
    return out;
  }

  private createRecord(
    eNum: number,
    kind: 'cloth' | 'flesh',
    bindingHandle: number,
    bindingRevision: number,
    meshHandle: number,
    meshRevision: number,
    reg: DeformRegistryLike,
    source: import('@forgeax/engine-shader/kernel-srp').KernelSceneSource,
    hooks: KernelDeformationSyncHooks,
  ): DeformedEntityRecord | import('./contracts/inspection-types.js').DeformationRejection {
    if (bindingRevision < 0) return 'binding-asset-unavailable';
    if (meshRevision < 0) return 'display-mesh-unavailable';
    const binding = readDeformAsset<ClothAsset | FleshAsset>(reg, bindingHandle, kind);
    if (!binding) return 'binding-asset-unavailable';
    const mesh = readDeformAsset<MeshAsset>(reg, meshHandle, 'mesh');
    if (!mesh) return 'display-mesh-unavailable';
    if (hooks.deformationMeshSignature(mesh) !== binding.meshSignature)
      return 'display-mesh-mismatch';
    if (!mesh.attributes.normal || !mesh.attributes.tangent || !mesh.attributes.uv)
      return 'display-mesh-layout-unsupported';
    const packed = hooks.packDeformableMesh(mesh);
    if (!packed) return 'display-mesh-layout-unsupported';
    const evaluator = hooks.createDeformationEvaluator(binding, packed.restVertices);
    if (!evaluator) return 'display-mesh-mismatch';
    if (packed.packedColorSlots) applyDeformColorSlots(evaluator.vertices, packed.packedColorSlots);
    const key = `ecs.deform:${eNum}`;
    const published = new Float32Array(6);
    padDeformBounds(published, evaluator.bounds);
    const ens = source.ensureMesh({
      key,
      vertices: evaluator.vertices,
      ...(mesh.indices ? { indices: mesh.indices } : {}),
      ...(mesh.submeshes?.length ? { submeshes: buildKernelSubmeshes(mesh) } : {}),
      ...toTupleBounds(published),
    });
    if (!ens.ok) return 'mesh-upload-failed';
    return {
      key,
      kind,
      bindingHandle,
      bindingRevision,
      meshHandle,
      meshRevision,
      evaluator,
      packedColorSlots: packed.packedColorSlots,
      pose: new Float32Array(evaluator.nodeCount * 3),
      published,
      poseRevision: -1,
      sequence: -1,
    };
  }

  private evaluateEntityPose(
    entity: unknown,
    comp: unknown,
    read: DeformWorldReadLike,
    rec: DeformedEntityRecord,
    source: import('@forgeax/engine-shader/kernel-srp').KernelSceneSource,
  ): boolean {
    const poseRev = read.getFieldValue(entity, comp, 'poseRevision') ?? 0;
    const seq = read.getFieldValue(entity, comp, 'sequence') ?? 0;
    if (rec.poseRevision === poseRev && rec.sequence === seq) return false;
    rec.poseRevision = poseRev;
    rec.sequence = seq;
    if (poseRev !== rec.bindingRevision) return false;
    if (read.copyArray(entity, comp, 'positions', rec.pose) !== rec.pose.length) return false;
    if (!rec.evaluator.evaluate(rec.pose)) return false;
    if (rec.packedColorSlots) applyDeformColorSlots(rec.evaluator.vertices, rec.packedColorSlots);
    const outside = boundsEscapePad(rec.published, rec.evaluator.bounds);
    if (outside) padDeformBounds(rec.published, rec.evaluator.bounds);
    const tb = toTupleBounds(rec.published);
    const upd = (
      source as {
        updateMeshVertices?: (
          k: string,
          v: Float32Array,
          b: ReturnType<typeof toTupleBounds>,
        ) => { readonly ok: boolean; readonly value?: boolean };
      }
    ).updateMeshVertices?.(rec.key, rec.evaluator.vertices, tb);
    if (upd?.ok && upd.value) {
      this.uploads += 1;
      return outside;
    }
    const ens = source.ensureMesh({ key: rec.key, vertices: rec.evaluator.vertices, ...tb });
    if (ens.ok) {
      this.uploads += 1;
      return outside;
    }
    return false;
  }

  private resolveEntityRecord(params: {
    readonly eNum: number;
    readonly kind: 'cloth' | 'flesh';
    readonly bh: number;
    readonly bRev: number;
    readonly mh: number;
    readonly mRev: number;
    readonly hasConflict: boolean;
    readonly reg: DeformRegistryLike;
    readonly source: import('@forgeax/engine-shader/kernel-srp').KernelSceneSource;
    readonly hooks: KernelDeformationSyncHooks;
    readonly setOverride: (eNum: number, key: string | undefined) => void;
    readonly changed: number[];
  }): DeformedEntityRecord | undefined {
    const { eNum, kind, bh, bRev, mh, mRev, reg, source, hooks, setOverride, changed } = params;
    if (params.hasConflict) {
      this.rejections.set(eNum, {
        bindingHandle: bh,
        bindingRevision: bRev,
        meshHandle: mh,
        meshRevision: mRev,
        reason: 'cloth-and-flesh-on-one-entity',
      });
      this.releaseEntity(eNum, source, setOverride, changed);
      return undefined;
    }
    const existing = this.records.get(eNum);
    if (existing && existing.kind === kind && sameDeformSources(existing, bh, bRev, mh, mRev)) {
      return existing;
    }
    if (existing) this.releaseEntity(eNum, source, setOverride, changed);
    const prior = this.rejections.get(eNum);
    if (
      prior &&
      prior.reason !== 'cloth-and-flesh-on-one-entity' &&
      sameDeformSources(prior, bh, bRev, mh, mRev)
    ) {
      return undefined;
    }
    const created = this.createRecord(eNum, kind, bh, bRev, mh, mRev, reg, source, hooks);
    if (typeof created === 'string') {
      this.rejections.set(eNum, {
        bindingHandle: bh,
        bindingRevision: bRev,
        meshHandle: mh,
        meshRevision: mRev,
        reason: created,
      });
      return undefined;
    }
    this.records.set(eNum, created);
    this.rejections.delete(eNum);
    setOverride(eNum, created.key);
    changed.push(eNum);
    return created;
  }

  private syncCollectedEntities(
    world: DeformWorldLike,
    read: DeformWorldReadLike,
    reg: DeformRegistryLike,
    source: import('@forgeax/engine-shader/kernel-srp').KernelSceneSource,
    hooks: KernelDeformationSyncHooks,
    kind: 'cloth' | 'flesh',
    comp: unknown,
    otherComp: unknown | undefined,
    entities: readonly unknown[],
    hasExternalOverride: (eNum: number) => boolean,
    setOverride: (eNum: number, key: string | undefined) => void,
    seen: Set<number>,
    changed: number[],
  ): void {
    const srcRevOf = (
      reg as unknown as Record<symbol, ((h: number) => number | undefined) | undefined>
    )[SOURCE_REV_SYM];
    for (let i = 0; i < entities.length; i++) {
      const entity = entities[i];
      const eNum = Number(entity);
      if (hasExternalOverride(eNum)) continue;
      seen.add(eNum);
      const bh = read.getFieldValue(entity, comp, 'asset') ?? 0;
      const mh = read.getFieldValue(entity, hooks.MeshFilter, 'assetHandle') ?? 0;
      const br = reg.revision(bh);
      const mr = reg.revision(mh);
      const rec = this.resolveEntityRecord({
        eNum,
        kind,
        bh,
        bRev: br.ok ? (srcRevOf?.(bh) ?? br.value ?? -1) : -1,
        mh,
        mRev: mr.ok ? (mr.value ?? -1) : -1,
        hasConflict: otherComp !== undefined && world.hasComponent(entity, otherComp),
        reg,
        source,
        hooks,
        setOverride,
        changed,
      });
      if (rec && this.evaluateEntityPose(entity, comp, read, rec, source)) changed.push(eNum);
    }
  }

  private releaseStaleEntities(
    activeSeen: ReadonlySet<number> | undefined,
    source: import('@forgeax/engine-shader/kernel-srp').KernelSceneSource,
    setOverride: (eNum: number, key: string | undefined) => void,
    changed: number[] | undefined,
  ): number[] | undefined {
    if (this.records.size > 0) {
      let staleRecords: number[] | undefined;
      for (const eNum of this.records.keys()) {
        if (!activeSeen?.has(eNum)) {
          staleRecords ??= [];
          staleRecords.push(eNum);
        }
      }
      if (staleRecords !== undefined) {
        changed ??= [];
        for (let i = 0; i < staleRecords.length; i++) {
          this.releaseEntity(staleRecords[i] as number, source, setOverride, changed);
        }
      }
    }
    if (this.rejections.size > 0) {
      for (const eNum of this.rejections.keys()) {
        if (!activeSeen?.has(eNum)) this.rejections.delete(eNum);
      }
    }
    return changed;
  }

  private syncActiveKind(
    world: DeformWorldLike,
    read: DeformWorldReadLike,
    reg: DeformRegistryLike,
    source: import('@forgeax/engine-shader/kernel-srp').KernelSceneSource,
    hooks: KernelDeformationSyncHooks,
    kind: 'cloth' | 'flesh',
    comp: unknown,
    otherComp: unknown | undefined,
    hasExternalOverride: (eNum: number) => boolean,
    setOverride: (eNum: number, key: string | undefined) => void,
    activeSeen: Set<number> | undefined,
    changed: number[],
  ): Set<number> | undefined {
    const entities = this.collectKindEntities(world, comp, hooks.MeshFilter, hooks.MeshRenderer);
    if (!entities) return activeSeen;
    const seen = activeSeen ?? new Set<number>();
    this.syncCollectedEntities(
      world,
      read,
      reg,
      source,
      hooks,
      kind,
      comp,
      otherComp,
      entities,
      hasExternalOverride,
      setOverride,
      seen,
      changed,
    );
    return seen;
  }

  syncDirect(
    rawWorld: unknown,
    rawRead: unknown,
    source: import('@forgeax/engine-shader/kernel-srp').KernelSceneSource,
    hooks: KernelDeformationSyncHooks,
    hasExternalOverride: (eNum: number) => boolean,
    setOverride: (eNum: number, key: string | undefined) => void,
  ): readonly number[] {
    const world = rawWorld as DeformWorldLike;
    const clothC = world.components.resolve(hooks.Cloth.name);
    const fleshC = world.components.resolve(hooks.Flesh.name);
    if (
      clothC === undefined &&
      fleshC === undefined &&
      this.records.size === 0 &&
      this.rejections.size === 0
    ) {
      return [];
    }
    let activeSeen =
      this.records.size > 0 || this.rejections.size > 0 ? new Set<number>() : undefined;
    let changed: number[] | undefined;
    const reg = world.assets;
    if (reg) {
      const read = rawRead as DeformWorldReadLike;
      if (clothC !== undefined) {
        changed ??= [];
        activeSeen = this.syncActiveKind(
          world,
          read,
          reg,
          source,
          hooks,
          'cloth',
          clothC,
          fleshC,
          hasExternalOverride,
          setOverride,
          activeSeen,
          changed,
        );
      }
      if (fleshC !== undefined) {
        changed ??= [];
        activeSeen = this.syncActiveKind(
          world,
          read,
          reg,
          source,
          hooks,
          'flesh',
          fleshC,
          clothC,
          hasExternalOverride,
          setOverride,
          activeSeen,
          changed,
        );
      }
    }
    changed = this.releaseStaleEntities(activeSeen, source, setOverride, changed);
    return changed ?? [];
  }

  sync(params: {
    readonly world: unknown;
    readonly read: unknown;
    readonly source: import('@forgeax/engine-shader/kernel-srp').KernelSceneSource;
    readonly hooks: KernelDeformationSyncHooks;
    readonly hasExternalOverride: (eNum: number) => boolean;
    readonly setOverride: (eNum: number, key: string | undefined) => void;
  }): readonly number[] {
    return this.syncDirect(
      params.world,
      params.read,
      params.source,
      params.hooks,
      params.hasExternalOverride,
      params.setOverride,
    );
  }
}
