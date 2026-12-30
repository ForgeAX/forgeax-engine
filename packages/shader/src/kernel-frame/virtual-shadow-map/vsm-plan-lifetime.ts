import type { PreparedVirtualShadowMapPlan } from './vsm-controller.js';

// kernel-frame and feature-vsm may be bundled separately. A spread copy keeps its
// lease, but neither the controller nor any newer plan is retained through it.
const lifetime = /* @__PURE__ */ Symbol.for('@forgeax/engine-shader/vsm/plan-lifetime');
const version = /* @__PURE__ */ Symbol.for('@forgeax/engine-shader/vsm/plan-version');

type Plan = PreparedVirtualShadowMapPlan & {
  [lifetime]?: { readonly value: number };
  [version]?: number;
};

export class VsmPlanPublication {
  private readonly stamp = { value: 0 };
  private last: Plan | undefined;

  get current(): PreparedVirtualShadowMapPlan | undefined {
    return this.last?.[version] === this.stamp.value ? this.last : undefined;
  }

  get canCompareUploads(): boolean {
    return this.last !== undefined;
  }

  begin(): void {
    // Keep the last upload as a comparison source, never as a recordable plan.
    this.stamp.value++;
  }

  publish(plan: Plan): void {
    plan[lifetime] = this.stamp;
    plan[version] = this.stamp.value;
    this.last = plan;
  }

  clear(): void {
    if (this.last === undefined) return;
    this.stamp.value++;
    this.last = undefined;
  }
}

/** Checks that a controller still owns the plan's buffers. Independent plans have no lease. */
export function isVirtualShadowMapPlanCurrent(plan: PreparedVirtualShadowMapPlan): boolean {
  const borrowed: Plan = plan;
  const stamp = borrowed[lifetime];
  return stamp === undefined || stamp.value === borrowed[version];
}
