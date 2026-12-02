import type { EngineShaderFile, loadEngineShaderEntries } from './load-engine-shader-entries.js';

type WaterInfoRasterEntries = {
  readonly waterInfoRasterWater: EngineShaderFile;
  readonly waterInfoRasterGround: EngineShaderFile;
  readonly waterInfoRasterDilation: EngineShaderFile;
};

export function waterInfoRasterEngineEntries<T extends WaterInfoRasterEntries>(entries: T) {
  return [
    entries.waterInfoRasterWater,
    entries.waterInfoRasterGround,
    entries.waterInfoRasterDilation,
  ] as const;
}

type EngineShaderInputs = Awaited<ReturnType<typeof loadEngineShaderEntries>>;

// Both publishers use the same shader families, in their original emission order.
function engineShaderGroups(eng: EngineShaderInputs) {
  return {
    standard: [eng.defaultStandardPbr, eng.defaultStandardPbrSkin, ...eng.terrain],
    basic: [
      eng.unlit,
      eng.pointsLines,
      ...waterInfoRasterEngineEntries(eng),
      eng.waterMeshRaster,
      eng.waterMeshPrecise,
      eng.waterMeshPreciseMsaa,
    ],
    view: [
      eng.cloudLayer,
      eng.taaResolve,
      eng.motionBlur,
      eng.depthOfField,
      eng.depthOfFieldMsaa,
      eng.shadowCaster,
      eng.sprite,
      eng.spriteLit,
      eng.msdfText,
      eng.iblEquirectToCube,
      eng.iblPrefilter,
      eng.iblBrdfLut,
      eng.probeBackground,
      eng.fxaa,
    ],
    light: [eng.hdrpGtaoCompute, eng.lightTextureResampleCompute, eng.lightTextureResampleFragment],
    bloom: [eng.bloomHorizontal, eng.bloomVertical, eng.bloomComposite],
    atmosphere: [
      eng.atmosphereCube,
      eng.atmosphereBackground,
      eng.atmosphereLuts,
      eng.atmosphereLutsFragment,
      eng.atmosphereCompose,
      ...eng.cloudAtmosphere,
    ],
    volumeAndRay: [
      eng.volumeInject,
      eng.volumeTemporal,
      eng.volumeIntegrate,
      eng.volumeComposite,
      eng.depthPyramidSeed,
      eng.depthPyramidReduce,
      eng.depthPyramidSeedFragment,
      eng.depthPyramidReduceFragment,
      eng.ssrTrace,
      eng.ssrTraceFragment,
      eng.ssrCompose,
      eng.ssrComposeFragment,
      eng.rayQuery,
      eng.rayPathTracer,
      eng.rayRasterSource,
      eng.rayProbePlacement,
      eng.rayDiffuseComposite,
      eng.rayDiffuseReconstruct,
      eng.rayIrradianceField,
      eng.rayBakedField,
      eng.rayScreenProbe,
      eng.rayScreenProbeGenerate,
      eng.rayScreenProbeAtlas,
      eng.rayReflectionComposite,
    ],
    surface: [
      eng.forwardScreenCompose,
      eng.forwardDirectionalShadow,
      eng.forwardContact,
      eng.decalProject,
      eng.decalApply,
      eng.subsurfaceDiffusion,
    ],
  };
}

/** Files published by the standalone manifest builder, in emission order. */
export function engineManifestFiles(
  eng: EngineShaderInputs,
  particle: readonly EngineShaderFile[],
): EngineShaderFile[] {
  const groups = engineShaderGroups(eng);
  return [
    ...groups.standard,
    ...groups.basic,
    eng.tonemap,
    eng.standardOutputV2,
    eng.analyticFog,
    ...groups.view,
    eng.skybox,
    eng.hdrpSsao,
    ...groups.light,
    ...groups.bloom,
    ...groups.atmosphere,
    ...groups.volumeAndRay,
    eng.standardDeferred,
    ...groups.surface,
    ...particle,
  ];
}

/** Visit Vite's optional programs and point-shadow material variants in publication order. */
export async function visitViteEngineShaders(
  eng: EngineShaderInputs,
  packageMaterialShaders: readonly EngineShaderFile[],
  wantPointShadows: boolean,
  wantHdrpSsao: boolean,
  visit: (file: EngineShaderFile, pointShadows: boolean) => Promise<void>,
): Promise<void> {
  const groups = engineShaderGroups(eng);
  const compile = async (files: readonly EngineShaderFile[], pointShadows = false) => {
    for (const file of files) await visit(file, pointShadows);
  };
  await compile(groups.standard, wantPointShadows);
  await compile(groups.basic);
  await compile([eng.tonemap, eng.analyticFog, eng.standardOutputV2]);
  await compile(groups.view);
  await compile(groups.bloom);
  await compile(groups.volumeAndRay);
  await compile([eng.standardDeferred], wantPointShadows);
  await compile(groups.surface);
  await compile(groups.atmosphere);
  await compile(packageMaterialShaders, wantPointShadows);
  await compile(wantHdrpSsao ? [eng.skybox, eng.hdrpSsao] : [eng.skybox]);
  await compile(groups.light);
}
