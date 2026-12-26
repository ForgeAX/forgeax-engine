import { describe, expect, it } from 'vitest';
import { projectShaderConditionals } from '../../../shader-compiler/src/conditionals';
import {
  composeShader,
  emit_reflection,
  parse,
  parseReflectionWire,
  validate,
} from '../../../shader-compiler/src/naga/index';
import commonSource from '../common.wgsl?raw';
import {
  isEngineMaterial,
  LIGHT_FUNCTION_ATLAS_BAKE_WGSL,
  LIGHT_FUNCTION_ATLAS_DEBUG_PIP_WGSL,
  LIGHT_FUNCTION_SCREEN_WGSL,
  LIGHT_FUNCTION_V1_WGSL,
} from '../index.js';
import { buildKernelDeferredLightingWgsl } from '../kernel/deferred-lighting-wgsl.js';
import lightingLightFunctionSource from '../lighting-light-function.wgsl?raw';
import lightingPunctualSource from '../lighting-punctual.wgsl?raw';
import singleLayerMediumSource from '../single-layer-medium.wgsl?raw';
import standardClusterSource from '../standard-cluster.wgsl?raw';
import standardLightingSource from '../standard-lighting.wgsl?raw';
import volumeInjectSource from '../volume/volume-inject.wgsl?raw';

function stripMaterialSlotPragmaLines(source: string): string {
  return source
    .split('\n')
    .filter((line) => {
      const trimmed = line.trimStart();
      if (!trimmed.startsWith('#pragma')) return true;
      const rest = trimmed.slice('#pragma'.length);
      if (rest.length === 0 || (rest[0] !== ' ' && rest[0] !== '\t')) return true;
      return !rest.trimStart().startsWith('material_slot');
    })
    .join('\n');
}

function stripAsciiWhitespace(source: string): string {
  let out = '';
  for (let index = 0; index < source.length; index++) {
    const ch = source[index];
    if (ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r') out += ch;
  }
  return out;
}

async function validateAndReflect(wgsl: string) {
  const parsed = await parse(wgsl);
  expect(parsed.ok, parsed.ok ? undefined : String(parsed.error)).toBe(true);
  const validated = await validate(parsed.unwrap());
  expect(validated.ok, validated.ok ? undefined : String(validated.error)).toBe(true);
  const module = validated.unwrap();
  try {
    const reflected = await emit_reflection(module, '{}');
    expect(reflected.ok, reflected.ok ? undefined : String(reflected.error)).toBe(true);
    return parseReflectionWire(reflected.unwrap());
  } finally {
    module.free();
  }
}

const MOCK_LIGHT_FUNCTION_IMPL = /* wgsl */ `
#define_import_path forgeax_material::slot::light_function
#import forgeax_material::light_function_v1::{LightFunctionInput}

fn evaluate_light_function(input : LightFunctionInput) -> vec3<f32> {
  let wave = 0.5 + 0.5 * sin(input.uv.x * 6.2831853 + input.frameTime);
  let pole = abs(input.lightVector.y);
  let detail = input.texelSize.x + input.texelSize.y;
  return vec3<f32>(wave, pole, saturate(detail));
}
`;

describe('Light Function Stage 1 WGSL modules and PCF bitmask', () => {
  it('masks DirectLightSlot.metadata.x PCF reads with & 0xffu so high-16-bit lfIndex never pollutes PCF', () => {
    const punctual = lightingPunctualSource;
    const volumeInject = volumeInjectSource;

    expect(punctual).toContain('max((metadata >> 8u) & 0xffu, 1u)');
    expect(stripAsciiWhitespace(punctual)).not.toContain('max(metadata>>8u,');

    expect(volumeInject).toContain('max((light.metadata.x >> 8u) & 0xffu, 1u)');
    expect(stripAsciiWhitespace(volumeInject)).not.toContain('max(light.metadata.x>>8u,');

    // Verify packed metadata.x with non-zero high 16 bits preserves kind and PCF kernel exactly.
    const kind = 1; // SPOT
    const pcf = 3;
    const lfAtlasLightIndex = 12;
    const packed = (kind & 0xff) | ((pcf & 0xff) << 8) | ((lfAtlasLightIndex & 0xffff) << 16);
    expect(packed & 0xff).toBe(kind);
    expect((packed >>> 8) & 0xff).toBe(pcf);
    expect((packed >>> 16) & 0xffff).toBe(lfAtlasLightIndex);
    // Unmasked shift would have polluted PCF with 3075.
    expect(packed >>> 8).not.toBe(pcf);
  });

  it('compiles and reflects light-function-atlas-bake.wgsl across all 3 format variants', async () => {
    const abiSource = LIGHT_FUNCTION_V1_WGSL;
    const bakeSource = LIGHT_FUNCTION_ATLAS_BAKE_WGSL;

    const variantCases: readonly {
      readonly name: string;
      readonly defines: Record<string, boolean>;
    }[] = [
      { name: 'rgba8unorm-default', defines: {} },
      { name: 'rgba8unorm-explicit', defines: { LIGHT_FUNCTION_FORMAT_RGBA8: true } },
      { name: 'r8unorm', defines: { LIGHT_FUNCTION_FORMAT_R8: true } },
      { name: 'rgba16float', defines: { LIGHT_FUNCTION_FORMAT_RGBA16F: true } },
    ];

    for (const variant of variantCases) {
      const wgsl = await composeShader(
        stripMaterialSlotPragmaLines(bakeSource),
        {
          'forgeax_material::light_function_v1': abiSource,
          'forgeax_material::slot::light_function': MOCK_LIGHT_FUNCTION_IMPL,
        },
        variant.defines,
      );
      const reflection = await validateAndReflect(wgsl);

      const bakeUniform = reflection.boundGlobals.find(
        (global) => global.group === 0 && global.binding === 0,
      );
      expect(bakeUniform, `${variant.name} missing @group(0) @binding(0)`).toBeDefined();
      expect(bakeUniform?.addressSpace).toBe('uniform');
      expect(bakeUniform?.typeDescriptor?.byteSize).toBe(32);

      const entryNames = reflection.entryPoints.map((entry) => entry.name);
      expect(entryNames).toContain('vs_main');
      expect(entryNames).toContain('fs_main');
    }
  });

  it('compiles lighting-light-function.wgsl against production common.wgsl and verifies 1424B View + 80B LightInfo layouts', async () => {
    const lfModule = lightingLightFunctionSource;
    const consumerEntry = /* wgsl */ `
#import forgeax_view::common::{view}
#import forgeax_pbr::lighting_light_function::{evaluatePrimaryLightFunctionAtlas}

@fragment
fn fs_main(@location(0) worldPos : vec3<f32>) -> @location(0) vec4<f32> {
  let factor = evaluatePrimaryLightFunctionAtlas(worldPos);
  return vec4<f32>(factor, fract(view.cameraPos.x));
}
`;

    // Extended lighting without the Atlas keeps the standard 1408-byte View contract.
    const fallbackDefines = {
      EXTENDED_LIGHTING_AVAILABLE: true,
      LIGHT_FUNCTION_ATLAS_BINDINGS: false,
      PER_INSTANCE_REGION: false,
      STORAGE_BUFFER_AVAILABLE: true,
    };
    const fallbackWgsl = await composeShader(
      projectShaderConditionals(consumerEntry, fallbackDefines, 'all'),
      {
        'forgeax_view::common': projectShaderConditionals(commonSource, fallbackDefines, 'all'),
        'forgeax_pbr::lighting_light_function': projectShaderConditionals(
          lfModule,
          fallbackDefines,
          'all',
        ),
      },
      fallbackDefines,
    );
    const fallbackReflection = await validateAndReflect(fallbackWgsl);
    expect(
      fallbackReflection.boundGlobals.find((g) => g.group === 0 && g.binding === 0)?.typeDescriptor
        ?.byteSize,
    ).toBe(1408);
    expect(
      fallbackReflection.boundGlobals.find((g) => g.group === 0 && g.binding === 41),
    ).toBeUndefined();
    expect(
      fallbackReflection.boundGlobals.find((g) => g.group === 0 && g.binding === 42),
    ).toBeUndefined();

    // 2. Active Atlas path (EXTENDED_LIGHTING_AVAILABLE: true) validates View 1424B, @binding(41..42), and 80B stride.
    const activeDefines = {
      EXTENDED_LIGHTING_AVAILABLE: true,
      LIGHT_FUNCTION_ATLAS_BINDINGS: true,
      PER_INSTANCE_REGION: false,
      STORAGE_BUFFER_AVAILABLE: true,
    };
    const activeWgsl = await composeShader(
      projectShaderConditionals(consumerEntry, activeDefines, 'all'),
      {
        'forgeax_view::common': projectShaderConditionals(commonSource, activeDefines, 'all'),
        'forgeax_pbr::lighting_light_function': projectShaderConditionals(
          lfModule,
          activeDefines,
          'all',
        ),
      },
      activeDefines,
    );
    const activeReflection = await validateAndReflect(activeWgsl);

    const viewUniform = activeReflection.boundGlobals.find(
      (global) => global.group === 0 && global.binding === 0,
    );
    expect(viewUniform).toBeDefined();
    expect(viewUniform?.addressSpace).toBe('uniform');
    expect(viewUniform?.typeDescriptor?.byteSize).toBe(1424);
    expect(viewUniform?.members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'lightFunctionAtlas', offset: 1408, size: 16 }),
      ]),
    );

    const atlasTex = activeReflection.boundGlobals.find(
      (global) => global.group === 0 && global.binding === 41,
    );
    expect(atlasTex).toBeDefined();
    expect(atlasTex?.resourceKind).toBe('texture');

    const infoBuffer = activeReflection.boundGlobals.find(
      (global) => global.group === 0 && global.binding === 42,
    );
    expect(infoBuffer).toBeDefined();
    expect(infoBuffer?.resourceKind).toBe('storage-buffer');
    expect(infoBuffer?.addressSpace).toBe('storage');
    expect(infoBuffer?.elementStride).toBe(80);
    expect(infoBuffer?.members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'params', offset: 0, size: 16 }),
        expect.objectContaining({ name: 'worldToLight', offset: 16, size: 64 }),
      ]),
    );
  });

  it('wires evaluateLightFunctionAtlas into standard-lighting, standard-cluster, and single-layer-medium', () => {
    const standardLighting = standardLightingSource;
    const standardCluster = standardClusterSource;
    const singleLayerMedium = singleLayerMediumSource;

    expect(standardLighting).toContain(
      '#import forgeax_pbr::lighting_light_function::{evaluatePrimaryLightFunctionAtlas}',
    );
    expect(standardLighting).toContain('evaluatePrimaryLightFunctionAtlas(worldPosition)');

    expect(standardCluster).toContain(
      '#import forgeax_pbr::lighting_light_function::{evaluateLightFunctionAtlas}',
    );
    expect(standardCluster).toContain('let lf_index = (light.metadata.x >> 16u) & 0xffffu;');
    expect(standardCluster).toContain('evaluateLightFunctionAtlas(world_pos, lf_index)');

    expect(singleLayerMedium).toContain(
      '#import forgeax_pbr::lighting_light_function::{evaluatePrimaryLightFunctionAtlas}',
    );
    expect(singleLayerMedium).toContain('evaluatePrimaryLightFunctionAtlas(input.positionWS)');
  });

  it('preserves exact Y-up spherical round-trip and projection guards across bake and sample modules', () => {
    const bake = LIGHT_FUNCTION_ATLAS_BAKE_WGSL;
    const sample = lightingLightFunctionSource;

    // Verify Y-up equirectangular round-trip numerically across interior UVs.
    for (const [u, v] of [
      [0.0, 0.25],
      [0.25, 0.5],
      [0.5, 0.5],
      [0.75, 0.75],
      [0.999, 0.1],
    ]) {
      const phi = u * 2 * Math.PI - Math.PI;
      const theta = v * Math.PI;
      const dx = Math.sin(theta) * Math.cos(phi);
      const dy = Math.cos(theta);
      const dz = Math.sin(theta) * Math.sin(phi);
      expect(Math.hypot(dx, dy, dz)).toBeCloseTo(1.0, 6);

      const uBack = (Math.atan2(dz, dx) + Math.PI) / (2 * Math.PI);
      const vBack = Math.acos(Math.max(-1, Math.min(1, dy))) / Math.PI;
      // Seam u=0 wraps cleanly to u=0 or u=1 (same 3D direction).
      const uDiff = Math.min(Math.abs(uBack - u), Math.abs(uBack - u - 1), Math.abs(uBack - u + 1));
      expect(uDiff).toBeLessThan(1e-5);
      expect(vBack).toBeCloseTo(v, 5);
    }

    expect(bake).toContain('vec3<f32>(sinTheta * cos(phi), cos(theta), sinTheta * sin(phi))');
    expect(sample).toContain('(atan2(d.z, d.x) + LF_PI) * LF_INV_TWO_PI');
    expect(sample).toContain('acos(clamp(d.y, -1.0, 1.0)) * LF_INV_PI');
    expect(sample).toContain('if (lv.z <= 1e-5)');
    expect(sample).toContain('unpack2x16float(packedMeta).y');
    expect(sample).toContain('let packedMinUv = bitcast<u32>(info.params.z);');
    expect(sample).toContain('f32(packedMinUv & 0xffffu)');
    expect(sample).toContain('f32((packedMinUv >> 16u) & 0xffffu)');
    expect(sample).toContain('* (1.0 / 65536.0)');
    expect(sample).not.toContain('unpack2x16unorm');
  });

  it('rejects rect back-halfspace in both perspective and ortho modes and returns zero directly on OOB or CLAMP out-of-range', () => {
    const sample = lightingLightFunctionSource;
    const fnBody = sample.slice(sample.indexOf('fn evaluateLightFunctionInfo('));

    // LF_TYPE_RECT must gate lv.z <= 1e-5 before branching on tanOuter > 0.0 so ortho mode rejects behind-emitter fragments.
    const rectStart = fnBody.indexOf('} else if (lightType == LF_TYPE_RECT) {');
    const rectEnd = fnBody.indexOf('} else {', rectStart + 1);
    expect(rectStart).toBeGreaterThan(0);
    expect(rectEnd).toBeGreaterThan(rectStart);
    const rectBlock = fnBody.slice(rectStart, rectEnd);
    const backGate = rectBlock.indexOf('if (lv.z <= 1e-5)');
    const tanBranch = rectBlock.indexOf('tanOuter > 0.0');
    expect(backGate).toBeGreaterThan(0);
    expect(backGate).toBeLessThan(tanBranch);

    // outOfBounds must return vec3<f32>(0.0) directly (never resurrecting brightness via applyLightFunctionFade).
    const oobStart = fnBody.indexOf('if (outOfBounds) {');
    const clampStart = fnBody.indexOf('if (uvMode == LF_UV_MODE_CLAMP) {');
    const atlasSampleStart = fnBody.indexOf('let atlasUv =');
    expect(oobStart).toBeGreaterThan(0);
    expect(clampStart).toBeGreaterThan(oobStart);
    expect(atlasSampleStart).toBeGreaterThan(clampStart);

    const oobBlock = fnBody.slice(oobStart, clampStart);
    expect(oobBlock).toContain('return vec3<f32>(0.0);');
    expect(oobBlock).not.toContain('applyLightFunctionFade');

    // CLAMP out-of-range must also return vec3<f32>(0.0) directly so clipped projector regions stay dark at all distances.
    const clampBlock = fnBody.slice(clampStart, atlasSampleStart);
    expect(clampBlock).toContain('return vec3<f32>(0.0);');
    expect(clampBlock).not.toContain('applyLightFunctionFade');
  });

  it('validates standalone LIGHT_FUNCTION_ATLAS_DEBUG_PIP_WGSL with Naga', async () => {
    expect(LIGHT_FUNCTION_V1_WGSL).toContain('struct LightFunctionInput');
    expect(LIGHT_FUNCTION_ATLAS_BAKE_WGSL).toContain('evaluate_light_function');
    expect(LIGHT_FUNCTION_ATLAS_DEBUG_PIP_WGSL).not.toContain('#define_import_path');

    const reflection = await validateAndReflect(LIGHT_FUNCTION_ATLAS_DEBUG_PIP_WGSL);
    const entryNames = reflection.entryPoints.map((entry) => entry.name);
    expect(entryNames).toContain('vs_main');
    expect(entryNames).toContain('fs_main');

    const ubo = reflection.boundGlobals.find((g) => g.group === 0 && g.binding === 0);
    const tex = reflection.boundGlobals.find((g) => g.group === 0 && g.binding === 1);
    const samp = reflection.boundGlobals.find((g) => g.group === 0 && g.binding === 2);
    expect(ubo?.addressSpace).toBe('uniform');
    expect(ubo?.typeDescriptor?.byteSize).toBe(32);
    expect(tex?.resourceKind).toBe('texture');
    expect(samp?.resourceKind).toBe('sampler');
  });

  it('gates standard-cluster light functions behind N.L hemisphere, rect-area reach, and zero-modifier shadow early-outs', () => {
    const cluster = standardClusterSource;
    const body = cluster.slice(cluster.indexOf('fn evaluate_cluster_light('));

    // 1. Point light checks punctualSurfaceHemisphereReaches before evaluateLightFunctionAtlas
    const pointBlock = body.slice(
      body.indexOf('if (kind == KIND_POINT) {'),
      body.indexOf('if (kind == KIND_SPOT) {'),
    );
    const pointHemisphere = pointBlock.indexOf('punctualSurfaceHemisphereReaches(');
    const pointLf = pointBlock.indexOf('evaluateLightFunctionAtlas(');
    expect(pointHemisphere).toBeGreaterThan(0);
    expect(pointHemisphere).toBeLessThan(pointLf);

    // 2. Spot light checks spotConeReaches & punctualSurfaceHemisphereReaches before evaluateLightFunctionAtlas,
    //    and early-outs when modifier <= 0 before evalSpotShadowedLobes.
    const spotBlock = body.slice(
      body.indexOf('if (kind == KIND_SPOT) {'),
      body.indexOf('if (kind == KIND_RECT_AREA) {'),
    );
    const spotCone = spotBlock.indexOf('!spotConeReaches(');
    const spotHemisphere = spotBlock.indexOf('punctualSurfaceHemisphereReaches(');
    const nonLeanSpot = spotBlock.slice(spotBlock.indexOf('spotModifierFactors('));
    const modifierZeroGate = nonLeanSpot.indexOf('all(modifier <= vec3<f32>(0.0))');
    const spotShadowCall = nonLeanSpot.indexOf('evalSpotShadowedLobes(');
    expect(spotCone).toBeGreaterThan(0);
    expect(spotHemisphere).toBeGreaterThan(spotCone);
    expect(spotHemisphere).toBeLessThan(spotBlock.indexOf('spotModifierFactors('));
    expect(modifierZeroGate).toBeGreaterThan(0);
    expect(modifierZeroGate).toBeLessThan(spotShadowCall);

    // 3. RectArea light checks rectAreaReaches (range + emitter front-halfspace) before IES and LightFunction
    const rectBlock = body.slice(
      body.indexOf('if (kind == KIND_RECT_AREA) {'),
      body.indexOf('if (kind == KIND_DIRECTIONAL) {'),
    );
    const rectGate = rectBlock.indexOf('!rectAreaReaches(');
    const rectIes = rectBlock.indexOf('iesProfileFactor(');
    const rectLf = rectBlock.indexOf('evaluateLightFunctionAtlas(');
    expect(rectGate).toBeGreaterThan(0);
    expect(rectGate).toBeLessThan(rectIes);
    expect(rectGate).toBeLessThan(rectLf);

    // 4. Cluster directional light checks punctualSurfaceHemisphereReaches before evaluateLightFunctionAtlas
    const dirBlock = body.slice(body.indexOf('if (kind == KIND_DIRECTIONAL) {'));
    const dirHemisphere = dirBlock.indexOf('punctualSurfaceHemisphereReaches(');
    const dirLf = dirBlock.indexOf('evaluateLightFunctionAtlas(');
    expect(dirHemisphere).toBeGreaterThan(0);
    expect(dirHemisphere).toBeLessThan(dirLf);
  });

  it('excludes lightFunction materials from isEngineMaterial built-in classification', () => {
    expect(
      isEngineMaterial({
        passes: [{ name: 'bake', program: { module: 'forgeax_material::standard' } }],
        lightFunction: { module: 'project::clouds' },
      } as Parameters<typeof isEngineMaterial>[0]),
    ).toBe(false);
  });

  it('validates UE 5.9 4x bake supersample flag, light-function-screen.wgsl, and single-light Deferred WGSL with Naga', async () => {
    // 1. Path B bake shader carries UE 5.9 4x supersample branch on uniform flag 0x100u.
    expect(LIGHT_FUNCTION_ATLAS_BAKE_WGSL).toContain('LF_BAKE_FLAG_SUPERSAMPLE : u32 = 0x100u');
    expect(LIGHT_FUNCTION_ATLAS_BAKE_WGSL).toContain(
      '0.25 * lightFunctionBake.texelSizeTimeFlags.xy',
    );

    // 2. Path A full-resolution screen-space template validates and reflects 176B UBO + depth texture.
    const screenWgsl = await composeShader(
      stripMaterialSlotPragmaLines(LIGHT_FUNCTION_SCREEN_WGSL),
      {
        'forgeax_material::light_function_v1': LIGHT_FUNCTION_V1_WGSL,
        'forgeax_material::slot::light_function': MOCK_LIGHT_FUNCTION_IMPL,
      },
      {},
    );
    const screenRefl = await validateAndReflect(screenWgsl);
    const screenUbo = screenRefl.boundGlobals.find((g) => g.group === 0 && g.binding === 0);
    const screenDepth = screenRefl.boundGlobals.find((g) => g.group === 0 && g.binding === 1);
    expect(screenUbo?.addressSpace).toBe('uniform');
    expect(screenUbo?.typeDescriptor?.byteSize).toBe(176);
    expect(screenDepth?.resourceKind).toBe('texture');
    expect(screenRefl.entryPoints.map((e) => e.name)).toEqual(
      expect.arrayContaining(['vs_main', 'fs_main']),
    );

    // 3. Deferred single-light Path A shader compiles cleanly for cascaded, VSM, and SSS variants.
    for (const opts of [
      { directionalShadow: 'cascaded' as const, withSubsurface: false },
      { directionalShadow: 'cascaded' as const, withSubsurface: true },
      { directionalShadow: 'virtual' as const, withSubsurface: false },
    ]) {
      const deferredWgsl = buildKernelDeferredLightingWgsl({
        ...opts,
        singleLightScreenMask: true,
      });
      const refl = await validateAndReflect(deferredWgsl);
      const entryNames = refl.entryPoints.map((e) => e.name);
      expect(entryNames).toContain('vs_standard_deferred_single');
      expect(entryNames).toContain(
        opts.withSubsurface ? 'fs_standard_deferred_sss' : 'fs_standard_deferred',
      );
    }
  });
});
