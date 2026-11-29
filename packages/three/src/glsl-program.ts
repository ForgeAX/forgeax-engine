import type { ShaderReflectionMember, ShaderReflectionTypeDescriptor } from '@forgeax/engine-types';
import { invalid } from './errors';

/**
 * The Three side of a GLSL program: the source r187 `WebGLProgram` would hand
 * to a GLSL ES 3.00 compiler, and Three uniform values written at the layout
 * the shader compiler reports. Parsing, binding and layout belong to the
 * compiler's WebGL dialect; nothing here interprets GLSL.
 */

export interface ThreeGlslSource {
  readonly vertexShader: string;
  readonly fragmentShader: string;
  readonly defines?: Readonly<Record<string, unknown>> | undefined;
  /** `RawShaderMaterial`: no built-in uniforms, attributes or color functions. */
  readonly raw?: boolean;
  /** `THREE.GLSL3`: the source already declares its own fragment output. */
  readonly glsl3?: boolean;
  readonly name?: string;
  /**
   * A scene draw: the object's matrices come from the native draw, and the
   * clip position is carried into the native view. A fullscreen pass keeps
   * them as plain uniforms of its own camera.
   */
  readonly mesh?: boolean;
  /**
   * A built-in material's program: its r187 material type, chunks that stand
   * in for entries of ShaderChunk, and declarations added to each stage's
   * interface.
   */
  readonly stock?: {
    readonly type: string;
    readonly chunks: Readonly<Record<string, (chunk: string) => string>>;
    readonly vertexInterface: string;
    readonly fragmentInterface: string;
  };
}

/** Vertex inputs a mesh program receives from the native draw instead of a buffer. */
export const MESH_MODEL_MATRIX = 'modelMatrix';
export const MESH_CLIP_FROM_WORLD = 'three_clipFromWorld';
/** `inverse(projectionMatrix * viewMatrix)` of the matrices a mesh program was given. */
export const MESH_WORLD_FROM_CLIP = 'three_worldFromClip';

// r187 WebGLProgram: the default precision of every type a program may name.
const PRECISION = [
  'float',
  'int',
  'sampler2D',
  'samplerCube',
  'sampler3D',
  'sampler2DArray',
  'sampler2DShadow',
  'samplerCubeShadow',
  'sampler2DArrayShadow',
  'isampler2D',
  'isampler3D',
  'isamplerCube',
  'isampler2DArray',
  'usampler2D',
  'usampler3D',
  'usamplerCube',
  'usampler2DArray',
]
  .map((type) => `precision highp ${type};`)
  .join('\n');

const VERTEX_INTERFACE = `uniform mat4 modelMatrix;
uniform mat4 modelViewMatrix;
uniform mat4 projectionMatrix;
uniform mat4 viewMatrix;
uniform mat3 normalMatrix;
uniform vec3 cameraPosition;
uniform bool isOrthographic;
attribute vec3 position;
attribute vec3 normal;
attribute vec2 uv;
#ifdef USE_UV1
	attribute vec2 uv1;
#endif
#ifdef USE_TANGENT
	attribute vec4 tangent;
#endif
#if defined( USE_COLOR_ALPHA )
	attribute vec4 color;
#elif defined( USE_COLOR )
	attribute vec3 color;
#endif`;

const ATTRIBUTES = VERTEX_INTERFACE.slice(VERTEX_INTERFACE.indexOf('attribute'));

// A scene draw's object matrices are per draw, so they are stage inputs the
// native vertex entry supplies; r187 derives the other two from them the same way.
const MESH_MATRICES = `uniform mat4 viewMatrix;
uniform mat4 ${MESH_WORLD_FROM_CLIP};
in mat4 ${MESH_MODEL_MATRIX};
in mat4 ${MESH_CLIP_FROM_WORLD};
mat4 modelViewMatrix;
mat3 normalMatrix;`;
// r187 prefixVertex: an InstancedMesh's program reads each instance's matrix.
const INSTANCING = `#ifdef USE_INSTANCING
	in mat4 instanceMatrix;
#endif`;
const MESH_VERTEX_INTERFACE = `uniform mat4 projectionMatrix;
uniform vec3 cameraPosition;
uniform bool isOrthographic;
${MESH_MATRICES}
${INSTANCING}
${ATTRIBUTES}
#define main three_main`;
/**
 * The per-draw matrices a `RawShaderMaterial` declares as uniforms of its own:
 * the compiler reads each from the declaration above instead of the block.
 */
export const MESH_HOST_UNIFORMS = [MESH_MODEL_MATRIX, 'modelViewMatrix', 'normalMatrix'];

// The program wrote its clip position with the matrices it was given. Returning
// through world space lands it in the native view whatever clip convention
// those matrices use.
const MESH_VERTEX_MAIN = `#undef main
void main() {
	modelViewMatrix = viewMatrix * ${MESH_MODEL_MATRIX};
	normalMatrix = transpose( inverse( mat3( modelViewMatrix ) ) );
	three_main();
	gl_Position = ${MESH_CLIP_FROM_WORLD} * ( ${MESH_WORLD_FROM_CLIP} * gl_Position );
}`;

const FRAGMENT_COMPATIBILITY = `#define gl_FragDepthEXT gl_FragDepth
#define texture2D texture
#define textureCube texture
#define texture2DProj textureProj
#define texture2DLodEXT textureLod
#define texture2DProjLodEXT textureProjLod
#define textureCubeLodEXT textureLod
#define texture2DGradEXT textureGrad
#define texture2DProjGradEXT textureProjGrad
#define textureCubeGradEXT textureGrad`;

// r187 getTexelEncodingFunction and getLuminanceFunction. The renderer encodes
// the display image itself, so a program's output color stays linear.
const FRAGMENT_COLOR = `vec4 linearToOutputTexel( vec4 value ) { return value; }
float luminance( const in vec3 rgb ) { const vec3 weights = vec3( 0.2126, 0.7152, 0.0722 ); return dot( weights, rgb ); }`;

const INCLUDE = /^[ \t]*#include +<([\w\d./]+)>/gm;
const UNROLL =
  /#pragma unroll_loop_start\s+for\s*\(\s*int\s+i\s*=\s*(\d+)\s*;\s*i\s*<\s*(\d+)\s*;\s*i\s*\+\+\s*\)\s*{([\s\S]+?)}\s+#pragma unroll_loop_end/g;

type Chunks = Readonly<Record<string, string | undefined>>;

/** r187 resolveIncludes: `#include <chunk>` names a ShaderChunk entry, recursively. */
function resolveIncludes(source: string, chunks: Chunks): string {
  return source.replace(INCLUDE, (_match, name: string) => {
    const chunk = chunks[name];
    if (chunk === undefined) return invalid(`GLSL #include <${name}>`).unwrap();
    return resolveIncludes(chunk, chunks);
  });
}

/** r187 unrollLoops: a marked loop is expanded once per iteration. */
function unrollLoops(source: string): string {
  return source.replace(UNROLL, (_match, start: string, end: string, body: string) => {
    let unrolled = '';
    for (let index = Number(start); index < Number(end); index++)
      unrolled += body
        .replace(/\[\s*i\s*\]/g, `[ ${index} ]`)
        .replace(/UNROLLED_LOOP_INDEX/g, String(index));
    return unrolled;
  });
}

/**
 * Assemble both stages as r187 `WebGLProgram` does for a `ShaderMaterial`:
 * its GLSL ES 3.00 compatibility macros, default precisions, the material's
 * defines, the built-in interface, then the source with its includes resolved
 * and marked loops unrolled.
 */
export async function assembleThreeGlsl(
  source: ThreeGlslSource,
): Promise<{ readonly vertex: string; readonly fragment: string }> {
  // The chunk library is large and only GLSL programs read it.
  const { ShaderChunk } = await import('three/src/renderers/shaders/ShaderChunk.js');
  const chunks: Chunks =
    source.stock === undefined
      ? ShaderChunk
      : {
          ...ShaderChunk,
          ...Object.fromEntries(
            Object.entries(source.stock.chunks).map(([name, extend]) => [
              name,
              extend((ShaderChunk as Chunks)[name] ?? ''),
            ]),
          ),
        };
  const body = (stage: string) => unrollLoops(resolveIncludes(stage, chunks));
  const defines = Object.entries(source.defines ?? {})
    .filter(([, value]) => value !== false)
    .map(([name, value]) => `#define ${name} ${String(value)}`);
  if (source.raw === true) {
    // r187 gives a raw program its material's defines and nothing else.
    const version = `${source.glsl3 === true ? '#version 300 es\n' : ''}${defines.map((line) => `${line}\n`).join('')}`;
    // A raw program declares its own interface; a scene draw still owes it
    // the object's matrices and the native clip position.
    return {
      vertex:
        source.mesh === true
          ? `${version}${MESH_MATRICES}\n#define main three_main\n${body(source.vertexShader)}\n${MESH_VERTEX_MAIN}`
          : `${version}${body(source.vertexShader)}`,
      fragment: `${version}${body(source.fragmentShader)}`,
    };
  }
  const head = [
    PRECISION,
    `#define SHADER_TYPE ${source.stock?.type ?? 'ShaderMaterial'}`,
    `#define SHADER_NAME ${source.name || source.stock?.type || 'ShaderMaterial'}`,
    ...defines,
  ].join('\n');
  const output =
    source.glsl3 === true
      ? ''
      : 'layout(location = 0) out highp vec4 pc_fragColor;\n#define gl_FragColor pc_fragColor\n';
  return {
    vertex: `#version 300 es
#define attribute in
#define varying out
#define texture2D texture
${head}
${source.mesh === true ? MESH_VERTEX_INTERFACE : VERTEX_INTERFACE}
${source.stock?.vertexInterface ?? ''}
${body(source.vertexShader)}${source.mesh === true ? `\n${MESH_VERTEX_MAIN}` : ''}`,
    fragment: `#version 300 es
#define varying in
${output}${FRAGMENT_COMPATIBILITY}
${head}
uniform mat4 viewMatrix;
uniform vec3 cameraPosition;
uniform bool isOrthographic;
${chunks.colorspace_pars_fragment ?? ''}
${FRAGMENT_COLOR}
${source.stock?.fragmentInterface ?? ''}
${body(source.fragmentShader)}`,
  };
}

const SCALAR_SCRATCH = [0];
const VEC2_SCRATCH = [0, 0];
const VEC3_SCRATCH = [0, 0, 0];
const VEC4_SCRATCH = [0, 0, 0, 0];

function allFiniteNumbers(arr: ArrayLike<unknown>): arr is ArrayLike<number> {
  for (let i = 0; i < arr.length; i++) {
    const c = arr[i];
    if (typeof c !== 'number' || !Number.isFinite(c)) return false;
  }
  return true;
}

interface ThreeMathObject {
  elements?: ArrayLike<number>;
  isVector2?: boolean;
  isVector3?: boolean;
  isVector4?: boolean;
  isColor?: boolean;
  x?: number;
  y?: number;
  z?: number;
  w?: number;
  r?: number;
  g?: number;
  b?: number;
  toArray?: () => unknown;
}

function vectorComponents(obj: ThreeMathObject): ArrayLike<number> | undefined {
  if (obj.isVector2) {
    VEC2_SCRATCH[0] = obj.x as number;
    VEC2_SCRATCH[1] = obj.y as number;
    return allFiniteNumbers(VEC2_SCRATCH) ? VEC2_SCRATCH : undefined;
  }
  if (obj.isVector3) {
    VEC3_SCRATCH[0] = obj.x as number;
    VEC3_SCRATCH[1] = obj.y as number;
    VEC3_SCRATCH[2] = obj.z as number;
    return allFiniteNumbers(VEC3_SCRATCH) ? VEC3_SCRATCH : undefined;
  }
  if (obj.isVector4) {
    VEC4_SCRATCH[0] = obj.x as number;
    VEC4_SCRATCH[1] = obj.y as number;
    VEC4_SCRATCH[2] = obj.z as number;
    VEC4_SCRATCH[3] = obj.w as number;
    return allFiniteNumbers(VEC4_SCRATCH) ? VEC4_SCRATCH : undefined;
  }
  if (obj.isColor) {
    VEC3_SCRATCH[0] = obj.r as number;
    VEC3_SCRATCH[1] = obj.g as number;
    VEC3_SCRATCH[2] = obj.b as number;
    return allFiniteNumbers(VEC3_SCRATCH) ? VEC3_SCRATCH : undefined;
  }
  return undefined;
}

function components(value: unknown): ArrayLike<number> | undefined {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return undefined;
    SCALAR_SCRATCH[0] = value;
    return SCALAR_SCRATCH;
  }
  if (typeof value === 'boolean') {
    SCALAR_SCRATCH[0] = value ? 1 : 0;
    return SCALAR_SCRATCH;
  }
  if (value === null || typeof value !== 'object') return undefined;
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    const arr = value as ArrayLike<unknown>;
    return allFiniteNumbers(arr) ? arr : undefined;
  }
  const obj = value as ThreeMathObject;
  if (obj.elements !== undefined) return allFiniteNumbers(obj.elements) ? obj.elements : undefined;
  const vec = vectorComponents(obj);
  if (vec !== undefined) return vec;
  if (typeof obj.toArray === 'function') {
    const list = obj.toArray();
    return Array.isArray(list) && allFiniteNumbers(list) ? list : undefined;
  }
  return undefined;
}

function writeScalars(
  view: DataView,
  offset: number,
  rows: number,
  columnStride: number,
  scalarKind: string | undefined,
  numbers: ArrayLike<number>,
): void {
  const len = numbers.length;
  for (let index = 0; index < len; index++) {
    const component = numbers[index] as number;
    const at = offset + Math.floor(index / rows) * columnStride + (index % rows) * 4;
    if (scalarKind === 'sint') view.setInt32(at, component, true);
    else if (scalarKind === 'uint') view.setUint32(at, component, true);
    else view.setFloat32(at, component, true);
  }
}

/** Write one Three value at the compiler-reported layout of its uniform. */
function writeValue(
  view: DataView,
  name: string,
  type: ShaderReflectionTypeDescriptor,
  offset: number,
  value: unknown,
  slot = false,
): void {
  if (type.kind === 'array') {
    const count = type.size.kind === 'constant' ? type.size.count : -1;
    if (!Array.isArray(value) || value.length !== count)
      return void invalid(`GLSL uniform ${name}: array of ${count}`).unwrap();
    value.forEach((element, index) => {
      // The compiler stores a scalar or vec2 array element in the lead of a vec4 slot.
      writeValue(
        view,
        `${name}[${index}]`,
        type.element,
        offset + index * type.stride,
        element,
        true,
      );
    });
    return;
  }
  if (type.kind === 'struct') {
    if (value === null || typeof value !== 'object')
      return void invalid(`GLSL uniform ${name}: struct value`).unwrap();
    for (const member of type.members)
      writeValue(
        view,
        `${name}.${member.name}`,
        member.typeDescriptor,
        offset + member.offset,
        (value as Record<string, unknown>)[member.name],
      );
    return;
  }
  // A matrix is column-major with each column on its own stride.
  const rows = type.kind === 'matrix' ? type.rows : type.kind === 'vector' ? type.components : 1;
  const columns = type.kind === 'matrix' ? type.columns : 1;
  const columnStride = type.kind === 'matrix' ? type.columnStride : 0;
  const numbers = components(value);
  const fits =
    numbers !== undefined &&
    (numbers.length === rows * columns ||
      (slot && type.kind === 'vector' && numbers.length < 3 && numbers.length > 0));
  if (numbers === undefined || !fits)
    return void invalid(`GLSL uniform ${name}: ${rows * columns} finite components`).unwrap();
  writeScalars(view, offset, rows, columnStride, type.scalarKind, numbers);
}

/**
 * Write a material's uniform values into the block a translated program
 * declares. A member the material does not carry, or one of the wrong shape,
 * is rejected by name; `owned` supplies renderer-owned values.
 */
export function writeThreeUniforms(
  bytes: Uint8Array,
  members: readonly ShaderReflectionMember[],
  uniforms: Readonly<Record<string, { readonly value: unknown } | undefined>>,
  owned: Readonly<Record<string, unknown>> = {},
): void {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (const member of members)
    writeValue(
      view,
      member.name,
      member.typeDescriptor,
      member.offset,
      member.name in owned ? owned[member.name] : uniforms[member.name]?.value,
    );
}

/**
 * The directive a module translated from GLSL opens with. GLSL lets a
 * program sample a texture or take a derivative in non-uniform control flow,
 * as r187's SSAO and SSR passes do; WGSL rejects that unless the module turns
 * its uniformity diagnostic off, which composition keeps for the whole shader.
 */
export const GLSL_UNIFORMITY_DIRECTIVE = 'diagnostic(off, derivative_uniformity);\n';
