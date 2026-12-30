import { type KernelError, ok, type Result } from '../kernel-primitives.js';
import type { PreparedVirtualShadowMapPlan, VirtualShadowMapController } from './vsm-controller.js';
import { isVirtualShadowMapPlanCurrent } from './vsm-plan-lifetime.js';

export type VsmWriteFailure = Extract<Result<void, KernelError>, { ok: false }>;
type Prepare<T, A> = (this: T, input: A) => PreparedVirtualShadowMapPlan | undefined;

// Public hooks only return a plan. Scope each outcome to the synchronous
// host call. Nested hosts save the outer values on the call stack.
let active: object | undefined;
let controller: object | undefined;
let entries = 0;
let outcome: PreparedVirtualShadowMapPlan | VsmWriteFailure | undefined;

export function suspendVsmPreparation(receiver?: object): object | undefined {
  const parent = active;
  if (parent && (receiver === parent || receiver === controller)) entries++;
  active = undefined;
  return parent;
}

export function resumeVsmPreparation(parent: object | undefined): void {
  active = parent;
}

export function recordVsmPreparation(
  parent: object | undefined,
  receiver: object,
  result: typeof outcome,
): void {
  if (parent && receiver === controller) outcome = result;
}

export function prepareVsmForHost<T extends object, A>(
  host: T,
  owner: VirtualShadowMapController,
  prepare: Prepare<T, A>,
  input: A,
): Result<PreparedVirtualShadowMapPlan, KernelError> | undefined {
  const previousController = controller;
  const previousOutcome = outcome;
  controller = owner;
  outcome = undefined;
  try {
    const plan = invokeVsmPreparation(true, host, prepare, input);
    return resolveVsmPreparation(owner, plan);
  } finally {
    controller = previousController;
    outcome = previousOutcome;
  }
}

function resolveVsmPreparation(
  owner: VirtualShadowMapController,
  plan: PreparedVirtualShadowMapPlan | undefined,
): Result<PreparedVirtualShadowMapPlan, KernelError> | undefined {
  if (!plan?.active) return outcome && 'ok' in outcome ? outcome : undefined;
  // A nested host can replace the plan after a hook delegates, before it
  // returns. Only the originating controller can vouch for its own plan.
  if (outcome && !('ok' in outcome) && outcome !== owner.currentPlan) return undefined;
  return isVirtualShadowMapPlanCurrent(plan) ? ok(plan) : undefined;
}

export function invokeVsmPreparation<T extends object, A>(
  forward: boolean,
  receiver: T,
  prepare: Prepare<T, A>,
  input: A,
): PreparedVirtualShadowMapPlan | undefined {
  const previousEntries = entries;
  entries = 0;
  if (forward) active = receiver;
  try {
    // Use the intrinsic so callable proxies need no .call property or argument array.
    const plan = Function.prototype.call.call(prepare, receiver, input);
    if (forward && (entries !== 1 || (plan !== undefined && outcome && 'ok' in outcome)))
      outcome = undefined;
    return plan;
  } finally {
    active = undefined;
    entries = previousEntries;
  }
}
