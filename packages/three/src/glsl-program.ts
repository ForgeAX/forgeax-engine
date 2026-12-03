import type { ShaderReflectionMember, ShaderReflectionTypeDescriptor } from '@forgeax/engine-types';
import { invalid } from './errors';

export interface ThreeGlslSource {
  readonly vertexShader: string;
  readonly fragmentShader: string;
  readonly defines?: Readonly<Record<string, unknown>> | undefined;
  readonly raw?: boolean;
  readonly glsl3?: boolean;
  readonly name?: string;
  readonly mesh?: boolean;
  readonly stock?: {
    readonly type: string;
    readonly chunks: Readonly<Record<string, (chunk: string) => string>>;
    readonly vertexInterface: string;
    readonly fragmentInterface: string;
  };
}

export const MESH_MODEL_MATRIX = 'modelMatrix';
export const MESH_CLIP_FROM_WORLD = 'three_clipFromWorld';
export const MESH_WORLD_FROM_CLIP = 'three_worldFromClip';

// r187 WebGLProgram: the default precision of every type a program may name.
const PRECISION =
  'float int sampler2D samplerCube sampler3D sampler2DArray sampler2DShadow samplerCubeShadow sampler2DArrayShadow isampler2D isampler3D isamplerCube isampler2DArray usampler2D usampler3D usamplerCube usampler2DArray'
    .split(' ')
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

const DIRECT_INSTANCING = `#ifdef USE_INSTANCING
	attribute vec4 _fxInstCol0;
	attribute vec4 _fxInstCol1;
	attribute vec4 _fxInstCol2;
	attribute vec4 _fxInstCol3;
	#define instanceMatrix mat4( _fxInstCol0, _fxInstCol1, _fxInstCol2, _fxInstCol3 )
#endif
#ifdef USE_INSTANCING_COLOR
	attribute vec3 instanceColor;
#endif`;

const MESH_MATRICES = `uniform mat4 viewMatrix;
uniform mat4 ${MESH_WORLD_FROM_CLIP};
in mat4 ${MESH_MODEL_MATRIX};
in mat4 ${MESH_CLIP_FROM_WORLD};
mat4 modelViewMatrix;
mat3 normalMatrix;`;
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
export const MESH_HOST_UNIFORMS = [MESH_MODEL_MATRIX, 'modelViewMatrix', 'normalMatrix'];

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

const FRAGMENT_COLOR = `vec4 linearToOutputTexel( vec4 value ) { return value; }
float luminance( const in vec3 rgb ) { const vec3 weights = vec3( 0.2126, 0.7152, 0.0722 ); return dot( weights, rgb ); }`;

const INCLUDE = /^[ \t]*#include +<([\w\d./]+)>/gm;
const UNROLL =
  /#pragma unroll_loop_start\s+for\s*\(\s*int\s+i\s*=\s*(\d+)\s*;\s*i\s*<\s*(\d+)\s*;\s*i\s*\+\+\s*\)\s*{([\s\S]+?)}\s+#pragma unroll_loop_end/g;

type Chunks = Readonly<Record<string, string | undefined>>;

function resolveIncludes(source: string, chunks: Chunks): string {
  return source.replace(INCLUDE, (_match, name: string) => {
    const chunk = chunks[name];
    if (chunk === undefined) return invalid(`GLSL #include <${name}>`).unwrap();
    return resolveIncludes(chunk, chunks);
  });
}

function splitGlslCallArgs(
  source: string,
  openParen: number,
): { readonly args: readonly string[]; readonly closeParen: number } | undefined {
  const args: string[] = [];
  let depth = 1;
  let start = openParen + 1;
  for (let i = openParen + 1; i < source.length; i++) {
    const ch = source[i];
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) {
        args.push(source.slice(start, i));
        return { args, closeParen: i };
      }
    } else if (ch === ',' && depth === 1) {
      args.push(source.slice(start, i));
      start = i + 1;
    }
  }
  return undefined;
}

export function flipGlslTexelFetchY(source: string, flippedSamplers: readonly string[]): string {
  if (flippedSamplers.length === 0 || !source.includes('texelFetch')) return source;
  const flipped = new Set(flippedSamplers);
  const pattern = /\btexelFetch\s*\(/g;
  let out = '';
  let cursor = 0;
  for (;;) {
    pattern.lastIndex = cursor;
    const match = pattern.exec(source);
    if (match === null) break;
    const parsed = splitGlslCallArgs(source, match.index + match[0].length - 1);
    if (parsed === undefined) break;
    const sampler = parsed.args[0]?.trim() ?? '';
    if (parsed.args.length === 3 && flipped.has(sampler)) {
      const coord = flipGlslTexelFetchY(parsed.args[1]?.trim() ?? '', flippedSamplers);
      const lod = flipGlslTexelFetchY(parsed.args[2]?.trim() ?? '', flippedSamplers);
      out += source.slice(cursor, match.index);
      out += `texelFetch(${sampler}, ivec2((${coord}).x, textureSize(${sampler}, ${lod}).y - 1 - (${coord}).y), ${lod})`;
      cursor = parsed.closeParen + 1;
    } else {
      out += source.slice(cursor, match.index + match[0].length);
      cursor = match.index + match[0].length;
    }
  }
  return cursor === 0 ? source : out + source.slice(cursor);
}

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

export async function assembleThreeGlsl(
  source: ThreeGlslSource,
): Promise<{ readonly vertex: string; readonly fragment: string }> {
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
${source.mesh === true ? MESH_VERTEX_INTERFACE : `${VERTEX_INTERFACE}\n${DIRECT_INSTANCING}`}
${source.stock?.vertexInterface ?? ''}
${body(source.vertexShader)}${source.mesh === true ? `\n${MESH_VERTEX_MAIN}` : ''}`,
    fragment: `#version 300 es
#define varying in
${output}${FRAGMENT_COMPATIBILITY}
${head}
#if defined( USE_INSTANCING_COLOR ) && !defined( USE_COLOR ) && !defined( USE_COLOR_ALPHA )
#define USE_COLOR
#endif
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

function writeFloatContiguous(
  f32: Float32Array,
  wordOffset: number,
  numbers: ArrayLike<number>,
  len: number,
): boolean {
  for (let i = 0; i < len; i++) {
    const v = numbers[i] as number;
    if (typeof v !== 'number' || !Number.isFinite(v)) return false;
    f32[wordOffset + i] = v;
  }
  return true;
}

function writeFloatStrided(
  f32: Float32Array,
  wordOffset: number,
  rows: number,
  columns: number,
  colWordStride: number,
  numbers: ArrayLike<number>,
): boolean {
  let src = 0;
  for (let c = 0; c < columns; c++) {
    const colBase = wordOffset + c * colWordStride;
    for (let r = 0; r < rows; r++) {
      const v = numbers[src++] as number;
      if (typeof v !== 'number' || !Number.isFinite(v)) return false;
      f32[colBase + r] = v;
    }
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

function extractMathVector(obj: ThreeMathObject): ArrayLike<number> | undefined {
  if (obj.isVector2) {
    VEC2_SCRATCH[0] = obj.x as number;
    VEC2_SCRATCH[1] = obj.y as number;
    return VEC2_SCRATCH;
  }
  if (obj.isVector3) {
    VEC3_SCRATCH[0] = obj.x as number;
    VEC3_SCRATCH[1] = obj.y as number;
    VEC3_SCRATCH[2] = obj.z as number;
    return VEC3_SCRATCH;
  }
  if (obj.isVector4) {
    VEC4_SCRATCH[0] = obj.x as number;
    VEC4_SCRATCH[1] = obj.y as number;
    VEC4_SCRATCH[2] = obj.z as number;
    VEC4_SCRATCH[3] = obj.w as number;
    return VEC4_SCRATCH;
  }
  if (obj.isColor) {
    VEC3_SCRATCH[0] = obj.r as number;
    VEC3_SCRATCH[1] = obj.g as number;
    VEC3_SCRATCH[2] = obj.b as number;
    return VEC3_SCRATCH;
  }
  return undefined;
}

function extractRawNumbers(value: unknown): ArrayLike<number> | undefined {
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
    return value as ArrayLike<number>;
  }
  const obj = value as ThreeMathObject;
  if (obj.elements !== undefined) return obj.elements;
  const vec = extractMathVector(obj);
  if (vec !== undefined) return vec;
  if (typeof obj.toArray === 'function') {
    const list = obj.toArray();
    return Array.isArray(list) ? (list as ArrayLike<number>) : undefined;
  }
  return undefined;
}

function writeScalarsView(
  view: DataView,
  offset: number,
  rows: number,
  columnStride: number,
  scalarKind: string | undefined,
  numbers: ArrayLike<number>,
): boolean {
  const len = numbers.length;
  for (let index = 0; index < len; index++) {
    const component = numbers[index] as number;
    if (typeof component !== 'number' || !Number.isFinite(component)) return false;
    const at =
      columnStride === 0
        ? offset + index * 4
        : offset + Math.floor(index / rows) * columnStride + (index % rows) * 4;
    if (scalarKind === 'sint') view.setInt32(at, component, true);
    else if (scalarKind === 'uint') view.setUint32(at, component, true);
    else view.setFloat32(at, component, true);
  }
  return true;
}

interface UniformWriteContext {
  readonly bytes: Uint8Array;
  readonly f32: Float32Array | undefined;
  view: DataView | undefined;
}

function ensureUniformDataView(ctx: UniformWriteContext): DataView {
  ctx.view ??= new DataView(ctx.bytes.buffer, ctx.bytes.byteOffset, ctx.bytes.byteLength);
  return ctx.view;
}

function formatUniformPath(baseName: string, suffix?: string | number): string {
  if (suffix === undefined) return baseName;
  return typeof suffix === 'number' ? `${baseName}[${suffix}]` : `${baseName}.${suffix}`;
}

function writeNumericUniform(
  ctx: UniformWriteContext,
  name: string,
  type: Exclude<ShaderReflectionTypeDescriptor, { readonly kind: 'array' | 'struct' }>,
  offset: number,
  value: unknown,
  slot: boolean,
  suffix?: string | number,
): void {
  // A matrix is column-major with each column on its own stride.
  const rows = type.kind === 'matrix' ? type.rows : type.kind === 'vector' ? type.components : 1;
  const columns = type.kind === 'matrix' ? type.columns : 1;
  const columnStride = type.kind === 'matrix' ? type.columnStride : 0;
  const numbers = extractRawNumbers(value);
  const expected = rows * columns;
  const len = numbers === undefined ? -1 : numbers.length;
  const fits = len === expected || (slot && type.kind === 'vector' && len > 0 && len < 3);
  if (numbers === undefined || !fits) {
    invalid(
      `GLSL uniform ${formatUniformPath(name, suffix)}: ${expected} finite components`,
    ).unwrap();
    return;
  }
  const scalarKind = type.scalarKind;
  const useFloatFast =
    ctx.f32 !== undefined &&
    (offset & 3) === 0 &&
    (scalarKind === undefined || scalarKind === 'float');
  const okWrite = useFloatFast
    ? columnStride === 0 || columnStride === rows * 4
      ? writeFloatContiguous(ctx.f32 as Float32Array, offset >>> 2, numbers, len)
      : writeFloatStrided(
          ctx.f32 as Float32Array,
          offset >>> 2,
          rows,
          columns,
          columnStride >>> 2,
          numbers,
        )
    : writeScalarsView(ensureUniformDataView(ctx), offset, rows, columnStride, scalarKind, numbers);
  if (!okWrite) {
    invalid(
      `GLSL uniform ${formatUniformPath(name, suffix)}: ${expected} finite components`,
    ).unwrap();
  }
}

/** Write one Three value at the compiler-reported layout of its uniform. */
function writeValue(
  ctx: UniformWriteContext,
  name: string,
  type: ShaderReflectionTypeDescriptor,
  offset: number,
  value: unknown,
  slot = false,
  suffix?: string | number,
): void {
  if (type.kind === 'array') {
    const count = type.size.kind === 'constant' ? type.size.count : -1;
    if (!Array.isArray(value) || value.length !== count) {
      invalid(`GLSL uniform ${formatUniformPath(name, suffix)}: array of ${count}`).unwrap();
      return;
    }
    const elemType = type.element;
    const stride = type.stride;
    for (let index = 0; index < count; index++) {
      // The compiler stores a scalar or vec2 array element in the lead of a vec4 slot.
      writeValue(ctx, name, elemType, offset + index * stride, value[index], true, index);
    }
    return;
  }
  if (type.kind === 'struct') {
    if (value === null || typeof value !== 'object') {
      invalid(`GLSL uniform ${formatUniformPath(name, suffix)}: struct value`).unwrap();
      return;
    }
    const rec = value as Record<string, unknown>;
    const subMembers = type.members;
    const structPath = suffix === undefined ? name : formatUniformPath(name, suffix);
    for (let i = 0; i < subMembers.length; i++) {
      const member = subMembers[i] as (typeof subMembers)[number];
      writeValue(
        ctx,
        structPath,
        member.typeDescriptor,
        offset + member.offset,
        rec[member.name],
        false,
        member.name,
      );
    }
    return;
  }
  writeNumericUniform(ctx, name, type, offset, value, slot, suffix);
}

const UNIFORM_CTX_SCRATCH: {
  bytes: Uint8Array;
  f32: Float32Array | undefined;
  view: DataView | undefined;
} = {
  bytes: new Uint8Array(0),
  f32: undefined,
  view: undefined,
};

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
  const len = members.length;
  if (len === 0) return;
  UNIFORM_CTX_SCRATCH.bytes = bytes;
  UNIFORM_CTX_SCRATCH.f32 =
    (bytes.byteOffset & 3) === 0 && (bytes.byteLength & 3) === 0
      ? new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 2)
      : undefined;
  UNIFORM_CTX_SCRATCH.view = undefined;
  for (let i = 0; i < len; i++) {
    const member = members[i] as ShaderReflectionMember;
    const key = member.name;
    const ownedVal = owned[key];
    writeValue(
      UNIFORM_CTX_SCRATCH,
      key,
      member.typeDescriptor,
      member.offset,
      ownedVal !== undefined || key in owned ? ownedVal : uniforms[key]?.value,
    );
  }
  UNIFORM_CTX_SCRATCH.f32 = undefined;
  UNIFORM_CTX_SCRATCH.view = undefined;
}

export const GLSL_UNIFORMITY_DIRECTIVE = 'diagnostic(off, derivative_uniformity);\n';
