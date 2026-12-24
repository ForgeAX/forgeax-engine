import { kernelColor as color, type RgbColorSpace, type RgbMatrix3 } from './color-space.js';
export type OutputColorSpace = RgbColorSpace;
export const OUTPUT_GAMUT_CODE: Readonly<Record<OutputColorSpace, number>> = Object.freeze({
  srgb: 0,
  'display-p3': 1,
});
export function isOutputColorSpace(value: unknown): value is OutputColorSpace {
  return value === 'srgb' || value === 'display-p3';
}
export const OUTPUT_GAMUT_WGSL_BEGIN = '// BEGIN GENERATED output-gamut';
export const OUTPUT_GAMUT_WGSL_END = '// END GENERATED output-gamut';
function wgslFloat(value: number): string {
  if (Math.abs(value) < 1e-12) return '0.0';
  const text = String(Number(Math.fround(value).toPrecision(9)));
  return /[.e]/.test(text) ? text : `${text}.0`;
}
function wgslMat3(name: string, m: RgbMatrix3): string {
  const columns = [0, 1, 2].map(
    (col) =>
      `  vec3<f32>(${[0, 1, 2].map((row) => wgslFloat(m[row * 3 + col] as number)).join(', ')}),`,
  );
  return [`const ${name} : mat3x3<f32> = mat3x3<f32>(`, ...columns, ');'].join('\n');
}
/**
 * The generated WGSL block in `packages/shader/src/output-encoding.wgsl`.
 * Regenerate with `bun scripts/forgeax/generate-output-gamut-wgsl.ts`; the
 * render unit gate fails when the checked-in block drifts from the primaries.
 */
export function renderOutputGamutWgsl(): string {
  return [
    `${OUTPUT_GAMUT_WGSL_BEGIN} (bun scripts/forgeax/generate-output-gamut-wgsl.ts; SSOT @forgeax/engine-math color.RGB_PRIMARIES)`,
    `const OUTPUT_GAMUT_SRGB : u32 = ${OUTPUT_GAMUT_CODE.srgb}u;`,
    `const OUTPUT_GAMUT_DISPLAY_P3 : u32 = ${OUTPUT_GAMUT_CODE['display-p3']}u;`,
    wgslMat3('LINEAR_SRGB_TO_LINEAR_DISPLAY_P3', color.LINEAR_SRGB_TO_LINEAR_DISPLAY_P3),
    wgslMat3('LINEAR_DISPLAY_P3_TO_LINEAR_SRGB', color.LINEAR_DISPLAY_P3_TO_LINEAR_SRGB),
    OUTPUT_GAMUT_WGSL_END,
  ].join('\n');
}
export type OutputColorSpaceFallbackObservation =
  | 'configure-rejected'
  | 'configuration-absent'
  | 'color-space-absent'
  | 'color-space-mismatch';
export type OutputColorSpaceFallback = Readonly<Record<'expected' | 'hint', string>> & {
  readonly detail: {
    readonly requested: 'display-p3';
    readonly observed: OutputColorSpaceFallbackObservation;
    readonly reported?: string;
  };
  readonly code: 'canvas-color-space-unsupported';
};
export type OutputColorSpaceReport =
  | (Readonly<Record<'requested' | 'effective', OutputColorSpace>> & { readonly status: 'applied' })
  | {
      readonly status: 'fallback';
      readonly requested: 'display-p3';
      readonly effective: 'srgb';
      readonly fallback: OutputColorSpaceFallback;
    };
export function appliedOutputColorSpace(colorSpace: OutputColorSpace): OutputColorSpaceReport {
  return { status: 'applied', requested: colorSpace, effective: colorSpace };
}
