import type {
  RenderGraphFrame,
  RenderGraphPassExecution,
  RenderGraphPassInstrumentation,
  RenderGraphPassInstrumentationScope,
} from '@forgeax/engine-render-graph';
import type { RenderPassDescriptor } from '@forgeax/engine-rhi';
import type { GpuPassTimingPassIdentity } from './contract';
import type { GpuPassTimingCapture } from './session';

export type RenderGraphPassCpuScopeFactory = (
  pass: RenderGraphPassExecution,
  gpuIdentity: GpuPassTimingPassIdentity | undefined,
  gpuIdentityStatus: 'available' | 'not-captured' | 'not-recorded',
) => (() => void) | undefined;

/** Every graph in a Renderer frame allocates from the same ordered timestamp roster. */
export function createPassTimingInstrumentation<Frame extends RenderGraphFrame>(
  capture: GpuPassTimingCapture | undefined,
  viewId?: number,
  beginCpuScope?: RenderGraphPassCpuScopeFactory,
): RenderGraphPassInstrumentation<Frame> {
  type TimestampWrites = NonNullable<ReturnType<GpuPassTimingCapture['timestampWrites']>>;
  const activeIdentity: {
    passName: string;
    passKind: GpuPassTimingPassIdentity['passKind'];
    executionIndex: number;
    viewId: number | undefined;
  } = {
    passName: '',
    passKind: 'raster',
    executionIndex: 0,
    viewId,
  };
  let activeWrites: TimestampWrites | undefined;
  const applyTimestampWrites = (
    descriptor: Pick<RenderPassDescriptor, 'timestampWrites'>,
  ): void => {
    if (capture === undefined || activeWrites === undefined) return;
    if (descriptor.timestampWrites !== undefined) {
      capture.markOwnerConflict(activeIdentity);
      return;
    }
    descriptor.timestampWrites = activeWrites;
  };
  const scopes: Record<GpuPassTimingPassIdentity['passKind'], RenderGraphPassInstrumentationScope> =
    {
      raster: {
        renderPassDescriptor: (descriptor) => {
          applyTimestampWrites(descriptor);
          return descriptor;
        },
      },
      compute: {
        computePassDescriptor: (descriptor) => {
          applyTimestampWrites(descriptor);
          return descriptor;
        },
      },
      copy: {
        beforeCopy: (encoder) => {
          capture?.copyBoundaryBefore(activeIdentity, encoder);
        },
        afterCopy: (encoder) => {
          capture?.copyBoundaryAfter(activeIdentity, encoder);
        },
      },
    };
  return {
    begin: (pass) => {
      if (pass.kind === 'subgraph') return undefined;
      let gpuIdentityStatus: 'available' | 'not-captured' | 'not-recorded' =
        capture === undefined ? 'not-captured' : 'not-recorded';
      activeWrites = undefined;
      if (capture !== undefined) {
        activeIdentity.passName = pass.name;
        activeIdentity.passKind = pass.kind;
        activeIdentity.executionIndex = capture.nextExecutionIndex;
        activeWrites = capture.recordPass(activeIdentity);
        if (activeWrites !== undefined) gpuIdentityStatus = 'available';
      }
      const nativeScope = activeWrites === undefined ? undefined : scopes[pass.kind];
      if (beginCpuScope === undefined) return nativeScope;
      let endCpuScope: (() => void) | undefined;
      try {
        endCpuScope = beginCpuScope(
          pass,
          activeWrites === undefined ? undefined : activeIdentity,
          gpuIdentityStatus,
        );
      } catch {
        // Render profiling is diagnostic; it cannot change pass execution.
      }
      if (endCpuScope === undefined) return nativeScope;
      return {
        ...nativeScope,
        endPass: () => {
          try {
            endCpuScope?.();
          } catch {
            // Render profiling cannot alter graph pass success or failure.
          }
        },
      };
    },
  };
}
