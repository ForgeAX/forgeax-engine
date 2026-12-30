import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  API_FILE_MAX_BYTES,
  API_INDEX_FILE,
  apiDomain,
  checkApiIndex,
  checkApiIndexClosure,
  renderApiIndex,
  writeApiReference,
} from '../engine-api-index.mjs';

const root = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

// Each check reads the same source-generated publication. Regenerate only when
// exercising the independent verifier against the contents of a directory.
const output = mkdtempSync(resolve(tmpdir(), 'forgeax-api-index-'));
let files;
before(() => {
  files = Object.fromEntries(
    writeApiReference(output).map(([path]) => [path, readFileSync(resolve(output, path), 'utf8')]),
  );
});
after(() => rmSync(output, { recursive: true, force: true }));

test('generated API index validates Engine source signatures', () => {
  assert.deepEqual(checkApiIndex(output), []);
});

test('renders source signatures, component fields and gotcha references', () => {
  const index = renderApiIndex({
    domains: [
      apiDomain([['math', ['quat: fromEuler']]], ['Order: {{pack/guid PACK_SOURCE_KEY_RE}}']),
    ],
  });
  assert.match(
    index,
    /`quat \{ fromEuler\(out: Quat, x: number, y: number, z: number, order: EulerOrder\): Quat; \.\.\. \}`/,
  );
  assert.match(index, /`PACK_SOURCE_KEY_RE = \/\^\[a-z0-9\]/);
  const scene = renderApiIndex({ domains: [apiDomain([['scene', ['Transform: pos']]])] });
  assert.match(scene, /`Transform \{ pos: array<f32, 3> = \[0, 0, 0\]; \.\.\. \}` component/);
});

test('the render reference reports the native Filmic default', () => {
  const render = files['api/render.md'];
  assert.ok(render.includes('`Camera.tonemap` defaults to `TONEMAP_FILMIC`'));
  assert.match(render, /`TONEMAP_FILMIC = 1`/);
  assert.match(render, /`TONEMAP_NONE = 0`/);
  assert.doesNotMatch(render, /tonemap: TONEMAP_(?:AGX|ACES_FILMIC)\b/);
});

test('lists Camera exposure and every Atmosphere field', () => {
  const index = Object.values(files).join('\n');
  assert.match(
    index,
    /`Camera \{[^`]*tonemap: f32 = 1; exposure: f32 = 1\.0; exposureMode: f32 = 0; compensationEv: f32 = 1; minBrightness: f32 = -8; maxBrightness: f32 = 8; rates: array<f32, 2> = \[3, 1\];/,
  );
  assert.match(index, /`Camera \{[^`]*bloomIntensity: f32 = 0\.09;/);
  assert.match(index, /`CAMERA_EXPOSURE_MODE_AUTO = 1`, `CAMERA_EXPOSURE_MODE_MANUAL = 0`/);
  assert.match(index, /`exposure` is then the fallback multiplier/);
  const atmosphere = /`Atmosphere \{ ([^`]*) \}` component/.exec(index)?.[1] ?? '';
  assert.doesNotMatch(atmosphere, /\.\.\./);
  for (const field of ['planetRadius', 'mieAnisotropy', 'skyLuminanceFactor'])
    assert.ok(atmosphere.includes(field), field);
  assert.ok(!atmosphere.includes('sunAngularRadius'));
  assert.ok(!atmosphere.includes('backgroundOnly'));
});

test('lists enum codes beside their names', () => {
  const index = Object.values(files).join('\n');
  assert.match(index, /`CAMERA_EXPOSURE_MODE_AUTO = 1`, `CAMERA_EXPOSURE_MODE_MANUAL = 0`/);
  assert.match(index, /`FogModeValue = \{ exp: 0, exp2: 1, linear: 2 \}`/);
  assert.match(index, /mode: enum FogModeValue = FogModeValue\.exp;/);
  assert.match(index, /`Fog \{[^`]*directionalInscatteringLuminance: array<f32, 3> = \[0, 0, 0\];/);
  assert.doesNotMatch(index, /`Fog \{[^`]*skyOpacity:/);
  assert.doesNotMatch(index, /`Fog \{[^`]*sunScatter:/);
  // Values that are not codes stay bare.
  assert.match(index, /`Time`, `FixedTime`/);
});

test('fails on a renamed export or member instead of rendering a stale name', () => {
  assert.throws(
    () => renderApiIndex({ domains: [apiDomain([['math', ['quat: fromEulerAngles']]])] }),
    /math quat has no member fromEulerAngles/,
  );
  assert.throws(
    () => renderApiIndex({ domains: [apiDomain([['runtime/picking', ['screenToGround']]])] }),
    /@forgeax\/engine\/runtime\/picking has no export screenToGround/,
  );
});

test('game onboarding links the API index', () => {
  for (const file of ['skills/forgeax-engine-authoring/SKILL.md', 'templates/AGENTS.md']) {
    assert.match(readFileSync(resolve(root, file), 'utf8'), /references\/api-index\.md/, file);
  }
});

test('splits the reference into a directory and small domain files it links', () => {
  const index = files[API_INDEX_FILE];
  const linked = [...index.matchAll(/\]\((api\/[a-z0-9-]+\.md)\)/g)].map((match) => match[1]);
  assert.deepEqual(
    linked.sort(),
    Object.keys(files)
      .filter((path) => path !== API_INDEX_FILE)
      .sort(),
  );
  assert.ok(linked.length >= 3);
  for (const [path, content] of Object.entries(files)) {
    assert.ok(Buffer.byteLength(content) <= API_FILE_MAX_BYTES, `${path} is too large`);
    if (path !== API_INDEX_FILE) assert.ok(content.includes(`](../${API_INDEX_FILE})`), path);
  }
  // Each facade section lands in exactly one domain file.
  const sections = Object.values(files).flatMap((content) =>
    [...content.matchAll(/^## `@forgeax\/engine\/[^`]+`$/gm)].map((match) => match[0]),
  );
  assert.equal(new Set(sections).size, sections.length);
  assert.match(files['api/render.md'], /`PointLight \{/);
  // Every geometry factory keeps its signature, not just its name.
  for (const factory of ['createSphereGeometry(radius: number', 'createTorusGeometry(radius'])
    assert.ok(files['api/geometry.md'].includes(factory), factory);
  assert.doesNotMatch(files['api/geometry.md'], /Also: `createSphereGeometry`/);
  // The playthrough helper has its own domain file with every PlayContext member.
  for (const member of ['step<T>(', 'waitFor<T>(', 'advance<T>(', 'look(dx: number', 'screenshot('])
    assert.ok(files['api/play.md'].includes(member), member);
  assert.match(files['api/play.md'], /`PlayAdvanceOptions \{ stepSeconds\?: number/);
  assert.match(
    files['api/render.md'],
    /Light units: `PointLight` \/ `SpotLight` `intensity` is candela/,
  );
  // High-traffic PBR, lighting, reflection, cloud, POD asset, and water contracts stay surfaced.
  for (const snippet of [
    'normalTexture?:',
    'metallicRoughnessTexture?:',
    'transmission?:',
    'triplanar?:',
    '`VolumetricFog {',
    '`PlanarReflection {',
    '`ReflectionProbe {',
    '`ScreenSpaceReflection {',
    '`VolumetricCloudLayer {',
    'entryLimitMeters: f32 = 350000;',
    'traceLimitMeters: f32 = 50000;',
    '`VolumetricCloudRendering {',
    'distanceToMaxSamplesMeters: f32 = -1;',
    'sampleMinCount: u32 = 2;',
    'mode: u32 = 0;',
    'upsamplingMode: u32 = 4;',
    'castCloudShadows: bool = false;',
    'cloudAmbientOcclusion: bool = false;',
    'shadowDistanceMeters: f32 = 15000;',
    '`Materials.volume {',
    'surface(',
    'twoSidedNormalFlip?:',
    '`GpuTextures {',
    'bakePbr(',
    'pbrBindings(',
    'bakeStudioEnvironment(',
    '`ProjectedDecal`',
    '`DepthOfField`',
    '`MotionBlur`',
    'cloudMaterialKind',
    'evaluateVolume(ctx: VolumeContext, p: VolumeParameters, density: vec4f) -> VolumeSample',
    '`Instances { transforms:',
  ])
    assert.ok(files['api/render.md'].includes(snippet), `api/render.md missing ${snippet}`);
  for (const retired of [
    'viewTraceDownsample',
    'extinctionOverridePerMeter',
    'evaluateCloudMedium',
  ])
    assert.ok(!files['api/render.md'].includes(retired), `api/render.md still lists ${retired}`);
  for (const snippet of [
    '`TextureAsset {',
    '`SamplerAsset {',
    '`EquirectAsset {',
    '`MeshAsset {',
    '`Submesh {',
    '`VertexAttributeMap {',
    'query(',
    'compose(',
    'fromUnitVectors(',
    'fromLookAt(',
    'fromEuler(',
    '`Transform {',
    '`rng {',
  ])
    assert.ok(files['api/core.md'].includes(snippet), `api/core.md missing ${snippet}`);
  for (const snippet of [
    '`WaterZoneSourceInput {',
    '`WaterBodySourceInput {',
    '`WaterWaveSetSourceInput {',
  ])
    assert.ok(files['api/water.md'].includes(snippet), `api/water.md missing ${snippet}`);
  for (const snippet of [
    'meshAttributeWindow(',
    'withVertexColors(',
    'createMeshBuilder(',
    'readMeshTriangles(',
    'orientGeometryBetween(',
    '`GeometryTransformTRS {',
    '`GeometryBatcher {',
    '`InstanceBatcher {',
    'mergeGeometries(',
  ])
    assert.ok(files['api/geometry.md'].includes(snippet), `api/geometry.md missing ${snippet}`);
  for (const snippet of [
    'loadModeling(',
    'modelingScope(',
    '`Modeling {',
    '`Solid {',
    'inset(where: FaceDir, opts: SolidInsetOptions): Solid',
    '`SolidInsetOptions`',
    '`SolidTorusOptions {',
    '`SolidBevelOptions`',
    '`SolidShellOptions`',
    '`SolidMeshExportOptions`',
    '`SolidFinishOptions {',
    'createRibbonGeometry(',
    'createParametricGridGeometry(',
    'generateBranchSkeleton(',
    'buildBranchSkeletonGeometry(',
    'generatePhyllotaxisFrames(',
    'generatePolylineFrames(',
    'samplePoissonDisk2D(',
    'scatterOnMesh(',
    'scatterOnLobeField(',
    'transferRadialNormals(',
    'transferLobeFieldNormals(',
    'transferNormalsFromMesh(',
    'bakeColorRamp(',
    'displaceGeometry(',
    'recomputeNormals(',
    'remapBoxFaceUvs(',
    'model(',
    'loadModelingKernelPoly(',
  ])
    assert.ok(files['api/modeling.md'].includes(snippet), `api/modeling.md missing ${snippet}`);
  const rootModelingSection =
    files['api/modeling.md'].split('## `@forgeax/engine/modeling/edit`')[0] ?? '';
  assert.doesNotMatch(rootModelingSection, /`Model \{/);
  for (const snippet of [
    '`Terrain {',
    'terrainWeightsFromSlopeHeight(',
    'terrainNormal(',
    'terrainSlope(',
    'terrainLayerWeights(',
    'terrainSampleWorld(',
    'scatterOnTerrain(',
    '`TerrainScatterOptions {',
    '`TerrainScatterPlacement {',
    "projection?: 'planar' | 'triplanar'",
  ])
    assert.ok(files['api/terrain.md'].includes(snippet), `api/terrain.md missing ${snippet}`);
});

test('explicitly selected documents must exist and match source generation', () => {
  const directory = mkdtempSync(resolve(tmpdir(), 'forgeax-api-index-'));
  try {
    cpSync(output, directory, { recursive: true });
    rmSync(resolve(directory, 'api/play.md'));
    writeFileSync(resolve(directory, 'api/render.md'), '# Stale index');
    const failures = checkApiIndex(directory);
    assert.equal(failures.length, 2);
    assert.ok(failures.some((failure) => /api[\\/]play\.md: missing or stale/.test(failure)));
    assert.ok(failures.some((failure) => /api[\\/]render\.md: missing or stale/.test(failure)));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('reverse-coverage closure gate rejects unaccounted exports, dotted members, overlaps and stale omissions', () => {
  // 1. Unaccounted top-level value export on a curated facade fails closure
  const mathDomain = [
    apiDomain([['math', ['vec3: create', '+quat mat4 ray rng vec2 vec4 mat3 euler color box3']]]),
  ];
  const unaccounted = checkApiIndexClosure({ domains: mathDomain, omissions: {} });
  assert.ok(
    unaccounted.some((msg) =>
      /@forgeax\/engine\/math has unaccounted value export\(s\):.*curve3/.test(msg),
    ),
    `expected unaccounted curve3 failure, got: ${JSON.stringify(unaccounted)}`,
  );

  // 2. Classifying all remaining value exports passes closure cleanly
  const clean = checkApiIndexClosure({
    domains: mathDomain,
    omissions: { math: ['curve3', 'frustum', 'halfFloat', 'sphere'] },
  });
  assert.deepEqual(clean, []);

  // 3. Overlap (listed in both DOMAINS and omissions) and stale omission both fail
  const badOmissions = checkApiIndexClosure({
    domains: mathDomain,
    omissions: { math: ['curve3', 'frustum', 'halfFloat', 'nonExistentFn', 'sphere', 'vec3'] },
  });
  assert.ok(badOmissions.some((msg) => /stale omission\(s\).*nonExistentFn/.test(msg)));
  assert.ok(badOmissions.some((msg) => /both DOMAINS and omissions.*vec3/.test(msg)));

  // 4. Dotted namespace object (e.g. render#Materials) catches unaccounted members like Materials.surface
  const partialMaterials = [
    apiDomain([
      ['render', ['Materials.standard(options): baseColor', 'Materials.unlit(opts): alphaMode']],
    ]),
  ];
  const memberGap = checkApiIndexClosure({
    domains: partialMaterials,
    omissions: { 'render#Materials': ['lightFunctionPreview'] },
  });
  assert.ok(
    memberGap.some((msg) =>
      /@forgeax\/engine\/render Materials\.\* has unaccounted value export\(s\):.*surface/.test(
        msg,
      ),
    ),
    `expected unaccounted Materials.surface failure, got: ${JSON.stringify(memberGap)}`,
  );

  // 5. Unsorted omission keys or arrays fail closed
  const unsorted = checkApiIndexClosure({
    domains: mathDomain,
    omissions: { math: ['sphere', 'curve3', 'frustum', 'halfFloat'] },
  });
  assert.ok(unsorted.some((msg) => /must be sorted with unique entries/.test(msg)));
});
