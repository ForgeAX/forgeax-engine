import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { AuthoredRuntimePack } from '@forgeax/engine-app';
import { declaredPackAssets, type ScanSourceDeclaration } from '@forgeax/engine-pack/scanner';
import ts from 'typescript';
import type { DevKitAppOptions } from '../plugin-build.js';
import type { ProjectFacts } from '../types.js';
import type { PluginSourceInventory } from './plugin-assets.js';

export type ProjectBuildTarget = 'browser' | 'wechat' | 'native' | 'player';

/** Optional runtime capabilities required by a project build. */
export interface ProjectBuildClosure {
  readonly audio: boolean;
  readonly skinning: boolean;
  readonly vfx: boolean;
  readonly animation: boolean;
  readonly input: boolean;
  readonly gamepad: boolean;
  readonly physics: boolean;
  readonly terrain: boolean;
  readonly water: boolean;
  readonly ui: boolean;
  readonly videoBridge: boolean;
  readonly runtimePacks: boolean;
  readonly rhiDebug: boolean;
  readonly profiler: boolean;
}

export interface ResolveProjectBuildClosureInput {
  readonly projectRoot: string;
  readonly target: ProjectBuildTarget;
  readonly serving: boolean;
  readonly appOptions: DevKitAppOptions;
  readonly facts: Pick<ProjectFacts, 'roots' | 'assetRoots' | 'packageJson'>;
  readonly declarations?: ReadonlyMap<string, ScanSourceDeclaration>;
  readonly sourceInventory?: Pick<
    PluginSourceInventory,
    'assets' | 'sourceInputs' | 'sourceSnapshot'
  >;
  readonly authoredPacks?: readonly AuthoredRuntimePack[];
}

type MutableClosure = { -readonly [K in keyof ProjectBuildClosure]: boolean };

const AUDIO_ASSET_KINDS = new Set(['audio', 'sound-cue']);
const SKINNING_ASSET_KINDS = new Set(['skin', 'skeleton']);
const VFX_ASSET_KINDS = new Set(['particle-effect', 'vfx']);
const ANIMATION_ASSET_KINDS = new Set(['animation-clip', 'animation-graph']);
const TERRAIN_ASSET_KINDS = new Set(['terrain']);
const WATER_ASSET_KINDS = new Set([
  'water-body',
  'water-zone',
  'water-wave-set',
  'water-simulation-recipe',
]);
const UI_ASSET_KINDS = new Set(['ui']);
const VIDEO_ASSET_KINDS = new Set(['video']);

const AUDIO_COMPONENTS = new Set(['AudioSource', 'AudioListener', 'AudioEmitter']);
const SKINNING_COMPONENTS = new Set(['Skin']);
const VFX_COMPONENTS = new Set(['ParticleEffectPlayer']);
const ANIMATION_COMPONENTS = new Set([
  'AnimationPlayer',
  'AnimationPlayback',
  'AnimationLod',
  'AnimatedBy',
]);
const PHYSICS_COMPONENTS = new Set([
  'RigidBody',
  'Collider',
  'CharacterController',
  'PhysicsWorld',
]);
const TERRAIN_COMPONENTS = new Set(['Terrain']);
const WATER_COMPONENTS = new Set([
  'WaterBodyInstance',
  'WaterZoneInstance',
  'WaterTerrainProvider',
  'WaterExclusionVolume',
  'WaterFluidSimulation',
  'WaterPontoonSet',
  'WaterShallowCollider',
  'WaterFluidImpulseStream',
]);
const VIDEO_COMPONENTS = new Set(['VideoPlayer', 'VideoTexture']);

const AUDIO_IDENTIFIERS = new Set([
  'AudioSource',
  'AudioListener',
  'AudioEmitter',
  'AUDIO_ENGINE_RESOURCE_KEY',
  'createSoundCuePlayer',
  'audioPlugin',
  'audioBackendPlugin',
  'webAudioPlugin',
  'createHostAudioConsumer',
]);
const SKINNING_IDENTIFIERS = new Set(['Skin', 'skinningPlugin']);
const SKINNING_PROPERTY_KEYS = new Set(['Skin', 'skinGuids', 'skeletonGuid']);
const VFX_IDENTIFIERS = new Set([
  'ParticleEffectPlayer',
  'createVfxRuntimeHost',
  'particleEffectContribution',
]);
const ANIMATION_IDENTIFIERS = new Set([
  'AnimationPlayer',
  'AnimationPlayback',
  'AnimationLod',
  'AnimatedBy',
  'AnimationTargetId',
  'AdvanceAnimationPlayer',
  'animationPlugin',
  'bindAnimationTargets',
  'deriveAnimationTargetId',
  'defineAnimationMask',
]);
const INPUT_IDENTIFIERS = new Set([
  'INPUT_SNAPSHOT_RESOURCE_KEY',
  'InputFrameStartScan',
  'PointerTargets',
  'pointerTargetsPlugin',
  'inputPlugin',
  'attachBrowserInputBackend',
]);
const GAMEPAD_IDENTIFIERS = new Set([
  'getGamepads',
  'gamepadPlugin',
  'installGamepadControllerDb',
  'createGamepadFeedback',
  'GamepadSlotSample',
  'GamepadFeedback',
  'loadControllerDb',
  'loadBundledControllerDb',
]);
const PHYSICS_IDENTIFIERS = new Set([
  'RigidBody',
  'Collider',
  'CharacterController',
  'PhysicsWorldResource',
  'physicsComponentsPlugin',
  'ColliderShapeValue',
  'RigidBodyTypeValue',
]);
const TERRAIN_IDENTIFIERS = new Set([
  'Terrain',
  'terrainContribution',
  'createTerrainContribution',
  'terrainAssetPlugin',
  'terrainCorePlugin',
  'terrainRenderPlugin',
  'installTerrainAssetHooks',
  'installTerrainRenderHostBridge',
  'terrainSampleWorld',
  'terrainSampleHeight',
  'terrainHeight',
  'terrainNormal',
  'terrainSlope',
  'scatterOnTerrain',
  'buildTerrainAssets',
  'querySubmittedTerrainHeight',
]);
const WATER_IDENTIFIERS = new Set([
  'WaterBodyInstance',
  'WaterZoneInstance',
  'WaterTerrainProvider',
  'WaterExclusionVolume',
  'WaterFluidSimulation',
  'WaterPontoonSet',
  'WATER_SCENE_COMPONENTS',
  'buildWaterPackOutputs',
  'createWaterMaterialAsset',
  'createOceanWaterMaterialAsset',
  'createLakeWaterMaterialAsset',
  'createRiverWaterMaterialAsset',
  'createCustomWaterMaterialAsset',
  'createWaterMaterialFamilyClosure',
  'waterScenePlugin',
  'appWater',
  'kernelWater',
]);
const UI_IDENTIFIERS = new Set(['uiAssetContribution', 'mountUi', 'createBlitzUi']);
const VIDEO_IDENTIFIERS = new Set([
  'VideoAsset',
  'VideoTexture',
  'VideoPlayer',
  'videoContribution',
  'createVideoFrameHost',
  'installWorkerVideoSourceProvider',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isProjectOwnedPath(projectRoot: string, filePath: string | undefined): boolean {
  if (typeof filePath !== 'string' || filePath.length === 0) return false;
  const rel = relative(projectRoot, filePath);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  return !filePath.replaceAll('\\', '/').includes('/node_modules/');
}

function isSourceCodeFile(path: string): boolean {
  const clean = path.split('?')[0] ?? path;
  if (/(?:^|[\\/])(?:__tests__|node_modules|\.forgeax|dist)(?:[\\/]|$)/.test(clean)) return false;
  if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(clean)) return false;
  return /\.[cm]?[jt]sx?$/.test(clean);
}

function scanAssetKind(closure: MutableClosure, kind: unknown): void {
  if (typeof kind !== 'string') return;
  if (AUDIO_ASSET_KINDS.has(kind)) closure.audio = true;
  if (SKINNING_ASSET_KINDS.has(kind)) closure.skinning = true;
  if (VFX_ASSET_KINDS.has(kind)) closure.vfx = true;
  if (ANIMATION_ASSET_KINDS.has(kind)) closure.animation = true;
  if (TERRAIN_ASSET_KINDS.has(kind)) closure.terrain = true;
  if (WATER_ASSET_KINDS.has(kind)) closure.water = true;
  if (UI_ASSET_KINDS.has(kind)) closure.ui = true;
  if (VIDEO_ASSET_KINDS.has(kind)) closure.videoBridge = true;
}

function scanComponentName(closure: MutableClosure, name: string): void {
  if (AUDIO_COMPONENTS.has(name)) closure.audio = true;
  if (SKINNING_COMPONENTS.has(name)) closure.skinning = true;
  if (VFX_COMPONENTS.has(name)) closure.vfx = true;
  if (ANIMATION_COMPONENTS.has(name)) closure.animation = true;
  if (PHYSICS_COMPONENTS.has(name)) closure.physics = true;
  if (TERRAIN_COMPONENTS.has(name)) closure.terrain = true;
  if (WATER_COMPONENTS.has(name)) closure.water = true;
  if (VIDEO_COMPONENTS.has(name)) closure.videoBridge = true;
}

function matchesEngineSubpath(sub: string, prefix: string): boolean {
  return sub === prefix || sub.startsWith(`${prefix}/`);
}

function scanPhysicsOrTerrainSpecifier(closure: MutableClosure, sub: string): boolean {
  if (
    matchesEngineSubpath(sub, 'physics') ||
    matchesEngineSubpath(sub, 'physics-rapier2d') ||
    matchesEngineSubpath(sub, 'physics-rapier3d')
  ) {
    closure.physics = true;
    return true;
  }
  if (matchesEngineSubpath(sub, 'terrain') || sub === 'assets-runtime/terrain') {
    closure.terrain = true;
    return true;
  }
  return false;
}

function scanUiOrRuntimePackSpecifier(closure: MutableClosure, sub: string): boolean {
  if (matchesEngineSubpath(sub, 'ui') || matchesEngineSubpath(sub, 'ui-blitz')) {
    closure.ui = true;
    return true;
  }
  if (
    sub === 'pack/runtime' ||
    sub === 'pack/runtime-browser' ||
    matchesEngineSubpath(sub, 'import')
  ) {
    closure.runtimePacks = true;
    return true;
  }
  return false;
}

function scanEngineSpecifier(closure: MutableClosure, specifier: string): void {
  const match = /^@forgeax\/engine(?:\/|-)(.+)$/.exec(specifier);
  if (!match) return;
  const sub = match[1] ?? '';
  if (matchesEngineSubpath(sub, 'audio')) closure.audio = true;
  else if (sub === 'geometry/skinning') closure.skinning = true;
  else if (matchesEngineSubpath(sub, 'vfx')) closure.vfx = true;
  else if (matchesEngineSubpath(sub, 'animation')) closure.animation = true;
  else if (
    sub === 'input/gamepad' ||
    sub === 'input/controller-db' ||
    sub === 'input/controller-db-data'
  ) {
    closure.input = true;
    closure.gamepad = true;
  } else if (matchesEngineSubpath(sub, 'input')) closure.input = true;
  else if (matchesEngineSubpath(sub, 'rhi-debug')) closure.rhiDebug = true;
  else if (matchesEngineSubpath(sub, 'profiler')) closure.profiler = true;
  else if (matchesEngineSubpath(sub, 'water')) closure.water = true;
  else if (!scanPhysicsOrTerrainSpecifier(closure, sub)) {
    scanUiOrRuntimePackSpecifier(closure, sub);
  }
}

function scanSettingsObject(closure: MutableClosure, settings: unknown): void {
  if (!isRecord(settings)) return;
  if (settings.audio !== undefined) closure.audio = true;
  if (isRecord(settings.simulation)) {
    if (settings.simulation.physics !== undefined) closure.physics = true;
    if (settings.simulation.animation !== undefined) closure.animation = true;
  }
}

function scanConfigurationObject(closure: MutableClosure, configuration: unknown): void {
  if (!isRecord(configuration)) return;
  scanSettingsObject(closure, configuration.settings);
  if (Array.isArray(configuration.deviceProfiles)) {
    for (const profile of configuration.deviceProfiles) {
      if (isRecord(profile)) scanSettingsObject(closure, profile.settings);
    }
  }
}

function scanAppOptionsObject(closure: MutableClosure, value: unknown): void {
  if (!isRecord(value)) return;
  if (value.water === true) closure.water = true;
  if (Array.isArray(value.vfxDependencies) && value.vfxDependencies.length > 0) closure.vfx = true;
  scanConfigurationObject(closure, value.configuration);
}

function scanSceneEntities(closure: MutableClosure, entities: unknown): void {
  if (!isRecord(entities)) return;
  for (const entity of Object.values(entities)) {
    if (!isRecord(entity)) continue;
    const components = isRecord(entity.components) ? entity.components : entity;
    for (const name of Object.keys(components)) scanComponentName(closure, name);
  }
}

function scanPackJsonValue(
  closure: MutableClosure,
  value: Parameters<typeof declaredPackAssets>[0],
): void {
  for (const asset of declaredPackAssets(value)) {
    scanAssetKind(closure, asset.kind);
    const payload = asset.payload;
    if (!isRecord(payload)) continue;
    if (asset.kind === 'plugin') {
      if (isRecord(payload.module) && typeof payload.module.specifier === 'string') {
        scanEngineSpecifier(closure, payload.module.specifier);
      }
      scanAppOptionsObject(closure, payload.config);
    } else if (asset.kind === 'scene') {
      scanSceneEntities(closure, payload.entities);
    }
  }
}

function scanIdentifier(closure: MutableClosure, name: string): void {
  if (AUDIO_IDENTIFIERS.has(name)) closure.audio = true;
  if (SKINNING_IDENTIFIERS.has(name)) closure.skinning = true;
  if (VFX_IDENTIFIERS.has(name)) closure.vfx = true;
  if (ANIMATION_IDENTIFIERS.has(name)) closure.animation = true;
  if (INPUT_IDENTIFIERS.has(name)) closure.input = true;
  if (GAMEPAD_IDENTIFIERS.has(name)) {
    closure.input = true;
    closure.gamepad = true;
  }
  if (PHYSICS_IDENTIFIERS.has(name)) closure.physics = true;
  if (TERRAIN_IDENTIFIERS.has(name)) closure.terrain = true;
  if (WATER_IDENTIFIERS.has(name)) closure.water = true;
  if (UI_IDENTIFIERS.has(name)) closure.ui = true;
  if (VIDEO_IDENTIFIERS.has(name)) closure.videoBridge = true;
}

function propertyNameText(node: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) return node.text;
  return undefined;
}

function hasValueImportBinding(clause: ts.ImportClause | undefined): boolean {
  if (clause === undefined) return true;
  if (clause.isTypeOnly) return false;
  if (clause.name !== undefined) return true;
  const bindings = clause.namedBindings;
  if (bindings === undefined) return false;
  return ts.isNamespaceImport(bindings) || bindings.elements.some((el) => !el.isTypeOnly);
}

function scanImportOrExportDeclaration(closure: MutableClosure, node: ts.Node): boolean {
  if (ts.isImportDeclaration(node)) {
    if (ts.isStringLiteral(node.moduleSpecifier) && hasValueImportBinding(node.importClause)) {
      scanEngineSpecifier(closure, node.moduleSpecifier.text);
    }
    return true;
  }
  if (ts.isExportDeclaration(node)) {
    if (!node.isTypeOnly && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      scanEngineSpecifier(closure, node.moduleSpecifier.text);
    }
    return true;
  }
  return false;
}

function isTypeOnlyAstNode(node: ts.Node): boolean {
  return (
    ts.isImportTypeNode(node) ||
    ts.isTypeReferenceNode(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node)
  );
}

function scanDynamicImportOrRequire(closure: MutableClosure, node: ts.CallExpression): void {
  const firstArg = node.arguments[0];
  if (!firstArg || !ts.isStringLiteralLike(firstArg)) return;
  const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
  const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
  if (isDynamicImport || isRequire) scanEngineSpecifier(closure, firstArg.text);
}

function scanPropertyAssignmentNode(closure: MutableClosure, node: ts.PropertyAssignment): void {
  const key = propertyNameText(node.name);
  if (key === undefined) return;
  if (key === 'kind' && ts.isStringLiteralLike(node.initializer)) {
    scanAssetKind(closure, node.initializer.text);
  } else if (
    SKINNING_PROPERTY_KEYS.has(key) ||
    (key === 'skinned' && node.initializer.kind === ts.SyntaxKind.TrueKeyword)
  ) {
    closure.skinning = true;
  } else {
    scanComponentName(closure, key);
  }
}

function scanTypeScriptSource(closure: MutableClosure, filePath: string, text: string): void {
  const kind = filePath.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : filePath.endsWith('.jsx')
      ? ts.ScriptKind.JSX
      : /\.[cm]?js$/.test(filePath)
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;
  const source = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, kind);

  const visit = (node: ts.Node): void => {
    if (scanImportOrExportDeclaration(closure, node) || isTypeOnlyAstNode(node)) return;
    if (ts.isCallExpression(node)) scanDynamicImportOrRequire(closure, node);
    if (ts.isPropertyAssignment(node)) {
      scanPropertyAssignmentNode(closure, node);
      visit(node.initializer);
      return;
    }
    if (ts.isIdentifier(node)) {
      scanIdentifier(closure, node.text);
      return;
    }
    ts.forEachChild(node, visit);
  };

  visit(source);
}

function resolveLocalModule(basePath: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.')) return undefined;
  const raw = resolve(dirname(basePath), specifier.split('?')[0] ?? specifier);
  const candidates = [raw];
  if (/\.[cm]?js$/.test(raw)) {
    candidates.push(raw.replace(/\.[cm]?js$/, '.ts'), raw.replace(/\.[cm]?js$/, '.mts'));
  }
  if (!extname(raw)) {
    candidates.push(
      ...['.ts', '.mts', '.tsx', '.js', '.mjs', '/index.ts', '/index.js'].map((ext) => raw + ext),
    );
  }
  return candidates.find((candidate) => existsSync(candidate));
}

function collectLocalImports(filePath: string, text: string): readonly string[] {
  const specs: string[] = [];
  const source = ts.createSourceFile(
    filePath,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      if (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly) return;
      if (ts.isExportDeclaration(node) && node.isTypeOnly) return;
      specs.push(node.moduleSpecifier.text);
      return;
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      specs.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return specs;
}

function scanAuthoredPacksClosure(
  closure: MutableClosure,
  authoredPacks: ResolveProjectBuildClosureInput['authoredPacks'],
): void {
  if (!authoredPacks || authoredPacks.length === 0) return;
  closure.runtimePacks = true;
  for (const pack of authoredPacks) {
    for (const specifier of Object.keys(pack.program.imports ?? {})) {
      scanEngineSpecifier(closure, specifier);
    }
    for (const kind of Object.values(pack.source.runtime?.outputs ?? {})) {
      scanAssetKind(closure, kind);
    }
    scanSceneComponentDeclarations(closure, pack.source.sceneComponents);
  }
}

function collectDeclarationCandidates(
  closure: MutableClosure,
  projectRoot: string,
  declarations: ResolveProjectBuildClosureInput['declarations'],
  candidateFiles: Set<string>,
): void {
  if (!declarations) return;
  for (const declaration of declarations.values()) {
    // Unreferenced shared asset libraries (e.g. @forgeax/engine/content) must
    // not turn on optional runtime subsystems for games that never use them.
    if (!isProjectOwnedPath(projectRoot, declaration.sourcePath)) continue;
    if (declaration.format === 'meta.json') {
      // An imported scene can introduce components before any project code
      // references them, including when a packaged plugin loads the scene.
      for (const asset of declaration.value.subAssets) scanAssetKind(closure, asset.kind);
      continue;
    }
    if (declaration.format === 'pack.json') {
      scanPackJsonValue(closure, declaration.value);
      continue;
    }
    if (declaration.format !== 'pack.ts') continue;
    if (declaration.definition.runtime?.export !== undefined) closure.runtimePacks = true;
    scanSceneComponentDeclarations(closure, declaration.definition.sceneComponents);
    candidateFiles.add(declaration.sourcePath);
    for (const dep of declaration.sourceClosure) {
      if (isProjectOwnedPath(projectRoot, dep.path) && isSourceCodeFile(dep.path)) {
        candidateFiles.add(dep.path);
      }
    }
  }
}

function scanSceneComponentDeclarations(closure: MutableClosure, sceneComponents: unknown): void {
  if (!Array.isArray(sceneComponents)) return;
  for (const entry of sceneComponents) {
    if (isRecord(entry) && typeof entry.name === 'string') scanComponentName(closure, entry.name);
  }
}

function collectInventoryCandidates(
  closure: MutableClosure,
  projectRoot: string,
  sourceInventory: ResolveProjectBuildClosureInput['sourceInventory'],
  rootGuids: ReadonlySet<string>,
  candidateFiles: Set<string>,
): void {
  if (!sourceInventory) return;
  for (const path of sourceInventory.sourceInputs?.keys() ?? []) {
    if (isProjectOwnedPath(projectRoot, path) && isSourceCodeFile(path)) candidateFiles.add(path);
  }
  for (const [guid, record] of sourceInventory.assets?.entries() ?? []) {
    if (!isProjectOwnedPath(projectRoot, record.sourcePath) && !rootGuids.has(guid)) continue;
    if (typeof record.module === 'string') {
      scanEngineSpecifier(closure, record.module);
      if (record.module.startsWith('/') && isSourceCodeFile(record.module)) {
        candidateFiles.add(record.module);
      }
    }
    scanAppOptionsObject(closure, record.source?.config);
  }
}

function scanSourceClosureQueue(
  closure: MutableClosure,
  candidateFiles: ReadonlySet<string>,
): void {
  const scanned = new Set<string>();
  const queue = [...candidateFiles];
  while (queue.length > 0) {
    const filePath = queue.shift();
    if (!filePath || scanned.has(filePath)) continue;
    scanned.add(filePath);
    if (!isSourceCodeFile(filePath) || !existsSync(filePath)) continue;
    const text = readSourceText(filePath);
    if (text === undefined) continue;
    scanTypeScriptSource(closure, filePath, text);
    enqueueLocalImports(filePath, text, scanned, queue);
  }
}

function readSourceText(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

function enqueueLocalImports(
  filePath: string,
  text: string,
  scanned: ReadonlySet<string>,
  queue: string[],
): void {
  for (const specifier of collectLocalImports(filePath, text)) {
    const target = resolveLocalModule(filePath, specifier);
    if (target && !scanned.has(target) && isSourceCodeFile(target)) queue.push(target);
  }
}

function applyTargetCapabilityRules(closure: MutableClosure, target: ProjectBuildTarget): void {
  if (target === 'wechat') {
    closure.ui = true;
    closure.videoBridge = false;
  } else if (target === 'native' || target === 'player') {
    closure.videoBridge = false;
  }
}

/**
 * Single authoritative build-time capability closure planner.
 *
 * Inspects `devkitAppOptions`, `forge.json` / plugin asset declarations,
 * authored Runtime Packs, project source AST imports/identifiers, and target
 * capabilities to determine which optional runtime subsystems a build needs.
 */
export function resolveProjectBuildClosure(
  input: ResolveProjectBuildClosureInput,
): ProjectBuildClosure {
  const closure: MutableClosure = {
    audio: false,
    skinning: false,
    vfx: false,
    animation: false,
    input: false,
    gamepad: false,
    physics: false,
    terrain: false,
    water: false,
    ui: false,
    videoBridge: false,
    runtimePacks: false,
    rhiDebug: false,
    profiler: false,
  };

  scanAppOptionsObject(closure, input.appOptions);
  scanAuthoredPacksClosure(closure, input.authoredPacks);

  const rootGuids = new Set(
    Object.values(input.facts.roots).filter((v): v is string => typeof v === 'string'),
  );
  const candidateFiles = new Set<string>();
  collectDeclarationCandidates(closure, input.projectRoot, input.declarations, candidateFiles);
  collectInventoryCandidates(
    closure,
    input.projectRoot,
    input.sourceInventory,
    rootGuids,
    candidateFiles,
  );
  for (const feature of input.appOptions.renderFeatures ?? []) {
    const resolved = resolve(input.projectRoot, feature.module);
    if (isSourceCodeFile(resolved)) candidateFiles.add(resolved);
  }

  scanSourceClosureQueue(closure, candidateFiles);
  applyTargetCapabilityRules(closure, input.target);
  return Object.freeze(closure);
}
