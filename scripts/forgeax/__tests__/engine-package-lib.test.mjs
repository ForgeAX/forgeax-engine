import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { gzipSync } from 'node:zlib';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertNoRetiredPackageFiles,
  buildWindowsCmdCommand,
  CONSUMER_EXCLUDED_SKILLS,
  ENGINE_TEMPLATES,
  escapeWindowsCmdArg,
  fetchWithRetry,
  filterConsumerCapabilities,
  ignoresProjectState,
  normalizePackageArchive,
  resolvePackageManagerInvocation,
  waitForNpmPublications,
  writePackageArchive,
} from '../engine-package-lib.mjs';
import { stageViewConsumerSkills } from '../engine-view.mjs';

const tempRoots = [];
const execFileAsync = promisify(execFile);
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('consumer skill and capability filtering', () => {
  it('excludes engine-contributor-only skills from consumer packages', () => {
    for (const id of [
      'forgeax-engine-code-review',
      'forgeax-engine-debug',
      'forgeax-engine-evolve',
      'forgeax-engine-performance',
      'forgeax-engine-shader-optimization',
      'forgeax-engine-vsthree',
      'forgeax-scriptable-pack-review',
    ])
      expect(CONSUMER_EXCLUDED_SKILLS.has(id), id).toBe(true);
    for (const id of ['forgeax-engine-authoring', 'forgeax-engine-cli', 'forgeax-engine-rhi-debug'])
      expect(CONSUMER_EXCLUDED_SKILLS.has(id), id).toBe(false);
  });

  it('filters out internal release and experimental rows from consumer capability catalog', () => {
    const filtered = filterConsumerCapabilities([
      { name: 'Standard PBR', form: 'built-in' },
      { name: 'SDK source mode', form: 'development' },
      { name: 'Verified Candidate / Promotion', form: 'development' },
      { name: 'Forward/deferred parity asset configuration', form: 'test-experimental' },
      { name: 'Experimental probe', form: 'test-experimental' },
      { name: 'Rapier 3D physics', form: 'opt-in' },
    ]);
    expect(filtered).toEqual([
      { name: 'Standard PBR', form: 'built-in' },
      { name: 'Rapier 3D physics', form: 'opt-in' },
    ]);
  });
});

describe('ignoresProjectState', () => {
  it('accepts the directory pattern forms and honours a later negation', () => {
    for (const text of ['.forgeax/', '/.forgeax', 'dist/\n.forgeax\n', '.forgeax/**'])
      expect(ignoresProjectState(text), text).toBe(true);
    for (const text of ['', '# .forgeax/', '.forgeax/cache/', '.forgeax/\n!.forgeax/'])
      expect(ignoresProjectState(text), text).toBe(false);
  });

  it('holds for every distributable template', async () => {
    for (const { id, sourceRoot } of ENGINE_TEMPLATES) {
      const text = await readFile(resolve(repositoryRoot, sourceRoot, '.gitignore'), 'utf8');
      expect(ignoresProjectState(text), id).toBe(true);
    }
  });
});

describe('normalizePackageArchive', () => {
  it('projects one release version into package identity and internal dependencies', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgeax-engine-package-test-'));
    tempRoots.push(root);
    await mkdir(join(root, 'package'));
    await writeFile(
      join(root, 'package', 'package.json'),
      `${JSON.stringify({
        name: '@forgeax/engine-example',
        version: '0.0.0',
        dependencies: { '@forgeax/engine-types': '0.0.0', zod: '4.3.6' },
      })}\n`,
    );
    const archive = join(root, 'example.tgz');
    await execFileAsync('tar', ['-czf', archive, '-C', root, 'package']);

    await normalizePackageArchive(archive, execFileAsync, { releaseVersion: '1.2.3' });

    const { stdout } = await execFileAsync('tar', ['-xOf', archive, 'package/package.json']);
    expect(JSON.parse(stdout)).toMatchObject({
      version: '1.2.3',
      dependencies: { '@forgeax/engine-types': '1.2.3', zod: '4.3.6' },
    });
  });

  it('does not publish TypeScript incremental build caches', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgeax-engine-package-cache-test-'));
    tempRoots.push(root);
    await mkdir(join(root, 'package', 'dist'), { recursive: true });
    await writeFile(
      join(root, 'package', 'package.json'),
      '{"name":"@forgeax/engine-example","version":"0.0.0"}\n',
    );
    await writeFile(join(root, 'package', 'dist', 'index.mjs'), 'export {}\n');
    await writeFile(join(root, 'package', 'dist', '.tsbuildinfo'), '{"version":"local"}\n');
    const archive = join(root, 'example.tgz');
    await execFileAsync('tar', ['-czf', archive, '-C', root, 'package']);

    await normalizePackageArchive(archive, execFileAsync);

    const { stdout } = await execFileAsync('tar', ['-tzf', archive]);
    expect(stdout).toContain('package/dist/index.mjs');
    expect(stdout).not.toContain('package/dist/.tsbuildinfo');
  });

  it('normalizes hydrated WASM execute bits for reproducible archives', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgeax-engine-package-mode-test-'));
    tempRoots.push(root);
    await mkdir(join(root, 'package', 'pkg'), { recursive: true });
    await writeFile(
      join(root, 'package', 'package.json'),
      '{"name":"@forgeax/engine-example","version":"1.2.3"}\n',
    );
    const payload = join(root, 'package', 'pkg', 'module.wasm');
    await writeFile(payload, 'wasm\n');
    await chmod(payload, 0o644);
    const first = join(root, 'first.tgz');
    await writePackageArchive(root, first);

    await chmod(payload, 0o755);
    const second = join(root, 'second.tgz');
    await writePackageArchive(root, second);

    await expect(readFile(second)).resolves.toEqual(await readFile(first));
    const { stdout } = await execFileAsync('tar', ['-tvzf', second]);
    expect(stdout).toMatch(/-rw-r--r-- .*package\/pkg\/module\.wasm/);
  });

  it('preserves a long content-addressed path that needs a PAX header', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgeax-engine-package-pax-test-'));
    tempRoots.push(root);
    await mkdir(join(root, 'package'));
    await writeFile(
      join(root, 'package', 'package.json'),
      '{"name":"@forgeax/engine","version":"1.2.3"}\n',
    );
    const hash = 'a'.repeat(128);
    const content = join(
      root,
      'package',
      'authoring',
      'build-cache',
      'scriptable-pack-products',
      'entries',
      hash,
      'entry.json',
    );
    await mkdir(join(content, '..'), { recursive: true });
    await writeFile(content, 'content\n');
    const archive = join(root, 'engine.tgz');
    await execFileAsync('tar', ['-czf', archive, '-C', root, 'package']);

    await normalizePackageArchive(archive, execFileAsync);

    const { stdout } = await execFileAsync('tar', [
      '-xOf',
      archive,
      `package/authoring/build-cache/scriptable-pack-products/entries/${hash}/entry.json`,
    ]);
    expect(stdout).toBe('content\n');
    const direct = join(root, 'direct.tgz');
    await writePackageArchive(root, direct);
    expect(await readFile(direct)).toEqual(await readFile(archive));
  });
});

describe('assertNoRetiredPackageFiles', () => {
  it('rejects a deleted entry left behind by an incremental package build', () => {
    expect(() =>
      assertNoRetiredPackageFiles('@forgeax/engine-vite-plugin-pack', [
        'package/dist/index.mjs',
        'package/dist/runtime.mjs',
      ]),
    ).toThrow('engine-retired-package-file: @forgeax/engine-vite-plugin-pack: dist/runtime.mjs');
  });

  it('accepts the clean package output inventory', () => {
    expect(() =>
      assertNoRetiredPackageFiles('@forgeax/engine-vite-plugin-pack', [
        'dist/index.mjs',
        'dist/runtime-diagnostics.d.ts',
      ]),
    ).not.toThrow();
  });
});

describe('waitForNpmPublications', () => {
  it('waits for exact metadata, dist-tag, and tarball availability', async () => {
    let round = 0;
    let clock = 0;
    const progress = [];
    const item = {
      name: '@forgeax/engine',
      version: '1.2.3',
      integrity: `sha512-${createHash('sha512').update('sealed-bytes').digest('base64')}`,
    };
    const fetchImpl = async (input, init = {}) => {
      const url = String(input);
      if (url.endsWith('/%40forgeax%2Fengine/1.2.3')) {
        if (round === 0) return new Response(null, { status: 404 });
        return Response.json({
          dist: {
            integrity: item.integrity,
            tarball: 'https://registry.npmjs.org/@forgeax/engine/-/engine-1.2.3.tgz',
          },
        });
      }
      if (url.endsWith('/dist-tags')) return Response.json({ latest: item.version });
      if (url.endsWith('/%40forgeax%2Fengine')) {
        expect(init.headers?.accept).toBe('application/vnd.npm.install-v1+json');
        return Response.json({
          versions: round === 1 ? {} : { [item.version]: { dist: { integrity: item.integrity } } },
        });
      }
      if (init.method === 'GET') {
        return new Response(round === 2 ? null : 'sealed-bytes', {
          status: round === 2 ? 404 : 200,
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    await expect(
      waitForNpmPublications([item], {
        tag: 'latest',
        fetchImpl,
        timeoutMs: 100,
        intervalMs: 10,
        now: () => clock,
        onProgress: (event) => progress.push(event),
        sleep: async (duration) => {
          clock += duration;
          round += 1;
        },
      }),
    ).resolves.toEqual({ verified: 1, tag: 'latest' });
    expect(round).toBe(3);
    expect(progress).toEqual([
      {
        elapsedMs: 0,
        tag: 'latest',
        verified: 0,
        pending: [{ name: item.name, reason: 'metadata-http-404' }],
      },
      {
        elapsedMs: 10,
        tag: 'latest',
        verified: 0,
        pending: [{ name: item.name, reason: 'install-metadata-version-missing' }],
      },
      {
        elapsedMs: 20,
        tag: 'latest',
        verified: 0,
        pending: [{ name: item.name, reason: 'tarball-http-404' }],
      },
      { elapsedMs: 30, tag: 'latest', verified: 1, pending: [] },
    ]);
  });

  it('verifies downloaded bytes before tags and rejects corruption despite matching metadata', async () => {
    const item = {
      name: '@forgeax/engine',
      version: '1.2.3',
      integrity: `sha512-${createHash('sha512').update('sealed').digest('base64')}`,
    };
    let corrupt = false;
    const fetchImpl = async (input) => {
      if (String(input).endsWith('/dist-tags'))
        throw new Error('tag query before immutable visibility');
      if (String(input).endsWith('/%40forgeax%2Fengine'))
        return Response.json({ versions: { '1.2.3': { dist: { integrity: item.integrity } } } });
      return String(input).endsWith('/archive.tgz')
        ? new Response(corrupt ? 'corrupt' : 'sealed')
        : Response.json({
            dist: { integrity: item.integrity, tarball: 'https://registry.npmjs.org/archive.tgz' },
          });
    };
    await expect(waitForNpmPublications([item], { fetchImpl })).resolves.toMatchObject({
      verified: 1,
    });
    corrupt = true;
    await expect(waitForNpmPublications([item], { fetchImpl })).rejects.toThrow(
      'npm-published-integrity-mismatch',
    );
  });

  it('rejects immutable registry bytes that differ from the staged archive', async () => {
    const item = {
      name: '@forgeax/engine',
      version: '1.2.3',
      integrity: 'sha512-exact',
    };
    const fetchImpl = async () =>
      Response.json({
        dist: {
          integrity: 'sha512-other',
          tarball: 'https://registry.npmjs.org/archive.tgz',
        },
      });

    await expect(waitForNpmPublications([item], { tag: 'latest', fetchImpl })).rejects.toThrow(
      'npm-published-integrity-mismatch: @forgeax/engine',
    );
  });
});

describe('canonical kit output override', () => {
  it('keeps the package-owned receipt unchanged when an Engine pack uses a staging output', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgeax-engine-canonical-kit-test-'));
    tempRoots.push(root);
    const packageKit = join(repositoryRoot, 'packages/devkit/assets/canonical-kit');
    const receipt = join(packageKit, 'cook-receipt.json');
    const before = await readFile(receipt, 'utf8');
    const source = join(root, 'sky.hdr');
    const meta = join(root, 'sky.hdr.meta.json');
    await writeFile(source, Buffer.from('deterministic-canonical-kit-fixture\n'));
    await writeFile(meta, `${JSON.stringify({ guid: 'fixture-canonical-kit-guid' })}\n`);
    const output = join(root, 'canonical-kit');

    await execFileAsync(
      process.execPath,
      [join(repositoryRoot, 'packages/devkit/scripts/build-canonical-kit.mjs'), source, meta],
      {
        cwd: repositoryRoot,
        env: { ...process.env, FORGEAX_CANONICAL_KIT_OUTPUT: output },
      },
    );

    await expect(readFile(receipt, 'utf8')).resolves.toBe(before);
    await expect(readFile(join(output, 'cook-receipt.json'), 'utf8')).resolves.toContain(
      'packages/devkit/scripts/build-canonical-kit.mjs',
    );
  });

  it('generates the default environment independently of bundled or private sky files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgeax-engine-public-canonical-kit-test-'));
    tempRoots.push(root);
    const checkout = join(root, 'checkout');
    const previewRoot = join(checkout, 'packages/devkit');
    const script = join(previewRoot, 'scripts/build-canonical-kit.mjs');
    const packageKit = join(previewRoot, 'assets/canonical-kit');
    const output = join(root, 'public-output');
    await mkdir(dirname(script), { recursive: true });
    await cp(join(repositoryRoot, 'packages/devkit/scripts/build-canonical-kit.mjs'), script);
    await cp(join(repositoryRoot, 'packages/devkit/assets/canonical-kit'), packageKit, {
      recursive: true,
    });
    await rm(join(packageKit, 'sky.hdr'), { force: true });
    const executableScript = await realpath(script);

    const build = (outputRoot) =>
      promisify(execFile)(process.execPath, [executableScript], {
        cwd: checkout,
        env: {
          ...process.env,
          FORGEAX_SDK_BUILD: '1',
          FORGEAX_CANONICAL_KIT_OUTPUT: outputRoot,
        },
      });
    const marker = join(checkout, '.forgeax-public-distribution');
    await writeFile(marker, 'Public Engine source mode has no private asset submodule.\n');
    await build(output);
    const publicBytes = await readFile(join(output, 'sky.hdr'));
    const publicReceipt = JSON.parse(await readFile(join(output, 'cook-receipt.json'), 'utf8'));
    expect(publicBytes.toString('ascii')).toContain('#?RADIANCE');
    expect(publicReceipt.source.sourceKey).toBe('forgeax-generated://canonical-kit/sky.hdr');

    const privateSource = join(
      checkout,
      'forgeax-engine-assets/demo-assets/template-game-default/sky.hdr',
    );
    await mkdir(dirname(privateSource), { recursive: true });
    await writeFile(privateSource, 'private fixture must not enter a public distribution\n');
    const markedOutput = join(root, 'marked-public-output');
    await build(markedOutput);
    expect(await readFile(join(markedOutput, 'sky.hdr'))).toEqual(publicBytes);
    await rm(marker);
    await writeFile(join(packageKit, 'sky.hdr'), 'previous library HDR must not be selected\n');
    const localOutput = join(root, 'local-output');
    await build(localOutput);
    expect(await readFile(join(localOutput, 'sky.hdr'))).toEqual(publicBytes);
    expect(publicBytes.byteLength).toBeLessThan(4096);
  });
});

describe('Engine pack npm registry response lifetime', () => {
  it('pack-engine.mjs handles a truncated upstream body and serves the next request', async () => {
    const script = 'pack-engine.mjs';
    const source = await readFile(new URL(`../${script}`, import.meta.url), 'utf8');
    const file = ts.createSourceFile(
      script,
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.JS,
    );
    let listener;
    function visit(node) {
      if (ts.isCallExpression(node) && node.expression.getText(file) === 'createServer') {
        listener = node.arguments[0]?.getText(file);
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
    expect(listener).toBeDefined();
    const accepted = [];
    const payload = Buffer.from('{"name":"external-package"}');
    const upstream = createServer((request, response) => {
      accepted.push(request.headers.accept);
      if (request.url === '/truncated') {
        response.writeHead(200, { 'content-length': 100 });
        response.write('partial');
        setTimeout(() => response.destroy(), 20);
      } else {
        response.writeHead(request.url === '/missing' ? 404 : 200, {
          'content-type': 'application/json',
          'content-encoding': 'gzip',
          'content-length': gzipSync(payload).byteLength,
          'x-registry-response': 'retained',
        });
        response.end(gzipSync(payload));
      }
    });
    const escaped = [];
    let registry;
    try {
      await once(upstream.listen(0, '127.0.0.1'), 'listening');
      const handler = runInNewContext(`(${listener})`, {
        Buffer,
        Error,
        URL,
        tarballs: new Map(),
        fetchWithRetry: (input, init) =>
          fetchWithRetry(
            `http://127.0.0.1:${upstream.address().port}${new URL(input).pathname}`,
            init,
          ),
      });
      registry = createServer((request, response) => {
        handler(request, response).catch((cause) => {
          escaped.push(cause);
          response.destroy();
        });
      });
      await once(registry.listen(0, '127.0.0.1'), 'listening');
      const url = `http://127.0.0.1:${registry.address().port}`;
      const failed = await fetch(`${url}/truncated`).catch(() => undefined);
      expect(escaped.map((cause) => cause.code ?? cause.message)).toEqual([]);
      expect(failed?.status).toBe(502);
      expect(await failed.text()).not.toBe('partial');
      for (const [path, status] of [
        ['/complete', 200],
        ['/missing', 404],
      ]) {
        const response = await fetch(`${url}${path}`, {
          headers: { accept: 'application/vnd.npm.install-v1+json' },
        });
        expect(response.status).toBe(status);
        expect(response.headers.get('content-encoding')).toBeNull();
        expect(response.headers.get('x-registry-response')).toBe('retained');
        expect(Buffer.from(await response.arrayBuffer())).toEqual(payload);
      }
      expect(accepted.slice(1)).toEqual([
        'application/vnd.npm.install-v1+json',
        'application/vnd.npm.install-v1+json',
      ]);
    } finally {
      for (const server of [registry, upstream]) {
        if (server === undefined) continue;
        server.closeAllConnections();
        await new Promise((accept) => server.close(accept));
      }
    }
  });
});

describe('Windows package manager invocation hardening', () => {
  it('passes through unchanged on POSIX and for non-package-manager commands on Windows', () => {
    expect(
      resolvePackageManagerInvocation('pnpm', ['build:engine'], { platform: 'darwin' }),
    ).toEqual({ file: 'pnpm', args: ['build:engine'] });
    expect(
      resolvePackageManagerInvocation('git', ['rev-parse', 'HEAD'], { platform: 'win32' }),
    ).toEqual({ file: 'git', args: ['rev-parse', 'HEAD'] });
  });

  it('prefers bundled corepack.js, then Corepack pnpm-native.exe (COREPACK_HOME or LOCALAPPDATA)', () => {
    const execPath = 'C:\\Program Files\\nodejs\\node.exe';
    const corepackCli = 'C:\\Program Files\\nodejs\\node_modules\\corepack\\dist\\corepack.js';
    expect(
      resolvePackageManagerInvocation('pnpm', ['pack', '--pack-destination', 'C:\\out dir'], {
        platform: 'win32',
        execPath,
        pnpmVersion: '10.6.1',
        env: {},
        pathExists: (p) => p === corepackCli,
        pathModule: win32,
      }),
    ).toEqual({
      file: execPath,
      args: [corepackCli, 'pnpm', 'pack', '--pack-destination', 'C:\\out dir'],
    });

    const nativeFromLocal =
      'C:\\work\\space dir\\AppData\\Local\\node\\corepack\\v1\\pnpm\\10.6.1\\pnpm-native.exe';
    expect(
      resolvePackageManagerInvocation(
        'corepack',
        ['pnpm@10.6.1', 'install', '--store-dir', 'C:\\a b'],
        {
          platform: 'win32',
          execPath,
          pnpmVersion: '10.6.1',
          env: { LOCALAPPDATA: 'C:\\work\\space dir\\AppData\\Local' },
          pathExists: (p) => p === nativeFromLocal,
          pathModule: win32,
        },
      ),
    ).toEqual({
      file: nativeFromLocal,
      args: ['install', '--store-dir', 'C:\\a b'],
    });

    const nativeFromHome = 'D:\\cache\\corepack\\v1\\pnpm\\10.6.1\\pnpm-native.exe';
    expect(
      resolvePackageManagerInvocation('pnpm', ['build:engine'], {
        platform: 'win32',
        execPath,
        pnpmVersion: '10.6.1',
        env: { COREPACK_HOME: 'D:\\cache\\corepack' },
        pathExists: (p) => p === nativeFromHome,
        pathModule: win32,
      }),
    ).toEqual({
      file: nativeFromHome,
      args: ['build:engine'],
    });

    // Non-pnpm corepack subcommands must NOT route to pnpm-native.exe.
    const nonPnpm = resolvePackageManagerInvocation('corepack', ['enable'], {
      platform: 'win32',
      execPath,
      pnpmVersion: '10.6.1',
      env: { COREPACK_HOME: 'D:\\cache\\corepack', ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      pathExists: (p) => p === nativeFromHome,
      pathModule: win32,
    });
    expect(nonPnpm.file).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(nonPnpm.windowsVerbatimArguments).toBe(true);
    expect(nonPnpm.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
  });

  it('quotes spaces, neutralizes %VAR%, rejects CR/LF, and keeps cmd.exe metacharacters safe in the Windows fallback', () => {
    expect(escapeWindowsCmdArg('build:engine')).toBe('"build:engine"');
    expect(escapeWindowsCmdArg('')).toBe('""');
    expect(escapeWindowsCmdArg('C:\\work\\space dir\\out dir\\')).toBe(
      '"C:\\work\\space dir\\out dir\\\\"',
    );
    expect(escapeWindowsCmdArg('a&calc|echo%TEMP%')).toBe('"a&calc|echo%%cd:~,%TEMP%%cd:~,%"');
    expect(escapeWindowsCmdArg('say "hi"')).toBe('"say ""hi"""');
    expect(() => escapeWindowsCmdArg('line1\nline2')).toThrow(/CR or LF/);

    const fallback = resolvePackageManagerInvocation(
      'pnpm',
      ['pack', '--pack-destination', 'C:\\work\\space dir\\out & tmp'],
      {
        platform: 'win32',
        execPath: 'C:\\Program Files\\nodejs\\node.exe',
        pnpmVersion: '10.6.1',
        env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
        pathExists: () => false,
        pathModule: win32,
      },
    );
    expect(fallback).toEqual({
      file: 'C:\\Windows\\System32\\cmd.exe',
      args: [
        '/d',
        '/s',
        '/c',
        buildWindowsCmdCommand('pnpm', [
          'pack',
          '--pack-destination',
          'C:\\work\\space dir\\out & tmp',
        ]),
      ],
      windowsVerbatimArguments: true,
    });
    expect(fallback.args[3]).toBe(
      '""pnpm" "pack" "--pack-destination" "C:\\work\\space dir\\out & tmp""',
    );
  });

  it('stages View consumer skills with CRLF line endings cleanly on Windows checkouts', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'engine-view-crlf-'));
    try {
      const viewRoot = join(temp, 'view');
      const cliSkillDir = join(viewRoot, 'skills', 'forgeax-view-cli');
      const startSkillDir = join(viewRoot, 'skills', 'forgeax-view-start');
      const guideRoot = join(temp, 'guide');
      const skillsOut = join(temp, 'out');
      await mkdir(cliSkillDir, { recursive: true });
      await mkdir(startSkillDir, { recursive: true });
      await mkdir(guideRoot, { recursive: true });

      const crlfCli =
        '# Title\r\n\r\nSee ../forgeax-view-start/SKILL.md first.\r\n\r\n> [!IMPORTANT]\r\n> Use SDK command.\r\n';
      for (const name of ['SKILL.md', 'SKILL.zh-CN.md']) {
        await writeFile(join(cliSkillDir, name), crlfCli, 'utf8');
        await writeFile(
          join(guideRoot, name.replace('SKILL', 'VIEW-START')),
          '# View Start\r\n',
          'utf8',
        );
        await writeFile(
          join(guideRoot, name.replace('SKILL', 'VIEW-CLI-INTRO')),
          'Engine intro.\r\n',
          'utf8',
        );
      }

      const staged = await stageViewConsumerSkills(viewRoot, skillsOut, guideRoot);
      expect(staged).toEqual(['forgeax-view-cli', 'forgeax-view-start']);
      const rendered = await readFile(join(skillsOut, 'forgeax-view-cli', 'SKILL.md'), 'utf8');
      expect(rendered).toContain('Engine intro.');
      expect(rendered).toContain('Engine command.');
      expect(rendered).not.toContain('\r\n');
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
});
