import { describe, expect, it } from 'vitest';
import { forgeaxShader } from '../index.js';

describe('forgeaxShader dev manifest ETag / 304 caching', () => {
  it('returns ETag + Cache-Control: no-cache and responds 304 Not Modified on matching If-None-Match', async () => {
    const plugin = forgeaxShader({ engineEntries: false });
    let middleware:
      | ((
          req: { url?: string; headers?: Record<string, string | undefined> },
          res: {
            statusCode?: number;
            setHeader(name: string, value: string): void;
            end(chunk?: string): void;
          },
          next: (err?: unknown) => void,
        ) => void | Promise<void>)
      | undefined;

    plugin.configureServer({
      middlewares: {
        use(handler) {
          middleware = handler;
        },
      },
      async transformRequest() {
        return null;
      },
      config: { base: '/' },
    });

    expect(middleware).toBeDefined();

    const invoke = async (headers?: Record<string, string | undefined>) => {
      const responseHeaders = new Map<string, string>();
      let endedBody: string | undefined;
      let nextCalled = false;
      const res = {
        statusCode: 200,
        setHeader(name: string, value: string) {
          responseHeaders.set(name.toLowerCase(), value);
        },
        end(chunk?: string) {
          endedBody = chunk ?? '';
        },
      };
      await middleware?.(
        { url: '/shaders/manifest.json', ...(headers === undefined ? {} : { headers }) },
        res,
        () => {
          nextCalled = true;
        },
      );
      return {
        statusCode: res.statusCode,
        headers: responseHeaders,
        body: endedBody,
        nextCalled,
      };
    };

    const first = await invoke();
    expect(first.nextCalled).toBe(false);
    expect(first.statusCode).toBe(200);
    expect(first.headers.get('cache-control')).toBe('no-cache');
    const etag = first.headers.get('etag');
    expect(etag).toMatch(/^"[0-9a-f]{16}"$/);
    expect(first.body).toBeTruthy();

    const second = await invoke({ 'if-none-match': etag });
    expect(second.nextCalled).toBe(false);
    expect(second.statusCode).toBe(304);
    expect(second.headers.get('etag')).toBe(etag);
    expect(second.body).toBe('');
  });
});
