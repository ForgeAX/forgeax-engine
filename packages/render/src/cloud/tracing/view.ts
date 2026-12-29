import type { CloudRenderSettings } from '../component';

export type CloudExtent = readonly [width: number, height: number];
export interface CloudViewLayout {
  readonly mode: number | 'direct';
  readonly scale: number;
  readonly upsamplingMode: number | undefined;
  readonly scene: CloudExtent;
  readonly trace: CloudExtent;
  readonly reconstruct: CloudExtent | undefined;
  readonly traceFactor: number;
  readonly fullFactor: number;
}

const half = (size: CloudExtent): CloudExtent => [Math.ceil(size[0] / 2), Math.ceil(size[1] / 2)];

/** VolumetricRenderTarget.cpp:122-169, 222-337, 586-635. Round after each stage. */
export function cloudViewLayout(
  scene: CloudExtent,
  policy: Pick<CloudRenderSettings, 'volumetricRenderTarget' | 'mode' | 'scale' | 'upsamplingMode'>,
  direct = false,
): CloudViewLayout {
  const mode = direct || !policy.volumetricRenderTarget ? 'direct' : policy.mode;
  const scale = mode === 2 ? Math.max(0.1, Math.min(1, policy.scale)) : 1;
  const full: CloudExtent =
    scale === 1
      ? scene
      : [
          Math.max(1, Math.round(Math.fround(scene[0] * scale))),
          Math.max(1, Math.round(Math.fround(scene[1] * scale))),
        ];
  const base = mode === 0 ? half(full) : full;
  const traceFactor = mode === 2 ? 4 : mode === 0 || mode === 1 ? 2 : 1;
  return {
    mode,
    scale,
    upsamplingMode: mode === 'direct' ? undefined : mode >= 2 ? 2 : policy.upsamplingMode,
    scene,
    trace: traceFactor === 4 ? half(half(base)) : traceFactor === 2 ? half(base) : base,
    reconstruct: mode === 0 || mode === 2 ? base : undefined,
    traceFactor,
    fullFactor: Math.round(Math.fround(1 / scale)) * (mode === 0 ? 2 : 1) * traceFactor,
  };
}

const DITHER_2 = [0, 2, 3, 1];
const DITHER_4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

/** The view advances its phase before choosing the first pixel after a cut. */
export function cloudPixelOffset(mode: CloudViewLayout['mode'], submitted: number): CloudExtent {
  if (mode !== 0 && mode !== 2) return [0, 0];
  const order = mode === 0 ? DITHER_2 : DITHER_4;
  const side = mode === 0 ? 2 : 4;
  const phase = order[(submitted + 1) % order.length] as number;
  return [phase % side, Math.floor(phase / side)];
}
