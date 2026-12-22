// Lazy dynamic 3-orb multi-light showcase for `native-sponza-kernel.mjs`.
// Exercises UE 5.9.0 Lumen HWRT features interactively inside Sponza:
// - P0-A1: Glowing orb spheres use `alphaMode: 'blend'` (transmissive RT mask) +
//          `ShadowParticipation { cast: false, receive: false }` so visible light bulbs never self-shadow.
// - P0-A2: Live per-light `indirectLightingIntensity` scaling.
// - P0-A3: Live `PointLightShadow` (512 cubemap, 3 <= MAX_POINT_SHADOW_CUBES=4) ON/OFF A/B.
// - P1-1:  Multi-light Surface Cache tile grid & Hit Lighting WorldLightGrid evaluation.
//
// Zero startup overhead: materials and entities are cooked lazily on first activation.

import { createSphereGeometry } from '@forgeax/engine-geometry';
import { AssetGuid, PackageId } from '@forgeax/engine-pack/guid';
import {
  Materials,
  MeshFilter,
  MeshRenderer,
  PointLight,
  PointLightShadow,
  ShadowParticipation,
} from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import { publishMaterials, shaderSourceDir } from './gi-dawn.mjs';

const ORB_PACKAGE_ID = '2b80a2ad-3fd5-4ab7-83c1-187bb4edc059';
const ORB_CYCLE_SECONDS = 12;

export const UE59_LIGHTING_MODES = [
  'surface-cache',
  'hit-lighting-for-reflections',
  'hit-lighting',
];
export const UE59_RENDER_PATHS = ['deferred', 'forward'];
export const UE59_ORB_MODES = ['off', 'moving', 'paused'];
export const UE59_INDIRECT_STEPS = [1.0, 2.0, 0.0, 0.5];
export const UE59_SC_BUDGET_STEPS = [300, 16];
export const UE59_SC_ATLAS_SIZES = [1024, 2048, 4096];

export function initialLightingMode(value = 'surface-cache') {
  if (UE59_LIGHTING_MODES.includes(value)) return value;
  throw new TypeError(`--lighting-mode must be one of: ${UE59_LIGHTING_MODES.join(', ')}`);
}

export function initialRenderPath(value = 'deferred') {
  if (UE59_RENDER_PATHS.includes(value)) return value;
  throw new TypeError(`--render-path must be one of: ${UE59_RENDER_PATHS.join(', ')}`);
}

export function initialOrbMode(value = 'off') {
  if (UE59_ORB_MODES.includes(value)) return value;
  throw new TypeError(`--orbs must be one of: ${UE59_ORB_MODES.join(', ')}`);
}

export function initialScAtlasSize(value = '4096') {
  const num = Number(value) | 0;
  if (UE59_SC_ATLAS_SIZES.includes(num)) return num;
  throw new TypeError(`--sc-atlas must be one of: ${UE59_SC_ATLAS_SIZES.join(', ')}`);
}

export function initialScMaxCaptures(value = '300') {
  const num = Number(value) | 0;
  if (Number.isFinite(num) && num >= 1 && num <= 2048) return num;
  throw new TypeError('--sc-captures must be an integer between 1 and 2048');
}

export function initialFarField(value = 'on') {
  if (value === 'on') return true;
  if (value === 'off') return false;
  throw new TypeError('--far-field must be on or off');
}

export function initialIndirectIntensity(value = '1.0') {
  const num = Number(value);
  if (Number.isFinite(num) && num >= 0 && num <= 10) return num;
  throw new TypeError('--indirect-intensity must be a finite number between 0 and 10');
}

export function cycleListValue(list, current) {
  const idx = list.findIndex((item) =>
    typeof item === 'number' && typeof current === 'number'
      ? Math.abs(item - current) < 0.01
      : item === current,
  );
  return list[(idx + 1) % list.length];
}

export function ue59CommandForKey(code) {
  return (
    {
      KeyH: 'cycle-lighting-mode',
      KeyG: 'toggle-render-path',
      KeyO: 'cycle-orbs',
      KeyX: 'toggle-light-shadows',
      KeyI: 'cycle-indirect-intensity',
      KeyB: 'toggle-sc-budget',
      KeyK: 'toggle-far-field',
    }[code] ?? undefined
  );
}

export const SPONZA_ORB_SPECS = [
  {
    name: 'sponza_orb_amber',
    color: [1.0, 0.42, 0.08],
    intensity: 16,
    range: 13.0,
    posAt: (a) => [-4.2 + 2.6 * Math.sin(a), 2.1 + 0.55 * Math.sin(a * 2), -2.2 * Math.cos(a)],
  },
  {
    name: 'sponza_orb_cyan',
    color: [0.12, 0.78, 1.0],
    intensity: 16,
    range: 13.0,
    posAt: (a) => [0.6 + 2.4 * Math.cos(a), 2.35 + 0.55 * Math.cos(a * 2), 2.2 * Math.sin(a)],
  },
  {
    name: 'sponza_orb_magenta',
    color: [1.0, 0.22, 0.75],
    intensity: 14,
    range: 12.0,
    posAt: (a) => [-1.6 + 2.8 * Math.sin(a + 2.1), 3.45 + 0.65 * Math.sin(a), 1.7 * Math.cos(a + 1.0)],
  },
];

async function cookOrbMaterialsOnly() {
  const { createMaterialPackCooker } = await import('@forgeax/engine-shader-compiler');
  const { normaliseForPack } = await import('@forgeax/engine-import');
  const { validateCookedMaterialRecord } = await import('@forgeax/engine-pack');
  const { createMaterialLoader } = await import('@forgeax/engine-assets-runtime');
  const cooker = createMaterialPackCooker([shaderSourceDir]);
  const pkgId = PackageId.parse(ORB_PACKAGE_ID).value;
  const cooked = new Map();
  for (const spec of SPONZA_ORB_SPECS) {
    const source = Materials.standard({
      baseColor: [...spec.color, 0.99],
      roughness: 0.2,
      metallic: 0.0,
      emissive: [...spec.color],
      emissiveIntensity: 18.0,
      alphaMode: 'blend',
    });
    const guid = AssetGuid.format(AssetGuid.derive(pkgId, spec.name));
    const draft = await cooker.cook({ guid, source });
    const row = {
      guid,
      kind: 'material',
      payload: draft.payload,
      artifacts: draft.artifacts,
      refs: draft.refs.map((refGuid) => ({ guid: refGuid })),
    };
    const record = validateCookedMaterialRecord(
      JSON.parse(JSON.stringify(normaliseForPack(draft.payload.cooked))),
    ).unwrap();
    const ready = await createMaterialLoader({
      loadPublication: async () => ({ guid, record, artifacts: draft.artifacts }),
    }).load({ guid, specializationKey: record.specializationKey ?? '' });
    if (ready.status !== 'Ready') {
      throw new Error(`orb material ${spec.name} failed to cook: ${JSON.stringify(ready)}`);
    }
    cooked.set(spec.name, { source, ready, row });
  }
  return cooked;
}

function spawnOrbLightEntity(world, spec, pos, active, castShadow, indirectIntensity) {
  const comps = [
    { component: Transform, data: { pos: [...pos], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
    {
      component: PointLight,
      data: {
        color: [...spec.color],
        intensity: active ? spec.intensity : 0,
        range: spec.range,
        indirectLightingIntensity: indirectIntensity,
      },
    },
  ];
  if (castShadow) {
    comps.push({ component: PointLightShadow, data: { mapSize: 512, farPlane: spec.range } });
  }
  return world.spawn(...comps).unwrap();
}

export function createSponzaOrbController(world, assets) {
  let initialized = false;
  let initPromise = null;
  let mode = 'off';
  let castShadow = true;
  let indirectIntensity = 1.0;
  let phase = 0;
  let entries = [];

  async function ensureInitialized() {
    if (initialized) return true;
    if (!initPromise) {
      initPromise = (async () => {
        const cooked = await cookOrbMaterialsOnly();
        const getMat = await publishMaterials(world, assets, cooked);
        const sphereMesh = assets.create(createSphereGeometry(0.18, 20, 14).unwrap()).unwrap();
        entries = SPONZA_ORB_SPECS.map((spec) => {
          const pos = spec.posAt(phase);
          const active = mode !== 'off';
          const lightEntity = spawnOrbLightEntity(world, spec, pos, active, castShadow, indirectIntensity);
          const orbEntity = world
            .spawn(
              {
                component: Transform,
                data: {
                  pos: [...pos],
                  quat: [0, 0, 0, 1],
                  scale: active ? [1, 1, 1] : [0, 0, 0],
                },
              },
              { component: MeshFilter, data: { assetHandle: sphereMesh } },
              { component: MeshRenderer, data: { materials: [getMat(spec.name)] } },
              { component: ShadowParticipation, data: { cast: false, receive: false } },
            )
            .unwrap();
          return { spec, lightEntity, orbEntity };
        });
        initialized = true;
      })();
    }
    await initPromise;
    return initialized;
  }

  function syncEntities() {
    if (!initialized) return;
    const active = mode !== 'off';
    const orbScale = active ? [1, 1, 1] : [0, 0, 0];
    for (const item of entries) {
      const pos = item.spec.posAt(phase);
      world.set(item.lightEntity, Transform, { pos, quat: [0, 0, 0, 1], scale: [1, 1, 1] }).unwrap();
      world
        .set(item.lightEntity, PointLight, {
          intensity: active ? item.spec.intensity : 0,
          indirectLightingIntensity: indirectIntensity,
        })
        .unwrap();
      world.set(item.orbEntity, Transform, { pos, quat: [0, 0, 0, 1], scale: orbScale }).unwrap();
    }
  }

  function rebuildLightEntitiesForShadowToggle() {
    if (!initialized) return;
    const active = mode !== 'off';
    for (const item of entries) {
      world.despawn(item.lightEntity).unwrap();
      const pos = item.spec.posAt(phase);
      item.lightEntity = spawnOrbLightEntity(world, item.spec, pos, active, castShadow, indirectIntensity);
    }
  }

  return {
    async setMode(nextMode) {
      mode = nextMode;
      if (nextMode !== 'off') await ensureInitialized();
      syncEntities();
    },
    setCastShadow(nextShadow) {
      if (castShadow === nextShadow) return;
      castShadow = nextShadow;
      rebuildLightEntitiesForShadowToggle();
    },
    setIndirectIntensity(nextIndirect) {
      indirectIntensity = nextIndirect;
      syncEntities();
    },
    advance(deltaSeconds) {
      if (!initialized || mode !== 'moving') return;
      phase = (phase + (Math.PI * 2 * deltaSeconds) / ORB_CYCLE_SECONDS) % (Math.PI * 2);
      syncEntities();
    },
    get initialized() {
      return initialized;
    },
  };
}
