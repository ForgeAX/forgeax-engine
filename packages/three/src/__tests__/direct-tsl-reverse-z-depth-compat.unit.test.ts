import type {
  KernelAssetApi,
  KernelRenderGraph,
  RenderKernelExecutionTarget,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '@forgeax/engine-render-kernel';
import { ao } from 'three/examples/jsm/tsl/display/GTAONode.js';
import { NoToneMapping, PerspectiveCamera, Scene } from 'three/src/Three.Core.js';
import {
  Fn,
  float,
  mrt,
  normalView,
  output,
  pass,
  screenUV,
  texture,
  uniform,
  vec3,
  vec4,
} from 'three/src/Three.TSL.js';
import { describe, expect, it } from 'vitest';
import { compileDirectTslPostGraph } from '../direct/direct-tsl-post-compiler';
import { DirectTslPostController } from '../direct/direct-tsl-post-controller';
import {
  foldConstantScreenDerivativesInWgsl,
  resolveFlattenedDepthVarNames,
  restoreStandardZInWgsl,
} from '../direct/direct-tsl-wgsl-host';
import { DepthTexture, LessEqualCompare } from '../index';

describe('Reverse-Z TSL compatibility WGSL rewriting and post compiler contracts', () => {
  it('rewrites only targeted depth vars and shadow compare vars while preserving comments and other textures', () => {
    const sampleWgsl = /* wgsl */ `
@binding( 0 ) @group( 0 ) var nodeUniform0 : texture_depth_2d;
@binding( 1 ) @group( 0 ) var nodeUniform1 : texture_depth_multisampled_2d;
@binding( 2 ) @group( 0 ) var nodeUniform2 : texture_depth_2d;
@binding( 3 ) @group( 0 ) var nodeUniform2_sampler : sampler_comparison;
@binding( 4 ) @group( 0 ) var extDepth : texture_depth_2d;
// textureLoad( nodeUniform0, vec2<u32>(0u, 0u), 0u ) comment must remain untouched
fn helper(px: vec2<u32>, uv: vec2<f32>, s: vec3<f32>) -> f32 {
  let d0 = textureLoad( nodeUniform0, px, 0u );
  let d1 = textureLoad( nodeUniform1, px, 0u );
  let dExt = textureLoad( extDepth, px, 0u );
  let g = textureGather( nodeUniform0, nodeUniform2_sampler, uv );
  let sh = textureSampleCompare( nodeUniform2, nodeUniform2_sampler, uv, s.z - 0.002 );
  let nested = textureSampleCompareLevel( nodeUniform2, nodeUniform2_sampler, uv, textureLoad( nodeUniform0, px, 0u ) );
  return d0 + d1 + dExt + g.x + sh + nested + f32(textureDimensions(nodeUniform0).x);
}`;

    const mainVars = resolveFlattenedDepthVarNames(sampleWgsl, new Set([0, 1]));
    const shadowVars = resolveFlattenedDepthVarNames(sampleWgsl, new Set([2]));
    expect(Array.from(mainVars).sort()).toEqual(['nodeUniform0', 'nodeUniform1']);
    expect(Array.from(shadowVars)).toEqual(['nodeUniform2']);

    const rewritten = restoreStandardZInWgsl(sampleWgsl, {
      depthValueVars: mainVars,
      shadowCompareVars: shadowVars,
    });

    expect(rewritten).toContain(
      '// textureLoad( nodeUniform0, vec2<u32>(0u, 0u), 0u ) comment must remain untouched',
    );
    expect(rewritten).toContain('let d0 = (1.0 - textureLoad( nodeUniform0, px, 0u ));');
    expect(rewritten).toContain('let d1 = (1.0 - textureLoad( nodeUniform1, px, 0u ));');
    expect(rewritten).toContain('let dExt = textureLoad( extDepth, px, 0u );');
    expect(rewritten).toContain(
      'let g = (vec4<f32>(1.0) - textureGather( nodeUniform0, nodeUniform2_sampler, uv ));',
    );
    expect(rewritten).toContain(
      'let sh = textureSampleCompare( nodeUniform2, nodeUniform2_sampler, uv, (1.0 - (s.z - 0.002)));',
    );
    expect(rewritten).toContain(
      'textureSampleCompareLevel( nodeUniform2, nodeUniform2_sampler, uv, (1.0 - ((1.0 - textureLoad( nodeUniform0, px, 0u )))));',
    );
    expect(rewritten).toContain('f32(textureDimensions(nodeUniform0).x)');
  });

  it('restores scene-depth in WGSL post passes while leaving external DepthTexture and builtin-gtao untouched', () => {
    const scene = new Scene();
    const camera = new PerspectiveCamera(60, 1, 0.5, 50);
    const scenePass = pass(scene, camera);
    scenePass.setMRT(mrt({ output, normal: normalView }));
    const extDepth = new DepthTexture(4, 4);
    const tExt = texture(extDepth);

    const out = Fn(() => {
      const mainD = scenePass.getTextureNode('depth').sample(screenUV).r;
      const extD = tExt.sample(screenUV).r;
      const aoNode = ao(
        scenePass.getTextureNode('depth'),
        scenePass.getTextureNode('normal'),
        camera,
      );
      return vec4(vec3(mainD, extD, aoNode.r), float(1));
    })();

    const plan = compileDirectTslPostGraph(out, false, undefined, NoToneMapping);
    expect(plan).toBeDefined();
    const wgslPass = plan?.passes.find((p) => p.kind === 'wgsl-builder');
    expect(wgslPass?.kind).toBe('wgsl-builder');
    if (wgslPass?.kind !== 'wgsl-builder') return;

    const mainDepthBindings = new Set(
      wgslPass.textureBindings
        .filter((tb) => tb.source.kind === 'scene-depth')
        .map((tb) => tb.flatBinding),
    );
    const extDepthBindings = new Set(
      wgslPass.textureBindings
        .filter((tb) => tb.source.kind === 'external-texture')
        .map((tb) => tb.flatBinding),
    );
    expect(mainDepthBindings.size).toBeGreaterThan(0);
    expect(extDepthBindings.size).toBeGreaterThan(0);

    const mainVars = resolveFlattenedDepthVarNames(wgslPass.wgsl, mainDepthBindings);
    const extVars = resolveFlattenedDepthVarNames(wgslPass.wgsl, extDepthBindings);
    for (const v of mainVars) {
      expect(wgslPass.wgsl).toContain(`(1.0 - textureLoad( ${v}`);
    }
    for (const v of extVars) {
      expect(wgslPass.wgsl).toContain(`textureLoad( ${v}`);
      expect(wgslPass.wgsl).not.toContain(`(1.0 - textureLoad( ${v}`);
    }
    if (wgslPass.wgslMsaa !== undefined) {
      for (const v of mainVars) {
        expect(wgslPass.wgslMsaa).toContain(`(1.0 - textureLoad( ${v}`);
      }
    }
    expect(plan?.passes.some((p) => p.kind === 'builtin-gtao')).toBe(true);
  });

  it('activates Reverse-Z shader variant & greater-equal sampler only when bound external depth has isReverseZDepth=true', () => {
    const samplers: Array<{ readonly id: number; readonly compare: string }> = [];
    const shaders: Array<{ readonly id: number; readonly code: string }> = [];
    let nextSampler = 1;
    let nextShader = 10;
    let lastDrawnShader = 0;

    const assets = {
      registerShaderProgram(desc: { readonly code: string }) {
        const id = nextShader++;
        shaders.push({ id, code: desc.code });
        return { ok: true as const, value: id as ShaderProgramId };
      },
      destroyShaderProgram() {},
      destroyBuffer() {},
      destroySampler() {},
      destroyTexture() {},
      createTexture() {
        return { ok: true as const, value: 99 as TextureId };
      },
      createSampler(desc: { readonly compare?: string }) {
        const id = nextSampler++;
        samplers.push({ id, compare: desc.compare ?? 'none' });
        return { ok: true as const, value: id as SamplerId };
      },
    } as unknown as KernelAssetApi;

    let externalFlag = false;
    const extDepth = new DepthTexture(4, 4);
    extDepth.compareFunction = LessEqualCompare;
    const extId = 55 as TextureId;

    const controller = new DirectTslPostController(
      assets,
      'rgba16float',
      'bgra8unorm',
      {} as RenderKernelExecutionTarget,
      () => ({
        textureId: extId,
        isDepthTexture: true,
        ...(externalFlag ? { isReverseZDepth: true } : {}),
      }),
    );

    const scene = new Scene();
    const camera = new PerspectiveCamera(60, 1, 0.5, 50);
    const scenePass = pass(scene, camera);
    const tSh = texture(extDepth);
    const uZero = uniform(0);
    const out = Fn(() => {
      const lit = tSh.sample(screenUV).compare(float(0.5));
      const base = scenePass.getTextureNode().sample(screenUV).rgb.mul(uZero);
      return vec4(base.add(vec3(lit, lit, lit)), 1);
    })();
    const plan = compileDirectTslPostGraph(out, false, undefined, NoToneMapping);
    expect(plan).toBeDefined();
    if (!plan) return;

    const boundSamplers: number[] = [];
    let passCallbacks:
      | {
          prepare: (f: unknown, r: unknown) => void;
          encode: (p: unknown, f: unknown) => void;
        }
      | undefined;

    const builder = {
      createTexture() {
        return { ok: true as const, value: { kind: 'graph-texture', id: 1 } };
      },
      importTexture() {
        return { ok: true as const, value: { kind: 'graph-texture', id: 5 } };
      },
      view(h: unknown) {
        return h;
      },
      addRasterPass(
        _name: string,
        desc: {
          prepare: (f: unknown, r: unknown) => void;
          encode: (p: unknown, f: unknown) => void;
        },
      ) {
        passCallbacks = desc;
        return { ok: true as const, value: undefined };
      },
    } as unknown as Parameters<KernelRenderGraph['addRasterPass']> extends never
      ? never
      : Parameters<typeof controller.feature.install>[0];

    controller.sync(plan, camera, NoToneMapping, 1);
    const resInstall = controller.feature.install(builder, {
      currentColor: { kind: 'graph-texture', id: 2 } as never,
      outputTarget: { kind: 'graph-texture', id: 3 } as never,
      sceneDepth: { kind: 'graph-texture', id: 4 } as never,
    });
    expect(resInstall.ok).toBe(true);
    expect(passCallbacks).toBeDefined();

    const frame = { width: 64, height: 64, sampleCount: 1, postSampler: 999 as SamplerId };
    const bindingResources = {
      beginBindingSet: () => ({
        bindSampler: (_slot: number, id: number) => boundSamplers.push(id),
        bindTextureView() {},
        bindBuffer() {},
        bindUniformBuffer() {},
        bindUniformSlice() {},
        finish: () => 1,
      }),
      writeUniform: () => ({ offset: 0, size: 16 }),
      bindTexture() {},
      bindUniform() {},
    };
    const passEncoder = {
      drawFullscreen: (shaderId: number) => {
        lastDrawnShader = shaderId;
      },
    };

    // Pass 1: normal Standard-Z external depth -> uses less-equal sampler and original shader.
    passCallbacks?.prepare(frame, bindingResources);
    passCallbacks?.encode(passEncoder, frame);
    expect(samplers).toEqual([{ id: 1, compare: 'less-equal' }]);
    expect(boundSamplers.at(-1)).toBe(1);
    expect(shaders.length).toBe(1);
    expect(lastDrawnShader).toBe(shaders[0]?.id);

    // Pass 2: live switch to Reverse-Z shadow proxy -> compiles 1.0-ref variant and greater-equal sampler.
    externalFlag = true;
    passCallbacks?.prepare(frame, bindingResources);
    passCallbacks?.encode(passEncoder, frame);
    expect(samplers).toEqual([
      { id: 1, compare: 'less-equal' },
      { id: 2, compare: 'greater-equal' },
    ]);
    expect(boundSamplers.at(-1)).toBe(2);
    expect(shaders.length).toBe(2);
    expect(lastDrawnShader).toBe(shaders[1]?.id);
    expect(shaders[1]?.code).toContain('(1.0 - (0.5f))');

    controller.dispose();
  });

  it('folds constant-expression screen-space derivatives to avoid DX12 DXC f64 intrinsic errors', () => {
    const sampleWgsl = [
      'fn helper_a(x: f32) -> f32 {',
      '  let nodeConst14 = ( 0.0f * 0.62f );',
      '  let chained = nodeConst14 + 1.0f;',
      '  let a = dpdx( nodeConst14 ) + (- dpdy( nodeConst14 ));',
      '  let b = fwidth( chained ) + dpdx( 0.0f ) + dpdy( vec2<f32>( 0.0f ) ).x;',
      '  return a + b + x;',
      '}',
      'fn helper_b(v: vec2<f32>) -> vec2<f32> {',
      '  let nodeConst14 = v * 2.0f;',
      '  var mutableZero = 0.0f;',
      '  mutableZero = v.x;',
      '  return dpdx( nodeConst14 ) + vec2<f32>( dpdy( mutableZero ) );',
      '}',
    ].join('\n');

    const folded = foldConstantScreenDerivativesInWgsl(sampleWgsl);
    // Constant derivatives in helper_a are folded cleanly to typed zero expressions
    expect(folded).toContain('((nodeConst14) * 0.0f)');
    expect(folded).toContain('((chained) * 0.0f)');
    expect(folded).toContain('((0.0f) * 0.0f)');
    expect(folded).toContain('((vec2<f32>( 0.0f )) * 0.0f)');
    // Non-constant and mutable derivatives in helper_b (even with same ident name!) stay intact
    expect(folded).toContain('dpdx( nodeConst14 )');
    expect(folded).toContain('dpdy( mutableZero )');
  });
});
