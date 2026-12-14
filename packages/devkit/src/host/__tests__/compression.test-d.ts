import type { Context, Plugin } from '@forgeax/engine-plugin';
import { expectTypeOf } from 'vitest';
import type { BackendHostActivationStatus, BackendHostOptions } from '../backend.js';
import type { FrontendHostOptions, FrontendHostState, FrontendHostStatus } from '../frontend.js';
import type { HostAssemblyErrorDetailByCode } from '../protocol.js';

expectTypeOf<HostAssemblyErrorDetailByCode['host-transport-failure']>().toEqualTypeOf<{
  readonly service: string;
  readonly reason: string;
  readonly remoteCode?: string;
}>();

expectTypeOf<FrontendHostState>().toEqualTypeOf<
  'created' | 'loading' | 'active' | 'failed' | 'disposed'
>();
expectTypeOf<BackendHostActivationStatus['state']>().toEqualTypeOf<
  'created' | 'active' | 'disposed'
>();
expectTypeOf<FrontendHostStatus['error']>().toEqualTypeOf<unknown>();
expectTypeOf<BackendHostActivationStatus['error']>().toEqualTypeOf<unknown>();

type StartupInput = {
  readonly context?: Context;
  readonly startupTimeoutMs?: number | null;
  readonly startupPlugins?: readonly Plugin[];
};
expectTypeOf<Pick<FrontendHostOptions, keyof StartupInput>>().toEqualTypeOf<StartupInput>();
expectTypeOf<Pick<BackendHostOptions, keyof StartupInput>>().toEqualTypeOf<StartupInput>();
expectTypeOf<BackendHostOptions>().not.toHaveProperty('cleanupTimeoutMs');
