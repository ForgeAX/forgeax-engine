import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

function runNode(args, cwd) {
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('exit', (code) => done({ code, stdout, stderr }));
  });
}

async function buildGeneratedBin(workspaceRoot) {
  await mkdir(join(workspaceRoot, 'packages/engine/scripts'), { recursive: true });
  await mkdir(join(workspaceRoot, 'packages/ecs/dist'), { recursive: true });
  for (const file of ['build.mjs', 'public-facades.mjs']) {
    await copyFile(
      join(repositoryRoot, 'packages/engine/scripts', file),
      join(workspaceRoot, 'packages/engine/scripts', file),
    );
  }
  await symlink(join(repositoryRoot, 'node_modules'), join(workspaceRoot, 'node_modules'), 'dir');
  await writeFile(
    join(workspaceRoot, 'packages/engine/package.json'),
    JSON.stringify({ dependencies: { '@forgeax/engine-ecs': '0.0.0' } }),
  );
  await writeFile(
    join(workspaceRoot, 'packages/engine/api-tiers.json'),
    JSON.stringify({ game: ['ecs'] }),
  );
  await writeFile(
    join(workspaceRoot, 'packages/ecs/package.json'),
    JSON.stringify({ name: '@forgeax/engine-ecs', exports: { '.': './dist/index.mjs' } }),
  );
  await writeFile(join(workspaceRoot, 'packages/ecs/dist/index.mjs'), 'export const ok = 1;\n');
  const result = await runNode([join(workspaceRoot, 'packages/engine/scripts/build.mjs')], workspaceRoot);
  if (result.code !== 0) throw new Error(result.stderr || 'engine build failed');
  return join(workspaceRoot, 'packages/engine/dist/bin/forgeax.mjs');
}

async function writePackagedFixture(root, binPath, { cliSource, withYaml = false }) {
  await mkdir(join(root, 'dist/bin'), { recursive: true });
  await mkdir(join(root, 'node_modules/@forgeax/engine-devkit'), { recursive: true });
  await copyFile(binPath, join(root, 'dist/bin/forgeax.mjs'));
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({
      name: '@forgeax/engine',
      version: '0.7.2-rc.1',
      type: 'module',
      bundledDependencies: ['@forgeax/engine-devkit'],
      dependencies: {
        '@deepseek-ai/cosmokit': '1.8.6',
        '@forgeax/engine-devkit': '0.7.2-rc.1',
        yaml: '2.8.3',
      },
    }),
  );
  await writeFile(
    join(root, 'node_modules/@forgeax/engine-devkit/package.json'),
    JSON.stringify({
      name: '@forgeax/engine-devkit',
      type: 'module',
      exports: { './cli': './cli.mjs' },
    }),
  );
  await writeFile(join(root, 'node_modules/@forgeax/engine-devkit/cli.mjs'), cliSource);
  if (withYaml) {
    await mkdir(join(root, 'node_modules/yaml'), { recursive: true });
    await writeFile(
      join(root, 'node_modules/yaml/package.json'),
      JSON.stringify({ name: 'yaml', type: 'module', exports: { '.': './index.mjs' } }),
    );
    await writeFile(join(root, 'node_modules/yaml/index.mjs'), 'export const parsed = true;\n');
  }
}

describe('generated forgeax CLI entrypoint', () => {
  it('explains how to install when run from an unpacked tarball without external dependencies', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgeax-cli-entry-'));
    try {
      const workspace = join(root, 'workspace');
      const binPath = await buildGeneratedBin(workspace);

      const unpackedYaml = join(root, 'unpacked-yaml');
      await writePackagedFixture(unpackedYaml, binPath, {
        cliSource: "import 'yaml';\nprocess.stdout.write('ok\\n');\n",
      });
      const yamlResult = await runNode([join(unpackedYaml, 'dist/bin/forgeax.mjs'), '--help'], unpackedYaml);
      expect(yamlResult.code).toBe(1);
      expect(yamlResult.stdout).toBe('');
      expect(yamlResult.stderr).toContain(
        "missing external runtime dependency 'yaml' while starting @forgeax/engine@0.7.2-rc.1",
      );
      expect(yamlResult.stderr).toContain('unpacked @forgeax/engine tarball');
      expect(yamlResult.stderr).toContain('Do not run `npm install` inside this directory');
      expect(yamlResult.stderr).toContain('npm install -g @forgeax/engine@0.7.2-rc.1');
      expect(yamlResult.stderr).toContain('npm install -g ./forgeax-engine-0.7.2-rc.1.tgz');
      expect(yamlResult.stderr).toContain(
        'npm install --prefix <target-dir> ./forgeax-engine-0.7.2-rc.1.tgz',
      );

      const unpackedScoped = join(root, 'unpacked-scoped');
      await writePackagedFixture(unpackedScoped, binPath, {
        cliSource: "import '@deepseek-ai/cosmokit/subpath';\n",
      });
      const scopedResult = await runNode([join(unpackedScoped, 'dist/bin/forgeax.mjs')], unpackedScoped);
      expect(scopedResult.code).toBe(1);
      expect(scopedResult.stderr).toContain(
        "missing external runtime dependency '@deepseek-ai/cosmokit' while starting @forgeax/engine@0.7.2-rc.1",
      );

      const unrelated = join(root, 'unrelated-missing');
      await writePackagedFixture(unrelated, binPath, {
        cliSource: "import 'some-undeclared-plugin';\n",
      });
      const unrelatedResult = await runNode([join(unrelated, 'dist/bin/forgeax.mjs')], unrelated);
      expect(unrelatedResult.code).toBe(1);
      expect(unrelatedResult.stderr).toContain('ERR_MODULE_NOT_FOUND');
      expect(unrelatedResult.stderr).not.toContain('unpacked @forgeax/engine tarball');

      const installed = join(root, 'installed');
      await writePackagedFixture(installed, binPath, {
        cliSource: "import { parsed } from 'yaml';\nprocess.stdout.write(`cli-ok:${parsed}\\n`);\n",
        withYaml: true,
      });
      const okResult = await runNode([join(installed, 'dist/bin/forgeax.mjs')], installed);
      expect(okResult.code).toBe(0);
      expect(okResult.stdout).toBe('cli-ok:true\n');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});
