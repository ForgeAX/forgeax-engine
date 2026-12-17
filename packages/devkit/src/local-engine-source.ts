import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileCommand } from './child-process.js';

/** `pnpm engine:pack` gives a build that was never published this version. */
export function isLocalEngineVersion(version: string): boolean {
  return version.startsWith('0.0.0-dev.');
}

/** The registry document pnpm reads to resolve one version of one package. */
export function localEnginePackument(
  manifest: Readonly<Record<string, unknown>>,
  tarball: { readonly url: string; readonly bytes: Uint8Array },
): Record<string, unknown> {
  const version = String(manifest.version);
  return {
    name: manifest.name,
    'dist-tags': { latest: version },
    versions: {
      [version]: {
        ...manifest,
        dist: {
          tarball: tarball.url,
          shasum: createHash('sha1').update(tarball.bytes).digest('hex'),
          integrity: `sha512-${createHash('sha512').update(tarball.bytes).digest('base64')}`,
        },
      },
    },
  };
}

/**
 * A project created by a locally built Engine depends on a version no registry has.
 * For the length of `install`, this serves the running package on loopback as the
 * `@forgeax` scope registry and passes pnpm the argument that selects it. Every other
 * package keeps its configured registry.
 */
export async function withLocalEngineSource<T>(
  packageRoot: string,
  install: (pnpmArgs: readonly string[]) => Promise<T>,
): Promise<T> {
  const manifest = JSON.parse(await readFile(resolve(packageRoot, 'package.json'), 'utf8')) as {
    readonly name: string;
    readonly version: string;
  };
  if (!isLocalEngineVersion(manifest.version)) return install([]);
  const staging = await mkdtemp(join(tmpdir(), 'forgeax-local-engine-'));
  try {
    const packed = await execFileCommand(
      'npm',
      ['pack', packageRoot, '--pack-destination', staging, '--json', '--ignore-scripts'],
      { cwd: staging, maxBuffer: 16 * 1024 * 1024 },
    );
    const [{ filename }] = JSON.parse(packed.stdout) as [{ readonly filename: string }];
    const bytes = await readFile(resolve(staging, filename));
    const tarballPath = `/${manifest.name}/-/${filename}`;
    const server = createServer((request, response) => {
      const path = decodeURIComponent(request.url ?? '/');
      if (path === `/${manifest.name}`) {
        const { port } = server.address() as AddressInfo;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify(
            localEnginePackument(manifest, {
              url: `http://127.0.0.1:${port}${tarballPath}`,
              bytes,
            }),
          ),
        );
      } else if (path === tarballPath) {
        response.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': bytes.length,
        });
        response.end(bytes);
      } else {
        response.writeHead(404).end();
      }
    });
    await new Promise<void>((listening, failed) => {
      server.once('error', failed);
      server.listen(0, '127.0.0.1', listening);
    });
    try {
      const { port } = server.address() as AddressInfo;
      return await install([`--config.@forgeax:registry=http://127.0.0.1:${port}/`]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((closed) => server.close(() => closed()));
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
