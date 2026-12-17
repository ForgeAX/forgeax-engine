import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { EndpointErrorCode } from '@forgeax/engine-net';
import { describe, expect, it } from 'vitest';

const packageRoot = resolve(import.meta.dirname, '..');

describe('WebSocket README contract', () => {
  it('isolates the optional Node transport from browser and memory entries', async () => {
    const manifest = JSON.parse(await readFile(resolve(packageRoot, '../../package.json'), 'utf8'));
    expect(manifest.exports['./websocket/node']).toMatchObject({
      node: './dist/websocket/node.mjs',
      default: null,
    });
    expect(manifest.optionalDependencies.ws).toBeDefined();
    const memory = await import('@forgeax/engine-net');
    expect(memory).not.toHaveProperty('connectWebSocketClientEndpoint');
    const browser = await import('@forgeax/engine-net/websocket');
    expect(browser).not.toHaveProperty('listenWebSocketEndpoint');
  });

  it('returns the error class exported by the memory and session entry', async () => {
    const { EndpointError, isEndpointError } = await import('@forgeax/engine-net');
    const browser = await import('@forgeax/engine-net/websocket');
    const node = await import('@forgeax/engine-net/websocket/node');
    const options = { maxQueuedEvents: 0 };
    const url = 'ws://127.0.0.1:8787';
    for (const rejected of [
      await browser.connectWebSocketClientEndpoint(url, options),
      await node.listenWebSocketEndpoint({ port: 8787, ...options }),
    ]) {
      expect(rejected.ok).toBe(false);
      if (!rejected.ok) {
        expect(rejected.error).toBeInstanceOf(EndpointError);
        expect(isEndpointError(rejected.error)).toBe(true);
      }
    }
  });

  it('documents importable browser and node exports', async () => {
    const readme = await readFile(resolve(packageRoot, 'README.md'), 'utf8');
    const browser = await import('@forgeax/engine-net/websocket');
    const node = await import('@forgeax/engine-net/websocket/node');

    expect(browser.connectWebSocketClientEndpoint).toBeTypeOf('function');
    expect(node.connectWebSocketClientEndpoint).toBeTypeOf('function');
    expect(node.listenWebSocketEndpoint).toBeTypeOf('function');

    expect(readme).toContain('@forgeax/engine-net/websocket');
    expect(readme).toContain('@forgeax/engine-net/websocket/node');
    for (const name of ['connectWebSocketClientEndpoint', 'listenWebSocketEndpoint']) {
      expect(readme).toContain(name);
    }
  });

  it('keeps the README error table aligned with EndpointErrorCode', async () => {
    const readme = await readFile(resolve(packageRoot, 'README.md'), 'utf8');
    const errorsSection = readme.split('## Errors')[1]?.split('## Queue configuration')[0] ?? '';
    const documented = [...errorsSection.matchAll(/^\| `([^`]+)` \|/gm)].map((match) => match[1]);
    const expected: EndpointErrorCode[] = [
      'peer-not-found',
      'connection-closed',
      'send-failed',
      'already-closed',
      'connection-failed',
    ];

    expect(documented).toEqual(expect.arrayContaining(expected));
    expect(expected).toEqual(expect.arrayContaining(documented));
  });
});
