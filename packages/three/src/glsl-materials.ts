import {
  type MaterialRootAsset,
  type MaterialValue,
  standardMaterialParameters,
  standardSurfaceParameters,
} from '@forgeax/engine-types';
import type { Camera, Material, ShaderMaterial, Texture } from 'three/src/Three.Core.js';
import {
  isShaderMaterial,
  shaderMaterialAsset,
  shaderMaterialProgramKey,
  shaderMaterialSamplers,
  shaderMaterialValues,
  type ThreeGlslMaterialProgram,
  translateShaderMaterial,
} from './glsl-material';
import {
  compileHookedShader,
  type HookedMaterial,
  hasCompileHook,
  hookedProgramKey,
  stockSamplers,
  type ThreeStockShader,
  translateHookedStandard,
} from './glsl-stock';
import { projectMaterial, projectSurfaceState, type SupportedMaterial } from './material';
import { isTargetTexture } from './render-targets';

type Uniforms = Readonly<Record<string, { readonly value: unknown } | undefined>>;
type Bind = (material: MaterialRootAsset) => MaterialRootAsset;

interface ProgramEntry {
  program?: ThreeGlslMaterialProgram;
  bind?: Bind;
  error?: unknown;
}

/** A material whose GLSL program the material compiler has admitted. */
export interface ReadyGlslMaterial {
  readonly program: ThreeGlslMaterialProgram;
  /** The uniform values the program reads: the material's own, or its hooked program's. */
  readonly uniforms: Uniforms;
  /** The sampler uniforms and the textures they hold now. */
  readonly samplers: [string, Texture][];
  /** The native material for these parameter values, bound to the compiled program. */
  readonly asset: (values: Readonly<Record<string, MaterialValue>>) => MaterialRootAsset;
}

/** A GLSL-authored material: a `ShaderMaterial`, or a standard material with `onBeforeCompile`. */
export function isGlslMaterial(material: Material): material is ShaderMaterial | HookedMaterial {
  return isShaderMaterial(material) || hasCompileHook(material);
}

/**
 * The hooked program as the native Standard material with the program as its
 * Surface. The stock projection supplies passes, render state and the
 * Standard parameters; a deferred resolve has no step for `finish_surface`.
 */
export function standardSurfaceAsset(
  program: Pick<ThreeGlslMaterialProgram, 'module' | 'parameters'>,
  material: HookedMaterial,
  values: Readonly<Record<string, MaterialValue>>,
): MaterialRootAsset {
  const base = projectMaterial(material as SupportedMaterial, {}).unwrap() as MaterialRootAsset;
  return {
    ...base,
    parameters: standardSurfaceParameters([
      ...(base.parameters ?? standardMaterialParameters(new Set(Object.keys(base.values ?? {})))),
      ...program.parameters,
    ]),
    passes: (base.passes ?? [])
      .filter((pass) => pass.name !== 'deferred')
      .map((pass) => ({
        ...pass,
        program: {
          ...pass.program,
          moduleSlots: { ...pass.program.moduleSlots, surface: program.module },
        },
      })) as unknown as NonNullable<MaterialRootAsset['passes']>,
    values: { ...base.values, ...values },
  };
}

function samplerSignature(uniforms: Uniforms): string {
  let signature = '';
  for (const name in uniforms) {
    const value: unknown = uniforms[name]?.value;
    if (value !== null && typeof value === 'object' && 'isTexture' in value)
      signature += `${name}:${isTargetTexture(value as Texture) ? 1 : 0};`;
  }
  return signature;
}

/** The single owner of a renderer's GLSL material programs and their uniform state. */
export class ThreeGlslMaterials {
  private readonly programs = new Map<string, ProgramEntry>();
  /** The programs a material last resolved to, by variant, valid while its version and samplers stand. */
  private readonly resolved = new WeakMap<
    Material,
    { readonly version: number; readonly samplers: string; readonly keys: Map<string, string> }
  >();
  /** The r187 program each hooked material's `onBeforeCompile` last produced. */
  private readonly hooks = new WeakMap<
    HookedMaterial,
    {
      readonly version: number;
      readonly cacheKey: string;
      state?: { readonly shader: ThreeStockShader; readonly refresh: () => void };
      error?: unknown;
    }
  >();
  private readonly written = new WeakMap<
    Material,
    Map<string, { handle: number; bytes: Uint8Array; previous: Uint8Array | undefined }>
  >();

  constructor(
    private readonly prepare: (
      program: ThreeGlslMaterialProgram,
      template: MaterialRootAsset,
    ) => Promise<Bind>,
  ) {}

  /**
   * The material's program once it can draw. Translation and compilation run
   * off the frame, as r187 compiles a program in parallel: until they finish
   * this is `undefined` and the object is not drawn. A failure is thrown from
   * each frame that would draw the material. An `InstancedMesh` draws a
   * `ShaderMaterial` with r187's instanced program; a hooked material's
   * instances are applied by the native draw after its vertex stage.
   */
  program(
    material: ShaderMaterial | HookedMaterial,
    instanced = false,
  ): ReadyGlslMaterial | undefined {
    if (isShaderMaterial(material)) {
      const entry = this.entry(
        material,
        material.uniforms,
        instanced ? 'instanced' : '',
        () => shaderMaterialProgramKey(material, instanced),
        async (key) => {
          const program = await translateShaderMaterial(material, key, instanced);
          return { program, template: shaderMaterialAsset(program, {}, false, {}) };
        },
      );
      if (entry?.program === undefined || entry.bind === undefined) return undefined;
      const { program, bind } = entry;
      return {
        program,
        uniforms: material.uniforms,
        samplers: shaderMaterialSamplers(material, program.emptySamplers),
        asset: (values) =>
          bind(
            shaderMaterialAsset(
              program,
              projectSurfaceState(material).unwrap(),
              material.transparent,
              values,
            ),
          ),
      };
    }
    // As r187 does, run the hook once for each version of the material.
    const cacheKey = material.customProgramCacheKey();
    let hook = this.hooks.get(material);
    if (hook?.version !== material.version || hook.cacheKey !== cacheKey) {
      const created: NonNullable<typeof hook> = { version: material.version, cacheKey };
      hook = created;
      this.hooks.set(material, created);
      compileHookedShader(material).then(
        (state) => {
          created.state = state;
        },
        (error: unknown) => {
          created.error = error;
        },
      );
    }
    if (hook.error !== undefined) throw hook.error;
    if (hook.state === undefined) return undefined;
    const { shader, refresh } = hook.state;
    refresh();
    const entry = this.entry(
      material,
      shader.uniforms,
      '',
      () => hookedProgramKey(material, shader),
      async (key) => {
        const program = await translateHookedStandard(material, shader, key);
        return { program, template: standardSurfaceAsset(program, material, {}) };
      },
    );
    if (entry?.program === undefined || entry.bind === undefined) return undefined;
    const { program, bind } = entry;
    return {
      program,
      uniforms: shader.uniforms,
      samplers: stockSamplers(shader),
      asset: (values) => bind(standardSurfaceAsset(program, material, values)),
    };
  }

  /** The shared program of a material's current source, started on first sight. */
  private entry(
    material: Material,
    uniforms: Uniforms,
    variant: string,
    hash: () => string,
    translate: (
      key: string,
    ) => Promise<{ program: ThreeGlslMaterialProgram; template: MaterialRootAsset }>,
  ): ProgramEntry | undefined {
    // As in Three, a program follows its material's version, not its source
    // text: the source is hashed once per version, never per frame.
    const samplers = samplerSignature(uniforms);
    let resolved = this.resolved.get(material);
    if (resolved?.version !== material.version || resolved.samplers !== samplers) {
      resolved = { version: material.version, samplers, keys: new Map() };
      this.resolved.set(material, resolved);
    }
    let key = resolved.keys.get(variant);
    if (key === undefined) {
      key = hash();
      resolved.keys.set(variant, key);
    }
    let entry = this.programs.get(key);
    if (entry === undefined) {
      const created: ProgramEntry = {};
      entry = created;
      this.programs.set(key, created);
      translate(key)
        .then(async ({ program, template }) => {
          const bind = await this.prepare(program, template);
          created.program = program;
          created.bind = bind;
        })
        .catch((error: unknown) => {
          created.error = error;
        });
    }
    if (entry.error !== undefined) throw entry.error;
    return entry;
  }

  /**
   * The parameter values to write for one published material this frame:
   * every parameter when `handle` is new for this material use, otherwise
   * only what changed since the last write.
   */
  values(
    ready: ReadyGlslMaterial,
    material: Material,
    variant: string,
    handle: number | undefined,
    camera: Camera,
    renderHeight: number,
  ): Record<string, MaterialValue> | undefined {
    const { program, uniforms } = ready;
    if (handle === undefined)
      return shaderMaterialValues(
        program,
        uniforms,
        camera,
        renderHeight,
        new Uint8Array(program.byteSize),
        undefined,
      );
    let variants = this.written.get(material);
    if (variants === undefined) {
      variants = new Map();
      this.written.set(material, variants);
    }
    let state = variants.get(variant);
    if (state === undefined || state.handle !== handle || state.bytes.length !== program.byteSize) {
      state = { handle, bytes: new Uint8Array(program.byteSize), previous: undefined };
      variants.set(variant, state);
    }
    const patch = shaderMaterialValues(
      program,
      uniforms,
      camera,
      renderHeight,
      state.bytes,
      state.previous,
    );
    state.previous ??= state.bytes.slice();
    return patch;
  }
}
