// easing.ts — easing-function namespace (solo round 20260713-233409)
//
// Surface: linear, quad/cubic in, out and in-out, sineInOut, expoOut, backOut, bounceOut,
// smoothstep / smootherstep / elasticInOut
// (GLSL `smoothstep`, Perlin's smootherstep; Bevy `EaseFunction::SmoothStep`/`SmootherStep`).
// Scalar time-remaps t → number: take a normalized parameter and return an eased value. The
// growable home for Bevy's `EaseFunction` family — further variants (sine / quad / bounce /
// steps) land here add-only.
//
// Every function clamps the input to [0, 1] first (GLSL / Bevy semantics), so out-of-range t
// saturates to the endpoints rather than extrapolating the curve.

import { clamp } from './_internal/scalar';

/** Identity on the clamped input; the explicit name for "no easing". */
export function linear(t: number): number {
  return clamp(t, 0, 1);
}

/** Quadratic ease-in: starts slow. Bevy `EaseFunction::QuadraticIn`. */
export function quadIn(t: number): number {
  const x = clamp(t, 0, 1);
  return x * x;
}

/** Quadratic ease-out: ends slow. Bevy `EaseFunction::QuadraticOut`. */
export function quadOut(t: number): number {
  const x = clamp(t, 0, 1);
  return 1 - (1 - x) * (1 - x);
}

/** Quadratic ease-in-out. Bevy `EaseFunction::QuadraticInOut`. */
export function quadInOut(t: number): number {
  const x = clamp(t, 0, 1);
  return x < 0.5 ? 2 * x * x : 1 - (-2 * x + 2) ** 2 / 2;
}

/** Cubic ease-in. Bevy `EaseFunction::CubicIn`. */
export function cubicIn(t: number): number {
  const x = clamp(t, 0, 1);
  return x * x * x;
}

/** Cubic ease-out: the usual "settle" curve for popups and hits. Bevy `EaseFunction::CubicOut`. */
export function cubicOut(t: number): number {
  const x = clamp(t, 0, 1);
  return 1 - (1 - x) ** 3;
}

/** Sine ease-in-out: the gentlest symmetric curve, for bobbing and breathing loops. */
export function sineInOut(t: number): number {
  const x = clamp(t, 0, 1);
  return -(Math.cos(Math.PI * x) - 1) / 2;
}

/** Exponential ease-out: fast start, long tail. Bevy `EaseFunction::ExponentialOut`. */
export function expoOut(t: number): number {
  const x = clamp(t, 0, 1);
  return x === 1 ? 1 : 1 - 2 ** (-10 * x);
}

/** Back ease-out: overshoots 1 by about 10% and settles. Bevy `EaseFunction::BackOut`. */
export function backOut(t: number): number {
  const x = clamp(t, 0, 1);
  const c1 = 1.70158;
  return 1 + (c1 + 1) * (x - 1) ** 3 + c1 * (x - 1) ** 2;
}

/** Bounce ease-out: three diminishing bounces onto 1. Bevy `EaseFunction::BounceOut`. */
export function bounceOut(t: number): number {
  let x = clamp(t, 0, 1);
  const n1 = 7.5625;
  const d1 = 2.75;
  if (x < 1 / d1) return n1 * x * x;
  if (x < 2 / d1) {
    x -= 1.5 / d1;
    return n1 * x * x + 0.75;
  }
  if (x < 2.5 / d1) {
    x -= 2.25 / d1;
    return n1 * x * x + 0.9375;
  }
  x -= 2.625 / d1;
  return n1 * x * x + 0.984375;
}

/** Cubic ease-in-out: Bevy `EaseFunction::CubicInOut`, clamped to [0, 1]. */
export function cubicInOut(t: number): number {
  const x = clamp(t, 0, 1);
  return x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2;
}

/**
 * Smoothstep S-curve: `3t² − 2t³` on the clamped input. GLSL `smoothstep` (with edges 0/1),
 * Bevy `EaseFunction::SmoothStep`. f(0)=0, f(1)=1, f′(0)=f′(1)=0 (slow-in / slow-out).
 * Input clamped to [0, 1]. Use to ease a normalized time / lerp factor instead of a linear ramp.
 */
export function smoothstep(t: number): number {
  const x = clamp(t, 0, 1);
  return x * x * (3 - 2 * x);
}

/**
 * Smootherstep (Perlin) S-curve: `6t⁵ − 15t⁴ + 10t³` on the clamped input. Bevy
 * `EaseFunction::SmootherStep`. Like {@link smoothstep} but ALSO has zero 2nd derivatives at
 * the endpoints (f″(0)=f″(1)=0), so acceleration is continuous — a gentler, more natural ease.
 * Input clamped to [0, 1].
 */
export function smootherstep(t: number): number {
  const x = clamp(t, 0, 1);
  return x * x * x * (x * (x * 6 - 15) + 10);
}

/** Elastic ease-in-out: Bevy `EaseFunction::ElasticInOut`, clamped to [0, 1]. */
export function elasticInOut(t: number): number {
  const x = clamp(t, 0, 1);
  if (x === 0 || x === 1) return x;
  const c5 = (2 * Math.PI) / 4.5;
  return x < 0.5
    ? -(2 ** (20 * x - 10) * Math.sin((20 * x - 11.125) * c5)) / 2
    : (2 ** (-20 * x + 10) * Math.sin((20 * x - 11.125) * c5)) / 2 + 1;
}
