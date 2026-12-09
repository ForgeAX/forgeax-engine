import type { MaterialRenderState } from '@forgeax/engine-types';
import type { Transparency } from '../components/camera';
import { classifyOitDraw, type OitIneligibleReason } from './eligibility';

/** Why a view that requested `weighted-blended` resolved to `sorted`. Closed. */
export type TransparencyViewReason = 'capability-absent' | 'forward-direct-output';

/**
 * The display view's transparent composition, as `renderer.inspect().transparency`.
 */
export interface TransparencyInspection {
  readonly requested: Transparency;
  readonly resolved: Transparency;
  /** Present only when `resolved` differs from `requested`. */
  readonly reason?: TransparencyViewReason;
  /** The missing capability fact that produced `capability-absent`. */
  readonly capability?: 'rgba16floatRenderable';
  readonly accumulatedDrawCount: number;
  readonly sortedDrawCount: number;
  /** Per-reason count of draws kept sorted under a `weighted-blended` view. */
  readonly ineligible: Readonly<Record<OitIneligibleReason, number>>;
}

export interface TransparencyViewDrawInput {
  readonly materialShaderId: string | undefined;
  readonly skinned: boolean;
  readonly renderState: MaterialRenderState | undefined;
  readonly fragmentEntry: string | undefined;
}

export interface TransparencyViewInput {
  readonly requested: Transparency;
  readonly rgba16floatRenderable: boolean;
  readonly directOutput?: boolean | undefined;
  readonly draws: readonly TransparencyViewDrawInput[];
}

export interface TransparencyViewResolution {
  readonly inspection: TransparencyInspection;
  /** Graph fact: present only when OIT passes run for this view. */
  readonly topology: { readonly weightedBlended: true; readonly residual: boolean } | undefined;
}

/**
 * Resolve one view's transparency and classify its transparent draws with the
 * canonical `classifyOitDraw` classifier so inspection and `render-kernel`
 * passes agree.
 *
 * Capability gate: both WBOIT targets (`rgba16float` accum, `r16float` weight)
 * need float render attachments with blending. WebGPU core makes both
 * renderable and blendable once `rgba16float` renders; WebGL2 enables both
 * with the same extension. `rgba16floatRenderable` is therefore the one fact.
 */
export function resolveTransparencyView(input: TransparencyViewInput): TransparencyViewResolution {
  let reason: TransparencyViewReason | undefined;
  if (input.requested === 'weighted-blended') {
    if (input.directOutput === true) reason = 'forward-direct-output';
    else if (!input.rgba16floatRenderable) reason = 'capability-absent';
  }
  const resolved: Transparency = reason !== undefined ? 'sorted' : input.requested;
  const ineligible: Record<OitIneligibleReason, number> = {
    'blend-not-eligible': 0,
    'depth-write-enabled': 0,
    'program-without-oit-output': 0,
  };
  let accumulated = 0;
  let sorted = 0;
  for (const draw of input.draws) {
    if (resolved === 'sorted') {
      sorted += 1;
      continue;
    }
    const verdict = classifyOitDraw(draw);
    if (verdict.eligible) {
      accumulated += 1;
    } else {
      sorted += 1;
      ineligible[verdict.reason] += 1;
    }
  }
  const inspection: TransparencyInspection = Object.freeze({
    requested: input.requested,
    resolved,
    ...(reason === 'capability-absent'
      ? { reason: 'capability-absent' as const, capability: 'rgba16floatRenderable' as const }
      : reason === 'forward-direct-output'
        ? { reason: 'forward-direct-output' as const }
        : {}),
    accumulatedDrawCount: accumulated,
    sortedDrawCount: sorted,
    ineligible: Object.freeze(ineligible),
  });
  return {
    inspection,
    topology: accumulated > 0 ? { weightedBlended: true, residual: sorted > 0 } : undefined,
  };
}
