/// <reference types="@webgpu/types" />

import { describe, expectTypeOf, it } from 'vitest';
import type { RecordableGPUCommandEncoder } from '../ray-query';

// Exclude nominal brand, GPUObjectBase.label, and unshipped draft `setImmediates`.
type EncoderMethodKeys<T> = Exclude<keyof T, '__brand' | 'label' | 'setImmediates'>;

type CapturedMethods =
  | 'beginRenderPass'
  | 'beginComputePass'
  | 'copyBufferToBuffer'
  | 'copyBufferToTexture'
  | 'copyTextureToBuffer'
  | 'copyTextureToTexture'
  | 'clearBuffer'
  | 'resolveQuerySet'
  | 'buildAccelerationStructures'
  | 'pushDebugGroup'
  | 'popDebugGroup'
  | 'insertDebugMarker'
  | 'finish'
  | 'setPipeline'
  | 'setVertexBuffer'
  | 'setIndexBuffer'
  | 'setBindGroup'
  | 'draw'
  | 'executeBundles'
  | 'drawIndexed'
  | 'setViewport'
  | 'setScissorRect'
  | 'setBlendConstant'
  | 'setStencilReference'
  | 'drawIndirect'
  | 'drawIndexedIndirect'
  | 'beginOcclusionQuery'
  | 'endOcclusionQuery'
  | 'end'
  | 'dispatchWorkgroups'
  | 'dispatchWorkgroupsIndirect';

type DeferredMethods = 'writeTimestamp';

describe('RecordableGPUCommandEncoder coverage', () => {
  it('every method is captured or deferred (AC-01)', () => {
    type Uncovered = Exclude<
      EncoderMethodKeys<RecordableGPUCommandEncoder>,
      CapturedMethods | DeferredMethods
    >;
    expectTypeOf<Uncovered>().toEqualTypeOf<never>();
  });
});

describe('GPURenderPassEncoder coverage', () => {
  it('every method is captured or deferred (AC-01)', () => {
    type Uncovered = Exclude<
      EncoderMethodKeys<GPURenderPassEncoder>,
      CapturedMethods | DeferredMethods
    >;
    expectTypeOf<Uncovered>().toEqualTypeOf<never>();
  });
});

describe('GPUComputePassEncoder coverage', () => {
  it('every method is captured or deferred (AC-01)', () => {
    type Uncovered = Exclude<
      EncoderMethodKeys<GPUComputePassEncoder>,
      CapturedMethods | DeferredMethods
    >;
    expectTypeOf<Uncovered>().toEqualTypeOf<never>();
  });
});

describe('AC-02 falsification', () => {
  it('forgetting a method from CapturedMethods makes Uncovered non-never', () => {
    type ForgotCopyBufferToBuffer = Exclude<CapturedMethods, 'copyBufferToBuffer'>;
    type DetectedForgotten = Exclude<
      EncoderMethodKeys<RecordableGPUCommandEncoder>,
      ForgotCopyBufferToBuffer | DeferredMethods
    >;
    expectTypeOf<DetectedForgotten>().toEqualTypeOf<'copyBufferToBuffer'>();
    expectTypeOf<DetectedForgotten>().not.toEqualTypeOf<never>();
  });

  it('original CapturedMethods is complete', () => {
    type Uncovered = Exclude<
      EncoderMethodKeys<RecordableGPUCommandEncoder>,
      CapturedMethods | DeferredMethods
    >;
    expectTypeOf<Uncovered>().toEqualTypeOf<never>();
  });
});

describe('GPURenderBundleEncoder coverage', () => {
  it('every bundle command is captured at execution time', () => {
    type Uncovered = Exclude<
      Exclude<EncoderMethodKeys<GPURenderBundleEncoder>, 'finish'>,
      CapturedMethods
    >;
    expectTypeOf<Uncovered>().toEqualTypeOf<never>();
  });
});
