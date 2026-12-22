import {
  createMaterialError,
  err,
  isMaterialDeformationDeclaration,
  type MaterialDeformationDeclaration,
  type MaterialDynamicInputLayout,
  type MaterialError,
  type MaterialSurfaceModel,
  ok,
  type Result,
  type StandardLayerPlan,
  stripWgslComments,
  waterDeformationInputLayout,
  waterDeformationInputLayoutHash,
} from '@forgeax/engine-types';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { type CompileResult, compileShader } from '../compile.js';
import {
  generateMaterialDynamicInputAccessor,
  materialDynamicInputModuleId,
} from './dynamic-input.js';
import {
  LIGHT_FUNCTION_ABI_MODULE,
  LIGHT_FUNCTION_INPUT_FIELDS,
  LIGHT_FUNCTION_SLOT,
  LIGHT_FUNCTION_TEMPLATE_MODULE,
  lightFunctionAbiSource,
  lightFunctionSourceReadsFrameTime,
  validateLightFunctionDependency,
  validateLightFunctionSource,
} from './light-function-contract.js';
import {
  buildMaterialSourceCatalog,
  type MaterialSourceCatalog,
  type MaterialSourceInput,
  type MaterialSourceRecord,
} from './source-catalog.js';
import {
  SINGLE_LAYER_MEDIUM_SURFACE_MODULE,
  SINGLE_LAYER_WATER_SURFACE_MODULE,
  type SurfaceContract,
  validateSurfaceDependency,
  validateSurfaceSource,
} from './surface-contract.js';
import { lowerMaterialVariantContext, type MaterialVariantContext } from './variant-context.js';
import { tokenizeWgsl, type WgslToken } from './wgsl-tokens.js';

// Source identity uses the same UTF-8 digest in tool and browser consumers.
// Host selection must not turn importing the pure composer into a Node load.
const digestUtf8 = (source: string) => bytesToHex(sha256(new TextEncoder().encode(source)));

interface MaterialComposeRequest {
  readonly material: string;
  readonly pass: string;
  readonly source: string;
  readonly imports?: Readonly<Record<string, string>>;
  readonly moduleSlots?: Readonly<Record<string, string>>;
  readonly context?: MaterialVariantContext;
  readonly layerPlan?: StandardLayerPlan;
}

export interface MaterialComposedSource {
  readonly wgsl: string;
  readonly bindings: readonly unknown[];
  readonly deps: readonly string[];
  readonly vertexInputs: readonly Readonly<Record<string, unknown>>[];
}

export interface ComposedMaterial extends MaterialComposedSource {
  readonly material: string;
  readonly pass: string;
}

export type MaterialComposeCompiler = (
  request: MaterialComposeRequest,
) => Promise<MaterialComposedSource | CompileResult>;

export type SurfaceCompositionStage =
  | 'slot-resolution'
  | 'source-closure'
  | 'surface-validation'
  | 'parameter-generation';

export interface SurfaceCompositionRequest {
  readonly sceneDepth?: 'before-pass';
  readonly material: string;
  readonly pass: string;
  readonly templateModule: string;
  readonly surfaceModule?: string;
  readonly sources: MaterialSourceCatalog;
  readonly generatedParameters?: string;
  /** Selected template contract; omitted keeps the Standard Surface ABI. */
  readonly surfaceModel?: MaterialSurfaceModel;
  readonly surfaceAbiVersion?: 1 | 2;
  /** Producer-derived page ABI, inlined into the selected Surface closure. */
  readonly dynamicInput?: MaterialDynamicInputLayout;
  readonly deformation?: MaterialDeformationDeclaration;
}

export interface SurfaceComposition {
  /** Template-side imports are Engine owned; Surface-side project helpers
   * passed the complete Surface interface/mutation validation below.
   */
  readonly engineTemplateInputs: boolean;
  readonly source: string;
  readonly templateModule: string;
  readonly surfaceModule: string;
  readonly imports: Readonly<Record<string, string>>;
  readonly sourceClosure: readonly string[];
  readonly sourceClosureDigest: string;
  readonly stages: readonly SurfaceCompositionStage[];
  /**
   * Whether the selected Surface or any module it imports reads
   * `SurfaceInput.vertexColor`. A Surface that never reads it gains nothing
   * from the vertex-colour program variant, whose only effect is the extra
   * COLOR_0 fetch and interpolants.
   */
  readonly readsVertexColor: boolean;
}

/** Raw color and Water's vertex-decoded flow both consume the color vertex stream. */
function surfaceSourceReadsVertexColor(source: string): boolean {
  return /\b(?:vertexColor|vertexFlowXZ)\b/.test(stripWgslComments(source));
}

interface StandardSourcePreparationRequest {
  readonly sceneDepth?: 'before-pass';
  readonly material: string;
  readonly pass?: string;
  readonly templateModule: string;
  readonly templatePath: string;
  readonly templateSource: string;
  readonly surfaceModule?: string;
  readonly sourceRecords: readonly MaterialSourceInput[];
  readonly generatedParameters?: string;
  readonly surfaceModel?: MaterialSurfaceModel;
  readonly deformation?: MaterialDeformationDeclaration;
}

export interface PreparedStandardSource {
  readonly source: string;
  readonly imports: Readonly<Record<string, string>>;
  readonly sourceClosure: readonly string[];
  readonly sourceClosureDigest: string;
}

const IMPORT_RE = /^[^\S\r\n\u2028\u2029]*#import[ \t]+([A-Za-z0-9_:-]+)/gm;

const DEFINE_IMPORT_PATH_RE = /^[^\S\r\n]*#define_import_path[^\r\n]*(?:\r?\n|$)/m;
/** One WGSL global directive at the start of a source: `enable`, `requires` or `diagnostic`. */
const LEADING_DIRECTIVE_RE = /^\s*(?:enable|requires|diagnostic)\b[^;]*;[^\S\n]*\n?/;

/**
 * A spliced source's global directives and the rest of it. WGSL admits
 * directives only before every declaration, so a module inlined into another
 * hands its directives to the top of the composed source.
 */
function splitLeadingDirectives(source: string): { directives: string; rest: string } {
  let directives = '';
  let rest = source;
  for (let match = LEADING_DIRECTIVE_RE.exec(rest); match !== null; ) {
    directives += `${match[0].trim()}\n`;
    rest = rest.slice(match[0].length);
    match = LEADING_DIRECTIVE_RE.exec(rest);
  }
  return { directives, rest };
}

interface ImportDirective {
  readonly line: string;
  readonly moduleId: string;
  readonly moduleAlias?: string;
  readonly symbols: readonly { readonly imported: string; readonly local: string }[];
}

export function importedModules(source: string, modules: string[] = []): string[] {
  for (const match of source.matchAll(IMPORT_RE)) {
    const module = match[1];
    if (module !== undefined) modules.push(module.replace(/::$/, ''));
  }
  return modules;
}

function importDirectives(source: string): readonly ImportDirective[] {
  // A removed directive owns its own line ending. On CRLF, a multiline
  // anchor can also match between CR and LF, so never match LF as indentation.
  const directiveRe =
    /^[^\S\r\n]*#import\s+([A-Za-z0-9_:-]+)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?(?:\s*\{([^}]*)\})?[^\r\n]*(?:\r?\n|$)/gm;
  return [...source.matchAll(directiveRe)].flatMap((match) => {
    const rawModule = match[1];
    if (rawModule === undefined) return [];
    const moduleId = rawModule.replace(/::$/, '');
    const symbols = (match[3] ?? '')
      .split(',')
      .map((symbol) => symbol.trim())
      .filter((symbol) => symbol.length > 0)
      .map((symbol) => {
        const alias = /^([A-Za-z_][A-Za-z0-9_]*)\s+as\s+([A-Za-z_][A-Za-z0-9_]*)$/.exec(symbol);
        return {
          imported: alias?.[1] ?? symbol,
          local: alias?.[2] ?? alias?.[1] ?? symbol,
        };
      });
    const moduleAlias =
      match[2] ?? (symbols.length === 0 ? moduleId.split('::').at(-1) : undefined);
    return [
      {
        line: match[0],
        moduleId,
        ...(moduleAlias === undefined ? {} : { moduleAlias }),
        symbols,
      },
    ];
  });
}

/** Imported symbols cannot be diagnosed by parsing an unlinked module alone. */
export function isImportedWgslSymbol(source: string, symbol: string): boolean {
  return importDirectives(source).some(
    (directive) =>
      directive.moduleAlias === symbol || directive.symbols.some((entry) => entry.local === symbol),
  );
}

interface WgslScope {
  parent: number;
  readonly locals: Map<string, number>;
}

interface TopLevelDeclaration {
  readonly index: number;
  readonly name: string;
  readonly keyword: string;
}

const TOP_LEVEL_DECLARATION_KEYWORDS = new Set([
  'alias',
  'const',
  'fn',
  'override',
  'struct',
  'var',
]);

/** After conditional projection, WGSL enables precede injected declarations. */
export function hoistWgslEnables(source: string): string {
  if (!source.includes('enable')) return source;
  const tokens = tokenizeWgsl(source);
  const ranges: Array<{ start: number; end: number }> = [];
  let depth = 0;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === undefined) continue;
    if (token.text === '{') depth++;
    else if (token.text === '}') depth--;
    else if (depth === 0 && token.text === 'enable') {
      let end = index + 1;
      while (end < tokens.length && tokens[end]?.text !== ';') end++;
      const terminator = tokens[end];
      if (terminator !== undefined) {
        ranges.push({ start: token.start, end: terminator.end });
        index = end;
      }
    }
  }
  if (ranges.length === 0) return source;
  const header = ranges.map(({ start, end }) => source.slice(start, end)).join('\n');
  let body = source;
  for (const { start, end } of ranges.reverse()) body = body.slice(0, start) + body.slice(end);
  return `${header}\n${body}`;
}

function nextIdentifier(tokens: readonly WgslToken[], start: number): number | undefined {
  for (let index = start; index < tokens.length; index += 1) {
    if (tokens[index]?.kind === 'identifier') return index;
    if (tokens[index]?.text === ';' || tokens[index]?.text === '{' || tokens[index]?.text === '}') {
      return undefined;
    }
  }
  return undefined;
}

function skipAngleGroup(tokens: readonly WgslToken[], start: number): number {
  if (tokens[start]?.text !== '<') return start;
  let depth = 0;
  for (let index = start; index < tokens.length; index += 1) {
    const text = tokens[index]?.text;
    if (text === '<') depth += 1;
    else if (text === '>') {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return tokens.length;
}

function topLevelDeclarations(tokens: readonly WgslToken[]): readonly TopLevelDeclaration[] {
  const declarations: TopLevelDeclaration[] = [];
  let braces = 0;
  let parentheses = 0;
  let brackets = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined) continue;
    if (braces === 0 && parentheses === 0 && brackets === 0 && token.kind === 'identifier') {
      if (TOP_LEVEL_DECLARATION_KEYWORDS.has(token.text)) {
        let cursor = index + 1;
        if (token.text === 'override' && tokens[cursor]?.text === 'fn') cursor += 1;
        if (token.text === 'var') cursor = skipAngleGroup(tokens, cursor);
        const nameIndex = nextIdentifier(tokens, cursor);
        const name = nameIndex === undefined ? undefined : tokens[nameIndex]?.text;
        if (nameIndex !== undefined && name !== undefined) {
          declarations.push({ index: nameIndex, name, keyword: token.text });
        }
      }
    }
    if (token.text === '{') braces += 1;
    else if (token.text === '}') braces = Math.max(0, braces - 1);
    else if (token.text === '(') parentheses += 1;
    else if (token.text === ')') parentheses = Math.max(0, parentheses - 1);
    else if (token.text === '[') brackets += 1;
    else if (token.text === ']') brackets = Math.max(0, brackets - 1);
  }
  return declarations;
}

interface WgslBindingAnalysis {
  readonly declarations: ReadonlySet<number>;
  readonly localDeclarations: ReadonlySet<number>;
  readonly scopes: readonly WgslScope[];
  readonly scopeAt: readonly number[];
  readonly structFields: ReadonlySet<number>;
}

function analyzeWgslBindings(
  tokens: readonly WgslToken[],
  declarations: readonly TopLevelDeclaration[],
): WgslBindingAnalysis {
  const scopes: WgslScope[] = [{ parent: -1, locals: new Map() }];
  const scopeAt: number[] = [];
  const openingScopes = new Map<number, number>();
  let currentScope = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined) continue;
    scopeAt[index] = currentScope;
    if (token.text === '{') {
      const child = scopes.length;
      scopes.push({ parent: currentScope, locals: new Map() });
      openingScopes.set(index, child);
      currentScope = child;
    } else if (token.text === '}') {
      currentScope = scopes[currentScope]?.parent ?? 0;
    }
  }

  // A `for` initializer has its own lexical scope. Re-parent the already
  // discovered body scope under a virtual loop scope so its declarations are
  // visible to the condition/continuing/body, but not after the loop.
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index]?.text !== 'for' || tokens[index + 1]?.text !== '(') continue;
    let depth = 0;
    let closeParen = index + 1;
    for (; closeParen < tokens.length; closeParen += 1) {
      const text = tokens[closeParen]?.text;
      if (text === '(') depth += 1;
      else if (text === ')') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    const bodyBrace = closeParen + 1;
    const bodyScope = openingScopes.get(bodyBrace);
    if (bodyScope === undefined) continue;
    const loopScope = scopes.length;
    scopes.push({ parent: scopeAt[index] ?? 0, locals: new Map() });
    for (let cursor = index; cursor <= closeParen; cursor += 1) scopeAt[cursor] = loopScope;
    const bodyScopeState = scopes[bodyScope];
    if (bodyScopeState === undefined) continue;
    bodyScopeState.parent = loopScope;
  }

  const declarationIndices = new Set(declarations.map((declaration) => declaration.index));
  const localDeclarationIndices = new Set<number>();
  const structFields = new Set<number>();
  for (const declaration of declarations) {
    if (declaration.keyword !== 'struct') continue;
    let openBrace = declaration.index + 1;
    while (openBrace < tokens.length && tokens[openBrace]?.text !== '{') openBrace += 1;
    if (openBrace >= tokens.length) continue;
    let depth = 0;
    for (let cursor = openBrace; cursor < tokens.length; cursor += 1) {
      const text = tokens[cursor]?.text;
      if (text === '{') depth += 1;
      else if (text === '}') {
        depth -= 1;
        if (depth === 0) break;
      } else if (
        depth > 0 &&
        tokens[cursor]?.kind === 'identifier' &&
        tokens[cursor + 1]?.text === ':'
      ) {
        structFields.add(cursor);
      }
    }
  }
  const addLocal = (scope: number, name: string | undefined, visibleFrom: number) => {
    if (name !== undefined && name.length > 0 && scopes[scope] !== undefined) {
      const existing = scopes[scope].locals.get(name);
      scopes[scope].locals.set(name, Math.min(existing ?? visibleFrom, visibleFrom));
    }
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token?.kind !== 'identifier' || !['const', 'let', 'var'].includes(token.text)) continue;
    const scope = scopeAt[index] ?? 0;
    if (scope === 0) continue;
    let cursor = index + 1;
    if (token.text === 'var') cursor = skipAngleGroup(tokens, cursor);
    const name = tokens[cursor]?.kind === 'identifier' ? tokens[cursor]?.text : undefined;
    if (name === undefined || cursor >= tokens.length) continue;
    localDeclarationIndices.add(cursor);
    let statementEnd = cursor + 1;
    while (
      statementEnd < tokens.length &&
      tokens[statementEnd]?.text !== ';' &&
      tokens[statementEnd]?.text !== '}'
    ) {
      statementEnd += 1;
    }
    addLocal(scope, name, statementEnd + 1);
  }

  for (const declaration of declarations) {
    if (declaration.keyword !== 'fn') continue;
    let openParen = declaration.index + 1;
    while (openParen < tokens.length && tokens[openParen]?.text !== '(') openParen += 1;
    if (openParen >= tokens.length) continue;
    let depth = 0;
    let closeParen = openParen;
    for (; closeParen < tokens.length; closeParen += 1) {
      const text = tokens[closeParen]?.text;
      if (text === '(') depth += 1;
      else if (text === ')') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    let bodyBrace = closeParen + 1;
    while (bodyBrace < tokens.length && tokens[bodyBrace]?.text !== '{') bodyBrace += 1;
    const bodyScope = openingScopes.get(bodyBrace);
    if (bodyScope === undefined) continue;
    for (let parameter = openParen + 1; parameter < closeParen; parameter += 1) {
      if (tokens[parameter]?.kind !== 'identifier' || tokens[parameter + 1]?.text !== ':') continue;
      localDeclarationIndices.add(parameter);
      addLocal(bodyScope, tokens[parameter]?.text, bodyBrace + 1);
    }
  }
  return {
    declarations: declarationIndices,
    localDeclarations: localDeclarationIndices,
    scopes,
    scopeAt,
    structFields,
  };
}

function isShadowed(
  analysis: WgslBindingAnalysis,
  scope: number,
  tokenIndex: number,
  name: string,
): boolean {
  let current = scope;
  while (current >= 0) {
    const visibleFrom = analysis.scopes[current]?.locals.get(name);
    if (visibleFrom !== undefined && tokenIndex >= visibleFrom) return true;
    current = analysis.scopes[current]?.parent ?? -1;
  }
  return false;
}

function rewriteBoundIdentifiers(
  source: string,
  ownRenames: ReadonlyMap<string, string>,
  importedRenames: ReadonlyMap<string, string>,
): string {
  const replacements = new Map(importedRenames);
  for (const [name, replacement] of ownRenames) replacements.set(name, replacement);
  // An own identity mapping still overrides an imported alias. Remove no-ops
  // only after resolving that precedence, before any lexical analysis.
  for (const [name, replacement] of replacements)
    if (name === replacement) replacements.delete(name);
  if (replacements.size === 0) return source;
  const tokens = tokenizeWgsl(source);
  const declarations = topLevelDeclarations(tokens);
  const analysis = analyzeWgslBindings(tokens, declarations);
  const edits: Array<{ start: number; end: number; replacement: string }> = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token?.kind !== 'identifier') continue;
    const replacement = replacements.get(token.text);
    if (
      replacement === undefined ||
      tokens[index - 1]?.text === '.' ||
      analysis.structFields.has(index)
    ) {
      continue;
    }
    const scope = analysis.scopeAt[index] ?? 0;
    if (analysis.localDeclarations.has(index)) continue;
    if (!analysis.declarations.has(index) && isShadowed(analysis, scope, index, token.text))
      continue;
    edits.push({ start: token.start, end: token.end, replacement });
  }
  if (edits.length === 0) return source;
  const parts: string[] = [];
  let cursor = 0;
  for (const edit of edits) {
    parts.push(source.slice(cursor, edit.start), edit.replacement);
    cursor = edit.end;
  }
  parts.push(source.slice(cursor));
  return parts.join('');
}

function replaceQualifiedModuleReferences(
  source: string,
  moduleAlias: string,
  renames: ReadonlyMap<string, string>,
): string {
  const tokens = tokenizeWgsl(source);
  const edits: { start: number; end: number; replacement: string }[] = [];
  for (let index = 0; index + 3 < tokens.length; index += 1) {
    const aliasToken = tokens[index];
    const firstColon = tokens[index + 1];
    const secondColon = tokens[index + 2];
    const memberToken = tokens[index + 3];
    if (
      aliasToken?.kind !== 'identifier' ||
      aliasToken.text !== moduleAlias ||
      firstColon?.text !== ':' ||
      secondColon?.text !== ':' ||
      secondColon.start !== firstColon.end ||
      memberToken?.kind !== 'identifier'
    ) {
      continue;
    }
    const replacement = renames.get(memberToken.text);
    if (replacement === undefined) continue;
    edits.push({ start: aliasToken.start, end: memberToken.end, replacement });
    index += 3;
  }
  if (edits.length === 0) return source;
  const parts: string[] = [];
  let cursor = 0;
  for (const edit of edits) {
    parts.push(source.slice(cursor, edit.start), edit.replacement);
    cursor = edit.end;
  }
  parts.push(source.slice(cursor));
  return parts.join('');
}

function stableSurfaceHelperPrefix(moduleId: string): string {
  const digest = digestUtf8(moduleId).slice(0, 16);
  return `fxSurfaceHelper_${digest}_`;
}

function removeCanonicalImports(
  source: string,
  modules: ReadonlySet<string>,
): { readonly source: string; readonly aliases: ReadonlyMap<string, string> } {
  const aliases = new Map<string, string>();
  let result = source;
  for (const directive of importDirectives(source)) {
    if (!modules.has(directive.moduleId)) continue;
    for (const symbol of directive.symbols) aliases.set(symbol.local, symbol.imported);
    result = result.replace(directive.line, '');
  }
  return { source: result, aliases };
}

const SURFACE_VERTEX_FIELDS = [
  ['tangentWS', 'vec4<f32>'],
  ['viewDirectionWS', 'vec3<f32>'],
  ['uv0', 'vec2<f32>'],
  ['uv1', 'vec2<f32>'],
  ['uv2', 'vec2<f32>'],
  ['uv3', 'vec2<f32>'],
  ['uv4', 'vec2<f32>'],
  ['uv5', 'vec2<f32>'],
  ['uv6', 'vec2<f32>'],
  ['uv7', 'vec2<f32>'],
  ['vertexColor', 'vec4<f32>'],
  ['frontFacing', 'bool'],
] as const;

export const SURFACE_INPUT_FIELDS = [
  ['positionOS', 'vec3<f32>'],
  ['positionWS', 'vec3<f32>'],
  ['geometricNormalWS', 'vec3<f32>'],
  ['vertexNormalWS', 'vec3<f32>'],
  ...SURFACE_VERTEX_FIELDS,
  ['uvFootprint0', 'vec4<f32>'],
  ['uvFootprint1', 'vec4<f32>'],
  ['objectToWorld', 'mat3x3<f32>'],
  ['frameTime', 'f32'],
  ['materialTextureMipBias', 'f32'],
  ['instanceRandom', 'f32'],
  ['instanceColor', 'vec3<f32>'],
  ['instanceCustomDataCount', 'u32'],
  ['instanceCustomDataOffset', 'u32'],
] as const;

const SURFACE_DATA_FIELDS = [
  ['baseColor', 'vec3<f32>'],
  ['normalWS', 'vec3<f32>'],
  ['metallic', 'f32'],
  ['roughness', 'f32'],
  ['emissive', 'vec3<f32>'],
  ['occlusion', 'f32'],
  ['opacity', 'f32'],
  ['alphaClipThreshold', 'f32'],
  ['reactive', 'f32'],
] as const;

const MEDIUM_SURFACE_INPUT_FIELDS = [
  ['positionOS', 'vec3<f32>'],
  ['positionWS', 'vec3<f32>'],
  ['geometricNormalWS', 'vec3<f32>'],
  ...SURFACE_VERTEX_FIELDS,
  ['frameTime', 'f32'],
  ['instanceIndex', 'u32'],
  ['eventRangeStart', 'u32'],
  ['eventRangeCount', 'u32'],
] as const;

const MEDIUM_OPTICS_FIELDS = [
  ['normalWS', 'vec3<f32>'],
  ['roughness', 'f32'],
  ['coverage', 'f32'],
  ['foam', 'f32'],
  ['absorption', 'vec3<f32>'],
  ['scattering', 'vec3<f32>'],
] as const;

const MEDIUM_SURFACE_DATA_FIELDS = [
  ...MEDIUM_OPTICS_FIELDS,
  ['ior', 'f32'],
  ['phaseG', 'f32'],
  ['maxDistanceMeters', 'f32'],
] as const;

const MEDIUM_SURFACE_V2_INPUT_FIELDS = [
  ...MEDIUM_SURFACE_INPUT_FIELDS,
  ['pixelPosition', 'vec4<f32>'],
  ['backgroundDistanceMeters', 'f32'],
  ['backgroundValid', 'bool'],
] as const;
const MEDIUM_SURFACE_V2_DATA_FIELDS = [
  ...MEDIUM_SURFACE_DATA_FIELDS,
  ['emission', 'vec3<f32>'],
  ['foamColor', 'vec3<f32>'],
  ['bodyAlbedo', 'vec3<f32>'],
  ['bodyDiffuse', 'f32'],
  ['waveHeight', 'f32'],
  ['sssStrength', 'f32'],
  ['glintStrength', 'f32'],
  ['sunSpecular', 'f32'],
  ['sunSpecularMax', 'f32'],
  ['reflectionStrength', 'f32'],
  ['transmissionEmission', 'vec3<f32>'],
  ['transmissionTint', 'vec3<f32>'],
  ['transmissionTintWeight', 'f32'],
] as const;
const WATER_SURFACE_INPUT_FIELDS = [
  ...MEDIUM_SURFACE_INPUT_FIELDS,
  ['pixelDepthM', 'f32'],
  ['originalNormalWS', 'vec3<f32>'],
  ['originalPositionWS', 'vec3<f32>'],
  ['sceneDepthWithoutWaterM', 'f32'],
  ['vertexFlowXZ', 'vec2<f32>'],
  ['wavePhaseXZ', 'vec2<f32>'],
] as const;
const WATER_SURFACE_DATA_FIELDS = [
  ...MEDIUM_OPTICS_FIELDS,
  ['physicalIor', 'f32'],
  ['phaseG', 'f32'],
  ['maxDistanceMeters', 'f32'],
  ['refractionPixelNormalStrength', 'f32'],
  ['refractionDepthBias', 'f32'],
  ['colorScaleBehindWater', 'vec3<f32>'],
  ['baseColor', 'vec3<f32>'],
  ['opacity', 'f32'],
  ['emissive', 'vec3<f32>'],
] as const;

function surfaceAbiModuleFor(request: SurfaceCompositionRequest): string {
  return request.surfaceModel === 'single-layer-water'
    ? SINGLE_LAYER_WATER_SURFACE_MODULE
    : request.surfaceModel === 'single-layer-medium'
      ? request.surfaceAbiVersion === 2
        ? 'forgeax_material::single_layer_medium_surface_v2'
        : SINGLE_LAYER_MEDIUM_SURFACE_MODULE
      : 'forgeax_material::surface_v1';
}

function surfaceAbiMismatch(
  request: SurfaceCompositionRequest,
  source: string,
  expected: string,
  actual: string,
): MaterialError {
  return createMaterialError('material-surface-abi-mismatch', {
    code: 'material-surface-abi-mismatch',
    material: request.material,
    pass: request.pass,
    source,
    slot: 'surface',
    expected,
    actual,
    action: 'repair-surface-export',
  });
}

function validateSurfaceAbi(
  request: SurfaceCompositionRequest,
  source: { readonly path: string; readonly source: string },
): Result<true, MaterialError> {
  const tokens = tokenizeWgsl(source.source);
  const declarations = topLevelDeclarations(tokens);
  const check = (structName: string, fields: readonly (readonly [string, string])[]) => {
    const declaration = declarations.find(
      ({ keyword, name }) => keyword === 'struct' && name === structName,
    );
    if (declaration === undefined || tokens[declaration.index + 1]?.text !== '{') {
      return `missing struct ${structName}`;
    }
    let cursor = declaration.index + 2;
    let depth = 1;
    let end = cursor;
    while (end < tokens.length && depth > 0) {
      const text = tokens[end]?.text;
      if (text === '{') depth++;
      else if (text === '}') depth--;
      end++;
    }
    const bodyEnd = depth === 0 ? end - 1 : tokens.length;
    for (const [index, [name, type]] of fields.entries()) {
      const expected = [name, ':', ...tokenizeWgsl(type).map((token) => token.text)];
      let matched = -1;
      for (let pos = cursor; pos + expected.length <= bodyEnd; pos++) {
        if (expected.every((text, offset) => tokens[pos + offset]?.text === text)) {
          const after = pos + expected.length;
          const nextText = tokens[after]?.text;
          const isLast = index === fields.length - 1;
          if (nextText === ',' || (isLast && after === bodyEnd)) {
            matched = nextText === ',' ? after + 1 : after;
            break;
          }
        }
      }
      if (matched === -1) return `${structName}.${name} must be ${type}`;
      cursor = matched;
    }
    return undefined;
  };
  const medium = request.surfaceModel === 'single-layer-medium';
  const water = request.surfaceModel === 'single-layer-water';
  const actual = water
    ? (check('SingleLayerWaterSurfaceInput', WATER_SURFACE_INPUT_FIELDS) ??
      check('SingleLayerWaterSurfaceData', WATER_SURFACE_DATA_FIELDS))
    : medium
      ? (check(
          'SingleLayerMediumSurfaceInput',
          request.surfaceAbiVersion === 2
            ? MEDIUM_SURFACE_V2_INPUT_FIELDS
            : MEDIUM_SURFACE_INPUT_FIELDS,
        ) ??
        check(
          'SingleLayerMediumSurfaceData',
          request.surfaceAbiVersion === 2
            ? MEDIUM_SURFACE_V2_DATA_FIELDS
            : MEDIUM_SURFACE_DATA_FIELDS,
        ))
      : (check('SurfaceInput', SURFACE_INPUT_FIELDS) ?? check('SurfaceData', SURFACE_DATA_FIELDS));

  if (actual !== undefined) {
    return err(
      surfaceAbiMismatch(
        request,
        source.path,
        water
          ? 'single_layer_water_surface_v1 canonical SingleLayerWaterSurfaceInput/SingleLayerWaterSurfaceData field order'
          : medium
            ? 'single_layer_medium_surface_v1 canonical SingleLayerMediumSurfaceInput/SingleLayerMediumSurfaceData field order'
            : 'surface_v1 canonical SurfaceInput/SurfaceData field order',
        actual,
      ),
    );
  }
  return ok(true);
}

/**
 * Lower the selected Surface and ABI into the Standard entry. Keeping both
 * structs in the entry gives the compiler one lexical material namespace and
 * avoids a second import path for the authored Surface ABI.
 */
type SurfaceInlineInputs = Parameters<typeof inlineSurfaceImplementationUncached>;
interface SurfaceInlineEntry {
  readonly inputs: SurfaceInlineInputs;
  readonly source: string;
  readonly bytes: number;
}
const surfaceInlineCache: SurfaceInlineEntry[] = [];
let surfaceInlineBytes = 0;

function equalSurfaceInlineInputs(left: SurfaceInlineInputs, right: SurfaceInlineInputs): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => {
      const other = right[index];
      return Array.isArray(value) && Array.isArray(other)
        ? value.length === other.length &&
            value.every(
              (helper, index) =>
                helper.moduleId === other[index]?.moduleId &&
                helper.source === other[index]?.source,
            )
        : value === other;
    })
  );
}

function inlineSurfaceImplementation(...args: SurfaceInlineInputs): string {
  // Only the pure rewrite is reused. Every caller still validates its catalog,
  // ABI and dependencies. Exact immutable string comparison avoids hashing the
  // same template and helper bodies on every variant of one Surface.
  let inputUnits = 0;
  for (const value of args) {
    if (typeof value === 'string') inputUnits += value.length;
    else if (Array.isArray(value))
      for (const helper of value) inputUnits += helper.moduleId.length + helper.source.length;
  }
  if (inputUnits * 2 > 1024 * 1024) return inlineSurfaceImplementationUncached(...args);
  const index = surfaceInlineCache.findIndex((entry) =>
    equalSurfaceInlineInputs(entry.inputs, args),
  );
  if (index >= 0) {
    const previous = surfaceInlineCache.splice(index, 1)[0] as SurfaceInlineEntry;
    surfaceInlineCache.unshift(previous);
    return previous.source;
  }
  const source = inlineSurfaceImplementationUncached(...args);
  const bytes = (source.length + inputUnits) * 2;
  if (bytes > 1024 * 1024) return source;
  while (surfaceInlineCache.length >= 128 || surfaceInlineBytes + bytes > 16 * 1024 * 1024) {
    const oldest = surfaceInlineCache.pop();
    if (oldest === undefined) break;
    surfaceInlineBytes -= oldest.bytes;
  }
  // Own mutable helper containers; WGSL strings are immutable values.
  const inputs: SurfaceInlineInputs = [...args];
  if (args[5] !== undefined) inputs[5] = args[5].map((helper) => ({ ...helper }));
  surfaceInlineCache.unshift({ inputs, source, bytes });
  surfaceInlineBytes += bytes;
  return source;
}

function inlineSurfaceImplementationUncached(
  templateSource: string,
  selectedSource: string,
  surfaceAbiSource: string,
  generatedParameters: string,
  useParameterModuleImport = false,
  inlineHelpers: readonly { readonly moduleId: string; readonly source: string }[] = [],
  surfaceAbiModule = 'forgeax_material::surface_v1',
  dynamicInputSource = '',
): string {
  // Keep every remaining import in its original preprocessor context. Moving
  // guarded imports to the entry header would make optional cluster/projector
  // modules unconditional and would change the variant's binding contract.
  const selectedImports = removeCanonicalImports(
    selectedSource,
    new Set([
      'forgeax_material::surface_v1',
      surfaceAbiModule,
      ...(useParameterModuleImport ? [] : ['forgeax_material::parameters']),
    ]),
  );
  const { directives: selectedDirectives, rest: selectedBody } = splitLeadingDirectives(
    selectedImports.source.replace(DEFINE_IMPORT_PATH_RE, ''),
  );
  const helperRenames = inlineHelperRenames(inlineHelpers);
  const templateImports = removeCanonicalImports(
    rewriteInlineImports(templateSource, helperRenames),
    new Set(['forgeax_material::slot::surface', surfaceAbiModule, 'forgeax_material::parameters']),
  );
  const templateBody = rewriteBoundIdentifiers(
    templateImports.source
      .replace(/^[^\S\r\n]*#pragma\s+material_slot\s+surface[^\r\n]*(?:\r?\n|$)/gm, '')
      .replace(DEFINE_IMPORT_PATH_RE, ''),
    new Map(),
    templateImports.aliases,
  );
  const { selectedHeaderImports, selectedBodyWithCanonicalNames } = inlineSelectedSource(
    selectedBody,
    helperRenames,
    selectedImports.aliases,
  );
  const abiBody = surfaceAbiSource.replace(DEFINE_IMPORT_PATH_RE, '');
  const commonImport =
    templateBody.match(/^[^\S\r\n]*#import\s+forgeax_view::common[^\r\n]*(?:\r?\n|$)/m)?.[0] ?? '';
  const templateWithoutCommonImport =
    commonImport.length === 0 ? templateBody : templateBody.replace(commonImport, '');
  // Keep the template declarations before the selected implementation. WGSL
  // name resolution in naga_oil is declaration-ordered for global resources;
  // placing evaluate_surface ahead of the template's texture declarations
  // would make otherwise valid references (for example baseColorTexture)
  // appear out of scope. The template's remaining imports stay in-place and
  // are still resolved under their original #ifdef guards.
  const { helperImportPrelude, helperBody } = inlineHelperSources(
    inlineHelpers,
    helperRenames,
    new Set([surfaceAbiModule, 'forgeax_material::surface_v1', 'forgeax_material::parameters']),
    (source) => source.replace(DEFINE_IMPORT_PATH_RE, ''),
    (source, line) => source.replace(line, ''),
  );
  const body = useParameterModuleImport
    ? `${selectedBodyWithCanonicalNames}\n${helperBody}\n${templateWithoutCommonImport}`
    : `${templateWithoutCommonImport}\n${selectedBodyWithCanonicalNames}\n${helperBody}`;
  const entry = `${abiBody}\n${dynamicInputSource}\n${commonImport}${helperImportPrelude}${selectedHeaderImports}${body}`;
  const parameters = useParameterModuleImport
    ? parameterModuleImport(generatedParameters, entry)
    : generatedParameters.replace(DEFINE_IMPORT_PATH_RE, '');
  return `${selectedDirectives}${parameters}\n${entry}`;
}

type InlineHelperSources = readonly { readonly moduleId: string; readonly source: string }[];

function inlineHelperRenames(inlineHelpers: InlineHelperSources) {
  const helperRenames = new Map<string, ReadonlyMap<string, string>>();
  for (const helper of inlineHelpers) {
    const prefix = stableSurfaceHelperPrefix(helper.moduleId);
    const names = new Map<string, string>();
    for (const declaration of topLevelDeclarations(tokenizeWgsl(helper.source))) {
      names.set(declaration.name, `${prefix}${declaration.name}`);
    }
    helperRenames.set(helper.moduleId, names);
  }
  return helperRenames;
}

function inlineHelperSources(
  inlineHelpers: InlineHelperSources,
  helperRenames: ReadonlyMap<string, ReadonlyMap<string, string>>,
  canonicalModules: ReadonlySet<string>,
  stripImportPath: (source: string) => string,
  removeLine: (source: string, line: string) => string,
) {
  const helperImports = new Set<string>();
  const helperBodies: string[] = [];
  for (const helper of inlineHelpers) {
    let body = stripImportPath(helper.source);
    const importedRenames = new Map<string, string>();
    for (const directive of importDirectives(body)) {
      const targetRenames = helperRenames.get(directive.moduleId);
      if (targetRenames !== undefined) {
        if (directive.moduleAlias !== undefined) {
          body = replaceQualifiedModuleReferences(body, directive.moduleAlias, targetRenames);
        }
        for (const symbol of directive.symbols) {
          const renamed = targetRenames.get(symbol.imported);
          if (renamed !== undefined) importedRenames.set(symbol.local, renamed);
        }
      } else if (canonicalModules.has(directive.moduleId)) {
        for (const symbol of directive.symbols) importedRenames.set(symbol.local, symbol.imported);
      } else helperImports.add(directive.line);
      body = removeLine(body, directive.line);
    }
    body = rewriteBoundIdentifiers(
      body,
      helperRenames.get(helper.moduleId) ?? new Map(),
      importedRenames,
    );
    helperBodies.push(body);
  }
  return { helperImportPrelude: [...helperImports].join(''), helperBody: helperBodies.join('\n') };
}

function inlineSelectedSource(
  source: string,
  helperRenames: ReadonlyMap<string, ReadonlyMap<string, string>>,
  aliases: ReadonlyMap<string, string>,
) {
  // Leading imports must precede the template's imported type namespace.
  const body = rewriteInlineImports(source, helperRenames);
  const selectedHeaderImports = extractLeadingImports(body);
  return {
    selectedHeaderImports,
    selectedBodyWithCanonicalNames: rewriteBoundIdentifiers(
      body.slice(selectedHeaderImports.length),
      new Map(),
      aliases,
    ),
  };
}

function rewriteInlineImports(
  source: string,
  renames: ReadonlyMap<string, ReadonlyMap<string, string>>,
): string {
  if (renames.size === 0) return source;
  let result = source;
  for (const directive of importDirectives(source)) {
    const targetRenames = renames.get(directive.moduleId);
    if (targetRenames === undefined) continue;
    const importedRenames = new Map<string, string>();
    if (directive.moduleAlias !== undefined) {
      result = replaceQualifiedModuleReferences(result, directive.moduleAlias, targetRenames);
    }
    for (const symbol of directive.symbols) {
      const renamed = targetRenames.get(symbol.imported);
      if (renamed !== undefined) importedRenames.set(symbol.local, renamed);
    }
    result = result.replace(directive.line, '');
    result = rewriteBoundIdentifiers(result, new Map(), importedRenames);
  }
  return result;
}

/** Hoist only the unguarded import prelude of an inlined Surface module. */
function extractLeadingImports(source: string): string {
  let cursor = 0;
  let lastImportEnd = 0;
  while (cursor < source.length) {
    const newline = source.indexOf('\n', cursor);
    const lineEnd = newline === -1 ? source.length : newline;
    const nextCursor = newline === -1 ? source.length : newline + 1;
    const trimmed = source.slice(cursor, lineEnd).trimStart();
    if (trimmed.length === 0 || trimmed.startsWith('//')) {
      cursor = nextCursor;
      continue;
    }
    if (trimmed.startsWith('#import')) {
      let rest = '#import'.length;
      const wsStart = rest;
      while (rest < trimmed.length && (trimmed[rest] === ' ' || trimmed[rest] === '\t')) {
        rest++;
      }
      if (rest > wsStart && rest < trimmed.length) {
        lastImportEnd = nextCursor;
        cursor = nextCursor;
        continue;
      }
    }
    break;
  }
  return source.slice(0, lastImportEnd);
}

/**
 * Keep a composable helper's `material` import on the same generated module as
 * the lowered entry. Inlining the generated declarations into the root while
 * leaving the helper imported creates a second naga_oil module global, so the
 * helper observes a different private scene-row provider. Import the generated
 * declarations referenced by the lowered entry from that provider, including
 * implicit schema-derived texture/sampler names. Entry-owned declarations and
 * imports from other modules retain their own authority.
 */
function parameterModuleImport(generatedParameters: string, entry: string): string {
  const generated = new Set(
    topLevelDeclarations(tokenizeWgsl(generatedParameters)).map((declaration) => declaration.name),
  );
  const tokens = tokenizeWgsl(entry);
  const declarations = topLevelDeclarations(tokens);
  const owned = new Set(declarations.map((declaration) => declaration.name));
  for (const directive of importDirectives(entry)) {
    if (directive.moduleId === 'forgeax_material::parameters') continue;
    for (const symbol of directive.symbols) owned.add(symbol.local);
    if (directive.moduleAlias !== undefined) owned.add(directive.moduleAlias);
  }
  const analysis = analyzeWgslBindings(tokens, declarations);
  // Scene lowering adds provider/type reads after composition.
  const symbols = new Set(
    ['MaterialParameters', 'MATERIAL_SCENE_ROW_VEC4_COUNT', 'material'].filter(
      (name) => generated.has(name) && !owned.has(name),
    ),
  );
  for (const [index, token] of tokens.entries()) {
    if (
      token.kind !== 'identifier' ||
      !generated.has(token.text) ||
      owned.has(token.text) ||
      tokens[index - 1]?.text === '.' ||
      (tokens[index - 1]?.text === ':' && tokens[index - 2]?.text === ':') ||
      analysis.structFields.has(index) ||
      analysis.localDeclarations.has(index) ||
      isShadowed(analysis, analysis.scopeAt[index] ?? 0, index, token.text)
    )
      continue;
    symbols.add(token.text);
  }
  if (symbols.size === 0) return '';
  return `#import forgeax_material::parameters::{${[...symbols].sort().join(', ')}}`;
}

export function hasAuthoredMaterialInterface(source: string): boolean {
  return (
    /\bstruct\s+Material\s*\{/.test(source) &&
    /@group\(1\)\s*@binding\(0\)\s*var<uniform>\s+material\s*:\s*Material\s*;/.test(source)
  );
}

/**
 * Hash a material's resolved source closure with the same canonical ordering
 * used by Surface composition. Pack receipts use this helper so the digest
 * is owned by the compiler closure rather than by a second cooker algorithm.
 */
export function digestMaterialSourceClosure(imports: Readonly<Record<string, string>>): string {
  const preimage = Object.entries(imports)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([module, source]) => `${module}\n${source}`)
    .join('\n');
  return `sha256:${digestUtf8(preimage)}`;
}

/**
 * Prepare a Standard template through the same catalog and Surface lowering
 * used by Pack cooking. This keeps the Vite/manifest entry path from feeding
 * naga a second, imported Surface ABI representation.
 */
export function prepareStandardSource(
  request: StandardSourcePreparationRequest,
): Result<PreparedStandardSource, MaterialError> {
  const lowered = lowerStandardSource(request);
  if (!lowered.ok) return lowered;
  const { source, imports, closureSources } = lowered.value;
  return ok({ source, imports, ...sourceClosureReceipt(closureSources) });
}

/** Build the device program without publishing a Pack source receipt. */
export function lowerStandardSource(request: StandardSourcePreparationRequest) {
  const catalog = buildMaterialSourceCatalog({
    engine: [
      { path: request.templatePath, source: request.templateSource },
      ...request.sourceRecords.filter((record) => record.path !== request.templatePath),
    ],
    project: [],
  });
  if (!catalog.ok) return err(catalog.error);
  return lowerSurfaceSource({
    material: request.material,
    pass: request.pass ?? 'Forward',
    templateModule: request.templateModule,
    ...(request.surfaceModule === undefined ? {} : { surfaceModule: request.surfaceModule }),
    ...(request.surfaceModel === undefined ? {} : { surfaceModel: request.surfaceModel }),
    ...(request.deformation === undefined ? {} : { deformation: request.deformation }),
    sources: catalog.value,
    ...(request.sceneDepth === undefined ? {} : { sceneDepth: request.sceneDepth }),
    ...(request.generatedParameters === undefined
      ? {}
      : { generatedParameters: request.generatedParameters }),
  });
}

function inlineDependencyInSurface(
  record: MaterialSourceRecord,
  surfaceDependency: boolean,
  surfaceAbiModule: string,
): boolean {
  const surfaceTypedHelper =
    surfaceDependency &&
    (importedModules(record.source).includes(surfaceAbiModule) ||
      importedModules(record.source).includes('forgeax_material::surface_v1'));
  const standardTemplateHelper =
    !surfaceDependency &&
    record.provenance === 'engine' &&
    (record.moduleId === 'forgeax_material::standard_physical_inputs' ||
      record.moduleId === 'forgeax_material::standard_raster_surface' ||
      record.moduleId === 'forgeax_material::standard_surface_maps' ||
      record.moduleId === 'forgeax_material::surface_sampling' ||
      record.moduleId === 'forgeax_material::displacement');
  return surfaceTypedHelper || standardTemplateHelper;
}

/** Resolve and validate the sole Standard Surface slot at build time. */
/** The template calls each optional Surface hook only where the Surface declares it. */
function surfaceHookDefines(contract: SurfaceContract, helperUsesFrameTime = false): string {
  const vertex = contract.vertex ? '#define SURFACE_VERTEX_AVAILABLE\n' : '';
  const vertexPrevious = contract.vertexPrevious
    ? '#define SURFACE_VERTEX_PREVIOUS_AVAILABLE\n'
    : '';
  const vertexTimeMotion =
    contract.vertex &&
    !contract.vertexPrevious &&
    (contract.vertexUsesFrameTime || helperUsesFrameTime)
      ? '#define SURFACE_VERTEX_TIME_MOTION_AVAILABLE\n'
      : '';
  const finish = contract.finish ? '#define SURFACE_FINISH_AVAILABLE\n' : '';
  return `${vertex}${vertexPrevious}${vertexTimeMotion}${finish}`;
}

function validateDeformationImports(
  request: SurfaceCompositionRequest,
  root: string,
): MaterialError | undefined {
  const pending = [root];
  const checked = new Set<string>();
  while (pending.length > 0) {
    const module = pending.pop();
    if (module === undefined) continue;
    if (
      checked.has(module) ||
      module === 'forgeax_material::water_deformation_v1' ||
      module === 'forgeax_material::parameters'
    )
      continue;
    checked.add(module);
    const record = request.sources.get(module);
    if (!record.ok) return record.error;
    // These Engine readers own the only resource declarations exposed to WPO.
    if (record.value.provenance === 'engine' && module === 'forgeax_material::water_waves')
      continue;
    const validated = validateSurfaceDependency({
      material: request.material,
      pass: request.pass,
      source: record.value.source,
      sourcePath: record.value.path,
    });
    if (!validated.ok) return validated.error;
    pending.push(...importedModules(record.value.source));
  }
  return undefined;
}

function resolveTemplateSource(
  request: SurfaceCompositionRequest,
  template: MaterialSourceRecord,
): string | MaterialError {
  let templateSource =
    request.surfaceAbiVersion === 2
      ? '#define SURFACE_MEDIUM_V2\n' +
        template.source.replaceAll(
          'forgeax_material::single_layer_medium_surface_v1',
          'forgeax_material::single_layer_medium_surface_v2',
        )
      : template.source;
  templateSource = templateSource.replace(
    /^[^\S\r\n]*#pragma\s+material_slot\s+deformation[^\r\n]*(?:\r?\n|$)/gm,
    '',
  );
  if (request.sceneDepth === 'before-pass' && template.provenance === 'engine')
    templateSource += '\n#import forgeax_material::scene_depth::{sceneDepth}\n';
  const deformation = request.deformation;
  if (deformation !== undefined) {
    if (
      !template.slots.includes('deformation') ||
      !templateSource.includes('forgeax_material::slot::deformation')
    )
      return surfaceAbiMismatch(
        request,
        template.path,
        'a template with the root deformation slot',
        'the selected template does not consume deformation',
      );
    const deformationSource = request.sources.get(deformation.module);
    if (!deformationSource.ok) return deformationSource.error;
    const source = stripWgslComments(deformationSource.value.source);
    if (
      !isMaterialDeformationDeclaration(deformation) ||
      !/\bfn\s+deform_water_vertex\s*\(\s*input\s*:\s*WaterDeformationInput\s*\)\s*->\s*WaterDeformationOutput\s*\{/u.test(
        source,
      ) ||
      /@(vertex|fragment|compute|group|binding)\b/u.test(source)
    )
      return surfaceAbiMismatch(
        request,
        deformationSource.value.path,
        'water-deformation/1 root fn deform_water_vertex(input: WaterDeformationInput) -> WaterDeformationOutput without stage or resource declarations',
        'incompatible root deformation declaration or export',
      );

    const invalid = validateDeformationImports(request, deformation.module);
    if (invalid) return invalid;
    templateSource = templateSource.replaceAll(
      'forgeax_material::slot::deformation',
      deformation.module,
    );
  }
  return templateSource;
}

export function composeSurfaceSource(
  request: SurfaceCompositionRequest,
): Result<SurfaceComposition, MaterialError> {
  const lowered = lowerSurfaceSource(request);
  if (!lowered.ok) return lowered;
  const { closureSources, stages, readsVertexColor, ...composition } = lowered.value;
  return ok({ ...composition, ...sourceClosureReceipt(closureSources), stages, readsVertexColor });
}

function sourceClosureReceipt(closureSources: Readonly<Record<string, string>>) {
  return {
    sourceClosure: Object.keys(closureSources).sort(),
    sourceClosureDigest: digestMaterialSourceClosure(closureSources),
  };
}

type LoweredSurface = Omit<SurfaceComposition, 'sourceClosure' | 'sourceClosureDigest'> & {
  readonly closureSources: Readonly<Record<string, string>>;
};

export function lowerSurfaceSource(
  request: SurfaceCompositionRequest,
): Result<LoweredSurface, MaterialError>;
export function lowerSurfaceSource(
  request: SurfaceCompositionRequest,
  projection: 'module-ids',
): Result<readonly string[], MaterialError>;
export function lowerSurfaceSource(
  request: SurfaceCompositionRequest,
  projection?: 'module-ids',
): Result<LoweredSurface | readonly string[], MaterialError> {
  const template = request.sources.get(request.templateModule);
  if (!template.ok) return err(template.error);
  const resolved = resolveTemplateSource(request, template.value);
  if (typeof resolved !== 'string') return err(resolved);
  const deformation = request.deformation;

  let engineTemplateInputs = template.value.provenance === 'engine';
  const selected = request.sources.resolveSurfaceSlot(
    request.material,
    request.pass,
    request.templateModule,
    request.surfaceModule,
  );
  if (!selected.ok) return err(selected.error);

  const validated = validateSurfaceSource({
    material: request.material,
    pass: request.pass,
    source: selected.value.source,
    sourcePath: selected.value.path,
    ...(request.surfaceModel === undefined ? {} : { model: request.surfaceModel }),
  });
  if (!validated.ok) return err(validated.error);
  const templateSource = `${surfaceHookDefines(validated.value)}${resolved}`;

  const surfaceAbiModule = surfaceAbiModuleFor(request);
  const surfaceAbi = request.sources.get(surfaceAbiModule);
  if (!surfaceAbi.ok) return err(surfaceAbi.error);
  const validAbi = validateSurfaceAbi(request, surfaceAbi.value);
  if (!validAbi.ok) return validAbi;

  const generatedParameters =
    request.generatedParameters ?? '#define_import_path forgeax_material::parameters\n';
  const dynamicInputSource =
    request.dynamicInput === undefined
      ? ''
      : generateMaterialDynamicInputAccessor(request.dynamicInput);
  const dynamicInputModule =
    request.dynamicInput === undefined
      ? undefined
      : materialDynamicInputModuleId(request.dynamicInput);
  const parameterSource = hasAuthoredMaterialInterface(template.value.source)
    ? ''
    : generatedParameters;

  const imports: Record<string, string> = {};
  let deformationAbi = deformation === undefined ? undefined : waterDeformationAbiSource();
  if (deformationAbi !== undefined)
    imports['forgeax_material::water_deformation_v1'] = deformationAbi;
  const closureSources: Record<string, string> = {
    [request.templateModule]: templateSource,
    ...(parameterSource.length === 0 ? {} : { 'forgeax_material::parameters': parameterSource }),
    [surfaceAbiModule]: surfaceAbi.value.source,
    [selected.value.moduleId]: selected.value.source,
    ...(dynamicInputModule === undefined ? {} : { [dynamicInputModule]: dynamicInputSource }),
    ...(deformationAbi === undefined
      ? {}
      : { 'forgeax_material::water_deformation_v1': deformationAbi }),
  };
  const visited = new Set<string>();
  // Template-owned engine modules are trusted before surface imports are visited.
  const trustedImports = new Set<string>();
  let readsVertexColor = surfaceSourceReadsVertexColor(selected.value.source);
  let useParameterModuleImport = false;
  const inlineSurfaceHelpers: Array<{ readonly moduleId: string; readonly source: string }> = [];
  const validateImport = (
    record: MaterialSourceRecord,
    surfaceDependency: boolean,
  ): MaterialError | undefined => {
    const { moduleId: module, provenance, source: body, path } = record;
    if (!surfaceDependency) {
      if (provenance === 'engine') trustedImports.add(module);
      else engineTemplateInputs = false;
    } else if (
      !(module === 'forgeax_material::water_waves' && provenance === 'engine') &&
      !trustedImports.has(module)
    ) {
      const dependency = validateSurfaceDependency({
        material: request.material,
        pass: request.pass,
        source: body,
        sourcePath: path,
      });
      if (!dependency.ok) return dependency.error;
      trustedImports.add(module);
      readsVertexColor ||= surfaceSourceReadsVertexColor(body);
    }
    return undefined;
  };
  // Derive the complete template-owned Engine closure before admitting any
  // Surface reuse, independent of import depth or the Surface's import order.
  const collectImports = (source: string, surfaceDependency: boolean) => {
    const queue = importedModules(source);
    const directImports = queue.length;
    for (let index = 0; index < queue.length; index++) {
      const module = queue[index] as string;
      if (
        deformation === undefined &&
        (module === 'forgeax_material::slot::deformation' ||
          module === 'forgeax_material::water_deformation_input')
      )
        continue;
      if (module === 'forgeax_material::water_deformation_v1') {
        deformationAbi ??= waterDeformationAbiSource();
        closureSources[module] = imports[module] = deformationAbi;
        continue;
      }
      if (module === 'forgeax_material::parameters') {
        // Direct imports are inlined. Composable helpers still need a provider.
        if (index >= directImports && parameterSource.length > 0) {
          imports[module] = parameterSource;
          useParameterModuleImport = true;
        }
        continue;
      }
      if (
        module === request.templateModule ||
        module === surfaceAbiModule ||
        module === 'forgeax_material::surface_v1' ||
        module === 'forgeax_material::slot::surface' ||
        module === selected.value.moduleId
      )
        continue;
      const record = request.sources.get(module);
      if (!record.ok) return record;
      const body = record.value.source;
      const invalid = validateImport(record.value, surfaceDependency);
      if (invalid) return err(invalid);
      if (visited.has(module)) continue;
      visited.add(module);
      if (inlineDependencyInSurface(record.value, surfaceDependency, surfaceAbiModule)) {
        // naga_oil cannot write back numbered UV fields on composable arguments.
        inlineSurfaceHelpers.push({ moduleId: module, source: body });
      } else {
        imports[module] = body;
      }
      closureSources[module] = body;
      importedModules(body, queue);
    }
    return undefined;
  };
  const failure =
    collectImports(templateSource, false) ?? collectImports(selected.value.source, true);
  if (failure) return failure;

  const helperUsesFrameTime =
    validated.value.vertex &&
    !validated.value.vertexPrevious &&
    !validated.value.vertexUsesFrameTime &&
    inlineSurfaceHelpers.some(
      (helper) =>
        /\bSurfaceVertexInput\b/u.test(helper.source) && /\bframeTime\b/u.test(helper.source),
    );
  const finalTemplateSource = helperUsesFrameTime
    ? `#define SURFACE_VERTEX_TIME_MOTION_AVAILABLE\n${templateSource}`
    : templateSource;
  if (helperUsesFrameTime) closureSources[request.templateModule] = finalTemplateSource;

  // Template publication consumes the validated modules without generating an entry program.
  if (projection === 'module-ids') return ok(Object.keys(closureSources));

  const source = inlineSurfaceImplementation(
    finalTemplateSource,
    selected.value.source,
    surfaceAbi.value.source,
    parameterSource,
    useParameterModuleImport,
    inlineSurfaceHelpers,
    surfaceAbiModule,
    dynamicInputSource,
  );
  return ok({
    source,
    engineTemplateInputs,
    templateModule: request.templateModule,
    surfaceModule: selected.value.moduleId,
    imports,
    closureSources,
    stages: ['slot-resolution', 'source-closure', 'surface-validation', 'parameter-generation'],
    readsVertexColor,
  });
}

export async function composeMaterial(
  request: MaterialComposeRequest,
  compiler?: MaterialComposeCompiler,
): Promise<Result<ComposedMaterial, unknown>> {
  const compile =
    compiler ??
    (async (input) => {
      const result = await compileShader(input.source, {
        id: `${input.material}::${input.pass}`,
        ...(input.imports === undefined ? {} : { imports: { ...input.imports } }),
        ...(input.context === undefined
          ? {}
          : { defines: { ...lowerMaterialVariantContext(input.context) } }),
      });
      return result.ok ? result.value : (result as never);
    });
  const result = await compile(request);
  if (!result || typeof result !== 'object') return err(result);
  return ok({
    material: request.material,
    pass: request.pass,
    wgsl: result.wgsl,
    bindings: result.bindings,
    deps: result.deps,
    vertexInputs: 'manifestEntry' in result ? [] : result.vertexInputs,
  });
}

export function waterDeformationAbiSource(): string {
  const layout = waterDeformationInputLayout();
  return `#define_import_path forgeax_material::water_deformation_v1
// ${waterDeformationInputLayoutHash()}
struct WaterDeformationInput {
${layout.fields.map((field) => `  ${field.name}: ${field.type},`).join('\n')}
};
struct WaterDeformationOutput {
  currentPositionM: vec3<f32>,
  previousPositionM: vec3<f32>,
  currentNormalYUp: vec3<f32>,
  previousNormalYUp: vec3<f32>,
  waterMask: f32,
  bodyRenderIndex: u32,
};
`;
}

interface LightFunctionCompositionRequest {
  readonly material: string;
  readonly pass?: string;
  readonly templateModule?: string;
  readonly lightFunctionModule: string;
  readonly sources: MaterialSourceCatalog;
  readonly generatedParameters?: string;
}

interface LightFunctionComposition {
  readonly source: string;
  readonly templateModule: string;
  readonly lightFunctionModule: string;
  readonly imports: Readonly<Record<string, string>>;
  readonly sourceClosure: readonly string[];
  readonly sourceClosureDigest: string;
  readonly readsFrameTime: boolean;
}

const LIGHT_FUNCTION_ABI_FIELDS = LIGHT_FUNCTION_INPUT_FIELDS.map(([name, type]) => ({
  name,
  type,
  expected: [name, ':', ...tokenizeWgsl(type).map((token) => token.text)],
}));

function lightFunctionAbiMismatch(source: string): string | undefined {
  const tokens = tokenizeWgsl(source);
  const declaration = topLevelDeclarations(tokens).find(
    ({ keyword, name }) => keyword === 'struct' && name === 'LightFunctionInput',
  );
  if (declaration === undefined || tokens[declaration.index + 1]?.text !== '{') {
    return 'missing struct LightFunctionInput';
  }
  let cursor = declaration.index + 2;
  for (const [index, { name, type, expected }] of LIGHT_FUNCTION_ABI_FIELDS.entries()) {
    if (!expected.every((text, offset) => tokens[cursor + offset]?.text === text)) {
      return `LightFunctionInput.${name} must be ${type}`;
    }
    cursor += expected.length;
    if (tokens[cursor]?.text === ',') cursor++;
    else if (index !== LIGHT_FUNCTION_ABI_FIELDS.length - 1) {
      return `LightFunctionInput.${name} must be followed by a comma`;
    }
  }
  if (tokens[cursor]?.text !== '}') return 'extra or malformed LightFunctionInput fields';
  return undefined;
}

function validateLightFunctionAbi(
  request: { readonly material: string; readonly pass: string },
  source: { readonly path: string; readonly source: string },
): Result<true, MaterialError> {
  const actual = lightFunctionAbiMismatch(source.source);
  if (actual !== undefined) {
    return err(
      createMaterialError('material-light-function-abi-mismatch', {
        code: 'material-light-function-abi-mismatch',
        material: request.material,
        pass: request.pass,
        source: source.path,
        slot: LIGHT_FUNCTION_SLOT,
        expected: 'light_function_v1 canonical LightFunctionInput field order',
        actual,
        action: 'repair-light-function-export',
      }),
    );
  }
  return ok(true);
}

function isLightFunctionSlotPragmaLine(line: string): boolean {
  const trimmed = line.trimStart();
  if (!trimmed.startsWith('#pragma')) return false;
  let cursor = '#pragma'.length;
  let wsStart = cursor;
  while (cursor < trimmed.length && (trimmed[cursor] === ' ' || trimmed[cursor] === '\t')) {
    cursor++;
  }
  if (cursor === wsStart || !trimmed.startsWith('material_slot', cursor)) return false;
  cursor += 'material_slot'.length;
  wsStart = cursor;
  while (cursor < trimmed.length && (trimmed[cursor] === ' ' || trimmed[cursor] === '\t')) {
    cursor++;
  }
  return cursor > wsStart && trimmed.startsWith('light_function', cursor);
}

function stripLightFunctionSlotPragma(source: string): string {
  const parts: string[] = [];
  let start = 0;
  while (start < source.length) {
    const newline = source.indexOf('\n', start);
    const end = newline === -1 ? source.length : newline + 1;
    const line = source.slice(start, newline === -1 ? source.length : newline);
    if (!isLightFunctionSlotPragmaLine(line)) {
      parts.push(source.slice(start, end));
    }
    start = end;
  }
  return parts.join('');
}

function stripDefineImportPathLine(source: string): string {
  let start = 0;
  while (start < source.length) {
    const newline = source.indexOf('\n', start);
    const end = newline === -1 ? source.length : newline + 1;
    const line = source.slice(start, newline === -1 ? source.length : newline);
    if (line.trimStart().startsWith('#define_import_path')) {
      return `${source.slice(0, start)}${source.slice(end)}`;
    }
    start = end;
  }
  return source;
}

function inlineLightFunctionImplementation(
  templateSource: string,
  selectedSource: string,
  abiSource: string,
  generatedParameters: string,
  useParameterModuleImport: boolean,
  inlineHelpers: readonly { readonly moduleId: string; readonly source: string }[],
): string {
  const selectedImports = removeCanonicalImports(
    selectedSource,
    new Set([
      LIGHT_FUNCTION_ABI_MODULE,
      ...(useParameterModuleImport ? [] : ['forgeax_material::parameters']),
    ]),
  );
  const { directives: selectedDirectives, rest: selectedBody } = splitLeadingDirectives(
    stripDefineImportPathLine(selectedImports.source),
  );
  const helperRenames = inlineHelperRenames(inlineHelpers);
  const templateImports = removeCanonicalImports(
    rewriteInlineImports(templateSource, helperRenames),
    new Set([
      `forgeax_material::slot::${LIGHT_FUNCTION_SLOT}`,
      LIGHT_FUNCTION_ABI_MODULE,
      'forgeax_material::parameters',
    ]),
  );
  const templateBody = rewriteBoundIdentifiers(
    stripDefineImportPathLine(stripLightFunctionSlotPragma(templateImports.source)),
    new Map(),
    templateImports.aliases,
  );
  const { selectedHeaderImports, selectedBodyWithCanonicalNames } = inlineSelectedSource(
    selectedBody,
    helperRenames,
    selectedImports.aliases,
  );
  const abiBody = stripDefineImportPathLine(abiSource);
  const { helperImportPrelude, helperBody } = inlineHelperSources(
    inlineHelpers,
    helperRenames,
    new Set([LIGHT_FUNCTION_ABI_MODULE, 'forgeax_material::parameters']),
    stripDefineImportPathLine,
    (source, line) => source.replaceAll(line, ''),
  );
  const entry = `${abiBody}\n${helperImportPrelude}${selectedHeaderImports}${templateBody}\n${selectedBodyWithCanonicalNames}\n${helperBody}`;
  const parameters = useParameterModuleImport
    ? parameterModuleImport(generatedParameters, entry)
    : stripDefineImportPathLine(generatedParameters);
  return `${selectedDirectives}${parameters}\n${entry}`;
}

/** Resolve, validate, and compose a Light Function module into the Atlas bake template. */
export function composeLightFunctionSource(
  request: LightFunctionCompositionRequest,
): Result<LightFunctionComposition, MaterialError> {
  const templateModule = request.templateModule ?? LIGHT_FUNCTION_TEMPLATE_MODULE;
  const pass = request.pass ?? 'LightFunctionBake';
  const template = request.sources.get(templateModule);
  if (!template.ok) return err(template.error);
  if (
    !template.value.slots.includes(LIGHT_FUNCTION_SLOT) ||
    !template.value.source.includes(`forgeax_material::slot::${LIGHT_FUNCTION_SLOT}`)
  ) {
    return err(
      createMaterialError('material-light-function-abi-mismatch', {
        code: 'material-light-function-abi-mismatch',
        material: request.material,
        pass,
        source: template.value.path,
        slot: LIGHT_FUNCTION_SLOT,
        expected: 'a template declaring #pragma material_slot light_function',
        actual: 'missing light_function material slot',
        action: 'repair-light-function-export',
      }),
    );
  }

  const selected = request.sources.get(request.lightFunctionModule);
  if (!selected.ok) return err(selected.error);
  const validated = validateLightFunctionSource({
    material: request.material,
    pass,
    source: selected.value.source,
    sourcePath: selected.value.path,
  });
  if (!validated.ok) return err(validated.error);

  const abiLookup = request.sources.get(LIGHT_FUNCTION_ABI_MODULE);
  const abiRecord = abiLookup.ok
    ? { path: abiLookup.value.path, source: abiLookup.value.source }
    : { path: '<builtin:light_function_v1>', source: lightFunctionAbiSource() };
  const validAbi = validateLightFunctionAbi({ material: request.material, pass }, abiRecord);
  if (!validAbi.ok) return validAbi;

  const generatedParameters =
    request.generatedParameters ?? '#define_import_path forgeax_material::parameters\n';
  const imports = new Map<string, string>();
  const closureSources = new Map<string, string>([
    [templateModule, template.value.source],
    ['forgeax_material::parameters', generatedParameters],
    [LIGHT_FUNCTION_ABI_MODULE, abiRecord.source],
    [selected.value.moduleId, selected.value.source],
  ]);
  const visited = new Set<string>();
  const trustedImports = new Set<string>();
  let readsFrameTime = validated.value.readsFrameTime;
  let useParameterModuleImport = false;
  const inlineHelpers: Array<{ readonly moduleId: string; readonly source: string }> = [];

  const collectImports = (source: string, authoredDependency: boolean) => {
    const queue = importedModules(source);
    const directImports = queue.length;
    for (let index = 0; index < queue.length; index++) {
      const module = queue[index] as string;
      if (module === 'forgeax_material::parameters') {
        if (index >= directImports && generatedParameters.length > 0) {
          imports.set(module, generatedParameters);
          useParameterModuleImport = true;
        }
        continue;
      }
      if (
        module === templateModule ||
        module === LIGHT_FUNCTION_ABI_MODULE ||
        module === `forgeax_material::slot::${LIGHT_FUNCTION_SLOT}` ||
        module === selected.value.moduleId
      ) {
        continue;
      }
      const record = request.sources.get(module);
      if (!record.ok) return record;
      const body = record.value.source;
      if (!authoredDependency) {
        if (record.value.provenance === 'engine') trustedImports.add(module);
      } else if (!trustedImports.has(module)) {
        const dep = validateLightFunctionDependency({
          material: request.material,
          pass,
          source: body,
          sourcePath: record.value.path,
        });
        if (!dep.ok) return err(dep.error);
        trustedImports.add(module);
        readsFrameTime ||= lightFunctionSourceReadsFrameTime(body);
      }
      if (visited.has(module)) continue;
      visited.add(module);
      if (authoredDependency && importedModules(body).includes(LIGHT_FUNCTION_ABI_MODULE)) {
        inlineHelpers.push({ moduleId: module, source: body });
      } else {
        imports.set(module, body);
      }
      closureSources.set(module, body);
      importedModules(body, queue);
    }
    return undefined;
  };

  const failure =
    collectImports(template.value.source, false) ?? collectImports(selected.value.source, true);
  if (failure) return failure;

  const source = inlineLightFunctionImplementation(
    template.value.source,
    selected.value.source,
    abiRecord.source,
    generatedParameters,
    useParameterModuleImport,
    inlineHelpers,
  );
  return ok({
    source,
    templateModule,
    lightFunctionModule: selected.value.moduleId,
    imports: Object.fromEntries(imports),
    ...sourceClosureReceipt(Object.fromEntries(closureSources)),
    readsFrameTime,
  });
}
