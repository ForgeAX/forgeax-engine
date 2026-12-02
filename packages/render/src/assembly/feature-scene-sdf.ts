import type { RenderGraphBuilder, RenderGraphFrame } from '@forgeax/engine-render-graph';
import type { Buffer, RhiDevice } from '@forgeax/engine-rhi';
import { ResidencyLifetime } from '../device/residency-lifetime';
import { SceneSdfUnavailableError } from '../errors/scene-sdf';
import type { RenderFeatureSceneResource } from '../features/plan';
import {
  importRenderFeatureGraphBuffer,
  type RenderFeatureGraphBufferState,
} from '../features/render-graph-resources';
import type { RenderResourceScope } from '../publication/resource-scope';
import {
  createGlobalSdfCompositionRecorder,
  GLOBAL_SDF_COMPOSE_WGSL,
  type GlobalSdfCompositionInputs,
  normalizeGlobalSdfGrid,
  packGlobalSdfComposition,
} from '../raytracing/global-sdf';
import type { RenderSystemInternals } from '../record/render-context';
import type { PersistentGpuDrivenState } from '../scene/render-scene';
import { CollisionSceneRows } from './scene-sdf-projection';

type Request = Extract<RenderFeatureSceneResource, { kind: 'scene-sdf' }>;
type SourceKey = readonly [identity: object, revision: number, scope: RenderResourceScope];
interface Region {
  readonly device: RhiDevice;
  readonly sourceKey: SourceKey;
  readonly rangeKey: string;
  readonly input: GlobalSdfCompositionInputs;
  readonly buffer: Buffer;
  readonly size: number;
  readonly voxelCount: number;
  readonly lifetime: ResidencyLifetime;
  readonly consumers: Set<string>;
  readonly compose: Extract<
    ReturnType<typeof createGlobalSdfCompositionRecorder>,
    { ok: true }
  >['value']['record'];
  composed: boolean;
}
export interface FeatureSceneSdfSource {
  readonly retained: PersistentGpuDrivenState['retained'];
  readonly sourceScope: RenderResourceScope;
}

function sdfError(
  reason: ConstructorParameters<typeof SceneSdfUnavailableError>[0]['reason'],
  cause?: unknown,
): SceneSdfUnavailableError {
  return new SceneSdfUnavailableError(cause === undefined ? { reason } : { reason, cause });
}

/** A demand-scoped Renderer producer. Candidate replacement commits only after
 * the same physical submission as its consuming simulation. */
export function createFeatureSceneSdf(internals: RenderSystemInternals) {
  const regions = new Map<string, Region>();
  const requested = new Map<string, Region>();
  const candidates = new Map<string, Region>();
  const failed = new Set<string>();
  const release = (region: Region) => region.lifetime.retire();
  const clearTransaction = () => {
    candidates.clear();
    requested.clear();
    failed.clear();
  };
  let collisions: CollisionSceneRows | undefined;
  const collisionRows = (scope: RenderResourceScope) => {
    if (collisions?.scope !== scope) collisions = new CollisionSceneRows(scope);
    return collisions;
  };
  const sourceKey = (current: FeatureSceneSdfSource): SourceKey => {
    const { retained, sourceScope: scope } = current;
    if (
      retained === undefined ||
      !retained.isCurrent() ||
      !retained.isSourceCurrent() ||
      scope === undefined
    )
      throw sdfError('missing-source');
    return [retained.identity, collisionRows(scope).sync(retained), scope];
  };
  const createRegion = (request: Request, refs: SourceKey, rangeKey: string): Region => {
    const device = internals.device;
    const align = device.limits.minStorageBufferOffsetAlignment;
    if (!device.caps.compute || !device.caps.storageBuffer || align > 256 || 256 % align !== 0)
      throw sdfError('capability');
    const projection = collisionRows(refs[2]).project(request.descriptor);
    const packed = packGlobalSdfComposition(projection.instances, {
      ...request.descriptor,
      coverageDistance: request.descriptor.maxDistance,
    });
    if (!packed.ok) throw sdfError('invalid-range', packed.error);
    if (packed.value.grid.dimensions.some((v) => v < 2)) throw sdfError('invalid-range');
    const factory = internals.immediateShaderModuleFactory ?? internals.shaderModuleFactory;
    const module = factory?.createShaderModule({
      code: GLOBAL_SDF_COMPOSE_WGSL,
      label: 'scene-sdf.compose',
    });
    if (module === undefined || !module.ok) throw sdfError('preparing', module?.error);
    const compose = createGlobalSdfCompositionRecorder(device, module.value).unwrap();
    const owned: Buffer[] = [];
    try {
      const count = packed.value.voxelCount;
      const size = 256 + count * 16;
      if (size > device.limits.maxStorageBufferBindingSize || size > device.limits.maxBufferSize)
        throw sdfError('budget');
      const buffer = device
        .createBuffer({ label: 'scene-sdf.grid-and-voxels', size, usage: 128 | 12 })
        .unwrap();
      owned.push(buffer);
      const header = new Uint8Array(256);
      header.set(packed.value.data.settings);
      new DataView(header.buffer).setFloat32(
        36,
        projection.errorBound + Math.sqrt(3) * packed.value.grid.spacing,
        true,
      );
      device.queue.writeBuffer(buffer, 0, header).unwrap();
      const input = {} as Record<
        keyof GlobalSdfCompositionInputs,
        GlobalSdfCompositionInputs['voxels']
      >;
      for (const name of ['instances', 'fields', 'bounds', 'settings'] as const) {
        const data = packed.value.data[name];
        const storage = device
          .createBuffer({
            label: `scene-sdf.${name}`,
            size: data.byteLength,
            usage: (name === 'settings' ? 64 : 128) | 12,
          })
          .unwrap();
        owned.push(storage);
        device.queue.writeBuffer(storage, 0, data).unwrap();
        input[name] = { buffer: storage, size: data.byteLength };
      }
      input.voxels = { buffer, offset: 256, size: count * 16 };
      return {
        device,
        sourceKey: refs,
        rangeKey,
        input,
        buffer,
        size,
        voxelCount: count,
        compose: compose.record,
        composed: false,
        consumers: new Set(),
        lifetime: new ResidencyLifetime(() => {
          for (const ownedBuffer of owned) device.destroyBuffer(ownedBuffer);
        }),
      };
    } catch (error) {
      for (const ownedBuffer of owned) device.destroyBuffer(ownedBuffer);
      throw error;
    }
  };
  return {
    begin() {
      if (requested.size !== 0) throw new Error('Scene SDF transaction is still open');
      failed.clear();
    },
    get hasSharedWork(): boolean {
      return [...requested.values()].some((region) => !region.composed);
    },
    prepare(identity: string, request: Request, current: FeatureSceneSdfSource) {
      const descriptor = request.descriptor;
      const normalized = normalizeGlobalSdfGrid({
        ...descriptor,
        coverageDistance: descriptor.maxDistance,
      });
      if (!normalized.ok || normalized.value.dimensions.some((v) => v < 2))
        throw sdfError('invalid-range');
      const key = JSON.stringify([identity, request.name]);
      const refs = sourceKey(current);
      const rangeKey = JSON.stringify([
        normalized.value.origin,
        normalized.value.dimensions,
        normalized.value.spacing,
        normalized.value.maxDistance,
        descriptor.maxInstances,
        descriptor.maxFieldBytes,
      ]);
      const candidate = candidates.get(rangeKey);
      let region = candidate ?? regions.get(rangeKey);
      if (
        region !== undefined &&
        (region.device !== internals.device ||
          region.rangeKey !== rangeKey ||
          region.sourceKey[0] !== refs[0] ||
          region.sourceKey[1] !== refs[1] ||
          region.sourceKey[2] !== refs[2])
      ) {
        if (candidate !== undefined) throw sdfError('missing-source');
        region = undefined;
      }
      region ??= createRegion(request, refs, rangeKey);
      candidates.set(rangeKey, region);
      requested.set(key, region);
      return { buffer: region.buffer, size: region.size };
    },
    contribute<Frame extends RenderGraphFrame>(
      builder: RenderGraphBuilder<Frame>,
      state: RenderFeatureGraphBufferState,
    ) {
      for (const region of new Set(requested.values())) {
        const key = region.rangeKey;
        if (region.composed) continue;
        const accesses = Object.entries(region.input).map(([name, range]) => {
          const uniform = name === 'settings',
            output = name === 'voxels';
          const imported = importRenderFeatureGraphBuffer(
            builder,
            state,
            `scene-sdf.${key}.${name}`,
            {
              buffer: range.buffer,
              size: output ? region.size : range.size,
              physicalUsage: (uniform ? 64 : 128) | 12,
            },
          ).unwrap();
          return {
            resource: imported,
            usage: output
              ? ('storage-write' as const)
              : uniform
                ? ('uniform-read' as const)
                : ('storage-read' as const),
          };
        });
        builder
          .addComputePass(`scene-sdf.compose:${key}`, {
            accesses,
            encodeDirect: (pass, _graphframe, _graphresources) =>
              region.compose(pass, region.input, region.voxelCount).unwrap(),
          })
          .unwrap();
      }
    },
    abortFeature(identity: string) {
      failed.add(identity);
      for (const key of requested.keys()) {
        if (JSON.parse(key)[0] === identity) requested.delete(key);
      }
    },
    complete(submitted: boolean, completion?: Promise<unknown>) {
      const adopted = new Set(requested.values());
      if (submitted) {
        for (const [key, region] of regions) {
          if (adopted.has(region) || [...region.consumers].some((identity) => failed.has(identity)))
            continue;
          release(region);
          regions.delete(key);
        }
        for (const region of adopted) {
          const previous = regions.get(region.rangeKey);
          if (previous !== undefined && previous !== region) release(previous);
          if (completion !== undefined) region.lifetime.track(completion);
          for (const identity of region.consumers) {
            if (!failed.has(identity)) region.consumers.delete(identity);
          }
          for (const [key, requestedRegion] of requested) {
            if (requestedRegion === region) region.consumers.add(JSON.parse(key)[0]);
          }
          region.composed = true;
          regions.set(region.rangeKey, region);
        }
      }
      for (const region of new Set(candidates.values())) {
        if (regions.get(region.rangeKey) !== region) release(region);
      }
      clearTransaction();
    },
    dispose() {
      collisions = undefined;
      for (const region of new Set([...candidates.values(), ...regions.values()])) release(region);
      regions.clear();
      clearTransaction();
    },
    detach(scope: RenderResourceScope) {
      if (collisions?.scope === scope) collisions = undefined;
      for (const map of [regions, candidates, requested])
        for (const [key, region] of map) {
          if (region.sourceKey[2] !== scope) continue;
          release(region);
          map.delete(key);
        }
    },
  };
}
