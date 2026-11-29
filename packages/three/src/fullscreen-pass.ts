import type { RenderFeature, RenderFeaturePlan } from '@forgeax/engine-render';
import { ok, sha256 } from '@forgeax/engine-types';
import { Pass } from 'three/examples/jsm/postprocessing/Pass.js';
import type { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import type { ShaderMaterial } from 'three/src/Three.Core.js';
import { invalidError, unsupportedError } from './compatibility-error';
import { assembleThreeGlsl, writeThreeUniforms } from './glsl-program';
import { threeFullscreenPass } from './post-processing';

export interface ThreeFullscreenProgram {
  /** Stable build identity. WGSL uses vs_main/fs_main and the native fullscreen bindings. */
  readonly identity: string;
  readonly source: string;
  /** Optional digest of the original LF-normalized fragment source. */
  readonly sourceDigest?: string;
  readonly uniformWords: number;
  readonly uniforms: readonly {
    readonly name: string;
    readonly offset: number;
    readonly width: 1 | 2 | 3 | 4;
  }[];
}

/** A cooked color-only pass. The composer supplies the preceding HDR texture. */
export class ThreeFullscreenPass extends Pass {
  readonly [threeFullscreenPass] = true;
  readonly fragmentShader: string;
  readonly vertexShader: string;

  constructor(
    readonly material: ShaderMaterial,
    readonly program: ThreeFullscreenProgram,
  ) {
    super();
    this.fragmentShader = material.fragmentShader;
    this.vertexShader = material.vertexShader;
    if (
      program.sourceDigest !== undefined &&
      sha256(this.fragmentShader.replaceAll('\r\n', '\n')) !== program.sourceDigest
    )
      throw invalidError('ThreeFullscreenPass fragment does not match the cooked program');
  }

  override render(): never {
    throw unsupportedError('ThreeFullscreenPass requires EffectComposer');
  }
}

/** Which side of the output transform a pass runs on: linear HDR, or display-encoded. */
export type ThreeFullscreenStage = 'before-output' | 'after-output';

/** One enabled fullscreen pass of a composer frame, in composer order. */
export interface ThreeFullscreenEntry {
  readonly pass: ThreeFullscreenPass | ShaderPass;
  readonly stage: ThreeFullscreenStage;
}

interface Program {
  readonly name: string;
  readonly source: string;
  readonly byteSize: number;
  /** Write the material's current uniform values into the program's block. */
  readonly write: (material: ShaderMaterial, bytes: Uint8Array, renderHeight: number) => void;
}

/** One planned program of the frame; plain data, so a plan needs no producer state. */
interface ActiveProgram {
  readonly name: string;
  readonly source: string;
  readonly stage: ThreeFullscreenStage;
  readonly bytes: Uint8Array;
}

/** Translated programs retained by one renderer; the least recently used retires first. */
const TRANSLATED_PROGRAM_LIMIT = 32;

/** Block member the compiler adds for `gl_FragCoord`; it holds the target height. */
const RENDER_HEIGHT = 'three_renderHeight';
/** What r187's FullScreenQuad camera supplies to the built-in fragment uniforms. */
const FULLSCREEN_CAMERA = {
  viewMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  cameraPosition: [0, 0, 0],
  isOrthographic: true,
};

function cookedProgram(program: ThreeFullscreenProgram, identities: Set<string>): Program {
  const { identity: name, source, uniforms, uniformWords } = program;
  if (
    !/^[a-zA-Z0-9._-]+$/.test(name) ||
    identities.has(name) ||
    !source ||
    !Number.isSafeInteger(uniformWords) ||
    uniformWords <= 0 ||
    uniformWords % 4 !== 0
  )
    throw invalidError('ThreeFullscreenProgram');
  const used = new Set<number>();
  for (const { name, width, offset } of uniforms) {
    if (
      !name ||
      !Number.isInteger(width) ||
      width < 1 ||
      width > 4 ||
      !Number.isInteger(offset) ||
      offset < 0 ||
      offset + width > uniformWords
    )
      throw invalidError('ThreeFullscreenProgram uniform layout');
    for (let word = offset; word < offset + width; word++) {
      if (used.has(word)) throw invalidError('ThreeFullscreenProgram overlapping uniforms');
      used.add(word);
    }
  }
  identities.add(name);
  // Snapshot the build-produced layout once.
  const layout = uniforms.map((uniform) => ({ ...uniform }));
  return {
    name,
    source,
    byteSize: uniformWords * 4,
    write: (material, bytes) => {
      const data = new Float32Array(bytes.buffer, bytes.byteOffset, uniformWords);
      for (const { name, offset, width } of layout) {
        const value: unknown = material.uniforms[name]?.value;
        const components =
          typeof value === 'number'
            ? [value]
            : Array.isArray(value)
              ? value
              : value != null &&
                  typeof value === 'object' &&
                  'toArray' in value &&
                  typeof value.toArray === 'function'
                ? value.toArray()
                : [];
        if (
          !Array.isArray(components) ||
          components.length !== width ||
          !components.every(
            (component: unknown) =>
              typeof component === 'number' && Number.isFinite(Math.fround(component)),
          )
        )
          throw invalidError(`ThreeFullscreenPass uniform ${name}`);
        data.set(components, offset);
      }
    },
  };
}

/**
 * Translate a ShaderPass into a native fullscreen program. Its fragment stage
 * is compiled as written. The native fullscreen triangle stands in for its
 * vertex stage, which is compiled only to learn the varyings it writes: the
 * fragment may read one `vec2` of them, and that one receives the fullscreen
 * coordinate with GLSL's bottom-left origin.
 */
async function translateProgram(pass: ShaderPass, name: string): Promise<Program> {
  const { material, textureID } = pass;
  const source = await assembleThreeGlsl({
    vertexShader: material.vertexShader,
    fragmentShader: material.fragmentShader,
    defines: material.defines,
    raw: 'isRawShaderMaterial' in material && material.isRawShaderMaterial === true,
    glsl3: material.glslVersion === '300 es',
    name: material.name,
  });
  const { translateGlslStage } = await import('@forgeax/engine-shader-compiler/program');
  const dialect = { group: 1, uniformBinding: 2, nextBinding: 3 };
  const vertex = await translateGlslStage(source.vertex, {
    stage: 'vertex',
    webgl: { ...dialect, inputLocations: { position: 0, normal: 1, uv: 2 } },
  });
  if (!vertex.ok) throw invalidError(`ShaderPass vertex shader: ${vertex.error.message}`);
  const fragment = await translateGlslStage(source.fragment, {
    stage: 'fragment',
    entryPoint: 'fs_main',
    webgl: {
      ...dialect,
      samplerBindings: { [textureID]: 0 },
      inputLocations: Object.fromEntries(
        vertex.value.interface
          .filter((variable) => !variable.input)
          .map((variable) => [variable.name, variable.location]),
      ),
      flippedSamplers: [textureID],
      renderHeightUniform: RENDER_HEIGHT,
    },
  });
  if (!fragment.ok) throw invalidError(`ShaderPass fragment shader: ${fragment.error.message}`);
  const { reflection, interface: variables, wgsl } = fragment.value;
  const inputs = variables.filter((variable) => variable.input);
  const coordinate = inputs[0];
  if (inputs.length > 1 || (coordinate !== undefined && coordinate.type !== 'vec2<f32>'))
    throw unsupportedError(
      `ShaderPass varyings ${inputs.map((variable) => variable.name).join(', ')}: the fullscreen triangle supplies one vec2 coordinate`,
    );
  const globals = reflection.boundGlobals.filter((global) => global.group === dialect.group);
  const foreign = globals.find(
    (global) => global.resourceKind === 'texture' && global.binding !== 0,
  );
  if (foreign !== undefined)
    throw unsupportedError(`ShaderPass sampler ${foreign.name}: only ${textureID} is bound`);
  const block = globals.find((global) => global.binding === dialect.uniformBinding);
  const members = block?.members ?? [];
  return {
    name,
    // GLSL fullscreen coordinates rise from the bottom-left corner of the target.
    source: `${wgsl}
struct ThreeFullscreenVertex {
  @builtin(position) position: vec4f,
  @location(${coordinate?.location ?? 0}) uv: vec2f,
}
@vertex fn vs_main(@builtin(vertex_index) index: u32) -> ThreeFullscreenVertex {
  let p = array<vec2f, 3>(vec2f(-1., -1.), vec2f(3., -1.), vec2f(-1., 3.))[index];
  return ThreeFullscreenVertex(vec4f(p, 0., 1.), (p + 1.) * 0.5);
}
`,
    byteSize: Math.ceil((block?.span ?? 0) / 16) * 16,
    write: (current, bytes, renderHeight) =>
      writeThreeUniforms(bytes, members, current.uniforms, {
        ...FULLSCREEN_CAMERA,
        [RENDER_HEIGHT]: renderHeight,
      }),
  };
}

/** The single owner of a renderer's fullscreen programs, cooked and translated. */
export class ThreeFullscreenPrograms {
  private readonly cooked = new Map<ThreeFullscreenProgram, Program>();
  private readonly translated = new Map<
    string,
    { program?: Program; error?: unknown; frame: number }
  >();
  /** The translation a pass last resolved to, valid while its material version stands. */
  private readonly resolved = new WeakMap<
    ShaderPass,
    { readonly version: number; readonly textureID: string; readonly key: string }
  >();
  private active: readonly ActiveProgram[] = [];
  private frame = 0;
  readonly features: readonly RenderFeature<unknown>[];

  constructor(programs: readonly ThreeFullscreenProgram[] = []) {
    const identities = new Set<string>();
    for (const program of programs) this.cooked.set(program, cookedProgram(program, identities));
    const feature: RenderFeature<readonly ActiveProgram[] | undefined> = {
      identity: 'forgeax-three::fullscreen',
      // Cooked programs are known at construction and prepared with the renderer.
      requiredFullscreenPostProcesses: [...this.cooked.values()].map(({ name, source }) => ({
        identity: `forgeax-three::fullscreen::${name}`,
        source,
      })),
      extract: () => ok(this.active.length === 0 ? undefined : this.active),
      plan: (active) =>
        ok<RenderFeaturePlan>({
          work:
            active === undefined
              ? []
              : [
                  {
                    scope: 'frame',
                    resources: active.map(({ name, source, stage, bytes }) => ({
                      kind: 'fullscreen-program' as const,
                      name,
                      source,
                      chain: true as const,
                      stage,
                      ...(bytes.byteLength === 0
                        ? {}
                        : {
                            params: {
                              byteSize: bytes.byteLength,
                              defaultValue: new Uint8Array(bytes.byteLength),
                            },
                            frameParams: bytes,
                          }),
                    })),
                    passes: [],
                  },
                ],
        }),
    };
    this.features = [feature];
  }

  private program(pass: ThreeFullscreenEntry['pass']): Program | undefined {
    if (threeFullscreenPass in pass) {
      const program = this.cooked.get(pass.program);
      if (program === undefined)
        throw unsupportedError(
          'ThreeFullscreenPass program must be registered in renderer options',
        );
      if (
        pass.material.fragmentShader !== pass.fragmentShader ||
        pass.material.vertexShader !== pass.vertexShader
      )
        throw invalidError('ThreeFullscreenPass shader changed after cook');
      if (pass.material.transparent || pass.material.depthTest || pass.material.depthWrite)
        throw unsupportedError('ThreeFullscreenPass requires a color-only replacement draw');
      return program;
    }
    // As in Three, a program follows its material's version, not its source text:
    // the source is hashed once per version, never per frame.
    const { material, textureID } = pass;
    let resolved = this.resolved.get(pass);
    if (resolved?.version !== material.version || resolved.textureID !== textureID) {
      const { vertexShader, fragmentShader, defines, glslVersion } = material;
      resolved = {
        version: material.version,
        textureID,
        key: sha256(
          JSON.stringify([vertexShader, fragmentShader, defines ?? {}, glslVersion, textureID]),
        ),
      };
      this.resolved.set(pass, resolved);
    }
    const { key } = resolved;
    let entry = this.translated.get(key);
    if (entry === undefined) {
      const created: { program?: Program; error?: unknown; frame: number } = { frame: this.frame };
      entry = created;
      this.translated.set(key, created);
      translateProgram(pass, `glsl-${key.slice(0, 16)}`).then(
        (program) => {
          created.program = program;
        },
        (error: unknown) => {
          created.error = error;
        },
      );
      for (const [stale, { frame }] of this.translated) {
        if (this.translated.size <= TRANSLATED_PROGRAM_LIMIT) break;
        if (frame !== this.frame) this.translated.delete(stale);
      }
    }
    entry.frame = this.frame;
    if (entry.error !== undefined) throw entry.error;
    return entry.program;
  }

  private readonly uniformBuffers = new Map<string, Uint8Array>();
  private readonly repeatCounts = new Map<string, number>();

  private scratchBytes(name: string, byteSize: number): Uint8Array {
    let buf = this.uniformBuffers.get(name);
    if (buf === undefined || buf.byteLength !== byteSize) {
      buf = new Uint8Array(byteSize);
      this.uniformBuffers.set(name, buf);
    }
    return buf;
  }

  /**
   * Publish the frame's passes in composer order with their current uniform
   * values. A pass joins the chain once its program exists, as the renderer
   * admits a new effect once its pipeline does; frames keep presenting until
   * then, and a program that fails to translate is thrown here.
   */
  select(entries: readonly ThreeFullscreenEntry[] | undefined, renderHeight: number): void {
    this.frame++;
    if (entries === undefined || entries.length === 0) {
      this.active = [];
      return;
    }
    this.repeatCounts.clear();
    const next: ActiveProgram[] = [];
    for (const { pass, stage } of entries) {
      const program = this.program(pass);
      if (program === undefined) continue;
      // The same program may run twice in one frame with different values.
      const repeat = this.repeatCounts.get(program.name) ?? 0;
      this.repeatCounts.set(program.name, repeat + 1);
      const name = repeat === 0 ? program.name : `${program.name}.${repeat}`;
      const bytes = this.scratchBytes(name, program.byteSize);
      program.write(pass.material, bytes, renderHeight);
      next.push({ name, source: program.source, stage, bytes });
    }
    this.active = next;
  }
}
