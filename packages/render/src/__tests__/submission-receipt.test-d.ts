import type * as K from '@forgeax/engine-render-kernel';
import { expectTypeOf, it } from 'vitest';
import type { KernelRenderHost } from '../kernel/kernel-render-host';

type Synchronous = K.Result<K.FrameSubmitReceipt, K.KernelError>;
type Queueable = K.Result<K.FrameSubmitReceipt | K.PendingFrameSubmission, K.KernelError>;
declare const host: KernelRenderHost;
declare const renderer: K.KernelStandardSceneRenderer;
declare const worldArgs: Parameters<KernelRenderHost['renderWorld']>;
declare const compositeArgs: Parameters<K.KernelStandardSceneRenderer['renderCompositeFrame']>;

it('keeps the synchronous receipt when a caller projects the default submission signature', () => {
  expectTypeOf<ReturnType<KernelRenderHost['renderWorld']>>().toEqualTypeOf<Synchronous>();
  expectTypeOf<
    ReturnType<K.KernelStandardSceneRenderer['renderCompositeFrame']>
  >().toEqualTypeOf<Synchronous>();
  expectTypeOf(host.renderWorld(...worldArgs)).toEqualTypeOf<Synchronous>();
  expectTypeOf(renderer.renderCompositeFrame(...compositeArgs)).toEqualTypeOf<Synchronous>();
});

it('admits a pending receipt when the caller opts into queuing', () => {
  expectTypeOf(host.renderWorld(...worldArgs, true)).toEqualTypeOf<Queueable>();
  expectTypeOf(renderer.renderCompositeFrame(...compositeArgs, true)).toEqualTypeOf<Queueable>();
});
