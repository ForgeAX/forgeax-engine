import { existsSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { discoverPluginAssets, prepareAuthoredRuntimePacks, publishedPluginInventory, pluginProgramsBuild, pluginRuntimeProjection } from '@forgeax/engine-devkit/plugin-build';
import { STANDARD_SCRIPTABLE_PACK_SCAN_OPTIONS, scanInventory } from '@forgeax/engine-pack/scanner';
import { createScriptablePackSourceSnapshot } from '@forgeax/engine-pack/source-node';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pluginPack, reloadAssetHost } from '@forgeax/engine-vite-plugin-pack';
import { audioImporter } from '@forgeax/engine-audio/importer';
import { imageImporter } from '@forgeax/engine-image/image-importer';
import { fbxImporter } from '@forgeax/engine-fbx';
import { gltfImporter } from '@forgeax/engine-gltf';
import { fontImporter } from '@forgeax/engine-font/font-importer';
import { createUiImporter } from '@forgeax/engine-ui/importer';
import {
  createMaterialPackCooker,
  createTextureGeneratorPackCooker,
} from '@forgeax/engine-shader-compiler';
import { parseProducerReadiness } from '@forgeax/engine-import';
import { forgeaxShader } from '@forgeax/engine-vite-plugin-shader';
import vitePluginRhiDebug from '@forgeax/engine-rhi-debug/vite';
import { createStandaloneRuntimeAssetBinding } from '@forgeax/engine-types';
import { defineConfig } from 'vite';
import { targetProfileImporter } from '../../apps/game-capability-lab/assets/plugins/target-profile-importer';
import { createParticleCodeNativeCookerFromRoots } from '@forgeax/engine-vfx-compiler';
import { resolveProjectPort } from '@forgeax/engine-devkit';
import { previewRuntimePacks } from './preview-runtime-packs';
import { loadPreviewProjectCookers } from './src/project-cookers.ts';
import {
  collectAssetDeclarationRoots,
  gameCapabilityAssetRoots,
  parseTemplateSmokeSlugs,
  selectTemplateAssetRoots,
} from './src/template-asset-roots';

const here = dirname(fileURLToPath(import.meta.url));
const monorepoRoot = resolve(here, '..', '..');
const previewPort = resolveProjectPort(undefined);
const templatesDir = resolve(monorepoRoot, 'templates');
const smokeRoot = process.env.FORGEAX_TEMPLATE_SMOKE === '1'
  && process.env.FORGEAX_TEMPLATE_SMOKE_ROOT
  ? resolve(process.env.FORGEAX_TEMPLATE_SMOKE_ROOT)
  : undefined;
const smokeSlug = process.env.FORGEAX_TEMPLATE_SMOKE_SLUGS;
const templateRoot = (slug: string, source: string) =>
  smokeRoot && smokeSlug === slug ? smokeRoot : source;
const game3dRoot = templateRoot('game-3d', resolve(templatesDir, 'game-3d'));
const appsDir = resolve(monorepoRoot, 'apps');
const gameCapabilityRoot = templateRoot('game-capability-lab', resolve(appsDir, 'game-capability-lab'));
const templateAssetRoot = resolve(gameCapabilityRoot, 'assets');
const isPublicDistribution = existsSync(resolve(monorepoRoot, '.forgeax-public-distribution'));
const publicTemplateResourceRoot = resolve(templateAssetRoot, 'sdk-resources');
const brotatoAssetRoot = resolve(templateRoot('brotato-3d', resolve(appsDir, 'showcase', 'brotato-3d')), 'assets');
const previewUiAuthoringMetaPath = resolve(
  here,
  'assets',
  'ui-authoring',
  'preview-hud.ui.html.meta.json',
);
const surfaceEvidencePackRoot = resolve(here, 'assets', 'surface-standard-evidence.pack.ts');
const studioOnly = process.env.FORGEAX_SHADING_MODEL_STUDIO === '1';
const studioPack = resolve(here, 'assets', 'shading-model-studio.pack.ts');
const headStudyPack = resolve(here, 'assets', 'head-study.pack.ts');
const headStudyMesh = resolve(here, '../../forgeax-engine-assets/threejs/lee-perry-smith/LeePerrySmith.glb');
const surfaceOnly = studioOnly || process.env.FORGEAX_SURFACE_ONLY === '1';
const waterRecipePackRoots = [
  resolve(here, 'assets', 'water-r0-recipes.pack.ts'),
  resolve(here, 'assets', 'water-r0-base-terrain.pack.ts'),
];
const surfacePackRoots = [
  resolve(templatesDir, 'game-3d', 'assets', 'materials.pack.ts'),
  surfaceEvidencePackRoot,
  ...waterRecipePackRoots,
  resolve(here, 'assets', 'surface-water-splash.pack.json'),
  resolve(here, 'assets', 'surface-water-splash-material.pack.json'),
];
// Keep the authored WGSL tree under assets/ so the template has one visible
// content root, but do not hand build-only shader sidecars to vite-plugin-pack.
// Pack is a runtime catalog; forgeaxShader owns WGSL compilation and manifest
// publication. Explicit file roots make that boundary executable instead of
// relying on a directory-name convention.
const gameCapabilityPackRoots = gameCapabilityAssetRoots(templateAssetRoot);
const selectedTemplateSlugs = parseTemplateSmokeSlugs(process.env.FORGEAX_TEMPLATE_SMOKE_SLUGS);
const materialPackages = surfaceOnly || selectedTemplateSlugs.length > 0 && !selectedTemplateSlugs.includes('game-capability-lab')
  ? []
  : [
      resolve(templateAssetRoot, 'animated-target-material.pack.json'),
      resolve(templateAssetRoot, 'hit-flash-material.pack.json'),
      resolve(templateAssetRoot, 'arc-nova-sigil.shader.pack.json'),
      resolve(templateAssetRoot, 'arc-nova-violet-sigil.shader.pack.json'),
      resolve(templateAssetRoot, 'arc-nova-shard.shader.pack.json'),
      resolve(templateAssetRoot, 'arc-nova-ember-shard.shader.pack.json'),
    ];
// The default environment is generated by the Preview owner in every checkout.
const skyMetaPath = resolve(monorepoRoot, 'packages/devkit/assets/canonical-kit/sky.hdr.meta.json');
// Other authored demo resources retain their explicit public/private source roots.
const submoduleJpegMetaPath = resolve(
  isPublicDistribution ? publicTemplateResourceRoot : monorepoRoot,
  ...(isPublicDistribution
    ? ['demo-assets', 'hello-sprite', 'wood-container.jpg.meta.json']
    : ['forgeax-engine-assets', 'demo-assets', 'hello-sprite', 'wood-container.jpg.meta.json']),
);
const submoduleSfxDir = resolve(
  isPublicDistribution ? publicTemplateResourceRoot : monorepoRoot,
  ...(isPublicDistribution ? ['sfx'] : ['forgeax-engine-assets', 'sfx']),
);
const submoduleBgmMetaPath = resolve(
  isPublicDistribution ? publicTemplateResourceRoot : monorepoRoot,
  ...(isPublicDistribution
    ? ['collectathon-audio', 'bgm-loop.wav.meta.json']
    : ['forgeax-engine-assets', 'collectathon-audio', 'bgm-loop.wav.meta.json']),
);
const submoduleFbxDir = resolve(
  isPublicDistribution ? publicTemplateResourceRoot : monorepoRoot,
  ...(isPublicDistribution ? ['vendor', 'fbx-test'] : ['forgeax-engine-assets', 'vendor', 'fbx-test']),
);
const submoduleGlbDir = resolve(monorepoRoot, 'forgeax-engine-assets', 'khronos-gltf-samples', 'BoxTextured');
const submoduleDejavuFontMetaPath = resolve(
  isPublicDistribution ? publicTemplateResourceRoot : monorepoRoot,
  ...(isPublicDistribution
    ? ['dejavu-fonts', 'DejaVuSansMono.ttf.meta.json']
    : ['forgeax-engine-assets', 'dejavu-fonts', 'DejaVuSansMono.ttf.meta.json']),
);
const submoduleDejavuBakedAtlasMetaPath = resolve(
  isPublicDistribution ? publicTemplateResourceRoot : monorepoRoot,
  ...(isPublicDistribution
    ? ['dejavu-fonts', 'DejaVuSansMono.atlas.png.meta.json']
    : ['forgeax-engine-assets', 'dejavu-fonts', 'DejaVuSansMono.atlas.png.meta.json']),
);
const submoduleDejavuBakedPackPath = resolve(
  isPublicDistribution ? publicTemplateResourceRoot : monorepoRoot,
  ...(isPublicDistribution
    ? ['dejavu-fonts', 'DejaVuSansMono.font.pack.json']
    : ['forgeax-engine-assets', 'dejavu-fonts', 'DejaVuSansMono.font.pack.json']),
);
const submoduleVideoDir = resolve(
  isPublicDistribution ? publicTemplateResourceRoot : monorepoRoot,
  ...(isPublicDistribution
    ? ['demo-assets', 'hello-video-cutscene']
    : ['forgeax-engine-assets', 'demo-assets', 'hello-video-cutscene']),
);
const submoduleSpriteAtlasDir = resolve(
  isPublicDistribution ? publicTemplateResourceRoot : monorepoRoot,
  ...(isPublicDistribution
    ? ['demo-assets', 'hello-sprite-atlas']
    : ['forgeax-engine-assets', 'demo-assets', 'hello-sprite-atlas']),
);
const externalAssetRoots = isPublicDistribution
  ? [
      skyMetaPath,
      submoduleJpegMetaPath,
      submoduleSfxDir,
      submoduleBgmMetaPath,
      submoduleFbxDir,
      submoduleDejavuFontMetaPath,
      submoduleDejavuBakedAtlasMetaPath,
      submoduleDejavuBakedPackPath,
      submoduleSpriteAtlasDir,
    ]
  : [
      skyMetaPath,
      submoduleJpegMetaPath,
      submoduleSfxDir,
      submoduleBgmMetaPath,
      submoduleFbxDir,
      submoduleGlbDir,
      submoduleDejavuFontMetaPath,
      submoduleDejavuBakedAtlasMetaPath,
      submoduleDejavuBakedPackPath,
      submoduleSpriteAtlasDir,
    ];
// Each selected template carries its own declaration and external dependency
// closure. Full Preview keeps every canonical group and its binary fixtures.
// Standalone templates must not eagerly cook another template's GLTF/FBX assets.
const templatePackRoots = selectTemplateAssetRoots(
  [
    {
      slug: 'game-capability-lab',
      roots: [...gameCapabilityPackRoots, ...externalAssetRoots.filter((root) => existsSync(root))],
    },
    {
      slug: 'empty',
      roots: collectAssetDeclarationRoots(resolve(templateRoot('empty', resolve(templatesDir, 'empty')), 'assets')),
    },
    {
      slug: 'game-3d',
      // Preview mounts roots explicitly instead of reading forge.json assetLibraries,
      // so the Engine Content packs the template loads are listed with it.
      roots: [
        ...collectAssetDeclarationRoots(resolve(game3dRoot, 'assets')),
        resolve(monorepoRoot, 'packages', 'content', 'assets', 'sounds.pack.ts'),
      ],
    },
    {
      slug: 'brotato-3d',
      roots: [
        skyMetaPath,
        resolve(brotatoAssetRoot, 'brotato-3d.pack.ts'),
        resolve(brotatoAssetRoot, 'game.pack.json'),
        resolve(brotatoAssetRoot, 'brotato-impact-vfx.pack.json'),
        resolve(brotatoAssetRoot, 'ui/hud.pack.json'),
      ],
    },
  ],
  selectedTemplateSlugs,
);
const studioPacks = existsSync(headStudyMesh) ? [studioPack, headStudyPack] : [studioPack];
const eyeStudy = studioOnly && existsSync(resolve(here, 'research-eye/generated/eye.glb'));
if (eyeStudy) studioPacks.push(resolve(here, 'research-eye/eye-study.pack.ts'));
const wavyStudy = studioOnly && existsSync(resolve(here, 'research-hair/generated/hair.glb'));
if (wavyStudy)
  studioPacks.push(resolve(here, 'research-hair/wavy-study.pack.ts'));
const packRoots = studioOnly ? studioPacks : surfaceOnly
  ? [...surfacePackRoots, ...(process.env.FORGEAX_WATER_DEMO === '1' ? [skyMetaPath] : [])]
  : [
      ...templatePackRoots,
      ...(selectedTemplateSlugs.length > 0 || process.env.FORGEAX_TEMPLATE_SMOKE === '1'
        ? []
        : [surfaceEvidencePackRoot, ...studioPacks, ...waterRecipePackRoots, previewUiAuthoringMetaPath]),
    ];
const particleSourceRoots = surfaceOnly ? [resolve(here, 'assets')] : selectTemplateAssetRoots(
  [
    { slug: 'game-capability-lab', roots: [templateAssetRoot] },
    { slug: 'brotato-3d', roots: [brotatoAssetRoot] },
  ],
  selectedTemplateSlugs,
);
export default defineConfig(async ({ command }) => {
  const readiness = parseProducerReadiness(process.env.FORGEAX_DEV_PACK_READINESS);
  if (!readiness.ok) {
    throw Object.assign(new Error(`${readiness.error.code}: ${readiness.error.hint}`), readiness.error);
  }
  const runtimeBinding = createStandaloneRuntimeAssetBinding('preview');
  const convoyCookers = [];
  let projectCookers: Awaited<ReturnType<typeof loadPreviewProjectCookers>> | undefined;
  if (packRoots.includes(resolve(game3dRoot, 'assets', 'player', 'character.pack.ts'))) {
    projectCookers = await loadPreviewProjectCookers(game3dRoot, resolve(monorepoRoot, 'shared-build-inputs', 'ddc'));
    convoyCookers.push(...projectCookers.session.cookers);
  }
  try {
  const sourceSnapshot = createScriptablePackSourceSnapshot();
  let initialSnapshot: typeof sourceSnapshot | undefined = sourceSnapshot;
  const runtimeInventory = await scanInventory(packRoots.filter(path => path.endsWith('.pack.ts')), {
    scriptablePack: { ...STANDARD_SCRIPTABLE_PACK_SCAN_OPTIONS, metadataOnly: true, sourceSnapshot },
  });
  if (!runtimeInventory.ok) throw runtimeInventory.error;
  const runtimeDeclarations = await Promise.all(
    [...runtimeInventory.value.declarations.values()].flatMap((declaration) =>
      declaration.format === 'pack.ts' && declaration.definition.runtime?.export !== undefined
        ? [realpath(declaration.sourcePath).then(path => [path, declaration] as const)]
        : []),
  );
  const pack = pluginPack({
      runtimeBinding,
      producerReadiness: readiness.value,
      refresh: reloadAssetHost(),
      ddc: {
        buildCacheRoot: resolve(monorepoRoot, 'shared-build-inputs', 'ddc'),
        projectDdcRoot: resolve(here, '.forgeax', 'ddc', 'v2'),
      },
      roots: packRoots,
      takeInitialSourceSnapshot() {
        const initial = initialSnapshot;
        initialSnapshot = undefined;
        return initial;
      },
      importers: [
        audioImporter,
        imageImporter,
        fbxImporter,
        gltfImporter,
        fontImporter,
        createUiImporter(),
        targetProfileImporter(),
      ],
      cookers: [
        ...convoyCookers,
        createMaterialPackCooker([
          resolve(game3dRoot, 'assets', 'shaders'),
          resolve(here, 'assets', 'shaders'),
          resolve(templateAssetRoot),
        ]),
        createTextureGeneratorPackCooker([
          resolve(game3dRoot, 'assets', 'shaders'),
          resolve(here, 'assets', 'shaders'),
          resolve(templateAssetRoot),
        ]),
        createParticleCodeNativeCookerFromRoots(particleSourceRoots),
      ],
    });
  const manifests = [
    ['game-capability-lab', resolve(gameCapabilityRoot, 'forge.json')],
    ['depth-of-field', resolve(gameCapabilityRoot, 'depth-of-field.forge.json')],
    ['brotato-3d', 'apps/showcase/brotato-3d/forge.json'],
    ['empty', 'templates/empty/forge.json'],
    ['game-3d', resolve(game3dRoot, 'forge.json')],
  ] as const;
  const runtimePacks = new Map<string, Awaited<ReturnType<typeof prepareAuthoredRuntimePacks>>['packs']>();
  const programPlugins = await Promise.all(manifests.map(async ([namespace, path]) => {
    const manifest = JSON.parse(await readFile(resolve(monorepoRoot, path), 'utf8'));
    const selected = !surfaceOnly && (!selectedTemplateSlugs.length || selectedTemplateSlugs.includes(namespace) ||
      namespace === 'depth-of-field' && selectedTemplateSlugs.includes('game-capability-lab'));
    const projectRoot = dirname(resolve(monorepoRoot, path));
    if (selected) {
      const root = await realpath(projectRoot);
      const declarations = new Map(runtimeDeclarations.filter(([sourcePath]) =>
        relative(root, sourcePath).startsWith(`assets${sep}`)));
      const { packs } = await prepareAuthoredRuntimePacks(root, declarations, sourceSnapshot);
      runtimePacks.set(namespace, packs);
    }
    const inventory = await discoverPluginAssets({ root: projectRoot, assetRoots: selected ? ['assets'] : [] });
    return pluginProgramsBuild({ namespace, projectRoot, roots: selected ? manifest.roots : {}, tools: [],
      inventory: () => publishedPluginInventory(projectRoot, inventory, pack), binding: runtimeBinding, pack });
  }));
  return ({
  define: {
    'import.meta.env.FORGEAX_EYE_STUDY': JSON.stringify(eyeStudy),
    'import.meta.env.FORGEAX_WAVY_STUDY': JSON.stringify(wavyStudy),
    ...(command === 'build' ? { 'import.meta.env.FORGEAX_ENGINE_RHI_DEBUG': JSON.stringify('0') } : {}),
  },
  // Template smoke exercises the real browser module graph, but Vite's
  // automatic dependency discovery eagerly crawls every Preview template and
  // can spend more than the CI startup budget in shader/WASM transforms before
  // opening the HTTP listener. The smoke path keeps discovery disabled and
  // lets the browser request the same modules on demand; runtime errors remain
  // observable in the existing template journey.
  ...(command === 'serve' && process.env.FORGEAX_TEMPLATE_SMOKE === '1'
      ? { optimizeDeps: {
          noDiscovery: true,
          include: ['@forgeax/engine-ui/authoring', '@forgeax/engine-ui/importer'],
        } }
      : {}),
  plugins: [
    ...(projectCookers === undefined ? [] : [projectCookers.plugin]),
    ...previewRuntimePacks(Object.fromEntries(runtimePacks)),
    forgeaxShader({
      // game-default custom materials are authored packs: the pack owns the
      // parameter contract, while the WGSL module remains the build-time
      // source. This keeps manifest paramSchema and runtime MaterialAsset in
      // lockstep on WebGPU and the WebGL2 fallback.
      // Other template servers have no game-capability-lab material users.
      // Leaving this list empty lets forgeaxShader consume the verified
      // shared engine manifest without compiling unrelated custom materials.
      materialPackages,
    }) as never,
    // RHI capture is a dev-only inspection front door. Keeping the plugin out
    // of `vite build` makes the production Preview graph free of the recorder,
    // upload route, and debug-only browser chunk.
    ...(command === 'serve' && process.env.FORGEAX_SURFACE_PROBE !== '1'
      ? [vitePluginRhiDebug()]
      : []),
    pack,
    pluginRuntimeProjection(),
    ...programPlugins,
  ],
  server: {
    ...previewPort,
    fs: {
      allow: [monorepoRoot, game3dRoot, gameCapabilityRoot],
    },
  },
  preview: previewPort,
  // VideoAsset is intentionally a runtime-only URL descriptor. Serve the
  // licensed WebM from the asset submodule without inventing a Pack importer.
  publicDir: submoduleVideoDir,
  build: {
    target: 'esnext',
    rollupOptions: {
      input: {
        main: resolve(here, 'index.html'),
        water: resolve(here, 'water.html'),
      },
    },
  },
});
  } catch (cause) {
    // Session cleanup must not replace the configuration failure.
    await projectCookers?.session.dispose().catch(() => undefined);
    throw cause;
  }
});
