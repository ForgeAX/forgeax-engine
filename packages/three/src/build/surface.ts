import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateCookedMaterialRecord } from '@forgeax/engine-pack';
import {
  createMaterialPackCooker,
  getShaderCompilerFingerprint,
} from '@forgeax/engine-shader-compiler';
import {
  type MaterialAsset,
  sha256,
  standardMaterialParameters,
  standardSurfaceParameters,
  withClipping,
} from '@forgeax/engine-types';
import type { Material } from 'three/src/Three.Core.js';
import { materialTextures, projectMaterial, type SupportedMaterial } from '../material';
import {
  bindThreeSurface,
  clearSurfaceProgramSelection,
  type NormalizedSurface,
  normalizeThreeSurface,
  SURFACE_ROOTS,
  type SurfaceExpression,
  surfaceDependencies,
  ThreeSurfaceError,
  type ThreeSurfaceRecipe,
} from '../node-surface';
import { packMaterialPrograms } from './program-publication';
import { materialXPerlinWgsl } from './surface-noise';

const wgslType = (type: SurfaceExpression['type']) =>
  type === 'float' ? 'f32' : type === 'bool' ? 'bool' : `${type}<f32>`;
const width = (type: SurfaceExpression['type']) =>
  type.startsWith('vec') ? Number(type.slice(3)) : 1;
const float = (value: number) =>
  Object.is(value, -0) ? '-0.0' : Number.isInteger(value) ? `${value}.0` : String(value);

function lowerConstruct(
  expression: SurfaceExpression,
  graph: NormalizedSurface,
  arg: (index: number, promote?: boolean) => string,
): string {
  const { args, type } = expression;
  const from = graph.expressions[args[0] ?? -1]?.type ?? 'float';
  if (args.length === 1 && width(from) > width(type))
    return width(type) === 1
      ? `${arg(0, false)}.x`
      : `${arg(0, false)}.${'xyzw'.slice(0, width(type))}`;
  if (args.length === 1 && width(from) > 1 && width(from) < width(type))
    return `${wgslType(type)}(${arg(0, false)}, ${Array.from({ length: width(type) - width(from) }, (_, k) => (width(from) + k === 3 ? '1.0' : '0.0')).join(', ')})`;
  else return `${wgslType(type)}(${args.map((_, i) => arg(i, false)).join(', ')})`;
}

/** surfaceUv for the vertex stage: the texture's UV set and transform, from the authored vertex. */
const VERTEX_SURFACE_UV = `fn vertexSurfaceUv(input: SurfaceVertexInput, transform: vec4<f32>, metadata: vec4<f32>, rotation: vec4<f32>) -> vec2<f32> {
  var source = input.uv0;
  if (metadata.x >= 1.0) { source = input.uv1; }
  if (metadata.x >= 2.0) { source = input.uv2; }
  if (metadata.x >= 3.0) { source = input.uv3; }
  if (metadata.x >= 4.0) { source = input.uv4; }
  if (metadata.x >= 5.0) { source = input.uv5; }
  if (metadata.x >= 6.0) { source = input.uv6; }
  if (metadata.x >= 7.0) { source = input.uv7; }
  return materialUvLinear(source, transform, rotation) + transform.xy;
}
`;

function lowerTextureSample(
  expression: SurfaceExpression,
  arg: (index: number, promote?: boolean) => string,
  vertex: boolean,
): string {
  const name = String(expression.data);
  const uv =
    expression.args.length === 0
      ? `${vertex ? 'vertexSurfaceUv' : 'surfaceUv'}(input, material.${name}CoordinatesTransform, material.${name}CoordinatesMetadata, material.${name}CoordinatesRotation)`
      : arg(0, false);
  // A vertex stage has no derivatives: r187 reads level 0 there.
  return vertex
    ? `textureSampleLevel(${name}, ${name}_sampler, (${uv}) * material.${name}CoordinatesMetadata.zw, 0.0)`
    : `sampleSurfaceTexture(${name}, ${name}_sampler, (${uv}) * material.${name}CoordinatesMetadata.zw, surfaceTextureFootprint(input, material.${name}CoordinatesTransform, material.${name}CoordinatesMetadata), input.materialTextureMipBias)`;
}

function lowerOperatorExpression(
  expression: SurfaceExpression,
  operandType: string,
  arg: (index: number, promote?: boolean) => string,
): string {
  const { op, args } = expression;
  if (['+', '-', '*', '/', '<', '<=', '>', '>=', '==', '!='].includes(op))
    return `${arg(0)} ${op} ${arg(1)}`;
  if (op === 'negate') return `-${arg(0)}`;
  if (op === 'oneMinus') return `${operandType}(1.0) - ${arg(0)}`;
  if (op === 'saturate') return `clamp(${arg(0)}, ${operandType}(0.0), ${operandType}(1.0))`;
  if (op === 'mod') return `${arg(0)} - ${arg(1)} * floor(${arg(0)} / ${arg(1)})`;
  return `${op}(${args.map((_, i) => arg(i)).join(', ')})`;
}

function lowerExpressionRhs(
  expression: SurfaceExpression,
  graph: NormalizedSurface,
  operandType: string,
  arg: (index: number, promote?: boolean) => string,
  vertex: boolean,
): string {
  const { op, type, args, data } = expression;
  if (op === 'const')
    return type === 'bool'
      ? String(data)
      : `${wgslType(type)}(${(data as readonly number[]).map(float).join(', ')})`;
  if (op === 'input') return `material.${data}`;
  if (op === 'uv') return `input.uv${data}`;
  if (op === 'position') return 'input.positionOS';
  if (op === 'normal') return 'input.normalOS';
  if (op === 'surface-input') return `input.${data}`;
  if (op === 'normal-map') {
    const color = `(${arg(0, false)}.rgb * 2.0 - vec3<f32>(1.0))`;
    const scale = args.length === 2 ? arg(1, false) : 'vec2<f32>(1.0)';
    return `applyTBN(input.vertexNormalWS, input.tangentWS, vec3<f32>(${color}.xy * ${scale}, ${color}.z)) * select(-1.0, 1.0, input.frontFacing)`;
  }
  if (op === 'mx-noise')
    return `threeSurfacePerlin${data === 'vec2' ? '2' : '3'}(${arg(0, false)})`;
  if (op === 'texture') return lowerTextureSample(expression, arg, vertex);
  if (op === 'split') return `${arg(0, false)}.${data}`;
  if (op === 'construct') return lowerConstruct(expression, graph, arg);
  if (op === 'select') return `select(${arg(2, false)}, ${arg(1, false)}, ${arg(0, false)})`;
  return lowerOperatorExpression(expression, operandType, arg);
}

function lowerSurfaceExpression(
  expression: SurfaceExpression & { readonly index: number },
  graph: NormalizedSurface,
  vertex = false,
): string {
  const { type, args, index } = expression;
  const operandWidth = Math.max(
    width(type),
    ...args.map((i) => width(graph.expressions[i]?.type ?? 'float')),
  );
  const operandType = operandWidth === 1 ? 'f32' : `vec${operandWidth}<f32>`;
  const arg = (i: number, promote = true) => {
    const id = args[i];
    const inputType = graph.expressions[id ?? -1]?.type ?? 'float';
    if (!promote || width(inputType) === operandWidth) return `n${id}`;
    if (width(inputType) === 1) return `${operandType}(n${id})`;
    return `${operandType}(n${id}, ${Array.from({ length: operandWidth - width(inputType) }, (_, k) => (width(inputType) + k === 3 ? '1.0' : '0.0')).join(', ')})`;
  };
  const value = lowerExpressionRhs(expression, graph, operandType, arg, vertex);
  return `  let n${index}: ${wgslType(type)} = ${value};`;
}

function emitSurfaceRootAssignments(graph: NormalizedSurface, lines: string[]): void {
  const root = (name: keyof NormalizedSurface['roots']) => graph.roots[name];
  const color = root('colorNode');
  const opacity = root('opacityNode');
  const colorAlpha =
    color !== undefined && graph.expressions[color]?.type === 'vec4' ? `n${color}.a` : '1.0';
  if (color !== undefined)
    lines.push(
      `  surface.baseColor = n${color}${graph.expressions[color]?.type === 'vec4' ? '.rgb' : ''}${graph.explicitVertexColor === false ? '' : ' * input.vertexColor.rgb'};`,
    );
  if (color !== undefined || opacity !== undefined) {
    // Replaced maps are absent. Preserve ordinary color-map alpha and ordinary alphaMap
    // by evaluating a neutral opacity/color when that root is replaced.
    lines.push(
      `  surface.opacity = surface.opacity * ${colorAlpha}${opacity === undefined ? '' : ` * n${opacity}`};`,
    );
  }
  const assignments = {
    roughnessNode: 'roughness',
    metalnessNode: 'metallic',
    emissiveNode: 'emissive',
    alphaTestNode: 'alphaClipThreshold',
    aoNode: 'occlusion',
    normalNode: 'normalWS',
  } as const;
  for (const [name, target] of Object.entries(assignments)) {
    const id = root(name as keyof typeof assignments);
    if (id !== undefined) lines.push(`  surface.${target} = n${id};`);
  }
  if (graph.model === 'unlit')
    lines.push(
      '  let clipThreshold = surface.alphaClipThreshold;',
      '  surface = surfaceEmissionOnly(input, surface.baseColor, surface.opacity);',
      '  surface.alphaClipThreshold = clipThreshold;',
    );
  if (root('alphaTestNode') !== undefined)
    // Engine's generic positive-threshold gate treats zero as disabled. An
    // authored r187 alphaTestNode remains enabled at zero or negative values.
    // Recipes only publish raster programs, and native alphaCutoff selects MASK.
    lines.push(
      '#if ALPHA_MASK == true',
      '  if (surface.alphaClipThreshold <= 0.0 && surface.opacity <= surface.alphaClipThreshold) { discard; }',
      '#endif',
    );
  lines.push('  return surface;');
}

function evaluatedExpressions(
  graph: NormalizedSurface,
  roots: readonly (number | undefined)[],
): (SurfaceExpression & { readonly index: number })[] {
  return [
    ...new Map(
      roots
        .flatMap((root) => (root === undefined ? [] : surfaceDependencies(graph.expressions, root)))
        .sort((a, b) => a.index - b.index)
        .map((expression) => [expression.index, expression]),
    ).values(),
  ];
}

/** Lower the already-admitted DAG; there is no second node support table. */
export function lowerThreeSurface(graph: NormalizedSurface, module: string): string {
  const position = graph.roots.positionNode;
  const lines = evaluatedExpressions(
    graph,
    SURFACE_ROOTS.filter((name) => name !== 'positionNode').map((name) => graph.roots[name]),
  ).map((expression) => lowerSurfaceExpression(expression, graph));
  emitSurfaceRootAssignments(graph, lines);
  const textures = graph.textures.map(({ name }) => `${name}, ${name}_sampler`);
  const hasTextures = graph.textures.length > 0;
  // r187 replaces the local position; the normal stays the authored one.
  const deform =
    position === undefined
      ? ''
      : `${hasTextures ? VERTEX_SURFACE_UV : ''}fn deform_vertex(input: SurfaceVertexInput) -> SurfaceVertex {\n  var vertex = surfaceVertex(input);\n${evaluatedExpressions(
          graph,
          [position],
        )
          .map((expression) => lowerSurfaceExpression(expression, graph, true))
          .join('\n')}\n  vertex.positionOS = n${position};\n  return vertex;\n}\n`;
  const normalImport =
    graph.roots.normalNode === undefined ? '' : '#import forgeax_pbr::tbn::{applyTBN}\n';
  const noise = graph.expressions.some(({ op }) => op === 'mx-noise') ? materialXPerlinWgsl : '';
  const base =
    graph.explicitVertexColor === false
      ? '  var stockInput = input;\n  stockInput.vertexColor = vec4<f32>(1.0);\n  var surface = evaluate_standard_surface(stockInput, material);'
      : '  var surface = evaluate_standard_surface(input, material);';
  return `#define_import_path ${module}\n#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData, surfaceEmissionOnly${position === undefined ? '' : ', SurfaceVertexInput, SurfaceVertex, surfaceVertex'}}\n#import forgeax_material::parameters::{material${textures.length ? `, ${textures.join(', ')}` : ''}}\n#import forgeax_material::default_standard_surface::{evaluate_standard_surface${hasTextures ? ', surfaceUv' : ''}}\n${normalImport}${hasTextures ? '#import forgeax_material::surface_sampling::{sampleSurfaceTexture, surfaceTextureFootprint}\n' : ''}${position !== undefined && hasTextures ? '#import forgeax_material::texture_coordinates::{materialUvLinear}\n' : ''}${noise}${deform}fn evaluate_surface(input: SurfaceInput) -> SurfaceData {\n${base}\n${lines.join('\n')}\n}\n`;
}

/** Build-only producer. Pass an explicitly constructed, host-neutral r187 graph. */
export async function cookThreeSurface(
  material: Material,
  { planarReflection = false }: { readonly planarReflection?: boolean } = {},
): Promise<{ readonly recipe: ThreeSurfaceRecipe; readonly publication: string }> {
  const graph = normalizeThreeSurface(material).unwrap();
  if (planarReflection && graph.model !== 'standard')
    throw new ThreeSurfaceError(
      material,
      'planarReflection',
      'unsupported-node',
      'Planar reflection requires a Standard surface.',
    );
  if (material.alphaHash || material.alphaToCoverage)
    throw new ThreeSurfaceError(
      material,
      'alphaHash/alphaToCoverage',
      'unsupported-node',
      'expression coverage requires separate derivative/hash acceptance',
    );
  const fingerprint = (await getShaderCompilerFingerprint()).unwrap();
  let programGuid = `forgeax-three-surface-${'0'.repeat(64)}`;
  let recipe: ThreeSurfaceRecipe = {
    version: 'three-r187-surface/1',
    graphKey: graph.graphKey,
    programGuid,
  };
  bindThreeSurface(material, recipe).unwrap();
  const textures = Object.fromEntries(
    materialTextures(material as SupportedMaterial).map(([name]) => [
      name,
      { texture: 'forgeax-three-surface-build-placeholder' },
    ]),
  );
  let source = projectMaterial(
    material as SupportedMaterial,
    textures,
    undefined,
    planarReflection,
  ).unwrap();
  const module = `forgeax_three::surface_${graph.graphKey}`;
  source = {
    ...source,
    parameters: standardSurfaceParameters([
      ...(source.parameters ??
        standardMaterialParameters(new Set(Object.keys(source.values ?? {})))),
      ...graph.parameters,
    ]),
    passes: source.passes?.map((pass) => ({
      ...pass,
      program: { ...pass.program, moduleSlots: { ...pass.program.moduleSlots, surface: module } },
    })) as MaterialAsset['passes'],
  } as MaterialAsset;
  const root = await mkdtemp(join(tmpdir(), 'forgeax-three-surface-'));
  try {
    const wgsl = lowerThreeSurface(graph, module);
    await writeFile(join(root, 'surface.wgsl'), wgsl);
    const cooker = createMaterialPackCooker([root], { profile: 'webgpu-storage' });
    const ownerIdentity = await cooker.cacheIdentity?.();
    const identity = [graph.graphKey, wgsl, fingerprint, ownerIdentity];
    if (planarReflection) identity.push('planar-reflection');
    programGuid = `forgeax-three-surface-${sha256(JSON.stringify(identity))}`;
    recipe = { ...recipe, programGuid };
    bindThreeSurface(material, recipe).unwrap();
    clearSurfaceProgramSelection(source);
    const cooked = await cooker.cook({
      guid: programGuid,
      source: withClipping(source, { planes: [] }),
    });
    const record = validateCookedMaterialRecord(
      (cooked.payload as { cooked: unknown }).cooked,
    ).unwrap();
    return { recipe, publication: await packMaterialPrograms([record]) };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
