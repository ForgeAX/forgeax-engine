import {
  type Material,
  type MeshDepthMaterial,
  ShaderMaterial,
  type Texture,
} from 'three/src/Three.Core.js';
import { unsupportedError } from './compatibility-error';

type Uniforms = Record<string, { value: unknown }>;
interface DepthLibrary {
  readonly uniforms: Uniforms;
  readonly vertexShader: string;
  readonly fragmentShader: string;
  readonly cloneUniforms: (uniforms: Uniforms) => Uniforms;
  readonly refresh: (uniforms: Uniforms, material: Material) => void;
}

let library: DepthLibrary | undefined;
let started = false;
let failure: unknown;

/** r187's depth program and its own uniform writer, loaded once off the frame. */
function depthLibrary(): DepthLibrary | undefined {
  if (failure !== undefined) throw failure;
  if (library !== undefined || started) return library;
  started = true;
  void Promise.all([
    import('three/src/renderers/shaders/ShaderLib.js'),
    import('three/src/renderers/shaders/UniformsUtils.js'),
    // @ts-expect-error r187 ships no type declaration for this internal module.
    import('three/src/renderers/webgl/WebGLMaterials.js') as Promise<{
      WebGLMaterials: (
        renderer: object,
        properties: { get(material: Material): object },
      ) => {
        refreshMaterialUniforms(
          uniforms: Uniforms,
          material: Material,
          pixelRatio: number,
          height: number,
          transmissionRenderTarget: null,
        ): void;
      };
    }>,
  ]).then(
    ([{ ShaderLib }, { cloneUniforms }, { WebGLMaterials }]) => {
      // r187's code writes a depth material's uniforms from the material alone.
      const materials = WebGLMaterials({}, { get: () => ({}) });
      library = {
        uniforms: ShaderLib.depth.uniforms as Uniforms,
        vertexShader: ShaderLib.depth.vertexShader,
        fragmentShader: ShaderLib.depth.fragmentShader,
        cloneUniforms: cloneUniforms as (uniforms: Uniforms) => Uniforms,
        refresh: (uniforms, material) =>
          materials.refreshMaterialUniforms(uniforms, material, 1, 1, null),
      };
    },
    (error: unknown) => {
      failure = error;
    },
  );
  return library;
}

const MAPS = [
  ['map', 'USE_MAP', 'MAP_UV'],
  ['alphaMap', 'USE_ALPHAMAP', 'ALPHAMAP_UV'],
] as const;

/** The defines r187 `WebGLProgram` derives for a depth material. */
function depthDefines(material: MeshDepthMaterial): Record<string, unknown> {
  const defines: Record<string, unknown> = { DEPTH_PACKING: material.depthPacking };
  for (const [field, use, uv] of MAPS) {
    const texture: Texture | null = material[field];
    if (texture === null) continue;
    if (texture.channel > 3) throw unsupportedError(`MeshDepthMaterial.${field} uv channel`);
    defines[use] = '';
    defines[uv] = texture.channel === 0 ? 'uv' : `uv${texture.channel}`;
  }
  if (material.displacementMap !== null)
    throw unsupportedError('MeshDepthMaterial.displacementMap');
  if (material.wireframe || material.alphaHash)
    throw unsupportedError('MeshDepthMaterial wireframe or alphaHash');
  if (material.alphaTest > 0) defines.USE_ALPHATEST = '';
  return { ...defines, ...material.defines };
}

const standIns = new WeakMap<MeshDepthMaterial, { state: string; shader: ShaderMaterial }>();

export function isDepthMaterial(material: Material): material is MeshDepthMaterial {
  return (material as MeshDepthMaterial).isMeshDepthMaterial === true;
}

/**
 * The program a `MeshDepthMaterial` draws with. r187's WebGL renderer draws
 * one as ShaderLib's depth program, its uniforms written from the material;
 * this is that program as a `ShaderMaterial` the depth material owns, with
 * its render state, refreshed for each use. Until r187's program has loaded
 * this is `undefined` and the object is not drawn.
 */
export function depthStandIn(material: MeshDepthMaterial): ShaderMaterial | undefined {
  const depth = depthLibrary();
  if (depth === undefined) return undefined;
  let entry = standIns.get(material);
  if (entry === undefined) {
    const shader = new ShaderMaterial({
      uniforms: depth.cloneUniforms(depth.uniforms),
      vertexShader: depth.vertexShader,
      fragmentShader: depth.fragmentShader,
    });
    // r187 names a built-in material's program after its type: SHADER_NAME.
    shader.name = material.type;
    entry = { state: '', shader };
    standIns.set(material, entry);
  }
  const { shader } = entry;
  // The program follows the material's version and which maps it has.
  const state = `${material.version}:${material.map !== null}:${material.alphaMap !== null}:${material.alphaTest > 0}`;
  if (entry.state !== state) {
    // Render state is the depth material's own: copy it as Material.copy does.
    const { uniforms, vertexShader, fragmentShader, name } = shader;
    Object.getPrototypeOf(ShaderMaterial.prototype).copy.call(shader, material);
    Object.assign(shader, { uniforms, vertexShader, fragmentShader, name });
    shader.defines = depthDefines(material);
    shader.needsUpdate = true;
    entry.state = state;
  }
  depth.refresh(shader.uniforms, material);
  return shader;
}
