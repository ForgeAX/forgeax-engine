import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve('tsup'))('esbuild');
const engine = fileURLToPath(new URL('../..', import.meta.url));

function bundle(entry, platform = 'browser') {
  return build({
    stdin: { contents: `export * from '@forgeax/engine/${entry}';`, resolveDir: engine },
    platform,
    format: 'esm',
    bundle: true,
    write: false,
    metafile: true,
    logLevel: 'silent',
  });
}

describe('public adapter boundaries', () => {
  it('bundles browser networking without ws and refuses the Node entry', async () => {
    const socket = await bundle('net/websocket');
    expect(Object.keys(socket.metafile.inputs)).not.toContainEqual(expect.stringMatching(/\/ws\//));
    await expect(bundle('net/websocket/node')).rejects.toThrow(/Could not resolve/);
    const node = await bundle('net/websocket/node', 'node');
    expect(Object.keys(node.metafile.inputs)).toContainEqual(expect.stringMatching(/\/ws\//));
  });

  it('keeps Host playback out of a Worker importing ECS audio', async () => {
    const worker = await bundle('audio');
    const host = await bundle('audio/webaudio');
    expect(worker.outputFiles[0].text).not.toContain('decodeAudioData');
    expect(host.outputFiles[0].text).toContain('decodeAudioData');
  });
});
