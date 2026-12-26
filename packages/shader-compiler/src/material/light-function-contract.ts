import type {
  LightFunctionAtlasFormat,
  MaterialError,
  MaterialErrorFor,
  Result,
  ShaderReflection,
  ShaderReflectionTypeDescriptor,
} from '@forgeax/engine-types';
import {
  createMaterialError,
  err,
  LIGHT_FUNCTION_BAKE_PASS_PREFIX,
  LIGHT_FUNCTION_SCREEN_PASS_NAME,
  lightFunctionBakePassName,
  ok,
  stripWgslComments,
} from '@forgeax/engine-types';
import { validateForbiddenInterfaces } from './surface-contract.js';
import { tokenizeWgsl, type WgslToken } from './wgsl-tokens.js';

export {
  LIGHT_FUNCTION_BAKE_PASS_PREFIX,
  LIGHT_FUNCTION_SCREEN_PASS_NAME,
  lightFunctionBakePassName,
};

export const LIGHT_FUNCTION_SLOT = 'light_function' as const;
const LIGHT_FUNCTION_EXPORT = 'evaluate_light_function' as const;
export const LIGHT_FUNCTION_ABI_MODULE = 'forgeax_material::light_function_v1' as const;
export const LIGHT_FUNCTION_TEMPLATE_MODULE =
  'forgeax_material::light_function_atlas_bake' as const;
export const LIGHT_FUNCTION_SCREEN_TEMPLATE_MODULE =
  'forgeax_material::light_function_screen' as const;
const LIGHT_FUNCTION_ABI =
  'fn evaluate_light_function(input: LightFunctionInput) -> vec3<f32>' as const;
export const LIGHT_FUNCTION_VERTEX_ENTRY = 'vs_main' as const;
export const LIGHT_FUNCTION_FRAGMENT_ENTRY = 'fs_main' as const;

export const LIGHT_FUNCTION_INPUT_FIELDS = [
  ['uv', 'vec2<f32>'],
  ['lightVector', 'vec3<f32>'],
  ['frameTime', 'f32'],
  ['texelSize', 'vec2<f32>'],
] as const;

/** Compiler defines selecting the output encoding for each of the 3 Atlas bake variants. */
export const LIGHT_FUNCTION_BAKE_FORMAT_DEFINES: Readonly<
  Record<LightFunctionAtlasFormat, Readonly<Record<string, boolean>>>
> = Object.freeze({
  rgba8unorm: Object.freeze({ LIGHT_FUNCTION_FORMAT_RGBA8: true }),
  r8unorm: Object.freeze({ LIGHT_FUNCTION_FORMAT_R8: true }),
  rgba16float: Object.freeze({ LIGHT_FUNCTION_FORMAT_RGBA16F: true }),
});

/** Canonical WGSL ABI source injected for `forgeax_material::light_function_v1`. */
export function lightFunctionAbiSource(): string {
  return `#define_import_path ${LIGHT_FUNCTION_ABI_MODULE}
struct LightFunctionInput {
  uv: vec2<f32>,
  lightVector: vec3<f32>,
  frameTime: f32,
  texelSize: vec2<f32>,
};
`;
}

export interface LightFunctionContractRequest {
  readonly material: string;
  readonly pass: string;
  readonly source: string;
  readonly sourcePath: string;
}

export interface LightFunctionContract {
  readonly module: string;
  readonly sourcePath: string;
  readonly exportName: typeof LIGHT_FUNCTION_EXPORT;
  /** Static source-level signal that `input.frameTime` is referenced. */
  readonly readsFrameTime: boolean;
}

export interface LightFunctionDynamicReflection {
  readonly isDynamic: boolean;
  readonly readsFrameTime: boolean;
  readonly usesExternalTexture: boolean;
}

export type LightFunctionContractError =
  | MaterialErrorFor<'material-light-function-abi-mismatch'>
  | MaterialErrorFor<'material-light-function-forbidden-interface'>;

type LightFunctionForbiddenInterfaceName = Extract<
  MaterialError['detail'],
  { code: 'material-light-function-forbidden-interface' }
>['interface'];

const SCENE_DEPTH_IDENTIFIERS = new Set([
  'sceneDepth',
  'sceneDepthTexture',
  'sceneDepthSampler',
  'sceneDepthWithoutWaterM',
  'surfaceRawDepthTexture',
  'surfaceNearestDepthTexture',
  'pixelDepthM',
]);

const GBUFFER_IDENTIFIERS = new Set([
  'gbuffer',
  'GBuffer',
  'GBufferData',
  'gbufferAlbedo',
  'gbufferNormal',
  'gbufferMaterial',
  'sceneColor',
  'sceneColorTexture',
  'surfaceBackdropTexture',
]);

const WORLD_POSITION_IDENTIFIERS = new Set([
  'worldPosition',
  'positionWS',
  'originalPositionWS',
  'translatedWorldPosition',
]);

function abiMismatch(
  request: LightFunctionContractRequest,
  actual: string,
): Result<never, MaterialErrorFor<'material-light-function-abi-mismatch'>> {
  return err(
    createMaterialError('material-light-function-abi-mismatch', {
      code: 'material-light-function-abi-mismatch',
      material: request.material,
      pass: request.pass,
      source: request.sourcePath,
      slot: LIGHT_FUNCTION_SLOT,
      expected: LIGHT_FUNCTION_ABI,
      actual,
      action: 'repair-light-function-export',
    }),
  );
}

function forbiddenInterface(
  request: LightFunctionContractRequest,
  interfaceName: LightFunctionForbiddenInterfaceName,
): MaterialErrorFor<'material-light-function-forbidden-interface'> {
  return createMaterialError('material-light-function-forbidden-interface', {
    code: 'material-light-function-forbidden-interface',
    material: request.material,
    pass: request.pass,
    source: request.sourcePath,
    slot: LIGHT_FUNCTION_SLOT,
    interface: interfaceName,
    action: 'remove-forbidden-interface',
  });
}

function isDirectiveIdentChar(code: number, allowDot: boolean): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 58 ||
    code === 45 ||
    (allowDot && code === 46)
  );
}

function splitSourceLines(source: string): readonly string[] {
  const lines: string[] = [];
  let start = 0;
  for (let index = 0; index < source.length; index++) {
    const code = source.charCodeAt(index);
    if (code === 10 || code === 13 || code === 0x2028 || code === 0x2029) {
      lines.push(source.slice(start, index));
      if (code === 13 && source.charCodeAt(index + 1) === 10) index++;
      start = index + 1;
    }
  }
  lines.push(source.slice(start));
  return lines;
}

function directiveArgument(line: string, directive: string, allowDot: boolean): string | undefined {
  const trimmed = line.trimStart();
  if (!trimmed.startsWith(directive)) return undefined;
  let cursor = directive.length;
  const wsStart = cursor;
  while (cursor < trimmed.length && (trimmed[cursor] === ' ' || trimmed[cursor] === '\t')) {
    cursor++;
  }
  if (cursor === wsStart) return undefined;
  const argStart = cursor;
  while (cursor < trimmed.length && isDirectiveIdentChar(trimmed.charCodeAt(cursor), allowDot)) {
    cursor++;
  }
  return cursor > argStart ? trimmed.slice(argStart, cursor) : undefined;
}

function moduleName(source: string): string {
  for (const line of splitSourceLines(source)) {
    const arg = directiveArgument(line, '#define_import_path', true);
    if (arg !== undefined) return arg;
  }
  return '<anonymous-light-function>';
}

function forbiddenLightFunctionReference(
  source: string,
): 'scene-depth' | 'gbuffer' | 'world-position' | undefined {
  const withoutComments = stripWgslComments(source);
  for (const line of splitSourceLines(withoutComments)) {
    const arg = directiveArgument(line, '#import', false);
    if (arg === undefined) continue;
    const imported = arg.toLowerCase();
    if (imported.includes('scene_depth')) return 'scene-depth';
    if (imported.includes('gbuffer')) return 'gbuffer';
  }
  const tokens = tokenizeWgsl(source);
  for (const token of tokens) {
    if (token.kind !== 'identifier') continue;
    if (SCENE_DEPTH_IDENTIFIERS.has(token.text)) return 'scene-depth';
    if (GBUFFER_IDENTIFIERS.has(token.text)) return 'gbuffer';
    if (WORLD_POSITION_IDENTIFIERS.has(token.text)) return 'world-position';
  }
  return undefined;
}

function validateLightFunctionForbiddenInterfaces(
  request: LightFunctionContractRequest,
  source: string,
): Result<true, LightFunctionContractError> {
  const shared = validateForbiddenInterfaces(request, source);
  if (!shared.ok) {
    if (shared.error.code === 'material-surface-forbidden-interface') {
      const iface = shared.error.detail.interface;
      if (iface !== 'vertex-position-mutation') {
        return err(forbiddenInterface(request, iface));
      }
    }
  }
  const forbiddenRef = forbiddenLightFunctionReference(source);
  if (forbiddenRef !== undefined) return err(forbiddenInterface(request, forbiddenRef));
  return ok(true);
}

/** Static check for `LightFunctionInput.frameTime` references in WGSL source. */
export function lightFunctionSourceReadsFrameTime(source: string): boolean {
  const tokens = tokenizeWgsl(source);
  for (let index = 1; index < tokens.length; index++) {
    if (tokens[index - 1]?.text === '.' && tokens[index]?.text === 'frameTime') return true;
  }
  return false;
}

/**
 * Validate a helper module imported by a Light Function implementation.
 * Stage entries, resource bindings, and forbidden sceneDepth/GBuffer/worldPosition
 * reads are rejected anywhere in the authored dependency closure.
 */
export function validateLightFunctionDependency(
  request: LightFunctionContractRequest,
): Result<true, LightFunctionContractError> {
  return validateLightFunctionForbiddenInterfaces(request, request.source);
}

function lightFunctionExportDeclarations(tokens: readonly WgslToken[]): readonly number[] {
  const declarations: number[] = [];
  for (let index = 0; index < tokens.length; index++) {
    if (tokens[index]?.text === 'fn' && tokens[index + 1]?.text === LIGHT_FUNCTION_EXPORT) {
      declarations.push(index);
    }
  }
  return declarations;
}

function matchesLightFunctionExport(tokens: readonly WgslToken[], start: number): boolean {
  const opening = tokens[start + 2];
  const parameter = tokens[start + 3];
  if (opening?.text !== '(' || parameter?.kind !== 'identifier') return false;
  if (tokens[start + 4]?.text !== ':' || tokens[start + 5]?.text !== 'LightFunctionInput')
    return false;
  let cursor = start + 6;
  if (tokens[cursor]?.text === ',') cursor++;
  const returnsValue = [')', '-', '>'].every(
    (text, offset) => tokens[cursor + offset]?.text === text,
  );
  if (!returnsValue || tokens[cursor + 1]?.end !== tokens[cursor + 2]?.start) return false;
  cursor += 3;
  const result = tokens[cursor]?.text;
  if (result === 'vec3f') return tokens[cursor + 1]?.text === '{';
  return ['vec3', '<', 'f32', '>', '{'].every(
    (text, offset) => tokens[cursor + offset]?.text === text,
  );
}

/** Validate the narrow author-facing Light Function ABI before invoking the compiler. */
export function validateLightFunctionSource(
  request: LightFunctionContractRequest,
): Result<LightFunctionContract, LightFunctionContractError> {
  const tokens = tokenizeWgsl(request.source);
  const declarations = lightFunctionExportDeclarations(tokens);
  const declaration = declarations[0];
  if (declaration === undefined || declarations.length !== 1) {
    return abiMismatch(request, `evaluate_light_function declarations: ${declarations.length}`);
  }
  if (!matchesLightFunctionExport(tokens, declaration)) {
    return abiMismatch(request, 'evaluate_light_function signature');
  }
  const interfaces = validateLightFunctionForbiddenInterfaces(request, request.source);
  if (!interfaces.ok) return interfaces;
  return ok({
    module: moduleName(request.source),
    sourcePath: request.sourcePath,
    exportName: LIGHT_FUNCTION_EXPORT,
    readsFrameTime: lightFunctionSourceReadsFrameTime(request.source),
  });
}

function reflectedFieldType(type: ShaderReflectionTypeDescriptor): string | undefined {
  if (type.kind === 'scalar') {
    return type.scalarKind === 'float' && type.width === 4 ? 'f32' : undefined;
  }
  if (type.kind === 'vector' && type.scalarKind === 'float' && type.width === 4) {
    return `vec${type.components}<f32>`;
  }
  return undefined;
}

/**
 * Reflect whether a compiled Light Function bake program is time/video dynamic.
 * Uses Naga value-member reads on `LightFunctionInput.frameTime` and bound-global
 * inspection for `texture_external`, falling back to static source reads only when
 * `valueReads` is absent from reflection.
 */
export function reflectLightFunctionDynamic(
  reflection: ShaderReflection,
  options: {
    readonly fragmentEntry?: string;
    readonly sourceReadsFrameTime?: boolean;
  } = {},
): LightFunctionDynamicReflection {
  const usesExternalTexture = reflection.boundGlobals.some(
    (global) => global.resourceKind === 'texture' && global.textureClass === 'external',
  );
  const fragmentEntry = options.fragmentEntry ?? LIGHT_FUNCTION_FRAGMENT_ENTRY;
  const facts = reflection.entryPoints?.find(
    (entry) => entry.stage === 'fragment' && entry.name === fragmentEntry,
  )?.valueReads;
  let readsFrameTime = options.sourceReadsFrameTime ?? false;
  if (facts?.schemaVersion === 'shader-value-member-reads/1') {
    const inputStructs = facts.structs.filter(
      (row) =>
        row.typeDescriptor.members.length === LIGHT_FUNCTION_INPUT_FIELDS.length &&
        LIGHT_FUNCTION_INPUT_FIELDS.every(([, type], index) => {
          const member = row.typeDescriptor.members[index];
          return member !== undefined && reflectedFieldType(member.typeDescriptor) === type;
        }),
    );
    if (inputStructs.length > 0) {
      readsFrameTime = inputStructs.some((row) => {
        if (row.fields === undefined) return true;
        const frameTimeMember = row.typeDescriptor.members[2];
        return frameTimeMember !== undefined && row.fields.includes(frameTimeMember.name);
      });
    } else {
      // If LightFunctionInput was completely DCE'd out of fs_main, frameTime is unused.
      readsFrameTime = false;
    }
  }
  return {
    isDynamic: readsFrameTime || usesExternalTexture,
    readsFrameTime,
    usesExternalTexture,
  };
}
