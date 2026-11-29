import { sha256 } from '@forgeax/engine-types';
import {
  BackSide,
  DataTexture,
  DoubleSide,
  Material,
  type MeshBasicMaterial,
  type MeshLambertMaterial,
  type MeshStandardMaterial,
  NormalBlending,
  ObjectSpaceNormalMap,
  type Texture,
} from 'three/src/Three.Core.js';
import { invalidError, unsupportedError } from './compatibility-error';
import {
  glslSampler,
  glslSamplerBindings,
  ROW_PREFIX,
  type ThreeGlslMaterialProgram,
  uniformRowParameters,
} from './glsl-material';
import {
  assembleThreeGlsl,
  GLSL_UNIFORMITY_DIRECTIVE,
  MESH_CLIP_FROM_WORLD,
  MESH_MODEL_MATRIX,
} from './glsl-program';

/**
 * A Standard, Lambert or Basic material with an `onBeforeCompile` hook, as a
 * native Standard Surface. The hook receives r187's own program source and uniforms
 * and edits them as it does under WebGL. The edited program then runs as the
 * Surface of the native Standard material: its vertex stage is the Surface's
 * `deform_vertex`, its fragment stage up to lighting is `evaluate_surface`,
 * and the whole fragment stage, lit with what the engine computed, is
 * `finish_surface`. Lights, shadows, environment and fog stay native.
 */

/** The r187 program object an `onBeforeCompile` hook edits. */
export interface ThreeStockShader {
  name: string;
  uniforms: Record<string, { value: unknown }>;
  vertexShader: string;
  fragmentShader: string;
  defines?: Record<string, unknown>;
}

export type HookedMaterial = MeshStandardMaterial | MeshLambertMaterial | MeshBasicMaterial;

/**
 * Each model's r187 program, what the native draw lights it as, and the facts
 * its fragment stage hands that lighting. A lit model is summed by the engine
 * at `lights_fragment_end`; Basic is never lit and reports its color as emission.
 */
const MODELS = {
  MeshStandardMaterial: {
    library: 'physical',
    lit: true,
    defines: { STANDARD: '' },
    normal: 'objectNormal',
    facts: 'vec4( roughnessFactor, metalnessFactor, 0.0, 0.0 )',
  },
  MeshLambertMaterial: {
    library: 'lambert',
    lit: true,
    defines: {},
    normal: 'objectNormal',
    facts: 'vec4( 1.0, 0.0, 0.0, 0.0 )',
  },
  MeshBasicMaterial: {
    library: 'basic',
    lit: false,
    defines: {},
    // Basic derives no normal unless an environment or skin needs one.
    normal: 'normal',
    facts: 'vec4( 1.0, 0.0, 0.0, 0.0 )',
  },
} as const;
type HookedModel = (typeof MODELS)[keyof typeof MODELS];
const model = (material: HookedMaterial): HookedModel =>
  MODELS[material.type as keyof typeof MODELS];

export function hasCompileHook(material: Material): material is HookedMaterial {
  return (
    material.type in MODELS &&
    // r187 reports a Physical material as Standard's subclass; its layers are not covered.
    !('isMeshPhysicalMaterial' in material && material.isMeshPhysicalMaterial === true) &&
    material.onBeforeCompile !== Material.prototype.onBeforeCompile
  );
}

let table: DataTexture | undefined;
function lightlessTable(): DataTexture {
  if (table === undefined) {
    table = new DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    table.needsUpdate = true;
  }
  return table;
}

const hooked = new WeakMap<Material, ThreeStockShader>();

/** The program a material's hook last produced, once it has run. */
export function hookedShader(material: Material): ThreeStockShader | undefined {
  return hooked.get(material);
}

const VERTEX_FUNCTION = 'three_vertex';
const FRAGMENT_FUNCTION = 'three_fragment';
/** What the engine lit the surface with, as inputs of the fragment stage. */
const LIGHTING = [
  'three_directDiffuse',
  'three_directSpecular',
  'three_indirectDiffuse',
  'three_indirectSpecular',
] as const;
/** r187 counts the lights of a program; native lighting leaves it none. */
const NO_LIGHTS = Object.fromEntries(
  [
    'NUM_DIR_LIGHTS',
    'NUM_SPOT_LIGHTS',
    'NUM_RECT_AREA_LIGHTS',
    'NUM_POINT_LIGHTS',
    'NUM_HEMI_LIGHTS',
    'NUM_DIR_LIGHT_SHADOWS',
    'NUM_SPOT_LIGHT_COORDS',
    'NUM_SPOT_LIGHT_SHADOWS',
    'NUM_SPOT_LIGHT_MAPS',
    'NUM_SPOT_LIGHT_SHADOWS_WITH_MAPS',
    'NUM_POINT_LIGHT_SHADOWS',
    'NUM_CLIPPING_PLANES',
    'UNION_CLIPPING_PLANES',
  ].map((name) => [name, 0]),
);
const MAPS = [
  ['map', 'USE_MAP', 'MAP_UV'],
  ['normalMap', 'USE_NORMALMAP', 'NORMALMAP_UV'],
  ['bumpMap', 'USE_BUMPMAP', 'BUMPMAP_UV'],
  ['roughnessMap', 'USE_ROUGHNESSMAP', 'ROUGHNESSMAP_UV'],
  ['metalnessMap', 'USE_METALNESSMAP', 'METALNESSMAP_UV'],
  ['emissiveMap', 'USE_EMISSIVEMAP', 'EMISSIVEMAP_UV'],
  ['aoMap', 'USE_AOMAP', 'AOMAP_UV'],
  ['alphaMap', 'USE_ALPHAMAP', 'ALPHAMAP_UV'],
  ['specularMap', 'USE_SPECULARMAP', 'SPECULARMAP_UV'],
] as const;

/** A map field of the material, or null where its model has none. */
const mapOf = (material: HookedMaterial, field: string): Texture | null =>
  (material as unknown as Record<string, Texture | null | undefined>)[field] ?? null;

/** The defines r187 `WebGLProgram` derives from a material's own state. */
export function stockDefines(material: HookedMaterial): Record<string, unknown> {
  const defines: Record<string, unknown> = { ...model(material).defines, ...NO_LIGHTS };
  for (const [field, use, uv] of MAPS) {
    const texture = mapOf(material, field);
    if (texture === null) continue;
    if (texture.channel > 3) throw unsupportedError(`${material.type}.${field} uv channel`);
    defines[use] = '';
    defines[uv] = texture.channel === 0 ? 'uv' : `uv${texture.channel}`;
  }
  if (mapOf(material, 'normalMap') !== null)
    defines[
      (material as MeshStandardMaterial).normalMapType === ObjectSpaceNormalMap
        ? 'USE_NORMALMAP_OBJECTSPACE'
        : 'USE_NORMALMAP_TANGENTSPACE'
    ] = '';
  for (const unsupported of ['lightMap', 'displacementMap', 'envMap'] as const)
    if (mapOf(material, unsupported) !== null)
      throw unsupportedError(`${material.type}.${unsupported} with onBeforeCompile`);
  if (material.vertexColors || material.alphaHash || material.wireframe)
    throw unsupportedError(
      `${material.type} vertexColors, alphaHash or wireframe with onBeforeCompile`,
    );
  if (material.alphaTest > 0) defines.USE_ALPHATEST = '';
  if ('flatShading' in material && material.flatShading) defines.FLAT_SHADED = '';
  if (material.side === DoubleSide) defines.DOUBLE_SIDED = '';
  if (material.side === BackSide) defines.FLIP_SIDED = '';
  if (!material.transparent && material.blending === NormalBlending) defines.OPAQUE = '';
  if (material.premultipliedAlpha) defines.PREMULTIPLIED_ALPHA = '';
  return { ...defines, ...material.defines };
}

/** The sampler uniforms of a hooked program: every uniform holding a texture, by name. */
export function stockSamplers(shader: ThreeStockShader): [string, Texture][] {
  const samplers: [string, Texture][] = [];
  for (const name of Object.keys(shader.uniforms).sort()) {
    const value: unknown = shader.uniforms[name]?.value;
    if (value !== null && typeof value === 'object' && 'isTexture' in value)
      samplers.push([name, value as Texture]);
  }
  return samplers;
}

/** Run the material's hook on r187's standard program, and give its uniforms their current values. */
export async function compileHookedShader(
  material: HookedMaterial,
): Promise<{ readonly shader: ThreeStockShader; readonly refresh: () => void }> {
  const [{ ShaderLib }, { cloneUniforms }, { WebGLMaterials }] = await Promise.all([
    import('three/src/renderers/shaders/ShaderLib.js'),
    import('three/src/renderers/shaders/UniformsUtils.js'),
    // @ts-expect-error r187 ships no type declaration for this internal module.
    import('three/src/renderers/webgl/WebGLMaterials.js') as Promise<{
      WebGLMaterials: (
        renderer: object,
        properties: { get(material: Material): object },
      ) => {
        refreshMaterialUniforms(
          uniforms: ThreeStockShader['uniforms'],
          material: Material,
          pixelRatio: number,
          height: number,
          transmissionRenderTarget: null,
        ): void;
      };
    }>,
  ]);
  const library = ShaderLib[model(material).library];
  const shader: ThreeStockShader = {
    name: material.type,
    uniforms: cloneUniforms(library.uniforms) as ThreeStockShader['uniforms'],
    vertexShader: library.vertexShader,
    fragmentShader: library.fragmentShader,
  };
  // r187 reads this lookup table only while it sums its own lights and
  // environment, of which this program is given none; the sampler still
  // needs an image.
  shader.uniforms.dfgLUT = { value: lightlessTable() };
  // The hook's renderer argument is r187's WebGLRenderer; no hook state lives on it here.
  material.onBeforeCompile(shader as never, {} as never);
  // r187's own code writes its material uniforms; it reads no renderer state for this material.
  const materials = WebGLMaterials({}, { get: () => ({}) });
  const refresh = () => materials.refreshMaterialUniforms(shader.uniforms, material, 1, 1, null);
  refresh();
  hooked.set(material, shader);
  return { shader, refresh };
}

export function hookedProgramKey(material: HookedMaterial, shader: ThreeStockShader): string {
  return sha256(
    JSON.stringify([
      'hooked-standard/1',
      shader.vertexShader,
      shader.fragmentShader,
      stockDefines(material),
      stockSamplers(shader).map(glslSampler),
    ]),
  );
}

/** naga keeps a GLSL name as a WGSL member name, except that one ending in a digit gains `_`. */
const member = (name: string) => (/\d$/.test(name) ? `${name}_` : name);

/** Translate a hooked material's program into a Standard Surface module. */
export async function translateHookedStandard(
  material: HookedMaterial,
  shader: ThreeStockShader,
  key: string,
): Promise<ThreeGlslMaterialProgram> {
  const label = `${material.type} ${material.name || material.uuid} onBeforeCompile`;
  const { library, lit, normal, facts } = model(material);
  const lighting = lit ? LIGHTING : [];
  const samplers = stockSamplers(shader).map(glslSampler);
  const bindings = glslSamplerBindings(samplers);
  const deforms =
    shader.vertexShader !==
    (await import('three/src/renderers/shaders/ShaderLib.js')).ShaderLib[library].vertexShader;
  const source = await assembleThreeGlsl({
    vertexShader: shader.vertexShader,
    fragmentShader: shader.fragmentShader,
    defines: { ...stockDefines(material), ...shader.defines },
    name: material.name,
    mesh: true,
    stock: {
      type: material.type,
      chunks: {
        // The object-space vertex r187 projects is what the native draw takes.
        project_vertex: (chunk) =>
          `${chunk}\nthree_out_position = transformed;\nthree_out_normal = ${normal};\n`,
        ...(lit
          ? {
              // r187 has summed no light here: the program was given none. The
              // engine's lighting takes its place, ahead of anything the hook
              // appended to this chunk.
              lights_fragment_end: (chunk: string) => `${chunk}
reflectedLight.directDiffuse += three_directDiffuse;
reflectedLight.directSpecular += three_directSpecular;
reflectedLight.indirectDiffuse += three_indirectDiffuse;
reflectedLight.indirectSpecular += three_indirectSpecular;
three_out_diffuse = diffuseColor;
three_out_material = ${facts};
three_out_normal = vec4( inverseTransformDirection( normal, viewMatrix ), 0.0 );
three_out_emissive = vec4( totalEmissiveRadiance, 0.0 );
`,
            }
          : {
              // An unlit program's color is its emission.
              opaque_fragment: (chunk: string) => `${chunk}
three_out_diffuse = diffuseColor;
three_out_material = ${facts};
three_out_normal = vec4( 0.0, 0.0, 1.0, 0.0 );
three_out_emissive = vec4( outgoingLight, 0.0 );
`,
            }),
      },
      vertexInterface: 'out vec3 three_out_position;\nout vec3 three_out_normal;',
      fragmentInterface: `${lighting.map((name) => `in vec3 ${name};`).join('\n')}
layout(location = 1) out highp vec4 three_out_diffuse;
layout(location = 2) out highp vec4 three_out_material;
layout(location = 3) out highp vec4 three_out_normal;
layout(location = 4) out highp vec4 three_out_emissive;`,
    },
  });
  const { translateGlslProgram } = await import('@forgeax/engine-shader-compiler/program');
  const attributes = { position: 0, normal: 1, uv: 2, uv1: 6, uv2: 7, uv3: 8 };
  const hostInputs = [MESH_MODEL_MATRIX, MESH_CLIP_FROM_WORLD, ...lighting];
  const translated = await translateGlslProgram(source.vertex, source.fragment, {
    // The Surface owns no binding: the engine declares the parameter block and
    // every texture under the names this program reads them by.
    external: [
      'Material',
      'material',
      ...samplers.flatMap(({ name }) => [name, `${name}_sampler`]),
    ],
    webgl: {
      group: 1,
      uniformBinding: 0,
      ...bindings.options,
      inputLocations: {
        ...attributes,
        ...Object.fromEntries(hostInputs.map((name, index) => [name, 16 + index])),
      },
      vertexFunction: VERTEX_FUNCTION,
      fragmentFunction: FRAGMENT_FUNCTION,
      uniformRows: { variable: 'material', type: 'Material', prefix: ROW_PREFIX },
    },
  });
  if (!translated.ok) throw invalidError(`${label}: ${translated.error.message}`);
  const { wgsl, vertexArguments, fragmentArguments, vertexInterface, reflection, uniforms } =
    translated.value;
  const globals = reflection.boundGlobals.filter((global) => global.group === 1);
  const unbound = globals.find(
    (global) => global.resourceKind === 'texture' && global.binding > samplers.length * 2,
  );
  if (unbound !== undefined)
    throw invalidError(`${label}: sampler uniform ${unbound.name} holds no texture`);
  const { parameters, words, byteSize } = uniformRowParameters(globals, label);
  for (const name of [
    `fn ${VERTEX_FUNCTION}(`,
    `fn ${FRAGMENT_FUNCTION}(`,
    `struct ${VERTEX_FUNCTION}Output {`,
    `struct ${FRAGMENT_FUNCTION}Output {`,
  ])
    if (!wgsl.includes(name)) throw unsupportedError(`${label}: a reserved three_ name is in use`);
  const field = (name: string) => {
    if (!new RegExp(`\\b${member(name)}\\s*:`).test(wgsl))
      throw unsupportedError(`${label}: the varying or output ${name}`);
    return member(name);
  };
  // The vertex stage as a function of the authored vertex and its object's matrix.
  const vertexInputs: Readonly<Record<string, string>> = {
    position: 'position',
    normal: 'normal',
    uv: 'uv[0]',
    uv1: 'uv[1]',
    uv2: 'uv[2]',
    uv3: 'uv[3]',
    [MESH_MODEL_MATRIX]: 'model',
    // The clip position r187 writes is not what the native draw uses.
    [MESH_CLIP_FROM_WORLD]:
      'mat4x4<f32>(vec4<f32>(1.0, 0.0, 0.0, 0.0), vec4<f32>(0.0, 1.0, 0.0, 0.0), vec4<f32>(0.0, 0.0, 1.0, 0.0), vec4<f32>(0.0, 0.0, 0.0, 1.0))',
  };
  const vertexCall = vertexArguments.map(({ name }) => {
    const input = vertexInputs[name];
    if (input === undefined) throw unsupportedError(`${label}: the vertex input ${name}`);
    return input;
  });
  const varyings = new Set(
    vertexInterface.filter((variable) => !variable.input).map((variable) => variable.name),
  );
  const fragmentCall = fragmentArguments.map(({ name }) => {
    const light = LIGHTING.indexOf(name as (typeof LIGHTING)[number]);
    if (light >= 0) return `lighting[${light}]`;
    if (name === 'gl_FrontFacing') return 'input.frontFacing';
    if (varyings.has(name)) return `varyings.${field(name)}`;
    throw unsupportedError(`${label}: the fragment input ${name}`);
  });
  const module = `three_glsl::s${key.slice(0, 24)}`;
  const textures = samplers.flatMap(({ name }) => [name, `${name}_sampler`]);
  return {
    key,
    module,
    surface: true,
    deforms,
    source: `${GLSL_UNIFORMITY_DIRECTIVE}#define_import_path ${module}
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData, SurfaceLighting, SurfaceVertexInput, SurfaceVertex, surfaceVertex, surfaceEmissionOnly}
#import forgeax_material::parameters::{${['material', ...textures].join(', ')}}

${wgsl}
fn three_vertex_at(position : vec3<f32>, normal : vec3<f32>, uv : array<vec2<f32>, 4>, model : mat4x4<f32>) -> ${VERTEX_FUNCTION}Output {
  return ${VERTEX_FUNCTION}(${vertexCall.join(', ')});
}
${
  deforms
    ? `
// r187 moves the vertex in object space; the authored vertex rides three UV
// sets so the fragment stage can replay the varyings from it.
fn deform_vertex(input : SurfaceVertexInput) -> SurfaceVertex {
  let identity = mat4x4<f32>(vec4<f32>(1.0, 0.0, 0.0, 0.0), vec4<f32>(0.0, 1.0, 0.0, 0.0), vec4<f32>(0.0, 0.0, 1.0, 0.0), vec4<f32>(0.0, 0.0, 0.0, 1.0));
  let moved = three_vertex_at(input.positionOS, input.normalOS,
    array<vec2<f32>, 4>(input.uv0, input.uv1, input.uv2, input.uv3), identity);
  var vertex = surfaceVertex(input);
  vertex.positionOS = moved.${field('three_out_position')};
  vertex.normalOS = moved.${field('three_out_normal')};
  vertex.uv5 = input.positionOS.xy;
  vertex.uv6 = vec2<f32>(input.positionOS.z, input.normalOS.x);
  vertex.uv7 = input.normalOS.yz;
  return vertex;
}
`
    : ''
}
// The whole r187 fragment stage, lit with \`lighting\`. Its varyings are those
// the vertex stage writes for this fragment's interpolated authored vertex.
fn three_shade(input : SurfaceInput, lighting : array<vec3<f32>, 4>) -> ${FRAGMENT_FUNCTION}Output {
${
  deforms
    ? `  let position = vec3<f32>(input.uv5, input.uv6.x);
  let normal = normalize(vec3<f32>(input.uv6.y, input.uv7));`
    : `  let position = input.positionOS;
  let normal = normalize(transpose(input.objectToWorld) * input.vertexNormalWS);`
}
  let translation = input.positionWS - input.objectToWorld * input.positionOS;
  let model = mat4x4<f32>(vec4<f32>(input.objectToWorld[0], 0.0), vec4<f32>(input.objectToWorld[1], 0.0),
    vec4<f32>(input.objectToWorld[2], 0.0), vec4<f32>(translation, 1.0));
  let varyings = three_vertex_at(position, normal,
    array<vec2<f32>, 4>(input.uv0, input.uv1, input.uv2, input.uv3), model);
  return ${FRAGMENT_FUNCTION}(${fragmentCall.join(', ')});
}

fn evaluate_surface(input : SurfaceInput) -> SurfaceData {
  let unlit = three_shade(input, array<vec3<f32>, 4>());
${
  lit
    ? `  let facts = unlit.${field('three_out_material')};
  return SurfaceData(unlit.${field('three_out_diffuse')}.rgb, normalize(unlit.${field('three_out_normal')}.xyz),
    facts.y, facts.x, unlit.${field('three_out_emissive')}.rgb, 1.0, unlit.${field('three_out_diffuse')}.a, 0.0, 0.0);`
    : `  return surfaceEmissionOnly(input, unlit.${field('three_out_emissive')}.rgb, unlit.${field('three_out_diffuse')}.a);`
}
}

fn finish_surface(input : SurfaceInput, surface : SurfaceData, lighting : SurfaceLighting) -> vec3<f32> {
  return three_shade(input, array<vec3<f32>, 4>(lighting.directDiffuse, lighting.directSpecular,
    lighting.indirectDiffuse, lighting.indirectSpecular)).${field('pc_fragColor')}.rgb;
}
`,
    parameters: [...parameters, ...bindings.parameters],
    samplers,
    members: uniforms,
    byteSize,
    words,
  };
}
