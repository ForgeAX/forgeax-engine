// Camera.postEffects KernelRenderFeature executing cooked current-output post-process
// materials in camera-declared order with ping-pong HDR targets and optional depth reads.

import type { KernelOwnedAssetApi } from '../../contract.js';
import type { KernelError, Result } from '../../errors.js';
import { ok } from '../../errors.js';
import type {
  KernelGraphTextureHandle,
  KernelRenderFeature,
  KernelRenderFeatureStage,
} from '../../graph/types.js';
import type { BindingSetId, ShaderProgramId } from '../../handles.js';
import { kernelMat4Invert } from '../math.js';
import type { KernelStandardPipelineFrame } from '../types.js';

/** Matches `VIEW_UNIFORM_BYTES` (`struct View` in `forgeax_view::common`). */
const VIEW_UBO_BYTES = 1408;
const VIEW_UBO_FLOATS = VIEW_UBO_BYTES / 4;

export interface CameraPostEffectPassInput {
  readonly shaderKey: string;
  readonly code: string;
  readonly usesDepth: boolean;
  readonly paramBytes: Uint8Array;
}

export interface CameraPostEffectsKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly enabled?: boolean | undefined;
}

export interface CameraPostEffectsKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  /**
   * Updates the ordered post-effect chain.
   * Returns `true` when the pass count or depth-read topology changed and the graph must rebuild.
   */
  setEffects(effects: readonly CameraPostEffectPassInput[]): boolean;
  /** Returns `true` when one or more camera post-effects are active (signals TSR fused half bypass). */
  hasActiveEffects(): boolean;
  dispose(): void;
}

interface CompiledCameraPostEffect {
  readonly shaderId: ShaderProgramId;
  readonly usesDepth: boolean;
  readonly paramBytes: Uint8Array;
}

function packCommonViewUbo(
  frame: KernelStandardPipelineFrame,
  outF32: Float32Array,
  invVpScratch: Float32Array,
): void {
  outF32.fill(0);
  outF32.set(frame.camera.viewProj.subarray(0, 16), 0);
  outF32[23] = frame.width;
  outF32[24] = frame.camera.position[0];
  outF32[25] = frame.camera.position[1];
  outF32[26] = frame.camera.position[2];
  outF32[27] = frame.height;
  kernelMat4Invert(frame.camera.viewProj, invVpScratch);
  outF32.set(invVpScratch, 44);
}

export function createCameraPostEffectsKernelFeature(
  assets: KernelOwnedAssetApi,
  options: CameraPostEffectsKernelFeatureOptions = {},
): Result<CameraPostEffectsKernelFeatureHandle, KernelError> {
  const hdrFormat = options.hdrFormat ?? 'rgba16float';
  const prefix = options.name ?? 'kernel.camera-post-effects';

  const shaderCache = new Map<string, ShaderProgramId>();
  let activeEffects: readonly CompiledCameraPostEffect[] = [];
  let lastTopologySig = '';

  const viewUboF32 = new Float32Array(VIEW_UBO_FLOATS);
  const viewUboBytes = new Uint8Array(viewUboF32.buffer);
  const invVpScratch = new Float32Array(16);
  const zeroInputsBytes = new Uint8Array(16);

  const compileEffectShader = (shaderKey: string, code: string): ShaderProgramId | undefined => {
    const cached = shaderCache.get(shaderKey);
    if (cached !== undefined) return cached;
    const res = assets.registerShaderProgram({
      code,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [hdrFormat],
      label: `${prefix}.${shaderKey}`,
    });
    if (!res.ok) return undefined;
    shaderCache.set(shaderKey, res.value);
    return res.value;
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: prefix,
    stage: options.stage ?? 'after-motion-blur',
    after: ['kernel.ssgi'],
    before: ['kernel.post-scene-color-half', 'kernel.auto-exposure'],
    enabled: options.enabled ?? true,
    install(builder, targets) {
      if (activeEffects.length === 0) return ok(undefined);
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const depthSource =
        targets.resolvedDepth ?? targets.extras?.resolvedDepth ?? targets.sceneDepth;
      const depthView =
        depthSource !== undefined ? builder.view(depthSource, { aspect: 'depth-only' }) : undefined;

      const pingRes = builder.createTexture(`${prefix}.ping`, { format: hdrFormat });
      if (!pingRes.ok) return pingRes;
      const pingTex: KernelGraphTextureHandle = pingRes.value;
      let pongTex: KernelGraphTextureHandle | undefined;
      if (activeEffects.length > 1) {
        const pongRes = builder.createTexture(`${prefix}.pong`, { format: hdrFormat });
        if (!pongRes.ok) return pongRes;
        pongTex = pongRes.value;
      }

      let lastOutput: KernelGraphTextureHandle = srcColor;
      for (let i = 0; i < activeEffects.length; i++) {
        const passIndex = i;
        const passInput: KernelGraphTextureHandle =
          passIndex === 0 ? srcColor : passIndex % 2 === 1 ? pingTex : (pongTex ?? pingTex);
        const passOutput: KernelGraphTextureHandle =
          passIndex % 2 === 0 ? pingTex : (pongTex ?? pingTex);
        const usesDepth = activeEffects[passIndex]?.usesDepth === true && depthView !== undefined;
        let bg0 = 0;
        let bg1 = 0;
        let boundShader = 0 as ShaderProgramId;

        const passRes = builder.addRasterPass(`${prefix}.pass-${passIndex}`, {
          reads: usesDepth ? [passInput, depthView] : [passInput],
          colorAttachments: [
            { target: passOutput, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
          ],
          prepare: (frame, res) => {
            const effect = activeEffects[passIndex];
            if (effect === undefined) {
              bg0 = 0;
              bg1 = 0;
              return;
            }
            boundShader = effect.shaderId;
            packCommonViewUbo(frame, viewUboF32, invVpScratch);
            const viewSlice = res.writeUniform(viewUboBytes);
            const inputsSlice = res.writeUniform(zeroInputsBytes);
            const b0 = res.beginBindingSet();
            b0.bindUniformSlice(0, viewSlice.offset, viewSlice.length);
            res.bindTexture(b0, 1, passInput);
            if (usesDepth) {
              res.bindTexture(b0, 2, depthView);
            }
            b0.bindUniformSlice(3, inputsSlice.offset, inputsSlice.length);
            bg0 = b0.finish();

            const matSlice = res.writeUniform(effect.paramBytes);
            const b1 = res.beginBindingSet();
            b1.bindUniformSlice(0, matSlice.offset, matSlice.length);
            bg1 = b1.finish();
          },
          encode: (pass) => {
            if (bg0 === 0 || bg1 === 0 || boundShader === 0) return;
            pass.setShaderPipeline(boundShader, 0, 1, 0);
            pass.setBindGroup(0, bg0 as BindingSetId);
            pass.setBindGroup(1, bg1 as BindingSetId);
            pass.draw(3, 1, 0, 0);
          },
        });
        if (!passRes.ok) return passRes;
        lastOutput = passOutput;
      }

      targets.setCurrentColor?.(lastOutput);
      return ok(undefined);
    },
  };

  let disposed = false;
  return ok({
    feature,
    setEffects(effects) {
      const compiled: CompiledCameraPostEffect[] = [];
      for (const eff of effects) {
        const shaderId = compileEffectShader(eff.shaderKey, eff.code);
        if (shaderId === undefined) continue;
        compiled.push({
          shaderId,
          usesDepth: eff.usesDepth,
          paramBytes: eff.paramBytes,
        });
      }
      activeEffects = compiled;
      const nextSig = compiled.map((e) => (e.usesDepth ? 'd' : 'c')).join('');
      const changed = nextSig !== lastTopologySig;
      lastTopologySig = nextSig;
      return changed;
    },
    hasActiveEffects(): boolean {
      return !disposed && activeEffects.length > 0;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const shaderId of shaderCache.values()) {
        assets.destroyShaderProgram(shaderId);
      }
      shaderCache.clear();
      activeEffects = [];
      lastTopologySig = '';
    },
  });
}
