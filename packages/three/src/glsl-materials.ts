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

export interface ReadyGlslMaterial {
  readonly program: ThreeGlslMaterialProgram;
  readonly uniforms: Uniforms;
  readonly samplers: [string, Texture][];
  readonly asset: (values: Readonly<Record<string, MaterialValue>>) => MaterialRootAsset;
}

export function isGlslMaterial(material: Material): material is ShaderMaterial | HookedMaterial {
  return isShaderMaterial(material) || hasCompileHook(material);
}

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

export class ThreeGlslMaterials {
  private readonly programs = new Map<string, ProgramEntry>();
  private readonly resolved = new WeakMap<
    Material,
    { readonly version: number; readonly samplers: string; readonly keys: Map<string, string> }
  >();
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

  private entry(
    material: Material,
    uniforms: Uniforms,
    variant: string,
    hash: () => string,
    translate: (
      key: string,
    ) => Promise<{ program: ThreeGlslMaterialProgram; template: MaterialRootAsset }>,
  ): ProgramEntry | undefined {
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
