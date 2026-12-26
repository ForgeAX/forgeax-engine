import type { KernelStandardPipelineFrame } from '@forgeax/engine-shader/kernel-srp';
import {
  applyPassViewportScissor,
  prepareScene4BglBindings,
} from '@forgeax/engine-shader/kernel-srp';
import { ok } from '../errors.js';
import type { KernelRenderFeature } from '../graph/types.js';
import type { BindingSetId, ShaderProgramId, TextureId } from '../handles.js';
import {
  type DeferredLightFunctionContext,
  LIGHT_FUNCTION_SCREEN_CONTEXT_META_KEY,
  LIGHT_FUNCTION_SCREEN_FEATURE,
} from '../srp/deferred.js';
import {
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from './contracts/gpu-texture-usage.js';
import { FEATURE_MATERIAL_TEXTURE_PREFIX } from './feature-bridge/resources.js';

export {
  type DeferredLightFunctionContext,
  LIGHT_FUNCTION_SCREEN_CONTEXT_META_KEY,
  LIGHT_FUNCTION_SCREEN_FEATURE,
};
export const LIGHT_FUNCTION_SCREEN_MASK_RESOURCE = 'light-function-screen-mask';
export const LIGHT_FUNCTION_SCREEN_PASS_PREFIX = 'light-function-screen-';
export const LIGHT_FUNCTION_DEFERRED_LIGHTING_PASS_PREFIX = 'standard-deferred-lighting-lf-';

/** Uniform float count for `LightFunctionScreenUniforms` (176 bytes = 44 floats). */
export const LIGHT_FUNCTION_SCREEN_UBO_FLOATS = 44;

/** UE 5.9 `LightFunctionRendering.cpp` default fade-resolution CVar values. */
export const LIGHT_FUNCTION_SHADOW_MIN_RESOLUTION = 32;
export const LIGHT_FUNCTION_SHADOW_FADE_RESOLUTION = 64;
export const LIGHT_FUNCTION_SHADOW_TEXELS_PER_PIXEL = 1.27324;
export const LIGHT_FUNCTION_FADE_SKIP_THRESHOLD = 1 / 256;

export interface LightScreenScissorRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

function readElement(values: ArrayLike<number>, index: number, fallback = 0): number {
  return values[index] ?? fallback;
}

function resolveProjectionAxisScale(
  viewProj: ArrayLike<number>,
  proj: ArrayLike<number> | undefined,
  projIndex: number,
  vpRowOffset: number,
  defaultDiag: number,
): number {
  if (proj !== undefined) {
    return Math.abs(readElement(proj, projIndex, 1));
  }
  return Math.hypot(
    readElement(viewProj, vpRowOffset, defaultDiag === 0 ? 1 : 0),
    readElement(viewProj, vpRowOffset + 4, defaultDiag === 1 ? 1 : 0),
    readElement(viewProj, vpRowOffset + 8, 0),
  );
}

/**
 * Compute UE 5.9 `GetLightFunctionFadeFraction(View, LightBounds)` (`LightFunctionRendering.cpp:207-236`).
 * Projects the light's bounding sphere onto the view and fades smoothly between
 * `r.Shadow.FadeResolution` (64) and `r.Shadow.MinResolution` (32) using `r.Shadow.TexelsPerPixel` (1.27324).
 */
export function computeLightFunctionFadeFraction(
  viewProj: ArrayLike<number>,
  proj: ArrayLike<number> | undefined,
  viewportWidth: number,
  viewportHeight: number,
  boundsCenter: ArrayLike<number>,
  boundsRadius: number,
  minResolution = LIGHT_FUNCTION_SHADOW_MIN_RESOLUTION,
  fadeResolution = LIGHT_FUNCTION_SHADOW_FADE_RESOLUTION,
  texelsPerPixel = LIGHT_FUNCTION_SHADOW_TEXELS_PER_PIXEL,
): number {
  if (!Number.isFinite(boundsRadius) || boundsRadius <= 0) return 1;
  const cx = readElement(boundsCenter, 0);
  const cy = readElement(boundsCenter, 1);
  const cz = readElement(boundsCenter, 2);
  const w =
    readElement(viewProj, 3) * cx +
    readElement(viewProj, 7) * cy +
    readElement(viewProj, 11) * cz +
    readElement(viewProj, 15, 1);
  const p00 = resolveProjectionAxisScale(viewProj, proj, 0, 0, 0);
  const p11 = resolveProjectionAxisScale(viewProj, proj, 5, 1, 1);
  // UE clamps ScreenPosition.W against 1.0 cm (0.01 m in ForgeaX meters).
  const safeW = Math.max(w, 0.01);
  const screenRadius =
    (Math.max(viewportWidth * 0.5 * p00, viewportHeight * 0.5 * p11) * boundsRadius) / safeW;
  const unclampedResolution = screenRadius * texelsPerPixel;
  const denom = Math.max(1, fadeResolution - minResolution);
  const alpha = (unclampedResolution - minResolution) / denom;
  return Math.min(1, Math.max(0, alpha));
}

interface ProjectedNdcBounds {
  readonly status: 'straddles' | 'outside' | 'visible';
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

function projectBoundingCubeToNdc(
  viewProj: ArrayLike<number>,
  cx: number,
  cy: number,
  cz: number,
  radius: number,
): ProjectedNdcBounds {
  const m0 = readElement(viewProj, 0);
  const m1 = readElement(viewProj, 1);
  const m3 = readElement(viewProj, 3);
  const m4 = readElement(viewProj, 4);
  const m5 = readElement(viewProj, 5);
  const m7 = readElement(viewProj, 7);
  const m8 = readElement(viewProj, 8);
  const m9 = readElement(viewProj, 9);
  const m11 = readElement(viewProj, 11);
  const m12 = readElement(viewProj, 12);
  const m13 = readElement(viewProj, 13);
  const m15 = readElement(viewProj, 15, 1);

  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (let corner = 0; corner < 8; corner++) {
    const px = cx + ((corner & 1) !== 0 ? radius : -radius);
    const py = cy + ((corner & 2) !== 0 ? radius : -radius);
    const pz = cz + ((corner & 4) !== 0 ? radius : -radius);
    const w = m3 * px + m7 * py + m11 * pz + m15;
    if (w <= 1e-4) {
      return { status: 'straddles', minX: -1, maxX: 1, minY: -1, maxY: 1 };
    }
    const invW = 1 / w;
    const nx = (m0 * px + m4 * py + m8 * pz + m12) * invW;
    const ny = (m1 * px + m5 * py + m9 * pz + m13) * invW;
    minX = Math.min(minX, nx);
    maxX = Math.max(maxX, nx);
    minY = Math.min(minY, ny);
    maxY = Math.max(maxY, ny);
  }

  if (maxX < -1 || minX > 1 || maxY < -1 || minY > 1) {
    return { status: 'outside', minX, maxX, minY, maxY };
  }
  return { status: 'visible', minX, maxX, minY, maxY };
}

/**
 * Compute a conservative screen-space scissor rectangle for a light's world bounding sphere
 * (UE 5.9 `LightFunctionRendering.cpp:365` `SetScissorRect`).
 * Returns `{ x: 0, y: 0, width: 0, height: 0 }` when strictly outside the viewport.
 */
export function computeLightScreenScissor(
  viewProj: ArrayLike<number>,
  cameraPos: ArrayLike<number>,
  width: number,
  height: number,
  boundsCenter: ArrayLike<number>,
  boundsRadius: number,
): LightScreenScissorRect {
  const fullW = Math.max(1, Math.floor(width));
  const fullH = Math.max(1, Math.floor(height));
  if (!Number.isFinite(boundsRadius) || boundsRadius <= 0) {
    return { x: 0, y: 0, width: fullW, height: fullH };
  }
  const cx = readElement(boundsCenter, 0);
  const cy = readElement(boundsCenter, 1);
  const cz = readElement(boundsCenter, 2);
  const dx = readElement(cameraPos, 0) - cx;
  const dy = readElement(cameraPos, 1) - cy;
  const dz = readElement(cameraPos, 2) - cz;
  // Camera inside or near the circumscribed box of the sphere -> full viewport (never clip).
  const safeDist = boundsRadius * 1.75;
  if (dx * dx + dy * dy + dz * dz <= safeDist * safeDist) {
    return { x: 0, y: 0, width: fullW, height: fullH };
  }

  const projected = projectBoundingCubeToNdc(viewProj, cx, cy, cz, boundsRadius);
  if (projected.status === 'straddles') {
    return { x: 0, y: 0, width: fullW, height: fullH };
  }
  if (projected.status === 'outside') {
    return { x: 0, y: 0, width: 0, height: 0 };
  }

  const x0 = Math.max(0, Math.floor((projected.minX * 0.5 + 0.5) * fullW) - 2);
  const x1 = Math.min(fullW, Math.ceil((projected.maxX * 0.5 + 0.5) * fullW) + 2);
  // NDC +Y maps to top of screen (y = 0); NDC -Y maps to bottom (y = fullH).
  const y0 = Math.max(0, Math.floor((0.5 - projected.maxY * 0.5) * fullH) - 2);
  const y1 = Math.min(fullH, Math.ceil((0.5 - projected.minY * 0.5) * fullH) + 2);
  if (x1 <= x0 || y1 <= y0) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** Invert a column-major 4x4 matrix in place into `out`. Returns false if singular. */
export function invertMat4Into(m: ArrayLike<number>, out: Float32Array): boolean {
  const a00 = m[0] ?? 0,
    a01 = m[1] ?? 0,
    a02 = m[2] ?? 0,
    a03 = m[3] ?? 0;
  const a10 = m[4] ?? 0,
    a11 = m[5] ?? 0,
    a12 = m[6] ?? 0,
    a13 = m[7] ?? 0;
  const a20 = m[8] ?? 0,
    a21 = m[9] ?? 0,
    a22 = m[10] ?? 0,
    a23 = m[11] ?? 0;
  const a30 = m[12] ?? 0,
    a31 = m[13] ?? 0,
    a32 = m[14] ?? 0,
    a33 = m[15] ?? 0;

  const b00 = a00 * a11 - a01 * a10;
  const b01 = a00 * a12 - a02 * a10;
  const b02 = a00 * a13 - a03 * a10;
  const b03 = a01 * a12 - a02 * a11;
  const b04 = a01 * a13 - a03 * a11;
  const b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30;
  const b07 = a20 * a32 - a22 * a30;
  const b08 = a20 * a33 - a23 * a30;
  const b09 = a21 * a32 - a22 * a31;
  const b10 = a21 * a33 - a23 * a31;
  const b11 = a22 * a33 - a23 * a32;

  const det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-24) return false;
  const invDet = 1 / det;

  out[0] = (a11 * b11 - a12 * b10 + a13 * b09) * invDet;
  out[1] = (a02 * b10 - a01 * b11 - a03 * b09) * invDet;
  out[2] = (a31 * b05 - a32 * b04 + a33 * b03) * invDet;
  out[3] = (a22 * b04 - a21 * b05 - a23 * b03) * invDet;
  out[4] = (a12 * b08 - a10 * b11 - a13 * b07) * invDet;
  out[5] = (a00 * b11 - a02 * b08 + a03 * b07) * invDet;
  out[6] = (a32 * b02 - a30 * b05 - a33 * b01) * invDet;
  out[7] = (a20 * b05 - a22 * b02 + a23 * b01) * invDet;
  out[8] = (a10 * b10 - a11 * b08 + a13 * b06) * invDet;
  out[9] = (a01 * b08 - a00 * b10 - a03 * b06) * invDet;
  out[10] = (a30 * b04 - a31 * b02 + a33 * b00) * invDet;
  out[11] = (a21 * b02 - a20 * b04 - a23 * b00) * invDet;
  out[12] = (a11 * b07 - a10 * b09 - a12 * b06) * invDet;
  out[13] = (a00 * b09 - a01 * b07 + a02 * b06) * invDet;
  out[14] = (a31 * b01 - a30 * b03 - a32 * b00) * invDet;
  out[15] = (a20 * b03 - a21 * b01 + a22 * b00) * invDet;
  return true;
}

export interface LightFunctionScreenUniformInput {
  readonly invViewProj: Float32Array;
  readonly worldToLight: Float32Array;
  readonly cameraPos: ArrayLike<number>;
  readonly fadeDistance: number;
  readonly tanOuter: number;
  readonly fadeFraction: number;
  readonly disabledBrightness: number;
  readonly frameTime: number;
  readonly width: number;
  readonly height: number;
  readonly lightType: number;
  readonly uvMode: number;
  readonly formatFlags: number;
}

/** Pack 176-byte `LightFunctionScreenUniforms` into `out` (44 floats). Zero allocations. */
export function packLightFunctionScreenUniform(
  input: LightFunctionScreenUniformInput,
  out: Float32Array,
): Float32Array {
  const words = new Uint32Array(out.buffer, out.byteOffset, LIGHT_FUNCTION_SCREEN_UBO_FLOATS);
  out.set(input.invViewProj, 0);
  out.set(input.worldToLight, 16);
  out[32] = input.cameraPos[0] ?? 0;
  out[33] = input.cameraPos[1] ?? 0;
  out[34] = input.cameraPos[2] ?? 0;
  out[35] = input.fadeDistance;
  out[36] = input.tanOuter;
  out[37] = input.fadeFraction;
  out[38] = input.disabledBrightness;
  out[39] = Number.isFinite(input.frameTime) ? Math.fround(input.frameTime) : 0;
  out[40] = 1 / Math.max(1, input.width);
  out[41] = 1 / Math.max(1, input.height);
  words[42] =
    ((input.lightType & 0xff) |
      ((input.uvMode & 0x7f) << 8) |
      ((input.formatFlags & 0xff) << 16)) >>>
    0;
  out[43] = 0;
  return out;
}

export interface ScreenLightFunctionDraw {
  /** 0-based light index in `s_lights` (passed via `pass.draw(3, 1, 0, lightIndex)`). */
  lightIndex: number;
  lightType: number;
  uvMode: number;
  formatFlags: number;
  fadeDistance: number;
  disabledBrightness: number;
  fadeFraction: number;
  tanOuter: number;
  boundsCenterX: number;
  boundsCenterY: number;
  boundsCenterZ: number;
  boundsRadius: number;
  readonly worldToLight: Float32Array;
  program: ShaderProgramId;
  uniformBytes: Uint8Array | undefined;
  readonly textureBindings: number[];
  readonly textureIds: TextureId[];
  readonly textureCube: boolean[];
  readonly samplerBindings: number[];
  readonly samplerIds: number[];
  viewSet: BindingSetId | undefined;
  materialSet: BindingSetId | undefined;
  gbufSet: BindingSetId | undefined;
  scissorX: number;
  scissorY: number;
  scissorW: number;
  scissorH: number;
}

export interface ScreenLightFunctionState {
  readonly getDrawCount: () => number;
  readonly getDraw: (slot: number) => ScreenLightFunctionDraw | undefined;
  readonly getFrameTime: () => number;
}

/**
 * Create the `KernelRenderFeature` that runs UE 5.9 Path A full-resolution screen-space
 * Light Function evaluation + additive single-light Deferred lighting right after
 * `standard-deferred-lighting`.
 */
export function createDeferredLightFunctionScreenFeature(
  slotCapacity: number,
  state: ScreenLightFunctionState,
): KernelRenderFeature<KernelStandardPipelineFrame> {
  const invViewProjScratch = new Float32Array(16);
  const uboScratch = new Float32Array(LIGHT_FUNCTION_SCREEN_UBO_FLOATS);
  const viewOffsetU32 = new Uint32Array(1);

  return {
    name: LIGHT_FUNCTION_SCREEN_FEATURE,
    stage: 'after-opaque',
    install(builder, targets) {
      const ctx = targets.extraMeta?.[LIGHT_FUNCTION_SCREEN_CONTEXT_META_KEY] as
        | DeferredLightFunctionContext
        | undefined;
      if (ctx === undefined) return ok(undefined);

      const { dgbuf } = ctx;
      const withSss = dgbuf.subsurfaceDiffuse !== undefined;
      const depthView = builder.view(ctx.mainDepth, { aspect: 'depth-only' });
      const screenMaskRes = builder.createTexture(LIGHT_FUNCTION_SCREEN_MASK_RESOURCE, {
        width: ctx.scaledW,
        height: ctx.scaledH,
        format: 'rgba16float',
        usage: GPU_TEXTURE_USAGE_RENDER_ATTACHMENT | GPU_TEXTURE_USAGE_TEXTURE_BINDING,
      });
      if (!screenMaskRes.ok) return screenMaskRes;
      const screenMask = screenMaskRes.value;
      const materialTextures = Object.entries(targets.extras ?? {})
        .filter(([name]) => name.startsWith(FEATURE_MATERIAL_TEXTURE_PREFIX))
        .map(([, texture]) => texture);

      const singleLightProgram = (frame: KernelStandardPipelineFrame) => {
        const s = frame.shaders;
        if (frame.virtualShadowMapPlan?.active) {
          return withSss
            ? (s.deferredLightingSingleLightVsmSubsurface ?? s.deferredLightingSingleLightVsm ?? 0)
            : (s.deferredLightingSingleLightVsm ?? 0);
        }
        return withSss
          ? (s.deferredLightingSingleLightSubsurface ?? s.deferredLightingSingleLight ?? 0)
          : (s.deferredLightingSingleLight ?? 0);
      };

      const lightingReads = [
        dgbuf.normalPacked,
        dgbuf.specular,
        dgbuf.albedo,
        ...(dgbuf.context !== undefined ? [dgbuf.context] : []),
        ...(dgbuf.receiver !== undefined ? [dgbuf.receiver] : []),
        depthView,
        screenMask,
        ...(dgbuf.temporal !== undefined ? [dgbuf.temporal] : []),
        ...(ctx.shadowDepth !== undefined ? [ctx.shadowDepth] : []),
        ...(ctx.spotShadowDepth !== undefined ? [ctx.spotShadowDepth] : []),
        ...(ctx.pointShadowDepth !== undefined ? [ctx.pointShadowDepth] : []),
        ...(ctx.contactMask !== undefined ? [ctx.contactMask] : []),
      ];

      for (let slot = 0; slot < slotCapacity; slot++) {
        const screenAdded = builder.addRasterPass(`${LIGHT_FUNCTION_SCREEN_PASS_PREFIX}${slot}`, {
          when: (frame) => !frame.compositeOnly && slot < state.getDrawCount(),
          reads: [depthView, ...materialTextures],
          colorAttachments: [
            { target: screenMask, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
          ],
          prepare(frame, resources) {
            const draw = state.getDraw(slot);
            if (draw === undefined) return;
            draw.viewSet = undefined;
            draw.materialSet = undefined;
            const scissor = computeLightScreenScissor(
              frame.camera.viewProj,
              frame.camera.position,
              ctx.scaledW,
              ctx.scaledH,
              [draw.boundsCenterX, draw.boundsCenterY, draw.boundsCenterZ],
              draw.boundsRadius,
            );
            draw.scissorX = scissor.x;
            draw.scissorY = scissor.y;
            draw.scissorW = scissor.width;
            draw.scissorH = scissor.height;
            if (scissor.width <= 0 || scissor.height <= 0) return;
            if (!invertMat4Into(frame.camera.viewProj, invViewProjScratch)) return;

            packLightFunctionScreenUniform(
              {
                invViewProj: invViewProjScratch,
                worldToLight: draw.worldToLight,
                cameraPos: frame.camera.position,
                fadeDistance: draw.fadeDistance,
                tanOuter: draw.tanOuter,
                fadeFraction: draw.fadeFraction,
                disabledBrightness: draw.disabledBrightness,
                frameTime: state.getFrameTime(),
                width: ctx.scaledW,
                height: ctx.scaledH,
                lightType: draw.lightType,
                uvMode: draw.uvMode,
                formatFlags: draw.formatFlags,
              },
              uboScratch,
            );
            const ubo = resources.writeUniform(uboScratch);
            const vSet = resources.beginBindingSet();
            vSet.bindUniformSlice(0, ubo.offset, ubo.length);
            resources.bindTexture(vSet, 1, depthView);
            draw.viewSet = vSet.finish();

            if (draw.uniformBytes !== undefined || draw.textureIds.length > 0) {
              const mSet = resources.beginBindingSet();
              if (draw.uniformBytes !== undefined) {
                const matUbo = resources.writeUniform(draw.uniformBytes);
                mSet.bindUniformSlice(0, matUbo.offset, matUbo.length);
              }
              for (const [t, texture] of draw.textureIds.entries()) {
                const binding = draw.textureBindings[t] ?? 0;
                if (draw.textureCube[t] === true) {
                  mSet.bindTextureView(binding, texture, { dimension: 'cube' });
                } else {
                  mSet.bindTexture(binding, texture);
                }
              }
              for (const [s, sampler] of draw.samplerIds.entries()) {
                mSet.bindSampler(draw.samplerBindings[s] ?? 0, sampler as never);
              }
              draw.materialSet = mSet.finish();
            }
          },
          encode(pass) {
            const draw = state.getDraw(slot);
            if (draw?.viewSet === undefined || draw.scissorW <= 0 || draw.scissorH <= 0) {
              return;
            }
            pass.setViewport(0, 0, ctx.scaledW, ctx.scaledH);
            pass.setScissor(draw.scissorX, draw.scissorY, draw.scissorW, draw.scissorH);
            pass.setShaderPipeline(draw.program);
            pass.setBindGroup(0, draw.viewSet);
            if (draw.materialSet !== undefined) pass.setBindGroup(1, draw.materialSet);
            pass.draw(3);
          },
        });
        if (!screenAdded.ok) return screenAdded;

        const lightAdded = builder.addRasterPass(
          `${LIGHT_FUNCTION_DEFERRED_LIGHTING_PASS_PREFIX}${slot}`,
          {
            when: (frame) =>
              !frame.compositeOnly &&
              slot < state.getDrawCount() &&
              singleLightProgram(frame) !== 0,
            reads: lightingReads,
            colorAttachments: [
              { target: ctx.hdrColor, loadOp: 'load', storeOp: 'store', clearColor: [0, 0, 0, 0] },
              ...(withSss
                ? [
                    {
                      target: dgbuf.subsurfaceDiffuse,
                      loadOp: 'load' as const,
                      storeOp: 'store' as const,
                      clearColor: [0, 0, 0, 0] as const,
                    },
                  ]
                : []),
            ],
            prepare(frame, res) {
              const draw = state.getDraw(slot);
              if (draw === undefined || draw.scissorW <= 0 || draw.scissorH <= 0) {
                if (draw !== undefined) draw.gbufSet = undefined;
                return;
              }
              prepareScene4BglBindings(
                frame,
                res,
                false,
                ctx.shadowDepth,
                undefined,
                ctx.contactMask,
              );
              const b = res.beginBindingSet();
              res.bindTexture(b, 0, dgbuf.normalPacked);
              res.bindTexture(b, 1, dgbuf.specular);
              res.bindTexture(b, 2, dgbuf.albedo);
              res.bindTexture(b, 3, dgbuf.context ?? dgbuf.albedo);
              res.bindTexture(b, 4, dgbuf.receiver ?? dgbuf.normalPacked);
              // Bind the full-resolution Path A Light Function mask at @group(1) @binding(6).
              res.bindTexture(b, 6, screenMask);
              b.bindSampler(7, frame.postSampler);
              res.bindTexture(b, 8, depthView);
              draw.gbufSet = b.finish();
            },
            encode(pass, frame) {
              const draw = state.getDraw(slot);
              if (draw?.gbufSet === undefined || draw.scissorW <= 0 || draw.scissorH <= 0) {
                return;
              }
              applyPassViewportScissor(pass, frame);
              pass.setScissor(draw.scissorX, draw.scissorY, draw.scissorW, draw.scissorH);
              const shader = singleLightProgram(frame);
              if (shader === 0) return;
              const litAttachId = withSss ? 12 : 7;
              pass.setShaderPipeline(shader, 0, litAttachId, 0);
              viewOffsetU32[0] = frame.viewUniformOffset;
              pass.setBindGroup(0, frame.shadowBindSet as BindingSetId, viewOffsetU32);
              pass.setBindGroup(1, draw.gbufSet);
              pass.draw(3, 1, 0, draw.lightIndex);
            },
          },
        );
        if (!lightAdded.ok) return lightAdded;
      }

      return ok(undefined);
    },
  };
}
