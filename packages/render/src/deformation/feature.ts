import { runtimeAssetSource, runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type { EntityHandle } from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import {
  clothNodeFrame,
  deformationMeshSignature,
  interleavedMesh,
} from '@forgeax/engine-geometry';
import {
  type Asset,
  type ClothAsset,
  err,
  type MeshAsset,
  ok,
  type SoftBodyAsset,
} from '@forgeax/engine-types';
import { MeshFilter } from '../components/mesh-filter';
import { RenderFeatureStageFailedError } from '../errors/render';
import { featureResourceKey } from '../features/frame-plan';
import type {
  RenderFeaturePassDeclaration,
  RenderFeaturePlanContext,
  RenderFeatureResourceDeclaration,
} from '../features/plan';
import { captureFeatureSourceAssetVersion } from '../features/source';
import type { RenderFeature } from '../features/types';
import {
  CLOTH_FEATURE,
  Cloth,
  deformationResource,
  SOFT_BODY_FEATURE,
  SoftBody,
} from './component';
import { deformationRasterBindings, deformationRasterExtent } from './raster-layout';
import { deformationComputeShader } from './shader';

interface Surface {
  readonly name: string;
  readonly binding: number;
  readonly mesh: number;
  readonly bindingRevision: number;
  readonly meshRevision: number;
  readonly positions: Float32Array;
}
function bakeBuffers(asset: ClothAsset | SoftBodyAsset, mesh: MeshAsset, compute: boolean) {
  const vertices = interleavedMesh(mesh).vertices;
  if (
    deformationMeshSignature(mesh) !== asset.meshSignature ||
    vertices.length !== (asset.bindings.length / 10) * 12 ||
    !mesh.attributes.normal ||
    !mesh.attributes.tangent ||
    !mesh.attributes.uv ||
    Object.keys(mesh.attributes).length !== 4
  )
    return undefined;
  const volume = asset.kind === 'soft-body';
  const stride = volume ? 13 : 12;
  const cells = volume ? asset.tetrahedra : asset.triangles;
  const bindings = new Float32Array((vertices.length / 12) * stride);
  for (let v = 0; v < vertices.length / 12; v++) {
    const cell = asset.bindings[v * 10];
    if (cell === undefined) return undefined;
    const tri = cell * (volume ? 4 : 3);
    for (let i = 0; i < 3; i++) bindings[v * stride + i] = Number(cells[tri + i]);
    if (volume) bindings[v * stride + 12] = Number(cells[tri + 3]);
    bindings.set(asset.bindings.slice(v * 10 + 1, v * 10 + 10), v * stride + 3);
  }
  if (compute) return { vertices, bindings, outputBytes: vertices.byteLength };
  const extent = deformationRasterExtent(vertices.length / 12);
  return {
    vertices,
    bindings: deformationRasterBindings(bindings, stride),
    outputBytes: extent.width * extent.height * 16,
  };
}
interface DeformationOptions {
  readonly observeVertex?: {
    readonly index: number;
    readonly requested: () => boolean;
    readonly accept: (surface: string, position: Float32Array) => void;
  };
}
export function createClothFeature(options?: DeformationOptions) {
  return createDeformationFeature(false, options);
}
export function createSoftBodyFeature(options?: DeformationOptions) {
  return createDeformationFeature(true, options);
}
function createDeformationFeature(
  volume: boolean,
  options?: DeformationOptions,
): RenderFeature<readonly Surface[]> {
  const identity = volume ? SOFT_BODY_FEATURE : CLOTH_FEATURE;
  const fail = (expected: string) =>
    err(new RenderFeatureStageFailedError(identity, -1, 'plan', 'next-frame', { expected }));
  const component = volume ? SoftBody : Cloth;
  const kind = volume ? 'soft-body' : 'cloth';
  const shader = deformationComputeShader(volume);
  // A snapshot is an isolated copy of the asset. Keep the live revisions here
  // and still register their exact values with each submitted frame.
  type AssetVersion = { readonly revision: number; readonly value: Asset };
  const sourceVersions = new WeakMap<object, Map<number, AssetVersion>>();
  const reading = new Set<string>();
  const requests = new WeakMap<readonly Surface[], readonly string[]>();
  const buffers = new Map<string, NonNullable<ReturnType<typeof bakeBuffers>>>();
  const submitted = new Map<string, { key: string; positions: Float32Array }>();
  const pending = new WeakMap<
    readonly Surface[],
    Map<string, { key: string; positions: Float32Array }>
  >();
  return {
    identity,
    placement: 'environment',
    shaderModuleMode: 'immediate',
    extract(context) {
      const rows: Surface[] = [];
      const owner = context.world.assets;
      if (!context.world.components.resolve(component.name)) return ok(rows);
      const records = owner && runtimeAssets(owner);
      const previous = sourceVersions.get(context.world);
      const nextVersions = new Map<number, AssetVersion>();
      function capture(handle: number) {
        const current = nextVersions.get(handle);
        if (current) return ok(current);
        const last = previous?.get(handle);
        const valid = last && records?.revisionOf(handle) === last.revision;
        const version = captureFeatureSourceAssetVersion(context, handle, valid ? last : undefined);
        if (version.ok) nextVersions.set(handle, version.value);
        return version;
      }
      const otherComponent = volume ? Cloth : SoftBody;
      const read = context.world[worldRead];
      const query = context.world.query({ with: [component, MeshFilter] }).unwrap();
      for (const span of query.spans().unwrap()) {
        for (const id of span.entities) {
          const entity = id as EntityHandle;
          if (context.world.hasComponent(entity, otherComponent))
            return fail('one deformation binding per display instance');
          const binding = read.getFieldValue(entity, component, 'asset');
          const mesh = read.getFieldValue(entity, MeshFilter, 'assetHandle');
          if (binding === undefined || mesh === undefined)
            return fail('deformation and mesh handles');
          const c = capture(binding);
          const m = capture(mesh);
          if (!c.ok || !m.ok) return fail('live deformation and display mesh assets');
          if (
            c.value.value.kind !== kind ||
            !owner ||
            runtimeAssetSource(owner, mesh) !== c.value.value.meshGuid
          )
            return fail('the display mesh referenced by the deformation binding');
          const posed = read.getFieldValue(entity, component, 'poseRevision') === c.value.revision;
          const count = posed ? read.getArrayLength(entity, component, 'positions') : 0;
          const positions = new Float32Array(count ?? 0);
          if (
            positions.length > 0 &&
            read.copyArray(entity, component, 'positions', positions) !== positions.length
          )
            return fail('a published pose matching the control mesh');
          rows.push({
            name: deformationResource(context.world.identity, entity),
            binding,
            mesh,
            bindingRevision: c.value.revision,
            meshRevision: m.value.revision,
            positions,
          });
        }
      }
      sourceVersions.set(context.world, nextVersions);
      return ok(rows);
    },
    assetDependencies: (rows) => rows.flatMap((row) => [row.binding, row.mesh]),
    requiresPreparation: (rows) => rows.length > 0,
    plan(rows, ctx) {
      if (!rows.length) {
        buffers.clear();
        submitted.clear();
        return ok({ work: [] });
      }
      const resources: RenderFeatureResourceDeclaration[] = [];
      const compute = ctx.caps.compute && ctx.caps.storageBuffer;
      const program = `${kind}-deformer-storage`;
      if (compute) resources.push(computeProgram(program, shader));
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
        const assets = resolveBoundSurface(ctx, row, kind);
        if (!assets) return fail('resolved deformation and mesh versions');
        const { binding: a, mesh } = assets;
        const table = controlTableLayout(ctx, a, compute);
        if (!table.ok) return fail(table.error);
        const { width, height, nodeBytes } = table.value;
        let source = buffers.get(key);
        if (!source) {
          source = bakeBuffers(a, mesh, compute);
          if (!source)
            return fail('matching deformation binding and position/normal/UV/tangent mesh');
          buffers.set(key, source);
        }
        if (!live.has(key))
          resources.push({
            kind: 'buffer',
            name: `binding-${key}`,
            allocationKey: key,
            size: source.bindings.byteLength,
            usage: [compute ? 'storage' : 'vertex'],
            initialization: initial(key, source.bindings),
          });
        live.add(key);
        const domain = `${key}-${program}-${ctx.generation}-${ctx.deviceGeneration}`;
        const pose = changedPose(a, row.positions, domain, submitted.get(row.name), compute);
        if (!pose.ok) return fail(pose.error);
        const data = pose.value;
        const vertexCount = source.vertices.length / 12;
        if (compute)
          resources.push({
            kind: 'buffer',
            name: `${row.name}-nodes`,
            size: nodeBytes,
            usage: ['storage'],
            ...(data === undefined ? {} : { data }),
          });
        resources.push({
          kind: 'buffer',
          name: row.name,
          allocationKey: key,
          size: source.outputBytes,
          usage: compute ? ['vertex', 'storage', 'copy-src'] : ['vertex', 'copy-src'],
          initialization: initial(key, source.vertices),
        });
        if (compute) {
          resources.push({
            kind: 'compute-bindings',
            name: `${row.name}-bindings`,
            program,
            entries: [
              { binding: 0, resource: `binding-${key}` },
              { binding: 1, resource: `${row.name}-nodes` },
              { binding: 2, resource: row.name },
            ],
          });
          passes.push({
            kind: 'compute',
            name: `${row.name}-deform`,
            program,
            bindings: `${row.name}-bindings`,
            dispatches: [
              {
                kind: 'direct',
                entryPoint: 'deform',
                workgroups: [data ? Math.ceil(source.vertices.length / 12 / 64) : 0],
              },
            ],
          });
        } else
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
        addObservation(
          options?.observeVertex,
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
      return ok({ work: [{ scope: 'frame', submission: 'atomic', resources, passes }], readbacks });
    },
    onFrameSubmitted(rows) {
      for (const name of requests.get(rows) ?? []) reading.add(name);
      const next = pending.get(rows);
      if (next) {
        submitted.clear();
        for (const [name, row] of next) submitted.set(name, row);
      }
    },
    onBufferReadback(_rows, result) {
      if (typeof result.tag === 'string') reading.delete(result.tag);
      if (result.bytes && typeof result.tag === 'string')
        options?.observeVertex?.accept(result.tag, new Float32Array(result.bytes.slice().buffer));
    },
  };
}
function resolveBoundSurface(
  ctx: RenderFeaturePlanContext,
  row: Surface,
  kind: 'cloth' | 'soft-body',
) {
  const binding = ctx.resolveAsset?.(row.binding, row.bindingRevision);
  const mesh = ctx.resolveAsset?.(row.mesh, row.meshRevision);
  if (!binding?.ok || binding.value.kind !== kind || !mesh?.ok || mesh.value.kind !== 'mesh')
    return undefined;
  return { binding: binding.value, mesh: mesh.value };
}

function controlTableLayout(
  ctx: RenderFeaturePlanContext,
  asset: ClothAsset | SoftBodyAsset,
  compute: boolean,
) {
  const nodes = asset.rest.length / 3;
  const vectors = nodes * (asset.kind === 'cloth' ? 2 : 1);
  const limit = ctx.limits?.maxTextureDimension2D ?? 2048;
  const width = Math.min(1024, limit, vectors);
  const height = Math.ceil(vectors / width);
  const nodeBytes = vectors * 12;
  if (!compute && height > limit) return err('control table within the 2D texture limit');
  if (compute && nodeBytes > (ctx.limits?.maxStorageBufferBindingSize ?? Infinity))
    return err('control table within the storage binding limit');
  return ok({ width, height, nodeBytes });
}

function changedPose(
  asset: ClothAsset | SoftBodyAsset,
  current: Float32Array,
  domain: string,
  previous: { key: string; positions: Float32Array } | undefined,
  compute: boolean,
) {
  if (
    previous?.key === domain &&
    previous.positions.length === current.length &&
    current.every((value, i) => value === previous.positions[i])
  )
    return ok(undefined);
  const positions = current.length ? current : asset.rest;
  if (positions.length !== asset.rest.length || !positions.every(Number.isFinite))
    return err('finite complete control positions');
  if (asset.kind === 'soft-body') return ok(volumePositions(positions, compute));
  const pose = clothNodeFrame(asset, positions, compute ? 3 : 4);
  return pose.ok ? ok(pose.value) : err(pose.error.expected);
}

function computeProgram(program: string, shader: string): RenderFeatureResourceDeclaration {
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
            buffer: {
              type: binding === 2 ? 'storage' : 'read-only-storage',
            },
          })),
        },
      ],
    },
  };
}

function addObservation(
  observer: DeformationOptions['observeVertex'],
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

function initial(version: string, data: Float32Array) {
  return {
    version,
    byteLength: data.byteLength,
    copyInto(out: Uint8Array) {
      out.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      return true;
    },
  };
}

function volumePositions(positions: ArrayLike<number>, compute: boolean) {
  if (compute) return Float32Array.from(positions);
  const data = new Float32Array((positions.length / 3) * 4);
  for (let i = 0; i < positions.length / 3; i++)
    for (let k = 0; k < 3; k++) data[i * 4 + k] = Number(positions[i * 3 + k]);
  return data;
}
