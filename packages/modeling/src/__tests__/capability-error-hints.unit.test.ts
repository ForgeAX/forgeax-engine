import { KernelError } from '@forgeax/modeling-kernel/poly';
import { describe, expect, it } from 'vitest';
import { MODELING_ERROR_HINTS } from '../errors';
import { kernelErrorToModelingError } from '../mesh-store-rust';

describe('model-capability-unavailable runtime hints', () => {
  it('replaces obsolete TypeScript fallback text in MODELING_ERROR_HINTS', () => {
    const hint = MODELING_ERROR_HINTS['model-capability-unavailable'];
    expect(hint).not.toContain('TypeScript baseline');
    expect(hint).toContain('loadModelingKernel()');
    expect(hint).toContain('loadModelingKernelPoly()');
  });

  it('guides browser/Worker initialization when WASM is not initialized', () => {
    const err = kernelErrorToModelingError(
      new KernelError(
        'kernel-capability-unavailable',
        'wasm',
        'modeling kernel WASM is not initialized; call await loadModelingKernel() first',
      ),
    );
    expect(err.code).toBe('model-capability-unavailable');
    expect(err.hint).not.toContain('TypeScript baseline');
    expect(err.hint).toContain('loadModelingKernel()');
    expect(err.hint).toContain('loadModelingKernelPoly()');
  });

  it('guides upgrading from loadModelingKernelPoly() to loadModelingKernel() on rpc-mesh feature gates', () => {
    const err = kernelErrorToModelingError(
      new KernelError(
        'kernel-capability-unavailable',
        'method',
        "RPC method 'rpc.ops_job.bevel_full' requires kernel feature 'rpc-mesh' (active features: [runtime-poly]); load the full modeling kernel with loadModelingKernel()",
      ),
    );
    expect(err.code).toBe('model-capability-unavailable');
    expect(err.hint).not.toContain('TypeScript baseline');
    expect(err.hint).toContain('loadModelingKernelPoly()');
    expect(err.hint).toContain('loadModelingKernel()');
  });
});
