import colorLutSource from './color-lut.wgsl?raw';
import commonSource from './common.wgsl?raw';
import outputEncodingSource from './output-encoding.wgsl?raw';
import smaaBlendSource from './smaa-blend.wgsl?raw';
import { STANDARD_OUTPUT_V2_PARAMS_LAYOUT } from './standard-output.js';
import standardOutputV2Source from './standard-output-v2.wgsl?raw';
import toneMappingSource from './tone-mapping.wgsl?raw';
import { TONEMAP_SHADER_MODE } from './tonemap.js';

function stripDirectives(source: string): string {
  return source.replace(/^\s*#(?:define_import_path|import)[^\n]*\n?/gm, '');
}

function extractSection(source: string, first: string, next: string): string {
  const start = source.indexOf(first);
  const end = source.indexOf(next, start + first.length);
  if (start < 0 || end < 0) {
    throw new Error(`Missing standard-output WGSL section starting at "${first}"`);
  }
  return source.slice(start, end);
}

function stripLineComments(source: string): string {
  return source.replace(/^\s*\/\/[^\n]*\n?/gm, '');
}

const LINEAR_TO_SRGB_AND_DITHER_WGSL = stripLineComments(
  extractSection(commonSource, 'fn linearToSrgbOetf(', 'struct AtmosphereMedium'),
);

const FULLSCREEN_TRIANGLE_WGSL = stripLineComments(
  extractSection(commonSource, 'struct FullscreenOutput', 'fn applyLodCoverage('),
);

const V2_SRGB_CODEC_WGSL = extractSection(
  standardOutputV2Source,
  'fn encodeSrgb(',
  'fn sampleScene(',
);

const V2_LUMA_HASH_WGSL = extractSection(standardOutputV2Source, 'fn luma(', 'fn finishNoise(');

/**
 * Single-authority tone mapping, output gamut, and sRGB OETF composed directly
 * from `common.wgsl`, `output-encoding.wgsl`, and `tone-mapping.wgsl` (shared by
 * both `standard-output-v2` and inline `directOutput` shaders).
 */
export const STANDARD_TONEMAP_CORE_WGSL = [
  LINEAR_TO_SRGB_AND_DITHER_WGSL,
  stripDirectives(outputEncodingSource),
  stripDirectives(toneMappingSource),
].join('\n');

/**
 * Single-authority output gamut, tone mapping (including Filmic #5694 and
 * Reinhard Extended whitePoint #5709), sRGB codec, 3D LUT sampler, and grain hash
 * composed directly from `output-encoding.wgsl`, `tone-mapping.wgsl`, `color-lut.wgsl`,
 * and `standard-output-v2.wgsl`.
 */
export const STANDARD_OUTPUT_CORE_WGSL = [
  STANDARD_TONEMAP_CORE_WGSL,
  stripDirectives(colorLutSource),
  V2_SRGB_CODEC_WGSL,
  V2_LUMA_HASH_WGSL,
].join('\n');

/** Consolidated fragment entry points published by `standard-output-v2.wgsl`. */
export const STANDARD_OUTPUT_V2_ENTRY_POINTS = {
  grade: 'fs_grade',
  gradeSrgb: 'fs_grade_srgb',
  gradeFilmicLut: 'fs_grade_filmic_lut',
  gradeFilmicLutGamma: 'fs_grade_filmic_lut_gamma',
  gradeFilmicLutBloom: 'fs_grade_filmic_lut_bloom',
  gradeSrgbFilmic: 'fs_grade_srgb_filmic',
  gradeBloom: 'fs_grade_bloom',
  gradeLut: 'fs_grade_lut',
  gradeLutBloom: 'fs_grade_lut_bloom',
  encode: 'fs_encode',
  smaaEncode: 'fs_smaa_encode',
  final: 'fs_final',
  finalFxaa: 'fs_final_fxaa',
  sceneFxaa: 'fs_scene_fxaa',
  spatialFinish: 'fs_spatial_finish',
} as const;

export type StandardOutputV2EntryPoint =
  (typeof STANDARD_OUTPUT_V2_ENTRY_POINTS)[keyof typeof STANDARD_OUTPUT_V2_ENTRY_POINTS];

/** Dither policy words stored in `StandardOutputV2Params.policy.z`. */
export const STANDARD_OUTPUT_V2_DITHER_POLICY = {
  off: 0,
  atFinish: 1,
  atEncoding: 2,
} as const;

/** Output gamut words stored in `StandardOutputV2Params.policy.x`. */
export const STANDARD_OUTPUT_V2_GAMUT = {
  srgb: 0,
  displayP3: 1,
} as const;

/** Number of 32-bit words in the 160-byte `StandardOutputV2Params` UBO. */
export const STANDARD_OUTPUT_V2_PARAMS_FLOATS = STANDARD_OUTPUT_V2_PARAMS_LAYOUT.byteSize / 4;

/** Byte size of the `@group(0) @binding(3)` `StandardOutputCandidate` UBO (`vec4<f32>`). */
export const STANDARD_OUTPUT_CANDIDATE_BYTE_SIZE = 16;

/** Float count of the `@group(0) @binding(3)` `StandardOutputCandidate` UBO. */
export const STANDARD_OUTPUT_CANDIDATE_FLOATS = 4;

/** Neutral `StandardOutputCandidate` values (`exposureMultiplier=1, ev100=0, avgLum=0.18, valid=0`). */
export const STANDARD_OUTPUT_NEUTRAL_CANDIDATE: readonly [number, number, number, number] =
  Object.freeze([1, 0, 0.18, 0] as const);

/** Pack the 16-byte `@group(0) @binding(3)` `StandardOutputCandidate` uniform without allocation. */
export function packStandardOutputCandidate(
  out: Float32Array,
  exposureMultiplier: number,
  ev100: number,
  avgLuminance: number,
  valid: boolean,
): void {
  out[0] = Number.isFinite(exposureMultiplier) && exposureMultiplier >= 0 ? exposureMultiplier : 1;
  out[1] = Number.isFinite(ev100) ? ev100 : 0;
  out[2] = Number.isFinite(avgLuminance) && avgLuminance >= 0 ? avgLuminance : 0.18;
  out[3] = valid ? 1 : 0;
}

/** Create a 16-byte neutral `StandardOutputCandidate` UBO payload for static binding when AE is off. */
export function createNeutralStandardOutputCandidateBytes(): Uint8Array {
  const floats = new Float32Array(STANDARD_OUTPUT_CANDIDATE_FLOATS);
  packStandardOutputCandidate(
    floats,
    STANDARD_OUTPUT_NEUTRAL_CANDIDATE[0],
    STANDARD_OUTPUT_NEUTRAL_CANDIDATE[1],
    STANDARD_OUTPUT_NEUTRAL_CANDIDATE[2],
    false,
  );
  return new Uint8Array(floats.buffer, floats.byteOffset, floats.byteLength);
}

/**
 * Self-contained single-authority `standard-output-v2.wgsl` module composed directly
 * from `common.wgsl`, `output-encoding.wgsl`, `tone-mapping.wgsl`, `smaa-blend.wgsl`,
 * and `standard-output-v2.wgsl`.
 *
 * Shares the fullscreen vertex entry across STANDARD_OUTPUT_V2_ENTRY_POINTS.
 */
export const STANDARD_OUTPUT_V2_WGSL = [
  FULLSCREEN_TRIANGLE_WGSL,
  STANDARD_TONEMAP_CORE_WGSL,
  stripDirectives(smaaBlendSource),
  stripDirectives(standardOutputV2Source),
].join('\n');

type GradeToneMode = (typeof TONEMAP_SHADER_MODE)[keyof typeof TONEMAP_SHADER_MODE];
const gradeModes: ReadonlySet<number> = new Set(Object.values(TONEMAP_SHADER_MODE));

/** Bound the program domain even when a host supplies its own uniform bytes. */
export function standardOutputGradeMode(
  entryPoint: StandardOutputV2EntryPoint,
  mode: number | undefined,
): GradeToneMode | undefined {
  return mode !== undefined &&
    entryPoint.startsWith(STANDARD_OUTPUT_V2_ENTRY_POINTS.grade) &&
    gradeModes.has(mode)
    ? (mode as GradeToneMode)
    : undefined;
}

/** Specialize the mode provider only. All curves still use the same mapTone implementation. */
export function standardOutputProgramWgsl(mode: GradeToneMode | undefined): string {
  if (mode === undefined) return STANDARD_OUTPUT_V2_WGSL;
  const provider = extractSection(STANDARD_OUTPUT_V2_WGSL, 'fn gradeToneMode(', 'fn gradeScene(');
  return STANDARD_OUTPUT_V2_WGSL.replace(
    provider,
    `fn gradeToneMode() -> u32 { return ${mode}u; }\n`,
  );
}

export type StandardOutputV2StageSelection =
  | {
      readonly kind: 'grade';
      readonly bloom?: boolean | undefined;
      readonly lut?: boolean | undefined;
    }
  | { readonly kind: 'encode'; readonly smaa?: boolean | undefined }
  | { readonly kind: 'final'; readonly fxaa?: boolean | undefined };

/** Select the authoritative `standard-output-v2.wgsl` fragment entry point for a physical pass. */
export function selectStandardOutputV2EntryPoint(
  stage: StandardOutputV2StageSelection,
): StandardOutputV2EntryPoint {
  if (stage.kind === 'encode') {
    return stage.smaa === true
      ? STANDARD_OUTPUT_V2_ENTRY_POINTS.smaaEncode
      : STANDARD_OUTPUT_V2_ENTRY_POINTS.encode;
  }
  if (stage.kind === 'final') {
    return stage.fxaa === true
      ? STANDARD_OUTPUT_V2_ENTRY_POINTS.finalFxaa
      : STANDARD_OUTPUT_V2_ENTRY_POINTS.final;
  }
  if (stage.lut === true) {
    return stage.bloom === true
      ? STANDARD_OUTPUT_V2_ENTRY_POINTS.gradeLutBloom
      : STANDARD_OUTPUT_V2_ENTRY_POINTS.gradeLut;
  }
  return stage.bloom === true
    ? STANDARD_OUTPUT_V2_ENTRY_POINTS.gradeBloom
    : STANDARD_OUTPUT_V2_ENTRY_POINTS.grade;
}

export interface StandardOutputV2KernelOptions {
  readonly stage?: StandardOutputV2StageSelection | undefined;
}

/**
 * Returns the single-authority `standard-output-v2.wgsl` module source.
 * Continuous effect values are driven strictly by the 160-byte `StandardOutputV2Params`
 * uniform and 16-byte `StandardOutputCandidate` uniform rather than shader source substitution.
 */
export function buildStandardOutputV2KernelWgsl(_options?: StandardOutputV2KernelOptions): string {
  return STANDARD_OUTPUT_V2_WGSL;
}

/**
 * Legacy options shape retained for Phase 2 migration compatibility while callers transition
 * from `buildStandardOutputKernelWgsl` to `STANDARD_OUTPUT_V2_WGSL` / `buildStandardOutputV2KernelWgsl`.
 */
export interface StandardOutputKernelOptions {
  readonly withColorLut?: boolean | undefined;
  readonly linearLdr?: boolean | undefined;
  readonly entryPoint?: string | undefined;
  readonly glareBinding?: 3 | 4 | undefined;
  readonly aeCandidateKind?: 'none' | 'uniform' | 'texture' | undefined;
}

/**
 * Backward-compatible alias backed by the single-authority `standard-output-v2.wgsl` module.
 */
export function buildStandardOutputKernelWgsl(_options?: StandardOutputKernelOptions): string {
  return STANDARD_OUTPUT_V2_WGSL;
}
