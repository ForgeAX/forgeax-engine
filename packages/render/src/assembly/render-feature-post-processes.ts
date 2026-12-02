import { RhiError } from '@forgeax/engine-rhi';
import { TONEMAP_PARAMS_LAYOUT } from '@forgeax/engine-shader';
import { BARREL_DISTORTION_PROGRAM } from '../features/barrel-distortion';
import { CHROMATIC_ABERRATION_PROGRAM, LENS_EFFECTS_PROGRAM } from '../features/lens-effects';
import { LENS_FLARE_PROGRAMS } from '../features/lens-flare';
import { LIGHT_SHAFTS_PROGRAMS } from '../features/light-shafts';
import { MOTION_BLUR_PARAMS_BYTE_SIZE } from '../features/motion-blur/motion-blur-params';
import { OUTLINE_PROGRAMS } from '../features/outline/shaders';
import { SMAA_PROGRAMS } from '../features/smaa/shaders';
import type { RenderFeature } from '../features/types';
import { ANALYTIC_FOG_POST_PROCESS_ID } from '../pipeline/analytic-fog-pass';
import {
  BLOOM_PREFILTER_PROGRAM,
  POST_SCENE_COLOR_HALF_PROGRAM,
} from '../pipeline/post-scene-color';
import {
  SINGLE_LAYER_MEDIUM_MSAA_SURFACE_PROGRAMS,
  SINGLE_LAYER_MEDIUM_PRODUCER_PROGRAMS,
} from '../pipeline/single-layer-medium-passes';
import {
  FXAA_POST_PROCESS_ID,
  STANDARD_OUTPUT_GLARE_FEATURE_ID,
  STANDARD_OUTPUT_SMAA_FEATURE_ID,
  STANDARD_OUTPUT_TRANSFORM_FEATURE_ID,
  STANDARD_OUTPUT_V2_FEATURE_ID,
} from '../render-contract';
import type { RendererState } from '../render-system';
import {
  SSR_HIT_COLOR_DOWNSAMPLE_PROGRAM,
  SSR_SCENE_COLOR_HISTORY_PROGRAM,
} from '../ssr/scene-color-input';
import { WATER_SLW_POST_PROCESS_PROGRAMS } from '../water/slw-graph';
import { deferredPostProcessEntry } from './deferred-post-process-entry';

const STANDARD_POST_PROCESS_PROGRAMS = [
  POST_SCENE_COLOR_HALF_PROGRAM,
  BLOOM_PREFILTER_PROGRAM,
  BARREL_DISTORTION_PROGRAM,
  CHROMATIC_ABERRATION_PROGRAM,
  LENS_EFFECTS_PROGRAM,
  ...LENS_FLARE_PROGRAMS,
  ...LIGHT_SHAFTS_PROGRAMS,
  ...OUTLINE_PROGRAMS,
  ...SMAA_PROGRAMS,
  SSR_SCENE_COLOR_HISTORY_PROGRAM,
  SSR_HIT_COLOR_DOWNSAMPLE_PROGRAM,
  ...SINGLE_LAYER_MEDIUM_MSAA_SURFACE_PROGRAMS,
  ...SINGLE_LAYER_MEDIUM_PRODUCER_PROGRAMS,
  ...WATER_SLW_POST_PROCESS_PROGRAMS.map((entry) => ({ ...entry, kind: 'fullscreen' as const })),
];

/** Graph aliases may select the exact same renderer-owned program. */
export function isStandardPostProcessSource(source: string): boolean {
  return STANDARD_POST_PROCESS_PROGRAMS.some((program) => program.source === source);
}

/** Standard owns these static declarations and their device-bound parameters. */
export function registerStandardPostProcessBuiltins(
  renderSystem: Pick<RendererState, 'registerBuiltinPostProcess'>,
): void {
  for (const { kind: _kind, name, ...entry } of STANDARD_POST_PROCESS_PROGRAMS)
    renderSystem.registerBuiltinPostProcess(name, entry);
}

export interface FullscreenProgramRequirement {
  readonly identity: string;
  readonly source: string;
  readonly rendererOwned?: true;
}

export function collectRequiredFullscreenPostProcesses(
  features: readonly RenderFeature<unknown>[],
): readonly FullscreenProgramRequirement[] {
  const entries = new Map<string, FullscreenProgramRequirement>();
  for (const { name, source } of STANDARD_POST_PROCESS_PROGRAMS)
    entries.set(name, { identity: name, source, rendererOwned: true });
  for (const feature of features) {
    for (const entry of feature.requiredFullscreenPostProcesses ?? []) {
      const existing = entries.get(entry.identity);
      if (existing !== undefined && existing.source !== entry.source) {
        throw new RhiError({
          code: 'internal-error',
          expected: `fullscreen identity '${entry.identity}' has one source across render features`,
          hint: 'rename the conflicting fullscreen identity or make its WGSL source identical',
        });
      }
      // A Feature's explicit requirement still applies when it aliases an
      // engine declaration. Its source record carries no renderer authority.
      entries.set(entry.identity, { identity: entry.identity, source: entry.source });
    }
  }
  return Object.freeze([...entries.values()]);
}

/** Screen fog owns its View/depth layout and prepares source only when selected. */
export function registerAnalyticFogPostProcess(
  renderSystem: Pick<RendererState, 'registerBuiltinPostProcess'>,
  source: string | (() => string),
  candidate: boolean,
): void {
  if (candidate) return;
  renderSystem.registerBuiltinPostProcess(
    ANALYTIC_FOG_POST_PROCESS_ID,
    deferredPostProcessEntry({}, () => (typeof source === 'string' ? source : source())),
  );
}

/** Register the built-in FXAA post-process once for the active generation. */
export function registerFxaaPostProcess(
  renderSystem: Pick<RendererState, 'registerBuiltinPostProcess'>,
  source: string,
  registered: boolean,
): boolean {
  if (registered) return true;
  renderSystem.registerBuiltinPostProcess(FXAA_POST_PROCESS_ID, {
    source,
    params: { byteSize: 16, defaultValue: new Uint8Array(16) },
    reads: ['ldrColor'],
  });
  return true;
}

function zeroParams(byteSize: number) {
  return { byteSize, defaultValue: new Uint8Array(byteSize) };
}

export function registerStandardOutputPrograms(
  renderSystem: Pick<RendererState, 'registerBuiltinPostProcess'>,
  source: () => string,
  nativeSource: (() => string) | undefined,
): void {
  const params = zeroParams(TONEMAP_PARAMS_LAYOUT.byteSize);
  for (const [id, reads] of [
    [STANDARD_OUTPUT_TRANSFORM_FEATURE_ID, ['hdrColor']],
    [STANDARD_OUTPUT_GLARE_FEATURE_ID, ['hdrColor', 'glare']],
    [STANDARD_OUTPUT_SMAA_FEATURE_ID, ['hdrColor', 'smaa-weights']],
  ] as const) {
    renderSystem.registerBuiltinPostProcess(
      id,
      deferredPostProcessEntry({ params, reads }, source),
    );
  }
  if (nativeSource !== undefined)
    renderSystem.registerBuiltinPostProcess(
      STANDARD_OUTPUT_V2_FEATURE_ID,
      deferredPostProcessEntry({}, nativeSource),
    );
}

export function registerTemporalPrograms(
  renderSystem: Pick<RendererState, 'registerBuiltinPostProcess'>,
  entries: { readonly motionBlur?: () => string; readonly taaResolve?: () => string },
): void {
  if (entries.motionBlur !== undefined) {
    renderSystem.registerBuiltinPostProcess(
      'forgeax.motion-blur',
      deferredPostProcessEntry(
        {
          params: zeroParams(MOTION_BLUR_PARAMS_BYTE_SIZE),
          reads: ['scene-color', 'scene-temporal'],
        },
        entries.motionBlur,
      ),
    );
  }
  if (entries.taaResolve !== undefined) {
    renderSystem.registerBuiltinPostProcess(
      'forgeax.taa-resolve',
      deferredPostProcessEntry(
        {
          params: zeroParams(16),
          reads: ['scene-color', 'scene-temporal', 'taa-history-color', 'taa-history-temporal'],
        },
        entries.taaResolve,
      ),
    );
  }
}
