import { validateCookedMaterialRecord } from '@forgeax/engine-pack/material-cook';
import type { MaterialAsset, MaterialRootAsset, ShaderReflection } from '@forgeax/engine-types';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import LIGHT_FUNCTION_V1_WGSL from '../../../../shader/src/light-function_v1.wgsl?raw';
import LIGHT_FUNCTION_ATLAS_BAKE_WGSL from '../../../../shader/src/light-function-atlas-bake.wgsl?raw';
import LIGHT_FUNCTION_SCREEN_WGSL from '../../../../shader/src/light-function-screen.wgsl?raw';
import { type CompileOptions, compileShader } from '../../compile.js';
import { composeLightFunctionSource } from '../compose.js';
import { cookLightFunctionMaterial } from '../cook.js';
import {
  LIGHT_FUNCTION_ABI_MODULE,
  LIGHT_FUNCTION_BAKE_FORMAT_DEFINES,
  LIGHT_FUNCTION_FRAGMENT_ENTRY,
  LIGHT_FUNCTION_SCREEN_PASS_NAME,
  LIGHT_FUNCTION_SCREEN_TEMPLATE_MODULE,
  LIGHT_FUNCTION_TEMPLATE_MODULE,
  LIGHT_FUNCTION_VERTEX_ENTRY,
  lightFunctionAbiSource,
  lightFunctionBakePassName,
  reflectLightFunctionDynamic,
  validateLightFunctionDependency,
  validateLightFunctionSource,
} from '../light-function-contract.js';
import { captureMaterialSourceSnapshot, createMaterialPackCooker } from '../pack-cooker.js';
import { buildMaterialSourceCatalog } from '../source-catalog.js';

const bakeTemplateSource = LIGHT_FUNCTION_ATLAS_BAKE_WGSL;
const abiWgslSource = LIGHT_FUNCTION_V1_WGSL;

function catalogWith(
  project: ReadonlyArray<{ readonly path: string; readonly source: string }>,
  abiSource = abiWgslSource,
) {
  return buildMaterialSourceCatalog({
    engine: [
      { path: 'engine/light-function-atlas-bake.wgsl', source: bakeTemplateSource },
      { path: 'engine/light-function_v1.wgsl', source: abiSource },
    ],
    project,
  }).unwrap();
}

function spyCompileShader() {
  const calls: Array<{ readonly source: string; readonly options: CompileOptions }> = [];
  const compile: typeof compileShader = (source, options = {}) => {
    calls.push({ source, options });
    return compileShader(source, options);
  };
  return { compile, calls };
}

describe('Light Function WGSL contract validation', () => {
  it('accepts a compliant evaluate_light_function module and detects frameTime usage', () => {
    const staticSource = `#define_import_path demo::lf_static
#import forgeax_material::light_function_v1::{LightFunctionInput}
fn evaluate_light_function(input: LightFunctionInput) -> vec3<f32> {
  return vec3<f32>(input.uv, 1.0);
}`;
    const staticResult = validateLightFunctionSource({
      material: 'mat-static',
      pass: 'LightFunctionBake',
      source: staticSource,
      sourcePath: 'demo/lf_static.wgsl',
    });
    expect(staticResult).toEqual(
      ok({
        module: 'demo::lf_static',
        sourcePath: 'demo/lf_static.wgsl',
        exportName: 'evaluate_light_function',
        readsFrameTime: false,
      }),
    );

    const dynamicSource = `#define_import_path demo::lf_anim
#import forgeax_material::light_function_v1::{LightFunctionInput}
fn evaluate_light_function(input: LightFunctionInput) -> vec3f {
  let pulse = 0.5 + 0.5 * sin(input.frameTime * 2.0);
  return vec3f(pulse);
}`;
    const dynamicResult = validateLightFunctionSource({
      material: 'mat-anim',
      pass: 'LightFunctionBake',
      source: dynamicSource,
      sourcePath: 'demo/lf_anim.wgsl',
    });
    expect(dynamicResult.ok).toBe(true);
    if (dynamicResult.ok) expect(dynamicResult.value.readsFrameTime).toBe(true);
  });

  it('accepts comments and trailing commas in the entry signature while keeping arrow syntax', () => {
    const source = `#define_import_path demo::lf_formatted
fn evaluate_light_function(
  input: /* ABI */ LightFunctionInput,
) -> vec3 < f32 > { return vec3<f32>(input.uv, 1.0); }`;
    const request = {
      material: 'mat-formatted',
      pass: 'LightFunctionBake',
      source,
      sourcePath: 'demo/lf_formatted.wgsl',
    };
    expect(validateLightFunctionSource(request)).toMatchObject({ ok: true });
    expect(
      validateLightFunctionSource({ ...request, source: source.replace('->', '- >') }),
    ).toMatchObject({ ok: false, error: { code: 'material-light-function-abi-mismatch' } });
  });

  it('rejects missing, duplicate, or wrong-signature evaluate_light_function exports', () => {
    for (const source of [
      `#define_import_path demo::lf_missing\nfn helper() -> f32 { return 1.0; }`,
      `#define_import_path demo::lf_wrong_ret\nfn evaluate_light_function(input: LightFunctionInput) -> vec4<f32> { return vec4<f32>(1.0); }`,
      `#define_import_path demo::lf_wrong_arg\nfn evaluate_light_function(input: SurfaceInput) -> vec3<f32> { return vec3<f32>(1.0); }`,
      `#define_import_path demo::lf_dup
fn evaluate_light_function(input: LightFunctionInput) -> vec3<f32> { return vec3<f32>(1.0); }
fn evaluate_light_function(input: LightFunctionInput) -> vec3<f32> { return vec3<f32>(0.5); }`,
    ]) {
      const result = validateLightFunctionSource({
        material: 'bad-abi',
        pass: 'LightFunctionBake',
        source,
        sourcePath: 'demo/bad.wgsl',
      });
      expect(result).toMatchObject({
        ok: false,
        error: {
          code: 'material-light-function-abi-mismatch',
          detail: { slot: 'light_function', action: 'repair-light-function-export' },
        },
      });
    }
  });

  it.each([
    ['@fragment entry', '@fragment fn extra() {}', 'fragment-entry'],
    ['@vertex entry', '@vertex fn extra() {}', 'vertex-entry'],
    ['@compute entry', '@compute @workgroup_size(1) fn extra() {}', 'compute-entry'],
    [
      '@group/@binding resource',
      '@group(0) @binding(5) var<uniform> sneaky: f32;',
      'resource-binding',
    ],
    ['engine fs_main', 'fn fs_main() {}', 'engine-entry'],
    ['sceneDepth identifier', 'let d = sceneDepth;', 'scene-depth'],
    ['scene_depth import', '#import forgeax_material::scene_depth::{sceneDepth}', 'scene-depth'],
    ['GBuffer identifier', 'let g = gbufferAlbedo;', 'gbuffer'],
    ['worldPosition identifier', 'let p = worldPosition;', 'world-position'],
    ['positionWS identifier', 'let p = positionWS;', 'world-position'],
  ] as const)('rejects forbidden interface: %s', (_label, snippet, expectedInterface) => {
    const source = `#define_import_path demo::lf_forbidden
${snippet}
fn evaluate_light_function(input: LightFunctionInput) -> vec3<f32> {
  return vec3<f32>(input.uv, 1.0);
}`;
    const result = validateLightFunctionSource({
      material: 'forbidden-mat',
      pass: 'LightFunctionBake',
      source,
      sourcePath: 'demo/forbidden.wgsl',
    });
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'material-light-function-forbidden-interface',
        detail: {
          code: 'material-light-function-forbidden-interface',
          slot: 'light_function',
          interface: expectedInterface,
          action: 'remove-forbidden-interface',
        },
      },
    });
  });

  it('rejects forbidden interfaces inside imported helper dependencies', () => {
    const helper = `#define_import_path demo::lf_helper
fn bad_helper() -> vec3<f32> { return worldPosition; }`;
    const depCheck = validateLightFunctionDependency({
      material: 'mat-helper',
      pass: 'LightFunctionBake',
      source: helper,
      sourcePath: 'demo/lf_helper.wgsl',
    });
    expect(depCheck).toMatchObject({
      ok: false,
      error: {
        code: 'material-light-function-forbidden-interface',
        detail: { interface: 'world-position' },
      },
    });

    const author = `#define_import_path demo::lf_with_bad_helper
#import demo::lf_helper::{bad_helper}
#import forgeax_material::light_function_v1::{LightFunctionInput}
fn evaluate_light_function(input: LightFunctionInput) -> vec3<f32> {
  return bad_helper() * input.uv.x;
}`;
    const composed = composeLightFunctionSource({
      material: 'mat-helper',
      lightFunctionModule: 'demo::lf_with_bad_helper',
      sources: catalogWith([
        { path: 'demo/lf_helper.wgsl', source: helper },
        { path: 'demo/lf_with_bad_helper.wgsl', source: author },
      ]),
    });
    expect(composed).toMatchObject({
      ok: false,
      error: {
        code: 'material-light-function-forbidden-interface',
        detail: { interface: 'world-position' },
      },
    });
  });

  it('ignores forbidden words inside WGSL comments', () => {
    const commented = `#define_import_path demo::lf_commented
// Never read sceneDepth, GBuffer, or worldPosition here!
/* @fragment @group(0) @binding(0) fn fs_main() {} */
fn evaluate_light_function(input: LightFunctionInput) -> vec3<f32> {
  return vec3<f32>(input.uv, 1.0);
}`;
    expect(
      validateLightFunctionSource({
        material: 'comment-mat',
        pass: 'LightFunctionBake',
        source: commented,
        sourcePath: 'demo/commented.wgsl',
      }).ok,
    ).toBe(true);
  });
});

describe('Light Function composition and 3-variant cooking', () => {
  it('composes authored WGSL into the real light-function-atlas-bake template', () => {
    const author = `#define_import_path demo::lf_radial
#import forgeax_material::light_function_v1::{LightFunctionInput}
#import forgeax_material::parameters::{material}
fn evaluate_light_function(input: LightFunctionInput) -> vec3<f32> {
  let d = length(input.uv - vec2<f32>(0.5));
  return vec3<f32>(saturate(1.0 - d * 2.0)) * material.intensity;
}`;
    const composed = composeLightFunctionSource({
      material: 'mat-radial',
      lightFunctionModule: 'demo::lf_radial',
      sources: catalogWith([{ path: 'demo/lf_radial.wgsl', source: author }]),
      generatedParameters:
        '#define_import_path forgeax_material::parameters\nstruct MaterialParameters { intensity: f32, }\n@group(1) @binding(0) var<uniform> material: MaterialParameters;\n',
    });
    expect(composed.ok).toBe(true);
    if (!composed.ok) return;
    expect(composed.value.templateModule).toBe(LIGHT_FUNCTION_TEMPLATE_MODULE);
    expect(composed.value.lightFunctionModule).toBe('demo::lf_radial');
    expect(composed.value.source).toContain('struct LightFunctionInput');
    expect(composed.value.source).toContain('fn evaluate_light_function');
    expect(composed.value.source).toContain('fn vs_main');
    expect(composed.value.source).toContain('fn fs_main');
    expect(composed.value.source).not.toContain('#pragma material_slot');
    expect(composed.value.sourceClosure).toEqual(
      [
        LIGHT_FUNCTION_TEMPLATE_MODULE,
        LIGHT_FUNCTION_ABI_MODULE,
        'forgeax_material::parameters',
        'demo::lf_radial',
      ].sort(),
    );
    expect(lightFunctionAbiSource()).toContain('struct LightFunctionInput');
  });

  it('checks the ordered ABI fields while allowing normal WGSL whitespace and comments', () => {
    const source = `#define_import_path demo::lf_abi
#import forgeax_material::light_function_v1::{LightFunctionInput}
fn evaluate_light_function(input: LightFunctionInput) -> vec3<f32> {
  return vec3<f32>(input.uv, 1.0);
}`;
    const canonical = lightFunctionAbiSource();
    const composeWithAbi = (abiSource: string) =>
      composeLightFunctionSource({
        material: 'mat-abi',
        lightFunctionModule: 'demo::lf_abi',
        sources: catalogWith([{ path: 'demo/lf_abi.wgsl', source }], abiSource),
      });
    expect(
      composeWithAbi(canonical.replace('uv: vec2<f32>,', 'uv: vec2< /* UV */ f32 >,')),
    ).toMatchObject({ ok: true });
    expect(
      composeWithAbi(
        canonical.replace(
          'uv: vec2<f32>,\n  lightVector: vec3<f32>,',
          'lightVector: vec3<f32>,\n  uv: vec2<f32>,',
        ),
      ),
    ).toMatchObject({ ok: false, error: { code: 'material-light-function-abi-mismatch' } });
    expect(composeWithAbi(canonical.replace('uv: vec2<f32>,', 'uv: vec3<f32>,'))).toMatchObject({
      ok: false,
      error: { code: 'material-light-function-abi-mismatch' },
    });
    expect(
      composeWithAbi(
        canonical.replace('texelSize: vec2<f32>,', 'texelSize: vec2<f32>, extra: f32,'),
      ),
    ).toMatchObject({ ok: false, error: { code: 'material-light-function-abi-mismatch' } });
  });

  it('cooks all 3 Atlas bake variants through real Naga and reflects isDynamic', async () => {
    const staticAuthor = `#define_import_path demo::lf_gobo
#import forgeax_material::light_function_v1::{LightFunctionInput}
#import forgeax_material::parameters::{material}
fn evaluate_light_function(input: LightFunctionInput) -> vec3<f32> {
  return vec3<f32>(input.uv, 0.5) * material.intensity;
}`;
    const root: MaterialRootAsset = {
      kind: 'material',
      domain: 'light-function',
      lightFunction: { module: 'demo::lf_gobo' },
      parameters: [{ name: 'intensity', type: 'f32', default: 1.0 }],
      values: { intensity: 1.0 },
    };
    const micChild: MaterialAsset = {
      ...root,
      values: { ...root.values, intensity: 2.0 },
    };
    const spyStatic = spyCompileShader();
    const cookedStatic = await cookLightFunctionMaterial(
      {
        material: 'mic-gobo',
        table: { 'root-gobo': root, 'mic-gobo': micChild },
        sources: catalogWith([{ path: 'demo/lf_gobo.wgsl', source: staticAuthor }]),
      },
      spyStatic.compile,
    );
    expect(cookedStatic.ok).toBe(true);
    if (!cookedStatic.ok) return;

    expect(cookedStatic.value.isDynamic).toBe(false);
    expect(cookedStatic.value.readsFrameTime).toBe(false);
    expect(cookedStatic.value.usesExternalTexture).toBe(false);
    expect(cookedStatic.value.resolved.asset.domain).toBe('light-function');
    expect(cookedStatic.value.resolved.asset.values).toEqual({ intensity: 2.0 });
    expect(Object.keys(cookedStatic.value.variants)).toEqual([
      'rgba8unorm',
      'r8unorm',
      'rgba16float',
    ]);
    expect(spyStatic.calls).toHaveLength(3);
    for (const [index, format, expectedDefines, variant] of [
      [
        0,
        'rgba8unorm',
        LIGHT_FUNCTION_BAKE_FORMAT_DEFINES.rgba8unorm,
        cookedStatic.value.variants.rgba8unorm,
      ],
      [
        1,
        'r8unorm',
        LIGHT_FUNCTION_BAKE_FORMAT_DEFINES.r8unorm,
        cookedStatic.value.variants.r8unorm,
      ],
      [
        2,
        'rgba16float',
        LIGHT_FUNCTION_BAKE_FORMAT_DEFINES.rgba16float,
        cookedStatic.value.variants.rgba16float,
      ],
    ] as const) {
      expect(spyStatic.calls[index]?.options.defines).toEqual(expectedDefines);
      expect(spyStatic.calls[index]?.options.renderEntries).toEqual({
        vertex: LIGHT_FUNCTION_VERTEX_ENTRY,
        fragment: LIGHT_FUNCTION_FRAGMENT_ENTRY,
        colorFormats: [format],
      });
      expect(variant.format).toBe(format);
      expect(variant.compile.wgsl).toContain('fn fs_main');
    }

    // Dynamic via frameTime
    const animAuthor = `#define_import_path demo::lf_clouds
#import forgeax_material::light_function_v1::{LightFunctionInput}
fn evaluate_light_function(input: LightFunctionInput) -> vec3<f32> {
  return vec3<f32>(0.5 + 0.5 * sin(input.uv.x + input.frameTime));
}`;
    const animRoot: MaterialRootAsset = {
      kind: 'material',
      domain: 'light-function',
      lightFunction: { module: 'demo::lf_clouds' },
    };
    const cookedAnim = await cookLightFunctionMaterial({
      material: 'anim-mat',
      table: { 'anim-mat': animRoot },
      sources: catalogWith([{ path: 'demo/lf_clouds.wgsl', source: animAuthor }]),
    });
    expect(cookedAnim.ok).toBe(true);
    if (cookedAnim.ok) {
      expect(cookedAnim.value.isDynamic).toBe(true);
      expect(cookedAnim.value.readsFrameTime).toBe(true);
      expect(cookedAnim.value.usesExternalTexture).toBe(false);
    }

    // Dynamic via texture_external (video)
    const videoAuthor = `#define_import_path demo::lf_video
#import forgeax_material::light_function_v1::{LightFunctionInput}
#import forgeax_material::parameters::{videoTex, videoTex_sampler}
fn evaluate_light_function(input: LightFunctionInput) -> vec3<f32> {
  return textureSampleBaseClampToEdge(videoTex, videoTex_sampler, input.uv).rgb;
}`;
    const videoRoot: MaterialRootAsset = {
      kind: 'material',
      domain: 'light-function',
      lightFunction: { module: 'demo::lf_video' },
      parameters: [{ name: 'videoTex', type: 'texture_external' }],
    };
    const cookedVideo = await cookLightFunctionMaterial({
      material: 'video-mat',
      table: { 'video-mat': videoRoot },
      sources: catalogWith([{ path: 'demo/lf_video.wgsl', source: videoAuthor }]),
    });
    expect(cookedVideo.ok).toBe(true);
    if (cookedVideo.ok) {
      expect(cookedVideo.value.isDynamic).toBe(true);
      expect(cookedVideo.value.readsFrameTime).toBe(false);
      expect(cookedVideo.value.usesExternalTexture).toBe(true);
    }

    // Native texture_cube sampling via input.lightVector
    const cubeAuthor = `#define_import_path demo::lf_cube
#import forgeax_material::light_function_v1::{LightFunctionInput}
#import forgeax_material::parameters::{lanternCube, lanternCube_sampler}
fn evaluate_light_function(input: LightFunctionInput) -> vec3<f32> {
  return textureSample(lanternCube, lanternCube_sampler, input.lightVector).rgb;
}`;
    const cubeRoot: MaterialRootAsset = {
      kind: 'material',
      domain: 'light-function',
      lightFunction: { module: 'demo::lf_cube' },
      parameters: [{ name: 'lanternCube', type: 'texture_cube' }],
    };
    const cookedCube = await cookLightFunctionMaterial({
      material: 'cube-mat',
      table: { 'cube-mat': cubeRoot },
      sources: catalogWith([{ path: 'demo/lf_cube.wgsl', source: cubeAuthor }]),
    });
    expect(cookedCube.ok).toBe(true);
    if (cookedCube.ok) {
      expect(cookedCube.value.isDynamic).toBe(false);
      expect(cookedCube.value.variants.rgba8unorm.compile.reflection.boundGlobals).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            group: 1,
            resourceKind: 'texture',
            viewDimension: 'cube',
          }),
        ]),
      );
    }

    // Reflection helper direct unit check for external texture
    const videoReflection: ShaderReflection = {
      schemaVersion: 'shader-reflection/3',
      uvSetCount: 0,
      boundGlobals: [
        {
          group: 1,
          binding: 0,
          name: 'videoTex',
          addressSpace: 'handle',
          resourceKind: 'texture',
          textureClass: 'external',
          viewDimension: '2d',
          sampleType: 'float',
          visibility: 2,
        },
      ],
    };
    expect(reflectLightFunctionDynamic(videoReflection, { sourceReadsFrameTime: false })).toEqual({
      isDynamic: true,
      readsFrameTime: false,
      usesExternalTexture: true,
    });
  });

  it('fails cook with material-light-function-contract-invalid on surface+lightFunction conflict', async () => {
    const spy = spyCompileShader();
    const conflict = await cookLightFunctionMaterial(
      {
        material: 'bad-mat',
        table: {
          'bad-mat': {
            kind: 'material',
            domain: 'light-function',
            surface: { model: 'standard', module: 'demo::surf' },
            lightFunction: { module: 'demo::lf' },
          },
        },
        sources: catalogWith([]),
      },
      spy.compile,
    );
    expect(conflict).toMatchObject({
      ok: false,
      error: {
        code: 'material-light-function-contract-invalid',
        detail: { reason: 'surface-conflict' },
      },
    });
    expect(spy.calls).toHaveLength(0);
  });

  it('fails cook with unsupported-domain when lightFunction lacks domain or uses a non-light-function domain', async () => {
    const spy = spyCompileShader();
    const missingDomain = await cookLightFunctionMaterial(
      {
        material: 'missing-domain-mat',
        table: {
          'missing-domain-mat': {
            kind: 'material',
            lightFunction: { module: 'demo::lf' },
          },
        },
        sources: catalogWith([]),
      },
      spy.compile,
    );
    expect(missingDomain).toMatchObject({
      ok: false,
      error: {
        code: 'material-light-function-contract-invalid',
        detail: { reason: 'unsupported-domain' },
      },
    });

    const wrongDomain = await cookLightFunctionMaterial(
      {
        material: 'wrong-domain-mat',
        table: {
          'wrong-domain-mat': {
            kind: 'material',
            domain: 'decal',
          },
        },
        sources: catalogWith([]),
      },
      spy.compile,
    );
    expect(wrongDomain).toMatchObject({
      ok: false,
      error: {
        code: 'material-light-function-contract-invalid',
        detail: { reason: 'unsupported-domain' },
      },
    });
    expect(spy.calls).toHaveLength(0);
  });

  it('fails cook with invalid-declaration when domain is light-function without lightFunction declaration', async () => {
    const spy = spyCompileShader();
    const missingDeclaration = await cookLightFunctionMaterial(
      {
        material: 'missing-decl-mat',
        table: {
          'missing-decl-mat': {
            kind: 'material',
            domain: 'light-function',
          },
        },
        sources: catalogWith([]),
      },
      spy.compile,
    );
    expect(missingDeclaration).toMatchObject({
      ok: false,
      error: {
        code: 'material-light-function-contract-invalid',
        detail: { reason: 'invalid-declaration' },
      },
    });
    expect(spy.calls).toHaveLength(0);
  });

  it('cooks root and MIC child Light Function materials through createMaterialPackCooker', async () => {
    const baseSnapshot = await captureMaterialSourceSnapshot([]);
    const wgslPath = 'demo/lf_pack_test.wgsl';
    const wgslSource = `#define_import_path demo::lf_pack_test
#import forgeax_material::light_function_v1::{LightFunctionInput}
#import forgeax_material::parameters::{material, maskTex, maskTex_sampler}
fn evaluate_light_function(input: LightFunctionInput) -> vec3<f32> {
  let mask = textureSample(maskTex, maskTex_sampler, input.uv).rgb;
  return mask * material.gain;
}
`;
    const textureGuid = '019f0000-0000-7000-8000-000000000010';
    const rootGuid = '019f0000-0000-7000-8000-000000000011';
    const micGuid = '019f0000-0000-7000-8000-000000000012';
    const root: MaterialRootAsset = {
      kind: 'material',
      domain: 'light-function',
      lightFunction: { module: 'demo::lf_pack_test' },
      parameters: [
        { name: 'gain', type: 'f32', default: 1.0 },
        { name: 'maskTex', type: 'texture' },
      ],
      values: { gain: 1.0, maskTex: textureGuid },
    };
    const mic: MaterialAsset = {
      ...root,
      values: { ...root.values, gain: 2.5 },
    };
    const cooker = createMaterialPackCooker([], {
      sourceSnapshot: {
        ...baseSnapshot,
        project: [
          ...baseSnapshot.project,
          { path: wgslPath, source: wgslSource, moduleId: 'demo::lf_pack_test' },
        ],
        identity: `${baseSnapshot.identity}:lf-pack-test`,
      },
    });
    const cookedMic = await cooker.cook({
      guid: micGuid,
      source: mic,
      table: { [rootGuid]: root, [micGuid]: mic },
    });
    const cookedRecord = (cookedMic.payload as { cooked: unknown }).cooked;
    const validated = validateCookedMaterialRecord(cookedRecord);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;

    expect(validated.value.resolved.domain).toBe('light-function');
    expect(validated.value.resolved.lightFunction).toEqual({ module: 'demo::lf_pack_test' });
    expect(validated.value.resolved.values).toEqual({ gain: 2.5, maskTex: textureGuid });
    expect(validated.value.resolved.passes.map((pass) => pass.name)).toEqual([
      lightFunctionBakePassName('rgba8unorm'),
      lightFunctionBakePassName('r8unorm'),
      lightFunctionBakePassName('rgba16float'),
      LIGHT_FUNCTION_SCREEN_PASS_NAME,
    ]);
    expect(validated.value.programs).toHaveLength(4);
    expect(Object.keys(cookedMic.artifacts)).toHaveLength(4);
    expect(cookedMic.refs).toEqual(expect.arrayContaining([textureGuid]));
    expect(validated.value.refs.modules).toContain('demo::lf_pack_test');
    expect(validated.value.refs.modules).toContain(LIGHT_FUNCTION_SCREEN_TEMPLATE_MODULE);
    expect(cookedMic.sourceDependencies?.some((dep) => dep.endsWith('lf_pack_test.wgsl'))).toBe(
      true,
    );

    const screenCatalog = buildMaterialSourceCatalog({
      engine: [
        { path: 'engine/light-function-atlas-bake.wgsl', source: LIGHT_FUNCTION_ATLAS_BAKE_WGSL },
        { path: 'engine/light-function-screen.wgsl', source: LIGHT_FUNCTION_SCREEN_WGSL },
        { path: 'engine/light-function_v1.wgsl', source: LIGHT_FUNCTION_V1_WGSL },
      ],
      project: [{ path: wgslPath, source: wgslSource }],
    }).unwrap();
    const cookedWithScreen = await cookLightFunctionMaterial({
      material: rootGuid,
      table: { [rootGuid]: root },
      sources: screenCatalog,
    });
    expect(cookedWithScreen.ok).toBe(true);
    if (cookedWithScreen.ok) {
      expect(cookedWithScreen.value.screenVariant).toBeDefined();
      expect(cookedWithScreen.value.screenVariant?.compile.wgsl).toContain('t_scene_depth');
    }

    await expect(
      cooker.cook({
        guid: '019f0000-0000-7000-8000-000000000013',
        source: {
          kind: 'material',
          lightFunction: { module: 'demo::lf_pack_test' },
        },
      }),
    ).rejects.toMatchObject({
      code: 'material-light-function-contract-invalid',
      detail: { reason: 'unsupported-domain' },
    });

    await expect(
      cooker.cook({
        guid: '019f0000-0000-7000-8000-000000000014',
        source: {
          kind: 'material',
          domain: 'light-function',
        },
      }),
    ).rejects.toMatchObject({
      code: 'material-light-function-contract-invalid',
      detail: { reason: 'invalid-declaration' },
    });
  });
});
