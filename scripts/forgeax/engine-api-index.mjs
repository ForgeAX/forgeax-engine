// Generates the game-facing Engine API reference from Engine sources: a short
// directory (`api-index.md`) and one small file per domain (`api/<domain>.md`),
// so an agent reads only the domain its task needs.
//
//   node scripts/forgeax/engine-api-index.mjs                    print every file
//   node scripts/forgeax/engine-api-index.mjs --output <dir>     write <dir>/api-index.md and <dir>/api/*.md
//   node scripts/forgeax/engine-api-index.mjs --check            validate source signatures and sizes
//   node scripts/forgeax/engine-api-index.mjs --check --output <dir>  also check those documents
//
// DOMAINS is the curated allowlist: each section is an export of a public
// `@forgeax/engine/<facade>` and optionally the members to show. Signatures and
// component fields are read from source declarations, so a rename, removal or
// signature change fails `pnpm skills:check` until the reference is regenerated.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Whole reference, all files: rendering entries (Materials.standard/surface/unlit/volume,
// GpuTextures, lights, sky, fog, volumetric fog/clouds, planar/SSR/probe reflections, AO,
// post-processing, instancing), core POD asset contracts (Texture/Sampler/Equirect/Mesh/Submesh/
// VertexAttributeMap), geometry builders/branching/ribbons/scatter/normals/UVs/instancing,
// terrain, water, and playthrough.
export const API_INDEX_MAX_BYTES = 56 * 1024;
// One file is read in a single tool call; keep each well under a context-heavy read.
export const API_FILE_MAX_BYTES = 12 * 1024;
/** The directory file; domain files live beside it under `api/`. */
export const API_INDEX_FILE = 'api-index.md';
/** Sorted JSON ledger classifying intentionally unindexed runtime exports per curated facade. */
export const API_OMISSIONS_FILE = resolve(
  dirname(fileURLToPath(import.meta.url)),
  'api-index-omissions.json',
);

const DOMAINS = [
  {
    id: 'core',
    title: 'Core: imports, results, ECS, plugins, scene, math',
    covers:
      'Result, World/systems/queries, Plugin and Context, GameHost, Transform, vec3/quat, packs',
    sections: [
      [
        'types',
        [
          'ok',
          'err',
          'Result',
          'RenderQueue',
          'MaterialRenderState: cullMode depthWriteEnabled blend',
          'TextureAsset: kind shape format data encoding colorSpace mips',
          'SamplerAsset: *',
          'EquirectAsset: *',
          'MeshAsset: kind vertices indices attributes aabb submeshes',
          'Submesh: *',
          'VertexAttributeMap: position normal uv tangent color uv1',
          '+AssetHandle',
        ],
      ],
      [
        'ecs',
        [
          'World: spawn get set addComponent despawn query insertResource getResource addSystem removeSystem',
          'SystemDescriptor: queries fn after before',
          'SystemToken: name',
          'defineSystem',
          'defineSystemSet',
          'defineSchedule',
          'defineResource',
          'QueryDescriptor: read write with without',
          'QueryRow: entity get mut',
          'defineComponent',
          'TimeResource: delta elapsed',
          '+Time FixedTime Update FixedUpdate EntityHandle',
        ],
      ],
      ['plugin', ['Plugin', 'Context: world assets physics gameHost effect']],
      ['app', ['GameHost: canvas uiRoot assets port gameProjection setPointerLockAllowed']],
      [
        'scene',
        [
          'Transform',
          'worldResolveSceneEntity',
          'sceneEntity',
          'readPresentationWorldMatrix',
          'setTransformLookAt',
          '+Name worldDespawnScene GlobalTransform ChildOf Children PropagateTransforms PropagateTransformsFixed DebugLines debugLines MorphWeights Mobility',
        ],
      ],
      [
        'math',
        [
          'vec3: create add sub scale normalize distance lerp',
          'quat: create fromEuler fromAxisAngle fromLookAt fromUnitVectors multiply slerp',
          'mat4: create compose fromTranslation fromRotation fromScaling',
          'ray: getOrigin getDirection',
          'rng: create',
          'EulerOrder',
          '+vec2 vec4 mat3 euler color box3 curve3 frustum sphere',
        ],
      ],
      ['pack/source', ['definePack', 'definePackageId', 'gpuTextureOutputs', '+AssetGuid']],
    ],
    gotchas: [
      'Import from `@forgeax/engine/<facade>` only, never physical `@forgeax/engine-*` packages. Run one-off CLI snippets via `node --input-type=module -e "..."` (never `tsx -e`, which uses CommonJS resolution and triggers `ERR_PACKAGE_PATH_NOT_EXPORTED` on ESM-only exports).',
      'Use original objects for schedules, systems, sets and resources. Names are diagnostic; resource tokens infer types.',
      'Expected failures return `Result` (`r.ok ? r.value : r.error`, `.unwrap()` throws): World methods (`world.query({ read: [C] }).unwrap()`), asset loads, geometry, pack builds.',
      'Math values are branded `Float32Array`s from `vec3.create(x, y, z)` / `quat.create()` / `mat4.create()`; functions write into `out` and return it (`quat.fromEuler(out, x, y, z, order)` takes radians + order; `mat4.compose(out, t, q, s)` builds `T*R*S`). `Transform` fields are `{ pos, quat, scale }` (NOT `rot`) and accept plain arrays.',
      'Pack output keys (sourceKeys) must match {{pack/guid PACK_SOURCE_KEY_RE}} (lowercase). CPU procedural texture helpers (`textureFrom`, `normalFromHeight`) live in `@forgeax/engine/modeling/bake`; `gpuTextureOutputs` lives in `@forgeax/engine/pack/source`.',
      "Declare every service a plugin reads in `inject` (`inject: ['world', 'assets', 'gameHost']`); add systems inside `ctx.effect` and `yield` their removal. Build plugins (`kind: 'plugin'`, bound in `forge.json#roots.build`) configure app options via `ctx.provide('devkitAppOptions', { water: true })`.",
      "Supported `TextureAsset.format` values include `'rgba8unorm'`, `'rgba8unorm-srgb'`, `'rgba16float'`, `'rgba32float'`; `EquirectAsset` accepts HDR `'rgba16float'`/`'rgba32float'` (`colorSpace: 'linear'`) or LDR `'rgba8unorm'`/`'rgba8unorm-srgb'`.",
    ],
  },
  {
    id: 'render',
    title: 'Rendering',
    covers:
      'Camera, lights, Atmosphere, Fog/VolumetricFog, PlanarReflection/SSR/Probes, Clouds, AO, Materials, GpuTextures, Instances',
    sections: [
      [
        'render',
        [
          'perspective(opts): fov aspect near far autoAspect',
          'orthographic(opts): left right bottom top near far',
          'Camera: clearColor tonemap exposure exposureMode compensationEv minBrightness maxBrightness rates antialias bloom bloomThreshold bloomIntensity',
          'DirectionalLight: direction color useTemperature temperature intensity castShadow cascadeCount mapSize shadowDistance depthBias normalBias shadowFilter shadowIntensity contactShadowLength sourceAngle castCloudShadows',
          'PointLight: color useTemperature temperature intensity range decay sourceRadius sourceLength',
          'PointLightShadow: *',
          'SpotLight: direction color useTemperature temperature intensity range innerConeDeg outerConeDeg castShadow mapSize depthBias normalBias shadowIntensity',
          'RectAreaLight: color useTemperature temperature intensity width height range',
          'Skylight: color intensity equirect cubemapResolution sourceCubemapAngle realTimeCapture cloudAmbientOcclusion',
          'Fog: color mode density heightFalloff maxOpacity near far startDistance cutoffDistance directionalInscatteringLuminance directionalInscatteringExponent directionalInscatteringStartDistance',
          'VolumetricFog: boundsMin boundsMax extinction albedo emission anisotropy maxDistance sampling',
          'Atmosphere: *',
          'VolumetricCloudLayer: material materialInstance enabled bottomMeters thicknessMeters entryLimitMeters traceLimitMeters viewSampleCountScale shadowDistanceMeters',
          'VolumetricCloudRendering: blueNoise timeSeconds distanceToMaxSamplesMeters sampleMinCount mode upsamplingMode',
          'PlanarReflection: normal distance clipBias distortion distanceFadeStartM distanceFadeEndM angleFadeStartDegrees angleFadeEndDegrees captureExtraFovDegrees resolutionScale generateMipmaps updateIntervalFrames',
          'ReflectionProbe: *',
          'ScreenSpaceReflection: *',
          'AmbientOcclusion: enabled radius bias intensity power fadeDistance quality',
          'LensEffects: *',
          'ShadowParticipation: cast receive',
          'Visibility: state',
          'MeshFilter',
          'MeshRenderer: materials',
          'Instances: *',
          'Points: *',
          'Lines: *',
          'Materials.standard(options): baseColor metallic roughness emissive emissiveIntensity baseColorTexture metallicRoughnessTexture normalTexture normalScale normalMapSpace occlusionTexture occlusionStrength emissiveTexture alphaTexture alphaCutoff alphaHash alphaMode twoSidedNormalFlip clearcoat clearcoatRoughness transmission ior thickness attenuationColor attenuationDistance diffuseTransmission diffuseTransmissionColor sheenColor sheenRoughness anisotropyStrength iridescence triplanar planarReflection renderState queue surfaceModule parameters values',
          'Materials.unlit(opts): baseColorTexture alphaTexture alphaCutoff alphaMode blendMode renderState queue',
          'Materials.volume: cloud cloudInstance',
          'Materials: surface instance decal lightFunction postProcess lambert matcap normal srgb',
          'GpuTextures: *',
          '+setActiveCamera getActiveCamera SkyboxBackground ProjectedDecal DepthOfField MotionBlur Outline LensFlare LocalExposure LOCAL_EXPOSURE_INHERIT CapsuleShadow CubeCamera ClippingPlanes DynamicResolution DirectionalShadowFilterValue PointShapeValue PointSizeUnitsValue CAMERA_EXPOSURE_MODE_AUTO CAMERA_EXPOSURE_MODE_MANUAL TONEMAP_FILMIC TONEMAP_NONE ANTIALIAS_INHERIT ANTIALIAS_NONE ANTIALIAS_FXAA ANTIALIAS_SMAA ANTIALIAS_MSAA ANTIALIAS_MSAA_FXAA ANTIALIAS_TAA ANTIALIAS_TEMPORAL_UPSCALER BLOOM_DISABLED BLOOM_ENABLED FogModeValue VisibilityStateValue CanvasTexture',
        ],
      ],
      ['render/authoring', ['+cloudMaterialKind cloudMaterialInstanceKind']],
    ],
    gotchas: [
      '`perspective({ fov, aspect })` uses radians. `Camera.tonemap` defaults to `TONEMAP_FILMIC` (1; `TONEMAP_NONE` = 0 bypasses). `SkyboxBackground`/`Skylight` take HDR equirects; `DirectionalLight.direction` is ray dir.',
      "Auto exposure (`CAMERA_EXPOSURE_MODE_AUTO` / `perspective({ exposure: { kind: 'auto' } })`) meters `[minBrightness, maxBrightness]` at `rates` EV/s + `compensationEv` (`+1.0 EV`); `exposure` is then the fallback multiplier.",
      'Light units: `PointLight` / `SpotLight` `intensity` is candela (`I/d^2` at `d` m); `DirectionalLight` is illuminance. `Camera.bloom`: `BLOOM_DISABLED`/`BLOOM_ENABLED`, `bloomIntensity` `0.09`, `bloomThreshold` `-1` all.',
      '`Atmosphere` draws sky+sun opposite `DirectionalLight.direction`; keep `Fog.color` black (scatters sky/sun); `Skylight` w/o `equirect` scales sky by `intensity`.',
      "Transparency: `baseColor` alpha + `renderState: { blend, depthWriteEnabled: false }` + `queue: RenderQueue.Transparent`. `triplanar` conflicts with `normalMapSpace: 'object'`, `alphaCutoff > 0`, `alphaHash`, ext textures.",
      '`SpotLight`: `Transform` pos + world `direction` (half-deg). `Instances.transforms`: col-major `Float32Array(16*n)`; blended meshes need `ShadowParticipation { cast: true }`.',
      '`Materials.surface` runs inline WGSL; `Materials.standard({ surfaceModule, parameters, values })` loads cooked WGSL. `GpuTextures.bakePbr`/`pbrBindings` bake PBR/cutout maps; `bakeStudioEnvironment` bakes studio IBL.',
      '`Materials.volume.cloud({ source, parameters })` cooks `evaluateVolume(ctx: VolumeContext, p: VolumeParameters, density: vec4f) -> VolumeSample` (`cloudMaterialKind`; presets in `EngineContent.clouds`).',
    ],
  },
  {
    id: 'geometry',
    title: 'Geometry and runtime assets',
    covers:
      'sync zero-WASM primitives, Platonic polyhedra, TRS/between transforms, batching, vertex layout, AssetRegistry',
    sections: [
      [
        'geometry',
        [
          'createBoxGeometry',
          'createSphereGeometry',
          'createPlaneGeometry',
          'createRingGeometry',
          'createCircleGeometry',
          'createCylinderGeometry',
          'createCapsuleGeometry',
          'createConeGeometry',
          'createTorusGeometry',
          'transformGeometry',
          'composeTrsMatrix',
          'composeBetweenMatrix',
          'GeometryTransformTRS: *',
          'orientGeometryBetween',
          'OrientGeometryBetweenOptions: *',
          'GeometryBatcher: add addTransformed addBetween build keys count clear',
          'InstanceBatcher: add addBetween build count clear',
          'mergeGeometries',
          'createMeshBuilder',
          'MeshBuilder: *',
          'meshFromInterleaved',
          'meshAttributeWindow',
          'copyMeshAttributeStorage',
          'geometryError',
          'readMeshTriangles',
          'withVertexColor',
          'withVertexColors',
          'buildMeshCollision',
          'PROCEDURAL_FLOATS_PER_VERTEX',
          '+createIcosahedronGeometry createDodecahedronGeometry createOctahedronGeometry createTetrahedronGeometry createEdgesGeometry createDecalGeometry createWireframeGeometry bakeClothSurface Vec2Point Vec3Point',
        ],
      ],
      [
        'assets-runtime',
        [
          'AssetRegistry: load create release instantiate read update replace writeRange copy',
          'MeshRange',
        ],
      ],
    ],
    gotchas: [
      'Orientation & units: `createPlaneGeometry` is XY (`+Z` normal; rotate `-Math.PI / 2` on X for XZ ground). For extrusions, sweeps, revolutions, bevels, booleans, auto-UVs, branching skeletons, ribbons, parametric grids, scatter, and normal transfer, use `@forgeax/engine/modeling`.',
      'Pack or runtime: build-time assets live in `.pack.ts` (`AssetGuid.derive(packageId, sourceKey)` + `assets.load`). Play-time meshes use `assets.create(mesh)` (bind then `release`); edit vertices via `writeRange` or `replace`.',
      'Multi-part: batch with `GeometryBatcher`, `InstanceBatcher`, `transformGeometry` (`{ pos, quat | euler, scale }`), `orientGeometryBetween`, `mergeGeometries`, `createMeshBuilder`, or `@forgeax/engine/modeling`. Keep procedural variation deterministic via `seed` / `rng.create(seed)`.',
    ],
  },
  {
    id: 'modeling',
    title: 'Modeling: composable Solid, foliage/surface helpers, /edit legacy, recipes, and bake',
    covers:
      'loadModeling/modelingScope (Solid), ribbons/branching/grids/frames/scatter/normal transfer, /edit (model/sel/rig), NURBS, recipes, bakeMaps',
    sections: [
      [
        'modeling',
        [
          'loadModeling',
          'modelingScope',
          'Modeling: *',
          'Solid: *',
          'FaceDir',
          'SolidNormalMode',
          'SolidRadialOptions: segments heightSegments openEnded',
          'SolidTorusOptions: ringSegments sectionSegments',
          'SolidExtrudeOptions: axis steps bevel bevelSegments',
          'SolidRevolveOptions: axis angleDeg segments closed',
          'SolidSweepOptions: capped profileScale twistDeg endProfile rail frameMode',
          'SolidLoftOptions: closed capped height',
          'SolidSmoothAddOptions: radius voxelSize band',
          'SolidUnwrapUvOptions: mode strategy method pins seams',
          'SolidFinishOptions: materials',
          'SolidArraySpec',
          'projectBoxUvs',
          'createRibbonGeometry',
          'createParametricGridGeometry',
          'generateBranchSkeleton',
          'buildBranchSkeletonGeometry',
          'generatePhyllotaxisFrames',
          'generatePolylineFrames',
          'samplePoissonDisk2D',
          'scatterOnMesh',
          'scatterOnLobeField',
          'recomputeNormals',
          'withNormals',
          'transferRadialNormals',
          'transferLobeFieldNormals',
          'transferNormalsFromMesh',
          'bakeColorRamp',
          'displaceGeometry',
          'remapBoxFaceUvs',
          '+SolidPlacementOptions SolidProfile2DOptions SolidPath3DOptions SolidCsgOptions SolidBevelOptions SolidInsetOptions SolidExtrudeFaceOptions SolidShellOptions SolidRemeshOptions SolidSimplifyOptions SolidMeshExportOptions ParametricGridSample ParametricGridOptions branchAnchorToMat4 branchAnchorToTrs placementFrameToMat4 placementFrameToTrs surfaceFrameToMat4 surfaceFrameToTrs',
        ],
      ],
      [
        'modeling/edit',
        [
          'model',
          'loadModelingKernel',
          'loadModelingFull',
          'loadModelingKernelPoly',
          '+Model sel path rig region2d sketch Rig Selector batchMeshDeliveryParts modelingCorePlugin CANONICAL_UV_SCALE_UNIT resolveMetersPerUv resolveUvPerMeter',
        ],
      ],
      [
        'modeling/surface',
        [
          'blendSurfaces',
          'splitAlong',
          'checkSurfaceQuality',
          '+nurbs resolveLayout subdivisionLimit',
        ],
      ],
      [
        'modeling/recipes',
        [
          'arrayGeometry',
          'buildPipeNetwork',
          'addSupportLoops',
          'cutPanelLine',
          'growStrands',
          'buildLowpoly',
          '+extrudeDrawingContour intersectThreeView validateMesh',
        ],
      ],
      [
        'modeling/bake',
        [
          'bakeMaps',
          'textureFrom',
          'normalFromHeight',
          'proceduralMaterials',
          '+bakeLowpoly normalTexture decalTexture mipChain',
        ],
      ],
    ],
    gotchas: [
      "Composable `Solid` path (preferred): `await loadModeling()` loads the unified `modeling_kernel.wasm` carrier (shared singleton with `loadModelingFull()`; `loadModelingKernelPoly()` remains the slim published `runtime-poly` contract with `Solid` C-ABI). Wrap work in `modelingScope((m) => ...)`; `m.torus(R, r, { ringSegments, sectionSegments })` defaults to XY (`rot:[90,0,0]` for XZ; `ringSegments`=major ring, `sectionSegments`=minor tube; keep both `>=16`); apply `rotate()` after semantic `bevel()`/`inset()`; `smooth` and `weighted` both split at `sharpAngleDeg: 40`; `vertical` selects vertical edges on `bevel` vs `|n.y|` caps on face ops; use `boxUvs({ scale, unit: 'metersPerUv' })` (or `unwrapUvs({ strategy })` with no silent fallback) after `m.join()`.",
      "Zero-WASM foliage helpers (root `@forgeax/engine/modeling`): `createRibbonGeometry` (`+Y`, `pivot:'base'|'center'|'top'`, `droop` rad, `crossCount:1|2|3`); `buildBranchSkeletonGeometry` `rootFlare`/`collarFlare>=1`; pair transferred normals with `twoSidedNormalFlip: false`.",
      'Legacy `@forgeax/engine/modeling/edit` (`model()`/`sel`/`rig`): `*.pack.ts` returns `m.finish({ key })`; browser/Worker calls `await loadModelingFull()` (full) or `await loadModelingKernelPoly()` (poly), then `m.toMesh().unwrap().mesh`.',
      'Topology edits clear UVs on newly created faces: run `unwrapUvs()` (or legacy `m.uv.*`) last. Selectors (`sel.*`) re-evaluate every op; empty selections fail closed with `model-selection-empty`.',
    ],
  },
  {
    id: 'gameplay',
    title: 'Gameplay: input, picking, physics, animation, audio, VFX, UI, state, navigation',
    covers:
      'InputSnapshot, viewportToWorld/pick, RigidBody/Collider/PhysicsWorld, AnimationPlayer, AudioSource, mountUi',
    sections: [
      ['input', ['INPUT_SNAPSHOT_RESOURCE_KEY', 'InputSnapshot: keyboard mouse']],
      [
        'runtime/picking',
        [
          'viewportToWorld',
          'pick',
          'PickHit: *',
          '+pickTriangle pickVertex Pickable PointerTargets',
        ],
      ],
      [
        'physics',
        [
          'RigidBody: type mass linearDamping gravityScale lockRotation',
          'RigidBodyTypeValue',
          'Collider: shape halfExtents radius halfHeight friction isSensor',
          'ColliderShapeValue',
          'CharacterController: snapToGroundDist grounded',
          'PhysicsWorld: raycast moveAndSlide teleport applyBodyImpulse setBodyMotion',
          '+PhysicsWorldResource PhysicsSync PhysicsSimulation',
        ],
      ],
      [
        'animation',
        [
          'AnimationPlayer: clips times speeds looping',
          'bindAnimationTargets',
          'deriveAnimationTargetId',
          '+AnimationLod createIKSolver createBlendSpace1D createBlendSpace2D',
        ],
      ],
      [
        'audio',
        [
          'AudioSource: clip playing loop volume spatialBlend bus',
          '+AudioListener audioPlugin createSoundCuePlayer',
        ],
      ],
      ['vfx', ['ParticleEffectPlayer: effect playing seed timeScale']],
      [
        'ui',
        [
          'mountUi',
          'mountUi(options): root layer onAction',
          'UiInstance: host dispose',
          '+inspectUi',
        ],
      ],
      ['geometry/navmesh', ['createNavigationMesh']],
      ['scene/path', ['preparePath', 'advancePathDistance']],
    ],
    gotchas: [
      'Screen to ground: `viewportToWorld` (canvas pixels, top-left origin, after transform propagation) returns a world ray; solve `origin.y + t * dir.y = 0` for the ground. `pick` returns the nearest entity AABB hit.',
      'Input: in a system read `world.getResource(INPUT_SNAPSHOT_RESOURCE_KEY)`; `mouse.position` (canvas pixels, hover) may be `undefined`.',
    ],
  },
  {
    id: 'play',
    title: 'Playthrough scripts: PlayContext',
    covers: '`project play` script helper: keyboard, mouse, state reads, game time, screenshots',
    sections: [
      [
        'devkit',
        [
          'PlayContext: *',
          'PlayPoint',
          'PlayWaitOptions: *',
          'PlayAdvanceOptions: *',
          'PlayStepOptions: *',
          'PlayScreenshot: *',
        ],
      ],
    ],
    gotchas: [
      "Default-export `async (play) => ...` typed with `/** @param {import('@forgeax/engine/devkit').PlayContext} play */`; run `forgeax project play <script> --json` (`forgeax help project play --json` lists helpers). With `forgeax dev start` running, `--session` reuses that owner's page.",
      'Points are canvas-normalized (`[0, 0]` top-left, `[1, 1]` bottom-right). Under pointer lock read `movementDelta`, never `position`; `mouse.look(dx, dy)` and right-button `mouse.drag` emit pixel `movementDelta`. Cursor-aimed games call `gameHost.setPointerLockAllowed(false)`.',
      "`state(read)` and `waitFor(predicate, { read, timeoutMs })` query `gameHost.gameProjection.registerRead({ id, read })` (`read` defaults to the sole projection). `advance(seconds)` steps game time without wall wait. `step(name, run, { setup })` reports `detail.rerun` (`--from <step>`) or `detail.setupHint`; `--from` / `--steps a..b` run the first step's `setup(play)`. `--time-scale <n>` locks fixed 1/60 s frames (<= n game s/wall s), advancing only in `wait`, `hold`, `waitFor`, `press` and `click` (predicates poll every 3 frames).",
      '`screenshot(name)` captures canvas + DOM UI (`warnings` cover script usage only, so inspect the PNG). `press` and `click` hold for 3 Engine frames.',
      '`--release` runs against `forgeax project build` (`--dist <dir>`) in real time as final acceptance. `state`/`waitFor`/hold predicates work on shipped builds; guard `advance` with `play.release`. External host requests fail in `externalRequests`.',
    ],
  },
  {
    id: 'water',
    title: 'Water: zones, bodies, waves, materials',
    covers:
      'WaterZoneSourceInput, WaterBodySourceInput, WaterWaveSetSourceInput, buildWaterPackOutputs, createWaterMaterialAsset, createWaterMaterialFamilyClosure, WaterContent, appWater',
    sections: [
      [
        'water',
        [
          'WaterZoneSourceInput: kind extentM farExtentM farMaterialGuid farOwnerBodyGuid farWaterLevelM tileSizeM tessellationFactor lodScale waterInfo',
          'WaterBodySourceInput: kind type zoneGuid waveSetGuid baseHeightM fixedWaterDepthM oceanExtentM spline surfaceMaterialGuid underwaterPostProcessMaterialGuid flags collision materialOverrides staticSwitches',
          'WaterWaveSetSourceInput: kind waveSource maxWaveHeightM timeSource',
          'WaterSplinePointInput: positionM widthM depthM velocityMPerSec',
          'buildWaterPackOutputs',
          'createWaterMaterialAsset',
          'createWaterMaterialFamilyClosure',
          'stepWaterBuoyancy',
          'WaterSystem: queryBody',
          '+WaterZoneInstance WaterBodyInstance WaterTerrainProvider WaterExclusionVolume WATER_SCENE_COMPONENTS SIMPLE_GERSTNER_WAVE_GENERATOR_ID SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION WATER_OCEAN_PARAMETERS WATER_LAKE_PARAMETERS WATER_RIVER_PARAMETERS',
        ],
      ],
      ['water/content', ['+WaterContent']],
      ['water/scene', ['waterScenePlugin', 'inspectWaterScene']],
      ['water/render', ['inspectWaterRenderCapabilities']],
      ['water/app', ['appWater: plugin kernel receivedWorld']],
    ],
    gotchas: [
      'DevKit auto-enables `appWater` when source or Packs reference `@forgeax/engine/water` (zero cost otherwise; opt out with `devkitAppOptions: { water: false }`).',
      "Standalone pools, fountains, or stepped basins bind `assets.create(createWaterMaterialAsset({ kind: 'custom', overrides }))` directly on `MeshRenderer` (no `WaterZone`/`WaterBody`/pack needed).",
      'For waves, rivers, foam, underwater, or buoyancy: cook `WaterZoneSourceInput`/`WaterWaveSetSourceInput`/`WaterBodySourceInput` via `buildWaterPackOutputs` (`sceneComponents: WATER_SCENE_COMPONENTS` for Pack scenes) with `"@forgeax/engine/content"` in `forge.json`.',
      '`ocean` omits `spline` (or passes an island cutout); `lake` needs closed `spline` (>=3 pts); `river` needs open `spline` with `{ positionM, widthM, depthM, velocityMPerSec }`.',
    ],
  },
  {
    id: 'terrain',
    title: 'Terrain: heightfields, splat layers, queries, and scatter',
    covers:
      'Terrain component, slope/height splat weights, triplanar/macro layers, world surface queries, scatterOnTerrain',
    sections: [
      [
        'terrain',
        [
          'Terrain: asset lod0Diameter forcedLod',
          'terrainWeightsFromSlopeHeight',
          'TerrainSlopeHeightRule: *',
          'terrainHeight',
          'terrainNormal',
          'terrainSlope',
          'terrainLayerWeights',
          'terrainSampleWorld',
          'TerrainWorldSample: *',
          'scatterOnTerrain',
          'TerrainScatterOptions: *',
          'TerrainScatterPlacement: *',
          'terrainHeightfield',
          '+validateTerrain terrainSampleHeight',
        ],
      ],
    ],
    gotchas: [
      "Create via `assets.create({ kind: 'terrain', columns, rows, spacing, subsectionVertices, heights, weights, layers, surfaceWgsl?, surfaceParams? })` (`subsectionVertices` power-of-two `2..128`; `Transform` translation-only).",
      "`layers[]`: `{ material, blend: 'weight'|'height'|'alpha', period?, projection?: 'planar' | 'triplanar', triplanarSharpness?, macroPeriod?, macroVariation? }` (`triplanar` fixes steep cliffs; `macro*` breaks tiling).",
      'Optional `surfaceWgsl` declares `fn evaluate_terrain_surface(in: TerrainSurfaceInput, base: TerrainSurface) -> TerrainSurface` (runs post-blend on WebGPU & WebGL2; `in` has `worldPos`/`localPos`/`geomNormal`/`slope`/`viewDir`/`time`/`params` + `terrainLayerWeight(in, idx)`).',
      'Section LOD stitches borders crack-free automatically (`forcedLod >= 0` locks LOD; `lod0Diameter` scales distance); `terrainSampleWorld` & `scatterOnTerrain` feed `InstanceBatcher.add`.',
    ],
  },
];

// `{{facade name}}` / `{{facade name.member}}` expands to the generated code span.
const REFERENCE = /\{\{(\S+) (\S+)\}\}/g;

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(resolve(root, 'package.json'));
const ts = require('typescript');

function facadeSource(directory, subpath) {
  const manifestPath = resolve(root, 'packages', directory, 'package.json');
  if (!existsSync(manifestPath)) return undefined;
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const entry = manifest.exports?.[subpath === undefined ? '.' : `./${subpath}`];
  const types = typeof entry === 'string' ? entry : entry?.types;
  if (typeof types !== 'string') return undefined;
  const file = resolve(
    root,
    'packages',
    directory,
    types.replace(/^\.\/dist\//, 'src/').replace(/\.d\.ts$/, '.ts'),
  );
  return existsSync(file) ? file : undefined;
}

function facadeEntry(facade) {
  const [directory, subpath] = facade.split('/');
  const file = facadeSource(directory, subpath);
  if (file === undefined)
    throw new Error(`api-index: no source entry for @forgeax/engine/${facade}`);
  return file;
}

function createProgram(entries) {
  const options = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    noEmit: true,
    types: [],
  };
  const host = ts.createCompilerHost(options);
  // Engine packages resolve to their sources (the same files their dist mirrors).
  host.resolveModuleNameLiterals = (literals, containing) =>
    literals.map(({ text }) => {
      const engine = /^@forgeax\/(?:engine[-/])?([a-z0-9-]+)(?:\/(.+))?$/.exec(text);
      if (engine === null) return ts.resolveModuleName(text, containing, options, host);
      const file = facadeSource(engine[1], engine[2]);
      return { resolvedModule: file && { resolvedFileName: file, extension: ts.Extension.Ts } };
    });
  return ts.createProgram({ rootNames: entries, options, host });
}

const normalize = (source) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\breadonly /g, '')
    .replace(/import\('[^']+'\)\./g, '')
    .replace(/([([{<]) /g, '$1')
    .replace(/,? ([)\]}>])/g, (_match, close) => (close === '}' ? ' }' : close))
    .replace(/;? }/g, ' }')
    .trim();

const textOf = (node) => (node === undefined ? undefined : normalize(node.getText()));

function renderParameter(parameter) {
  const optional = parameter.questionToken !== undefined || parameter.initializer !== undefined;
  const name = `${parameter.dotDotDotToken ? '...' : ''}${parameter.name.getText()}${optional ? '?' : ''}`;
  return parameter.type === undefined ? name : `${name}: ${textOf(parameter.type)}`;
}

function renderSignature(node) {
  const typeParameters = node.typeParameters
    ? `<${node.typeParameters.map((parameter) => parameter.name.text).join(', ')}>`
    : '';
  const result = node.type === undefined ? '' : `: ${textOf(node.type)}`;
  return `${typeParameters}(${node.parameters.map(renderParameter).join(', ')})${result}`;
}

const isSignature = (node) =>
  ts.isFunctionDeclaration(node) ||
  ts.isMethodDeclaration(node) ||
  ts.isMethodSignature(node) ||
  ts.isArrowFunction(node) ||
  ts.isFunctionExpression(node) ||
  ts.isFunctionTypeNode(node);

// Overloaded functions show their first overload signature, not the implementation.
function signatureNodes(declarations) {
  const signatures = declarations.filter(isSignature);
  const overloads = signatures.filter((node) => node.body === undefined || !isImplementation(node));
  return overloads.length > 0 ? overloads : signatures;
}

function isImplementation(node) {
  return (
    (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.body !== undefined
  );
}

function functionLike(declaration) {
  if (isSignature(declaration)) return declaration;
  const value = declaration.initializer ?? declaration.type;
  if (value === undefined) return undefined;
  const inner =
    ts.isAsExpression(value) || ts.isSatisfiesExpression(value) ? value.expression : value;
  return isSignature(inner) ? inner : undefined;
}

function renderFunction(name, declarations) {
  const nodes = signatureNodes(declarations.map((node) => functionLike(node) ?? node));
  if (nodes.length === 0 || !nodes.every(isSignature)) return undefined;
  const more = nodes.length - 1;
  const note = more === 0 ? '' : ` /* +${more} overload${more === 1 ? '' : 's'} */`;
  return `${name}${renderSignature(nodes[0])}${note}`;
}

const SCHEMA_HELPER_TYPES = new Map([
  ['cf32', 'f32'],
  ['cf64', 'f64'],
  ['cu32', 'u32'],
  ['ci32', 'i32'],
  ['cbool', 'bool'],
  ['cvec3', 'array<f32, 3>'],
  ['cvec4', 'array<f32, 4>'],
]);

function formatComponentField(kind, fallback, codes) {
  const literal =
    fallback !== undefined &&
    (/^[-\w.'"]{1,12}$|^\[[-\d., ]{1,24}\]$/.test(fallback) ||
      (codes !== undefined && fallback.startsWith(`${codes}.`)));
  return `${kind}${codes === undefined ? '' : ` ${codes}`}${literal ? ` = ${fallback}` : ''}`;
}

function resolveSchemaHelperField(initializer, checker) {
  const helper = initializer.expression.getText();
  const kind = SCHEMA_HELPER_TYPES.get(helper);
  if (kind === undefined) return undefined;
  let fallback;
  if (helper === 'cvec3' || helper === 'cvec4') {
    fallback = `[${initializer.arguments.map((arg) => arg.getText()).join(', ')}]`;
  } else {
    const arg = initializer.arguments[0];
    const resolved =
      arg !== undefined && ts.isIdentifier(arg) && checker !== undefined
        ? literalOf(checker.getTypeAtLocation(arg))
        : undefined;
    fallback = resolved ?? arg?.getText();
  }
  return formatComponentField(kind, fallback, undefined);
}

function defineComponentFields(declaration, checker) {
  const call = declaration.initializer;
  if (call === undefined || !ts.isCallExpression(call)) return undefined;
  if (!/(^|\.)defineComponent$/.test(call.expression.getText())) return undefined;
  const schema = call.arguments[1];
  if (schema === undefined || !ts.isObjectLiteralExpression(schema)) return undefined;
  const fields = new Map();
  for (const property of schema.properties) {
    if (!ts.isPropertyAssignment(property)) continue;
    if (ts.isCallExpression(property.initializer)) {
      const rendered = resolveSchemaHelperField(property.initializer, checker);
      if (rendered !== undefined) fields.set(property.name.getText(), rendered);
      continue;
    }
    if (!ts.isObjectLiteralExpression(property.initializer)) continue;
    const attributes = new Map(
      property.initializer.properties
        .filter(ts.isPropertyAssignment)
        .map((attribute) => [attribute.name.getText(), attribute.initializer]),
    );
    const type = attributes.get('type');
    const fallback = attributes
      .get('default')
      ?.getText()
      .replace(/^new Float32Array\((.*)\)$/s, '$1');
    // An enum field names the object of its codes: `mode: enum FogModeValue = FogModeValue.exp`.
    const labels = attributes.get('labels');
    const codes = labels !== undefined && ts.isIdentifier(labels) ? labels.text : undefined;
    const kind = type ? type.getText().replace(/^'|'$/g, '') : 'unknown';
    fields.set(property.name.getText(), formatComponentField(kind, fallback, codes));
  }
  return fields;
}

/** Longest enum-like object listed with its values. */
const ENUM_TEXT_MAX = 96;

/** `1`, `'name'` or `true` for a literal type, else undefined. */
function literalOf(type) {
  if (type.isNumberLiteral()) return String(type.value);
  if (type.isStringLiteral()) return `'${type.value}'`;
  if (type.flags & ts.TypeFlags.BooleanLiteral) return type.intrinsicName;
  return undefined;
}

class ApiIndexBuilder {
  constructor(facades) {
    this.program = createProgram(facades.map(facadeEntry));
    this.checker = this.program.getTypeChecker();
    this.exports = new Map();
    for (const facade of facades) {
      const module = this.checker.getSymbolAtLocation(
        this.program.getSourceFile(facadeEntry(facade)),
      );
      this.exports.set(
        facade,
        new Map(this.checker.getExportsOfModule(module).map((symbol) => [symbol.name, symbol])),
      );
    }
  }

  /**
   * The value of an exported constant typed as a literal (`= 1`) or as an object of number
   * literals (`= { exp: 0, exp2: 1 }`), so enum codes appear beside their names.
   */
  constantValue(symbol) {
    if (!(symbol.flags & ts.SymbolFlags.BlockScopedVariable)) return undefined;
    const type = this.checker.getTypeOfSymbol(symbol);
    const literal = literalOf(type);
    if (literal !== undefined) return literal;
    const properties = type.getProperties();
    if (properties.length === 0 || type.getCallSignatures().length > 0) return undefined;
    const entries = properties.map((property) => {
      const value = this.checker.getTypeOfSymbol(property);
      return value.isNumberLiteral() ? `${property.name}: ${value.value}` : undefined;
    });
    if (entries.some((entry) => entry === undefined)) return undefined;
    const text = `{ ${entries.join(', ')} }`;
    return text.length <= ENUM_TEXT_MAX ? text : undefined;
  }

  resolve(facade, name) {
    const symbol = this.exports.get(facade)?.get(name);
    if (symbol === undefined)
      throw new Error(`api-index: @forgeax/engine/${facade} has no export ${name}`);
    return symbol.flags & ts.SymbolFlags.Alias ? this.checker.getAliasedSymbol(symbol) : symbol;
  }

  members(target) {
    if (!('escapedName' in target)) {
      const value = ts.isPropertyAssignment(target) ? target.initializer : undefined;
      const object = value && (ts.isAsExpression(value) ? value.expression : value);
      if (
        object &&
        ts.isObjectLiteralExpression(object) &&
        object.properties.every((property) => !ts.isSpreadAssignment(property))
      ) {
        return new Map(object.properties.map((property) => [property.name.getText(), property]));
      }
      const type = this.checker.getTypeAtLocation(target);
      return new Map(type.getProperties().map((member) => [member.name, member]));
    }
    const symbol = target;
    const declaration = symbol.declarations?.[0];
    if (symbol.flags & ts.SymbolFlags.ValueModule && declaration && ts.isSourceFile(declaration)) {
      return new Map(
        this.checker.getExportsOfModule(symbol).map((member) => [member.name, member]),
      );
    }
    if (declaration && ts.isVariableDeclaration(declaration)) {
      const value = declaration.initializer;
      const object = value && (ts.isAsExpression(value) ? value.expression : value);
      if (
        object &&
        ts.isObjectLiteralExpression(object) &&
        object.properties.every((property) => !ts.isSpreadAssignment(property))
      ) {
        return new Map(object.properties.map((property) => [property.name.getText(), property]));
      }
    }
    const type =
      symbol.flags & ts.SymbolFlags.Type
        ? this.checker.getDeclaredTypeOfSymbol(symbol)
        : this.checker.getTypeOfSymbol(symbol);
    return new Map(type.getProperties().map((member) => [member.name, member]));
  }

  resolvePath(facade, path) {
    const parts = path.split('.');
    let current = this.resolve(facade, parts[0]);
    for (let i = 1; i < parts.length; i++) {
      const next = this.members(current).get(parts[i]);
      if (next === undefined)
        throw new Error(
          `api-index: ${facade} ${parts.slice(0, i).join('.')} has no member ${parts[i]}`,
        );
      current = next;
    }
    return current;
  }

  memberDeclarations(member) {
    if ('escapedName' in member) return member.declarations ?? [];
    if (ts.isShorthandPropertyAssignment(member)) {
      return this.checker.getShorthandAssignmentValueSymbol(member)?.declarations ?? [];
    }
    if (ts.isPropertyAssignment(member)) {
      const target = ts.isIdentifier(member.initializer)
        ? this.checker.getSymbolAtLocation(member.initializer)
        : undefined;
      return target?.declarations ?? [member];
    }
    return [member];
  }

  renderMember(name, member) {
    const declarations = this.memberDeclarations(member);
    const optional =
      declarations[0]?.questionToken !== undefined ||
      ('flags' in member && Boolean(member.flags & ts.SymbolFlags.Optional));
    const label = `${name}${optional ? '?' : ''}`;
    const signature = renderFunction(label, declarations);
    if (signature !== undefined) return signature;
    const declaration = declarations[0];
    if (declaration?.type !== undefined) return `${label}: ${textOf(declaration.type)}`;
    if ('escapedName' in member) {
      const renderedType = normalize(
        this.checker.typeToString(
          this.checker.getTypeOfSymbol(member),
          undefined,
          ts.TypeFormatFlags.NoTruncation,
        ),
      );
      if (renderedType) return `${label}: ${renderedType}`;
    }
    const value = declaration?.initializer;
    return value === undefined ? name : `${name}: ${textOf(value)}`;
  }

  // `fn(param)` / `fn.member(param)` lists properties of a parameter whose type is not exported.
  parameterMembers(facade, path) {
    const [, name, member, parameterName] = /^(\w+)(?:\.(\w+))?\((\w+)\)$/.exec(path) ?? [];
    if (name === undefined) return undefined;
    const symbol = this.resolve(facade, name);
    const owner = member === undefined ? symbol : this.members(symbol).get(member);
    if (owner === undefined)
      throw new Error(`api-index: ${facade} ${name} has no member ${member}`);
    const parameter = signatureNodes(
      this.memberDeclarations(owner).map((node) => functionLike(node) ?? node),
    )
      .flatMap((node) => node.parameters ?? [])
      .find((node) => node.name.getText() === parameterName);
    if (parameter === undefined) throw new Error(`api-index: ${facade} ${path} has no parameter`);
    const type = this.checker.getTypeAtLocation(parameter);
    const properties = new Map();
    for (const part of type.isUnion() ? type.types : [type]) {
      for (const property of part.getProperties()) {
        if (property.declarations?.[0]?.type?.kind === ts.SyntaxKind.NeverKeyword) continue;
        if (!properties.has(property.name)) properties.set(property.name, property);
      }
    }
    return { members: properties };
  }

  // Selected members render as one TypeScript-like body; `...` marks an abridged list.
  renderMembers(facade, name, memberList) {
    const parameter = this.parameterMembers(facade, name);
    const target = parameter ? undefined : this.resolvePath(facade, name);
    const declarations = target && 'escapedName' in target ? (target.declarations ?? []) : [];
    const members = parameter?.members ?? this.members(target);
    const fields = declarations
      .map((declaration) => defineComponentFields(declaration, this.checker))
      .find((value) => value !== undefined);
    const available = fields ?? members;
    const wanted = memberList === '*' ? [...available.keys()] : memberList.split(' ');
    const rendered = wanted.map((memberName) => {
      if (fields?.has(memberName)) return `${memberName}: ${fields.get(memberName)}`;
      const member = members.get(memberName);
      if (member === undefined)
        throw new Error(`api-index: ${facade} ${name} has no member ${memberName}`);
      return this.renderMember(memberName, member);
    });
    const abridged =
      wanted.length < [...available.keys()].filter((key) => !key.startsWith('#')).length;
    return { fields, rendered, abridged };
  }

  renderItem(facade, spec) {
    if (spec.startsWith('+')) {
      const names = spec.slice(1).trim().split(' ');
      const listed = names.map((name) => {
        const value = this.constantValue(this.resolve(facade, name));
        return `\`${name}${value === undefined ? '' : ` = ${value}`}\``;
      });
      return `Also: ${listed.join(', ')}`;
    }
    const [name, memberList] = spec.split(/:\s*/, 2);
    if (memberList === undefined) return this.renderWhole(name, this.resolve(facade, name));
    const { fields, rendered, abridged } = this.renderMembers(facade, name, memberList);
    const body = `${rendered.join('; ')}${abridged ? '; ...' : ''}`;
    return `\`${name} { ${body} }\`${fields ? ' component' : ''}`;
  }

  renderWhole(name, symbol) {
    const declarations = symbol.declarations ?? [];
    const signatures = renderFunction(name, declarations);
    if (signatures !== undefined) return `\`${signatures}\``;
    const fields = declarations
      .map((declaration) => defineComponentFields(declaration, this.checker))
      .find((value) => value !== undefined);
    if (fields !== undefined) {
      const body = [...fields].map(([field, type]) => `${field}: ${type}`).join('; ');
      return `\`${name} {${body === '' ? '' : ` ${body} `}}\` component`;
    }
    const declaration = declarations.find((node) => !ts.isSourceFile(node)) ?? declarations[0];
    if (declaration === undefined) throw new Error(`api-index: ${name} has no declaration`);
    return `\`${this.renderDeclaration(name, declaration)}\``;
  }

  renderDeclaration(name, declaration) {
    if (ts.isTypeAliasDeclaration(declaration)) {
      const parameters = declaration.typeParameters
        ? `<${declaration.typeParameters.map((node) => textOf(node)).join(', ')}>`
        : '';
      return `type ${name}${parameters} = ${textOf(declaration.type)}`;
    }
    if (ts.isVariableDeclaration(declaration)) {
      if (declaration.type !== undefined) return `${name}: ${textOf(declaration.type)}`;
      if (declaration.initializer !== undefined) {
        return `${name} = ${textOf(declaration.initializer).replace(/ as const$/, '')}`;
      }
    }
    if (ts.isInterfaceDeclaration(declaration) || ts.isClassDeclaration(declaration)) {
      throw new Error(`api-index: ${name} needs an explicit member list`);
    }
    return name;
  }

  renderReference(facade, path) {
    const [name, member] = path.split('.');
    if (member === undefined) return this.renderWhole(name, this.resolve(facade, name));
    const target = this.members(this.resolve(facade, name)).get(member);
    if (target === undefined)
      throw new Error(`api-index: ${facade} ${name} has no member ${member}`);
    return `\`${name}.${this.renderMember(member, target)}\``;
  }
}

/** Domain file path relative to the directory file. */
export const apiDomainFile = (id) => `api/${id}.md`;

/** Every file of the reference, relative to its directory. */
export const API_REFERENCE_FILES = [API_INDEX_FILE, ...DOMAINS.map(({ id }) => apiDomainFile(id))];

function buildApiContext(domains) {
  const referenced = domains.flatMap(({ gotchas }) =>
    gotchas.flatMap((text) => [...text.matchAll(REFERENCE)].map((match) => match[1])),
  );
  return new ApiIndexBuilder([
    ...new Set([
      ...domains.flatMap(({ sections }) => sections.map(([facade]) => facade)),
      ...referenced,
    ]),
  ]);
}

function parseSectionCoverage(items) {
  const topLevel = new Set();
  const dotted = new Map();
  const memberSpecs = new Map();
  for (const spec of items) {
    if (spec.startsWith('+')) {
      for (const token of spec.slice(1).trim().split(/\s+/)) {
        if (token) topLevel.add(token);
      }
      continue;
    }
    const [headRaw, memberList] = spec.split(/:\s*/, 2);
    const head = headRaw.replace(/\([^)]*\)$/, '').trim();
    const dot = head.indexOf('.');
    if (dot > 0) {
      const owner = head.slice(0, dot);
      const member = head.slice(dot + 1);
      topLevel.add(owner);
      if (!dotted.has(owner)) dotted.set(owner, new Set());
      dotted.get(owner).add(member);
      continue;
    }
    topLevel.add(head);
    if (memberList !== undefined) memberSpecs.set(head, memberList.trim());
  }
  for (const [owner, members] of dotted) {
    const extra = memberSpecs.get(owner);
    if (extra === '*') {
      dotted.set(owner, '*');
    } else if (extra) {
      for (const token of extra.split(/\s+/)) members.add(token);
    }
  }
  return { topLevel, dotted, memberSpecs };
}

function exportedValueNames(builder, facade) {
  const names = new Set();
  const map = builder.exports.get(facade);
  if (!map) return names;
  for (const [name, sym] of map) {
    const target = sym.flags & ts.SymbolFlags.Alias ? builder.checker.getAliasedSymbol(sym) : sym;
    if (target.flags & ts.SymbolFlags.Value) names.add(name);
  }
  return names;
}

function isSortedUnique(list) {
  for (let i = 1; i < list.length; i += 1) {
    if (list[i - 1] >= list[i]) return false;
  }
  return true;
}

function validateOmissionsShape(omissions, validScopes) {
  const failures = [];
  if (omissions === null || typeof omissions !== 'object' || Array.isArray(omissions)) {
    return ['api-index-omissions.json must be a JSON object mapping facade/scope to string[]'];
  }
  const keys = Object.keys(omissions);
  if (!isSortedUnique(keys)) {
    failures.push('api-index-omissions.json: top-level keys must be sorted lexicographically');
  }
  for (const key of keys) {
    if (!validScopes.has(key)) {
      failures.push(`api-index-omissions.json: unknown scope "${key}" not present in DOMAINS`);
      continue;
    }
    const list = omissions[key];
    if (!Array.isArray(list) || !list.every((entry) => typeof entry === 'string')) {
      failures.push(`api-index-omissions.json: scope "${key}" must be an array of symbol strings`);
    } else if (!isSortedUnique(list)) {
      failures.push(`api-index-omissions.json: scope "${key}" must be sorted with unique entries`);
    }
  }
  return failures;
}

function checkScopeClosure(label, actualNames, indexedNames, omittedList) {
  const failures = [];
  const omitted = new Set(omittedList);
  const stale = [...omitted].filter((name) => !actualNames.has(name)).sort();
  if (stale.length > 0) {
    failures.push(
      `api-index closure: ${label} has stale omission(s) no longer exported: ${stale.join(', ')}`,
    );
  }
  const overlap =
    indexedNames === '*'
      ? [...omitted].sort()
      : [...omitted].filter((name) => indexedNames.has(name)).sort();
  if (overlap.length > 0) {
    failures.push(
      `api-index closure: ${label} lists symbol(s) in both DOMAINS and omissions: ${overlap.join(', ')}`,
    );
  }
  const unaccounted =
    indexedNames === '*'
      ? []
      : [...actualNames].filter((name) => !indexedNames.has(name) && !omitted.has(name)).sort();
  if (unaccounted.length > 0) {
    failures.push(
      `api-index closure: ${label} has unaccounted value export(s): ${unaccounted.join(', ')} (add to DOMAINS or scripts/forgeax/api-index-omissions.json)`,
    );
  }
  return failures;
}

/** Loads the checked-in omissions ledger (`scripts/forgeax/api-index-omissions.json`). */
export function loadApiIndexOmissions(file = API_OMISSIONS_FILE) {
  if (!existsSync(file)) {
    throw new Error(`api-index closure: missing omissions ledger at ${file}`);
  }
  return JSON.parse(readFileSync(file, 'utf8'));
}

/**
 * Verifies reverse-coverage closure: every runtime value export of every curated
 * facade in `domains` (and every member of dotted namespace objects like `Materials.*`)
 * must be classified either in `domains` (signature or `+Also:`) or in `omissions`.
 */
export function checkApiIndexClosure({
  domains = DOMAINS,
  omissions = loadApiIndexOmissions(),
  builder = buildApiContext(domains),
} = {}) {
  const scopes = [];
  const validScopeKeys = new Set();
  for (const { sections } of domains) {
    for (const [facade, items] of sections) {
      const coverage = parseSectionCoverage(items);
      validScopeKeys.add(facade);
      scopes.push({
        key: facade,
        label: `@forgeax/engine/${facade}`,
        actual: exportedValueNames(builder, facade),
        indexed: coverage.topLevel,
      });
      for (const [owner, members] of coverage.dotted) {
        const key = `${facade}#${owner}`;
        validScopeKeys.add(key);
        const memberMap = builder.members(builder.resolve(facade, owner));
        scopes.push({
          key,
          label: `@forgeax/engine/${facade} ${owner}.*`,
          actual: new Set([...memberMap.keys()].filter((name) => !name.startsWith('#'))),
          indexed: members,
        });
      }
    }
  }
  const failures = validateOmissionsShape(omissions, validScopeKeys);
  if (failures.length > 0) return failures;
  for (const scope of scopes) {
    failures.push(
      ...checkScopeClosure(scope.label, scope.actual, scope.indexed, omissions[scope.key] ?? []),
    );
  }
  return failures;
}

/**
 * Renders the API reference as `{ [relativePath]: markdown }`: the directory
 * `api-index.md` first, then one `api/<domain>.md` per domain.
 */
export function renderApiReference({ domains = DOMAINS, builder } = {}) {
  const activeBuilder = builder ?? buildApiContext(domains);
  // The authoring skill owns guide navigation; generation never fetches external manuals.
  const entry = readFileSync(resolve(root, 'skills/forgeax-engine-authoring/SKILL.md'), 'utf8');
  const threeGuide = entry.match(/\]\(([^)\s]*\/three-equivalents\.md)\)/)?.[1];
  const generated = '> Source-generated by `node scripts/forgeax/engine-api-index.mjs`.';
  const files = {
    [API_INDEX_FILE]: `${[
      '# ForgeAX Engine API index',
      '',
      generated,
      '> For full expanded fields, runtime constants, or WGSL surface contracts, run `pnpm exec forgeax api "SymA,SymB" [--values]` or `--wgsl <Name>` instead of grepping `node_modules`.',
      ...(threeGuide === undefined
        ? []
        : [`> Three.js names map to these APIs in [three-equivalents.md](${threeGuide}).`]),
      '',
      'Open only the domain file you need; each lists gotchas first, then signatures.',
      '',
      '| File | Facades | Covers |',
      '| --- | --- | --- |',
      ...domains.map(
        ({ id, title, covers, sections }) =>
          `| [${title}](${apiDomainFile(id)}) | ${sections.map(([facade]) => `\`${facade}\``).join(', ')} | ${covers} |`,
      ),
    ].join('\n')}\n`,
  };
  for (const { id, title, sections, gotchas } of domains) {
    const notes = gotchas.map(
      (text) =>
        `- ${text.replace(REFERENCE, (_, facade, path) => activeBuilder.renderReference(facade, path))}`,
    );
    const body = sections.map(([facade, items]) =>
      [
        `## \`@forgeax/engine/${facade}\``,
        ...items.map((item) => `- ${activeBuilder.renderItem(facade, item)}`),
      ].join('\n'),
    );
    files[apiDomainFile(id)] = `${[
      `# ${title}`,
      '',
      `> Source-generated. [API index](../${API_INDEX_FILE}).`,
      ...(notes.length === 0 ? [] : ['', '## Gotchas', '', ...notes]),
      '',
      body.join('\n\n'),
    ].join('\n')}\n`;
  }
  return files;
}

/** One domain from explicit sections and gotchas (tests and ad-hoc checks). */
export function apiDomain(sections, gotchas = [], id = 'api') {
  return { id, title: 'API', covers: 'selected entries', sections, gotchas };
}

/** The whole reference as one string, directory first (content searches). */
export function renderApiIndex(options) {
  return Object.values(renderApiReference(options)).join('\n');
}

/**
 * Validates generation, the size budgets, reverse-coverage closure and that the
 * directory links every domain file; with `directory`, also that each written file is current.
 */
export function checkApiIndex(directory) {
  const label = directory ?? 'api reference';
  let builder;
  let files;
  try {
    builder = buildApiContext(DOMAINS);
    files = renderApiReference({ domains: DOMAINS, builder });
  } catch (error) {
    return [`${label}: ${error.message}`];
  }
  const failures = [];
  let total = 0;
  for (const [path, content] of Object.entries(files)) {
    const bytes = Buffer.byteLength(content);
    total += bytes;
    if (bytes > API_FILE_MAX_BYTES)
      failures.push(
        `${path}: ${bytes} bytes exceeds ${API_FILE_MAX_BYTES}; split or trim the domain`,
      );
    if (path !== API_INDEX_FILE && !files[API_INDEX_FILE].includes(`](${path})`))
      failures.push(`${API_INDEX_FILE}: does not link ${path}`);
  }
  if (total > API_INDEX_MAX_BYTES)
    failures.push(`${label}: ${total} bytes exceeds ${API_INDEX_MAX_BYTES}; trim DOMAINS`);
  try {
    failures.push(...checkApiIndexClosure({ domains: DOMAINS, builder }));
  } catch (error) {
    failures.push(`${label}: ${error.message}`);
  }
  if (directory !== undefined) {
    for (const [path, expected] of Object.entries(files)) {
      const file = resolve(directory, path);
      const actual = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
      if (actual !== expected)
        failures.push(`${file}: missing or stale; regenerate with --output ${directory}`);
    }
  }
  return failures;
}

/** Writes every reference file under `directory`; returns `[path, bytes]` pairs. */
export function writeApiReference(directory) {
  return Object.entries(renderApiReference()).map(([path, content]) => {
    const file = resolve(directory, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
    return [path, Buffer.byteLength(content)];
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const outputIndex = process.argv.indexOf('--output');
  const directory = outputIndex < 0 ? undefined : process.argv[outputIndex + 1];
  if (outputIndex >= 0 && (directory === undefined || directory.startsWith('--')))
    throw new Error('--output requires a destination directory');
  if (process.argv.includes('--check')) {
    const failures = checkApiIndex(directory === undefined ? undefined : resolve(directory));
    if (failures.length > 0) {
      console.error(failures.join('\n'));
      process.exitCode = 1;
    } else {
      console.log(`api-index-ok: ${directory ?? 'source signatures'}`);
    }
  } else if (directory === undefined) {
    for (const [path, content] of Object.entries(renderApiReference()))
      process.stdout.write(`<!-- ${path} -->\n${content}\n`);
  } else {
    for (const [path, bytes] of writeApiReference(resolve(directory)))
      console.log(`api-index-written: ${resolve(directory, path)} (${bytes} bytes)`);
  }
}
