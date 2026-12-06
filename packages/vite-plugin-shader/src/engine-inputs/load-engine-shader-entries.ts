import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import {
  FIELD_VISIBILITY_BOUNDS_WGSL,
  SCREEN_PROBE_RECONSTRUCTION_WGSL,
} from '@forgeax/engine-shader';
import {
  type EngineShaderSource,
  SURFACE_SLOT_MODULE,
  stockShaderVariants,
  terrainProgramSource,
  waterDeformationAbiSource,
} from '@forgeax/engine-shader-compiler';

export { SURFACE_SLOT_MODULE } from '@forgeax/engine-shader-compiler';

import {
  assertMaterialAsset,
  type MaterialProgram,
  type ShaderProgramContract,
  WATER_DEFORMATION_INPUTS,
  WATER_DEFORMATION_VERSION,
} from '@forgeax/engine-types';

const DEFINE_IMPORT_PATH_RE = /^\s*#define_import_path\s+([A-Za-z0-9_.:-]+)/m;

export interface EngineShaderFile extends Omit<EngineShaderSource, 'paramSchema'> {
  readonly defines?: Readonly<Record<string, boolean>>;
  /** Non-reflectable numerical and output-format facts published with this WGSL entry. */
  readonly programContract?: ShaderProgramContract;
}

const RESAMPLE_NUMERICAL_CONTRACT = Object.freeze({
  intermediatePrecision: 'f32',
  outputRange: [0, 1],
  reduction: 'box2x2-mean',
  mipLevelCount: 9,
  quantization: 'unorm8',
} as const);

const RESAMPLE_COMPUTE_PROGRAM_CONTRACT = {
  schemaVersion: 'shader-program-contract/1',
  colorTargets: [],
  publicationFormat: 'rgba8unorm',
  numerical: RESAMPLE_NUMERICAL_CONTRACT,
} satisfies ShaderProgramContract;

const RESAMPLE_FRAGMENT_PROGRAM_CONTRACT = {
  schemaVersion: 'shader-program-contract/1',
  colorTargets: [
    { location: 0, format: 'rgba32float', numericType: 'float' },
    { location: 1, format: 'rgba8unorm', numericType: 'float' },
  ],
  publicationFormat: 'rgba8unorm',
  numerical: RESAMPLE_NUMERICAL_CONTRACT,
} satisfies ShaderProgramContract;

export function extractDefineImportPath(source: string): string | undefined {
  return DEFINE_IMPORT_PATH_RE.exec(source)?.[1];
}

/** Project the engine default Surface into the Standard slot identity. */
export function projectSurfaceSlotSource(source: string): string {
  return source.replace(
    /^\s*#define_import_path\s+[^\n]+/m,
    `#define_import_path ${SURFACE_SLOT_MODULE}`,
  );
}

async function resolveEntries<T extends Record<string, unknown>>(
  entries: T,
): Promise<{ [K in keyof T]: Awaited<T[K]> }> {
  const resolved = await Promise.all(
    Object.entries(entries).map(async ([key, value]) => [key, await value]),
  );
  // Object.entries retains every own key; each value is resolved without changing its shape.
  return Object.fromEntries(resolved) as { [K in keyof T]: Awaited<T[K]> };
}

/** The same source bytes used by Standard and the Build-only cloud material probe. */
const readShaderText = (path: string): Promise<string> => readFile(path, 'utf8');

function engineShaderSrcDir(): string {
  return resolve(
    dirname(createRequire(import.meta.url).resolve('@forgeax/engine-shader/package.json')),
    'src',
  );
}

const ATMOSPHERE_DEFINES = { ATMOSPHERE_UTILITY_SHADOWS: true } as const;

const ENGINE_IMPORT_FILES = {
  'forgeax_skin::task': 'skin-task.wgsl',
  'forgeax_vfx::strip_geometry': 'particle-strip-geometry.wgsl',
  'forgeax_vfx::mesh_vertex': 'particle-mesh-vertex.wgsl',
  'forgeax_material::terrain_vertex': 'terrain-vertex.wgsl',
  'forgeax_material::terrain_layer_sampling': 'terrain-layer-sampling.wgsl',
  'forgeax_material::terrain_surface': 'terrain-surface.wgsl',
  'forgeax_material::terrain_detail_surface': 'terrain-detail-surface.wgsl',
  'forgeax_material::terrain_id_surface': 'terrain-id-surface.wgsl',
  'forgeax_ray::screen_probe': 'ray-screen-probe.wgsl',
  'forgeax_ray::irradiance_field_sample': 'ray-irradiance-field-sample.wgsl',
  'forgeax_ray::screen_candidate': 'ray-screen-candidate.wgsl',
  'forgeax_ray::traversal': 'ray-traversal.wgsl',
  'forgeax_lighting::light_texture_resample_kernel': 'light-texture-resample-kernel.wgsl',
  'forgeax_material::ray_abi': 'ray-material-abi.wgsl',
  'forgeax_pbr::ray_bsdf': 'ray-bsdf.wgsl',
  'forgeax_material::texture_coordinates': 'texture-coordinates.wgsl',
  'forgeax_material::displacement': 'standard-displacement.wgsl',
  'forgeax_material::standard_surface': 'standard-surface.wgsl',
  'forgeax_clipping::planes': 'clipping.wgsl',
  'forgeax_shadow::surface': 'shadow-surface.wgsl',
  'forgeax_shadow::capsule': 'capsule-shadow.wgsl',
  'forgeax_view::common': 'common.wgsl',
  'forgeax_view::depth_of_field_tiles': 'depth-of-field-tiles.wgsl',
  'forgeax_view::bloom_filter': 'bloom-filter.wgsl',
  'forgeax_view::output_encoding': 'output-encoding.wgsl',
  'forgeax_view::tone_mapping': 'tone-mapping.wgsl',
  'forgeax_view::smaa_blend': 'smaa-blend.wgsl',
  'forgeax_material::fragment_output': 'material/fragment-output.wgsl',
  'forgeax_pbr::brdf': 'brdf.wgsl',
  'forgeax_pbr::specular_aa': 'specular-aa.wgsl',
  'forgeax_pbr::temporal': 'pbr-temporal.wgsl',
  forgeax_scene_temporal: 'scene-temporal.wgsl',
  'forgeax_view::fog': 'fog.wgsl',
  'forgeax_pbr::contact_shadow': 'contact-shadow.wgsl',
  'forgeax_standard::cluster': 'standard-cluster.wgsl',
  'forgeax_standard::cluster_layout': 'standard-cluster-layout.wgsl',
  'forgeax_pbr::ibl_shared': 'ibl-shared.wgsl',
  'forgeax_pbr::ibl_equirect_to_cube': 'ibl-equirect-to-cube.wgsl',
  'forgeax_pbr::sky_sh_polynomial': 'sky-sh-polynomial.wgsl',
  'forgeax_pbr::ibl_prefilter': 'ibl-prefilter.wgsl',
  'forgeax_pbr::ibl_brdf_lut': 'ibl-brdf-lut.wgsl',
  'forgeax_pbr::ibl_sampling': 'ibl-sampling.wgsl',
  'forgeax_pbr::pmrem': 'ibl-pmrem.wgsl',
  'forgeax_pbr::tbn': 'tbn.wgsl',
  'forgeax_geometry::tangent_frame32': 'tangent-frame32.wgsl',
  'forgeax_pbr::lighting_directional': 'lighting-directional.wgsl',
  'forgeax_pbr::lighting_punctual': 'lighting-punctual.wgsl',
  'forgeax_pbr::lighting_spot_modifiers': 'lighting-spot-modifiers.wgsl',
  'forgeax_pbr::lighting_light_function': 'lighting-light-function.wgsl',
  'forgeax_material::light_function_v1': 'light-function_v1.wgsl',
  'forgeax_pbr::lighting_ies_profile': 'lighting-ies-profile.wgsl',
  'forgeax_pbr::lighting_rect_area': 'lighting-rect-area.wgsl',
  'forgeax_pbr::lighting_probe': 'lighting-probe.wgsl',
  'forgeax_pbr::lighting_attenuation': 'lighting-attenuation.wgsl',
  'forgeax_pbr::lighting_spot_projector': 'lighting-spot-projector.wgsl',
  'forgeax_view::fxaa': 'fxaa.wgsl',
  'forgeax_view::bloom_horizontal': 'bloom-horizontal.wgsl',
  'forgeax_view::bloom_vertical': 'bloom-vertical.wgsl',
  'forgeax_view::bloom_composite': 'bloom-composite.wgsl',
  'forgeax_view::skybox': 'skybox.wgsl',
  'forgeax_view::atmosphere': 'view-atmosphere.wgsl',
  'forgeax_atmosphere::visibility': 'atmosphere-visibility.wgsl',
  'forgeax_atmosphere::sampling': 'atmosphere-sampling.wgsl',
  'forgeax_atmosphere::table_access': 'atmosphere-table-access.wgsl',
  'forgeax_standard::cluster_texture_data': 'cluster-texture-data.wgsl',
  'forgeax_atmosphere::optics': 'atmosphere-optics.wgsl',
  'forgeax_atmosphere::coordinates': 'atmosphere-coordinates.wgsl',
  'forgeax_atmosphere::table_kernels': 'atmosphere-table-kernels.wgsl',
  'forgeax_cloud::geometry': 'cloud/geometry.wgsl',
  'forgeax_cloud::lighting': 'cloud/lighting.wgsl',
  'forgeax_cloud::shadow': 'cloud/shadow.wgsl',
  'forgeax_cloud::depth_minmax': 'cloud/depth-minmax.wgsl',
  'forgeax_cloud::reconstruct': 'cloud/reconstruct.wgsl',
  'forgeax_cloud::compose': 'cloud/compose.wgsl',
  'forgeax_cloud::aerial': 'cloud/aerial.wgsl',
  'forgeax_cloud::trace': 'cloud/trace.wgsl',
  'forgeax_hdrp::ssao': 'hdrp-ssao.wgsl',
  'forgeax_pbr::standard_lighting': 'standard-lighting.wgsl',
  'forgeax_pbr::planar_reflection': 'planar-reflection.wgsl',
  'forgeax_pbr::gbuffer': 'standard-gbuffer.wgsl',
  'forgeax_pbr::gbuffer_output': 'standard-gbuffer-output.wgsl',
  'forgeax_depth_pyramid::sample': 'depth-pyramid-sample.wgsl',
  'forgeax_ssr::forward': 'ssr-forward.wgsl',
  'forgeax_ssr::ray': 'ssr-ray.wgsl',
  'forgeax_pbr::shadow_pcf': 'shadow-pcf.wgsl',
  'forgeax_pbr::clearcoat': 'material/physical/clearcoat.wgsl',
  'forgeax_pbr::anisotropy': 'material/physical/anisotropy.wgsl',
  'forgeax_pbr::sheen': 'material/physical/sheen.wgsl',
  'forgeax_material::thin_translucent': 'thin-translucent.wgsl',
  'forgeax_pbr::iridescence': 'material/physical/iridescence.wgsl',
  'forgeax_material::alpha_hash': 'alpha-hash.wgsl',
  'forgeax_material::oit': 'oit.wgsl',
  'forgeax_material::surface_v1': 'surface_v1.wgsl',
  'forgeax_material::water_waves': 'water-waves.wgsl',
  'forgeax_material::water_transition_continuity': 'water-transition-continuity.wgsl',
  'forgeax_material::water_deformation_default': 'water-deformation-default.wgsl',
  'forgeax_material::water_deformation_input': 'water-deformation-input.wgsl',
  'forgeax_material::single_layer_water_surface_v1': 'single-layer-water-surface_v1.wgsl',
  'forgeax_material::default_single_layer_water_surface': 'default_single_layer_water_surface.wgsl',
  'forgeax_material::water_surface': 'water-surface.wgsl',
  'forgeax_material::water_fluid': 'water-fluid.wgsl',
  'forgeax_material::water_underwater': 'water-underwater.wgsl',
  'forgeax_material::single_layer_medium_surface_v1': 'single-layer-medium-surface_v1.wgsl',
  'forgeax_material::default_single_layer_medium_surface':
    'default_single_layer_medium_surface.wgsl',
  'forgeax_material::default_standard_surface': 'default_standard_surface.wgsl',
  'forgeax_material::standard_physical_inputs': 'material/standard-physical-inputs.wgsl',
  'forgeax_material::standard_raster_surface': 'material/standard-raster-surface.wgsl',
  'forgeax_material::standard_surface_maps': 'material/standard-surface-maps.wgsl',
  'forgeax_material::surface_sampling': 'surface-sampling.wgsl',
} as const;

export async function loadCloudDensityModules(readText = readShaderText) {
  const srcDir = engineShaderSrcDir();
  const modules = {
    'forgeax_cloud::coordinates': resolve(srcDir, 'cloud/coordinates.wgsl'),
    'forgeax_cloud::medium': resolve(srcDir, 'cloud/medium.wgsl'),
  } as const;
  const imports = {
    'forgeax_cloud::coordinates': await readText(modules['forgeax_cloud::coordinates']),
    'forgeax_cloud::medium': await readText(modules['forgeax_cloud::medium']),
  };
  const identity = createHash('sha256').update(JSON.stringify(imports)).digest('hex');
  return { imports, identity, sourcePaths: Object.values(modules) };
}

/** Load canonical Engine shader entries and their import closure. */
export async function loadCloudRendererModules(readText = readShaderText) {
  const engine = await loadEngineShaderEntries(readText);
  const srcDir = engineShaderSrcDir();
  const [names, cloudNames] = await Promise.all([
    readdir(srcDir),
    readdir(resolve(srcDir, 'cloud')),
  ]);
  return {
    imports: engine.imports,
    sourcePaths: [
      ...names.filter((name) => name.endsWith('.wgsl')).map((name) => resolve(srcDir, name)),
      ...cloudNames
        .filter((name) => name.endsWith('.wgsl'))
        .map((name) => resolve(srcDir, 'cloud', name)),
    ],
  };
}

/** Load canonical Engine shader entries and their import closure. */
export async function loadEngineShaderEntries(readText = readShaderText) {
  const srcDir = engineShaderSrcDir();
  const sourceReads = new Map<string, Promise<string>>();
  const readSource = (fileName: string): Promise<string> => {
    let source = sourceReads.get(fileName);
    if (source === undefined) {
      source = readText(resolve(srcDir, fileName));
      sourceReads.set(fileName, source);
    }
    return source;
  };
  const readEntry = (
    fileName: string,
    reservedIdentifier?: string,
    defines?: Readonly<Record<string, boolean>>,
  ): Promise<EngineShaderFile> =>
    readSource(fileName).then((source) => ({
      id: resolve(srcDir, fileName),
      source,
      ...(defines === undefined ? {} : { defines }),
      ...(reservedIdentifier === undefined ? {} : { reservedIdentifier }),
    }));
  // A package snapshot may contain standalone entries or the compact family.
  // Read the physical roster once so explicit standalone variants keep precedence.
  const physicalFiles = await readdir(srcDir);
  const readFamily = (template: string) => {
    let variants: Promise<ReturnType<typeof stockShaderVariants>> | undefined;
    const hasTemplate = physicalFiles.includes(template);
    return async (name: string, reservedIdentifier?: string): Promise<EngineShaderFile> => {
      if (hasTemplate && (name === template || !physicalFiles.includes(name))) {
        variants ??= readSource(template).then(
          (source) => stockShaderVariants(template, source),
          (cause: unknown) => {
            if ((cause as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return undefined;
            throw cause;
          },
        );
        const variant = (await variants)?.find((entry) => entry.fileName === name);
        if (variant !== undefined) {
          return {
            id: resolve(srcDir, name),
            source: variant.source,
            ...(reservedIdentifier === undefined ? {} : { reservedIdentifier }),
          };
        }
      }
      return readEntry(name, reservedIdentifier);
    };
  };
  const readStandardPbr = readFamily('default-standard-pbr.wgsl');
  const readSprite = readFamily('sprite.wgsl');
  const readWaterInfo = readFamily('water-info-raster.wgsl');
  const readDepthOfField = readFamily('depth-of-field.wgsl');
  const waterInfoRaster = async (
    pass: 'water' | 'ground' | 'dilation',
  ): Promise<EngineShaderFile> => {
    const name = `water-info-raster-${pass}`;
    const file = await readWaterInfo(`${name}.wgsl`);
    const module = extractDefineImportPath(file.source);
    if (module === undefined) throw new Error(`Missing module identifier in ${file.id}`);
    return {
      ...file,
      reservedIdentifier: `forgeax::${name}`,
      program: { module, bindings: 'group-0' },
    };
  };
  const readFragmentEntry = (fileName: string, identifier: string): Promise<EngineShaderFile> =>
    readEntry(fileName, identifier, { PORTABLE_FRAGMENT: true }).then((file) => ({
      ...file,
      id: `${file.id}?portable-fragment`,
    }));
  const gbufferEntry = (
    file: EngineShaderFile,
    compactGbuffer?: ShaderProgramContract['compactGbuffer'],
  ): EngineShaderFile => ({
    ...file,
    programContract: {
      ...file.programContract,
      schemaVersion: 'shader-program-contract/1',
      gbuffer: 'standard-gbuffer/2',
      ...(compactGbuffer === undefined ? {} : { compactGbuffer }),
    },
  });
  const compactGbufferEntry = (file: EngineShaderFile): EngineShaderFile =>
    gbufferEntry(file, 'standard-gbuffer/4');
  const readGBufferEntry = (...args: Parameters<typeof readEntry>) =>
    readEntry(...args).then(gbufferEntry);
  const readCompactGBufferEntry = (...args: Parameters<typeof readEntry>) =>
    readEntry(...args).then(compactGbufferEntry);
  const readCompactGBufferFragmentEntry = (...args: Parameters<typeof readFragmentEntry>) =>
    readFragmentEntry(...args).then(compactGbufferEntry);
  const density = loadCloudDensityModules(readText);
  const cloudSampled = Promise.all(
    [false, true].map(async (detail) => {
      const { identity } = await density;
      const entry = await readEntry(
        'cloud/sampled-view.wgsl',
        `forgeax::cloud-sampled-view-${identity}-${detail ? 1 : 0}`,
      );
      return {
        ...entry,
        id: `${entry.id}?detail=${detail}`,
        source: `${entry.source}\nconst CLOUD_DETAIL: bool = ${detail};\n`,
      };
    }),
  );
  const terrainEntries = Promise.all(
    ['', '-ids', '-detail'].flatMap((suffix) =>
      [false, true].map(async (shadow) => {
        const file = await readEntry(shadow ? 'shadow_caster.wgsl' : 'default-standard-pbr.wgsl');
        const identifier = `forgeax::standard-terrain${suffix}${shadow ? '-shadow' : ''}`;
        const composition = terrainProgramSource(identifier);
        if (composition === undefined)
          throw new Error(`Unknown Terrain composition: ${identifier}`);
        // Terrain surfaces never alpha-test; only the shadow composition keeps
        // the ALPHA_MASK axis it shares with the Standard shadow caster.
        // Terrain keeps its unconditional discards (view clipping, temporal
        // LOD coverage) instead of the Standard discard-source axes, as before
        // those axes existed. Temporary until material static switches.
        const fixed: Readonly<Record<string, boolean>> = shadow
          ? composition.defines
          : { ...composition.defines, ALPHA_MASK: false, LOD_DITHER: true, CLIPPING_PLANES: true };
        return {
          ...file,
          id: `${file.id}?terrain=${suffix === '' ? 'weights' : suffix.slice(1)}${shadow ? '-shadow' : ''}`,
          reservedIdentifier: identifier,
          surfaceModule: composition.surface,
          source: file.source.replace(/^#pragma variant_axis (\w+)\s*$/gm, (line, axis: string) =>
            Object.hasOwn(fixed, axis) ? '' : line,
          ),
          defines: fixed,
        } satisfies EngineShaderFile;
      }),
    ),
  );
  const entries = {
    defaultStandardPbr: readStandardPbr(
      'default-standard-pbr.wgsl',
      'forgeax::default-standard-pbr',
    ),
    defaultStandardPbrSkin: readStandardPbr('default-standard-pbr-skin.wgsl', 'forgeax::pbr-skin'),
    singleLayerMedium: readEntry('single-layer-medium.wgsl', 'forgeax::single-layer-medium'),
    singleLayerWater: readEntry('single-layer-water.wgsl', 'forgeax::single-layer-water', {
      WATER_WAVES_AVAILABLE: true,
      MATERIAL_WATER_DEFORMATION_AVAILABLE: true,
      WATER_ENABLE_WAVES: true,
      WATER_USE_INFO: true,
      WATER_USE_BAKED_SIMULATION: false,
      WATER_USE_FIXED_VELOCITY: false,
      WATER_USE_FIXED_HEIGHT: false,
      WATER_USE_FIXED_DEPTH: false,
      WATER_BAKED_HEIGHT_DEPTH_AVAILABLE: false,
      WATER_HEIGHT_MAPPING_AVAILABLE: true,
      WATER_USE_REFRACTION: true,
      WATER_USE_REFLECTIONS: true,
      WATER_USE_SSR: true,
    }).then((file) => ({
      ...file,
      surfaceModel: 'single-layer-water' as const,
      surfaceModule: 'forgeax_material::default_single_layer_water_surface',
      deformation: {
        module: 'forgeax_material::water_deformation_default',
        version: WATER_DEFORMATION_VERSION,
        inputs: WATER_DEFORMATION_INPUTS,
      },
    })),
    waterInfoRasterWater: waterInfoRaster('water'),
    waterMeshRaster: readEntry('water-mesh-raster.wgsl', 'forgeax::water-mesh-raster').then(
      (file) => ({
        ...file,
        program: { module: 'forgeax_material::water_mesh_raster', bindings: 'group-0' as const },
      }),
    ),
    waterMeshPrecise: readEntry('water-mesh-precise.wgsl', 'forgeax::water-mesh-precise'),
    waterMeshPreciseMsaa: readEntry('water-mesh-precise.wgsl', 'forgeax::water-mesh-precise-msaa', {
      WATER_PRECISE_MSAA: true,
    }).then((file) => ({ ...file, id: `${file.id}#msaa` })),
    waterInfoRasterGround: waterInfoRaster('ground'),
    waterInfoRasterDilation: waterInfoRaster('dilation'),
    unlit: readEntry('unlit.wgsl', 'forgeax::default-unlit'),
    standardClusterLayoutProbe: readEntry('standard-cluster-layout-probe.wgsl', undefined, {
      STORAGE_BUFFER_AVAILABLE: true,
    }),
    pointsLines: readEntry('points-lines.wgsl', 'forgeax::points-lines'),
    tonemap: readEntry('tonemap.wgsl'),
    standardOutputV2: readEntry('standard-output-v2.wgsl', 'forgeax::standard-output-v2'),
    analyticFog: readEntry('analytic-fog.wgsl', 'forgeax::analytic-fog'),
    cloudLayer: readEntry('cloud.wgsl'),
    cloudAnalytic: readEntry('cloud/analytic-view.wgsl', 'forgeax::cloud-analytic-view'),
    cloudShadowFilter: readEntry('cloud/shadow-filter.wgsl', 'forgeax::cloud-shadow-filter'),
    cloudMode0Reconstruct: readEntry(
      'cloud/mode0-reconstruct.wgsl',
      'forgeax::cloud-mode0-reconstruct',
    ),
    cloudMode0Compose: readEntry('cloud/mode0-compose.wgsl', 'forgeax::cloud-mode0-compose'),
    taaResolve: readEntry('taa-resolve.wgsl'),
    motionBlur: readEntry('motion-blur.wgsl'),
    depthOfField: readDepthOfField('depth-of-field.wgsl'),
    depthOfFieldMsaa: readDepthOfField('depth-of-field-msaa.wgsl'),
    shadowCaster: readEntry('shadow_caster.wgsl', 'forgeax::default-shadow-caster', {
      STANDARD_STOCK_SURFACE_AVAILABLE: true,
    }),
    sprite: readSprite('sprite.wgsl', 'forgeax::sprite'),
    spriteLit: readSprite('sprite-lit.wgsl', 'forgeax::sprite-lit'),
    msdfText: readEntry('msdf-text.wgsl', 'forgeax::msdf-text'),
    iblEquirectToCube: readEntry('ibl-equirect-to-cube.wgsl'),
    iblPrefilter: readEntry('ibl-prefilter.wgsl'),
    iblBrdfLut: readEntry('ibl-brdf-lut.wgsl'),
    probeBackground: readEntry('ibl-probe-background.wgsl'),
    fxaa: readEntry('fxaa.wgsl'),
    bloomHorizontal: readEntry('bloom-horizontal.wgsl'),
    bloomVertical: readEntry('bloom-vertical.wgsl'),
    bloomComposite: readEntry('bloom-composite.wgsl'),
    volumeInject: readEntry('volume/volume-inject.wgsl'),
    volumeTemporal: readEntry('volume/volume-temporal.wgsl'),
    volumeIntegrate: readEntry('volume/volume-integrate.wgsl'),
    volumeComposite: readEntry('volume/volume-composite.wgsl'),
    skybox: readEntry('skybox.wgsl'),
    atmosphereCube: readEntry('atmosphere-cubemap.wgsl'),
    atmosphereBackground: readEntry('atmosphere-background.wgsl', undefined, ATMOSPHERE_DEFINES),
    atmosphereLutsFragment: readEntry(
      'atmosphere-luts-fragment.wgsl',
      undefined,
      ATMOSPHERE_DEFINES,
    ),
    atmosphereLuts: readEntry('atmosphere-luts.wgsl', undefined, ATMOSPHERE_DEFINES),
    atmosphereCompose: readEntry('atmosphere-compose.wgsl', undefined, ATMOSPHERE_DEFINES),
    hdrpSsao: readCompactGBufferEntry('hdrp-ssao.wgsl'),
    hdrpGtaoCompute: readGBufferEntry('hdrp-gtao-compute.wgsl'),
    lightTextureResampleCompute: readEntry(
      'light-texture-resample-compute.wgsl',
      'forgeax::engine-light-texture-resample-compute',
    ).then((file) => ({ ...file, programContract: RESAMPLE_COMPUTE_PROGRAM_CONTRACT })),
    lightTextureResampleFragment: readEntry(
      'light-texture-resample-fragment.wgsl',
      'forgeax::engine-light-texture-resample-fragment',
    ).then((file) => ({ ...file, programContract: RESAMPLE_FRAGMENT_PROGRAM_CONTRACT })),
    depthPyramidSeed: readEntry('depth-pyramid-seed.wgsl'),
    depthPyramidReduce: readEntry('depth-pyramid-reduce.wgsl'),
    depthPyramidSeedFragment: readFragmentEntry(
      'depth-pyramid-seed.wgsl',
      'forgeax::depth-pyramid-seed-fragment',
    ),
    depthPyramidReduceFragment: readFragmentEntry(
      'depth-pyramid-reduce.wgsl',
      'forgeax::depth-pyramid-reduce-fragment',
    ),
    ssrTrace: readCompactGBufferEntry('ssr-trace.wgsl'),
    ssrTraceFragment: readCompactGBufferFragmentEntry(
      'ssr-trace.wgsl',
      'forgeax::ssr-trace-fragment',
    ),
    ssrCompose: readCompactGBufferEntry('ssr-compose.wgsl'),
    ssrComposeFragment: readCompactGBufferFragmentEntry(
      'ssr-compose.wgsl',
      'forgeax::ssr-compose-fragment',
    ),
    rayQuery: readEntry('ray-query.wgsl'),
    rayPathTracer: readEntry('ray-path-tracer.wgsl', 'forgeax::engine-ray-path-tracer'),
    rayRasterSource: readGBufferEntry('ray-raster-source.wgsl'),
    rayProbePlacement: readGBufferEntry('ray-probe-placement.wgsl'),
    rayDiffuseComposite: readGBufferEntry('ray-diffuse-composite.wgsl'),
    rayDiffuseReconstruct: readGBufferEntry('ray-diffuse-reconstruct.wgsl'),
    rayIrradianceField: readGBufferEntry('ray-irradiance-field.wgsl', undefined, {
      IRRADIANCE_FIELD_VISIBILITY: true,
    }),
    rayBakedField: readGBufferEntry('ray-irradiance-field.wgsl', undefined, {
      IRRADIANCE_FIELD_VISIBILITY: false,
    }).then((file) => ({ ...file, id: `${file.id}?baked` })),
    rayScreenProbe: readGBufferEntry('ray-screen-probe.wgsl', undefined, {
      IRRADIANCE_FIELD_VISIBILITY: true,
      IRRADIANCE_FIELD_PROBE_VISIBILITY_CACHE: false,
    }),
    rayScreenProbeGenerate: readEntry('ray-screen-probe.wgsl', undefined, {
      IRRADIANCE_FIELD_VISIBILITY: true,
      IRRADIANCE_FIELD_PROBE_VISIBILITY_CACHE: true,
    }).then((file) => ({ ...file, id: `${file.id}?generate-visibility-cache` })),
    rayScreenProbeAtlas: readEntry('ray-screen-probe-atlas.wgsl', undefined, {
      IRRADIANCE_FIELD_VISIBILITY: true,
      IRRADIANCE_FIELD_RADIANCE_ATLAS: true,
    }),
    rayReflectionComposite: readGBufferEntry('ray-reflection-composite.wgsl'),
    // Two-Sided Foliage pixels carry diffuse transmission; other pixels pass zero.
    standardDeferred: readCompactGBufferEntry(
      'standard-deferred-lighting.wgsl',
      'forgeax::engine-standard-deferred-lighting',
      { DIFFUSE_TRANSMISSION_AVAILABLE: true },
    ),
    forwardDirectionalShadow: readEntry(
      'forward-directional-shadow.wgsl',
      'forgeax::engine-forward-directional-shadow',
      { DIRECTIONAL_PCSS_AVAILABLE: true, POINT_SHADOW_AVAILABLE: true },
    ),
    forwardScreenCompose: readEntry(
      'forward-screen-compose.wgsl',
      'forgeax::engine-forward-screen-compose',
    ),
    forwardContact: readEntry(
      'forward-contact-shadow.wgsl',
      'forgeax::engine-forward-contact-shadow',
    ),
    decalProject: readCompactGBufferEntry('decal-project.wgsl', 'forgeax::engine-decal-project'),
    decalApply: readCompactGBufferEntry('decal-apply.wgsl', 'forgeax::engine-decal-apply'),
    subsurfaceDiffusion: readGBufferEntry(
      'subsurface-diffusion.wgsl',
      'forgeax::engine-subsurface-diffusion',
    ),
  };
  const imports = {
    ...(Object.fromEntries(
      Object.entries(ENGINE_IMPORT_FILES).map(([mod, file]) => [mod, readSource(file)]),
    ) as { [K in keyof typeof ENGINE_IMPORT_FILES]: Promise<string> }),
    'forgeax_ray::screen_reconstruction': SCREEN_PROBE_RECONSTRUCTION_WGSL,
    'forgeax_ray::field_visibility': FIELD_VISIBILITY_BOUNDS_WGSL,
    'forgeax_cloud::layer': entries.cloudLayer.then((file) => file.source),
    'forgeax_cloud::coordinates': density.then(
      ({ imports }) => imports['forgeax_cloud::coordinates'],
    ),
    'forgeax_cloud::medium': density.then(({ imports }) => imports['forgeax_cloud::medium']),
    'forgeax_material::water_deformation_v1': Promise.resolve(waterDeformationAbiSource()),
    [SURFACE_SLOT_MODULE]: readSource('default_standard_surface.wgsl').then(
      projectSurfaceSlotSource,
    ),
  };
  const [resolvedEntries, resolvedImports] = await Promise.all([
    resolveEntries(entries),
    resolveEntries(imports),
  ]);
  return {
    cloudAtmosphere: [
      resolvedEntries.cloudAnalytic,
      resolvedEntries.cloudShadowFilter,
      resolvedEntries.cloudMode0Reconstruct,
      resolvedEntries.cloudMode0Compose,
      ...(await cloudSampled),
    ],
    terrain: await terrainEntries,
    ...resolvedEntries,
    imports: resolvedImports,
  };
}

/** Load package-owned shader entries into the shared Engine input shape. */
export async function loadPackageMaterialShaderEntries(
  packageName: string,
): Promise<EngineShaderFile[]> {
  const require = createRequire(import.meta.url);
  let packageRoot: string;
  try {
    packageRoot = dirname(require.resolve(`${packageName}/package.json`));
  } catch {
    const prefix = '@forgeax/engine-';
    if (!packageName.startsWith(prefix)) return [];
    const workspaceName = packageName.slice(prefix.length);
    let current = process.cwd();
    while (true) {
      const candidate = resolve(current, 'packages', workspaceName);
      if (existsSync(resolve(candidate, 'package.json'))) {
        packageRoot = candidate;
        break;
      }
      const parent = dirname(current);
      if (parent === current) return [];
      current = parent;
    }
  }
  const shaderRoot = resolve(packageRoot, 'src', 'shaders');
  let names: string[];
  try {
    names = await readdir(shaderRoot);
  } catch {
    return [];
  }
  const result: EngineShaderFile[] = [];
  const manifest = JSON.parse(await readFile(resolve(packageRoot, 'package.json'), 'utf8')) as {
    forgeax?: { materialPrograms?: Record<string, Omit<MaterialProgram, 'module'>> };
  };
  for (const name of names.filter((value) => value.endsWith('.wgsl')).sort()) {
    const id = resolve(shaderRoot, name);
    const source = await readFile(id, 'utf8');
    const identifier = extractDefineImportPath(source);
    if (identifier === undefined) continue;
    const declaration = manifest.forgeax?.materialPrograms?.[name];
    const program = declaration === undefined ? undefined : { ...declaration, module: identifier };
    if (program !== undefined)
      assertMaterialAsset({ kind: 'material', passes: [{ name: 'Forward', program }] });
    result.push({
      id,
      source,
      reservedIdentifier: identifier,
      ...(program === undefined ? {} : { program }),
    });
  }
  return result;
}
