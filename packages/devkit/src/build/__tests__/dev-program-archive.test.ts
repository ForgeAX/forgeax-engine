import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadPackProgram } from '@forgeax/engine-pack/runtime';
import { createServer, type Plugin, type ViteDevServer } from 'vite';
import { expect, it } from 'vitest';
import { defined } from '../../__tests__/assert-defined.js';
import { executionWorkerEntries } from '../execution-workers.js';
import { captureDevPluginPrograms, markDevProgramResources } from '../plugin-programs-dev.js';

const resourceEvidence: Plugin = {
  name: 'test:dev-resource-evidence',
  configureServer(server) {
    markDevProgramResources(defined(server.environments.client).plugins);
  },
};

it('freezes plugin bytes after the initial native dependency scan completes', async () => {
  const root = await realpath(await mkdtemp(resolve(tmpdir(), 'forgeax-dev-scan-')));
  let enterScan: () => void = () => {};
  let releaseScan: () => void = () => {};
  const entered = new Promise<void>((resolve) => {
    enterScan = resolve;
  });
  const release = new Promise<void>((resolve) => {
    releaseScan = resolve;
  });
  let scanned = false;
  let server: ViteDevServer | undefined;
  try {
    await mkdir(resolve(root, 'node_modules/delayed-dependency'), { recursive: true });
    await writeFile(
      resolve(root, 'node_modules/delayed-dependency/package.json'),
      '{"name":"delayed-dependency","main":"index.js"}',
    );
    await writeFile(
      resolve(root, 'node_modules/delayed-dependency/index.js'),
      'module.exports = 42;',
    );
    await writeFile(
      resolve(root, 'scan.js'),
      "import value from 'delayed-dependency'; console.log(value);",
    );
    // Consume the scanned dependency so capture waits for its optimized bytes
    // before server.close() and temporary-directory cleanup.
    await writeFile(
      resolve(root, 'entry.js'),
      "import value from 'delayed-dependency'; export default value;",
    );
    server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      server: { middlewareMode: true, watch: null },
      optimizeDeps: {
        entries: ['scan.js'],
        rolldownOptions: {
          plugins: [
            {
              name: 'test:slow-native-dependency-scan',
              async load(id) {
                if (id !== resolve(root, 'scan.js')) return null;
                enterScan();
                await release;
                scanned = true;
                return "import value from 'delayed-dependency'; console.log(value);";
              },
            },
          ],
        },
      },
      plugins: [
        {
          name: 'test:slow-native-dependency-scan',
          transform(_code, id) {
            if (id === resolve(root, 'entry.js') && !scanned)
              throw new Error('plugin capture preceded native dependency discovery');
          },
        },
      ],
    });
    await server.environments.client?.depsOptimizer?.init();
    await Promise.race([
      entered,
      server.environments.client?.depsOptimizer?.scanProcessing?.then(() => {
        throw new Error('scanner did not visit its entry');
      }),
    ]);
    const timer = setTimeout(() => releaseScan(), 100);
    try {
      const captured = await captureDevPluginPrograms(
        server,
        new Map([['plugin', '/entry.js']]),
        'engine',
      );
      expect(captured.archive.error).toBeUndefined();
      const program = {
        ...defined(captured.archive.graph),
        ...defined(captured.archive.programs?.plugin),
      };
      expect((await loadPackProgram(program, {})).unwrap()).toBe(42);
    } finally {
      clearTimeout(timer);
    }
  } finally {
    releaseScan();
    await server?.close();
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  ['asset URL', "export default new URL('./image.png', import.meta.url).href;", true],
  [
    'Worker URL',
    "export default () => new Worker(new URL('./worker.js', import.meta.url), {type:'module'});",
    true,
  ],
  ['Worker import', "import worker from './worker.js?worker'; export default worker;", true],
  ['audio', "import audio from './sound.mp3'; export default audio;", true],
  ['CSS', "import './style.css'; export default 1;", true],
  ['authored HMR', 'if (import.meta.hot) import.meta.hot.accept(); export default 1;', true],
  ['WASM', "import init from './module.wasm?init'; export default init;", true],
  ['raw text', "import text from './image.svg?raw'; export default text;", false],
  ['plain string', "export default '/fake.svg';", false],
] as const)('uses actual producer evidence for %s', async (_name, source, resource) => {
  const root = await realpath(await mkdtemp(resolve(tmpdir(), 'forgeax-dev-resource-')));
  let server: ViteDevServer | undefined;
  try {
    await writeFile(resolve(root, 'entry.js'), source);
    await writeFile(resolve(root, 'image.png'), 'bytes');
    await writeFile(resolve(root, 'image.svg'), '<svg/>');
    await writeFile(resolve(root, 'sound.mp3'), 'bytes');
    await writeFile(resolve(root, 'style.css'), 'body { color: red; }');
    await writeFile(resolve(root, 'module.wasm'), new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
    await writeFile(resolve(root, 'worker.js'), 'self.onmessage = () => self.postMessage(1);');
    server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [resourceEvidence],
      server: { middlewareMode: true },
      optimizeDeps: { noDiscovery: true, include: [] },
    });
    const captured = await captureDevPluginPrograms(
      server,
      new Map([['plugin', '/entry.js']]),
      'engine',
    );
    if (resource) expect(captured.archive.error).toContain('portable producer');
    else {
      expect(captured.archive.error).toBeUndefined();
      const program = {
        ...defined(captured.archive.graph),
        ...defined(captured.archive.programs?.plugin),
      };
      const value = (await loadPackProgram(program, {})).unwrap();
      expect(value).toBe(_name === 'raw text' ? '<svg/>' : '/fake.svg');
    }
  } finally {
    await server?.close();
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  false,
  true,
])('protects shared Engine modules with Host HMR and resource URL present: %s', async (resource) => {
  const root = await realpath(await mkdtemp(resolve(tmpdir(), 'forgeax-dev-engine-shared-')));
  let server: ViteDevServer | undefined;
  try {
    for (const name of ['@forgeax/engine-extra', 'shared-lib']) {
      const directory = resolve(root, 'node_modules', name);
      await mkdir(directory, { recursive: true });
      await writeFile(
        resolve(directory, 'package.json'),
        JSON.stringify({ name, version: '1', type: 'module', exports: './index.js' }),
      );
      await writeFile(
        resolve(directory, 'index.js'),
        name === 'shared-lib'
          ? 'export const token = {};'
          : `${resource ? "export const binary = new URL('./module.wasm', import.meta.url);" : ''} export { token } from 'shared-lib'; if (import.meta.hot) import.meta.hot.accept();`,
      );
      if (resource && name !== 'shared-lib')
        await writeFile(
          resolve(directory, 'module.wasm'),
          new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]),
        );
    }
    await writeFile(
      resolve(root, 'entry.js'),
      "import { token as host } from '@forgeax/engine-extra'; import { token as direct } from 'shared-lib'; export default () => host === direct;",
    );
    expect((await import(pathToFileURL(resolve(root, 'entry.js')).href)).default()).toBe(true);
    server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [executionWorkerEntries([]), resourceEvidence],
      base: resource ? '/games/static/' : '/',
      server: { middlewareMode: true },
      optimizeDeps: { noDiscovery: true, include: [] },
    });
    const captured = await captureDevPluginPrograms(
      server,
      new Map([['plugin', '/entry.js']]),
      'engine',
    );
    expect(captured.archive.error).toContain('Engine dependency');
    await writeFile(
      resolve(root, 'only-engine.js'),
      "import { token } from '@forgeax/engine-extra'; export default () => token;",
    );
    const independent = await captureDevPluginPrograms(
      server,
      new Map([['plugin', '/only-engine.js']]),
      'engine',
    );
    expect(independent.archive.error).toBeUndefined();
    expect(independent.archive.programs?.plugin).toBeDefined();
  } finally {
    await server?.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('caches immutable Engine capability closures across reloads while preserving shared-dependency violation checks', async () => {
  const root = await realpath(await mkdtemp(resolve(tmpdir(), 'forgeax-dev-cap-cache-')));
  let server: ViteDevServer | undefined;
  try {
    for (const name of ['@forgeax/engine-extra', 'shared-lib']) {
      const directory = resolve(root, 'node_modules', name);
      await mkdir(directory, { recursive: true });
      await writeFile(
        resolve(directory, 'package.json'),
        JSON.stringify({ name, version: '1', type: 'module', exports: './index.js' }),
      );
      await writeFile(
        resolve(directory, 'index.js'),
        name === 'shared-lib' ? 'export const token = {};' : "export { token } from 'shared-lib';",
      );
    }
    await writeFile(
      resolve(root, 'clean.js'),
      "import { token } from '@forgeax/engine-extra'; export default () => token;",
    );
    await writeFile(
      resolve(root, 'violating.js'),
      "import { token as a } from '@forgeax/engine-extra'; import { token as b } from 'shared-lib'; export default () => a === b;",
    );
    server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [executionWorkerEntries([]), resourceEvidence],
      server: { middlewareMode: true },
      optimizeDeps: { noDiscovery: true, include: [] },
    });
    const environment = defined(server.environments.client);
    const originalTransform = environment.transformRequest.bind(environment);
    let capabilityTransforms = 0;
    environment.transformRequest = async (url, ...rest) => {
      if (url.includes('@forgeax/engine-extra')) capabilityTransforms += 1;
      return originalTransform(url, ...rest);
    };

    const first = await captureDevPluginPrograms(
      server,
      new Map([['plugin', '/clean.js']]),
      'engine',
    );
    expect(first.archive.error).toBeUndefined();
    // Clean project-only plugin has no immutable/third-party modules, so immutable
    // engine capability graph traversal is skipped on cold start.
    expect(capabilityTransforms).toBe(0);

    // A plugin that imports an immutable third-party module triggers capability
    // closure verification once and populates the closure cache.
    const violating = await captureDevPluginPrograms(
      server,
      new Map([['plugin', '/violating.js']]),
      'engine',
    );
    expect(violating.archive.error).toContain('Engine dependency');
    expect(capabilityTransforms).toBeGreaterThan(0);

    const transformsAfterFirst = capabilityTransforms;
    // Subsequent capture on the same server must hit the capability closure cache
    // (zero additional transformRequest calls) while still flagging shared deps.
    const secondViolating = await captureDevPluginPrograms(
      server,
      new Map([['plugin', '/violating.js']]),
      'engine',
    );
    expect(secondViolating.archive.error).toContain('Engine dependency');
    expect(capabilityTransforms).toBe(transformsAfterFirst);

    const secondClean = await captureDevPluginPrograms(
      server,
      new Map([['plugin', '/clean.js']]),
      'engine',
    );
    expect(secondClean.archive.error).toBeUndefined();
    expect(capabilityTransforms).toBe(transformsAfterFirst);
  } finally {
    await server?.close();
    await rm(root, { recursive: true, force: true });
  }
});
