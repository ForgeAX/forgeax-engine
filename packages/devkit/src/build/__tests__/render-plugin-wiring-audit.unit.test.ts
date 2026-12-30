import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveProjectBuildClosure } from '../closure.js';
import { nativeGameSource } from '../native-game-source.js';
import { selectDemandedRenderPlugins } from '../render-plugin-selection.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');
const tempDirs: string[] = [];

function makeTempProject(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'fx-plugin-wiring-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Enumerate every non-preset render plugin under `packages/render-kernel/src/plugins`
 * and every companion render plugin under `packages/render/src` whose descriptor uses
 * `realm: 'render'` and `tier: 'domain'`.
 */
function discoverProductionRenderPlugins(): Array<{
  readonly slug: string;
  readonly exportName: string;
  readonly file: string;
}> {
  const discovered: Array<{ slug: string; exportName: string; file: string }> = [];
  const rkPluginsDir = join(REPO_ROOT, 'packages/render-kernel/src/plugins');
  for (const name of readdirSync(rkPluginsDir).sort()) {
    if (!name.endsWith('.ts')) continue;
    if (name === 'index.ts' || name === 'standard-3d.ts' || name === 'standard-3d-browser.ts') {
      continue;
    }
    const slug = name.slice(0, -3);
    const full = join(rkPluginsDir, name);
    const src = readFileSync(full, 'utf8');
    // Match the primary exported plugin (or composite bundle for multi-export modules).
    const m =
      slug === 'physical-material-extensions'
        ? /export const (physicalMaterialExtensionsPlugin)\b/.exec(src)
        : /export const (\w+Plugin)\b/.exec(src);
    if (m?.[1]) {
      discovered.push({
        slug,
        exportName: m[1],
        file: `packages/render-kernel/src/plugins/${name}`,
      });
    }
  }
  for (const rel of ['packages/render/src/cloud/plugin.ts', 'packages/render/src/glyph/index.ts']) {
    const full = join(REPO_ROOT, rel);
    if (!existsSync(full)) continue;
    const src = readFileSync(full, 'utf8');
    const m = /export const (\w+Plugin)\b/.exec(src);
    if (m?.[1]) {
      const slug = rel.includes('/cloud/') ? 'cloud-sync' : 'glyph-geometry';
      discovered.push({ slug, exportName: m[1], file: rel });
    }
  }
  return discovered;
}

describe('render plugin wiring audit (Step 1 repro & permanent static gate)', () => {
  it('selects both cloudsPlugin and cloudSyncPlugin for VolumetricCloudLayer (Bug 1)', () => {
    const root = makeTempProject({
      'assets/sky.pack.ts': 'export const sky = { cloud: VolumetricCloudLayer };\n',
    });
    const sel = selectDemandedRenderPlugins(root, { target: 'browser' });
    expect(sel.plugins).toContain('clouds');
    expect(sel.plugins).toContain('cloud-sync');
    expect(sel.importBlock).toContain(
      "import { cloudSyncPlugin } from '@forgeax/engine/render/cloud';",
    );
    expect(sel.listExpr).toContain('cloudSyncPlugin');
  });

  it('selects oitPlugin for official TRANSPARENCY_WEIGHTED_BLENDED constant (Bug 2 Layer 1)', () => {
    const root = makeTempProject({
      'assets/camera.pack.ts':
        'import { TRANSPARENCY_WEIGHTED_BLENDED } from "@forgeax/engine/render";\nexport const cam = { transparency: TRANSPARENCY_WEIGHTED_BLENDED };\n',
    });
    const sel = selectDemandedRenderPlugins(root, { target: 'browser' });
    expect(sel.plugins).toContain('oit');
    expect(sel.importBlock).toContain(
      "import { oitPlugin } from '@forgeax/engine/render-kernel/plugins/oit';",
    );
  });

  it('selects glyphGeometryPlugin for GlyphText', () => {
    const root = makeTempProject({
      'assets/hud.pack.ts': 'export const label = { component: GlyphText, text: "Hello" };\n',
    });
    const sel = selectDemandedRenderPlugins(root, { target: 'browser' });
    expect(sel.plugins).toContain('glyph-geometry');
    expect(sel.importBlock).toContain(
      "import { glyphGeometryPlugin } from '@forgeax/engine/render/glyph';",
    );
  });

  it('selects both clusterLodPlugin and clusterLodStreamingPlugin for clusterLodStreaming', () => {
    const root = makeTempProject({
      'assets/lod.pack.ts': 'export const cfg = { clusterLodStreaming: true };\n',
    });
    const sel = selectDemandedRenderPlugins(root, { target: 'browser' });
    expect(sel.plugins).toContain('cluster-lod');
    expect(sel.plugins).toContain('cluster-lod-streaming');
    expect(sel.importBlock).toContain(
      "import { clusterLodStreamingPlugin } from '@forgeax/engine/render/cluster-lod';",
    );
    expect(sel.listExpr).toContain('clusterLodStreamingPlugin');
  });

  it('selects waterSlwPlugin and hzbPlugin for Single-Layer Water authoring symbols and hasWater', () => {
    const root = makeTempProject({
      'assets/ocean.pack.ts':
        'import { createOceanWaterMaterialAsset } from "@forgeax/engine/water";\nexport const w = createOceanWaterMaterialAsset;\n',
    });
    const sel = selectDemandedRenderPlugins(root, { target: 'browser' });
    expect(sel.usesWater).toBe(true);
    expect(sel.plugins).toContain('water-slw');
    expect(sel.plugins).toContain('hzb');
    expect(sel.importBlock).toContain(
      "import { waterSlwPlugin } from '@forgeax/engine/render-kernel/plugins/water-slw';",
    );

    const emptyRoot = makeTempProject({ 'assets/scene.pack.ts': 'export const s = {};\n' });
    const forced = selectDemandedRenderPlugins(emptyRoot, { target: 'browser', hasWater: true });
    expect(forced.plugins).toContain('water-slw');
    expect(forced.plugins).toContain('hzb');
  });

  it('selects cloudSyncPlugin for single-layer-medium materials even without VolumetricCloudLayer', () => {
    const root = makeTempProject({
      'assets/mat.pack.ts': 'export const m = { surface: { model: "single-layer-medium" } };\n',
    });
    const sel = selectDemandedRenderPlugins(root, { target: 'browser' });
    expect(sel.plugins).toContain('cloud-sync');
    expect(sel.plugins).not.toContain('clouds');
  });

  it('selects plugins for all newly added official exported constants, enums, and components', () => {
    const cases: ReadonlyArray<readonly [string, readonly string[]]> = [
      ['export const c = { bloom: BLOOM_ENABLED, q: BLOOM_QUALITY_HIGH };\n', ['bloom']],
      ['export const c = { exposure: CAMERA_EXPOSURE_MODE_AUTO };\n', ['auto-exposure']],
      ['export const c = { o: OutlineOcclusionValue.visible };\n', ['outline']],
      ['export const c = { d: DepthOfFieldQualityValue.high };\n', ['dof']],
      ['export const c = { f: VolumetricFogSamplingValue.noise };\n', ['volumetric-fog']],
      ['export const c = { s: SkyboxBackground };\n', ['atmosphere-sky']],
      ['export const c = { s: SKYBOX_MODE_CUBEMAP };\n', ['atmosphere-sky']],
      ['export const c = { f: FogModeValue.exp2 };\n', ['atmosphere-sky']],
      ['export const c = { a: AMBIENT_OCCLUSION_INHERIT };\n', ['ssao', 'hzb']],
      ['export const c = { g: GTAO_DEFAULTS };\n', ['ssao', 'hzb']],
      ['export const c = { l: lightShaftOcclusion };\n', ['light-shafts']],
      ['export const c = { l: DIRECTIONAL_LIGHT_SHAFT_DEFAULTS };\n', ['light-shafts']],
      ['export const c = { m: MeshPhysicalMaterial };\n', ['physical-material-extensions']],
      ['export const c = { m: { iridescenceIOR: 1.4 } };\n', ['physical-material-extensions']],
      ['export const c = { m: { clearcoatRoughness: 0.1 } };\n', ['physical-material-extensions']],
      ['export const c = { m: { sheenColor: [1, 1, 1] } };\n', ['physical-material-extensions']],
      ['export const c = { m: { anisotropyRotation: 0.5 } };\n', ['physical-material-extensions']],
      ['export const c = { m: { transmissionThickness: 1 } };\n', ['physical-material-extensions']],
      ['export const c = { s: subsurfaceProfile };\n', ['sss']],
      ['export const c = { b: BakedField };\n', ['baked-field']],
      ['export const c = { p: renderPath: "deferred" };\n', ['deferred-pipeline']],
      ['export const c = { s: PointShapeValue.circle };\n', ['points-lines']],
      ['export const c = { m: MESH_BIN_MORPH_CHANNELS };\n', ['morph-geometry']],
      ['export const c = { c: REFLECTION_PROBE_UPDATE_ONCE };\n', ['ibl-pmrem']],
      ['export const c = { c: CUBE_CAMERA_UPDATE_ONCE };\n', ['ibl-pmrem']],
      ['export const c = { s: DirectionalShadowFilterValue };\n', ['csm-shadow']],
      ['export const c = { t: weightedBlended };\n', ['oit']],
      ['export const c = { v: VolumetricCloudRendering };\n', ['clouds', 'cloud-sync']],
      ['export const c = { v: castCloudShadows };\n', ['clouds', 'cloud-sync']],
      ['export const c = { v: cloudAmbientOcclusion };\n', ['clouds', 'cloud-sync']],
      ['export const c = { v: lensEffects };\n', ['bloom']],
      ['export const c = { v: bloomGaussianTier };\n', ['bloom']],
      [
        'export const c = { v: temporalUpscalerQuality };\n',
        ['temporal-upscaler', 'scene-velocity'],
      ],
      ['export const c = { v: atmosphereSunLight };\n', ['atmosphere-sky']],
      ['export const c = { v: realTimeCapture };\n', ['atmosphere-sky']],
    ];
    for (const [src, expected] of cases) {
      const root = makeTempProject({ 'assets/case.pack.ts': src });
      const sel = selectDemandedRenderPlugins(root, { target: 'browser' });
      for (const slug of expected) {
        expect(sel.plugins, `source=${JSON.stringify(src)}`).toContain(slug);
      }
    }
  });

  it('emits only real package.json subpath exports for every plugin in render-plugin-selection', () => {
    const rkPkg = JSON.parse(
      readFileSync(join(REPO_ROOT, 'packages/render-kernel/package.json'), 'utf8'),
    ) as { readonly exports: Record<string, unknown> };
    const rPkg = JSON.parse(
      readFileSync(join(REPO_ROOT, 'packages/render/package.json'), 'utf8'),
    ) as { readonly exports: Record<string, unknown> };
    const discovered = discoverProductionRenderPlugins();
    const corpus = [
      'AmbientOcclusion ScreenSpaceReflection VolumetricFog Atmosphere VolumetricCloudLayer',
      'single-layer-medium GlyphText SingleLayerWater PlanarReflection DepthOfField MotionBlur',
      'ANTIALIAS_TEMPORAL_UPSCALER ANTIALIAS_TAA ANTIALIAS_SMAA BLOOM_ENABLED CAMERA_EXPOSURE_MODE_AUTO',
      "Outline ProjectedDecal CapsuleShadow 'subsurface' lightShafts TRANSPARENCY_WEIGHTED_BLENDED",
      'BakedField MorphWeights Points virtualShadowMap clusterLod visibilityBuffer',
      'gpuOcclusion: true ssgi dynamicGi ParticleEffectPlayer stereoXr DirectionalLight Skylight',
      'clearcoat',
    ].join('\n');
    const root = makeTempProject({ 'assets/all.pack.ts': corpus });
    const sel = selectDemandedRenderPlugins(root, {
      target: 'desktop',
      devMode: true,
      hasVfx: true,
    });
    const allWithXr = new Set([
      ...sel.plugins,
      ...selectDemandedRenderPlugins(root, { target: 'browser' }).plugins,
    ]);
    for (const p of discovered) {
      if (p.slug === 'stereo-xr') continue;
      expect(allWithXr.has(p.slug), `missing ${p.slug} in full-demand selection`).toBe(true);
    }
    const importLines = sel.importBlock.trim().split('\n').filter(Boolean);
    for (const line of importLines) {
      const m = /from '@forgeax\/engine\/(render-kernel|render)\/(.+)'/.exec(line);
      expect(m, `unexpected import line: ${line}`).not.toBeNull();
      const pkg = m?.[1] === 'render' ? rPkg : rkPkg;
      expect(Object.hasOwn(pkg.exports, `./${m?.[2]}`), `missing export for ${line}`).toBe(true);
    }
  });

  it('selects zero optional render plugins for templates/empty (0 B preserved)', () => {
    const emptyRoot = join(REPO_ROOT, 'templates/empty');
    const sel = selectDemandedRenderPlugins(emptyRoot, { target: 'browser' });
    expect(sel.plugins).toEqual([]);
    expect(sel.importBlock).toBe('');
    expect(sel.listExpr).toBe('[]');
    expect(sel.usesWater).toBe(false);
  });

  it('selects physical-material-extensions, ibl-pmrem, and clouds for #6599 and #6568 authoring symbols', () => {
    for (const token of [
      'anisotropyStrength: 0.8',
      'anisotropyTexture: tex',
      'dispersion: 0.25',
      'clearcoatNormalTexture: tex',
      'clearcoatNormalScale: [1, 1]',
      'clearcoatTexture: tex',
      'clearcoatRoughnessTexture: tex',
      'sheenColorTexture: tex',
      'sheenRoughnessTexture: tex',
      'iridescenceIor: 1.3',
      'iridescenceThicknessMinimum: 100',
      'iridescenceThicknessMaximum: 400',
      'diffuseTransmission: 0.5',
      'transmissionTexture: tex',
      'thicknessTexture: tex',
      'attenuationColor: [0.8, 0.9, 1]',
      'attenuationDistance: 2',
      'subsurfaceOpacity: 0.35',
      'subsurfaceColor: [1, 0.4, 0.2]',
    ]) {
      const root = makeTempProject({ 'assets/mat.pack.ts': `export const m = { ${token} };\n` });
      const sel = selectDemandedRenderPlugins(root, { target: 'browser' });
      expect(sel.plugins, token).toContain('physical-material-extensions');
    }

    for (const token of [
      'GpuTextures.bakeStudioEnvironment(assets, { preset: "atelier" })',
      'const card: GpuStudioLightCard = { azimuthRad: 0 };',
      'generatedEquirect: studio.equirect',
    ]) {
      const root = makeTempProject({
        'assets/env.pack.ts': `export const x = () => { ${token} };\n`,
      });
      const sel = selectDemandedRenderPlugins(root, { target: 'browser' });
      expect(sel.plugins, token).toContain('ibl-pmrem');
    }

    for (const token of [
      'Materials.cloudInstance(base, {})',
      'cloudMaterialKind',
      'constantVolume({ density: 0.2 })',
      'createCloudCookers()',
    ]) {
      const root = makeTempProject({ 'assets/sky.pack.ts': `export const c = ${token};\n` });
      const sel = selectDemandedRenderPlugins(root, { target: 'browser' });
      expect(sel.plugins, token).toContain('clouds');
      expect(sel.plugins, token).toContain('cloud-sync');
    }
  });

  it('matches closure water identifiers and asset kinds without forcing water on empty projects', () => {
    for (const snippet of [
      'export const a = "water-simulation-recipe";',
      'export { WATER_SCENE_COMPONENTS, waterScenePlugin, appWater, kernelWater };',
    ]) {
      const root = makeTempProject({ 'assets/water.ts': snippet });
      const sel = selectDemandedRenderPlugins(root, { target: 'browser' });
      expect(sel.usesWater, snippet).toBe(true);
      expect(sel.plugins, snippet).toEqual(['hzb', 'water-slw']);
    }
    const emptyRoot = makeTempProject({ 'assets/empty.ts': 'export const ok = true;' });
    const hostSrc = readFileSync(join(REPO_ROOT, 'packages/devkit/src/host.ts'), 'utf8');
    expect(hostSrc).not.toMatch(/hasWater:[^\n]*isWaterEnabled\(/);
    expect(
      selectDemandedRenderPlugins(emptyRoot, { target: 'browser', hasWater: false }).plugins,
    ).toEqual([]);
  });

  it('leaves zero orphan production render or companion plugins unreachable by selection rules', () => {
    const selectionSrc = readFileSync(
      join(REPO_ROOT, 'packages/devkit/src/build/render-plugin-selection.ts'),
      'utf8',
    );
    const discovered = discoverProductionRenderPlugins();
    const EXPLICIT_NON_DEMAND_ALLOWLIST = new Map<string, string>([
      ['debug-draw', 'injected by selectDemandedRenderPlugins when options.devMode === true'],
      ['hzb', 'injected transitively via dependsOn from ssao, ssr, occlusion-cull, and ssgi'],
      [
        'scene-velocity',
        'injected transitively via dependsOn from motion-blur, temporalUpscaler, and taa',
      ],
      ['vfx', 'injected by ParticleEffectPlayer rule or when options.hasVfx === true'],
    ]);
    const orphans: string[] = [];
    for (const plugin of discovered) {
      if (EXPLICIT_NON_DEMAND_ALLOWLIST.has(plugin.slug)) continue;
      const inExportMap =
        selectionSrc.includes(`kernelPlugin('${plugin.slug}'`) ||
        selectionSrc.includes(`['${plugin.slug}'`) ||
        new RegExp(`\\[\\s*'${plugin.slug}'`).test(selectionSrc);
      const inRule =
        selectionSrc.includes(`slug: '${plugin.slug}'`) &&
        new RegExp(`slug:\\s*'${plugin.slug}'`).test(selectionSrc);
      if (!inExportMap || !inRule) {
        orphans.push(`${plugin.slug} (${plugin.exportName} in ${plugin.file})`);
      }
    }
    expect(orphans).toEqual([]);
  });

  it('detects expanded terrain identifiers in build closure and keeps empty builds zero-tax across browser and native', () => {
    for (const token of ['terrainSampleWorld', 'terrainAssetPlugin', 'scatterOnTerrain']) {
      const root = makeTempProject({
        'assets/terrain.ts': `export const use = ${token};`,
      });
      const closure = resolveProjectBuildClosure({
        projectRoot: root,
        target: 'browser',
        serving: false,
        appOptions: {},
        facts: {
          roots: {},
          assetRoots: ['assets'],
          packageJson: { name: 'terrain-test', version: '0.0.1' },
        },
        sourceInventory: {
          assets: new Map(),
          sourceInputs: new Map([[join(root, 'assets/terrain.ts'), '1']]),
          sourceSnapshot: {} as never,
        },
      });
      expect(closure.terrain, token).toBe(true);
    }

    const emptyRoot = makeTempProject({ 'assets/empty.ts': 'export const ok = true;' });
    const emptyClosure = resolveProjectBuildClosure({
      projectRoot: emptyRoot,
      target: 'browser',
      serving: false,
      appOptions: {},
      facts: {
        roots: {},
        assetRoots: ['assets'],
        packageJson: { name: 'empty-test', version: '0.0.1' },
      },
      sourceInventory: {
        assets: new Map(),
        sourceInputs: new Map([[join(emptyRoot, 'assets/empty.ts'), '1']]),
        sourceSnapshot: {} as never,
      },
    });
    expect(emptyClosure.terrain).toBe(false);
    expect(emptyClosure.water).toBe(false);

    const sampleFacts = {
      root: emptyRoot,
      id: 'empty-native',
      name: 'Empty Native',
      roots: {},
      assetRoots: ['assets'],
      assetLibraries: [],
      packageJson: { name: 'empty-native', version: '0.0.1' },
    } as unknown as Parameters<typeof nativeGameSource>[2];

    const emptyNative = nativeGameSource('desktop', [], sampleFacts, emptyClosure);
    expect(emptyNative).not.toContain('terrainAssetPlugin');
    expect(emptyNative).not.toContain('waterScenePlugin');

    const terrainWaterNative = nativeGameSource('desktop', [], sampleFacts, {
      terrain: true,
      water: true,
    });
    expect(terrainWaterNative).toContain('terrainCorePlugin()');
    expect(terrainWaterNative).toContain('terrainAssetPlugin()');
    expect(terrainWaterNative).toContain('terrainRenderPlugin()');
    expect(terrainWaterNative).toContain('waterScenePlugin()');
  });
});
