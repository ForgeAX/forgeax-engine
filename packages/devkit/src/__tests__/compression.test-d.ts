import { expectTypeOf } from 'vitest';
import type { BrowserCaptureOpenOptions } from '../browser-capture.js';
import type { BrowserHostOptions } from '../tools/browser-host.js';

type HostInput = {
  readonly backend?: 'auto' | 'hardware' | 'software';
  readonly headless?: boolean;
};
expectTypeOf<BrowserHostOptions>().toEqualTypeOf<{
  readonly publish?: boolean;
  readonly backend?: 'auto' | 'hardware' | 'software';
  readonly headless?: boolean;
}>();
expectTypeOf<Pick<BrowserCaptureOpenOptions, keyof HostInput>>().toEqualTypeOf<HostInput>();
expectTypeOf<BrowserCaptureOpenOptions['width']>().toEqualTypeOf<number | undefined>();
expectTypeOf<BrowserCaptureOpenOptions>().not.toHaveProperty('software');
expectTypeOf<BrowserCaptureOpenOptions>().not.toHaveProperty('carrier');
expectTypeOf<BrowserHostOptions>().not.toHaveProperty('carrier');
expectTypeOf<BrowserHostOptions>().not.toHaveProperty('width');
expectTypeOf<BrowserHostOptions>().not.toHaveProperty('timeoutMs');
