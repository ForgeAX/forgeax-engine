import { describe, expect, it } from 'vitest';
import { createStartupCacheIdentity } from '../host/startup-cache-http.js';
import { startupCacheSource } from '../host/startup-cache-source.js';

describe('startupCacheSource live-dev fail-fast guard', () => {
  it('disables HTTP cache retry recovery when forgeaxBridgeOwner is present in query', () => {
    const identity = createStartupCacheIdentity({
      project: 'failfast-test',
      game: 'g1',
      engine: 'e1',
    });
    const src = startupCacheSource(identity);
    const evalWithQuery = (search: string): unknown => {
      const fn = new Function(
        'host',
        'gamePage',
        'query',
        'location',
        'document',
        'globalThis',
        `return ${src};`,
      );
      const fakeGlobal = {
        location: { protocol: 'http:', href: `http://127.0.0.1:5173/${search}` },
        addEventListener: () => {},
        removeEventListener: () => {},
      };
      return fn(
        undefined,
        true,
        new URLSearchParams(search),
        fakeGlobal.location,
        { baseURI: 'http://127.0.0.1:5173/' },
        fakeGlobal,
      );
    };

    // DevKit live owner page (forgeaxBridgeOwner present): must fail fast without retry.
    expect(evalWithQuery('?forgeaxBridgeOwner=token-123')).toBeUndefined();
    // Workspace page: also disabled.
    expect(evalWithQuery('?forgeaxWorkspace=1')).toBeUndefined();
    // Regular deployed browser page: recovery stays enabled.
    const deployed = evalWithQuery('') as { ready?: unknown; recover?: unknown } | undefined;
    expect(deployed).toBeDefined();
    expect(typeof deployed?.recover).toBe('function');
  });
});
