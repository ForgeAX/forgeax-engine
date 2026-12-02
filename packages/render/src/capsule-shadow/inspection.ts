import type { RenderableSnapshot } from '../render-system-extract';
import { type FrameList, sparseRowsOf } from '../scene/frame-list';
import { hasShadowPasses, type MaterialFrame } from '../scene/material-dispatch';
import type { CapsuleShadowFallbackReason } from './world-capsules';

/**
 * Detached capsule-shadow facts from one completed frame.
 *
 * `requested` counts renderables carrying `CapsuleShadow`; `admitted` counts
 * those whose directional shadow came from capsules instead of cascades.
 * Every other requested renderable appears once in `fallbacks` under the
 * reason it kept (or never had) its cascade shadow. `capsuleCount` is the
 * number of posed capsules submitted for lighting and `droppedCapsules` those
 * culled past the per-frame buffer budget.
 */
export interface CapsuleShadowInspection {
  readonly requested: number;
  readonly admitted: number;
  readonly capsuleCount: number;
  readonly droppedCapsules: number;
  readonly fallbacks: Readonly<Partial<Record<CapsuleShadowFallbackReason, number>>>;
  readonly tileCount: number;
  readonly tileOverflow: number;
}

export interface CapsuleShadowSubmission {
  readonly capsuleCount: number;
  readonly droppedCapsules: number;
  readonly tileCount: number;
  readonly tileOverflow: number;
}

const NO_SUBMISSION: CapsuleShadowSubmission = {
  capsuleCount: 0,
  droppedCapsules: 0,
  tileCount: 0,
  tileOverflow: 0,
};

/** Sparse authored demand, shared by lighting transport and graph preparation. */
export function hasCapsuleShadowDemand(
  renderables: FrameList<RenderableSnapshot> | undefined,
): boolean {
  if (renderables === undefined) return false;
  for (const source of sparseRowsOf(renderables, 'capsule'))
    if (source.capsuleShadowRequested) return true;
  return false;
}

/** Geometry stays on the entity; participation is read from this frame's accepted materials. */
export function capsuleShadowParticipates(
  source: RenderableSnapshot,
  materials: MaterialFrame | undefined,
): boolean {
  if (source.shadowCaster === false || source.authorVisible === false) return false;
  const hasPass = (material: RenderableSnapshot['material']) => {
    const accepted = materials?.get(material);
    if (accepted === undefined)
      throw new Error('Capsule shadow requires the accepted material frame');
    return hasShadowPasses(accepted);
  };
  return source.materials.length === 0 ? hasPass(source.material) : source.materials.some(hasPass);
}

/** Project extracted capsule states and the frame's lane decision to inspection. */
export function inspectCapsuleShadow(
  renderables: FrameList<RenderableSnapshot>,
  materials: MaterialFrame | undefined,
  laneAdmitted: boolean | 'forward-direct-output' | 'forward-prepass-disabled',
  directionalShadow: boolean,
  submission: CapsuleShadowSubmission | undefined,
  demand: NonNullable<
    import('../record/render-context').RenderSystemRuntime['demandCapsuleShadow']
  >,
): CapsuleShadowInspection | undefined {
  let requested = 0;
  let admitted = 0;
  const fallbacks: Partial<Record<CapsuleShadowFallbackReason, number>> = {};
  for (const source of sparseRowsOf(renderables, 'capsule')) {
    const state = demand(source);
    if (state === undefined) continue;
    requested += 1;
    let reason: CapsuleShadowFallbackReason | undefined;
    if (state.status !== 'ready') reason = state.status;
    else if (!capsuleShadowParticipates(source, materials)) reason = 'no-shadow-caster-pass';
    else if (!directionalShadow) reason = 'no-directional-shadow';
    else if (laneAdmitted !== true) reason = laneAdmitted || 'forward-path';
    if (reason === undefined) admitted += 1;
    else fallbacks[reason] = (fallbacks[reason] ?? 0) + 1;
  }
  if (requested === 0) return undefined;
  return Object.freeze({
    requested,
    admitted,
    ...(submission ?? NO_SUBMISSION),
    fallbacks: Object.freeze(fallbacks),
  });
}
