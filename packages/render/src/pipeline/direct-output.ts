import { TONEMAP_SHADER_MODE } from '@forgeax/engine-shader';
import type { OutputColorSpace } from '../output-color-space';
import type { CameraSnapshot } from '../render-contract';

type TonemapMode = CameraSnapshot['tonemap'];

/** View UBO direct-output control carried in `ssrParams = (exposure, whitePoint, 0, -flags)`. */
export interface DirectOutputViewControl {
  readonly tonemapMode: number;
  readonly exposure: number;
  readonly whitePoint: number;
  readonly outputGamut: 0 | 1;
}

const TONEMAP_MODE_BY_NAME: Readonly<Record<TonemapMode, number>> = {
  none: TONEMAP_SHADER_MODE.none,
  reinhard: TONEMAP_SHADER_MODE.reinhard,
  'reinhard-extended': TONEMAP_SHADER_MODE.reinhardExtended,
  linear: TONEMAP_SHADER_MODE.linear,
  cineon: TONEMAP_SHADER_MODE.cineon,
  'aces-filmic': TONEMAP_SHADER_MODE.acesFilmic,
  agx: TONEMAP_SHADER_MODE.agx,
  neutral: TONEMAP_SHADER_MODE.neutral,
  'ue-filmic': TONEMAP_SHADER_MODE.ueFilmic,
};

/** Resolve the numeric shader tonemap mode for a camera's authored mode string. */
export function directOutputTonemapMode(mode: TonemapMode): number {
  return TONEMAP_MODE_BY_NAME[mode] ?? TONEMAP_SHADER_MODE.none;
}

/** Build the View UBO direct-output control from camera and negotiated output gamut. */
export function directOutputViewControl(
  camera: {
    readonly tonemap: TonemapMode;
    readonly exposure: number;
    readonly whitePoint?: number | undefined;
  },
  effectiveColorSpace: OutputColorSpace | undefined,
): DirectOutputViewControl {
  return {
    tonemapMode: directOutputTonemapMode(camera.tonemap),
    exposure: camera.exposure,
    whitePoint: camera.whitePoint ?? 1,
    outputGamut: effectiveColorSpace === 'display-p3' ? 1 : 0,
  };
}

/** Pack direct-output control flags into the exact integer magnitude carried negated in `ssrParams.w`. */
export function packDirectOutputFlags(control: DirectOutputViewControl): number {
  return (control.tonemapMode & 15) | 16 | ((control.outputGamut & 1) << 5);
}

type Rgb = readonly [number, number, number];

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const clampRgb01 = (r: number, g: number, b: number): Rgb => [clamp01(r), clamp01(g), clamp01(b)];
const dot3 = (a0: number, a1: number, a2: number, c: Rgb): number =>
  a0 * c[0] + a1 * c[1] + a2 * c[2];
const mix = (a: number, b: number, t: number): number => a + (b - a) * t;
const smoothstep = (e0: number, e1: number, x: number): number => {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};

// Mirrors packages/shader/src/output-encoding.wgsl & common.wgsl (`0.41666` OETF literal).
function toOutputGamut(c: Rgb, gamut: 0 | 1): Rgb {
  if (gamut !== 1) return c;
  return [
    0.822461963 * c[0] + 0.177538037 * c[1],
    0.0331941992 * c[0] + 0.966805816 * c[1],
    0.0170826316 * c[0] + 0.0723974407 * c[1] + 0.910519958 * c[2],
  ];
}

function clampToOutputGamut(c: Rgb, gamut: 0 | 1): Rgb {
  if (gamut !== 1) return clampRgb01(c[0], c[1], c[2]);
  const p3 = toOutputGamut(c, 1);
  const clamped = clampRgb01(p3[0], p3[1], p3[2]);
  return [
    1.22494018 * clamped[0] - 0.224940181 * clamped[1],
    -0.0420569554 * clamped[0] + 1.04205692 * clamped[1],
    -0.0196375549 * clamped[0] - 0.0786360428 * clamped[1] + 1.09827363 * clamped[2],
  ];
}

function linearToSrgbChannel(value: number): number {
  const safe = value > 0 ? value : 0;
  return safe <= 0.0031308 ? safe * 12.92 : safe ** 0.41666 * 1.055 - 0.055;
}

function tonemapReinhardExtended(c: Rgb, whitePoint: number): Rgb {
  const luma = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  const lwSq = whitePoint * whitePoint;
  const lumaPrime = (luma * (1 + luma / lwSq)) / (1 + luma);
  const scale = lumaPrime / Math.max(luma, 1e-5);
  return [c[0] * scale, c[1] * scale, c[2] * scale];
}

function tonemapCineon(c: Rgb): Rgb {
  const map = (v: number): number => {
    const x = Math.max(v - 0.004, 0);
    const a = x * (6.2 * x + 0.5);
    const b = x * (6.2 * x + 1.7) + 0.06;
    return (a / b) ** 2.2;
  };
  return [map(c[0]), map(c[1]), map(c[2])];
}

function tonemapAcesFilmic(c: Rgb): Rgb {
  const s: Rgb = [c[0] / 0.6, c[1] / 0.6, c[2] / 0.6];
  const inp: Rgb = [
    dot3(0.59719, 0.35458, 0.04823, s),
    dot3(0.076, 0.90834, 0.01566, s),
    dot3(0.0284, 0.13383, 0.83777, s),
  ];
  const acesCurve = (x: number) => {
    const a = x * (x + 0.0245786) - 0.000090537;
    const b = x * ((x + 0.432951) * 0.983729) + 0.238081;
    return a / b;
  };
  const mapped: Rgb = [acesCurve(inp[0]), acesCurve(inp[1]), acesCurve(inp[2])];
  return clampRgb01(
    dot3(1.60475, -0.53108, -0.07367, mapped),
    dot3(-0.10208, 1.10813, -0.00605, mapped),
    dot3(-0.00327, -0.07276, 1.07602, mapped),
  );
}

function tonemapAgx(c: Rgb): Rgb {
  const rec2020: Rgb = [
    dot3(0.6274, 0.3293, 0.0433, c),
    dot3(0.0691, 0.9195, 0.0113, c),
    dot3(0.0164, 0.088, 0.8956, c),
  ];
  const inset: Rgb = [
    dot3(0.856627153315983, 0.0951212405381588, 0.0482516061458583, rec2020),
    dot3(0.137318972929847, 0.761241990602591, 0.101439036467562, rec2020),
    dot3(0.11189821299995, 0.0767994186031903, 0.811302368396859, rec2020),
  ];
  const minEv = -12.47393;
  const maxEv = 4.026069;
  const agxCurve = (v: number) => {
    const x = clamp01((Math.log2(Math.max(v, 1e-10)) - minEv) / (maxEv - minEv));
    const x2 = x * x;
    const x4 = x2 * x2;
    return (
      15.5 * x4 * x2 -
      40.14 * x4 * x +
      31.96 * x4 -
      6.868 * x2 * x +
      0.4298 * x2 +
      0.1191 * x -
      0.00232
    );
  };
  const contrasted: Rgb = [agxCurve(inset[0]), agxCurve(inset[1]), agxCurve(inset[2])];
  const outset: Rgb = [
    Math.max(
      dot3(1.1271005818144368, -0.11060664309660323, -0.016493938717834573, contrasted),
      0,
    ) ** 2.2,
    Math.max(dot3(-0.1413297634984383, 1.157823702216272, -0.016493938717834257, contrasted), 0) **
      2.2,
    Math.max(dot3(-0.14132976349843826, -0.11060664309660294, 1.2519364065950405, contrasted), 0) **
      2.2,
  ];
  return clampRgb01(
    dot3(1.6605, -0.5876, -0.0728, outset),
    dot3(-0.1246, 1.1329, -0.0083, outset),
    dot3(-0.0182, -0.1006, 1.1187, outset),
  );
}

function tonemapNeutral(c: Rgb): Rgb {
  const startCompression = 0.76;
  const x = Math.min(c[0], c[1], c[2]);
  const offset = x < 0.08 ? x - 6.25 * x * x : 0.04;
  let r = c[0] - offset;
  let g = c[1] - offset;
  let b = c[2] - offset;
  const peak = Math.max(r, g, b);
  if (peak < startCompression) return [r, g, b];
  const d = 1 - startCompression;
  const newPeak = 1 - (d * d) / (peak + d - startCompression);
  const scale = newPeak / peak;
  r *= scale;
  g *= scale;
  b *= scale;
  const desat = 1 - 1 / (0.15 * (peak - newPeak) + 1);
  return [mix(r, newPeak, desat), mix(g, newPeak, desat), mix(b, newPeak, desat)];
}

function tonemapUeFilmic(c: Rgb): Rgb {
  const ap1In: Rgb = [
    dot3(0.6130974024, 0.3395231461, 0.0473794514, c),
    dot3(0.0701937225, 0.9163538791, 0.0134523986, c),
    dot3(0.0206155929, 0.1095697729, 0.8698146341, c),
  ];
  const luma = dot3(0.2722287168, 0.6740817658, 0.0536895174, ap1In);
  const chroma: Rgb = luma > 0 ? [ap1In[0] / luma, ap1In[1] / luma, ap1In[2] / luma] : [1, 1, 1];
  const dc0 = chroma[0] - 1;
  const dc1 = chroma[1] - 1;
  const dc2 = chroma[2] - 1;
  const amount =
    (1 - 2 ** (-4 * (dc0 * dc0 + dc1 * dc1 + dc2 * dc2))) * (1 - 2 ** (-4 * luma * luma));
  const expanded: Rgb = [
    dot3(1.3704123718, -0.3292921877, -0.0636831194, ap1In),
    dot3(-0.0834334917, 1.097092748, -0.0108613795, ap1In),
    dot3(-0.0257933209, -0.0986257988, 1.2036949526, ap1In),
  ];
  let ap1: Rgb = [
    mix(ap1In[0], expanded[0], amount),
    mix(ap1In[1], expanded[1], amount),
    mix(ap1In[2], expanded[2], amount),
  ];
  const blue: Rgb = [
    dot3(0.9386393778, 0, 0.0613606221, ap1),
    dot3(0, 0.830794133, 0.1692058671, ap1),
    ap1[2],
  ];
  ap1 = [mix(ap1[0], blue[0], 0.6), mix(ap1[1], blue[1], 0.6), mix(ap1[2], blue[2], 0.6)];
  let ap0: [number, number, number] = [
    dot3(0.6954522414, 0.1406786965, 0.1638690622, ap1),
    dot3(0.0447945634, 0.8596711185, 0.0955343182, ap1),
    dot3(-0.0055258826, 0.0040252103, 1.0015006723, ap1),
  ];
  const lo = Math.min(ap0[0], ap0[1], ap0[2]);
  const hi = Math.max(ap0[0], ap0[1], ap0[2]);
  const saturation = (Math.max(hi, 1e-10) - Math.max(lo, 1e-10)) / Math.max(hi, 1e-2);
  const shaperX = (saturation - 0.4) / 0.2;
  const shaperT = Math.max(1 - Math.abs(0.5 * shaperX), 0);
  const s = 0.5 * (1 + Math.sign(shaperX) * (1 - shaperT * shaperT));
  const ycChroma = Math.sqrt(
    Math.max(
      ap0[2] * (ap0[2] - ap0[1]) + ap0[1] * (ap0[1] - ap0[0]) + ap0[0] * (ap0[0] - ap0[2]),
      0,
    ),
  );
  const yc = (ap0[0] + ap0[1] + ap0[2] + 1.75 * ycChroma) / 3;
  const glowGain = yc <= (2 / 3) * 0.08 ? 0.05 * s : yc >= 0.16 ? 0 : 0.05 * s * (0.08 / yc - 0.5);
  ap0 = [ap0[0] * (1 + glowGain), ap0[1] * (1 + glowGain), ap0[2] * (1 + glowGain)];
  let hue =
    ap0[0] === ap0[1] && ap0[1] === ap0[2]
      ? 0
      : (Math.atan2(Math.sqrt(3) * (ap0[1] - ap0[2]), 2 * ap0[0] - ap0[1] - ap0[2]) * 180) /
        Math.PI;
  if (hue < 0) hue += 360;
  if (hue > 180) hue -= 360;
  const hueWeight = smoothstep(0, 1, 1 - Math.abs((2 * hue) / 135));
  ap0[0] += hueWeight * hueWeight * saturation * (0.03 - ap0[0]) * 0.18;
  const workingRaw: Rgb = [
    Math.max(dot3(1.4514393161, -0.2365107469, -0.2149285693, ap0), 0),
    Math.max(dot3(-0.0765537734, 1.1762296998, -0.0996759264, ap0), 0),
    Math.max(dot3(0.0083161484, -0.0060324498, 0.9977163014, ap0), 0),
  ];
  const wy = dot3(0.2722287168, 0.6740817658, 0.0536895174, workingRaw);
  const working: Rgb = [
    mix(wy, workingRaw[0], 0.96),
    mix(wy, workingRaw[1], 0.96),
    mix(wy, workingRaw[2], 0.96),
  ];
  const toeScale = 0.45;
  const shoulderScale = 0.78;
  const bt = 0.18 / toeScale - 1;
  const toeMatch =
    Math.log2(0.18) * 0.30102999566 - 0.5 * Math.log((1 + bt) / (1 - bt)) * (toeScale / 0.88);
  const straightMatch = 0.45 / 0.88 - toeMatch;
  const shoulderMatch = 0.26 / 0.88 - straightMatch;
  const filmCurve = (v: number) => {
    const logC = Math.log2(Math.max(v, 1e-10)) * 0.30102999566;
    const straightC = 0.88 * (logC + straightMatch);
    const toeC =
      logC < toeMatch
        ? (2 * toeScale) / (1 + Math.exp(((-2 * 0.88) / toeScale) * (logC - toeMatch)))
        : straightC;
    const shoulderC =
      logC > shoulderMatch
        ? 1.04 -
          (2 * shoulderScale) /
            (1 + Math.exp(((2 * 0.88) / shoulderScale) * (logC - shoulderMatch)))
        : straightC;
    let t = clamp01((logC - toeMatch) / (shoulderMatch - toeMatch));
    if (shoulderMatch < toeMatch) t = 1 - t;
    t = (3 - 2 * t) * t * t;
    return mix(toeC, shoulderC, t);
  };
  const toneRaw: Rgb = [filmCurve(working[0]), filmCurve(working[1]), filmCurve(working[2])];
  const ty = dot3(0.2722287168, 0.6740817658, 0.0536895174, toneRaw);
  const filmed: Rgb = [
    Math.max(mix(ty, toneRaw[0], 0.93), 0),
    Math.max(mix(ty, toneRaw[1], 0.93), 0),
    Math.max(mix(ty, toneRaw[2], 0.93), 0),
  ];
  const unblue: Rgb = [
    dot3(1.0653748755, 0.0000014467, -0.0653710053, filmed),
    dot3(-0.0000003456, 1.2036635245, -0.2036677199, filmed),
    dot3(0.0000000198, 0.0000000212, 0.9999996001, filmed),
  ];
  const finalAp1: Rgb = [
    mix(filmed[0], unblue[0], 0.6),
    mix(filmed[1], unblue[1], 0.6),
    mix(filmed[2], unblue[2], 0.6),
  ];
  return clampRgb01(
    dot3(1.7050509926, -0.6217921205, -0.0832588722, finalAp1),
    dot3(-0.1302564175, 1.1408047365, -0.010548319, finalAp1),
    dot3(-0.0240033568, -0.1289689761, 1.1529723328, finalAp1),
  );
}

function mapToneCpu(sample: Rgb, control: DirectOutputViewControl): Rgb {
  const exposed: Rgb = [
    sample[0] * control.exposure,
    sample[1] * control.exposure,
    sample[2] * control.exposure,
  ];
  switch (control.tonemapMode) {
    case 1:
      return tonemapReinhardExtended(exposed, Math.max(control.whitePoint, 1e-5));
    case 2:
      return clampToOutputGamut(exposed, control.outputGamut);
    case 3:
      return tonemapCineon(exposed);
    case 4:
      return tonemapAcesFilmic(exposed);
    case 5:
      return tonemapAgx(exposed);
    case 6:
      return tonemapNeutral(exposed);
    case 7:
      return clampRgb01(
        exposed[0] / (exposed[0] + 1),
        exposed[1] / (exposed[1] + 1),
        exposed[2] / (exposed[2] + 1),
      );
    case 8:
      return tonemapUeFilmic(exposed);
    default:
      return clampToOutputGamut(sample, control.outputGamut);
  }
}

/**
 * Tone-map and display-encode a linear RGBA clear color identically to the GPU
 * `applyViewFragmentOutput` path (`tone-mapping.wgsl` + `output-encoding.wgsl`).
 */
export function encodeDirectOutputColor(
  rgba: readonly [number, number, number, number],
  control: DirectOutputViewControl,
): readonly [number, number, number, number] {
  const mapped = mapToneCpu([rgba[0], rgba[1], rgba[2]], control);
  const gamutRgb = toOutputGamut(mapped, control.outputGamut);
  return [
    clamp01(linearToSrgbChannel(gamutRgb[0])),
    clamp01(linearToSrgbChannel(gamutRgb[1])),
    clamp01(linearToSrgbChannel(gamutRgb[2])),
    rgba[3],
  ];
}
