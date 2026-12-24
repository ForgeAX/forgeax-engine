/**
 * Unified 3-BindGroup + `eval_surface()` Shader & Material Contract.
 *
 * Shared by standard PBR, ECS custom surfaces, and Three.js `ForgeaxWGSLNodeBuilder`.
 * Canonical BindGroup assignment (aligned with `kernel-wgpu` Scene4BglState):
 * - `@group(0)`: GlobalFrameUBO (camera, elapsedTime, lights, exposure/tonemap, env)
 * - `@group(1)`: MaterialUBO + material textures/samplers (dirty-written only on explicit revision)
 * - `@group(2)`: Scene objects / slabs / skin joints / lights / shadows
 */

export const SURFACE_EVAL_HOOK_MARKER = 'const FORGEAX_SURFACE_EVAL_HOOK_SENTINEL: u32 = 0u;';

export type SurfaceUniformKind = 'f32' | 'vec2' | 'vec3' | 'vec4' | 'mat4';

export interface SurfaceUniformBinding {
  readonly name: string;
  readonly kind: SurfaceUniformKind;
  /** Byte offset inside the packed `@group(1)` MaterialUBO. */
  readonly byteOffset: number;
  /** Optional external source pointer for dynamic sync (e.g. UniformNode or ECS live param). */
  readonly dynamic?: boolean;
}

export interface SurfaceTextureBinding {
  readonly name: string;
  /** Binding slot inside `@group(1)`. */
  readonly textureBinding: number;
  readonly samplerBinding: number;
  readonly dimension?: '2d' | '2d-array' | 'cube' | '3d';
}

export interface SurfaceShaderDescriptor {
  readonly key: string;
  /**
   * WGSL snippet providing `fn eval_surface(in_v: SurfaceVertexInput) -> SurfaceOutput`
   * and optional helper declarations / `@group(1)` material bindings.
   */
  readonly evalSurfaceWgsl: string;
  readonly evalVertexOffsetWgsl?: string;
  readonly uniforms: readonly SurfaceUniformBinding[];
  readonly textures: readonly SurfaceTextureBinding[];
  readonly unlit?: boolean;
  readonly toneMapped?: boolean;
}

export interface CompiledSurfaceModule {
  readonly cacheKey: string;
  readonly wgsl: string;
  readonly uniformByteLength: number;
  readonly dynamicUniformIndices: readonly number[];
}

function alignUp(value: number, align: number): number {
  return (value + align - 1) & ~(align - 1);
}

export function uniformKindByteSize(kind: SurfaceUniformKind): number {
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

/** Deterministic FNV-1a 32-bit fingerprint for lightweight disk/memory shader caching. */
export function fingerprintSurfaceDescriptor(desc: SurfaceShaderDescriptor): string {
  let h = 0x811c_9dc5;
  const mix = (s: string): void => {
    for (let i = 0; i < s.length; i += 1) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x0100_0193);
    }
  };
  mix(desc.key);
  mix('|');
  mix(desc.evalSurfaceWgsl);
  if (desc.evalVertexOffsetWgsl) {
    mix('|v:');
    mix(desc.evalVertexOffsetWgsl);
  }
  mix(desc.unlit ? '|u1' : '|u0');
  mix(desc.toneMapped === false ? '|t0' : '|t1');
  return `${desc.key}#${(h >>> 0).toString(16).padStart(8, '0')}`;
}

/**
 * Links a frontend-provided `eval_surface()` WGSL snippet into the canonical
 * `packages/shader/src/surface-host.wgsl` template with zero custom IR.
 */
export function compileSurfaceWgslModule(
  hostWgsl: string,
  desc: SurfaceShaderDescriptor,
): CompiledSurfaceModule {
  const hookIdx = hostWgsl.indexOf(SURFACE_EVAL_HOOK_MARKER);
  if (hookIdx < 0) {
    throw new Error(`Surface host WGSL is missing hook marker "${SURFACE_EVAL_HOOK_MARKER}"`);
  }
  const injected = [desc.evalVertexOffsetWgsl ?? '', desc.evalSurfaceWgsl]
    .filter((s) => s.length > 0)
    .join('\n\n');

  const wgsl = `${hostWgsl.slice(0, hookIdx)}${injected}${hostWgsl.slice(
    hookIdx + SURFACE_EVAL_HOOK_MARKER.length,
  )}`;

  let maxEnd = 0;
  const dynamicUniformIndices: number[] = [];
  for (let i = 0; i < desc.uniforms.length; i += 1) {
    const u = desc.uniforms[i];
    if (u === undefined) continue;
    const end = u.byteOffset + uniformKindByteSize(u.kind);
    if (end > maxEnd) maxEnd = end;
    if (u.dynamic) dynamicUniformIndices.push(i);
  }

  return {
    cacheKey: fingerprintSurfaceDescriptor(desc),
    wgsl,
    uniformByteLength: alignUp(maxEnd, 16),
    dynamicUniformIndices,
  };
}

export {
  buildStandardPbrIblSnippets,
  buildStandardPbrPhysicalFinishWgsl,
  buildStandardPbrReflectionSetupWgsl,
  buildStandardPbrSampleBlocks,
  type StandardPbrSkipSamplesSpec,
} from '@forgeax/engine-shader';
