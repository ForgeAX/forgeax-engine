import {
  materialDepthCoversEntry,
  materialDepthFragmentEntry,
  PREDEPTH_FRAGMENT_ENTRY,
} from '@forgeax/engine-shader';
import type {
  MaterialProgramAbi,
  MaterialRenderState,
  ShaderEntryPointReads,
} from '@forgeax/engine-types';

import type { DispatchEntry, RenderableSnapshot } from './render-system-extract';

export { PREDEPTH_FRAGMENT_ENTRY } from '@forgeax/engine-shader';

type DepthProgram = {
  readonly receipt?: Pick<MaterialProgramAbi, 'positionBounds' | 'sceneDepth'> | undefined;
  readonly program: { readonly entryPoints?: readonly ShaderEntryPointReads[] | undefined };
  readonly fragmentEntry?: string | undefined;
};

export function predepthFragmentEntry(artifact: DepthProgram): string {
  return materialDepthFragmentEntry(artifact.program);
}

/**
 * Same stock position/Surface coverage, with no duplicated depth/mask/storage
 * effects. A Surface that deforms its vertices qualifies: its depth entry runs
 * the same vertex function as its color entry.
 */
export function predepthCoversMaterial(
  artifact: DepthProgram | undefined,
  state: MaterialRenderState | undefined,
): boolean {
  return artifact?.receipt?.positionBounds !== undefined && coversDepth(artifact, state);
}

/**
 * Whether one direct draw is an early-depth writer. An engine Terrain section displaces
 * positions from its height texture, so its program carries no position-bounds proof;
 * the depth pass runs the same vertex entry with the same `@invariant` clip position as
 * the colour pass, which is the equality the seeded colour draw needs. Terrain then
 * reaches every consumer of the opaque depth before the colour pass: the depth pyramid
 * that reflections and AO trace, and screen shadows.
 */
export function predepthCoversDraw(
  source: Pick<RenderableSnapshot, 'terrainSection'>,
  artifact: DepthProgram | undefined,
  state: MaterialRenderState | undefined,
): boolean {
  return source.terrainSection === undefined
    ? predepthCoversMaterial(artifact, state)
    : artifact !== undefined && coversDepth(artifact, state);
}

function coversDepth(artifact: DepthProgram, state: MaterialRenderState | undefined): boolean {
  if (
    artifact.receipt?.sceneDepth !== undefined ||
    state?.depthWriteEnabled === false ||
    ((state?.depthCompare ?? 'less') !== 'less' && state?.depthCompare !== 'less-equal') ||
    state?.blend !== undefined ||
    state?.outputs?.some((output) => output.blend !== undefined) === true ||
    state?.stencil !== undefined ||
    state?.alphaToCoverageEnabled === true
  )
    return false;
  if (predepthFragmentEntry(artifact) !== PREDEPTH_FRAGMENT_ENTRY) return false;
  return materialDepthCoversEntry(artifact.program, artifact.fragmentEntry ?? 'fs_main');
}

/** Geometry coverage supplied by one authored forward pass. */
export type ForwardShadowCoverage = 'empty' | 'covered' | 'incompatible';

export function forwardShadowPassCoverage(
  draw: Pick<
    DispatchEntry,
    'tags' | 'queue' | 'renderState' | 'materialShaderId' | 'vertexEntry' | 'fragmentEntry'
  >,
): ForwardShadowCoverage {
  if (
    draw.tags.LightMode !== 'Forward' ||
    draw.queue >= 3000 ||
    draw.renderState?.blend !== undefined
  )
    return 'empty';
  const state = draw.renderState;
  const depthCompare = state?.depthCompare ?? 'less';
  if (
    draw.materialShaderId !== 'forgeax::default-standard-pbr' ||
    (draw.vertexEntry !== undefined && draw.vertexEntry !== 'vs_main') ||
    (draw.fragmentEntry !== undefined && draw.fragmentEntry !== 'fs_main') ||
    state?.depthWriteEnabled === false ||
    (depthCompare !== 'less' && depthCompare !== 'less-equal') ||
    state?.stencil !== undefined ||
    state?.alphaToCoverageEnabled === true ||
    state?.outputs?.some((output) => output.blend !== undefined) === true
  )
    return 'incompatible';
  return 'covered';
}
