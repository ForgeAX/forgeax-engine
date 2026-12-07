// Native KernelRenderFeature compiling Three.js `scene.fogNode` TSL expressions directly via
// Three.js's official `WGSLNodeBuilder` and evaluating them per-pixel in HDR space at stage
// `'after-transparent'` against the shared `targets.currentColor` and `targets.sceneDepth`.
// Eliminates the `fog-node-approximated` / `fog-node-unsupported` degradation path.

import {
  type BindingSetId,
  COLOR_DOMAIN_LINEAR_HDR,
  type KernelAssetApi,
  type KernelRenderFeature,
  type KernelStandardPipelineFrame,
  kernelMat4Invert,
  ok,
  type ShaderProgramId,
} from '@forgeax/engine-render-kernel';
import {
  type Camera,
  DepthTexture,
  Matrix4,
  NoToneMapping,
  type Object3D,
  Texture,
} from 'three/src/Three.Core.js';
import { context, Fn, output, screenUV, texture, uniform, vec4 } from 'three/src/Three.TSL.js';
import {
  bindWgslUniform,
  type CompiledWgslFullscreenPass,
  compileFullscreenFragmentWithWgslBuilder,
  updateWgslFrame,
  type WgslFlatBinding,
} from './direct-tsl-wgsl-host';

export const DIRECT_FOG_NODE_FEATURE_NAME = 'three.direct.fog-node';

interface CompiledFogProgram {
  readonly fogNode: object;
  readonly compiled: CompiledWgslFullscreenPass;
  readonly compiledMsaa: CompiledWgslFullscreenPass;
  readonly shaderId: ShaderProgramId;
  readonly shaderMsaaId: ShaderProgramId;
  readonly sceneColorTex: Texture;
  readonly sceneDepthTex: DepthTexture;
  readonly invProjUniform: { value: Matrix4 };
  readonly invViewProjUniform: { value: Matrix4 };
}

function patchWorldAndViewVaryings(wgsl: string): string {
  // Replace fullscreen-quad varyings for `positionWorld` / `positionView` if referenced by a
  // custom fogNode expression, reconstructing them from the already-computed depth coordinates
  // when present, or preserving standard `getViewZ` evaluation.
  let out = wgsl;
  if (out.includes('v_positionWorld') && out.includes('_fx_recon_world')) {
    out = out.replace(/\b\w+\.v_positionWorld\b/g, '_fx_recon_world');
  }
  if (out.includes('v_positionView') && out.includes('_fx_recon_view')) {
    out = out.replace(/\b\w+\.v_positionView\b/g, '_fx_recon_view');
  }
  return out;
}

function buildFogNodeRoot(
  fogNode: object,
  sceneColorTex: Texture,
  sceneDepthTex: DepthTexture,
  invProjU: unknown,
  invViewProjU: unknown,
): unknown {
  return Fn(() => {
    const d = (texture(sceneDepthTex, screenUV) as { x: unknown }).x as {
      greaterThanEqual(v: number): { select(a: unknown, b: unknown): unknown };
    };
    const sc = texture(sceneColorTex, screenUV);
    const uvX = (screenUV as { x: { mul(n: number): { sub(n: number): unknown } } }).x
      .mul(2.0)
      .sub(1.0);
    const uvY = (
      screenUV as {
        y: { oneMinus(): { mul(n: number): { sub(n: number): unknown } } };
      }
    ).y
      .oneMinus()
      .mul(2.0)
      .sub(1.0);
    const ndc = vec4(uvX as never, uvY as never, d as never, 1.0);
    const vpH = (
      invProjU as {
        mul(n: unknown): { xyz: { div(w: unknown): { toVar(name: string): unknown } }; w: unknown };
      }
    ).mul(ndc);
    const reconView = vpH.xyz.div(vpH.w).toVar('_fx_recon_view') as { z: unknown };
    const wpH = (
      invViewProjU as {
        mul(n: unknown): { xyz: { div(w: unknown): { toVar(name: string): unknown } }; w: unknown };
      }
    ).mul(ndc);
    const reconWorld = wpH.xyz.div(wpH.w).toVar('_fx_recon_world');
    // Keep reconWorld referenced in-scope for height fog expressions
    const _worldRef = (reconWorld as { y: { mul(n: number): unknown } }).y.mul(0.0);
    (output as unknown as { assign(v: unknown): void }).assign(sc);
    const fogged = context(fogNode as never, {
      getViewZ: () => (reconView.z as { add(v: unknown): unknown }).add(_worldRef),
    });
    const foggedVec4 = vec4(fogged as never);
    return d.greaterThanEqual(0.9999).select(sc, foggedVec4);
  })();
}

export class DirectFogNodeController {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly featureName = DIRECT_FOG_NODE_FEATURE_NAME;
  private readonly assets: KernelAssetApi;
  private readonly hdrFormat: GPUTextureFormat;
  private readonly cache = new WeakMap<object, CompiledFogProgram>();
  private readonly liveShaders = new Map<
    number,
    { readonly shaderId: ShaderProgramId; readonly shaderMsaaId: ShaderProgramId }
  >();
  private readonly gcRegistry: FinalizationRegistry<number> | undefined;
  private nextProgramId = 1;
  private disposed = false;
  private active: CompiledFogProgram | undefined;
  private liveCamera: Camera | undefined;
  private readonly invProjScratch = new Float32Array(16);
  private readonly invVpScratch = new Float32Array(16);

  constructor(assets: KernelAssetApi, hdrFormat: GPUTextureFormat) {
    this.assets = assets;
    this.hdrFormat = hdrFormat;
    this.gcRegistry =
      typeof FinalizationRegistry === 'function'
        ? new FinalizationRegistry<number>((programId) => {
            if (this.disposed) return;
            this.destroyShaderPair(programId);
          })
        : undefined;
    this.feature = {
      name: DIRECT_FOG_NODE_FEATURE_NAME,
      stage: 'after-transparent',
      enabled: false,
      install: (builder, targets) => this.installPass(builder, targets),
    };
  }

  private compileFogProgram(
    fogNode: object,
    scene: Object3D,
    camera: Camera,
  ): CompiledFogProgram | undefined {
    const cached = this.cache.get(fogNode);
    if (cached !== undefined) return cached;

    const sceneColorTex = new Texture();
    const sceneDepthTex = new DepthTexture(1, 1);
    const invProjUniform = uniform(new Matrix4()) as unknown as { value: Matrix4 };
    const invViewProjUniform = uniform(new Matrix4()) as unknown as { value: Matrix4 };
    const rootNode = buildFogNodeRoot(
      fogNode,
      sceneColorTex,
      sceneDepthTex,
      invProjUniform,
      invViewProjUniform,
    );

    const compiled = compileFullscreenFragmentWithWgslBuilder(rootNode, {
      scene,
      camera,
      msaaDepth: false,
      toneMapping: NoToneMapping,
    });
    const compiledMsaa = compileFullscreenFragmentWithWgslBuilder(rootNode, {
      scene,
      camera,
      msaaDepth: true,
      toneMapping: NoToneMapping,
    });

    const reg = this.assets.registerShaderProgram({
      code: patchWorldAndViewVaryings(compiled.wgsl),
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [this.hdrFormat],
      label: 'three.direct.fog-node',
    });
    if (!reg.ok) return undefined;

    const regMsaa = this.assets.registerShaderProgram({
      code: patchWorldAndViewVaryings(compiledMsaa.wgsl),
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [this.hdrFormat],
      label: 'three.direct.fog-node.msaa',
    });
    if (!regMsaa.ok) {
      this.assets.destroyShaderProgram(reg.value);
      return undefined;
    }

    const prog: CompiledFogProgram = {
      fogNode,
      compiled,
      compiledMsaa,
      shaderId: reg.value,
      shaderMsaaId: regMsaa.value,
      sceneColorTex,
      sceneDepthTex,
      invProjUniform,
      invViewProjUniform,
    };
    const programId = this.nextProgramId++;
    this.liveShaders.set(programId, { shaderId: reg.value, shaderMsaaId: regMsaa.value });
    this.gcRegistry?.register(fogNode, programId);
    this.cache.set(fogNode, prog);
    return prog;
  }

  private destroyShaderPair(programId: number): void {
    const pair = this.liveShaders.get(programId);
    if (pair === undefined) return;
    this.liveShaders.delete(programId);
    this.assets.destroyShaderProgram(pair.shaderId);
    this.assets.destroyShaderProgram(pair.shaderMsaaId);
  }

  get liveProgramCount(): number {
    return this.liveShaders.size;
  }

  /**
   * Synchronizes the active `scene.fogNode`.
   * Returns `{ enabled, changed }` so the host enables/invalidates the RenderGraph only on change.
   */
  sync(
    fogNode: object | null | undefined,
    scene: Object3D,
    camera: Camera,
  ): { readonly enabled: boolean; readonly changed: boolean } {
    if (fogNode == null || typeof fogNode !== 'object') {
      const changed = this.active !== undefined;
      this.active = undefined;
      this.liveCamera = undefined;
      return { enabled: false, changed };
    }
    this.liveCamera = camera;
    let prog: CompiledFogProgram | undefined;
    try {
      prog = this.compileFogProgram(fogNode, scene, camera);
    } catch {
      prog = undefined;
    }
    if (prog === undefined) {
      const changed = this.active !== undefined;
      this.active = undefined;
      this.liveCamera = undefined;
      return { enabled: false, changed };
    }
    const changed = this.active !== prog;
    this.active = prog;
    return { enabled: true, changed };
  }

  private installPass(
    builder: Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[0],
    targets: Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[1],
  ): ReturnType<KernelRenderFeature<KernelStandardPipelineFrame>['install']> {
    if (this.active === undefined || targets.sceneDepth === undefined) {
      return ok(undefined);
    }
    const hdrIn = targets.currentColor ?? targets.sceneColor;
    const depthView = builder.view(targets.sceneDepth, { aspect: 'depth-only' });
    const hdrOutRes = builder.createTexture('three.direct.fog-node.out', {
      format: this.hdrFormat,
      colorDomain: COLOR_DOMAIN_LINEAR_HDR,
    });
    if (!hdrOutRes.ok) return hdrOutRes;
    const hdrOut = hdrOutRes.value;

    let bgId = 0;
    const passRes = builder.addRasterPass('three.direct.fog-node.pass', {
      reads: [hdrIn, depthView],
      colorAttachments: [
        { target: hdrOut, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
      ],
      prepare: (frame, res) => {
        const prog = this.active;
        if (prog === undefined) {
          bgId = 0;
          return;
        }
        const isMsaa = frame.sampleCount === 4 && frame.outputTextureIds === undefined;
        const compiled = isMsaa ? prog.compiledMsaa : prog.compiled;

        if (frame.camera.proj !== undefined) {
          kernelMat4Invert(frame.camera.proj, this.invProjScratch);
          prog.invProjUniform.value.fromArray(this.invProjScratch);
        }
        kernelMat4Invert(frame.camera.viewProj, this.invVpScratch);
        prog.invViewProjUniform.value.fromArray(this.invVpScratch);

        compiled.host.setViewport(frame.width, frame.height);
        compiled.host.setToneMapping(NoToneMapping, 1.0);
        updateWgslFrame(compiled, this.liveCamera);

        const b = res.beginBindingSet();
        for (let i = 0; i < compiled.bindings.length; i++) {
          const bind = compiled.bindings[i] as WgslFlatBinding;
          if (bind.kind === 'sampler' || bind.kind === 'comparison-sampler') {
            b.bindSampler(bind.flatBinding, frame.postSampler);
          } else if (bind.kind === 'uniforms-group' || bind.kind === 'uniform-buffer') {
            bindWgslUniform(bind, b, res);
          } else if (bind.raw.texture === prog.sceneDepthTex || bind.isDepthTexture === true) {
            res.bindTexture(b, bind.flatBinding, depthView);
          } else {
            res.bindTexture(b, bind.flatBinding, hdrIn);
          }
        }
        bgId = b.finish();
      },
      encode: (pass, frame) => {
        const prog = this.active;
        if (prog === undefined || bgId === 0) return;
        const isMsaa = frame.sampleCount === 4 && frame.outputTextureIds === undefined;
        pass.drawFullscreen(isMsaa ? prog.shaderMsaaId : prog.shaderId, bgId as BindingSetId);
      },
    });
    if (!passRes.ok) return passRes;

    targets.setCurrentColor?.(hdrOut);
    return ok(undefined);
  }

  clearLiveRefs(): void {
    if (this.active === undefined) {
      this.liveCamera = undefined;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const id of Array.from(this.liveShaders.keys())) {
      this.destroyShaderPair(id);
    }
    this.liveShaders.clear();
    this.active = undefined;
    this.liveCamera = undefined;
  }
}
