import {
  componentDefinition,
  type EntityHandle,
  type Query,
  type World,
} from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import {
  type CloudLayerError,
  CloudLayerInvalidParameterError,
  type CloudNoiseAtlas,
} from '@forgeax/engine-render-kernel';
import { err, ok, type Result, type TextureAsset } from '@forgeax/engine-types';
import { worldRenderResources } from '../resource-scope';
import {
  type ExtractedVolumeMaterial,
  extractVolumeMaterial,
  releaseVolumeMaterial,
} from './authoring/extract';
import {
  type CloudLayerSettings,
  type CloudRenderSettings,
  VolumetricCloudLayer,
  VolumetricCloudRendering,
} from './component';

export interface ExtractedCloudLayer extends CloudLayerSettings {
  readonly owner: EntityHandle;
  readonly rendering: CloudRenderSettings;
  readonly material: ExtractedVolumeMaterial;
  readonly blueNoiseAtlas: CloudNoiseAtlas | undefined;
}

const DEFAULT_RENDERING = componentDefinition(VolumetricCloudRendering)
  .defaults as CloudRenderSettings;

interface ActiveLayer {
  readonly query: Query;
  readonly activations: Map<EntityHandle, { added: number; order: number; visit: number }>;
  visit: number;
  noise?: { handle: number; atlas: CloudNoiseAtlas } | undefined;
}
const worlds = new WeakMap<World, ActiveLayer>();

// FScene::AddVolumetricCloud / RemoveVolumetricCloud maintain an active stack. Archetype
// storage can swap rows after unrelated edits, so use ECS creation/activation epochs.
function selectLayer(world: World, state: ActiveLayer): EntityHandle | undefined {
  const read = world[worldRead];
  const visit = ++state.visit;
  let selected: EntityHandle | undefined;
  let lastOrder = -1;
  state.query.forEach(({ entity }) => {
    if (!read.getFieldValue(entity, VolumetricCloudLayer, 'enabled')) return;
    const added = read.getAddedEpoch(entity, VolumetricCloudLayer);
    let slot = state.activations.get(entity);
    if (slot === undefined || slot.added !== added) {
      slot = {
        added,
        order: visit === 1 ? added : read.getChangedEpoch(entity, VolumetricCloudLayer),
        visit,
      };
      state.activations.set(entity, slot);
    }
    slot.visit = visit;
    if (slot.order > lastOrder) {
      selected = entity;
      lastOrder = slot.order;
    }
  });
  for (const [entity, slot] of state.activations) {
    if (slot.visit !== visit) state.activations.delete(entity);
  }
  return selected;
}

type Bounds<T> = Partial<Record<keyof T, readonly [number, number?]>>;
// ClampMin/ClampMax on VolumetricCloudComponent.h, in engine units. UI-only slider
// endpoints do not restrict a valid authored value (e.g. negative bottom altitude).
const LAYER_BOUNDS: Bounds<CloudLayerSettings> = {
  thicknessMeters: [100],
  entryLimitMeters: [1000],
  startDistanceMeters: [0],
  traceLimitMode: [0, 1],
  traceLimitMeters: [100],
  planetRadiusMeters: [100, 10000000],
  skyLightCloudBottomOcclusion: [0, 1],
  viewSampleCountScale: [0.05],
  reflectionViewSampleCountScale: [0.05],
  shadowViewSampleCountScale: [0.05],
  shadowReflectionViewSampleCountScale: [0.05],
  shadowDistanceMeters: [10],
  stopTransmittance: [0, 1],
  rayleighStartMeters: [0],
  rayleighFadeMeters: [0],
  mieStartMeters: [0],
  mieFadeMeters: [0],
};
const RENDER_BOUNDS: Bounds<CloudRenderSettings> = {
  mode: [0, 3],
  upsamplingMode: [0, 4],
  scale: [0.1, 1],
  timeSeconds: [-1],

  stepSizeOnZeroConservativeDensity: [1],
  shadowSpatialFiltering: [0, 4],
  localLightsShadowSampleCount: [0, 128],
  shadowTemporalNewFrameWeight: [0, 1],
  shadowTemporalLightRotationCutDegrees: [0, 180],
  emptySpaceSkippingVolumeDepthMeters: [0],
  minimumDistanceToEnableReprojectionMeters: [0],
  minimumDistanceToDisableDisocclusionMeters: [0],
};

function invalidSettings<T extends object>(value: T, bounds: Bounds<T>) {
  for (const field in value) {
    const v = value[field];
    if (typeof v !== 'number') continue;
    const limits = bounds[field];
    if (!Number.isFinite(v))
      return new CloudLayerInvalidParameterError(field, v, 'a finite number');
    if (limits && (v < limits[0] || v > (limits[1] ?? Infinity))) {
      return new CloudLayerInvalidParameterError(
        field,
        v,
        limits[1] === undefined ? `at least ${limits[0]}` : `in [${limits[0]}, ${limits[1]}]`,
      );
    }
  }
  return undefined;
}

function validateNoise(world: World, state: ActiveLayer, handle: CloudRenderSettings['blueNoise']) {
  if (!handle) {
    state.noise = undefined;
    return undefined;
  }
  const scope = worldRenderResources(world);
  const revision = scope.assetRevision(handle);
  if (state.noise?.handle === handle && state.noise.atlas.revision === revision) return undefined;
  const read = scope.resolveAsset<TextureAsset>(handle);
  const texture = read.ok ? read.value : undefined;
  if (
    revision !== undefined &&
    texture?.kind === 'texture' &&
    texture.format === 'r8unorm' &&
    texture.colorSpace === 'linear' &&
    texture.shape.viewDimension === '2d'
  ) {
    const { width, height } = texture.shape.extent;
    const slices = Math.floor(height / width);
    // BlueNoise.cpp:27-43 uses integer division, including atlases with a trailing row.
    if (width > 0 && (width & (width - 1)) === 0 && slices > 0 && (slices & (slices - 1)) === 0) {
      state.noise = {
        handle,
        atlas: {
          guid: scope.sourceForAsset(handle)?.guid,
          revision,
          size: [width, height],
          slices,
          mip: 0,
        },
      };
      return undefined;
    }
  }
  return new CloudLayerInvalidParameterError(
    'blueNoise',
    handle,
    'a loaded linear R8Unorm atlas with power-of-two width and square frame count',
  );
}

export function activeCloudOwner(world: World): EntityHandle | undefined {
  const read = world[worldRead];
  if (!read.getComponentEpoch(VolumetricCloudLayer)) return undefined;
  let state = worlds.get(world);
  if (!state) {
    const query = world.query({ with: [VolumetricCloudLayer] });
    if (!query.ok) return undefined;
    state = { query: query.value, activations: new Map(), visit: 0 };
    worlds.set(world, state);
  }
  return selectLayer(world, state);
}

export function extractStandardCloudLayer(
  world: World,
): Result<ExtractedCloudLayer | undefined, CloudLayerError> {
  const owner = activeCloudOwner(world);
  const state = worlds.get(world);
  if (owner === undefined || state === undefined) {
    if (state) {
      releaseVolumeMaterial(world);
      state.noise = undefined;
    }
    return ok(undefined);
  }
  const snapshot = world.get(owner, VolumetricCloudLayer);
  if (!snapshot.ok) return err(new CloudLayerInvalidParameterError('layer', owner, 'a live layer'));
  const { enabled: _enabled, material, materialInstance, ...layer } = snapshot.value;
  const policy = world.hasComponent(owner, VolumetricCloudRendering)
    ? world.get(owner, VolumetricCloudRendering)
    : undefined;
  if (policy && !policy.ok)
    return err(new CloudLayerInvalidParameterError('rendering', owner, 'valid settings'));
  const rendering = policy?.value ?? DEFAULT_RENDERING;
  const ramp = rendering.distanceToMaxSamplesMeters;
  if (ramp < 0 && ramp !== -1)
    return err(
      new CloudLayerInvalidParameterError(
        'distanceToMaxSamplesMeters',
        ramp,
        '-1 to inherit or a nonnegative distance in meters',
      ),
    );
  const issue =
    invalidSettings(layer, LAYER_BOUNDS) ??
    invalidSettings(rendering, RENDER_BOUNDS) ??
    validateNoise(world, state, rendering.blueNoise);
  if (issue) return err(issue);
  if (!layer.groundAlbedo.every((v) => v >= 0 && v <= 1)) {
    return err(
      new CloudLayerInvalidParameterError(
        'groundAlbedo',
        layer.groundAlbedo,
        'linear RGB in [0, 1]',
      ),
    );
  }
  const volume = extractVolumeMaterial(world, material, materialInstance || undefined);
  if (!volume.ok) return volume;
  return ok({
    ...layer,
    owner,
    rendering,
    material: volume.value,
    blueNoiseAtlas: state.noise?.atlas,
  });
}
