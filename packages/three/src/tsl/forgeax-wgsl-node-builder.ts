/**
 * ForgeaxWGSLNodeBuilder (Stage 3 · Real Three.js r187 WGSLNodeBuilder -> Unified Engine Surface Contract).
 *
 * Uses Three.js r187's official `WGSLNodeBuilder` + `createThreeWgslBuilderHost()` as the single
 * TSL -> WGSL compiler authority (zero custom AST walker, zero silent stub fallback):
 * 1. Global group redirect (`render` group `@group(0)`): frame globals (`time`, camera matrices)
 *    are isolated in `@group(0)` and excluded from per-material CPU repacking.
 * 2. Automatic `@group(1)` resource collection: reads `builder.getBindings()` directly to produce
 *    exact `SurfaceUniformBinding[]` + `SurfaceTextureBinding[]` + live `NodeSampledTexture` refs.
 * 3. Real WGSL surface lowering: extracts `WGSLNodeBuilder`'s compiled structs, bindings, private vars,
 *    helper functions (`Fn()`, wrapping helpers, etc.), and fragment flow body into a real
 *    `fn eval_surface(in_v: SurfaceVertexInput) -> SurfaceOutput` linked into `SURFACE_HOST_WGSL`
 *    (validated by Rust `naga`).
 */

import {
  type CompiledSurfaceModule,
  compileSurfaceWgslModule,
  createCustomFullscreenFeature,
  SRP_ORDER,
  type SrpRenderFeature,
  type SurfaceShaderDescriptor,
  type SurfaceTextureBinding,
  type SurfaceUniformBinding,
  type SurfaceUniformKind,
} from '@forgeax/engine-render-kernel';
import { SURFACE_HOST_WGSL } from '@forgeax/engine-shader';
import WGSLNodeBuilder from 'three/src/renderers/webgpu/nodes/WGSLNodeBuilder.js';
import {
  BufferGeometry,
  Float32BufferAttribute,
  Mesh,
  PerspectiveCamera,
  Scene,
  type Texture,
} from 'three/src/Three.Core.js';
import { createThreeWgslBuilderHost } from '../direct/direct-tsl-wgsl-host.js';

export interface ThreeMaterialCompileResult {
  readonly mode: 'builtin-standard' | 'surface-wgsl' | 'fullscreen-post';
  readonly cacheKey: string;
  readonly compiled?: CompiledSurfaceModule;
  readonly uniforms: readonly SurfaceUniformBinding[];
  readonly textures: readonly SurfaceTextureBinding[];
  readonly liveTextures: readonly Texture[];
  readonly redirectedGlobals: readonly string[];
  readonly rawFragmentWgsl?: string;
}

function mapUniformKind(rawType: string | undefined): SurfaceUniformKind {
  switch (rawType) {
    case 'vec2':
    case 'vec2<f32>':
      return 'vec2';
    case 'vec3':
    case 'color':
    case 'vec3<f32>':
      return 'vec3';
    case 'vec4':
    case 'vec4<f32>':
      return 'vec4';
    case 'mat4':
    case 'mat4x4<f32>':
    case 'mat3':
    case 'mat3x3<f32>':
      return 'mat4';
    default:
      return 'f32';
  }
}

function alignOffset(offset: number, kind: SurfaceUniformKind): number {
  const align = kind === 'f32' ? 4 : kind === 'vec2' ? 8 : 16;
  return (offset + align - 1) & ~(align - 1);
}

function byteSize(kind: SurfaceUniformKind): number {
  switch (kind) {
    case 'f32':
      return 4;
    case 'vec2':
      return 8;
    case 'vec3':
      return 12;
    case 'vec4':
      return 16;
    case 'mat4':
      return 64;
  }
}

interface ExtractedWgslSections {
  readonly uniforms: string;
  readonly vars: string;
  readonly codes: string;
  readonly mainParams: readonly { readonly name: string; readonly type: string }[];
  readonly flowBody: string;
}

function extractWgslSections(fragmentShader: string): ExtractedWgslSections {
  const sliceBetween = (startMarker: string, endMarker: string): string => {
    const s = fragmentShader.indexOf(startMarker);
    if (s < 0) return '';
    const from = s + startMarker.length;
    const e = fragmentShader.indexOf(endMarker, from);
    return (e < 0 ? fragmentShader.slice(from) : fragmentShader.slice(from, e)).trim();
  };

  const uniforms = sliceBetween('// uniforms', '// vars');
  const vars = sliceBetween('// vars', '// codes');
  const codesEnd = fragmentShader.indexOf('@fragment');
  const codesStart = fragmentShader.indexOf('// codes');
  const codes =
    codesStart >= 0 && codesEnd > codesStart
      ? fragmentShader.slice(codesStart + '// codes'.length, codesEnd).trim()
      : '';

  const mainParams: { name: string; type: string }[] = [];
  const mainMatch = fragmentShader.match(/@fragment\s+fn\s+main\s*\(([\s\S]*?)\)\s*->/);
  if (mainMatch?.[1] !== undefined) {
    for (const m of mainMatch[1].matchAll(/@location\(\s*\d+\s*\)\s+(\w+)\s*:\s*([\w<>]+)/g)) {
      if (m[1] !== undefined && m[2] !== undefined) {
        mainParams.push({ name: m[1], type: m[2] });
      }
    }
  }

  let flowBody = '';
  const flowIdx = fragmentShader.indexOf('// flow');
  if (flowIdx >= 0) {
    const resIdx = fragmentShader.indexOf('// result', flowIdx);
    flowBody = (resIdx >= 0 ? fragmentShader.slice(flowIdx, resIdx) : fragmentShader.slice(flowIdx))
      .replace(/^\/\/\s*flow\s*$/m, '')
      .replace(/^\/\/\s*code\s*$/m, '')
      .trim();
  }

  return { uniforms, vars, codes, mainParams, flowBody };
}

function mapVaryingToSurfaceInput(name: string, type: string): string {
  if (name.includes('normal')) return 'in_v.world_normal';
  if (name.includes('position') || name.includes('Position')) return 'in_v.world_pos';
  if (type === 'vec2<f32>' || type === 'vec2f') return 'in_v.uv0';
  if (type === 'vec4<f32>' || type === 'vec4f') return 'in_v.vertex_color';
  if (type === 'vec3<f32>' || type === 'vec3f') return 'in_v.world_normal';
  return '0.0';
}

function parseStructUniformTypes(uniformsWgsl: string, structName: string): Map<string, string> {
  const map = new Map<string, string>();
  const re = new RegExp(`struct\\s+${structName}\\s*\\{([\\s\\S]*?)\\};`);
  const m = uniformsWgsl.match(re);
  if (m?.[1] === undefined) return map;
  for (const f of m[1].matchAll(/(\w+)\s*:\s*([\w<>]+)/g)) {
    if (f[1] !== undefined && f[2] !== undefined) {
      map.set(f[1], f[2]);
    }
  }
  return map;
}

export class ForgeaxWGSLNodeBuilder {
  private readonly host = createThreeWgslBuilderHost({ lightingEnabled: false });
  private readonly cache = new Map<string, ThreeMaterialCompileResult>();
  private readonly probeMesh: Mesh;
  private readonly probeScene = new Scene();
  private readonly probeCamera = new PerspectiveCamera();

  constructor() {
    const geom = new BufferGeometry();
    geom.setAttribute('position', new Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
    geom.setAttribute('normal', new Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1], 3));
    geom.setAttribute('uv', new Float32BufferAttribute([0, 0, 1, 0, 0, 1], 2));
    this.probeMesh = new Mesh(geom);
  }

  get cacheSize(): number {
    return this.cache.size;
  }

  clearCache(): void {
    this.cache.clear();
  }

  /**
   * Compiles a Three.js material into the unified engine surface contract.
   * Built-in non-node materials return immediately with zero WGSL compilation.
   * NodeMaterials run Three.js r187's real `WGSLNodeBuilder` with zero stub fallback.
   */
  compileMaterial(
    material: Record<string, unknown>,
    hostWgsl: string = SURFACE_HOST_WGSL,
  ): ThreeMaterialCompileResult {
    const isNodeMaterial = material.isNodeMaterial === true;
    const matType = typeof material.type === 'string' ? material.type : 'Material';
    const matUuid = typeof material.uuid === 'string' ? material.uuid : matType;
    const matVersion = typeof material.version === 'number' ? material.version : 0;

    if (!isNodeMaterial) {
      return {
        mode: 'builtin-standard',
        cacheKey: `builtin:${matType}`,
        uniforms: [],
        textures: [],
        liveTextures: [],
        redirectedGlobals: [],
      };
    }

    const lookupKey = `${matUuid}@v${matVersion}`;
    const hit = this.cache.get(lookupKey);
    if (hit) return hit;

    this.probeMesh.material = material as never;
    const builder = new WGSLNodeBuilder(
      this.probeMesh as never,
      this.host.renderer as never,
    ) as unknown as {
      scene: Scene;
      camera: PerspectiveCamera;
      build(): void;
      fragmentShader: string;
      getBindings(): readonly {
        readonly name?: string;
        readonly bindings: readonly {
          readonly name?: string;
          readonly texture?: Texture;
          readonly uniforms?: readonly { readonly name?: string; readonly type?: string }[];
        }[];
      }[];
    };
    builder.scene = this.probeScene;
    builder.camera = this.probeCamera;
    builder.build();

    const rawFragmentWgsl = builder.fragmentShader;
    const sections = extractWgslSections(rawFragmentWgsl);
    const objectFieldTypes = parseStructUniformTypes(sections.uniforms, 'objectStruct');

    const uniforms: SurfaceUniformBinding[] = [];
    const textures: SurfaceTextureBinding[] = [];
    const liveTextures: Texture[] = [];
    const redirectedGlobals: string[] = [];

    let byteOffset = 0;
    let nextTexBinding = 1;
    for (const group of builder.getBindings()) {
      const isGlobalGroup = group.name === 'render' || group.name === 'frame';
      for (const b of group.bindings) {
        if (Array.isArray(b.uniforms)) {
          for (const u of b.uniforms) {
            const name = u.name ?? '';
            if (!name) continue;
            if (isGlobalGroup) {
              redirectedGlobals.push(name);
              continue;
            }
            const kind = mapUniformKind(objectFieldTypes.get(name) ?? u.type);
            byteOffset = alignOffset(byteOffset, kind);
            uniforms.push({ name, kind, byteOffset, dynamic: true });
            byteOffset += byteSize(kind);
          }
        } else if (b.texture) {
          textures.push({
            name: b.name ?? `tex_${nextTexBinding}`,
            textureBinding: nextTexBinding,
            samplerBinding: nextTexBinding + 1,
            dimension: '2d',
          });
          liveTextures.push(b.texture);
          nextTexBinding += 2;
        }
      }
    }

    const evalSurfaceWgsl = this.assembleEvalSurfaceWgsl(material, sections);
    const descriptor: SurfaceShaderDescriptor = {
      key: `three-tsl:${matType}`,
      evalSurfaceWgsl,
      uniforms,
      textures,
      unlit: matType.includes('Basic'),
      toneMapped: material.toneMapped !== false,
    };
    const compiled = compileSurfaceWgslModule(hostWgsl, descriptor);
    const result: ThreeMaterialCompileResult = {
      mode: 'surface-wgsl',
      cacheKey: compiled.cacheKey,
      compiled,
      uniforms,
      textures,
      liveTextures,
      redirectedGlobals,
      rawFragmentWgsl,
    };
    this.cache.set(lookupKey, result);
    return result;
  }

  /**
   * Adapts a Three.js `PostProcessing` WGSL pass directly into a standard SRP `RenderFeature`.
   */
  createPostFeature(
    id: string,
    wgsl: string,
    options?: {
      readonly order?: number;
      readonly reads?: readonly string[];
      readonly writes?: readonly string[];
      readonly onExecute?: (wgslCode: string) => void;
    },
  ): SrpRenderFeature {
    return createCustomFullscreenFeature({
      id,
      order: options?.order ?? SRP_ORDER.POST,
      wgsl,
      reads: options?.reads ?? ['sceneColor'],
      writes: options?.writes ?? ['sceneColor'],
      onExecute: options?.onExecute ? (_ctx, code) => options.onExecute?.(code) : undefined,
    });
  }

  private assembleEvalSurfaceWgsl(
    material: Record<string, unknown>,
    sections: ExtractedWgslSections,
  ): string {
    const unlit = typeof material.type === 'string' && material.type.includes('Basic') ? 1 : 0;
    const toneMapped = material.toneMapped === false ? 0 : 1;
    const alphaTest = typeof material.alphaTest === 'number' ? material.alphaTest : 0.0;

    const varyingBindings = sections.mainParams
      .map((p) => `  let ${p.name}: ${p.type} = ${mapVaryingToSurfaceInput(p.name, p.type)};`)
      .join('\n');

    const hasDiffuse = /\bDiffuseColor\b/.test(sections.vars);
    const hasRoughness = /\bRoughness\b/.test(sections.vars);
    const hasMetalness = /\bMetalness\b/.test(sections.vars);
    const hasEmissive = /\bEmissiveColor\b/.test(sections.vars);
    const hasNormal = /\bnormalViewGeometry\b/.test(sections.vars);

    return [
      sections.uniforms,
      sections.vars,
      sections.codes,
      `fn eval_surface(in_v: SurfaceVertexInput) -> SurfaceOutput {
${varyingBindings}
${sections.flowBody}
  var s = default_surface_output(in_v);
  ${hasDiffuse ? 's.base_color = DiffuseColor.rgb;\n  s.alpha = DiffuseColor.a;' : ''}
  ${hasRoughness ? 's.roughness = Roughness;' : ''}
  ${hasMetalness ? 's.metalness = Metalness;' : ''}
  ${hasEmissive ? 's.emissive = EmissiveColor;' : ''}
  ${hasNormal ? 's.normal_ws = normalize(normalViewGeometry);' : ''}
  s.alpha_cutoff = ${alphaTest.toFixed(6)};
  s.unlit = ${unlit}u;
  s.tone_mapped = ${toneMapped}u;
  return s;
}`,
    ]
      .filter((s) => s.length > 0)
      .join('\n\n');
  }
}
