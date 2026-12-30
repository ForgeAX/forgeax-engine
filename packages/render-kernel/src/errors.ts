import { KernelError } from '@forgeax/engine-shader/kernel-frame';

export {
  err,
  KernelError,
  type KernelErrorCode,
  kernelErr,
  ok,
  parseKernelErrorCode,
  type Result,
} from '@forgeax/engine-shader/kernel-frame';

/** The native thread rejected the scene before frame planning. Later failures
 * must never replay an already applied delta. */
export class RejectedSceneDelta extends KernelError {}
