import type {
  MaterialError,
  MaterialErrorFor,
  MaterialSurfaceModel,
  Result,
} from '@forgeax/engine-types';
import { createMaterialError, err, ok, stripWgslComments } from '@forgeax/engine-types';
import { tokenizeWgsl } from './wgsl-tokens.js';

const SURFACE_SLOT = 'surface' as const;
const SURFACE_EXPORT = 'evaluate_surface' as const;
const SURFACE_ABI = 'fn evaluate_surface(input: SurfaceInput) -> SurfaceData' as const;
const SINGLE_LAYER_MEDIUM_SURFACE_ABI =
  'fn evaluate_surface(input: SingleLayerMediumSurfaceInput) -> SingleLayerMediumSurfaceData' as const;
export const SINGLE_LAYER_MEDIUM_SURFACE_MODULE =
  'forgeax_material::single_layer_medium_surface_v1' as const;
export const SINGLE_LAYER_WATER_SURFACE_MODULE =
  'forgeax_material::single_layer_water_surface_v1' as const;
const SINGLE_LAYER_WATER_SURFACE_ABI =
  'fn evaluate_surface(input: SingleLayerWaterSurfaceInput) -> SingleLayerWaterSurfaceData' as const;

export interface SurfaceContractRequest {
  readonly material: string;
  readonly pass: string;
  readonly source: string;
  readonly sourcePath: string;
  readonly model?: MaterialSurfaceModel;
}

export interface SurfaceContract {
  readonly module: string;
  readonly sourcePath: string;
  readonly exportName: typeof SURFACE_EXPORT;
  /** The module also declares `finish_surface`, the post-lighting color hook. */
  readonly finish: boolean;
  /** The module also declares `deform_vertex`, the vertex hook. */
  readonly vertex: boolean;
  /** The module also declares `deform_vertex_previous`, the previous-sample vertex position hook. */
  readonly vertexPrevious: boolean;
  /** `deform_vertex` (or a vertex-side helper in the module) reads `frameTime`. */
  readonly vertexUsesFrameTime: boolean;
}

type SurfaceContractError =
  | MaterialErrorFor<'material-surface-abi-mismatch'>
  | MaterialErrorFor<'material-surface-forbidden-interface'>;

function abiMismatch(request: SurfaceContractRequest, actual: string) {
  return err<MaterialErrorFor<'material-surface-abi-mismatch'>>(
    createMaterialError('material-surface-abi-mismatch', {
      code: 'material-surface-abi-mismatch',
      material: request.material,
      pass: request.pass,
      source: request.sourcePath,
      slot: SURFACE_SLOT,
      expected:
        request.model === 'single-layer-water'
          ? SINGLE_LAYER_WATER_SURFACE_ABI
          : request.model === 'single-layer-medium'
            ? SINGLE_LAYER_MEDIUM_SURFACE_ABI
            : SURFACE_ABI,
      actual,
      action: 'repair-surface-export',
    }),
  );
}

function forbiddenInterface(
  request: SurfaceContractRequest,
  interfaceName: Extract<
    MaterialError['detail'],
    { code: 'material-surface-forbidden-interface' }
  >['interface'],
): MaterialErrorFor<'material-surface-forbidden-interface'> {
  return createMaterialError('material-surface-forbidden-interface', {
    code: 'material-surface-forbidden-interface',
    material: request.material,
    pass: request.pass,
    source: request.sourcePath,
    slot: SURFACE_SLOT,
    interface: interfaceName,
    action: 'remove-forbidden-interface',
  });
}

function moduleName(source: string): string {
  return (
    /^[^\S\r\n\u2028\u2029]*#define_import_path[ \t]+([A-Za-z0-9_.:-]+)/m.exec(source)?.[1] ??
    '<anonymous-surface>'
  );
}

export type CommonForbiddenWgslInterface =
  | 'fragment-entry'
  | 'vertex-entry'
  | 'compute-entry'
  | 'resource-binding'
  | 'engine-entry';

const FORBIDDEN_ENGINE_ENTRIES = new Set(['vs_main', 'fs_main', 'vertex_main', 'fragment_main']);

function forbiddenTokenInterface(source: string): CommonForbiddenWgslInterface | undefined {
  const tokens = tokenizeWgsl(source);
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === undefined) continue;
    if (token.text === '@') {
      switch (tokens[index + 1]?.text) {
        case 'fragment':
          return 'fragment-entry';
        case 'vertex':
          return 'vertex-entry';
        case 'compute':
          return 'compute-entry';
        case 'group':
        case 'binding':
          return 'resource-binding';
      }
      continue;
    }
    if (
      token.text === 'fn' &&
      FORBIDDEN_ENGINE_ENTRIES.has(tokens[index + 1]?.text ?? '') &&
      tokens[index + 2]?.text === '('
    ) {
      return 'engine-entry';
    }
  }
  return undefined;
}

/** Detect forbidden stage entry points, resource bindings, or engine entries in authored WGSL. */
function findForbiddenWgslInterface(source: string): CommonForbiddenWgslInterface | undefined {
  return forbiddenTokenInterface(source);
}

export function validateForbiddenInterfaces(
  request: SurfaceContractRequest,
  source: string,
): Result<true, SurfaceContractError> {
  const forbidden = findForbiddenWgslInterface(source);
  if (forbidden !== undefined) return err(forbiddenInterface(request, forbidden));
  return ok(true);
}

/**
 * Validate a module imported by a Surface implementation.
 *
 * A helper cannot be required to export `evaluate_surface`, but it is still
 * part of the authored Surface's executable closure. Stage entry points and
 * resource declarations in that closure would give the helper a second
 * rendering owner, so they fail before naga composition as well.
 */
export function validateSurfaceDependency(
  request: SurfaceContractRequest,
): Result<true, SurfaceContractError> {
  return validateForbiddenInterfaces(request, request.source);
}

function stripNamedFunctionBodies(source: string, names: readonly string[]): string {
  let out = source;
  for (const name of names) {
    const pattern = new RegExp(`\\bfn\\s+${name}\\s*\\(`, 'gu');
    let match = pattern.exec(out);
    while (match !== null) {
      const start = match.index;
      const openBrace = out.indexOf('{', start + match[0].length);
      if (openBrace < 0) break;
      let depth = 0;
      let end = -1;
      for (let i = openBrace; i < out.length; i++) {
        const ch = out[i];
        if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) {
            end = i + 1;
            break;
          }
        }
      }
      if (end < 0) break;
      out = `${out.slice(0, start)}${out.slice(end)}`;
      pattern.lastIndex = start;
      match = pattern.exec(out);
    }
  }
  return out;
}

/** Validate the narrow author-facing Surface ABI before invoking the compiler. */
export function validateSurfaceSource(
  request: SurfaceContractRequest,
): Result<SurfaceContract, SurfaceContractError> {
  const source = request.source;
  const exportMatches = [...source.matchAll(/\bfn\s+evaluate_surface\s*\(/g)];
  if (exportMatches.length !== 1) {
    return abiMismatch(request, `evaluate_surface declarations: ${exportMatches.length}`);
  }
  const exportPattern =
    request.model === 'single-layer-water'
      ? /fn\s+evaluate_surface\s*\(\s*input\s*:\s*SingleLayerWaterSurfaceInput\s*\)\s*->\s*SingleLayerWaterSurfaceData\s*\{/u
      : request.model === 'single-layer-medium'
        ? /fn\s+evaluate_surface\s*\(\s*input\s*:\s*SingleLayerMediumSurfaceInput\s*\)\s*->\s*SingleLayerMediumSurfaceData\s*\{/u
        : /fn\s+evaluate_surface\s*\(\s*input\s*:\s*SurfaceInput\s*\)\s*->\s*SurfaceData\s*\{/u;
  if (!exportPattern.test(source)) return abiMismatch(request, 'evaluate_surface signature');

  const interfaces = validateForbiddenInterfaces(request, source);
  if (!interfaces.ok) return interfaces;
  // An optional second export: the Surface's last word on the lit color.
  const withoutComments = stripWgslComments(source);
  const finish = /\bfn\s+finish_surface\s*\(/u.test(withoutComments);
  if (finish) {
    if (request.model !== undefined && request.model !== 'standard')
      return abiMismatch(request, `finish_surface on a ${request.model} Surface`);
    if (
      !/fn\s+finish_surface\s*\(\s*input\s*:\s*SurfaceInput\s*,\s*surface\s*:\s*SurfaceData\s*,\s*lighting\s*:\s*SurfaceLighting\s*(?:,\s*)?\)\s*->\s*vec3<f32>\s*\{/u.test(
        withoutComments,
      )
    )
      return abiMismatch(request, 'finish_surface signature');
    // A deferred resolve lights every material with one program; it has no per-material step.
    if (request.pass === 'deferred')
      return abiMismatch(request, 'finish_surface in a deferred pass');
  }
  // An optional third export: the Surface moves its own vertices, in every pass.
  const vertex = /\bfn\s+deform_vertex\s*\(/u.test(withoutComments);
  if (vertex) {
    if (request.model !== undefined && request.model !== 'standard')
      return abiMismatch(request, `deform_vertex on a ${request.model} Surface`);
    if (
      !/fn\s+deform_vertex\s*\(\s*input\s*:\s*SurfaceVertexInput\s*(?:,\s*)?\)\s*->\s*SurfaceVertex\s*\{/u.test(
        withoutComments,
      )
    )
      return abiMismatch(request, 'deform_vertex signature');
  }
  // An optional fourth export: the Surface supplies its previous-sample object-space position for motion vectors.
  const vertexPrevious = /\bfn\s+deform_vertex_previous\s*\(/u.test(withoutComments);
  if (vertexPrevious) {
    if (request.model !== undefined && request.model !== 'standard')
      return abiMismatch(request, `deform_vertex_previous on a ${request.model} Surface`);
    if (!vertex) return abiMismatch(request, 'deform_vertex_previous without deform_vertex');
    if (
      !/fn\s+deform_vertex_previous\s*\(\s*input\s*:\s*SurfaceVertexInput\s*(?:,\s*)?\)\s*->\s*vec3(?:<\s*f32\s*>|f)\s*\{/u.test(
        withoutComments,
      )
    )
      return abiMismatch(request, 'deform_vertex_previous signature');
  }
  const vertexUsesFrameTime =
    vertex &&
    /\bframeTime\b/u.test(
      stripNamedFunctionBodies(withoutComments, ['evaluate_surface', 'finish_surface']),
    );
  return ok({
    module: moduleName(source),
    sourcePath: request.sourcePath,
    exportName: SURFACE_EXPORT,
    finish,
    vertex,
    vertexPrevious,
    vertexUsesFrameTime,
  });
}
