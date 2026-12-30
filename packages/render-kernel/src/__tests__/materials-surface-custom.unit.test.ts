import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ensureReady } from '@forgeax/engine-render-wasm';
import {
  hasAnyFullDeferredContextYMaterial,
  isNonOpaqueVelocityMaterial,
  type KernelResourceKey,
  type KernelSceneSource,
  type KernelStandardCustomShaderOptions,
  type KernelStandardMaterialInput,
  linkForwardPass,
  materialCanDiscard,
  needsForwardInDeferred,
  OBJ_FLAG_MASKED,
  packMaterialParams,
  type SceneShaderSource,
  sceneObjectFlags,
} from '@forgeax/engine-shader/kernel-frame';
import type { MaterialParameter, MaterialValue } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import { ok as success } from '../errors.js';
import { KernelAssetBridgeCore } from '../host-bridge/asset-bridge-core.js';
import { Materials } from '../host-bridge/contracts/materials.js';
import { KernelCustomSurfaceSync } from '../host-bridge/custom-surface-sync.js';
import {
  type CachedMaterialFacts,
  computeRenderMaterialContextShape,
} from '../host-bridge/scene-helpers.js';

const SIMPLE_SURFACE_WGSL = /* wgsl */ `
fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  var s = default_surface_data(input);
  s.baseColor = vec3<f32>(0.25, 0.55, 0.2);
  return s;
}
`;

describe('Materials.surface top-level shading-model fields with surfaceWgsl', () => {
  it('accepts diffuseTransmission & diffuseTransmissionColor on two-sided-foliage with surfaceWgsl', () => {
    const mat = Materials.surface({
      shadingModel: 'two-sided-foliage',
      diffuseTransmission: 0.72,
      diffuseTransmissionColor: [0.3, 0.85, 0.18],
      surfaceWgsl: SIMPLE_SURFACE_WGSL,
    });
    expect(mat.staticSwitches?.twoSidedFoliage).toBe(true);
    expect(mat.staticSwitches?.diffuseTransmission).toBe(true);
    expect(mat.values?.diffuseTransmission).toBeCloseTo(0.72, 5);
    expect(mat.values?.diffuseTransmissionColor).toEqual([0.3, 0.85, 0.18]);
    expect(mat.passes?.[0]?.renderState?.cullMode).toBe('none');
  });

  it('accepts clearcoat & clearcoatRoughness on clear-coat with surfaceWgsl', () => {
    const mat = Materials.surface({
      shadingModel: 'clear-coat',
      clearcoat: 0.85,
      clearcoatRoughness: 0.12,
      surfaceWgsl: SIMPLE_SURFACE_WGSL,
    });
    expect(mat.staticSwitches?.clearcoat).toBe(true);
    expect(mat.values?.clearcoat).toBeCloseTo(0.85, 5);
    expect(mat.values?.clearcoatRoughness).toBeCloseTo(0.12, 5);
  });

  it('accepts clothWeight, sheenColor, sheenRoughness on cloth with surfaceWgsl and lets explicit values override', () => {
    const mat = Materials.surface({
      shadingModel: 'cloth',
      clothWeight: 0.9,
      sheenColor: [0.8, 0.6, 0.4],
      sheenRoughness: 0.42,
      surfaceWgsl: SIMPLE_SURFACE_WGSL,
      values: { sheenRoughness: 0.35 },
    });
    expect(mat.staticSwitches?.cloth).toBe(true);
    expect(mat.staticSwitches?.sheen).toBe(true);
    expect(mat.values?.clothWeight).toBeCloseTo(0.9, 5);
    expect(mat.values?.sheenColor).toEqual([0.8, 0.6, 0.4]);
    expect(mat.values?.sheenRoughness).toBeCloseTo(0.35, 5);
  });
});

describe('Surface V1 geometry admission', () => {
  function resolve(body: string) {
    const surface = Materials.standard({
      parameters: [{ name: 'layers', type: 'texture_2d_array' }],
      values: { layers: { texture: 42 as never } },
      surfaceWgsl: `
fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  var s = default_surface_data(input);
  let layer = i32(round(input.vertexColor.a * 255.0));
  s.baseColor = textureSampleLevel(layers, layers_sampler, input.uv0, layer, 0.0).rgb;
  ${body}
  return s;
}`,
    });
    const source = {
      supportsScene4Bgl: true,
      registerCustomShader: () => ({ ok: true, value: 1 }),
    } as unknown as KernelSceneSource;
    const resolved = new KernelCustomSurfaceSync().resolveSurface(
      source,
      surface,
      undefined,
      undefined,
      undefined,
    );
    if (!resolved?.compiledWgsl) throw new Error('missing compiled surface');
    return resolved;
  }

  it('keeps opaque array sampling out of the masked queue without enabling compute shading', () => {
    const surface = resolve('// discard in a comment');
    expect(surface.compiledWgsl).toContain('discard;');
    expect(surface.customDeferredGbufferShaderKey).toBeDefined();
    expect(surface.visibilitySurfaceSpec).toBeUndefined();
    expect(surface.rigidOpaqueSurface).toBe(true);
    const input = { key: 1, baseColor: [1, 1, 1, 1] as const, ...surface };
    expect(materialCanDiscard(input, surface.compiledWgsl)).toBe(false);
    for (const override of [
      { alphaHash: true },
      { alphaCutoff: 0.2 },
      { preserveFragmentDiscard: true },
      { clippingPlanes: [[1, 0, 0, 0] as const] },
      { transparent: true },
    ]) {
      expect(materialCanDiscard({ ...input, ...override }, surface.compiledWgsl)).toBe(true);
    }
    const obj = { meshKey: 1, materialKey: 2, entityId: 3, worldMatrix: new Float32Array(16) };
    expect(sceneObjectFlags(obj, false, false, true) & OBJ_FLAG_MASKED).toBe(0);
    expect(sceneObjectFlags({ ...obj, lodFade: 0.5 }, false, false, true) & OBJ_FLAG_MASKED).toBe(
      OBJ_FLAG_MASKED,
    );
  });

  it.each([
    's.alphaClipThreshold = 0.25;',
    'if (input.uv0.x < 0.5) { discard; }',
  ])('retains authored alpha and discard behavior for %s', (body) => {
    const surface = resolve(body);
    expect(surface.rigidOpaqueSurface).toBeUndefined();
    expect(
      materialCanDiscard({ key: 1, baseColor: [1, 1, 1, 1], ...surface }, surface.compiledWgsl),
    ).toBe(true);
  });
});

describe('Rigid Surface V1 alpha clipping', () => {
  const surfaceWgsl = /* wgsl */ `
fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  var s = default_surface_data(input);
  let layer = i32(round(input.vertexColor.a * 255.0));
  let uv = input.uv0;
  let t = textureSampleGrad(layers, layers_sampler, uv, layer, dpdx(uv), dpdy(uv));
  s.baseColor = t.rgb * input.vertexColor.rgb * input.instanceColor;
  s.opacity = t.a;
  s.alphaClipThreshold = 0.4 + 0.1 * fwidth(uv.x);
  return s;
}`;
  function fixture(arrays = ['layers'], medium = false) {
    const programs = new Map<
      KernelResourceKey,
      { code: string; options: KernelStandardCustomShaderOptions }
    >();
    const inputs: KernelStandardMaterialInput[] = [];
    const source = {
      supportsScene4Bgl: true,
      registerCustomShader(
        key: KernelResourceKey,
        code: unknown,
        options: KernelStandardCustomShaderOptions,
      ) {
        if (typeof code === 'string') programs.set(key, { code, options });
        return { ok: true, value: 1 };
      },
      ensureMaterial(input: KernelStandardMaterialInput) {
        inputs.push(input);
        return { ok: true, value: 1 };
      },
    } as unknown as KernelSceneSource;
    const { materialContext } = computeRenderMaterialContextShape(
      { backendKind: 'webgpu', storageBuffer: true },
      { maxSampledTexturesPerShaderStage: 16 },
    );
    const unexpected = (): never => {
      throw new Error('Unexpected non-surface operation');
    };
    const bridge = new KernelAssetBridgeCore(source, materialContext, {
      selection: {},
      packMeshVertices: unexpected,
      isSingleLayerMedium: () => medium,
      readSingleLayerMediumModule: () => (medium ? 'game::test' : undefined),
      compileSingleLayerMedium: medium ? (_asset, code) => code : unexpected,
    });
    for (const [index] of arrays.entries()) bridge.markManualTexture(42 + index);
    function add(
      overrides: {
        alphaClip?: boolean;
        skinned?: boolean;
        forwardOnly?: boolean;
        queue?: number;
        renderState?: {
          depthWriteEnabled?: boolean;
          alphaToCoverageEnabled?: boolean;
          blend?: GPUBlendState;
        };
        staticSwitches?: { alphaHash?: boolean; diffuseTransmission?: boolean };
        surfaceWgsl?: string;
      } = {},
    ) {
      const asset = Materials.standard({
        alphaClip: true,
        renderState: { cullMode: 'none' },
        parameters: arrays.map((name) => ({ name, type: 'texture_2d_array' as const })),
        values: Object.fromEntries(arrays.map((name, i) => [name, { texture: (42 + i) as never }])),
        surfaceWgsl,
        ...overrides,
      });
      const facts = { revision: 1, asset } as CachedMaterialFacts;
      expect(bridge.ensureCoreMaterial(undefined, (inputs.length + 1) as never, facts, 0)).toBe(
        true,
      );
      const input = inputs.at(-1);
      if (!input) throw new Error('Expected a material upload');
      return { asset, input };
    }
    function program(key: KernelResourceKey | undefined) {
      const p = key === undefined ? undefined : programs.get(key);
      if (!p) throw new Error('Missing companion');
      return p;
    }
    return { add, program, bridge, source, inputs };
  }

  it('keeps rigid opaque surfaces on their existing path when reading an absolute position', () => {
    const { add, program } = fixture([]);
    const { input } = add({
      alphaClip: false,
      surfaceWgsl: SIMPLE_SURFACE_WGSL.replace(
        'vec3<f32>(0.25, 0.55, 0.2)',
        'fract(surfaceAbsolutePositionWS(input) / 128.0)',
      ),
    });
    expect(input.rigidOpaqueSurface).toBe(true);
    expect(input.customDepthPrepassShaderKey).toBeUndefined();
    expect(input.customShadowShaderKey).toBeUndefined();
    const compact = program(input.customDeferredGbufferCompactShaderKey);
    for (const shader of [compact, compact.options.temporalVariant?.build()]) {
      expect(shader?.code).toContain('fract(surfaceAbsolutePositionWS(input) / 128.0)');
      expect(shader?.code).toContain('u_view.subsurface_profile_meta.z != 0u');
    }
  });

  it('anchors the same Surface to absolute coordinates in color, velocity and coverage', () => {
    const { add, program } = fixture();
    const { input } = add({
      surfaceWgsl: surfaceWgsl.replace(
        'let uv = input.uv0;',
        'let uv = surfaceAbsolutePositionWS(input).xz / 128.0 + input.positionOS.xz;',
      ),
    });
    const main = [
      program(input.customDeferredGbufferShaderKey),
      program(input.customDeferredGbufferCompactShaderKey),
    ];
    const depth = program(input.customDepthPrepassShaderKey);
    const shadow = program(input.customShadowShaderKey);
    for (const shader of [
      ...main,
      ...main.map((p) => p.options.temporalVariant?.build()),
      depth,
      shadow,
    ]) {
      if (!shader) throw new Error('Missing Surface variant');
      expect(shader.code).toContain('fn surfaceAbsolutePositionWS(');
      expect(shader.code).toContain('surfaceAbsolutePositionWS(input).xz');
      expect(shader.code).toContain('var position = input.positionWS;');
      expect(shader.code).toContain('position -= u_view.translated_world_origin.xyz;');
      expect(shader.code.includes('u_view.subsurface_profile_meta.z != 0u')).toBe(
        shader !== shadow,
      );
      expect(shader.code).toContain('in.local_pos');
      expect(shader.code).toContain('in.world_pos');
    }
    const plain = add().input;
    expect(input.customBindings).toEqual(plain.customBindings);
    expect(shadow.options.customMaterialLayout).toEqual(
      program(plain.customShadowShaderKey).options.customMaterialLayout,
    );
  });

  it('keeps the same mask when an unrelated structure has a field named uv2', () => {
    const { add, program } = fixture();
    for (const field of ['scale', 'uv2']) {
      const { input } = add({
        surfaceWgsl:
          'struct Settings { ' +
          field +
          ': vec2f, }\n' +
          surfaceWgsl.replace(
            'let uv = input.uv0;',
            `let settings = Settings(vec2f(1)); let uv = settings.${field} * input.uv0;`,
          ),
      });
      expect(input.alphaMode).toBe('mask');
      for (const key of [input.customShadowShaderKey, input.customDepthPrepassShaderKey]) {
        const { code } = program(key);
        expect(code.slice(code.indexOf('@fragment'))).toContain('evaluate_surface(');
      }
    }
  });

  it.each([
    ':prepass',
    ':shadow',
    ':gbuf',
    ':gbuf:compact',
    ':fgbuf',
  ])('requires %s before publishing the masked material', (suffix) => {
    const { bridge, source, inputs } = fixture([]);
    const asset = Materials.standard({ alphaClip: true, surfaceWgsl: SIMPLE_SURFACE_WGSL });
    const facts = { asset, revision: 1 } as CachedMaterialFacts;
    const register = source.registerCustomShader.bind(source);
    let attempts = 0;
    vi.spyOn(source, 'registerCustomShader').mockImplementation((key, ...args) => {
      if (String(key).endsWith(suffix) && ++attempts === 1) return { ok: false } as never;
      return register(key, ...args);
    });
    const commit = () => bridge.ensureCoreMaterial(undefined, 1 as never, facts, 0);
    expect(commit()).toBe(false);
    expect(inputs).toHaveLength(0);
    expect(commit()).toBe(true);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.alphaMode).toBe('mask');
    expect(commit()).toBe(true);
    expect(attempts).toBe(2);
  });

  it.each([
    'let wrapped = Wrap(input).s; let uv = wrapped.uv2;',
    'let wrapped = (Wrap(input)).s; let uv = (wrapped).uv2;',
    'let wrapped: SurfaceInput = Wrap(input).s; let uv = wrapped.uv2;',
    'let x = Settings(vec2f(1)); var uv = input.uv0; { let x = Wrap(input).s; uv += x.uv2; }',
    'let x = Settings(vec2f(1)); var uv = input.uv0; { let x = input; uv += x.uv2; }',
    'let uv = input. /* spelling */ uv2;',
  ])('preserves the UV2 stream through %s', (expr) => {
    const { add } = fixture();
    const { input } = add({
      surfaceWgsl:
        'struct Settings { uv2: vec2f, }\nstruct Wrap { s: SurfaceInput, }\n' +
        surfaceWgsl.replace('let uv = input.uv0;', expr),
    });
    expect(input.alphaMode).not.toBe('mask');
  });

  it.each([
    'let x = (Settings(vec2f(1))); let uv = x.uv2 * input.uv0;',
    'let a = Settings(vec2f(1)); let x = a; let uv = x.uv2 * input.uv0;',
    'let a = Settings(vec2f(1)); let x = (a); let uv = (x).uv2 * input.uv0;',
    'let x = input; var uv = input.uv0; {let x = Settings(vec2f(1)); uv *= x.uv2;}',
  ])('ignores a proven non-input field in %s', (expr) => {
    const { add } = fixture();
    const { input } = add({
      surfaceWgsl: `struct Settings { uv2: vec2f, }\n${surfaceWgsl.replace('let uv = input.uv0;', expr)}`,
    });
    expect(input.alphaMode).toBe('mask');
  });

  it.each([
    'legacy',
    'medium',
    'external',
  ])('retries rejected %s shaders without an asset edit or fallback artifact', (kind) => {
    const { source, bridge, inputs } = fixture([], kind === 'medium');
    const base = Materials.standard({ baseColor: [1, 1, 1, 1] });
    if (base.parent !== undefined || !base.passes?.[0]) throw new Error('missing pass');
    const pass = base.passes[0];
    const asset =
      kind === 'external'
        ? ({
            ...base,
            parameters: [{ type: 'texture_external', name: 'video' }],
            values: {
              video: {
                source: {
                  kind: 'render-texture-source',
                  owner: 'media',
                  id: 1,
                  source: 'external',
                },
              },
            },
          } as const)
        : ({
            ...base,
            passes: [
              {
                ...pass,
                program: { ...pass.program, module: 'game::test', fragmentEntry: 'fs_main' },
              },
            ],
          } as const);
    if (kind === 'external') {
      bridge.setExternalTextureHost({
        assets: { setExternalTexture: () => success(undefined) },
        registerExternalTexture: () => {},
        unregisterExternalTexture: () => true,
      });
      bridge.setExternalTextureResolver({
        bindsKernelExternal: () => true,
        resolve: () => undefined,
        beginFrame: () => {},
      });
    }
    const facts: CachedMaterialFacts = {
      asset,
      handle: 1,
      revision: 1,
      isTransparent: false,
      oitEligible: false,
      oitIneligibleReason: undefined,
      subsurface: undefined,
      parentHandles: [],
      chainSignature: '',
      cacheKey: 1,
    };
    const reg = {
      revision: () => ({ ok: true, value: 1 }),
      shaderRegistry: {
        materialTemplateModuleSource: (name: string) =>
          name === 'game::test'
            ? '@fragment fn fs_main() -> @location(0) vec4f { return vec4f(1.0); }'
            : undefined,
      },
    } as never;
    const register = vi
      .spyOn(source, 'registerCustomShader')
      .mockReturnValueOnce({ ok: false } as never);
    const ok = bridge.ensureCoreMaterial(reg, 1 as never, facts, 0);
    const prefix = kind === 'external' ? 'ecs:external-texture:' : `ecs.${kind}:`;
    expect(String(register.mock.calls[0]?.[0])).toContain(prefix);
    expect(ok).toBe(false);
    expect(inputs).toHaveLength(0);
    bridge.syncCoreTrackedRevisions(reg, () => facts, 1);
    bridge.syncCoreTrackedRevisions(reg, () => facts, 2);
    expect(inputs).toHaveLength(1);
    expect(String(inputs[0]?.customShaderKey)).toContain(prefix);
    expect(register).toHaveBeenCalledTimes(2);
  });
  it('retries legacy time-only registration before accepting parameter updates', () => {
    const { bridge, source, inputs } = fixture([]);
    const base = Materials.unlit([1, 1, 1, 1]);
    if (base.parent !== undefined || !base.passes?.[0]) throw new Error('missing pass');
    const pass = base.passes[0];
    const asset = {
      ...base,
      parameters: [{ type: 'f32', name: 'time' }],
      values: { time: 1 },
      passes: [{ ...pass, program: { ...pass.program, module: 'game::clock' } }],
    } as const;
    const facts: CachedMaterialFacts = {
      asset,
      handle: 1,
      revision: 1,
      isTransparent: false,
      oitEligible: false,
      oitIneligibleReason: undefined,
      subsurface: undefined,
      parentHandles: [],
      chainSignature: '',
      cacheKey: 1,
    };
    const reg = {
      revision: () => ({ ok: true, value: 1 }),
      shaderRegistry: {
        findMaterialArtifact: () => ({ ok: true, value: { source: '// legacy clock' } }),
      },
    } as never;
    const put = vi.spyOn(source, 'ensureMaterial').mockReturnValueOnce({ ok: false } as never);
    expect(bridge.ensureCoreMaterial(reg, 1 as never, facts, 0)).toBe(false);
    expect(put.mock.calls[0]?.[0].extraParams).toHaveLength(4);
    bridge.syncCoreTrackedRevisions(reg, () => facts, 1);
    expect(put).toHaveBeenCalledTimes(2);
    expect(inputs).toHaveLength(1);
    bridge.syncCoreTrackedRevisions(reg, () => facts, 2);
    expect(put).toHaveBeenCalledTimes(2);
  });

  it.each([1, 2, 7])('does not use a UV0-only coverage shader for a mask on UV%i', (uv) => {
    const { add, program } = fixture();
    const { input } = add({ surfaceWgsl: surfaceWgsl.replace('input.uv0', `input.uv${uv}`) });
    expect(input.alphaMode).not.toBe('mask');
    expect(
      program(input.customShadowShaderKey).code.slice(
        program(input.customShadowShaderKey).code.indexOf('@fragment'),
      ),
    ).not.toContain('evaluate_surface(');
  });

  it('keeps the authored transmission field but disables optimized coverage for aliased UV inputs', () => {
    const { add, program } = fixture();
    const { input } = add({
      staticSwitches: { diffuseTransmission: true },
      surfaceWgsl: surfaceWgsl.replace(
        'let uv = input.uv0;',
        'let alias = input; let uv = alias. uv2; s.diffuseTransmission = vec4f(1.0);',
      ),
    });
    expect(input.alphaMode).not.toBe('mask');
    const code = program(input.customDeferredGbufferCompactShaderKey).code;
    expect(code).toContain('diffuseTransmission : vec4<f32>');
    expect(code).not.toContain('_fx_surf.diffuseTransmission');
  });

  it('uses the authored array mask in both depth passes and before deferred temporal writes', () => {
    const { add, program } = fixture();
    const { asset, input } = add();
    expect(input).toMatchObject({ alphaMode: 'mask', transparent: false, cullMode: 'none' });
    expect(input.customBindings).toEqual([{ binding: 7, kind: 'texture', textureKey: 42 }]);
    expect(input.rigidOpaqueSurface).toBeUndefined();
    const params = new Float32Array(256);
    packMaterialParams(input, params);
    expect((params[7] ?? 0) & 2).toBe(2);
    expect(isNonOpaqueVelocityMaterial(asset)).toBe(true);
    const full = program(input.customDeferredGbufferShaderKey);
    const compact = program(input.customDeferredGbufferCompactShaderKey);
    for (const p of [full, compact]) {
      const temporal = p.options.temporalVariant?.build();
      if (!temporal) throw new Error('Missing temporal variant');
      expect(temporal.code.indexOf('out.temporal =')).toBeGreaterThan(
        temporal.code.indexOf('alpha <= alpha_cutoff'),
      );
      for (const { code } of [p, temporal]) {
        expect(code).toMatch(/evaluate_surface\(_fx_in\)[\s\S]+alpha <= alpha_cutoff/);
      }
    }
    for (const key of [input.customDepthPrepassShaderKey, input.customShadowShaderKey]) {
      const { code, options } = program(key);
      expect(options.customMaterialLayout).toEqual(full.options.customMaterialLayout);
      expect(code).toContain('textureSampleGrad(layers, layers_sampler, uv, layer');
      const fragment = code.slice(code.indexOf('@fragment'));
      expect(fragment).toContain('vec4<f32>(in.v_color, in.v_alpha)');
      expect(fragment).toContain('evaluate_surface(_fx_in)');
      expect(fragment).toContain('_fx_surf.opacity');
      expect(fragment).toContain('_fx_surf.alphaClipThreshold');
      expect(fragment).toContain('alpha <= alpha_cutoff');
      expect(fragment).not.toContain('textureSample(t_albedo');
    }
  });

  it('keeps per-pixel diffuse transmission separate from array coverage and velocity', () => {
    const { add, program } = fixture(['layers', 'tints', 'masks']);
    const { asset, input } = add({
      staticSwitches: { diffuseTransmission: true },
      surfaceWgsl: surfaceWgsl.replace(
        'return s;',
        `let tint = textureSampleGrad(tints, tints_sampler, uv, layer, dpdx(uv), dpdy(uv));
  let mask = textureSampleGrad(masks, masks_sampler, uv, layer, dpdx(uv), dpdy(uv));
  s.diffuseTransmission = vec4<f32>(tint.rgb, mask.r);
  return s;`,
      ),
    });
    expect(input).toMatchObject({ alphaMode: 'mask', cullMode: 'none', transparent: false });
    expect(input.customBindings?.map((b) => b.binding)).toEqual([7, 9, 11]);
    expect(needsForwardInDeferred(input)).toBe(false);
    expect(isNonOpaqueVelocityMaterial(asset)).toBe(true);
    expect(input.visibilitySurfaceSpec).toBeUndefined();
    const materials = new Map([[1, { input, transparent: false, queue: 2000 }]]);
    expect(hasAnyFullDeferredContextYMaterial(materials)).toBe(false);
    for (const key of [input.customDepthPrepassShaderKey, input.customShadowShaderKey]) {
      const { code } = program(key);
      expect(code).toContain('diffuseTransmission : vec4<f32>');
      expect(code).toContain('alpha <= alpha_cutoff');
      expect(code).toContain('_fx_surf.opacity');
      expect(code).not.toContain('_fx_surf.diffuseTransmission');
    }
    for (const key of [
      input.customDeferredGbufferCompactShaderKey,
      input.customDeferredGbufferShaderKey,
    ]) {
      const p = program(key);
      const temporal = p.options.temporalVariant?.build();
      if (!temporal) throw new Error('Missing temporal variant');
      expect(temporal.code.indexOf('out.temporal =')).toBeGreaterThan(
        temporal.code.indexOf('alpha <= alpha_cutoff'),
      );
      for (const { code } of [p, temporal]) {
        expect(code).toContain('diffuseTransmission : vec4<f32>');
        expect(code.match(/evaluate_surface\(_fx_in\)/g)).toHaveLength(1);
        if (key === input.customDeferredGbufferCompactShaderKey) {
          expect(code.indexOf('_fx_surf.diffuseTransmission')).toBeGreaterThan(
            code.indexOf('alpha <= alpha_cutoff'),
          );
          expect(code).toContain(
            'encodeStandardDiffuseTransmission(_fx_surf.diffuseTransmission, true)',
          );
        } else expect(code).not.toContain('_fx_surf.diffuseTransmission');
        expect(code).not.toContain('__FX_TPL_');
      }
    }
  });

  it('isolates the thin cutout ABI from disabled and unsupported variants', () => {
    const { add, program } = fixture();
    const staticSwitches = { diffuseTransmission: true };
    const plain = add().input;
    const thin = add({ staticSwitches }).input;
    expect(plain.customShaderKey).not.toBe(thin.customShaderKey);
    expect(add({ staticSwitches }).input.customShaderKey).toBe(thin.customShaderKey);
    expect(add({ staticSwitches: { diffuseTransmission: false } }).input.customShaderKey).toBe(
      plain.customShaderKey,
    );
    for (const input of [
      plain,
      add({ staticSwitches, alphaClip: false }).input,
      add({ staticSwitches, skinned: true }).input,
      add({ staticSwitches, renderState: { alphaToCoverageEnabled: true } }).input,
      add({ staticSwitches, renderState: { blend: { color: {}, alpha: {} } } }).input,
    ]) {
      expect(program(input.customDeferredGbufferCompactShaderKey).code).not.toContain(
        '_fx_surf.diffuseTransmission',
      );
    }
  });

  it('writes opaque HDR alpha only after coverage for lit and unlit deferred cutouts', () => {
    const { add, program } = fixture();
    const { input } = add();
    for (const key of [
      input.customDeferredGbufferShaderKey,
      input.customDeferredGbufferCompactShaderKey,
    ]) {
      const p = program(key);
      const temporal = p.options.temporalVariant?.build();
      if (!temporal) throw new Error('Missing temporal variant');
      for (const { code } of [p, temporal]) {
        const clip = code.indexOf('alpha <= alpha_cutoff');
        const opaque = code.indexOf('alpha = materialOutputAlpha(alpha, 1.0)');
        expect(clip).toBeGreaterThan(0);
        expect(opaque).toBeGreaterThan(clip);
        expect(code.indexOf('out.hdr_emissive =')).toBeGreaterThan(opaque);
        expect(code.match(/out\.hdr_emissive = .*?, alpha\);/g)).toHaveLength(2);
      }
    }
  });

  it.each([true, false])('isolates deferred output when alphaClip starts at %s', (first) => {
    const { add, program } = fixture();
    function variants(alphaClip: boolean) {
      const { input } = add({ alphaClip });
      const keys = [
        input.customDeferredGbufferShaderKey,
        input.customDeferredGbufferCompactShaderKey,
      ];
      return keys.flatMap((key) => {
        const p = program(key);
        const temporal = p.options.temporalVariant;
        if (!temporal) throw new Error('Missing temporal variant');
        for (const { code } of [p, temporal.build()]) {
          expect(code.includes('materialOutputAlpha(')).toBe(alphaClip);
        }
        return [key, temporal.key];
      });
    }
    const a = variants(first);
    const b = variants(!first);
    expect(new Set([...a, ...b]).size).toBe(8);
    expect(variants(first)).toEqual(a);
  });

  it('uses the material cutoff if the active module only sets opacity', () => {
    const { add, program } = fixture();
    const { input } = add({ surfaceWgsl: SIMPLE_SURFACE_WGSL });
    expect(input.alphaMode).toBe('mask');
    const params = new Float32Array(256);
    packMaterialParams(input, params);
    expect(params[6]).toBe(0.5);
    for (const key of [input.customShadowShaderKey, input.customDepthPrepassShaderKey]) {
      expect(program(key).code).toContain('select(u_mat.pbr_params.z, _fx_surf.alphaClipThreshold');
    }
  });

  it('isolates the cached mask from the same module without clipping and from unsupported variants', () => {
    const { add, program } = fixture();
    const plain = add({ alphaClip: false }).input;
    const mask = add().input;
    expect(mask.customShadowShaderKey).not.toEqual(plain.customShadowShaderKey);
    for (const input of [
      plain,
      add({ skinned: true }).input,
      add({ forwardOnly: true }).input,
      add({ queue: 3000 }).input,
      add({ renderState: { depthWriteEnabled: false } }).input,
      add({ renderState: { blend: { color: {}, alpha: {} } } }).input,
      add({ renderState: { alphaToCoverageEnabled: true } }).input,
      add({ staticSwitches: { alphaHash: true } }).input,
      add({
        surfaceWgsl: `${surfaceWgsl}\nfn deform_vertex(input: SurfaceVertexInput) -> SurfaceVertex { return surfaceVertex(input); }`,
      }).input,
    ]) {
      expect(input.alphaMode).not.toBe('mask');
      if (input.customDeferredGbufferShaderKey !== undefined) {
        expect(program(input.customDeferredGbufferShaderKey).code).not.toContain(
          'materialOutputAlpha(',
        );
      }
      const { code } = program(input.customShadowShaderKey);
      expect(code.slice(code.indexOf('@fragment'))).toContain('textureSample(t_albedo');
    }
  });
});

describe('Doc-WGSL compile regression gate (custom-surface-shaders.md)', () => {
  function extractDocSurfaceSnippets(doc: string) {
    const blocks: Array<{
      readonly label: string;
      readonly parameters: MaterialParameter[];
      readonly values: Record<string, MaterialValue>;
      readonly surfaceWgsl: string;
    }> = [];
    const callRe = /const\s+(\w+)\s*=\s*Materials\.(?:standard|surface)\s*\(\{([\s\S]*?)\n\}\);/g;
    for (const match of doc.matchAll(callRe)) {
      const label = match[1] as string;
      const body = match[2] ?? '';
      const wgsl = /surfaceWgsl\s*:\s*(?:\/\*\s*wgsl\s*\*\/\s*)?`([\s\S]*?)`/.exec(body)?.[1];
      if (!wgsl) continue;
      const parameters: MaterialParameter[] = [];
      const values: Record<string, MaterialValue> = {};
      const paramsSection = /parameters\s*:\s*\[([\s\S]*?)\]/.exec(body)?.[1] ?? '';
      for (const p of paramsSection.matchAll(
        /\{\s*name\s*:\s*'([^']+)'\s*,\s*type\s*:\s*'([^']+)'/g,
      )) {
        const name = p[1] as string;
        const type = p[2] as MaterialParameter['type'];
        parameters.push({ name, type });
        values[name] = type === 'texture' ? { texture: 42 as never } : 0.5;
      }
      blocks.push({ label, parameters, values, surfaceWgsl: wgsl });
    }
    return blocks;
  }

  it('compiles and Naga-validates every inline surfaceWgsl example in custom-surface-shaders.md', async () => {
    const doc = readFileSync(
      fileURLToPath(new URL('../../../shader/features/custom-surface-shaders.md', import.meta.url)),
      'utf8',
    );
    const snippets = extractDocSurfaceSnippets(doc);
    expect(snippets.map((s) => s.label)).toContain('mossyStone');
    expect(snippets.length).toBeGreaterThanOrEqual(3);

    const wasm = await ensureReady();
    for (const snippet of snippets) {
      const registeredShaders: Array<{ readonly key: string; readonly code: string }> = [];
      const source = {
        supportsScene4Bgl: true,
        registerCustomShader: (key: string, shaderSource: SceneShaderSource) => {
          registeredShaders.push({ key, code: linkForwardPass(shaderSource, false).code });
          return { ok: true, value: registeredShaders.length };
        },
      } as unknown as KernelSceneSource;
      const mat = Materials.standard({
        parameters: snippet.parameters,
        values: snippet.values,
        surfaceWgsl: snippet.surfaceWgsl,
      });
      const resolved = new KernelCustomSurfaceSync().resolveSurface(
        source,
        mat,
        undefined,
        undefined,
        undefined,
      );
      expect(resolved?.compiledWgsl, `resolveSurface failed for ${snippet.label}`).toBeDefined();
      expect(
        registeredShaders.length,
        `expected custom shaders for ${snippet.label}`,
      ).toBeGreaterThan(0);

      for (const { key, code } of registeredShaders) {
        try {
          const parsed = wasm.parse(code);
          const validated = (wasm.validate as unknown as (m: unknown) => { free(): void })(parsed);
          validated.free();
        } catch (e) {
          throw new Error(
            `Naga validation failed for custom-surface-shaders.md (${snippet.label} / ${key}): ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }
    }
  });
});
