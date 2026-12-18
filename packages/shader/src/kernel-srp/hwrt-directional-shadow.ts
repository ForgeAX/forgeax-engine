import { PIPELINE_WGSL_ASSETS } from '../kernel/pipeline-wgsl-assets.js';
import type {
  KernelGraphTextureHandle,
  KernelRenderGraphBuilderLike,
} from './kernel-interfaces.js';
import { type BindingSetId, type KernelError, ok, type Result } from './kernel-primitives.js';
import { kernelMat4Invert } from './math.js';
import type {
  KernelStandardCameraInput,
  KernelStandardLightInput,
  KernelStandardPipelineFrame,
} from './types.js';

export const WGSL_HWRT_DIR_SHADOW_TRACE: string =
  PIPELINE_WGSL_ASSETS['shadows/hwrt-dir-shadow-trace'];

export const WGSL_HWRT_DIR_SHADOW_FILTER: string =
  PIPELINE_WGSL_ASSETS['shadows/hwrt-dir-shadow-filter'];

export const HWRT_DIR_SHADOW_UBO_FLOATS = 32;
export const HWRT_DIR_SHADOW_UBO_BYTES = HWRT_DIR_SHADOW_UBO_FLOATS * 4;

const DEFAULT_SOLAR_HALF_ANGLE_RAD = 0.00465;

function packHwrtDirShadowLightMeta(
  out: Float32Array,
  light: KernelStandardLightInput | undefined,
): void {
  if (light?.direction !== undefined) {
    const dx = -light.direction[0];
    const dy = -light.direction[1];
    const dz = -light.direction[2];
    const len = Math.max(Math.hypot(dx, dy, dz), 1e-6);
    out[20] = dx / len;
    out[21] = dy / len;
    out[22] = dz / len;
  } else {
    out[21] = 1;
  }
  const rawAng =
    light?.shadowAngularRadius !== undefined &&
    Number.isFinite(light.shadowAngularRadius) &&
    light.shadowAngularRadius >= 0
      ? light.shadowAngularRadius
      : DEFAULT_SOLAR_HALF_ANGLE_RAD;
  out[23] = Math.sin(Math.min(rawAng, 0.25));
  out[27] = Math.max(1000, (light?.shadowDistance ?? 0) * 2);
}

export function packHwrtDirShadowUniform(
  out: Float32Array,
  camera: KernelStandardCameraInput,
  light: KernelStandardLightInput | undefined,
  width: number,
  height: number,
  frameIndex: number,
  enabled: boolean,
): void {
  out.fill(0);
  if (!kernelMat4Invert(camera.viewProj, out)) {
    out[0] = 1;
    out[5] = 1;
    out[10] = 1;
    out[15] = 1;
  }
  const proj = camera.proj;
  const isOrtho =
    camera.projection === 'orthographic' ||
    (proj !== undefined && Math.abs(proj[3] ?? 0) < 1e-6 && Math.abs(proj[11] ?? 0) < 1e-6);
  const proj11 =
    proj !== undefined && Math.abs(proj[5] ?? 0) > 1e-4 ? Math.abs(proj[5] ?? 1) : 1.732;
  out[16] = camera.position[0];
  out[17] = camera.position[1];
  out[18] = camera.position[2];
  out[19] = proj11;

  packHwrtDirShadowLightMeta(out, light);

  out[24] = Math.max(1, width);
  out[25] = Math.max(1, height);
  out[26] = frameIndex & 63;

  out[28] = camera.near !== undefined && camera.near > 0 ? camera.near : 0.1;
  out[29] = camera.far !== undefined && camera.far > 0 ? camera.far : 1000;
  out[30] = isOrtho ? 1 : 0;
  out[31] = enabled && light !== undefined ? 1 : 0;
}

export function addHwrtDirectionalShadowPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  screenDepth: KernelGraphTextureHandle,
  contactMask: KernelGraphTextureHandle,
  sizeDesc?: { readonly width?: number; readonly height?: number; readonly scale?: number },
  compositeOnly = false,
): Result<void, KernelError> {
  const rawRes = builder.createTexture('standard-hwrt-dir-shadow-raw', {
    format: 'rgba8unorm',
    ...(sizeDesc ?? {}),
  });
  if (!rawRes.ok) return rawRes;
  const rawTex = rawRes.value;
  const depthView = builder.view(screenDepth, { aspect: 'depth-only' });

  let traceBg: BindingSetId = 0 as BindingSetId;
  let filterBg: BindingSetId = 0 as BindingSetId;
  let dispatchW = 1;
  let dispatchH = 1;

  const traceRes = builder.addComputePass('standard-hwrt-dir-shadow-trace', {
    ...(compositeOnly ? { when: () => false } : {}),
    textureReads: [depthView],
    textureWrites: [rawTex],
    prepare(frame, res) {
      const s = sizeDesc?.scale ?? 1;
      dispatchW = sizeDesc?.width ?? Math.max(1, Math.round(frame.width * s));
      dispatchH = sizeDesc?.height ?? Math.max(1, Math.round(frame.height * s));
      const u = res.writeUniform(frame.hwrtDirShadowUboBytes);
      const b = res.beginBindingSet().bindUniformSlice(0, u.offset, u.length);
      res.bindSceneTlas(b, 1);
      res.bindSceneRtInstances(b, 2);
      res.bindSceneRtTriangles(b, 3);
      res.bindSceneRtTexTable(b, 4);
      b.bindSampler(5, frame.postSampler);
      res.bindTexture(b, 6, depthView);
      res.bindTexture(b, 7, rawTex);
      traceBg = b.finish();
    },
    encode(pass, frame) {
      pass.dispatch(
        frame.shaders.hwrtDirShadowTrace,
        traceBg,
        0,
        0,
        Math.ceil(dispatchW / 8),
        Math.ceil(dispatchH / 8),
        1,
      );
    },
  });
  if (!traceRes.ok) return traceRes;

  const filterRes = builder.addComputePass('standard-hwrt-dir-shadow-filter', {
    ...(compositeOnly ? { when: () => false } : {}),
    textureReads: [rawTex, depthView],
    textureWrites: [contactMask],
    prepare(frame, res) {
      const u = res.writeUniform(frame.hwrtDirShadowUboBytes);
      const b = res.beginBindingSet().bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, rawTex);
      res.bindTexture(b, 2, depthView);
      res.bindTexture(b, 3, contactMask);
      filterBg = b.finish();
    },
    encode(pass, frame) {
      pass.dispatch(
        frame.shaders.hwrtDirShadowFilter,
        filterBg,
        0,
        0,
        Math.ceil(dispatchW / 8),
        Math.ceil(dispatchH / 8),
        1,
      );
    },
  });
  if (!filterRes.ok) return filterRes;
  return ok(undefined);
}
