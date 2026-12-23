import { AssetGuid } from '@forgeax/engine/pack/guid';
import type { PhysicsSolverOutput } from '@forgeax/engine/physics';
import {
  type TerrainHeightAtlasPublication,
  TerrainHeightAtlasResidency,
  type TerrainSurface,
  type TerrainSurfaceIdentity,
  terrainHeight,
  terrainSubmittedSurfaceHeight,
  terrainSurfaceComparison,
} from '@forgeax/engine/terrain';
import type { MeshAsset, TerrainSource } from '@forgeax/engine/types';
import {
  queryWaterBodySnapshot,
  type WaterQueryBodySnapshot,
  WaterQueryFlags,
} from '@forgeax/engine/water';

export type WaterSurfaceTideEvaluator = (
  positionXZ: readonly [number, number],
  timeSeconds: number,
) => number;

/** Generated geometry retains its default material as an explicit Pack reference. */
export function geometryMeshReferences(mesh: MeshAsset): string[] {
  return [
    ...new Set(
      mesh.materialSlots.flatMap((slot) => {
        if (slot.defaultMaterial === undefined) return [];
        if (typeof slot.defaultMaterial === 'number')
          throw new Error('Generated geometry publication requires source material GUIDs');
        return [AssetGuid.format(slot.defaultMaterial).toLowerCase()];
      }),
    ),
  ];
}

export interface WaterTileCrossingSample {
  readonly cpuGroundHeightM: number;
  readonly cpuWaterHeightM: number;
  readonly cpuDepthM: number;
  readonly submittedGroundHeightM: number;
  readonly groundLodErrorM: number;
}

/**
 * Consumer pairing a cheap CPU-sampled water+terrain query (with custom game tide, zero GPU work)
 * and a view-qualified submitted terrain LOD surface across a moving tile seam.
 */
export function sampleWaterTileCrossing(options: {
  readonly terrain: TerrainSource;
  readonly submittedSurface: TerrainSurface;
  readonly submittedIdentity: TerrainSurfaceIdentity;
  readonly sectionOrigin?: readonly [number, number];
  readonly waterBody: WaterQueryBodySnapshot;
  readonly positionXZ: readonly [number, number];
  readonly timeSeconds: number;
  readonly tideOffsetM: WaterSurfaceTideEvaluator;
}) {
  const [x, z] = options.positionXZ;
  const cpuGroundHeightM = terrainHeight(options.terrain, x, z);
  const submitted = terrainSubmittedSurfaceHeight(
    options.submittedSurface,
    x,
    z,
    options.submittedIdentity,
    options.sectionOrigin,
  );
  if (cpuGroundHeightM === undefined || !submitted.ok) return submitted;
  const binding = (options.waterBody as { readonly binding?: { readonly kind?: string; readonly zoneGeneration?: number } }).binding;
  const water = queryWaterBodySnapshot(
    {
      ...options.waterBody,
      terrainResolver: () => ({
        heightM: cpuGroundHeightM,
        providerGuid: 'cpu-authored-terrain',
        providerVersion: options.submittedIdentity.sourceGeneration,
        zoneGeneration: binding?.kind === 'bound' ? (binding.zoneGeneration ?? 0) : 0,
        groundGeneration: options.submittedIdentity.sourceGeneration,
      }),
    },
    {
      positionM: [x, cpuGroundHeightM, z],
      timeSeconds: options.timeSeconds,
      flags: WaterQueryFlags.ComputeLocation | WaterQueryFlags.ComputeDepth,
      expectedBodyGeneration: options.waterBody.sceneGeneration,
    },
  );
  if (!water.ok) return water;
  const tideM = options.tideOffsetM([x, z], options.timeSeconds);
  const comparison = terrainSurfaceComparison(
    options.terrain,
    options.submittedSurface,
    x,
    z,
    options.sectionOrigin,
  );
  return {
    ok: true as const,
    value: Object.freeze<WaterTileCrossingSample>({
      cpuGroundHeightM,
      cpuWaterHeightM: (water.value.surfaceM?.[1] ?? 0) + tideM,
      cpuDepthM: Math.max(0, (water.value.depthM ?? 0) + tideM),
      submittedGroundHeightM: submitted.value,
      groundLodErrorM: comparison?.absErrorM ?? 0,
    }),
  };
}

interface GenerationQualifiedSampleTimeline {
  entity: number;
  entityGeneration: number;
  sourceGeneration: number;
  samples: PhysicsSolverOutput[];
}

/**
 * Coordinates tile residency and body-generation async output admission so a late sample from a
 * removed body can never push a newly allocated body reusing the same entity ID.
 */
export function createWaterTileConsumerState(maxResidentTiles = 4, maxConcurrentBytes = 4096) {
  const atlas = new TerrainHeightAtlasResidency(maxResidentTiles, maxConcurrentBytes);
  const timelines = new Map<number, GenerationQualifiedSampleTimeline>();
  const capacity = 64;
  return {
    atlas,
    publishTiles: (publication: TerrainHeightAtlasPublication) => atlas.publish(publication),
    completeFence: (fence: number) => atlas.completeFence(fence),
    allocateBody: (entity: number, entityGeneration: number, sourceGeneration: number) => {
      const timeline: GenerationQualifiedSampleTimeline = {
        entity,
        entityGeneration,
        sourceGeneration,
        samples: [],
      };
      timelines.set(entity, timeline);
      return timeline;
    },
    admitAsyncSample: (entity: number, output: PhysicsSolverOutput, sourceGeneration: number) => {
      const timeline = timelines.get(entity);
      if (
        !timeline ||
        output.entity !== timeline.entity ||
        output.entityGeneration !== timeline.entityGeneration ||
        sourceGeneration !== timeline.sourceGeneration
      ) {
        return 'stale-owner' as const;
      }
      if (!output.result.ok) return 'rejected-error' as const;
      timeline.samples.push(output);
      if (timeline.samples.length > capacity) {
        timeline.samples.shift();
      }
      return 'admitted' as const;
    },
    selectAsyncSample: (entity: number, resultsTimeSeconds: number) => {
      const timeline = timelines.get(entity);
      if (!timeline) return undefined;
      let current: PhysicsSolverOutput | undefined;
      for (const sample of timeline.samples) {
        if (sample.outputTimestampSeconds <= resultsTimeSeconds) {
          current = sample;
        }
      }
      return { current };
    },
  };
}
