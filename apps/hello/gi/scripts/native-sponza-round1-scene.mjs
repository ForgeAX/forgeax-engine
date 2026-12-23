// Pure zero-Node Round-1 showcase scene controller shared by Node dev mode and pure-V8 native builds.
import { createBoxGeometry, createSphereGeometry } from '@forgeax/engine-geometry';
import {
  LightFunction,
  Materials,
  MeshFilter,
  MeshRenderer,
  ShadowParticipation,
  SpotLight,
  VolumetricFog,
  VolumetricFogSamplingValue,
} from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import { IES_PROFILE_HEIGHT, IES_PROFILE_WIDTH } from '@forgeax/engine-types';

export const ROUND1_PACKAGE_ID = '5d448f32-7c9a-41b2-9c30-8f2b14a7e511';

export const ROUND1_SWITCH_KEYS = ['water', 'glass', 'clearcoat', 'fog', 'iesLight'];

export function initialOnOff(flagName, value = 'off') {
  if (value === 'on') return true;
  if (value === 'off') return false;
  throw new TypeError(`--${flagName} must be on or off`);
}

export function round1CommandForKey(code) {
  return (
    {
      Digit4: 'toggle-r1-all',
      Digit5: 'toggle-r1-water',
      Digit6: 'toggle-r1-glass',
      Digit7: 'toggle-r1-clearcoat',
      Digit8: 'toggle-r1-fog',
      Digit9: 'toggle-r1-ies-light',
    }[code] ?? undefined
  );
}

function f32ToF16(val) {
  const f32 = new Float32Array(1);
  const u32 = new Uint32Array(f32.buffer);
  f32[0] = val;
  const x = u32[0] ?? 0;
  const sign = (x >>> 16) & 0x8000;
  const exp = ((x >>> 23) & 0xff) - 127 + 15;
  const mant = (x >>> 13) & 0x03ff;
  if (exp <= 0) return sign;
  if (exp >= 31) return sign | 0x7c00;
  return sign | (exp << 10) | mant;
}

/** Synthesizes a 256x128 float16 architectural sconce IES profile with scalloped azimuth ribs. */
export function buildProceduralIesProfileAsset() {
  const samples = new Uint16Array(IES_PROFILE_WIDTH * IES_PROFILE_HEIGHT);
  for (let v = 0; v < IES_PROFILE_HEIGHT; v++) {
    const theta = (v / (IES_PROFILE_HEIGHT - 1)) * Math.PI;
    const core = Math.exp(-((theta / 0.62) ** 2.2));
    const ring = 0.55 * Math.exp(-(((theta - 0.52) / 0.14) ** 2.0));
    for (let u = 0; u < IES_PROFILE_WIDTH; u++) {
      const phi = (u / IES_PROFILE_WIDTH) * Math.PI * 2;
      const ribs = 0.35 + 0.65 * (0.5 + 0.5 * Math.cos(phi * 6.0)) ** 1.6;
      const val = Math.max(0.02, Math.min(1.0, (core * 0.65 + ring) * ribs));
      samples[v * IES_PROFILE_WIDTH + u] = f32ToF16(val);
    }
  }
  return {
    kind: 'ies-profile',
    data: new Uint8Array(samples.buffer),
  };
}

function yawQuat(rad) {
  return [0, Math.sin(rad * 0.5), 0, Math.cos(rad * 0.5)];
}

export function buildRound1WaterPropMaterialSpecs() {
  return {
    r1_pool_travertine: Materials.standard({
      baseColor: [0.28, 0.24, 0.19, 1.0],
      roughness: 0.78,
      metallic: 0.0,
    }),
    r1_pool_slate: Materials.standard({
      baseColor: [0.11, 0.125, 0.14, 1.0],
      roughness: 0.72,
      metallic: 0.0,
    }),
    r1_pool_terracotta: Materials.standard({
      baseColor: [0.44, 0.21, 0.14, 1.0],
      roughness: 0.64,
      metallic: 0.0,
    }),
    r1_pool_bronze: Materials.standard({
      baseColor: [0.34, 0.27, 0.16, 1.0],
      roughness: 0.36,
      metallic: 0.85,
    }),
  };
}

export function buildRound1GlassMaterialSpecs() {
  return {
    r1_glass_pane: Materials.standard({
      baseColor: [0.04, 0.058, 0.068, 0.26],
      roughness: 0.018,
      metallic: 0.0,
      ior: 1.56,
      renderState: { blend: 'alpha', depthWriteEnabled: false },
      queue: 3000,
    }),
    r1_glass_frame: Materials.standard({
      baseColor: [0.18, 0.145, 0.095, 1.0],
      roughness: 0.3,
      metallic: 0.86,
    }),
  };
}

export function buildRound1ClearcoatMaterialSpecs() {
  return {
    r1_cc_crimson: Materials.surface({
      shadingModel: 'clear-coat',
      baseColor: [0.065, 0.006, 0.008, 1.0],
      roughness: 0.34,
      metallic: 0.72,
      clearcoat: 1.0,
      clearcoatRoughness: 0.025,
    }),
    r1_cc_sapphire: Materials.surface({
      shadingModel: 'clear-coat',
      baseColor: [0.014, 0.036, 0.14, 1.0],
      roughness: 0.34,
      metallic: 0.72,
      clearcoat: 1.0,
      clearcoatRoughness: 0.025,
    }),
    r1_cc_plinth: Materials.standard({
      baseColor: [0.22, 0.19, 0.155, 1.0],
      roughness: 0.86,
      metallic: 0.0,
    }),
  };
}

export function createSponzaRound1SceneController(world, assets, loader) {
  const active = { water: false, glass: false, clearcoat: false, fog: false, iesLight: false };
  const spawned = { water: [], glass: [], clearcoat: [], fog: [], iesLight: [] };
  let waterHandlesPromise = null;
  let waterPropsPromise = null;
  let glassResourcesPromise = null;
  let clearcoatResourcesPromise = null;
  let iesResourcesPromise = null;

  function despawnList(key) {
    for (const e of spawned[key]) world.despawn(e);
    spawned[key] = [];
  }

  async function prepareWaterProps() {
    const getMat = await loader.loadWaterPropMaterials(world, assets);
    return {
      basinFloorMesh: assets.create(createBoxGeometry(30.0, 0.04, 15.0).unwrap()).unwrap(),
      tileMesh: assets.create(createBoxGeometry(0.96, 0.06, 0.96).unwrap()).unwrap(),
      step1Mesh: assets.create(createBoxGeometry(0.62, 0.74, 3.2).unwrap()).unwrap(),
      step2Mesh: assets.create(createBoxGeometry(0.62, 0.5, 3.2).unwrap()).unwrap(),
      step3Mesh: assets.create(createBoxGeometry(0.62, 0.3, 3.2).unwrap()).unwrap(),
      step4Mesh: assets.create(createBoxGeometry(0.62, 0.14, 3.2).unwrap()).unwrap(),
      pedBaseMesh: assets.create(createBoxGeometry(0.66, 0.24, 0.66).unwrap()).unwrap(),
      pedShaftMesh: assets.create(createBoxGeometry(0.4, 0.96, 0.4).unwrap()).unwrap(),
      pedCapMesh: assets.create(createBoxGeometry(0.52, 0.08, 0.52).unwrap()).unwrap(),
      daisOuterMesh: assets.create(createBoxGeometry(1.5, 0.18, 1.5).unwrap()).unwrap(),
      daisInnerMesh: assets.create(createBoxGeometry(0.92, 0.14, 0.92).unwrap()).unwrap(),
      centerOrbMesh: assets.create(createSphereGeometry(0.28, 36, 24).unwrap()).unwrap(),
      subOrbMesh: assets.create(createSphereGeometry(0.2, 32, 20).unwrap()).unwrap(),
      travertineMat: getMat('r1_pool_travertine'),
      slateMat: getMat('r1_pool_slate'),
      terracottaMat: getMat('r1_pool_terracotta'),
      bronzeMat: getMat('r1_pool_bronze'),
    };
  }

  function spawnProp(pos, mesh, mat, castShadow = true, terrainProvider = undefined) {
    const components = [
      { component: Transform, data: { pos, quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
      { component: MeshFilter, data: { assetHandle: mesh } },
      { component: MeshRenderer, data: { materials: [mat] } },
      { component: ShadowParticipation, data: { cast: castShadow, receive: true } },
    ];
    if (terrainProvider) components.push({ component: terrainProvider, data: {} });
    spawned.water.push(world.spawn(...components).unwrap());
  }

  async function setWater(on) {
    active.water = on;
    despawnList('water');
    if (!on) return;
    waterHandlesPromise ??= loader.loadCourtyardWaterHandles(assets);
    waterPropsPromise ??= prepareWaterProps();
    const [
      { zoneHandle, bodyHandle, WaterBodyInstance, WaterTerrainProvider, WaterZoneInstance },
      props,
    ] = await Promise.all([waterHandlesPromise, waterPropsPromise]);
    if (!active.water) return;
    spawnProp([0, -0.025, 0], props.basinFloorMesh, props.slateMat, false, WaterTerrainProvider);
    spawned.water.push(
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
          { component: WaterZoneInstance, data: { zone: zoneHandle } },
        )
        .unwrap(),
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
          { component: WaterBodyInstance, data: { body: bodyHandle } },
        )
        .unwrap(),
    );
    const zCenter = -0.38;
    for (let ix = 0; ix < 9; ix++) {
      const x = -3.8 + ix * 1.05;
      for (let iz = -1; iz <= 1; iz++) {
        const z = zCenter + iz * 1.05;
        const mat = (ix + iz + 4) % 2 === 0 ? props.travertineMat : props.slateMat;
        spawnProp([x, 0.03, z], props.tileMesh, mat, false, WaterTerrainProvider);
      }
    }
    spawnProp([-6.45, 0.37, zCenter], props.step1Mesh, props.travertineMat, true, WaterTerrainProvider);
    spawnProp([-5.83, 0.25, zCenter], props.step2Mesh, props.travertineMat, true, WaterTerrainProvider);
    spawnProp([-5.21, 0.15, zCenter], props.step3Mesh, props.travertineMat, true, WaterTerrainProvider);
    spawnProp([-4.59, 0.07, zCenter], props.step4Mesh, props.travertineMat, false, WaterTerrainProvider);
    for (const [px, pz] of [
      [-2.2, zCenter - 1.48],
      [-2.2, zCenter + 1.48],
      [2.5, zCenter - 1.48],
      [2.5, zCenter + 1.48],
    ]) {
      spawnProp([px, 0.12, pz], props.pedBaseMesh, props.slateMat, true);
      spawnProp([px, 0.48, pz], props.pedShaftMesh, props.travertineMat, true);
      spawnProp([px, 1.0, pz], props.pedCapMesh, props.travertineMat, true);
    }
    spawnProp([0.15, 0.09, zCenter], props.daisOuterMesh, props.slateMat, true);
    spawnProp([0.15, 0.25, zCenter], props.daisInnerMesh, props.travertineMat, true);
    spawnProp([0.15, 0.5, zCenter], props.centerOrbMesh, props.terracottaMat, true);
    spawnProp([-1.05, 0.24, zCenter - 0.52], props.subOrbMesh, props.travertineMat, true);
    spawnProp([1.35, 0.24, zCenter + 0.52], props.subOrbMesh, props.bronzeMat, true);
  }

  async function setGlass(on) {
    active.glass = on;
    despawnList('glass');
    if (!on) return;
    glassResourcesPromise ??= (async () => {
      const getMat = await loader.loadGlassMaterials(world, assets);
      return {
        paneMesh: assets.create(createBoxGeometry(2.1, 2.02, 0.022).unwrap()).unwrap(),
        capMesh: assets.create(createBoxGeometry(2.14, 0.032, 0.044).unwrap()).unwrap(),
        baseShoeMesh: assets.create(createBoxGeometry(2.14, 0.07, 0.06).unwrap()).unwrap(),
        paneMat: getMat('r1_glass_pane'),
        frameMat: getMat('r1_glass_frame'),
      };
    })();
    const res = await glassResourcesPromise;
    if (!active.glass) return;
    const zCenter = -0.38;
    for (const sp of [
      { x: -3.45, z: zCenter - 1.24, yaw: 0.16 },
      { x: -3.45, z: zCenter + 1.24, yaw: -0.16 },
    ]) {
      const quat = yawQuat(sp.yaw);
      spawned.glass.push(
        world
          .spawn(
            { component: Transform, data: { pos: [sp.x, 0.035, sp.z], quat, scale: [1, 1, 1] } },
            { component: MeshFilter, data: { assetHandle: res.baseShoeMesh } },
            { component: MeshRenderer, data: { materials: [res.frameMat] } },
          )
          .unwrap(),
        world
          .spawn(
            { component: Transform, data: { pos: [sp.x, 2.095, sp.z], quat, scale: [1, 1, 1] } },
            { component: MeshFilter, data: { assetHandle: res.capMesh } },
            { component: MeshRenderer, data: { materials: [res.frameMat] } },
          )
          .unwrap(),
        world
          .spawn(
            { component: Transform, data: { pos: [sp.x, 1.07, sp.z], quat, scale: [1, 1, 1] } },
            { component: MeshFilter, data: { assetHandle: res.paneMesh } },
            { component: MeshRenderer, data: { materials: [res.paneMat] } },
            { component: ShadowParticipation, data: { cast: false, receive: true } },
          )
          .unwrap(),
      );
    }
  }

  async function setClearcoat(on) {
    active.clearcoat = on;
    despawnList('clearcoat');
    if (!on) return;
    clearcoatResourcesPromise ??= (async () => {
      const getMat = await loader.loadClearcoatMaterials(world, assets);
      return {
        sphereMesh: assets.create(createSphereGeometry(0.26, 36, 24).unwrap()).unwrap(),
        shaftMesh: assets.create(createBoxGeometry(0.32, 1.18, 0.32).unwrap()).unwrap(),
        capMesh: assets.create(createBoxGeometry(0.42, 0.06, 0.42).unwrap()).unwrap(),
        baseMesh: assets.create(createBoxGeometry(0.44, 0.08, 0.44).unwrap()).unwrap(),
        crimsonMat: getMat('r1_cc_crimson'),
        sapphireMat: getMat('r1_cc_sapphire'),
        plinthMat: getMat('r1_cc_plinth'),
      };
    })();
    const res = await clearcoatResourcesPromise;
    if (!active.clearcoat) return;
    const zCenter = -0.38;
    for (const p of [
      { x: -1.1, z: zCenter - 1.04, mat: res.crimsonMat },
      { x: -1.1, z: zCenter + 1.04, mat: res.sapphireMat },
    ]) {
      spawned.clearcoat.push(
        world
          .spawn(
            { component: Transform, data: { pos: [p.x, 0.04, p.z], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
            { component: MeshFilter, data: { assetHandle: res.baseMesh } },
            { component: MeshRenderer, data: { materials: [res.plinthMat] } },
          )
          .unwrap(),
        world
          .spawn(
            { component: Transform, data: { pos: [p.x, 0.67, p.z], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
            { component: MeshFilter, data: { assetHandle: res.shaftMesh } },
            { component: MeshRenderer, data: { materials: [res.plinthMat] } },
          )
          .unwrap(),
        world
          .spawn(
            { component: Transform, data: { pos: [p.x, 1.29, p.z], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
            { component: MeshFilter, data: { assetHandle: res.capMesh } },
            { component: MeshRenderer, data: { materials: [res.plinthMat] } },
          )
          .unwrap(),
        world
          .spawn(
            { component: Transform, data: { pos: [p.x, 1.58, p.z], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
            { component: MeshFilter, data: { assetHandle: res.sphereMesh } },
            { component: MeshRenderer, data: { materials: [p.mat] } },
          )
          .unwrap(),
      );
    }
  }

  async function setFog(on) {
    active.fog = on;
    despawnList('fog');
    if (!on) return;
    spawned.fog.push(
      world
        .spawn({
          component: VolumetricFog,
          data: {
            sampling: VolumetricFogSamplingValue.uniform,
            extinction: [0.0038, 0.004, 0.0044],
            albedo: [0.96, 0.9, 0.8],
            emission: [0, 0, 0],
            anisotropy: 0.7,
            maxDistance: 36,
            heightFalloff: 0.22,
            baseHeight: 0.9,
          },
        })
        .unwrap(),
    );
  }

  async function setIesLight(on) {
    active.iesLight = on;
    despawnList('iesLight');
    if (!on) return;
    iesResourcesPromise ??= (async () => {
      const iesHandle = assets.create(buildProceduralIesProfileAsset()).unwrap();
      const lfMatHandle = await loader.loadGoboLightFunction(world, assets);
      return { iesHandle, lfMatHandle };
    })();
    const res = await iesResourcesPromise;
    if (!active.iesLight) return;
    spawned.iesLight.push(
      world
        .spawn(
          { component: Transform, data: { pos: [-1.4, 5.5, -2.4], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
          {
            component: SpotLight,
            data: {
              color: [1.0, 0.8, 0.46],
              intensity: 72.0,
              range: 20.0,
              direction: [0.22, -0.82, 0.52],
              innerConeDeg: 14,
              outerConeDeg: 46,
              castShadow: false,
              indirectLightingIntensity: 1.8,
              iesProfile: res.iesHandle,
            },
          },
          {
            component: LightFunction,
            data: {
              material: res.lfMatHandle,
              scale: [1.0, 1.0, 1.0],
              fadeDistance: 30.0,
              disabledBrightness: 1.0,
            },
          },
        )
        .unwrap(),
    );
  }

  return {
    setWater,
    setGlass,
    setClearcoat,
    setFog,
    setIesLight,
    async setAll(on) {
      await setWater(on);
      await setGlass(on);
      await setClearcoat(on);
      await setFog(on);
      await setIesLight(on);
    },
    async syncState(next) {
      if (next.water !== active.water) await setWater(next.water);
      if (next.glass !== active.glass) await setGlass(next.glass);
      if (next.clearcoat !== active.clearcoat) await setClearcoat(next.clearcoat);
      if (next.fog !== active.fog) await setFog(next.fog);
      if (next.iesLight !== active.iesLight) await setIesLight(next.iesLight);
    },
    get active() {
      return { ...active };
    },
  };
}
