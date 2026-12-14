import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { resolveViewerFile, viewerContentType } from '../packages/view-workspace-core/src/viewer-static.ts';
import { installedEngineRoot, installedEngineVersion } from '../src/engine-root.ts';
import { startViewerStaticServer } from '../src/viewer-static-server.ts';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'view-viewer-static-'));
  const staticRoot = join(root, 'viewer');
  const engineRoot = join(root, 'engine');
  const pkg = join(engineRoot, 'node_modules/@forgeax/engine-render-wasm/pkg');
  await mkdir(join(staticRoot, 'assets'), { recursive: true });
  await mkdir(pkg, { recursive: true });
  await writeFile(join(staticRoot, 'index.html'), '<!doctype html>');
  await writeFile(join(staticRoot, 'assets/main.js'), 'export {};');
  await writeFile(join(pkg, 'render_wasm_bg.wasm'), 'engine bytes');
  return { root, staticRoot, engineRoot, wasm: join(pkg, 'render_wasm_bg.wasm') };
}

test('viewer files resolve from the build and Engine binaries from the Engine root', async () => {
  const { root, staticRoot, engineRoot, wasm } = await fixture();
  try {
    assert.equal(resolveViewerFile(staticRoot, '/assets/main.js'), join(staticRoot, 'assets/main.js'));
    const asset = '/assets/engine/render-wasm/Btuh15nT/render_wasm_bg.wasm';
    assert.equal(resolveViewerFile(staticRoot, asset, engineRoot), wasm);
    assert.equal(viewerContentType(wasm), 'application/wasm');
    // Without an Engine root, or for absent/escaping names, nothing is served.
    assert.equal(resolveViewerFile(staticRoot, asset), undefined);
    assert.equal(resolveViewerFile(staticRoot, '/assets/engine/codec/x/basis.wasm', engineRoot), undefined);
    assert.equal(resolveViewerFile(staticRoot, '/assets/engine/render-wasm/x/../../package.json', engineRoot), undefined);
    assert.equal(resolveViewerFile(staticRoot, '/../engine/node_modules', engineRoot), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the static viewer server serves the installed Engine binary for the built URL', async () => {
  const engineRoot = installedEngineRoot();
  assert.ok(engineRoot, 'View resolves its exact-version Engine');
  const { root, staticRoot } = await fixture();
  const server = await startViewerStaticServer({ staticRoot });
  try {
    const response = await fetch(`${server.viewerUrl}assets/engine/render-wasm/hash/render_wasm_bg.wasm`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/wasm');
    const bytes = new Uint8Array(await response.arrayBuffer());
    assert.deepEqual([...bytes.subarray(0, 4)], [0x00, 0x61, 0x73, 0x6d]);
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('the early viewer shell reports preparation then proxies the Host bootstrap', async () => {
  const { root, staticRoot } = await fixture();
  const host = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ configured: true, token: 'host-token' }));
  });
  await new Promise(resolve => host.listen(0, '127.0.0.1', resolve));
  const hostAddress = host.address();
  const server = await startViewerStaticServer({ staticRoot, waitForBootstrap: true });
  try {
    const early = await fetch(server.bootstrapUrl);
    assert.equal(early.status, 503);
    assert.equal((await early.json()).phase, 'preparing');

    server.setBootstrapSource(`http://127.0.0.1:${hostAddress.port}/__forgeax/view/bootstrap`);
    const ready = await fetch(server.bootstrapUrl);
    assert.equal(ready.status, 200);
    assert.deepEqual(await ready.json(), { configured: true, token: 'host-token', frontendConfig: { engineVersion: installedEngineVersion() } });
  } finally {
    await server.close();
    await new Promise(resolve => host.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});
