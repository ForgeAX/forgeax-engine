import { runtimeAssetSource, runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import {
  clothNodeFrame,
  deformationMeshSignature,
  interleavedMesh,
} from '@forgeax/engine-geometry';
import {
  addDeformationTextureGraph,
  type BufferId,
  createDeformationNodesTexture,
  createKernelDeformationFeaturePlanner,
  DEFORMATION_RASTER_VERTEX_LAYOUTS,
  type DeformationObserveVertex,
  type DeformationSurfaceRow,
  type DeformationTexturePassDecl,
  type DeformationTextureResourceStore,
  deformationComputeShader,
  deformationRasterBindings,
  deformationRasterExtent,
  deformationRasterShader,
  expandDeformationCellBindings,
  registerDeformationRasterShader,
} from '@forgeax/engine-render-kernel';
import { Cloth, Flesh } from '@forgeax/engine-scene';
import {
  type Asset,
  AssetError,
  type ClothAsset,
  err,
  type FleshAsset,
  type MeshAsset,
  ok,
} from '@forgeax/engine-types';
import type { EcsSceneBridge } from '../bridge/ecs-scene-bridge';
import { GpuMeshVertexSource, MeshFilter, MeshRenderer } from '../components/index';
import { captureFeatureSourceAssetVersion, type RenderFeature } from '../features/plan';

export {
  addDeformationTextureGraph,
  Cloth,
  createDeformationNodesTexture,
  DEFORMATION_RASTER_VERTEX_LAYOUTS,
  type DeformationTexturePassDecl,
  type DeformationTextureResourceStore,
  deformationComputeShader,
  deformationRasterBindings,
  deformationRasterExtent,
  deformationRasterShader,
  Flesh,
  registerDeformationRasterShader,
};

export const FLESH_FEATURE = 'flesh-volume';
export const CLOTH_FEATURE = 'cloth-surface';
export type Surface = DeformationSurfaceRow;

export function deformationResource(world: string, entity: number) {
  return `cloth-${world}-${entity}`;
}
export function clothPoseWriter(world: World, entity: EntityHandle) {
  return poseWriter(world, entity, Cloth);
}
export function fleshPoseWriter(world: World, entity: EntityHandle) {
  return poseWriter(world, entity, Flesh);
}

function invalidPose(expected: string) {
  return new AssetError({
    code: 'asset-invalid-value',
    expected,
    hint: 'capture the current deformation target and publish a complete pose in order',
  });
}

function poseWriter(
  world: World,
  entity: EntityHandle,
  componentType: typeof Cloth | typeof Flesh,
) {
  const read =
    componentType === Cloth ? () => world.get(entity, Cloth) : () => world.get(entity, Flesh);
  const component = read();
  if (!component.ok) return component;
  const handle = component.value.asset;
  const owner = runtimeAssets(world.assets);
  const revision = owner.version(handle);
  if (!revision.ok) return revision;
  const payload = world.assets?.read<'cloth' | 'flesh', ClothAsset | FleshAsset>(handle);
  if (!payload?.ok) return err(invalidPose('a live deformation asset'));
  const length = payload.value.rest.length;
  const version = revision.value;
  return ok((sequence: number, positions: Float32Array) => {
    const current = read();
    if (!current.ok) return current;
    if (handle !== current.value.asset || owner.revisionOf(handle) !== version) {
      return err(invalidPose('the same live entity and asset revision as the captured target'));
    }
    if (
      !Number.isInteger(sequence) ||
      sequence <= 0 ||
      sequence > 0xffffffff ||
      (current.value.poseRevision === version && sequence <= current.value.sequence)
    ) {
      return err(invalidPose('a newer positive pose sequence'));
    }
    if (positions.length !== length || !positions.every(Number.isFinite)) {
      return err(invalidPose('a complete finite mesh-local control pose'));
    }
    return world.set(entity, componentType, { positions, poseRevision: version, sequence });
  });
}

function bakeBuffers(asset: ClothAsset | FleshAsset, mesh: MeshAsset, compute: boolean) {
  const vertices = interleavedMesh(mesh).vertices;
  if (
    deformationMeshSignature(mesh) !== asset.meshSignature ||
    !mesh.attributes.normal ||
    !mesh.attributes.tangent ||
    !mesh.attributes.uv ||
    Object.keys(mesh.attributes).length !== 4
  ) {
    return undefined;
  }
  return expandDeformationCellBindings(asset, vertices, compute);
}

interface DeformationOptions {
  readonly observeVertex?: DeformationObserveVertex;
}
export function createClothFeature(options?: DeformationOptions) {
  return createDeformationFeature(false, options);
}
export function createFleshFeature(options?: DeformationOptions) {
  return createDeformationFeature(true, options);
}

function createDeformationFeature(
  volume: boolean,
  options?: DeformationOptions,
): RenderFeature<readonly Surface[]> {
  const identity = volume ? FLESH_FEATURE : CLOTH_FEATURE;
  const component = volume ? Flesh : Cloth;
  const kind = volume ? 'flesh' : 'cloth';
  const planner = createKernelDeformationFeaturePlanner({
    volume,
    identity,
    observeVertex: options?.observeVertex,
    bakeBuffers,
    clothNodeFrame,
  });
  type AssetVersion = { readonly revision: number; readonly value: Asset };
  const sourceVersions = new WeakMap<object, Map<number, AssetVersion>>();
  return {
    identity,
    placement: 'environment',
    shaderModuleMode: 'immediate',
    extract(context) {
      const rows: Surface[] = [];
      const owner = context.world.assets;
      const resolvedComp =
        (context.world.components.resolve(component.name) as typeof component | undefined) ??
        component;
      if (!resolvedComp) return ok(rows);
      const records = owner && runtimeAssets(owner);
      const previous = sourceVersions.get(context.world);
      const nextVersions = new Map<number, AssetVersion>();
      const capture = (handle: number) => {
        const current = nextVersions.get(handle);
        if (current) return ok(current);
        const last = previous?.get(handle);
        const valid = last && records?.revisionOf(handle) === last.revision;
        const version = captureFeatureSourceAssetVersion(context, handle, valid ? last : undefined);
        if (version.ok) nextVersions.set(handle, version.value);
        return version;
      };
      const otherComponent = volume ? Cloth : Flesh;
      const read = context.world[worldRead];
      const query = context.world.query({ with: [component, MeshFilter] }).unwrap();
      for (const span of query.spans().unwrap()) {
        for (const id of span.entities) {
          const entity = id as EntityHandle;
          if (context.world.hasComponent(entity, otherComponent)) {
            return planner.fail('one deformation binding per display instance');
          }
          const binding = read.getFieldValue(entity, component, 'asset');
          const mesh = read.getFieldValue(entity, MeshFilter, 'assetHandle');
          if (binding === undefined || mesh === undefined) {
            return planner.fail('deformation and mesh handles');
          }
          const c = capture(binding);
          const m = capture(mesh);
          if (!c.ok || !m.ok) return planner.fail('live deformation and display mesh assets');
          if (
            c.value.value.kind !== kind ||
            !owner ||
            runtimeAssetSource(owner, mesh) !== c.value.value.meshGuid
          ) {
            return planner.fail('the display mesh referenced by the deformation binding');
          }
          const posed = read.getFieldValue(entity, component, 'poseRevision') === c.value.revision;
          const count = posed ? read.getArrayLength(entity, component, 'positions') : 0;
          const positions = new Float32Array(count ?? 0);
          if (
            positions.length > 0 &&
            read.copyArray(entity, component, 'positions', positions) !== positions.length
          ) {
            return planner.fail('a published pose matching the control mesh');
          }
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
    plan: (rows, ctx) => planner.plan(rows, ctx),
    onFrameSubmitted: (rows) => planner.onFrameSubmitted(rows),
    onBufferReadback: (rows, result) => planner.onBufferReadback(rows, result),
  };
}

export class EcsGpuVertexSync {
  private readonly active = new Map<
    number,
    { meshKey: number; meshRev: number; bufferId: BufferId; syntheticKey: string }
  >();
  hasComponents(world: World): boolean {
    if (this.active.size > 0) return true;
    for (const c of [GpuMeshVertexSource, Cloth, Flesh]) {
      const rc = (world.components.resolve(c.name) as typeof c | undefined) ?? c;
      const q = world.query({ with: [rc] });
      if (q.ok) {
        let any = false;
        q.value.forEach(() => {
          any = true;
        });
        if (any) return true;
      }
    }
    return false;
  }
  sync(
    world: World,
    bridge: EcsSceneBridge<World>,
    resolveBuf: (f: string, r: string) => BufferId | undefined,
  ): void {
    const [src, ab] = [bridge.rawSource, bridge.assets];
    if (!src || !ab) return;
    const reg = world.assets as
      | {
          revision?(h: number): { ok: boolean; value?: number };
          snapshot?(h: number): {
            ok: boolean;
            value?: { read<T>(h: number): { ok: true; value: T } | { ok: false }; dispose(): void };
          };
        }
      | undefined;
    const [seen, changed] = [new Set<number>(), [] as number[]];
    const visit = (entity: EntityHandle, meshH: unknown, feat: string, resName: string) => {
      const [eNum, meshKey, bufId] = [Number(entity), Number(meshH), resolveBuf(feat, resName)];
      if (!(meshKey > 0) || bufId === undefined) return;
      seen.add(eNum);
      const [rev, prev] = [reg?.revision?.(meshKey)?.value ?? 0, this.active.get(eNum)];
      if (prev && prev.meshKey === meshKey && prev.meshRev === rev) {
        if (prev.bufferId !== bufId) {
          src.setMeshExternalVertexBuffer(prev.syntheticKey, bufId);
          prev.bufferId = bufId;
        }
        return;
      }
      const sn = reg?.snapshot?.(meshKey);
      if (!sn?.ok || !sn.value) return;
      let mesh: MeshAsset | undefined;
      try {
        const r = sn.value.read<MeshAsset>(meshKey);
        if (r.ok && r.value.kind === 'mesh') mesh = r.value;
      } finally {
        sn.value.dispose();
      }
      const syntheticKey = `ecs.gpu-vb:${eNum}`;
      if (!mesh || !ab.replaceSyntheticMesh(syntheticKey, mesh)) return;
      src.setMeshExternalVertexBuffer(syntheticKey, bufId);
      this.active.set(eNum, { meshKey, meshRev: rev, bufferId: bufId, syntheticKey });
      bridge.setGpuVertexMeshOverride(eNum, syntheticKey);
      changed.push(eNum);
    };
    const gC =
      (world.components.resolve(GpuMeshVertexSource.name) as
        | typeof GpuMeshVertexSource
        | undefined) ?? GpuMeshVertexSource;
    const gQ = world.query({ read: [gC, MeshFilter, MeshRenderer] });
    if (gQ.ok) {
      gQ.value.forEach((r) => {
        const g = r.get(gC);
        visit(r.entity, r.get(MeshFilter).assetHandle, g.feature, g.resource);
      });
    }
    for (const [comp, feat] of [
      [Cloth, CLOTH_FEATURE],
      [Flesh, FLESH_FEATURE],
    ] as const) {
      const rc = (world.components.resolve(comp.name) as typeof comp | undefined) ?? comp;
      const q = world.query({ read: [rc, MeshFilter, MeshRenderer] });
      if (q.ok) {
        q.value.forEach((r) => {
          if (!seen.has(Number(r.entity))) {
            visit(
              r.entity,
              r.get(MeshFilter).assetHandle,
              feat,
              deformationResource(world.identity, r.entity),
            );
          }
        });
      }
    }
    for (const [eNum, rec] of this.active) {
      if (!seen.has(eNum)) {
        src.setMeshExternalVertexBuffer(rec.syntheticKey, undefined);
        ab.removeSyntheticMesh(rec.syntheticKey);
        this.active.delete(eNum);
        bridge.setGpuVertexMeshOverride(eNum, undefined);
        changed.push(eNum);
      }
    }
    if (changed.length) bridge.reupsertEntities(world, changed);
  }
  clear(bridge?: EcsSceneBridge<World>): void {
    for (const [eNum, rec] of this.active) {
      bridge?.rawSource?.setMeshExternalVertexBuffer(rec.syntheticKey, undefined);
      bridge?.assets?.removeSyntheticMesh(rec.syntheticKey);
      bridge?.setGpuVertexMeshOverride(eNum, undefined);
    }
    this.active.clear();
  }
}
