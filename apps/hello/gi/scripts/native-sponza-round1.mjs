// Node dev-mode Round-1 cooker + build-time pre-cook exporter.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AssetGuid, PackageId } from '@forgeax/engine-pack/guid';
import { Materials } from '@forgeax/engine-render';
import {
  LIGHT_FUNCTION_ATLAS_FORMATS,
  LIGHT_FUNCTION_SCREEN_PASS_NAME,
  lightFunctionBakePassName,
} from '@forgeax/engine-types';
import { publishMaterials, shaderSourceDir } from './gi-dawn.mjs';
import {
  cookMaterialCached,
  cookValidatedMaterialCached,
} from './native-sponza-cook-cache.mjs';
import {
  buildRound1ClearcoatMaterialSpecs,
  buildRound1GlassMaterialSpecs,
  buildRound1WaterPropMaterialSpecs,
  createSponzaRound1SceneController,
  ROUND1_PACKAGE_ID,
} from './native-sponza-round1-scene.mjs';

export * from './native-sponza-round1-scene.mjs';

async function cookStandardMaterials(specs) {
  const pkgId = PackageId.parse(ROUND1_PACKAGE_ID).value;
  const cooked = new Map();
  for (const [name, source] of Object.entries(specs)) {
    const guid = AssetGuid.format(AssetGuid.derive(pkgId, name));
    const entry = await cookValidatedMaterialCached({ guid, source, label: name });
    cooked.set(name, entry);
  }
  return cooked;
}

export async function cookGoboLightFunctionPayload() {
  const { runtimeMaterialShaderId } = await import('@forgeax/engine-assets-runtime');
  const { buildMaterialSourceCatalog, cookLightFunctionMaterial } = await import(
    '@forgeax/engine-shader-compiler'
  );
  const lfV1 = readFileSync(resolve(shaderSourceDir, 'light-function_v1.wgsl'), 'utf8');
  const lfBake = readFileSync(resolve(shaderSourceDir, 'light-function-atlas-bake.wgsl'), 'utf8');
  const lfScreen = readFileSync(resolve(shaderSourceDir, 'light-function-screen.wgsl'), 'utf8');
  const moduleName = 'sponza::gothic_gobo_lf';
  const source = `#define_import_path ${moduleName}
#import forgeax_material::light_function_v1::{LightFunctionInput}

fn evaluate_light_function(input: LightFunctionInput) -> vec3<f32> {
  let p = input.uv * 2.0 - vec2<f32>(1.0);
  let r = length(p);
  let a = atan2(p.y, p.x) + input.frameTime * 0.25;
  let spokes = smoothstep(0.12, 0.28, abs(sin(a * 4.0)));
  let rings = smoothstep(0.08, 0.16, abs(sin(r * 10.0)));
  let edge = smoothstep(1.0, 0.72, r);
  let mask = mix(0.18, 1.0, spokes * rings) * edge;
  let tint = mix(vec3<f32>(1.0, 0.58, 0.22), vec3<f32>(1.0, 0.94, 0.78), spokes);
  return tint * mask;
}`;
  const catalog = buildMaterialSourceCatalog({
    engine: [
      { path: 'engine/light-function-atlas-bake.wgsl', source: lfBake },
      { path: 'engine/light-function-screen.wgsl', source: lfScreen },
      { path: 'engine/light-function_v1.wgsl', source: lfV1 },
    ],
    project: [{ path: 'sponza/gothic_gobo_lf.wgsl', source }],
  }).unwrap();
  const root = Materials.lightFunction({ module: moduleName });
  const cooked = await cookLightFunctionMaterial({
    material: 'sponza_gothic_gobo',
    table: { sponza_gothic_gobo: root },
    sources: catalog,
  });
  if (!cooked.ok) {
    throw new Error(`cookLightFunctionMaterial failed: ${JSON.stringify(cooked.error)}`);
  }
  const lfPasses = LIGHT_FUNCTION_ATLAS_FORMATS.map((format) => ({
    name: lightFunctionBakePassName(format),
    program: {
      module: `${moduleName}@${format}`,
      vertexEntry: 'vs_main',
      fragmentEntry: 'fs_main',
    },
    outputs: [{ name: 'color', format }],
    renderState: {
      cullMode: 'none',
      depthWriteEnabled: false,
      tags: { LightMode: 'LightFunctionBake' },
    },
  }));
  const shaderArtifacts = LIGHT_FUNCTION_ATLAS_FORMATS.map((format) => {
    const passName = lightFunctionBakePassName(format);
    const shaderKey =
      runtimeMaterialShaderId(`${moduleName}@${format}`, passName) ?? `${moduleName}@${format}`;
    return { shaderKey, wgsl: cooked.value.variants[format].compile.wgsl };
  });
  if (cooked.value.screenVariant !== undefined) {
    const screenModule = `${moduleName}@screen`;
    lfPasses.push({
      name: LIGHT_FUNCTION_SCREEN_PASS_NAME,
      program: {
        module: screenModule,
        vertexEntry: 'vs_main',
        fragmentEntry: 'fs_main',
      },
      outputs: [{ name: 'color', format: 'rgba16float' }],
      renderState: {
        cullMode: 'none',
        depthWriteEnabled: false,
        tags: { LightMode: 'LightFunctionScreen' },
      },
    });
    const screenKey =
      runtimeMaterialShaderId(screenModule, LIGHT_FUNCTION_SCREEN_PASS_NAME) ?? screenModule;
    shaderArtifacts.push({
      shaderKey: screenKey,
      wgsl: cooked.value.screenVariant.compile.wgsl,
    });
  }
  return {
    asset: { ...cooked.value.resolved.asset, passes: lfPasses },
    shaderArtifacts,
  };
}

function buildProceduralWaterNormalTexture(size = 256) {
  const heights = new Float32Array(size * size);
  const waves = [
    [2, 1, 1.0, 0.4],
    [-3, 2, 0.72, 1.9],
    [1, -4, 0.58, 3.1],
    [5, 3, 0.42, 0.8],
    [-6, -2, 0.34, 4.7],
    [4, -7, 0.28, 2.3],
    [-8, 5, 0.22, 5.5],
    [9, 6, 0.16, 1.2],
  ];
  const twoPi = Math.PI * 2;
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      let h = 0;
      for (const [fx, fy, amp, phase] of waves) {
        h += Math.sin(twoPi * (fx * u + fy * v) + phase) * amp;
      }
      heights[y * size + x] = h;
    }
  }
  const data = new Uint8Array(size * size * 4);
  const strength = 0.28;
  for (let y = 0; y < size; y++) {
    const ym = (y - 1 + size) % size;
    const yp = (y + 1) % size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const dhdx = (heights[y * size + xp] - heights[y * size + xm]) * strength;
      const dhdy = (heights[yp * size + x] - heights[ym * size + x]) * strength;
      const nx = -dhdx;
      const ny = -dhdy;
      const nz = 1.0;
      const invLen = 1 / Math.hypot(nx, ny, nz);
      const o = (y * size + x) * 4;
      data[o] = Math.max(0, Math.min(255, Math.round((nx * invLen * 0.5 + 0.5) * 255)));
      data[o + 1] = Math.max(0, Math.min(255, Math.round((ny * invLen * 0.5 + 0.5) * 255)));
      data[o + 2] = Math.max(0, Math.min(255, Math.round((nz * invLen * 0.5 + 0.5) * 255)));
      data[o + 3] = 255;
    }
  }
  return {
    kind: 'texture',
    format: 'rgba8unorm',
    colorSpace: 'linear',
    shape: { viewDimension: '2d', extent: { width: size, height: size } },
    mips: { kind: 'none' },
    data,
  };
}

function makeWaterSplinePoint(inputKey, x, z, depthM = 1.35) {
  return {
    inputKey,
    interpolationMode: 'linear',
    rotationQuat: [0, 0, 0, 1],
    positionM: [x, 0, z],
    arriveTangentM: [0, 0, 0],
    leaveTangentM: [0, 0, 0],
    up: [0, 1, 0],
    rollAngle: 0,
    angleUnit: 'degrees',
    widthM: 6,
    depthM,
    velocityMPerSec: 0,
    audioIntensity: 0,
  };
}

export async function cookCourtyardWaterEntries() {
  const { buildWaterPackOutputs, createWaterMaterialAsset } = await import(
    '../../../../packages/water/dist/index.mjs'
  );
  const {
    buildUnderwaterPostProcessMaterialAsset,
    buildWaterInfoMaterialAsset,
    WaterContent,
  } = await import('../../../../packages/water/dist/content.mjs');
  const pkgId = PackageId.parse(ROUND1_PACKAGE_ID).value;
  const guidOf = (key) => AssetGuid.format(AssetGuid.derive(pkgId, key));
  const normalTexGuid = guidOf('texture/sponza-water-normal');
  const waterSamplerGuid = guidOf('sampler/sponza-water');
  const waveSetGuid = guidOf('waves/sponza-atrium');
  const matGuid = guidOf('material/sponza-pool/lake');
  const zoneGuid = guidOf('zone/sponza-pool');
  const bodyGuid = guidOf('body/sponza-pool');

  const texBindings = {
    waterNormalTexture: normalTexGuid,
    riverFlowNormalTexture: normalTexGuid,
    waterFoamTexture: normalTexGuid,
    riverTimeNoiseTexture: normalTexGuid,
    linearRepeatSampler: waterSamplerGuid,
  };
  const waterMatAsset = createWaterMaterialAsset({
    kind: 'lake',
    textures: texBindings,
    overrides: {
      absorptionDistanceM: [3.2, 10.5, 16.0],
      absorptionScale: 1.0,
      scatteringColor: [0.25, 0.68, 0.82],
      scatteringScalePerM: 0.003,
      waterRoughness: 0.02,
      waterFresnelRoughness: 0.06,
      waterSpecular: 0.25,
      fresnelSpecular: 0.35,
      waterFresnelExponent: 5.0,
      refractionNear: 1.333,
      refractionFar: 1.05,
      refractionDistanceM: 35.0,
      nearNormalStrength: 0.34,
      nearWaterScaleM: 2.2,
      distantNormalStrength: 0.14,
      foamOpacity: 0.0,
      enableOceanFoam: 0.0,
      causticsMaxIntensity: 1.35,
    },
  });

  const hx = 14.5;
  const hz = 7.2;
  const packOutputs = (
    await buildWaterPackOutputs(
      {
        'waves/sponza-atrium': {
          kind: 'water-wave-set',
          waveSource: {
            kind: 'predefined',
            waves: [
              { directionXZ: [0.88, 0.47], wavelengthM: 3.4, amplitudeM: 0.008, steepness: 0.2 },
              { directionXZ: [-0.62, 0.78], wavelengthM: 2.1, amplitudeM: 0.006, steepness: 0.18 },
              { directionXZ: [0.35, -0.94], wavelengthM: 1.5, amplitudeM: 0.0045, steepness: 0.16 },
              { directionXZ: [-0.95, -0.31], wavelengthM: 1.05, amplitudeM: 0.0032, steepness: 0.14 },
              { directionXZ: [0.71, -0.71], wavelengthM: 0.78, amplitudeM: 0.0024, steepness: 0.12 },
            ],
          },
          maxWaveHeightM: 0.028,
          timeSource: 'scene-clock',
        },
        'zone/sponza-pool': {
          kind: 'water-zone',
          extentM: { spanXM: 34, spanZM: 20 },
          tileSizeM: 4.0,
          tessellationFactor: 4,
          lodScale: 1,
          waterInfo: {
            resolution: { widthPx: 256, heightPx: 256 },
            format: 'rgba16f',
            blurRadius: 0,
            localTessellation: true,
          },
        },
        'body/sponza-pool': {
          kind: 'water-body',
          type: 'lake',
          zoneGuid,
          baseHeightM: 0.62,
          overlapPriority: 0,
          waveSetGuid,
          surfaceMaterialGuid: matGuid,
          spline: {
            closed: true,
            points: [
              makeWaterSplinePoint(0, -hx, -hz, 0.85),
              makeWaterSplinePoint(1, hx, -hz, 0.85),
              makeWaterSplinePoint(2, hx, hz, 0.85),
              makeWaterSplinePoint(3, -hx, hz, 0.85),
            ],
            interpolationVersion: 'water-spline/2',
          },
          flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
          collision: { type: 'none', enabled: false },
          queryFootprint: [
            [-hx, -hz],
            [hx, -hz],
            [hx, hz],
            [-hx, hz],
          ],
          fixedWaterDepthM: 0.72,
        },
      },
      { packageId: pkgId },
    )
  ).unwrap();

  const baseEntries = [
    {
      guid: normalTexGuid,
      kind: 'texture',
      payload: buildProceduralWaterNormalTexture(256),
      refs: [],
      artifacts: {},
    },
    {
      guid: waterSamplerGuid,
      kind: 'sampler',
      payload: {
        kind: 'sampler',
        addressModeU: 'repeat',
        addressModeV: 'repeat',
        addressModeW: 'repeat',
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'linear',
      },
      refs: [],
      artifacts: {},
    },
  ];
  const cookedWaterMat = await cookMaterialCached({ guid: matGuid, source: waterMatAsset });
  const cookedWaterInfoMat = await cookMaterialCached({
    guid: WaterContent.materials['water-info'],
    source: buildWaterInfoMaterialAsset(),
  });
  const cookedUnderwaterMat = await cookMaterialCached({
    guid: WaterContent.materials.underwater,
    source: buildUnderwaterPostProcessMaterialAsset(),
  });
  baseEntries.push(
    {
      guid: matGuid,
      kind: 'material',
      payload: cookedWaterMat.payload,
      refs: [{ guid: normalTexGuid }, { guid: waterSamplerGuid }],
      artifacts: cookedWaterMat.artifacts,
    },
    {
      guid: WaterContent.materials['water-info'],
      kind: 'material',
      payload: cookedWaterInfoMat.payload,
      refs: cookedWaterInfoMat.refs.map((r) => ({ guid: r })),
      artifacts: cookedWaterInfoMat.artifacts,
    },
    {
      guid: WaterContent.materials.underwater,
      kind: 'material',
      payload: cookedUnderwaterMat.payload,
      refs: cookedUnderwaterMat.refs.map((r) => ({ guid: r })),
      artifacts: cookedUnderwaterMat.artifacts,
    },
  );
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const collectRefs = (obj, selfGuid) => {
    const out = new Set();
    const walk = (v) => {
      if (typeof v === 'string' && uuidRe.test(v) && v !== selfGuid) out.add(v);
      else if (Array.isArray(v)) for (const x of v) walk(x);
      else if (v && typeof v === 'object') for (const x of Object.values(v)) walk(x);
    };
    walk(obj);
    return [...out].map((guid) => ({ guid }));
  };
  for (const [key, payload] of Object.entries(packOutputs)) {
    const g = guidOf(key);
    if (payload.kind === 'material') {
      const cooked = await cookMaterialCached({ guid: g, source: payload });
      baseEntries.push({
        guid: g,
        kind: 'material',
        payload: cooked.payload,
        refs: cooked.refs.map((r) => ({ guid: r })),
        artifacts: cooked.artifacts,
      });
    } else {
      baseEntries.push({
        guid: g,
        kind: payload.kind,
        payload,
        refs: collectRefs(payload, g),
        artifacts: {},
      });
    }
  }
  return { baseEntries, zoneGuid, bodyGuid };
}

export async function cookSponzaRound1WaterAndGobo() {
  const [water, gobo] = await Promise.all([
    cookCourtyardWaterEntries(),
    cookGoboLightFunctionPayload(),
  ]);
  return { water, gobo };
}

export async function cookSponzaRound1StandardMaterials() {
  const [waterProps, glass, clearcoat] = await Promise.all([
    cookStandardMaterials(buildRound1WaterPropMaterialSpecs()),
    cookStandardMaterials(buildRound1GlassMaterialSpecs()),
    cookStandardMaterials(buildRound1ClearcoatMaterialSpecs()),
  ]);
  return { waterProps, glass, clearcoat };
}

export async function cookAllSponzaRound1PackAssets() {
  const [{ water, gobo }, { waterProps, glass, clearcoat }] = await Promise.all([
    cookSponzaRound1WaterAndGobo(),
    cookSponzaRound1StandardMaterials(),
  ]);
  return { water, waterProps, glass, clearcoat, gobo };
}

export function createSponzaRound1Controller(world, assets) {
  return createSponzaRound1SceneController(world, assets, {
    async loadWaterPropMaterials(w, a) {
      return publishMaterials(w, a, await cookStandardMaterials(buildRound1WaterPropMaterialSpecs()));
    },
    async loadGlassMaterials(w, a) {
      return publishMaterials(w, a, await cookStandardMaterials(buildRound1GlassMaterialSpecs()));
    },
    async loadClearcoatMaterials(w, a) {
      return publishMaterials(w, a, await cookStandardMaterials(buildRound1ClearcoatMaterialSpecs()));
    },
    async loadCourtyardWaterHandles(a) {
      const {
        WaterBodyInstance,
        WaterTerrainProvider,
        WaterZoneInstance,
        waterAssetDecoderContributions,
      } = await import('../../../../packages/water/dist/index.mjs');
      for (const contribution of waterAssetDecoderContributions) {
        try {
          a.installDecoder(contribution.kind, contribution.decoder);
        } catch {
          // Decoder already installed on this registry.
        }
      }
      const { useImportedAssetSource } = await import(
        '../../../shared/scripts/source-publication.mjs'
      );
      const { baseEntries, zoneGuid, bodyGuid } = await cookCourtyardWaterEntries();
      await useImportedAssetSource(a, { assets: baseEntries }, 'sponza-round1-water');
      for (const entry of baseEntries) {
        (await a.load(entry.guid, entry.kind)).unwrap();
      }
      const zoneHandle = (await a.load(zoneGuid, 'water-zone')).unwrap();
      const bodyHandle = (await a.load(bodyGuid, 'water-body')).unwrap();
      return { zoneHandle, bodyHandle, WaterBodyInstance, WaterTerrainProvider, WaterZoneInstance };
    },
    async loadGoboLightFunction(_w, a) {
      const { asset, shaderArtifacts } = await cookGoboLightFunctionPayload();
      for (const { shaderKey, wgsl } of shaderArtifacts) {
        if (a.shaderRegistry && !a.shaderRegistry.findMaterialArtifact(shaderKey).ok) {
          a.shaderRegistry.installMaterialArtifact(shaderKey, { source: wgsl, paramSchema: [] });
        }
      }
      return a.create(asset).unwrap();
    },
  });
}
