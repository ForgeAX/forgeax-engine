import type { Dirent } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { GpuTextures, Materials } from '@forgeax/engine-render';
import { KernelCustomSurfaceSync, type KernelSceneSource } from '@forgeax/engine-render-kernel';
import {
  collectMaterialSources,
  compileShader,
  materialShaderSourceRoots,
} from '@forgeax/engine-shader-compiler';
import { type MaterialParameter, type MaterialValue, ok } from '@forgeax/engine-types';
import type tsType from 'typescript';
import type { ProjectFacts } from './types.js';

type InlineSurfaceShadingModel =
  | 'default-lit'
  | 'clear-coat'
  | 'two-sided-foliage'
  | 'cloth'
  | 'subsurface'
  | 'subsurface-profile'
  | 'preintegrated-skin'
  | 'thin-translucent'
  | 'hair'
  | 'eye';

export type InlineWgslKind = 'material-surface' | 'terrain-surface' | 'gpu-texture-pbr';

export interface InlineWgslFailure {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly kind: InlineWgslKind;
  readonly diagnostic: string;
  readonly hint: string;
}

export interface InlineWgslCheckReport {
  readonly checked: number;
  readonly skippedDynamic: number;
  readonly failures: readonly InlineWgslFailure[];
}

interface ExtractedMaterialSnippet {
  readonly kind: 'material-surface';
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly wgsl: string;
  readonly shadingModel?: InlineSurfaceShadingModel;
  readonly parameters: readonly MaterialParameter[];
}

interface ExtractedTerrainSnippet {
  readonly kind: 'terrain-surface';
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly wgsl: string;
}

interface ExtractedBakePbrSnippet {
  readonly kind: 'gpu-texture-pbr';
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly heightWgsl?: string;
  readonly colorizeWgsl?: string;
  readonly paramNames: readonly string[];
  readonly inputNames: readonly string[];
  readonly ao: boolean;
  readonly curvature: boolean;
}

type ExtractedInlineWgsl =
  | ExtractedMaterialSnippet
  | ExtractedTerrainSnippet
  | ExtractedBakePbrSnippet;

const IGNORED_DIRS = new Set([
  '.git',
  '.forgeax',
  '.forgeax-debug',
  '.forgeax-harness',
  '.worktrees',
  'node_modules',
  'dist',
  'coverage',
  '__tests__',
]);

const VALID_SHADING_MODELS = new Set<string>([
  'default-lit',
  'clear-coat',
  'two-sided-foliage',
  'cloth',
  'subsurface',
  'subsurface-profile',
  'preintegrated-skin',
  'thin-translucent',
  'hair',
  'eye',
]);

const VALID_PARAM_TYPES = new Set<string>([
  'bool',
  'f32',
  'i32',
  'u32',
  'vec2',
  'vec3',
  'vec4',
  'color',
  'texture',
  'texture_2d_array',
  'texture_3d',
  'texture_cube',
  'texture_external',
]);

let cachedTs: typeof tsType | undefined;
let cachedEngineModules: Map<string, string> | undefined;

async function loadTypeScript(): Promise<typeof tsType> {
  if (!cachedTs) {
    const mod = await import('typescript');
    cachedTs = mod.default ?? (mod as unknown as typeof tsType);
  }
  return cachedTs;
}

async function loadEngineWgslModule(moduleId: string): Promise<string> {
  if (cachedEngineModules === undefined) {
    const engineRoots = materialShaderSourceRoots();
    const sources = await collectMaterialSources(engineRoots, engineRoots);
    cachedEngineModules = new Map(
      sources.engine.map((r) => [
        r.moduleId,
        r.source.replace(/^[ \t]*#define_import_path[^\n]*\n/m, ''),
      ]),
    );
  }
  const source = cachedEngineModules.get(moduleId);
  if (source === undefined) {
    throw new Error(`${moduleId} WGSL contract not found in engine shader roots`);
  }
  return source;
}

const PROCEDURAL_V1_USAGE_RE = /\bproc[A-Z]\w*\b|\bProc(?:Voronoi|Tile)\b/;

async function walkAuthoringTsFiles(dir: string, out: Set<string>): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      await walkAuthoringTsFiles(full, out);
      continue;
    }
    if (!entry.isFile()) continue;
    if (!/\.(?:tsx?|mts)$/.test(entry.name)) continue;
    if (/\.(?:d\.ts|test\.[^.]+|spec\.[^.]+)$/.test(entry.name)) continue;
    out.add(full);
  }
}

function unwrapExpression(ts: typeof tsType, expr: tsType.Expression): tsType.Expression {
  let current = expr;
  for (;;) {
    if (ts.isParenthesizedExpression(current) || ts.isAsExpression(current)) {
      current = current.expression;
    } else if (ts.isSatisfiesExpression(current)) {
      current = current.expression;
    } else {
      return current;
    }
  }
}

function resolveStaticString(
  ts: typeof tsType,
  expr: tsType.Expression,
  constStrings: ReadonlyMap<string, string>,
): { readonly kind: 'static'; readonly value: string } | { readonly kind: 'dynamic' } {
  const unwrapped = unwrapExpression(ts, expr);
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return { kind: 'static', value: unwrapped.text };
  }
  if (ts.isIdentifier(unwrapped)) {
    const known = constStrings.get(unwrapped.text);
    return known !== undefined ? { kind: 'static', value: known } : { kind: 'dynamic' };
  }
  if (
    ts.isBinaryExpression(unwrapped) &&
    unwrapped.operatorToken.kind === ts.SyntaxKind.PlusToken
  ) {
    const left = resolveStaticString(ts, unwrapped.left, constStrings);
    const right = resolveStaticString(ts, unwrapped.right, constStrings);
    if (left.kind === 'static' && right.kind === 'static') {
      return { kind: 'static', value: left.value + right.value };
    }
  }
  return { kind: 'dynamic' };
}

function propertyNameText(ts: typeof tsType, name: tsType.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text;
  return undefined;
}

function findObjectProperty(
  ts: typeof tsType,
  obj: tsType.ObjectLiteralExpression,
  propName: string,
): tsType.Expression | undefined {
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop) && propertyNameText(ts, prop.name) === propName) {
      return prop.initializer;
    }
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === propName) {
      return prop.name;
    }
  }
  return undefined;
}

function extractStaticParameters(
  ts: typeof tsType,
  expr: tsType.Expression | undefined,
): readonly MaterialParameter[] {
  if (!expr) return [];
  const unwrapped = unwrapExpression(ts, expr);
  if (!ts.isArrayLiteralExpression(unwrapped)) return [];
  const out: MaterialParameter[] = [];
  for (const el of unwrapped.elements) {
    if (!ts.isObjectLiteralExpression(el)) continue;
    const nameExpr = findObjectProperty(ts, el, 'name');
    const typeExpr = findObjectProperty(ts, el, 'type');
    if (!nameExpr || !typeExpr) continue;
    const nameNode = unwrapExpression(ts, nameExpr);
    const typeNode = unwrapExpression(ts, typeExpr);
    if (!ts.isStringLiteral(nameNode) || !ts.isStringLiteral(typeNode)) continue;
    if (!VALID_PARAM_TYPES.has(typeNode.text)) continue;
    out.push({ name: nameNode.text, type: typeNode.text as MaterialParameter['type'] });
  }
  return out;
}

function extractObjectKeys(
  ts: typeof tsType,
  expr: tsType.Expression | undefined,
): readonly string[] {
  if (!expr) return [];
  const unwrapped = unwrapExpression(ts, expr);
  if (!ts.isObjectLiteralExpression(unwrapped)) return [];
  const keys: string[] = [];
  for (const prop of unwrapped.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const key = propertyNameText(ts, prop.name);
      if (key) keys.push(key);
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      keys.push(prop.name.text);
    }
  }
  return keys;
}

function collectStaticConstStrings(ts: typeof tsType, sf: tsType.SourceFile): Map<string, string> {
  const constStrings = new Map<string, string>();
  const visit = (node: tsType.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const resolved = resolveStaticString(ts, node.initializer, constStrings);
      if (resolved.kind === 'static') {
        constStrings.set(node.name.text, resolved.value);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return constStrings;
}

function enclosingCallName(ts: typeof tsType, obj: tsType.ObjectLiteralExpression): string {
  const parent = obj.parent;
  if (!parent || !ts.isCallExpression(parent)) return '';
  return parent.expression.getText();
}

function extractSurfaceWgslFromObject(
  ts: typeof tsType,
  sf: tsType.SourceFile,
  relFile: string,
  node: tsType.ObjectLiteralExpression,
  constStrings: ReadonlyMap<string, string>,
): {
  readonly snippet?: ExtractedMaterialSnippet | ExtractedTerrainSnippet;
  readonly dynamic: boolean;
} {
  const surfaceExpr = findObjectProperty(ts, node, 'surfaceWgsl');
  if (!surfaceExpr) return { dynamic: false };
  const resolved = resolveStaticString(ts, surfaceExpr, constStrings);
  if (resolved.kind === 'dynamic') return { dynamic: true };
  if (resolved.value.trim().length === 0) return { dynamic: false };
  const pos = sf.getLineAndCharacterOfPosition(surfaceExpr.getStart(sf));
  const callName = enclosingCallName(ts, node);
  const isTerrain =
    /\bfn\s+evaluate_terrain_surface\b/.test(resolved.value) ||
    /\b(?:cookTerrain|createTerrain|Terrain)\b/.test(callName);
  if (isTerrain) {
    return {
      dynamic: false,
      snippet: {
        kind: 'terrain-surface',
        file: relFile,
        line: pos.line + 1,
        column: pos.character + 1,
        wgsl: resolved.value,
      },
    };
  }
  const shadingExpr = findObjectProperty(ts, node, 'shadingModel');
  const shadingVal = shadingExpr ? resolveStaticString(ts, shadingExpr, constStrings) : undefined;
  const shadingModel =
    shadingVal?.kind === 'static' && VALID_SHADING_MODELS.has(shadingVal.value)
      ? (shadingVal.value as InlineSurfaceShadingModel)
      : undefined;
  return {
    dynamic: false,
    snippet: {
      kind: 'material-surface',
      file: relFile,
      line: pos.line + 1,
      column: pos.character + 1,
      wgsl: resolved.value,
      ...(shadingModel === undefined ? {} : { shadingModel }),
      parameters: extractStaticParameters(ts, findObjectProperty(ts, node, 'parameters')),
    },
  };
}

function extractBakePbrFromObject(
  ts: typeof tsType,
  sf: tsType.SourceFile,
  relFile: string,
  node: tsType.ObjectLiteralExpression,
  constStrings: ReadonlyMap<string, string>,
): { readonly snippet?: ExtractedBakePbrSnippet; readonly dynamic: boolean } {
  const heightExpr = findObjectProperty(ts, node, 'heightWgsl');
  const colorizeExpr = findObjectProperty(ts, node, 'colorizeWgsl');
  if (!heightExpr && !colorizeExpr) return { dynamic: false };
  const heightRes = heightExpr ? resolveStaticString(ts, heightExpr, constStrings) : undefined;
  const colorizeRes = colorizeExpr
    ? resolveStaticString(ts, colorizeExpr, constStrings)
    : undefined;
  if (heightRes?.kind === 'dynamic' || colorizeRes?.kind === 'dynamic') return { dynamic: true };
  const hasHeight = heightRes !== undefined && heightRes.value.trim().length > 0;
  const hasColorize = colorizeRes !== undefined && colorizeRes.value.trim().length > 0;
  if (!hasHeight && !hasColorize) return { dynamic: false };
  const anchor = heightExpr ?? colorizeExpr ?? node;
  const pos = sf.getLineAndCharacterOfPosition(anchor.getStart(sf));
  const aoExpr = findObjectProperty(ts, node, 'ao');
  const curvExpr = findObjectProperty(ts, node, 'curvature');
  return {
    dynamic: false,
    snippet: {
      kind: 'gpu-texture-pbr',
      file: relFile,
      line: pos.line + 1,
      column: pos.character + 1,
      ...(heightRes ? { heightWgsl: heightRes.value } : {}),
      ...(colorizeRes ? { colorizeWgsl: colorizeRes.value } : {}),
      paramNames: extractObjectKeys(ts, findObjectProperty(ts, node, 'params')),
      inputNames: extractObjectKeys(ts, findObjectProperty(ts, node, 'inputs')),
      ao: aoExpr ? unwrapExpression(ts, aoExpr).kind !== ts.SyntaxKind.FalseKeyword : true,
      curvature: curvExpr
        ? unwrapExpression(ts, curvExpr).kind !== ts.SyntaxKind.FalseKeyword
        : true,
    },
  };
}

function extractInlineWgslFromSource(
  ts: typeof tsType,
  relFile: string,
  text: string,
): { readonly snippets: readonly ExtractedInlineWgsl[]; readonly skippedDynamic: number } {
  const sf = ts.createSourceFile(relFile, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const constStrings = collectStaticConstStrings(ts, sf);
  const snippets: ExtractedInlineWgsl[] = [];
  let skippedDynamic = 0;

  const visit = (node: tsType.Node): void => {
    if (ts.isObjectLiteralExpression(node)) {
      const surface = extractSurfaceWgslFromObject(ts, sf, relFile, node, constStrings);
      if (surface.dynamic) skippedDynamic += 1;
      else if (surface.snippet) snippets.push(surface.snippet);

      const bake = extractBakePbrFromObject(ts, sf, relFile, node, constStrings);
      if (bake.dynamic) skippedDynamic += 1;
      else if (bake.snippet) snippets.push(bake.snippet);
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return { snippets, skippedDynamic };
}

function stubValueForParameterType(type: MaterialParameter['type']): MaterialValue {
  switch (type) {
    case 'bool':
      return false;
    case 'i32':
    case 'u32':
      return 0;
    case 'vec2':
      return [0.5, 0.5];
    case 'vec3':
      return [0.5, 0.5, 0.5];
    case 'vec4':
    case 'color':
      return [0.5, 0.5, 0.5, 1];
    case 'texture':
    case 'texture_2d_array':
    case 'texture_3d':
    case 'texture_cube':
    case 'texture_external':
      return '00000000-0000-0000-0000-000000000000';
    default:
      return 0.5;
  }
}

function inferActionableHint(kind: InlineWgslKind, diagnostic: string): string {
  if (
    kind === 'material-surface' &&
    (/(?:member|field|property)\s+['`"]?ao['`"]?\b/i.test(diagnostic) ||
      /\b['`"]?ao['`"]?\s+(?:not found|does not exist|is not a member)/i.test(diagnostic) ||
      /no\s+(?:member|field)\s+named\s+['`"]?ao['`"]?/i.test(diagnostic) ||
      /\bs\.ao\b/.test(diagnostic))
  ) {
    return "SurfaceData uses 'occlusion' (not 'ao'); run `forgeax api --wgsl SurfaceData` to inspect exact fields.";
  }
  if (kind === 'terrain-surface' && /\bproc[A-Z][A-Za-z0-9_]*\b/.test(diagnostic)) {
    return 'Terrain surfaceWgsl does not auto-inject procedural_v1 (proc*) helpers; define small local WGSL helper functions or bake textures with GpuTextures.bakePbr.';
  }
  if (/\b(?:macro|ref|type|match|mod)\b.*(?:reserved|expected)/i.test(diagnostic)) {
    return 'Avoid WGSL reserved words as variable names (`macro`, `ref`, `type`, `match`, `mod`).';
  }
  if (kind === 'terrain-surface') {
    return 'Fix the terrain surfaceWgsl WGSL error; run `forgeax api --wgsl TerrainSurfaceInput,TerrainSurface` to verify exact struct fields.';
  }
  if (kind === 'material-surface') {
    return 'Fix the material surfaceWgsl WGSL error; run `forgeax api --wgsl SurfaceInput,SurfaceData` to verify exact struct fields.';
  }
  return 'Fix the GpuTextures.bakePbr WGSL error before running dev start / dev look.';
}

async function validateTerrainSnippet(
  snippet: ExtractedTerrainSnippet,
): Promise<InlineWgslFailure | undefined> {
  const contract = await loadEngineWgslModule('forgeax_material::terrain_surface_v1');
  const harness = [
    contract,
    snippet.wgsl,
    '@fragment',
    'fn _fx_validate_terrain_surface() -> @location(0) vec4<f32> {',
    '  let _in = TerrainSurfaceInput(',
    '    vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0, 1.0, 0.0), 0.0,',
    '    vec3<f32>(0.0, 0.0, 1.0), 0.0, vec4<i32>(0, -1, -1, -1),',
    '    vec4<f32>(1.0, 0.0, 0.0, 0.0), 0, vec4<f32>(0.0),',
    '  );',
    '  let _base = TerrainSurface(vec3<f32>(0.5), vec3<f32>(0.0, 1.0, 0.0), 0.5, 0.0, 1.0, vec3<f32>(0.0), 1.0);',
    '  let _out = evaluate_terrain_surface(_in, _base);',
    '  return vec4<f32>(_out.baseColor + _out.normal * 0.0 + _out.emissive * 0.0, _out.roughness + _out.metallic + _out.ao + _out.alpha);',
    '}',
  ].join('\n');
  const compiled = await compileShader(harness, { id: `${snippet.file}:${snippet.line}` });
  if (compiled.ok) return undefined;
  const diagnostic = compiled.error.message;
  return {
    file: snippet.file,
    line: snippet.line,
    column: snippet.column,
    kind: snippet.kind,
    diagnostic,
    hint: inferActionableHint(snippet.kind, diagnostic),
  };
}

async function validateMaterialSnippet(
  snippet: ExtractedMaterialSnippet,
): Promise<InlineWgslFailure | undefined> {
  const values: Record<string, MaterialValue> = {};
  for (const param of snippet.parameters) {
    values[param.name] = stubValueForParameterType(param.type);
  }
  const hasParams = snippet.parameters.length > 0;
  let mat: ReturnType<typeof Materials.standard>;
  try {
    mat =
      snippet.shadingModel !== undefined
        ? Materials.surface({
            shadingModel: snippet.shadingModel,
            surfaceWgsl: snippet.wgsl,
            ...(hasParams ? { parameters: snippet.parameters, values } : {}),
          } as Parameters<typeof Materials.surface>[0])
        : Materials.standard({
            surfaceWgsl: snippet.wgsl,
            ...(hasParams ? { parameters: snippet.parameters, values } : {}),
          });
  } catch (cause) {
    const diagnostic = cause instanceof Error ? cause.message : String(cause);
    return {
      file: snippet.file,
      line: snippet.line,
      column: snippet.column,
      kind: snippet.kind,
      diagnostic,
      hint: inferActionableHint(snippet.kind, diagnostic),
    };
  }
  let shaderCount = 0;
  const stubSource = {
    supportsScene4Bgl: true,
    registerCustomShader: () => ok(++shaderCount),
  } as unknown as KernelSceneSource;
  let resolved: ReturnType<KernelCustomSurfaceSync['resolveSurface']>;
  try {
    resolved = new KernelCustomSurfaceSync().resolveSurface(
      stubSource,
      mat,
      undefined,
      undefined,
      undefined,
    );
  } catch (cause) {
    const diagnostic = cause instanceof Error ? cause.message : String(cause);
    return {
      file: snippet.file,
      line: snippet.line,
      column: snippet.column,
      kind: snippet.kind,
      diagnostic,
      hint: inferActionableHint(snippet.kind, diagnostic),
    };
  }
  const code = resolved?.compiledWgsl;
  if (!code) {
    const diagnostic = 'material surfaceWgsl could not be composed into a valid shader program';
    return {
      file: snippet.file,
      line: snippet.line,
      column: snippet.column,
      kind: snippet.kind,
      diagnostic,
      hint: inferActionableHint(snippet.kind, diagnostic),
    };
  }
  const compiled = await compileShader(code, { id: `${snippet.file}:${snippet.line}` });
  if (compiled.ok) return undefined;
  const diagnostic = compiled.error.message;
  return {
    file: snippet.file,
    line: snippet.line,
    column: snippet.column,
    kind: snippet.kind,
    diagnostic,
    hint: inferActionableHint(snippet.kind, diagnostic),
  };
}

async function validateBakePbrSnippet(
  snippet: ExtractedBakePbrSnippet,
): Promise<InlineWgslFailure | undefined> {
  if (!snippet.heightWgsl || !snippet.colorizeWgsl) return undefined;
  const createdPasses: Array<{ readonly name: string; readonly wgsl: string }> = [];
  let nextHandleId = 1;
  const stubAssets = {
    guidOf: () => `00000000-0000-0000-0000-${String(nextHandleId).padStart(12, '0')}`,
    release: () => ok(undefined),
    create: (asset: unknown) => {
      if (asset !== null && typeof asset === 'object') {
        const passes = Reflect.get(asset, 'passes');
        if (Array.isArray(passes)) {
          for (const pass of passes) {
            if (pass === null || typeof pass !== 'object') continue;
            const program = Reflect.get(pass, 'program');
            if (
              program !== null &&
              typeof program === 'object' &&
              typeof Reflect.get(program, 'wgsl') === 'string'
            ) {
              createdPasses.push({
                name: String(Reflect.get(program, 'module') ?? 'pass'),
                wgsl: String(Reflect.get(program, 'wgsl')),
              });
            }
          }
        }
      }
      const id = nextHandleId++;
      return ok({
        kind: 'asset-handle',
        guid: `00000000-0000-0000-0000-${String(id).padStart(12, '0')}`,
        assetKind: 'gpu-texture',
      });
    },
  };
  const params: Record<string, number> = {};
  for (const name of snippet.paramNames) params[name] = 0.5;
  const inputs: Record<string, unknown> = {};
  for (const name of snippet.inputNames) {
    inputs[name] = {
      kind: 'asset-handle',
      guid: '00000000-0000-0000-0000-000000000000',
      assetKind: 'texture',
    };
  }
  const baked = GpuTextures.bakePbr(stubAssets as never, {
    size: 64,
    heightWgsl: snippet.heightWgsl,
    colorizeWgsl: snippet.colorizeWgsl,
    ...(snippet.ao ? {} : { ao: false as const }),
    ...(snippet.curvature ? {} : { curvature: false as const }),
    ...(snippet.paramNames.length > 0 ? { params } : {}),
    ...(snippet.inputNames.length > 0 ? { inputs: inputs as never } : {}),
  });
  if (!baked.ok) {
    const diagnostic = baked.error.hint || baked.error.code;
    return {
      file: snippet.file,
      line: snippet.line,
      column: snippet.column,
      kind: snippet.kind,
      diagnostic,
      hint: inferActionableHint(snippet.kind, diagnostic),
    };
  }
  for (const pass of createdPasses) {
    const code = PROCEDURAL_V1_USAGE_RE.test(pass.wgsl)
      ? `${await loadEngineWgslModule('forgeax_material::procedural_v1')}\n${pass.wgsl}`
      : pass.wgsl;
    const compiled = await compileShader(code, {
      id: `${snippet.file}:${snippet.line}:${pass.name}`,
    });
    if (!compiled.ok) {
      const diagnostic = `[${pass.name}] ${compiled.error.message}`;
      return {
        file: snippet.file,
        line: snippet.line,
        column: snippet.column,
        kind: snippet.kind,
        diagnostic,
        hint: inferActionableHint(snippet.kind, diagnostic),
      };
    }
  }
  return undefined;
}

/**
 * Statically scan authored TypeScript sources for inline `surfaceWgsl` (material & terrain)
 * and `GpuTextures.bakePbr` WGSL snippets, compose them through the real engine shader paths,
 * and validate them offline via Rust Naga so shader errors fail in `project check` instead
 * of crashing Chromium during `dev look`.
 */
export async function checkProjectInlineWgsl(
  facts: Pick<ProjectFacts, 'root' | 'assetRoots'>,
): Promise<InlineWgslCheckReport> {
  const files = new Set<string>();
  const roots = [
    ...facts.assetRoots.map((r) => resolve(facts.root, r)),
    resolve(facts.root, 'src'),
  ];
  for (const dir of new Set(roots)) {
    await walkAuthoringTsFiles(dir, files);
  }
  const sortedFiles = [...files].sort();
  const snippets: ExtractedInlineWgsl[] = [];
  let skippedDynamic = 0;
  let ts: typeof tsType | undefined;

  for (const filePath of sortedFiles) {
    let text: string;
    try {
      text = await readFile(filePath, 'utf8');
    } catch {
      continue;
    }
    if (!text.includes('surfaceWgsl') && !text.includes('bakePbr')) continue;
    ts ??= await loadTypeScript();
    const rel = relative(facts.root, filePath).replaceAll('\\', '/');
    const extracted = extractInlineWgslFromSource(ts, rel, text);
    snippets.push(...extracted.snippets);
    skippedDynamic += extracted.skippedDynamic;
  }

  const failures: InlineWgslFailure[] = [];
  for (const snippet of snippets) {
    let failure: InlineWgslFailure | undefined;
    if (snippet.kind === 'terrain-surface') {
      failure = await validateTerrainSnippet(snippet);
    } else if (snippet.kind === 'material-surface') {
      failure = await validateMaterialSnippet(snippet);
    } else {
      failure = await validateBakePbrSnippet(snippet);
    }
    if (failure) failures.push(failure);
  }
  return { checked: snippets.length, skippedDynamic, failures };
}
