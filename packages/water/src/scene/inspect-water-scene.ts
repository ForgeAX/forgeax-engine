// Pure-JSON on-demand snapshot of live Water ECS resources and diagnostics.
import { type Component, type Resource, Time, type World } from '@forgeax/engine-ecs';
import { PhysicsWorldResource } from '@forgeax/engine-physics';
import {
  GlobalTransform,
  Transform,
  WaterExclusionVolume,
  WaterPontoonSet,
} from '@forgeax/engine-scene';
import {
  WATER_BUOYANCY_RESOURCE,
  WATER_SYSTEM_RESOURCE,
  WATER_VISUAL_CONTACTS_RESOURCE,
  type WaterBuoyancyState,
  type WaterSystem,
  type WaterVisualContactState,
} from '../index.js';
import type { WaterSystemViewInspection } from '../system.js';
import { prepareWaterBodyWaves } from '../waves.js';
import { WATER_SCENE_STATUS_RESOURCE, type WaterSceneStatus } from './water-scene-plugin.js';

export interface WaterSceneInspectOptions {
  readonly viewId?: string;
}

export type WaterSceneIssue = {
  readonly code: string;
  readonly severity: 'error' | 'warning';
  readonly subjectId: string | null;
  readonly message: string;
};

export type WaterSceneInspection = {
  readonly admitted: boolean;
  readonly zones: readonly {
    readonly zoneId: string;
    readonly extentM: readonly [number, number];
    readonly renderTargetResolution: readonly [number, number];
    readonly bodyCount: number;
  }[];
  readonly bodies: readonly {
    readonly bodyId: string;
    readonly zoneId: string | null;
    readonly bodyType: 'river' | 'lake' | 'ocean' | 'custom';
    readonly overlapPriority: number;
    readonly waveCount: number;
    readonly hasMaterialSlots: boolean;
  }[];
  readonly exclusionVolumes: { readonly totalCount: number; readonly activeCount: number };
  readonly view: WaterSystemViewInspection;
  readonly simulation: {
    readonly fluidEnabled: boolean;
    readonly activeRippleSourceCount: number;
    readonly buoyantBodyCount: number;
    readonly sleepingBuoyantBodyCount: number;
  };
  readonly issues: readonly WaterSceneIssue[];
};

const EMPTY_INSPECTION: WaterSceneInspection = {
  admitted: false,
  zones: [],
  bodies: [],
  exclusionVolumes: { totalCount: 0, activeCount: 0 },
  view: {
    activeZoneId: null,
    cameraSubmerged: false,
    cameraExcluded: false,
    visibleTileCount: 0,
    lodCount: 0,
  },
  simulation: {
    fluidEnabled: false,
    activeRippleSourceCount: 0,
    buoyantBodyCount: 0,
    sleepingBuoyantBodyCount: 0,
  },
  issues: [],
};

const STATUS_RULES = [
  ['duplicateZoneAssetGuids', 'duplicate-zone-guid', 'error', 'Duplicate WaterZone asset GUID'],
  ['invalidZoneTransforms', 'invalid-zone-transform', 'error', 'Non-finite WaterZone transform'],
  ['invalidBodyTransforms', 'invalid-body-transform', 'error', 'Non-finite WaterBody transform'],
  [
    'invalidExclusionTransforms',
    'invalid-exclusion-transform',
    'error',
    'Invalid WaterExclusionVolume transform',
  ],
  [
    'invalidExclusionBodyEntities',
    'invalid-exclusion-target',
    'warning',
    'WaterExclusionVolume references missing WaterBody',
  ],
  [
    'unsupportedCustomParticipation',
    'unsupported-custom-water-info',
    'warning',
    'Custom WaterBody missing WaterInfo mesh',
  ],
] as const;

const getRes = <T>(w: World, token: Resource<T>): T | undefined =>
  w.hasResource(token) ? w.getResource(token) : undefined;
const toFinite = (v: number): number => (Number.isFinite(v) ? v : 0);
const issue = (
  code: string,
  severity: 'error' | 'warning',
  subjectId: string | null,
  message: string,
): WaterSceneIssue => ({ code, severity, subjectId, message });

function collectStatusIssues(s?: WaterSceneStatus): WaterSceneIssue[] {
  if (!s) return [];
  const fluidId = (id: unknown) => (typeof id === 'string' ? id : null);
  return [
    ...STATUS_RULES.flatMap(([k, code, sev, msg]) => s[k].map((id) => issue(code, sev, id, msg))),
    ...s.waterGeometryRecookRequired.map((r) => issue(r.code, 'error', r.bodyGuid, r.hint)),
    ...s.waterGeometryMeshFailures.map((m) => issue(m.code, 'error', m.guid, m.hint)),
    ...s.waterDependencyFailures.map((d) => issue(d.code, 'error', d.guid, d.hint)),
    ...s.waterCollisionFailures.map((c) =>
      issue(c.code ?? `water-collision-${c.stage}`, 'error', c.bodyGuid, c.reason),
    ),
    ...(s.waterFluidFailures ?? []).map((f) =>
      issue(f.code, 'error', fluidId(f.detail.instanceId), f.hint),
    ),
  ];
}

function collectPontoonCollisionIssues(
  world: World,
  water: WaterSystem,
  out: WaterSceneIssue[],
): void {
  const pontoonQuery = world.query({ read: [WaterPontoonSet] });
  if (!pontoonQuery.ok) return;
  let activePontoonEntities = 0;
  for (const span of pontoonQuery.value.spans().unwrap()) {
    const enabled = span.get(WaterPontoonSet).enabled;
    for (let i = 0; i < span.length; i++) {
      if (enabled[i] !== 0) activePontoonEntities++;
    }
  }
  const snapshots = water.snapshots();
  if (
    activePontoonEntities > 0 &&
    snapshots.length > 0 &&
    snapshots.every((b) => !b.asset.collision.enabled)
  ) {
    out.push(
      issue(
        'water-collision-disabled',
        'warning',
        snapshots[0]?.guid ?? 'water',
        'WaterPontoonSet active but all WaterBody assets have collision.enabled === false',
      ),
    );
  }
}

function collectWaterIssues(
  world: World,
  water: WaterSystem,
  buoyancy?: WaterBuoyancyState,
  contacts?: WaterVisualContactState,
): WaterSceneIssue[] {
  const out = collectStatusIssues(getRes(world, WATER_SCENE_STATUS_RESOURCE));
  for (const b of water.snapshots()) {
    const expectsZone = Boolean(
      b.asset.zoneGuid || b.asset.flags.affectsWaterMesh || b.asset.flags.affectsWaterInfo,
    );
    if (b.binding.kind === 'zone-unbound' && expectsZone) {
      out.push(
        issue(
          'zone-unbound',
          b.binding.requestedGuid ? 'error' : 'warning',
          b.guid,
          'WaterBody unbound from WaterZone',
        ),
      );
    }
    for (const d of b.dependencies) {
      if (d.status === 'invalid-kind')
        out.push(issue('dependency-invalid-kind', 'error', b.guid, `Expected ${d.kind}`));
      else if (d.status === 'failed')
        out.push(issue(d.failure.code, 'error', b.guid, d.failure.hint));
    }
  }
  for (const s of buoyancy?.steps ?? []) {
    if (!s.result.ok) {
      const { code, hint } = s.result.error;
      out.push(
        issue(
          code,
          code === 'buoyancy-candidate-rejected' ? 'warning' : 'error',
          `scene-entity:${s.entity}`,
          hint,
        ),
      );
    }
  }
  for (const f of contacts?.failures ?? [])
    out.push(issue(f.code, 'warning', `scene-entity:${f.entity}`, f.code));
  collectPontoonCollisionIssues(world, water, out);
  return out;
}

function countBuoyantBodies(world: World, buoyancy?: WaterBuoyancyState) {
  const physics = getRes(world, PhysicsWorldResource);
  let buoyantBodyCount = 0;
  let sleepingBuoyantBodyCount = 0;
  const q = world.query({ read: [WaterPontoonSet] });
  if (!q.ok) return { buoyantBodyCount, sleepingBuoyantBodyCount };
  for (const span of q.value.spans().unwrap()) {
    const enabled = span.get(WaterPontoonSet).enabled;
    for (let i = 0; i < span.length; i++) {
      const entity = span.entities[i];
      if (enabled[i] === 0 || entity === undefined) continue;
      buoyantBodyCount++;
      const motion = physics?.getBodyMotion?.(entity);
      const step = buoyancy?.steps.find((r) => r.entity === entity)?.result;
      if ((motion?.ok && motion.value.sleeping) || (step?.ok && step.value.sleeping))
        sleepingBuoyantBodyCount++;
    }
  }
  return { buoyantBodyCount, sleepingBuoyantBodyCount };
}

function readCameraObserver(world: World): readonly [number, number, number] | undefined {
  const camera = world.components.resolve('Camera');
  if (!camera) return undefined;
  for (const [comp, offset, pick] of [
    [GlobalTransform, 12, (c: { world: ArrayLike<number> }) => c.world],
    [Transform, 0, (c: { pos: ArrayLike<number> }) => c.pos],
  ] as const) {
    const q = world.query({ read: [camera, comp as Component] });
    if (!q.ok) continue;
    for (const span of q.value.spans().unwrap()) {
      if (span.length === 0) continue;
      const v = pick(span.get(comp as never) as never);
      const [x, y, z] = [Number(v[offset]), Number(v[offset + 1]), Number(v[offset + 2])];
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) return [x, y, z];
    }
  }
  return undefined;
}

export function inspectWaterScene(
  world: World,
  options?: WaterSceneInspectOptions,
): WaterSceneInspection {
  const water = getRes(world, WATER_SYSTEM_RESOURCE);
  if (!water) return structuredClone(EMPTY_INSPECTION);

  const activeExclusions = new Set<number>();
  const bodies = water.snapshots().map((b) => {
    for (const v of b.exclusionVolumes) activeExclusions.add(v.entity);
    const waves = prepareWaterBodyWaves(b).cooked;
    return {
      bodyId: b.guid,
      zoneId: b.binding.kind === 'bound' ? b.binding.zoneGuid : null,
      bodyType: b.asset.type,
      overlapPriority: toFinite(b.asset.overlapPriority),
      waveCount: waves?.ok ? waves.value.waves.length : 0,
      hasMaterialSlots: Boolean(b.asset.surfaceMaterialGuid),
    };
  });
  const zones = water.zoneSnapshots().map(({ guid, generation, asset }) => ({
    zoneId: guid,
    extentM: [toFinite(asset.extentM.spanXM), toFinite(asset.extentM.spanZM)] as const,
    renderTargetResolution: [
      toFinite(asset.waterInfo.resolution.widthPx),
      toFinite(asset.waterInfo.resolution.heightPx),
    ] as const,
    bodyCount: water.snapshots({ guid, generation }).length,
  }));

  const buoyancy = getRes(world, WATER_BUOYANCY_RESOURCE);
  const contacts = getRes(world, WATER_VISUAL_CONTACTS_RESOURCE);
  const fluid = Object.values(water.fluid.inspect());
  const impulses = fluid.reduce((n, e) => n + (e.kind === 'disabled' ? 0 : e.queuedImpulses), 0);
  const wakes = (buoyancy?.splashWakeEvents ?? []).filter(
    (e) => e.contact.kind === 'water-plane-intersection',
  ).length;
  let ecsExcl = 0;
  const exQ = world.query({ read: [WaterExclusionVolume] });
  if (exQ.ok) for (const s of exQ.value.spans().unwrap()) ecsExcl += s.length;

  const rec = water.inspectView(options?.viewId);
  const obs =
    rec.activeZoneId === null && rec.visibleTileCount === 0 && options?.viewId === undefined
      ? readCameraObserver(world)
      : undefined;

  return {
    admitted: true,
    zones,
    bodies,
    exclusionVolumes: {
      totalCount: Math.max(ecsExcl, activeExclusions.size),
      activeCount: activeExclusions.size,
    },
    view: obs ? water.inspectViewAt(obs, toFinite(getRes(world, Time)?.elapsed ?? 0)) : rec,
    simulation: {
      fluidEnabled: fluid.some((e) => e.kind !== 'disabled'),
      activeRippleSourceCount: impulses + (contacts?.contacts.length ?? 0) + wakes,
      ...countBuoyantBodies(world, buoyancy),
    },
    issues: collectWaterIssues(world, water, buoyancy, contacts),
  };
}
