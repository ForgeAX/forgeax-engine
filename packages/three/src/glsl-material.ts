import type {
  MaterialParameter,
  MaterialRenderState,
  MaterialRootAsset,
  MaterialValue,
  ShaderReflectionBoundGlobal,
  ShaderReflectionMember,
} from '@forgeax/engine-types';
import { sha256 } from '@forgeax/engine-types';
import type { Camera, Material, ShaderMaterial, Texture } from 'three/src/Three.Core.js';
import { CubeTexture, DataTexture, DepthTexture, Matrix4 } from 'three/src/Three.Core.js';
import { invalidError, unsupportedError } from './compatibility-error';
import {
  assembleThreeGlsl,
  GLSL_UNIFORMITY_DIRECTIVE,
  MESH_CLIP_FROM_WORLD,
  MESH_HOST_UNIFORMS,
  MESH_MODEL_MATRIX,
  MESH_WORLD_FROM_CLIP,
  writeThreeUniforms,
} from './glsl-program';
import { isTargetTexture } from './render-targets';
import { layeredTexture } from './texture';

/**
 * A mesh `ShaderMaterial` as a native material. The shader compiler links the
 * two GLSL stages into one WGSL module; this file gives that module the native
 * vertex entry, describes its uniform block as material parameters, and keeps
 * those parameters equal to the material's `uniforms`.
 */

export function isShaderMaterial(material: Material): material is ShaderMaterial {
  return material.type === 'ShaderMaterial' || material.type === 'RawShaderMaterial';
}
const isRaw = (material: ShaderMaterial) => material.type === 'RawShaderMaterial';

/** Native vertex stream of each r187 built-in attribute. */
const ATTRIBUTE_LOCATIONS: Readonly<Record<string, number>> = {
  position: 0,
  normal: 1,
  uv: 2,
  tangent: 3,
  uv1: 6,
  uv2: 7,
  uv3: 8,
  color: 13,
};
/** Stage inputs the native vertex entry computes; they occupy no vertex stream. */
const HOST_INPUTS: Readonly<Record<string, string>> = {
  [MESH_MODEL_MATRIX]: 'three_model',
  // r187 `USE_INSTANCING`: the instance's own matrix, applied by the program.
  instanceMatrix: 'instances[three_instance].localFromInstance',
  [MESH_CLIP_FROM_WORLD]: 'view.worldViewProj',
};
const VERTEX_FUNCTION = 'three_vertex';
const RENDER_HEIGHT = 'three_renderHeight';
const MODULE_NAMESPACE = 'three_glsl';

/** A sampler uniform of a program: its name and what kind of image it reads. */
export interface ThreeGlslSampler {
  readonly name: string;
  /** Render targets are stored top row first; GLSL reads them from the bottom row. */
  readonly target: boolean;
  /** A target's depth: stored reversed and loaded, never filtered. */
  readonly depth: boolean;
  /** The view its GLSL sampler type names. */
  readonly dimension: '2d' | '3d' | '2d-array' | 'cube';
}

export function glslSampler([name, texture]: readonly [string, Texture]): ThreeGlslSampler {
  return {
    name,
    target: isTargetTexture(texture),
    depth: texture instanceof DepthTexture,
    dimension: texture instanceof CubeTexture ? 'cube' : (layeredTexture(texture) ?? '2d'),
  };
}
const SAMPLER_PARAMETERS = {
  '2d': 'texture',
  '3d': 'texture_3d',
  '2d-array': 'texture_2d_array',
  cube: 'texture_cube',
} as const;

/** Each sampler uniform holds a texture of the view its GLSL type declares. */
export function admitGlslSamplers(
  label: string,
  samplers: readonly ThreeGlslSampler[],
  globals: readonly {
    readonly name?: string;
    readonly resourceKind?: string;
    readonly viewDimension?: string;
  }[],
): void {
  for (const { name, dimension } of samplers) {
    const declared = globals.find(
      (global) => global.name === name && global.resourceKind === 'texture',
    )?.viewDimension;
    if (declared !== undefined && declared !== dimension)
      throw invalidError(
        `${label}: sampler uniform ${name} is declared ${declared} and holds a ${dimension} texture`,
      );
  }
}

/** The parameters and dialect options every program derives from its samplers. */
export function glslSamplerBindings(samplers: readonly ThreeGlslSampler[]) {
  return {
    options: {
      nextBinding: 1 + samplers.length * 2,
      samplerFirst: true,
      samplerBindings: Object.fromEntries(samplers.map(({ name }, index) => [name, 1 + index * 2])),
      // A target's 2D image is stored top row first; a cube is addressed by direction.
      flippedSamplers: samplers
        .filter(({ target, dimension }) => target && dimension === '2d')
        .map(({ name }) => name),
      reversedDepthSamplers: samplers.filter(({ depth }) => depth).map(({ name }) => name),
    },
    parameters: samplers.map(({ name, depth, dimension }) => ({
      name,
      type: SAMPLER_PARAMETERS[dimension],
      ...(depth ? { sampleType: 'unfilterable-float' as const } : {}),
    })),
  };
}

export interface ThreeGlslMaterialProgram {
  readonly key: string;
  /** Module id of the pass program and its source, ready for the material compiler. */
  readonly module: string;
  readonly source: string;
  /** Uniform block words first, then one texture per sampler in binding order. */
  readonly parameters: readonly MaterialParameter[];
  readonly samplers: readonly ThreeGlslSampler[];
  readonly members: readonly ShaderReflectionMember[];
  readonly byteSize: number;
  /** A Standard Surface module instead of a whole program; see glsl-stock. */
  readonly surface?: boolean;
  /** Whether that Surface moves vertices. */
  readonly deforms?: boolean;
  /** Sampler uniforms the program declares that held no texture: WebGL reads zeros from them. */
  readonly emptySamplers?: readonly string[];
  /** Parameter of each 4-byte word of the block. */
  readonly words: readonly {
    readonly name: string;
    readonly lane: number;
    readonly int: 0 | 1 | 2;
  }[];
}

/**
 * What an unassigned sampler reads, as WebGL binds a zero texture to a
 * sampler uniform whose value is null.
 */
const EMPTY_TEXTURE = (() => {
  const texture = new DataTexture(new Uint8Array(4), 1, 1);
  texture.name = 'three-empty-sampler';
  texture.needsUpdate = true;
  return texture;
})();

/**
 * The sampler uniforms of a material by name: every uniform holding a
 * texture, and each name in `empty`, a sampler its program declares that
 * holds none, bound to a zero texture.
 */
export function shaderMaterialSamplers(
  material: ShaderMaterial,
  empty: readonly string[] = [],
): [string, Texture][] {
  const samplers: [string, Texture][] = [];
  for (const name of Object.keys(material.uniforms).sort()) {
    const value: unknown = material.uniforms[name]?.value;
    if (value !== null && typeof value === 'object' && 'isTexture' in value)
      samplers.push([name, value as Texture]);
    else if ((value === null || value === undefined) && empty.includes(name))
      samplers.push([name, EMPTY_TEXTURE]);
  }
  return samplers;
}

/** What selects a program: the source r187 would compile, and what each sampler reads. */
export function shaderMaterialProgramKey(material: ShaderMaterial, instanced = false): string {
  return sha256(
    JSON.stringify([
      material.type,
      instanced,
      material.vertexShader,
      material.fragmentShader,
      material.defines ?? {},
      material.glslVersion,
      shaderMaterialSamplers(material).map(glslSampler),
    ]),
  );
}

/** Prefix of the parameters that carry a program's uniform block, one per row. */
export const ROW_PREFIX = 'three_u';

/**
 * The material parameters of a uniform block bound as rows: a `vec4` per
 * 16-byte row, or four scalars where the row stores an integer.
 */
export function uniformRowParameters(
  globals: readonly ShaderReflectionBoundGlobal[],
  label: string,
): Pick<ThreeGlslMaterialProgram, 'parameters' | 'words' | 'byteSize'> {
  const rows = (globals.find((global) => global.binding === 0)?.members ?? []).filter((member) =>
    member.name.startsWith(ROW_PREFIX),
  );
  const byteSize = rows.reduce((end, member) => Math.max(end, member.offset + member.size), 0);
  const parameters: MaterialParameter[] = [];
  const words: { name: string; lane: number; int: 0 | 1 | 2 }[] = [];
  for (const { name, typeDescriptor: type } of rows) {
    if (type.kind === 'vector') {
      parameters.push({ name, type: 'vec4' });
      for (let lane = 0; lane < 4; lane++) words.push({ name, lane, int: 0 });
    } else if (type.kind === 'scalar') {
      const int = type.scalarKind === 'sint' ? 1 : type.scalarKind === 'uint' ? 2 : 0;
      parameters.push({ name, type: int === 0 ? 'f32' : int === 1 ? 'i32' : 'u32' });
      words.push({ name, lane: -1, int });
    }
  }
  if (words.length * 4 !== byteSize) throw new Error(`${label}: unexpected uniform row layout`);
  return { parameters, words, byteSize };
}

/** Translate a material's GLSL program for scene draws. */
export async function translateShaderMaterial(
  material: ShaderMaterial,
  key: string,
  instanced = false,
): Promise<ThreeGlslMaterialProgram> {
  const first = await translateMaterialProgram(material, key, instanced, []);
  if (first.program !== undefined) return first.program;
  // A sampler uniform holding null: bind it to zeros, as WebGL does.
  const label = material.name || material.uuid;
  const empty = first.unbound.filter(
    (name) => name in material.uniforms && material.uniforms[name]?.value == null,
  );
  const missing = first.unbound.find((name) => !empty.includes(name));
  if (missing !== undefined)
    throw invalidError(`ShaderMaterial ${label}: sampler uniform ${missing} holds no texture`);
  const second = await translateMaterialProgram(material, key, instanced, empty);
  if (second.program === undefined)
    throw invalidError(
      `ShaderMaterial ${label}: sampler uniform ${second.unbound[0]} holds no texture`,
    );
  return second.program;
}

async function translateMaterialProgram(
  material: ShaderMaterial,
  key: string,
  instanced: boolean,
  empty: readonly string[],
): Promise<{ program?: ThreeGlslMaterialProgram; unbound: readonly string[] }> {
  const label = material.name || material.uuid;
  const samplers = shaderMaterialSamplers(material, empty).map(glslSampler);
  const bindings = glslSamplerBindings(samplers);
  const source = await assembleThreeGlsl({
    vertexShader: material.vertexShader,
    fragmentShader: material.fragmentShader,
    // r187 defines USE_INSTANCING for an InstancedMesh; a raw program only gets the material's own.
    defines:
      instanced && !isRaw(material)
        ? { ...material.defines, USE_INSTANCING: '' }
        : material.defines,
    glsl3: material.glslVersion === '300 es',
    name: material.name,
    mesh: true,
    raw: isRaw(material),
  });
  const { translateGlslProgram } = await import('@forgeax/engine-shader-compiler/program');
  // The native material layout: the block at binding 0, then a sampler and
  // its texture for each texture parameter.
  const translated = await translateGlslProgram(source.vertex, source.fragment, {
    fragmentEntry: 'fs_main',
    webgl: {
      group: 1,
      uniformBinding: 0,
      ...bindings.options,
      ...(isRaw(material) ? { hostUniforms: MESH_HOST_UNIFORMS } : {}),
      inputLocations: {
        ...ATTRIBUTE_LOCATIONS,
        ...Object.fromEntries(Object.keys(HOST_INPUTS).map((name, index) => [name, 16 + index])),
      },
      renderHeightUniform: RENDER_HEIGHT,
      vertexFunction: VERTEX_FUNCTION,
      // The native material buffer is a list of parameters: the block is bound
      // as rows under the names the material compiler knows an authored
      // parameter block by, followed by each texture's coordinate record.
      uniformRows: {
        variable: 'material',
        type: 'Material',
        prefix: ROW_PREFIX,
        trailing: samplers.flatMap(({ name }) => [
          `${name}CoordinatesTransform`,
          `${name}CoordinatesMetadata`,
          `${name}CoordinatesRotation`,
        ]),
      },
    },
  });
  if (!translated.ok) throw invalidError(`ShaderMaterial ${label}: ${translated.error.message}`);
  const { wgsl, vertexArguments, reflection, uniforms: members } = translated.value;
  const globals = reflection.boundGlobals.filter((global) => global.group === 1);
  const unbound = globals
    .filter((global) => global.resourceKind === 'texture' && global.binding > samplers.length * 2)
    .map((global) => global.name ?? `binding ${global.binding}`);
  if (unbound.length > 0) return { unbound };
  admitGlslSamplers(`ShaderMaterial ${label}`, samplers, globals);
  const { parameters, words, byteSize } = uniformRowParameters(globals, `ShaderMaterial ${label}`);
  if (
    !wgsl.includes(`fn ${VERTEX_FUNCTION}(`) ||
    !wgsl.includes(`struct ${VERTEX_FUNCTION}Output {`)
  )
    throw unsupportedError(`ShaderMaterial ${label}: the name ${VERTEX_FUNCTION} is reserved`);
  // What the entry point takes from the draw, and what it hands the program's
  // vertex function for each of that function's arguments, in order.
  const streams: string[] = [];
  const call = vertexArguments.map(({ name, type }, index) => {
    const host = HOST_INPUTS[name];
    if (host !== undefined) return host;
    const location = ATTRIBUTE_LOCATIONS[name];
    if (location === undefined)
      throw unsupportedError(`ShaderMaterial ${label}: vertex input ${name}`);
    streams.push(`@location(${location}) three_in${index}: ${type}`);
    return `three_in${index}`;
  });
  const module = `${MODULE_NAMESPACE}::p${key.slice(0, 24)}`;
  const program: ThreeGlslMaterialProgram = {
    key,
    module,
    source: `${GLSL_UNIFORMITY_DIRECTIVE}#define_import_path ${module}
#import forgeax_view::common::{view, meshes, instances}

${wgsl}
@vertex
fn vs_main(${[...streams, '@builtin(instance_index) three_instance: u32'].join(', ')}) -> ${VERTEX_FUNCTION}Output {
  let three_model = meshes[0].worldFromLocal${instanced ? '' : ' * instances[three_instance].localFromInstance'};
  return ${VERTEX_FUNCTION}(${call.join(', ')});
}
`,
    parameters: [...parameters, ...bindings.parameters],
    samplers,
    ...(empty.length > 0 ? { emptySamplers: empty } : {}),
    members,
    byteSize,
    words,
  };
  return { program, unbound: [] };
}

/** The native material of a program: one forward pass, drawn with the material's own state. */
export function shaderMaterialAsset(
  program: ThreeGlslMaterialProgram,
  renderState: MaterialRenderState,
  transparent: boolean,
  values: Readonly<Record<string, MaterialValue>>,
): MaterialRootAsset {
  return {
    kind: 'material',
    colorSpace: 'linear',
    passes: [
      {
        name: 'forward',
        program: { module: program.module, vertexEntry: 'vs_main', fragmentEntry: 'fs_main' },
        renderState: {
          ...renderState,
          // Fog is the program's own business, as in r187 without `fog: true`.
          fog: false,
          tags: { LightMode: 'Forward' },
          queue: transparent ? 3000 : 2000,
        },
      },
    ],
    parameters: [...program.parameters],
    values,
  };
}

/** The render state a published material was built with; a change republishes it. */
export function shaderMaterialState(material: Material): readonly unknown[] {
  return [
    material.transparent,
    material.side,
    material.premultipliedAlpha,
    material.blending,
    material.blendSrc,
    material.blendDst,
    material.blendEquation,
    material.blendSrcAlpha,
    material.blendDstAlpha,
    material.blendEquationAlpha,
    material.depthTest,
    material.depthWrite,
    material.depthFunc,
    material.colorWrite,
    material.polygonOffset,
    material.polygonOffsetFactor,
    material.polygonOffsetUnits,
    material.alphaToCoverage,
    material.stencilWrite,
    material.stencilFunc,
    material.stencilFuncMask,
    material.stencilWriteMask,
    material.stencilRef,
    material.stencilFail,
    material.stencilZFail,
    material.stencilZPass,
  ];
}

const viewProjection = new Matrix4();
const cachedProj = new Float64Array(16);
const cachedView = new Float64Array(16);
let cachedCamera: Camera | undefined;
const cameraPosScratch = new Float32Array(3);
const NO_LIGHT = [0, 0, 0];
const ownedScratch: Record<string, unknown> = {
  receiveShadow: true,
  ambientLightColor: NO_LIGHT,
  projectionMatrix: undefined,
  viewMatrix: undefined,
  cameraPosition: cameraPosScratch,
  isOrthographic: false,
  [MESH_WORLD_FROM_CLIP]: viewProjection,
  [RENDER_HEIGHT]: 0,
};

function matricesEqual16(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  for (let i = 0; i < 16; i++) if (a[i] !== b[i]) return false;
  return true;
}

function syncCameraOwnedUniforms(camera: Camera, renderHeight: number): void {
  const projEl = camera.projectionMatrix.elements;
  const viewEl = camera.matrixWorldInverse.elements;
  if (
    cachedCamera !== camera ||
    !matricesEqual16(cachedProj, projEl) ||
    !matricesEqual16(cachedView, viewEl)
  ) {
    cachedCamera = camera;
    for (let i = 0; i < 16; i++) {
      cachedProj[i] = projEl[i] as number;
      cachedView[i] = viewEl[i] as number;
    }
    viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).invert();
  }
  const mw = camera.matrixWorld.elements;
  cameraPosScratch[0] = mw[12] as number;
  cameraPosScratch[1] = mw[13] as number;
  cameraPosScratch[2] = mw[14] as number;
  ownedScratch.projectionMatrix = camera.projectionMatrix;
  ownedScratch.viewMatrix = camera.matrixWorldInverse;
  ownedScratch.isOrthographic =
    'isOrthographicCamera' in camera && camera.isOrthographicCamera === true;
  ownedScratch[RENDER_HEIGHT] = renderHeight;
}

/**
 * The uniform bytes of one material for one camera. `bytes` is reused between
 * frames; the returned patch names only the parameters whose words changed, or
 * every parameter when `previous` is absent.
 */
export function shaderMaterialValues(
  program: ThreeGlslMaterialProgram,
  uniforms: Readonly<Record<string, { readonly value: unknown } | undefined>>,
  camera: Camera,
  renderHeight: number,
  bytes: Uint8Array,
  previous: Uint8Array | undefined,
): Record<string, MaterialValue> | undefined {
  syncCameraOwnedUniforms(camera, renderHeight);
  writeThreeUniforms(bytes, program.members, uniforms, ownedScratch);
  const floats = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  const ints = new Int32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  const before =
    previous === undefined
      ? undefined
      : new Int32Array(previous.buffer, previous.byteOffset, previous.byteLength / 4);
  let patch: Record<string, MaterialValue> | undefined;
  for (let word = 0; word < program.words.length; word++) {
    if (before !== undefined && before[word] === ints[word]) continue;
    const entry = program.words[word];
    if (entry === undefined) continue;
    patch ??= {};
    if (entry.lane < 0) {
      patch[entry.name] =
        entry.int === 0
          ? (floats[word] ?? 0)
          : entry.int === 1
            ? (ints[word] ?? 0)
            : (ints[word] ?? 0) >>> 0;
    } else if (!(entry.name in patch)) {
      const row = word - entry.lane;
      patch[entry.name] = [
        floats[row] ?? 0,
        floats[row + 1] ?? 0,
        floats[row + 2] ?? 0,
        floats[row + 3] ?? 0,
      ];
    }
  }
  previous?.set(bytes);
  return patch;
}
