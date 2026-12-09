// DBuffer Projected Decals KernelRenderFeature (UE5-aligned).
// Pass 1 (`decal-project`): directly executes `DECAL_PROJECT_DEPTH_WGSL` (`struct DecalParams`)
//   from `@forgeax/engine-shader` against Reverse-Z scene depth into 3 premultiplied `rgba16float`
//   DBuffer targets (`decal-color`, `decal-normal`, `decal-roughness`), uploading all decal
//   parameters in one 512-byte-strided uniform buffer.
// Pass 2 (`decal-apply`): composes the accumulated DBuffer into the active HDR scene color
//   using G-Buffer surface channels when available (Deferred) or depth-reconstructed surface
//   data (Forward).

import {
  DECAL_APPLY_DEFERRED_WGSL,
  DECAL_APPLY_HDR_FORWARD_WGSL,
  DECAL_APPLY_HDR_GBUFFER_WGSL,
  DECAL_PROJECT_DEPTH_WGSL,
} from '@forgeax/engine-shader';
import type { KernelAssetApi } from '../../contract.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type {
  KernelGraphTextureHandle,
  KernelRenderFeature,
  KernelRenderFeatureStage,
} from '../../graph/types.js';
import type {
  BindingSetId,
  BufferId,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '../../handles.js';
import { kernelMat4Invert } from '../math.js';
import { KERNEL_WGSL_IBL_ENERGY_COMP, KERNEL_WGSL_PBR_BRDF } from '../shared-shaders.js';
import type { KernelStandardPipelineFrame } from '../types.js';

export const PROJECTED_DECAL_MAX = 64;
export const PROJECTED_DECAL_PARAM_STRIDE = 512;
export const PROJECTED_DECAL_PARAM_WORDS = PROJECTED_DECAL_PARAM_STRIDE / 4;

const GPU_BUFFER_USAGE_UNIFORM = 0x0040;
const GPU_BUFFER_USAGE_COPY_DST = 0x0008;

export interface ProjectedDecalUvTransform {
  readonly scale?: readonly [number, number] | undefined;
  readonly offset?: readonly [number, number] | undefined;
  readonly rotation?: number | undefined;
  readonly physicalUvScale?: readonly [number, number] | undefined;
}

export interface ProjectedDecalDrawInput {
  readonly transform: Float32Array;
  readonly inverse: Float32Array;
  readonly baseColor: readonly [number, number, number, number];
  readonly colorOpacity: number;
  readonly normalOpacity: number;
  readonly roughnessOpacity: number;
  readonly opacity: number;
  readonly roughness: number;
  readonly normalScale: readonly [number, number];
  readonly normalThreshold: number;
  readonly hasNormalTexture: boolean;
  readonly roughnessChannel: number;
  readonly alphaCutoff: number;
  readonly colorTextureId?: TextureId | undefined;
  readonly normalTextureId?: TextureId | undefined;
  readonly roughnessTextureId?: TextureId | undefined;
  readonly colorUv?: ProjectedDecalUvTransform | undefined;
  readonly normalUv?: ProjectedDecalUvTransform | undefined;
  readonly roughnessUv?: ProjectedDecalUvTransform | undefined;
}

export interface ProjectedDecalKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly enabled?: boolean | undefined;
}

export interface ProjectedDecalKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  setDecals(decals: readonly ProjectedDecalDrawInput[]): void;
  setEnabled(enabled: boolean): void;
  getActiveCount(): number;
  dispose(): void;
}

const DECAL_PREMULTIPLIED_BLEND: GPUBlendState = {
  color: {
    srcFactor: 'src-alpha',
    dstFactor: 'one-minus-src-alpha',
    operation: 'add',
  },
  alpha: {
    srcFactor: 'one',
    dstFactor: 'one-minus-src-alpha',
    operation: 'add',
  },
};

function composeDecalApplyHdrWgsl(hasGBuffer: boolean): string {
  return [
    KERNEL_WGSL_IBL_ENERGY_COMP,
    KERNEL_WGSL_PBR_BRDF,
    hasGBuffer ? DECAL_APPLY_HDR_GBUFFER_WGSL : DECAL_APPLY_HDR_FORWARD_WGSL,
  ].join('\n');
}

function writeUvMatrix(
  out: Float32Array,
  offset: number,
  uv: ProjectedDecalUvTransform | undefined,
): void {
  const sx = uv?.scale?.[0] ?? 1;
  const sy = uv?.scale?.[1] ?? 1;
  const px = uv?.physicalUvScale?.[0] ?? 1;
  const py = uv?.physicalUvScale?.[1] ?? 1;
  const rot = uv?.rotation ?? 0;
  const c = Math.cos(rot);
  const s = Math.sin(rot);
  out[offset] = c * sx * px;
  out[offset + 1] = -s * sy * px;
  out[offset + 2] = (uv?.offset?.[0] ?? 0) * px;
  out[offset + 3] = 0;
  out[offset + 4] = s * sx * py;
  out[offset + 5] = c * sy * py;
  out[offset + 6] = (uv?.offset?.[1] ?? 0) * py;
  out[offset + 7] = 0;
}

function packDecalParams(out: Float32Array, index: number, decal: ProjectedDecalDrawInput): void {
  const off = index * PROJECTED_DECAL_PARAM_WORDS;
  out.fill(0, off, off + PROJECTED_DECAL_PARAM_WORDS);
  out.set(decal.inverse, off);
  out.set(decal.transform, off + 16);
  out[off + 32] = decal.baseColor[0];
  out[off + 33] = decal.baseColor[1];
  out[off + 34] = decal.baseColor[2];
  out[off + 35] = decal.baseColor[3];
  out[off + 36] = decal.colorOpacity;
  out[off + 37] = decal.normalOpacity;
  out[off + 38] = decal.roughnessOpacity;
  out[off + 39] = decal.opacity;
  out[off + 40] = decal.roughness;
  out[off + 41] = decal.normalScale[0];
  out[off + 42] = decal.normalScale[1];
  out[off + 43] = decal.normalThreshold;
  out[off + 44] = decal.hasNormalTexture ? 1 : 0;
  out[off + 45] = decal.roughnessChannel;
  out[off + 46] = decal.alphaCutoff;
  writeUvMatrix(out, off + 48, decal.colorUv);
  writeUvMatrix(out, off + 56, decal.normalUv);
  writeUvMatrix(out, off + 64, decal.roughnessUv);
}

export function createProjectedDecalKernelFeature(
  assets: KernelAssetApi,
  options: ProjectedDecalKernelFeatureOptions = {},
): Result<ProjectedDecalKernelFeatureHandle, KernelError> {
  const name = options.name ?? 'kernel.projected-decals';
  const stage: KernelRenderFeatureStage = options.stage ?? 'after-opaque';
  const hdrFormat: GPUTextureFormat = options.hdrFormat ?? 'rgba16float';
  let enabled = options.enabled ?? false;

  const projectShaderRes = assets.registerShaderProgram({
    code: DECAL_PROJECT_DEPTH_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_depth',
    layoutFamilyId: 0,
    bindGroupLayouts: [
      [{ binding: 0, buffer: { type: 'uniform' } }],
      [
        {
          binding: 0,
          buffer: {
            type: 'uniform',
            hasDynamicOffset: true,
            size: PROJECTED_DECAL_PARAM_STRIDE,
          },
        },
        { binding: 1, texture: { sampleType: 'depth', viewDimension: '2d' } },
        { binding: 3, texture: { sampleType: 'float', viewDimension: '2d' } },
        { binding: 4, texture: { sampleType: 'float', viewDimension: '2d' } },
        { binding: 5, texture: { sampleType: 'float', viewDimension: '2d' } },
        { binding: 6, sampler: { type: 'filtering' } },
        { binding: 7, sampler: { type: 'filtering' } },
        { binding: 8, sampler: { type: 'filtering' } },
      ],
    ],
    colorTargets: [
      { format: 'rgba16float', blendState: DECAL_PREMULTIPLIED_BLEND },
      { format: 'rgba16float', blendState: DECAL_PREMULTIPLIED_BLEND },
      { format: 'rgba16float', blendState: DECAL_PREMULTIPLIED_BLEND },
    ],
    label: `${name}.project`,
  });
  if (!projectShaderRes.ok) return projectShaderRes;
  const projectShader: ShaderProgramId = projectShaderRes.value;

  const applyGbufRes = assets.registerShaderProgram({
    code: composeDecalApplyHdrWgsl(true),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${name}.apply-gbuf`,
  });
  if (!applyGbufRes.ok) return applyGbufRes;
  const applyGbufShader: ShaderProgramId = applyGbufRes.value;

  const applyFwdRes = assets.registerShaderProgram({
    code: composeDecalApplyHdrWgsl(false),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${name}.apply-fwd`,
  });
  if (!applyFwdRes.ok) return applyFwdRes;
  const applyFwdShader: ShaderProgramId = applyFwdRes.value;

  const applyDeferredRes = assets.registerShaderProgram({
    code: DECAL_APPLY_DEFERRED_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: ['rg32uint', 'r32uint', 'r32uint'],
    label: `${name}.apply-deferred`,
  });
  if (!applyDeferredRes.ok) return applyDeferredRes;
  const applyDeferredShader: ShaderProgramId = applyDeferredRes.value;

  const paramBufBytes = PROJECTED_DECAL_MAX * PROJECTED_DECAL_PARAM_STRIDE;
  const paramBufRes = assets.createBuffer(
    {
      size: paramBufBytes,
      usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
      label: `${name}.params`,
    },
    new Uint8Array(paramBufBytes),
  );
  if (!paramBufRes.ok) return paramBufRes;
  const paramBuffer: BufferId = paramBufRes.value;

  const samplerRes = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  });
  if (!samplerRes.ok) return samplerRes;
  const linearSampler: SamplerId = samplerRes.value;

  const whiteTexRes = assets.createTexture(
    { width: 1, height: 1, format: 1, usage: 0x04 | 0x02, label: `${name}.default-white` },
    new Uint8Array([255, 255, 255, 255]),
  );
  if (!whiteTexRes.ok) return whiteTexRes;
  const defaultWhiteTex: TextureId = whiteTexRes.value;

  const flatNormalRes = assets.createTexture(
    { width: 1, height: 1, format: 1, usage: 0x04 | 0x02, label: `${name}.default-normal` },
    new Uint8Array([128, 128, 255, 255]),
  );
  if (!flatNormalRes.ok) return flatNormalRes;
  const defaultNormalTex: TextureId = flatNormalRes.value;

  let decals: readonly ProjectedDecalDrawInput[] = [];
  const packedF32 = new Float32Array(PROJECTED_DECAL_MAX * PROJECTED_DECAL_PARAM_WORDS);
  const packedBytes = new Uint8Array(packedF32.buffer);
  const viewUboF32 = new Float32Array(36);
  const viewUboBytes = new Uint8Array(viewUboF32.buffer);
  const applyUboF32 = new Float32Array(52);
  const applyUboBytes = new Uint8Array(applyUboF32.buffer);
  const invVpScratch = new Float32Array(16);
  const invViewScratch = new Float32Array(16);
  const decalDynOffsets = Array.from(
    { length: PROJECTED_DECAL_MAX },
    (_, i) => new Uint32Array([i * PROJECTED_DECAL_PARAM_STRIDE]),
  );

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name,
    stage,
    before: [
      'kernel.capsule-shadow',
      'kernel.pcss-contact',
      'kernel.subsurface-scatter',
      'lumen-hwrt',
      'baked-field',
      'kernel.ssr',
      'kernel.planar-reflection',
      'kernel.atmosphere-sky',
      'kernel.atmosphere-sky.aerial',
      'kernel.volumetric-cloud',
      'kernel.points-lines',
    ],
    get enabled() {
      return enabled;
    },
    install(builder, targets) {
      if (targets.sceneDepth === undefined) return ok(undefined);
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const depthSource =
        targets.resolvedDepth ?? targets.extras?.resolvedDepth ?? targets.sceneDepth;
      const depthView = builder.view(depthSource, { aspect: 'depth-only' });
      const scaleDesc =
        targets.sceneScale !== undefined && targets.sceneScale < 0.999
          ? { scale: targets.sceneScale }
          : {};

      const dColorRes = builder.createTexture('decal-color', {
        format: 'rgba16float',
        ...scaleDesc,
      });
      if (!dColorRes.ok) return dColorRes;
      const dNormalRes = builder.createTexture('decal-normal', {
        format: 'rgba16float',
        ...scaleDesc,
      });
      if (!dNormalRes.ok) return dNormalRes;
      const dRoughRes = builder.createTexture('decal-roughness', {
        format: 'rgba16float',
        ...scaleDesc,
      });
      if (!dRoughRes.ok) return dRoughRes;

      const deferredNormalPacked = targets.extras?.deferredGbufNormalPacked;
      const deferredAlbedo = targets.extras?.deferredGbufAlbedo;
      const deferredSpecular = targets.extras?.deferredGbufSpecular;
      const isDeferredGbuffer =
        deferredNormalPacked !== undefined &&
        deferredAlbedo !== undefined &&
        deferredSpecular !== undefined;

      const gbufNormal = targets.extras?.gbufNormal as KernelGraphTextureHandle | undefined;
      const gbufDiffuse = targets.extras?.gbufDiffuse as KernelGraphTextureHandle | undefined;
      const gbufMr = targets.extras?.gbufMetalRough as KernelGraphTextureHandle | undefined;
      const hasGBuffer =
        !isDeferredGbuffer &&
        gbufNormal !== undefined &&
        gbufDiffuse !== undefined &&
        gbufMr !== undefined;

      let viewBgId = 0;
      const decalBgIds: number[] = [];

      const projectPassRes = builder.addRasterPass('decal-project', {
        when: () => enabled,
        reads: [depthView],
        colorAttachments: [
          { target: dColorRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
          { target: dNormalRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
          { target: dRoughRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
        ],
        prepare(frame, res) {
          const count = Math.min(decals.length, PROJECTED_DECAL_MAX);
          decalBgIds.length = 0;
          if (count === 0) return;

          for (let i = 0; i < count; i++) {
            packDecalParams(packedF32, i, decals[i] as ProjectedDecalDrawInput);
          }
          assets.writeBuffer(
            paramBuffer,
            0,
            packedBytes.subarray(0, count * PROJECTED_DECAL_PARAM_STRIDE),
          );

          kernelMat4Invert(frame.camera.viewProj, invVpScratch);
          viewUboF32.set(frame.camera.viewProj, 0);
          viewUboF32.set(invVpScratch, 16);
          viewUboF32[32] = 0;
          viewUboF32[33] = 0;
          viewUboF32[34] = frame.camera.projection === 'orthographic' ? 1 : 0;
          viewUboF32[35] = 0;
          const viewSlice = res.writeUniform(viewUboBytes);
          const vb = res.beginBindingSet();
          vb.bindUniformSlice(0, viewSlice.offset, viewSlice.length);
          viewBgId = vb.finish();

          for (let i = 0; i < count; i++) {
            const d = decals[i] as ProjectedDecalDrawInput;
            const db = res.beginBindingSet();
            db.bindBuffer(0, paramBuffer, 0);
            res.bindTexture(db, 1, depthView);
            db.bindTexture(3, d.colorTextureId ?? defaultWhiteTex);
            db.bindTexture(4, d.normalTextureId ?? defaultNormalTex);
            db.bindTexture(5, d.roughnessTextureId ?? defaultWhiteTex);
            db.bindSampler(6, linearSampler);
            db.bindSampler(7, linearSampler);
            db.bindSampler(8, linearSampler);
            decalBgIds.push(db.finish());
          }
        },
        encode(pass) {
          if (decalBgIds.length === 0) return;
          pass.setShaderPipeline(projectShader);
          pass.setBindGroup(0, viewBgId as BindingSetId);
          for (let i = 0; i < decalBgIds.length; i++) {
            pass.setBindGroup(1, decalBgIds[i] as BindingSetId, decalDynOffsets[i]);
            pass.draw(6);
          }
        },
      });
      if (!projectPassRes.ok) return projectPassRes;

      if (isDeferredGbuffer) {
        const normalOutRes = builder.createTexture('decal-gbuf-normal-packed', {
          format: 'rg32uint',
          ...scaleDesc,
        });
        if (!normalOutRes.ok) return normalOutRes;
        const albedoOutRes = builder.createTexture('decal-gbuf-albedo', {
          format: 'r32uint',
          ...scaleDesc,
        });
        if (!albedoOutRes.ok) return albedoOutRes;
        const specOutRes = builder.createTexture('decal-gbuf-specular', {
          format: 'r32uint',
          ...scaleDesc,
        });
        if (!specOutRes.ok) return specOutRes;
        let defApplyBgId = 0;
        const defApplyRes = builder.addRasterPass('decal-apply', {
          when: () => enabled,
          reads: [
            deferredNormalPacked,
            deferredAlbedo,
            deferredSpecular,
            dColorRes.value,
            dNormalRes.value,
            dRoughRes.value,
          ],
          colorAttachments: [
            {
              target: normalOutRes.value,
              loadOp: 'clear',
              storeOp: 'store',
              clearColor: [0, 0, 0, 0],
            },
            {
              target: albedoOutRes.value,
              loadOp: 'clear',
              storeOp: 'store',
              clearColor: [0, 0, 0, 0],
            },
            {
              target: specOutRes.value,
              loadOp: 'clear',
              storeOp: 'store',
              clearColor: [0, 0, 0, 0],
            },
          ],
          prepare(_frame, res) {
            const b = res.beginBindingSet();
            res.bindTexture(b, 0, deferredNormalPacked);
            res.bindTexture(b, 1, deferredAlbedo);
            res.bindTexture(b, 2, deferredSpecular);
            res.bindTexture(b, 3, dColorRes.value);
            res.bindTexture(b, 4, dNormalRes.value);
            res.bindTexture(b, 5, dRoughRes.value);
            defApplyBgId = b.finish();
          },
          encode(pass) {
            pass.drawFullscreen(applyDeferredShader, defApplyBgId as BindingSetId);
          },
        });
        if (!defApplyRes.ok) return defApplyRes;
        targets.setExtra?.('deferredGbufNormalPacked', normalOutRes.value);
        targets.setExtra?.('deferredGbufAlbedo', albedoOutRes.value);
        targets.setExtra?.('deferredGbufSpecular', specOutRes.value);
        return ok(undefined);
      }

      const outRes = builder.createTexture(`${name}.output`, {
        format: hdrFormat,
        ...scaleDesc,
      });
      if (!outRes.ok) return outRes;

      let applyBgId = 0;
      const applyReads = hasGBuffer
        ? [
            srcColor,
            depthView,
            dColorRes.value,
            dNormalRes.value,
            dRoughRes.value,
            gbufNormal,
            gbufDiffuse,
            gbufMr,
          ]
        : [srcColor, depthView, dColorRes.value, dNormalRes.value, dRoughRes.value];

      const applyPassRes = builder.addRasterPass('decal-apply', {
        when: () => enabled,
        reads: applyReads,
        colorAttachments: [
          { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare(frame, res) {
          kernelMat4Invert(frame.camera.viewProj, invVpScratch);
          if (frame.camera.view !== undefined) {
            kernelMat4Invert(frame.camera.view, invViewScratch);
          } else {
            invViewScratch.fill(0);
            invViewScratch[0] = 1;
            invViewScratch[5] = 1;
            invViewScratch[10] = 1;
            invViewScratch[15] = 1;
          }
          applyUboF32.set(invVpScratch, 0);
          applyUboF32.set(invViewScratch, 16);

          const sun = frame.lights?.find((l) => l.kind === 'directional');
          applyUboF32[32] = frame.camera.position[0] ?? 0;
          applyUboF32[33] = frame.camera.position[1] ?? 0;
          applyUboF32[34] = frame.camera.position[2] ?? 0;
          applyUboF32[35] = sun !== undefined ? 1 : 0;

          applyUboF32[36] = sun?.direction?.[0] ?? 0;
          applyUboF32[37] = sun?.direction?.[1] ?? -1;
          applyUboF32[38] = sun?.direction?.[2] ?? 0;
          applyUboF32[39] = 0;

          applyUboF32[40] = sun?.color?.[0] ?? 1;
          applyUboF32[41] = sun?.color?.[1] ?? 1;
          applyUboF32[42] = sun?.color?.[2] ?? 1;
          applyUboF32[43] = sun?.intensity ?? 0;

          const sky = frame.skylight;
          applyUboF32[44] = sky?.skyColor?.[0] ?? 0;
          applyUboF32[45] = sky?.skyColor?.[1] ?? 0;
          applyUboF32[46] = sky?.skyColor?.[2] ?? 0;
          applyUboF32[47] = sky?.intensity ?? 0;

          applyUboF32[48] = frame.camera.projection === 'orthographic' ? 1 : 0;
          applyUboF32[49] = 0;
          applyUboF32[50] = 0;
          applyUboF32[51] =
            frame.gbufferNormalMode === 'world'
              ? 2
              : frame.gbufferNormalMode === 'view-packed'
                ? 1
                : 0;

          const slice = res.writeUniform(applyUboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, srcColor);
          res.bindTexture(b, 2, depthView);
          res.bindTexture(b, 3, dColorRes.value);
          res.bindTexture(b, 4, dNormalRes.value);
          res.bindTexture(b, 5, dRoughRes.value);
          if (hasGBuffer) {
            res.bindTexture(b, 6, gbufNormal);
            res.bindTexture(b, 7, gbufDiffuse);
            res.bindTexture(b, 8, gbufMr);
          }
          applyBgId = b.finish();
        },
        encode(pass) {
          pass.drawFullscreen(
            hasGBuffer ? applyGbufShader : applyFwdShader,
            applyBgId as BindingSetId,
          );
        },
      });
      if (!applyPassRes.ok) return applyPassRes;
      targets.setCurrentColor?.(outRes.value);
      return ok(undefined);
    },
  };

  return ok({
    feature,
    setDecals(next) {
      decals = next;
    },
    setEnabled(next) {
      enabled = next;
    },
    getActiveCount() {
      return enabled ? decals.length : 0;
    },
    dispose() {
      assets.destroyBuffer(paramBuffer);
      assets.destroySampler(linearSampler);
      assets.destroyTexture(defaultWhiteTex);
      assets.destroyTexture(defaultNormalTex);
      assets.destroyShaderProgram(projectShader);
      assets.destroyShaderProgram(applyGbufShader);
      assets.destroyShaderProgram(applyFwdShader);
      assets.destroyShaderProgram(applyDeferredShader);
    },
  });
}
