import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { AnalyzeTarget } from './types.js';

/** Canonical optional render feature IDs audited for zero-byte pruning. */
export const OPTIONAL_RENDER_FEATURE_IDS = [
  'ssao',
  'gtao',
  'ssr',
  'dof',
  'motion-blur',
  'temporal-upscaler',
  'taa',
  'ssgi',
  'dynamic-gi',
  'volumetric-fog',
  'oit',
  'decals',
  'bloom',
  'auto-exposure',
  'planar-reflection',
  'cloud',
  'water',
  'vsm',
  'light-shafts',
  'capsule-shadow',
] as const;

export type OptionalRenderFeatureId = (typeof OPTIONAL_RENDER_FEATURE_IDS)[number];

export interface FeatureFingerprint {
  readonly id: OptionalRenderFeatureId;
  readonly displayName: string;
  readonly patterns: readonly RegExp[];
}

/**
 * Ground-truth WGSL struct/entry-point, pass-label, and plugin-ID fingerprints
 * derived from `packages/shader`, `packages/water`, and `packages/render-kernel`.
 * Every token survives JS minification because it lives inside WGSL source or
 * string pass/plugin identifiers.
 */
export const OPTIONAL_RENDER_FEATURE_FINGERPRINTS: Readonly<
  Record<OptionalRenderFeatureId, FeatureFingerprint>
> = Object.freeze({
  ssao: {
    id: 'ssao',
    displayName: 'SSAO',
    patterns: [/\bSsaoUniform\b/, /\bssaoSurfaceValid\b/, /forgeax\.render\.ssao/],
  },
  gtao: {
    id: 'gtao',
    displayName: 'GTAO',
    patterns: [/\bcs_gtao_calc\b/, /forgeax\.render\.gtao/],
  },
  ssr: {
    id: 'ssr',
    displayName: 'Screen-Space Reflections',
    patterns: [/\bvs_ssr_compose_fragment\b/, /forgeax\.render\.ssr/],
  },
  dof: {
    id: 'dof',
    displayName: 'Depth of Field',
    patterns: [/\bDepthOfFieldParams\b/, /\bdepth-of-field\b/i, /forgeax\.render\.dof/],
  },
  'motion-blur': {
    id: 'motion-blur',
    displayName: 'Motion Blur',
    patterns: [
      /\bMotionBlurParams\b/,
      /\bMotionBlurTemporalSample\b/,
      /forgeax\.render\.motion-blur/,
    ],
  },
  'temporal-upscaler': {
    id: 'temporal-upscaler',
    displayName: 'Temporal Upscaler',
    patterns: [
      /\bTemporalUpscalerDilateResult\b/,
      /\bTemporalUpscalerDilateExtended\b/,
      /forgeax\.render\.temporal-upscaler/,
    ],
  },
  taa: {
    id: 'taa',
    displayName: 'Temporal Anti-Aliasing',
    patterns: [/\bTaaResolveParams\b/, /forgeax\.render\.taa/],
  },
  ssgi: {
    id: 'ssgi',
    displayName: 'Screen-Space Global Illumination',
    patterns: [/\bSsgiTemporalUniforms\b/, /\bSsgiApplyUniforms\b/, /forgeax\.render\.ssgi/],
  },
  'dynamic-gi': {
    id: 'dynamic-gi',
    displayName: 'Hardware Ray Traced GI',
    patterns: [/\bRtCustomHitRecord\b/, /\bRtEvalSurface\b/, /forgeax\.render\.dynamic-gi/],
  },
  'volumetric-fog': {
    id: 'volumetric-fog',
    displayName: 'Volumetric Fog',
    patterns: [
      /\bfroxel_slice_distance\b/,
      /\bvolume_optical_sample\b/,
      /\bvolume_local_lights_inscatter\b/,
      /forgeax\.render\.volumetric-fog/,
    ],
  },
  oit: {
    id: 'oit',
    displayName: 'Order-Independent Transparency',
    patterns: [/\bOitViewUniform\b/, /forgeax\.render\.oit/],
  },
  decals: {
    id: 'decals',
    displayName: 'Decals',
    patterns: [/\bDecalParams\b/, /forgeax\.render\.decals/],
  },
  bloom: {
    id: 'bloom',
    displayName: 'Bloom',
    patterns: [
      /\bBloomHorizontalParams\b/,
      /\bBloomCompositeParams\b/,
      /\bBloomPrefilterUniform\b/,
      /\bbloomAttachmentColor\b/,
      /forgeax\.render\.bloom/,
    ],
  },
  'auto-exposure': {
    id: 'auto-exposure',
    displayName: 'Auto Exposure',
    patterns: [
      /\bauto_exposure_clear\b/,
      /\bauto_exposure_histogram\b/,
      /forgeax\.render\.auto-exposure/,
    ],
  },
  'planar-reflection': {
    id: 'planar-reflection',
    displayName: 'Planar Reflections',
    patterns: [/\bPlanarReflectionUniform\b/, /forgeax\.render\.planar-reflection/],
  },
  cloud: {
    id: 'cloud',
    displayName: 'Volumetric Clouds',
    patterns: [
      /\bcloud_trace_view\b/,
      /\bcloud_reconstruct\b/,
      /\bcloud_compose\b/,
      /forgeax\.render\.clouds/,
    ],
  },
  water: {
    id: 'water',
    displayName: 'Single-Layer Water / Ocean FFT',
    patterns: [/\bWaterSceneSample\b/, /\bwaterSceneSampleInRect\b/, /forgeax\.water\./],
  },
  vsm: {
    id: 'vsm',
    displayName: 'Virtual Shadow Maps',
    patterns: [/\bVsmFrameUniform\b/, /\bVsmRasterDrawUniform\b/, /forgeax\.render\.vsm/],
  },
  'light-shafts': {
    id: 'light-shafts',
    displayName: 'Light Shafts',
    patterns: [/\bLightShaftsOutput\b/, /\bLightShaftParams\b/, /forgeax\.render\.light-shafts/],
  },
  'capsule-shadow': {
    id: 'capsule-shadow',
    displayName: 'Capsule Shadows',
    patterns: [/\bcapsuleCapArea\b/, /\bcapsuleVisibility\b/, /forgeax\.render\.capsule-shadow/],
  },
});

export interface AuditedJsFile {
  readonly path: string;
  readonly bytes: number;
  readonly content: string;
}

export interface AuditedWasmFile {
  readonly path: string;
  readonly bytes: number;
}

export interface FeatureByteHit {
  readonly id: OptionalRenderFeatureId;
  readonly displayName: string;
  readonly matchedFileBytes: number;
  readonly files: readonly string[];
  readonly matchedTokens: readonly string[];
}

export interface DualBackendAuditResult {
  readonly required: boolean;
  readonly ok: boolean;
  readonly hasWebGpu: boolean;
  readonly hasWebGl2: boolean;
  readonly wasmFiles: readonly string[];
  readonly reason?: string;
}

export interface FeatureByteAuditOptions {
  readonly target?: AnalyzeTarget;
  readonly forbiddenFeatures?: readonly OptionalRenderFeatureId[];
  readonly requireBrowserDualBackend?: boolean;
}

export interface FeatureByteAuditReport {
  readonly ok: boolean;
  readonly target: AnalyzeTarget;
  readonly features: readonly FeatureByteHit[];
  readonly forbiddenViolations: readonly string[];
  readonly dualBackend: DualBackendAuditResult;
}

const RENDER_WASM_PATTERN =
  /render_wasm(?:_(webgpu|webgl2|composer))?_bg(?:-[A-Za-z0-9_-]+)?\.wasm$/i;

function evaluateDualBackend(
  wasmFiles: readonly AuditedWasmFile[],
  target: AnalyzeTarget,
  explicitRequire?: boolean,
): DualBackendAuditResult {
  const required = explicitRequire ?? target === 'browser';
  const matching = wasmFiles.filter((file) => RENDER_WASM_PATTERN.test(file.path));
  let hasWebGpu = false;
  let hasWebGl2 = false;
  const distinctSizes = new Set<number>();

  for (const file of matching) {
    distinctSizes.add(file.bytes);
    if (/render_wasm_webgpu_bg/i.test(file.path)) hasWebGpu = true;
    else if (/render_wasm_webgl2_bg/i.test(file.path)) hasWebGl2 = true;
  }

  // Fallback for hash-only split filenames where both webgpu & webgl2 binaries emit as distinct sizes.
  if (!hasWebGpu && !hasWebGl2 && matching.length >= 2 && distinctSizes.size >= 2) {
    hasWebGpu = true;
    hasWebGl2 = true;
  }

  const ok = !required || (hasWebGpu && hasWebGl2);
  const paths = matching.map((file) => file.path).sort();
  return {
    required,
    ok,
    hasWebGpu,
    hasWebGl2,
    wasmFiles: paths,
    ...(ok
      ? {}
      : {
          reason:
            'Browser build must ship both WebGPU and WebGL2 render-wasm fallback payloads under forgeax.kernel.render-wasm.',
        }),
  };
}

/** Pure in-memory byte audit over emitted JS bundles and WASM artifacts. */
export function auditFeatureBytesFromFiles(
  jsFiles: readonly AuditedJsFile[],
  wasmFiles: readonly AuditedWasmFile[],
  options: FeatureByteAuditOptions = {},
): FeatureByteAuditReport {
  const target = options.target ?? 'browser';
  const features: FeatureByteHit[] = [];

  for (const id of OPTIONAL_RENDER_FEATURE_IDS) {
    const fingerprint = OPTIONAL_RENDER_FEATURE_FINGERPRINTS[id];
    const matchedFiles: string[] = [];
    const matchedTokens = new Set<string>();
    let matchedFileBytes = 0;

    for (const file of jsFiles) {
      let fileMatched = false;
      for (const pattern of fingerprint.patterns) {
        const match = pattern.exec(file.content);
        if (match) {
          matchedTokens.add(match[0]);
          fileMatched = true;
        }
      }
      if (fileMatched) {
        matchedFiles.push(file.path);
        matchedFileBytes += file.bytes;
      }
    }

    features.push({
      id,
      displayName: fingerprint.displayName,
      matchedFileBytes,
      files: matchedFiles.sort(),
      matchedTokens: [...matchedTokens].sort(),
    });
  }

  const byId = new Map(features.map((entry) => [entry.id, entry]));
  const forbiddenViolations: string[] = [];
  for (const forbidden of options.forbiddenFeatures ?? []) {
    const hit = byId.get(forbidden);
    if (hit && hit.matchedFileBytes > 0) {
      forbiddenViolations.push(
        `Forbidden feature "${forbidden}" present (${hit.matchedFileBytes} B across ${hit.files.join(', ')}; tokens: ${hit.matchedTokens.join(', ')})`,
      );
    }
  }

  const dualBackend = evaluateDualBackend(wasmFiles, target, options.requireBrowserDualBackend);
  const ok = forbiddenViolations.length === 0 && dualBackend.ok;
  return {
    ok,
    target,
    features,
    forbiddenViolations,
    dualBackend,
  };
}

function walkDistFiles(dir: string, root: string, js: AuditedJsFile[], wasm: AuditedWasmFile[]) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkDistFiles(full, root, js, wasm);
      continue;
    }
    if (!entry.isFile()) continue;
    const rel = relative(root, full).replace(/\\/g, '/');
    const bytes = statSync(full).size;
    if (/^assets\/.*\.m?js$/i.test(rel)) {
      js.push({ path: rel, bytes, content: readFileSync(full, 'utf8') });
    } else if (/\.wasm$/i.test(rel)) {
      wasm.push({ path: rel, bytes });
    }
  }
}

/** Audit an emitted project `dist/` directory for optional render feature bytes and dual backends. */
export function auditFeatureBytesInDist(
  distDir: string,
  options: FeatureByteAuditOptions = {},
): FeatureByteAuditReport {
  const jsFiles: AuditedJsFile[] = [];
  const wasmFiles: AuditedWasmFile[] = [];
  walkDistFiles(distDir, distDir, jsFiles, wasmFiles);
  return auditFeatureBytesFromFiles(jsFiles, wasmFiles, options);
}
