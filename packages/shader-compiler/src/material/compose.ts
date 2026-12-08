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

export interface MaterialComposeRequest {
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
export function surfaceSourceReadsVertexColor(source: string): boolean {
  return /\b(?:vertexColor|vertexFlowXZ)\b/.test(stripWgslComments(source));
}

export interface StandardSourcePreparationRequest {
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

const IMPORT_RE = /^\s*#import\s+([A-Za-z0-9_:-]+)/gm;

const DEFINE_IMPORT_PATH_RE = /^\s*#define_import_path[^\n]*\n?/m;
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
  const directiveRe =
    /^\s*#import\s+([A-Za-z0-9_:-]+)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?(?:\s*\{([^}]*)\})?[^\n]*\n?/gm;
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
  const escaped = moduleAlias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return source.replace(
    new RegExp(`\\b${escaped}\\s*::\\s*([A-Za-z_][A-Za-z0-9_]*)`, 'g'),
    (full, name: string) => renames.get(name) ?? full,
  );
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
  const check = (structName: string, fields: readonly (readonly [string, string])[]) => {
    const body = new RegExp(`struct\\s+${structName}\\s*\\{([\\s\\S]*?)\\}`, 'm').exec(
      source.source,
    )?.[1];
    if (body === undefined) return `missing struct ${structName}`;
    let cursor = 0;
    for (const [index, [name, type]] of fields.entries()) {
      const suffix = index === fields.length - 1 ? '(?:\\s*,|\\s*$)' : '\\s*,';
      const field = new RegExp(`\\b${name}\\s*:\\s*${type.replace(/[<>]/g, '\\$&')}${suffix}`).exec(
        body.slice(cursor),
      );
      if (field === null) return `${structName}.${name} must be ${type}`;
      cursor += (field.index ?? 0) + field[0].length;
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
  const inlineHelperIds = new Set(inlineHelpers.map((helper) => helper.moduleId));
  const helperRenames = new Map<string, ReadonlyMap<string, string>>();
  for (const helper of inlineHelpers) {
    const prefix = stableSurfaceHelperPrefix(helper.moduleId);
    const names = new Map<string, string>();
    for (const declaration of topLevelDeclarations(tokenizeWgsl(helper.source))) {
      names.set(declaration.name, `${prefix}${declaration.name}`);
    }
    helperRenames.set(helper.moduleId, names);
  }
  const templateImports = removeCanonicalImports(
    rewriteInlineImports(templateSource, inlineHelperIds, helperRenames),
    new Set(['forgeax_material::slot::surface', surfaceAbiModule, 'forgeax_material::parameters']),
  );
  const templateBody = rewriteBoundIdentifiers(
    templateImports.source
      .replace(/^\s*#pragma\s+material_slot\s+surface[^\n]*\n?/gm, '')
      .replace(DEFINE_IMPORT_PATH_RE, ''),
    new Map(),
    templateImports.aliases,
  );
  const selectedBodyWithoutInlineHelpers = rewriteInlineImports(
    selectedBody,
    inlineHelperIds,
    helperRenames,
  );
  // A Surface can import pure helpers without importing MaterialParameters.
  // Hoist its leading imports in that case too: late naga_oil imports would
  // otherwise invalidate the template's earlier imported type namespace.
  const selectedHeaderImports = extractLeadingImports(selectedBodyWithoutInlineHelpers);
  const selectedBodyWithoutHeaderImports =
    selectedHeaderImports.length === 0
      ? selectedBodyWithoutInlineHelpers
      : selectedBodyWithoutInlineHelpers.slice(selectedHeaderImports.length);
  const selectedBodyWithCanonicalNames = rewriteBoundIdentifiers(
    selectedBodyWithoutHeaderImports,
    new Map(),
    selectedImports.aliases,
  );
  const abiBody = surfaceAbiSource.replace(DEFINE_IMPORT_PATH_RE, '');
  const commonImport =
    templateBody.match(/^\s*#import\s+forgeax_view::common[^\n]*\n?/m)?.[0] ?? '';
  const templateWithoutCommonImport =
    commonImport.length === 0 ? templateBody : templateBody.replace(commonImport, '');
  // Keep the template declarations before the selected implementation. WGSL
  // name resolution in naga_oil is declaration-ordered for global resources;
  // placing evaluate_surface ahead of the template's texture declarations
  // would make otherwise valid references (for example baseColorTexture)
  // appear out of scope. The template's remaining imports stay in-place and
  // are still resolved under their original #ifdef guards.
  const helperImports = new Set<string>();
  const helperBodies: string[] = [];
  for (const helper of inlineHelpers) {
    let body = helper.source.replace(DEFINE_IMPORT_PATH_RE, '');
    const importedRenames = new Map<string, string>();
    for (const directive of importDirectives(body)) {
      if (inlineHelperIds.has(directive.moduleId)) {
        const targetRenames = helperRenames.get(directive.moduleId);
        if (directive.moduleAlias !== undefined && targetRenames !== undefined) {
          body = replaceQualifiedModuleReferences(body, directive.moduleAlias, targetRenames);
        }
        for (const symbol of directive.symbols) {
          const renamed = targetRenames?.get(symbol.imported);
          if (renamed !== undefined) importedRenames.set(symbol.local, renamed);
        }
        body = body.replace(directive.line, '');
        continue;
      }
      if (
        directive.moduleId === surfaceAbiModule ||
        directive.moduleId === 'forgeax_material::surface_v1' ||
        directive.moduleId === 'forgeax_material::parameters'
      ) {
        for (const symbol of directive.symbols) importedRenames.set(symbol.local, symbol.imported);
        body = body.replace(directive.line, '');
        continue;
      }
      helperImports.add(directive.line);
      body = body.replace(directive.line, '');
    }
    body = rewriteBoundIdentifiers(
      body,
      helperRenames.get(helper.moduleId) ?? new Map(),
      importedRenames,
    );
    helperBodies.push(body);
  }
  const helperImportPrelude = [...helperImports].join('');
  const helperBody = helperBodies.join('\n');
  const body = useParameterModuleImport
    ? `${selectedBodyWithCanonicalNames}\n${helperBody}\n${templateWithoutCommonImport}`
    : `${templateWithoutCommonImport}\n${selectedBodyWithCanonicalNames}\n${helperBody}`;
  const entry = `${abiBody}\n${dynamicInputSource}\n${commonImport}${helperImportPrelude}${selectedHeaderImports}${body}`;
  const parameters = useParameterModuleImport
    ? parameterModuleImport(generatedParameters, entry)
    : generatedParameters.replace(DEFINE_IMPORT_PATH_RE, '');
  return `${selectedDirectives}${parameters}\n${entry}`;
}

function rewriteInlineImports(
  source: string,
  modules: ReadonlySet<string>,
  renames: ReadonlyMap<string, ReadonlyMap<string, string>>,
): string {
  if (modules.size === 0) return source;
  let result = source;
  for (const directive of importDirectives(source)) {
    if (!modules.has(directive.moduleId)) continue;
    const targetRenames = renames.get(directive.moduleId);
    const importedRenames = new Map<string, string>();
    if (directive.moduleAlias !== undefined && targetRenames !== undefined) {
      result = replaceQualifiedModuleReferences(result, directive.moduleAlias, targetRenames);
    }
    for (const symbol of directive.symbols) {
      const renamed = targetRenames?.get(symbol.imported);
      if (renamed !== undefined) importedRenames.set(symbol.local, renamed);
    }
    result = result.replace(directive.line, '');
    result = rewriteBoundIdentifiers(result, new Map(), importedRenames);
  }
  return result;
}

/** Hoist only the unguarded import prelude of an inlined Surface module. */
function extractLeadingImports(source: string): string {
  const match = /^(?:(?:\s*\/\/[^\n]*\n|\s*\n)*\s*#import\s+[^\n]+\n?)+/.exec(source);
  return match?.[0] ?? '';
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
function surfaceHookDefines(contract: SurfaceContract): string {
  const vertex = contract.vertex ? '#define SURFACE_VERTEX_AVAILABLE\n' : '';
  const finish = contract.finish ? '#define SURFACE_FINISH_AVAILABLE\n' : '';
  return `${vertex}${finish}`;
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
    /^\s*#pragma\s+material_slot\s+deformation[^\n]*\n?/gm,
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

  // Template publication consumes the validated modules without generating an entry program.
  if (projection === 'module-ids') return ok(Object.keys(closureSources));

  const source = inlineSurfaceImplementation(
    templateSource,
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
