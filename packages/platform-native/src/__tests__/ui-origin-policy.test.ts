import { describe, expect, it, vi } from 'vitest';
import { createV8HostSpi } from '../v8-host-spi.js';
import { createBlitzUiResourceReader } from '../web-host/create-native-web-host.js';
import {
  compileUiOriginAllowlist,
  isAllowedExternalUiUrl,
  MAX_EXTERNAL_UI_RESOURCE_BYTES,
} from '../web-host/ui-origin-policy.js';

describe('ui-origin-policy', () => {
  it('defaults to deny-all when allowlist is omitted or empty', () => {
    expect(isAllowedExternalUiUrl('https://docs.example.test/terms', [])).toBe(false);
    expect(
      isAllowedExternalUiUrl(
        'https://docs.example.test/terms',
        compileUiOriginAllowlist(undefined),
      ),
    ).toBe(false);
    expect(
      isAllowedExternalUiUrl('https://docs.example.test/terms', compileUiOriginAllowlist([])),
    ).toBe(false);
  });

  it('enforces exact HTTPS origin matching and blocks spoofing', () => {
    const rules = compileUiOriginAllowlist(['https://docs.example.test']);
    expect(isAllowedExternalUiUrl('https://docs.example.test/terms', rules)).toBe(true);
    expect(isAllowedExternalUiUrl('https://DOCS.EXAMPLE.TEST:443/privacy?v=1', rules)).toBe(true);
    expect(isAllowedExternalUiUrl('https://sub.docs.example.test/terms', rules)).toBe(false);
    expect(isAllowedExternalUiUrl('https://docs.example.test:8443/terms', rules)).toBe(false);
    expect(isAllowedExternalUiUrl('https://docs.example.test.evil.test/terms', rules)).toBe(false);
    expect(isAllowedExternalUiUrl('https://evil-docs.example.test/terms', rules)).toBe(false);
    expect(isAllowedExternalUiUrl('http://docs.example.test/terms', rules)).toBe(false);
    expect(isAllowedExternalUiUrl('https://user:pass@docs.example.test/terms', rules)).toBe(false);
    expect(isAllowedExternalUiUrl('file:///etc/passwd', rules)).toBe(false);
    expect(isAllowedExternalUiUrl('javascript:alert(1)', rules)).toBe(false);
  });

  it('supports controlled subdomain wildcards without matching bare apex or spoofed domains', () => {
    const rules = compileUiOriginAllowlist(['https://*.example.test']);
    expect(isAllowedExternalUiUrl('https://docs.example.test/terms', rules)).toBe(true);
    expect(isAllowedExternalUiUrl('https://a.b.example.test/terms', rules)).toBe(true);
    expect(isAllowedExternalUiUrl('https://example.test/terms', rules)).toBe(false);
    expect(isAllowedExternalUiUrl('https://fakeexample.test/terms', rules)).toBe(false);
    expect(isAllowedExternalUiUrl('https://example.test.evil.test/terms', rules)).toBe(false);
  });

  it('rejects overly broad or malformed allowlist rules fail-closed', () => {
    const badRules = [
      '',
      '*',
      'https://*',
      'https://*.com',
      'http://example.test',
      'https://user:pass@example.test',
      'https://example.test/path',
      'https://example.test?a=1',
      'https://*.localhost',
      'https://*.127.0.0.1',
      'not-a-url',
    ];
    for (const rule of badRules) {
      expect(() => compileUiOriginAllowlist([rule]), `expected reject for "${rule}"`).toThrow(
        RangeError,
      );
    }
  });
});

describe('createBlitzUiResourceReader external allowlist', () => {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const baseParams = {
    origin: 'https://app.local/',
    stylesheetUrl: 'https://app.local/style.css',
    uiBundle: {
      read: async () => {
        throw new Error('bundle miss');
      },
    },
    tryReadVfsAsset: () => null,
    decoder,
    encoder,
  };

  it('blocks external URLs by default without invoking fetchExternal', async () => {
    const fetchExternal = vi.fn();
    const read = createBlitzUiResourceReader({ ...baseParams, fetchExternal });
    await expect(read('https://docs.example.test/terms')).rejects.toThrow('bundle miss');
    expect(fetchExternal).not.toHaveBeenCalled();
  });

  it('fetches allowlisted external HTTPS documents and enforces status, size, abort, and redirect policy', async () => {
    const htmlBytes = encoder.encode('<html><body>Terms</body></html>');
    const fetchExternal = vi.fn(async (url: string) => ({
      status: 200,
      body: htmlBytes,
      finalUrl: url,
    }));
    const read = createBlitzUiResourceReader({
      ...baseParams,
      allowedUiOrigins: ['https://docs.example.test'],
      fetchExternal,
    });

    const out = await read('https://docs.example.test/terms');
    expect(decoder.decode(out)).toBe('<html><body>Terms</body></html>');
    expect(fetchExternal).toHaveBeenCalledTimes(1);

    // Non-allowlisted domain is rejected without fetching.
    await expect(read('https://untrusted.test/terms')).rejects.toThrow('bundle miss');
    expect(fetchExternal).toHaveBeenCalledTimes(1);

    // Open redirect to a non-allowlisted host is blocked post-fetch.
    fetchExternal.mockResolvedValueOnce({
      status: 200,
      body: htmlBytes,
      finalUrl: 'https://evil.test/phish',
    });
    await expect(read('https://docs.example.test/redirect')).rejects.toThrow(
      /redirect target blocked/i,
    );

    // Non-2xx status is rejected.
    fetchExternal.mockResolvedValueOnce({
      status: 404,
      body: new Uint8Array(),
      finalUrl: 'https://docs.example.test/missing',
    });
    await expect(read('https://docs.example.test/missing')).rejects.toThrow(/404/);

    // Oversized payload is rejected.
    fetchExternal.mockResolvedValueOnce({
      status: 200,
      body: new Uint8Array(MAX_EXTERNAL_UI_RESOURCE_BYTES + 1),
      finalUrl: 'https://docs.example.test/huge',
    });
    await expect(read('https://docs.example.test/huge')).rejects.toThrow(RangeError);

    // Aborted signal fails before calling fetchExternal.
    const ac = new AbortController();
    ac.abort(new Error('cancelled'));
    const callsBefore = fetchExternal.mock.calls.length;
    await expect(read('https://docs.example.test/terms', ac.signal)).rejects.toThrow('cancelled');
    expect(fetchExternal.mock.calls.length).toBe(callsBefore);
  });
});

describe('createV8HostSpi forgeax.http bridge adapter', () => {
  it('adapts NativeBridge forgeax.http plugin into spi.httpRequest with base64 body and finalUrl', async () => {
    const bridgeInvoke = vi.fn(async () => ({
      ok: true,
      valueJson: JSON.stringify({
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'text/html; charset=utf-8' },
        bodyBase64: 'PGh0bWw+T0s8L2h0bWw+', // <html>OK</html>
        url: 'https://docs.example.test/final',
      }),
    }));
    const spi = createV8HostSpi({
      __forgeaxNative: {} as never,
      __v8Serialize: () => new Uint8Array(),
      __v8Deserialize: () => undefined,
      __forgeaxHost: {
        platform: 'ios',
        arch: 'arm64',
        hardwareConcurrency: 6,
        nowMs: () => 0,
        getRandomValues: (t) => t,
        spawnWorker: () => ({}) as never,
        bridgeHasPlugin: (plugin) => plugin === 'forgeax.http',
        bridgeInvoke,
      },
    });

    expect(typeof spi.httpRequest).toBe('function');
    if (!spi.httpRequest) throw new Error('expected spi.httpRequest');
    const resp = await spi.httpRequest({ url: 'https://docs.example.test/terms', method: 'GET' });
    expect(bridgeInvoke).toHaveBeenCalledWith(
      'forgeax.http',
      'request',
      JSON.stringify({ url: 'https://docs.example.test/terms', method: 'GET' }),
      undefined,
    );
    expect(resp.status).toBe(200);
    expect(resp.finalUrl).toBe('https://docs.example.test/final');
    expect(new TextDecoder().decode(resp.body)).toBe('<html>OK</html>');
  });
});
