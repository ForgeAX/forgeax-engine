import { KernelError } from '@forgeax/engine-shader/kernel-srp';

export {
  err,
  KernelError,
  type KernelErrorCode,
  kernelErr,
  ok,
  parseKernelErrorCode,
  type Result,
} from '@forgeax/engine-shader/kernel-srp';

/** The native thread rejected the scene before frame planning. Later failures
 * must never replay an already applied delta. */
export class RejectedSceneDelta extends KernelError {}
