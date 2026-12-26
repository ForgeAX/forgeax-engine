import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileCommand } from './child-process.js';

/** Environment flag that opts an unpublished custom-versioned local Engine CLI into loopback serving. */
export const LOCAL_ENGINE_SOURCE_ENV = 'FORGEAX_LOCAL_ENGINE_SOURCE';

/** `pnpm engine:pack` gives a build that was never published this version. */
export function isLocalEngineVersion(version: string): boolean {
  return version.startsWith('0.0.0-dev.');
}

export function isForcedLocalEngineSource(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const raw = env[LOCAL_ENGINE_SOURCE_ENV]?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

export function shouldUseLocalEngineSource(
  version: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return isLocalEngineVersion(version) || isForcedLocalEngineSource(env);
}

function readErrorOutputText(cause: unknown): string {
  if (!(cause instanceof Error)) return String(cause);
  const ext = cause as Error & { readonly stdout?: unknown; readonly stderr?: unknown };
  return [cause.message, ext.stderr, ext.stdout]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join('\n');
}

function annotateUnpublishedEngineVersionError(
  cause: unknown,
  manifest: { readonly name: string; readonly version: string },
): unknown {
  const text = readErrorOutputText(cause);
  const spec = `${manifest.name}@${manifest.version}`;
  if (!text.includes('ERR_PNPM_NO_MATCHING_VERSION') || !text.includes(spec)) return cause;
  const baseMessage = cause instanceof Error ? cause.message : String(cause);
  const hint =
    `Hint: ${spec} was not found on the configured npm registry. ` +
    `If this CLI came from an unpublished local tarball packed with ` +
    `scripts/forgeax/pack-engine.mjs --version ${manifest.version}, either pack with a ` +
    `0.0.0-dev.<tag> version or rerun with ${LOCAL_ENGINE_SOURCE_ENV}=1 to install ` +
    `${manifest.name} from the running Engine package.`;
  return new Error(`${baseMessage}\n${hint}`, { cause });
}

function readFilename(entry: unknown): string | undefined {
  if (typeof entry !== 'object' || entry === null) return undefined;
  const filename = (entry as { readonly filename?: unknown }).filename;
  return typeof filename === 'string' && filename.length > 0 ? filename : undefined;
}

/**
 * Parse `npm pack --json` output across npm 10/11 (`[{ filename }]`),
 * flat object (`{ filename }`), and npm 12+ package-keyed map (`{ [pkgName]: { filename } }`).
 */
export function parseNpmPackFilename(stdout: string, packageName?: string): string {
  const parsed: unknown = JSON.parse(stdout);
  if (Array.isArray(parsed)) {
    const filename = readFilename(parsed[0]);
    if (filename) return filename;
  } else if (typeof parsed === 'object' && parsed !== null) {
    const direct = readFilename(parsed);
    if (direct) return direct;
    const record = parsed as Record<string, unknown>;
    if (packageName) {
      const keyed = readFilename(record[packageName]);
      if (keyed) return keyed;
    }
    for (const value of Object.values(record)) {
      const candidate = readFilename(value);
      if (candidate) return candidate;
    }
  }
  throw new Error(`local-engine-source: unexpected npm pack --json output: ${stdout.trim()}`);
}

export interface LocalEngineSourceOptions {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly forceLocal?: boolean | undefined;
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
  options: LocalEngineSourceOptions = {},
): Promise<T> {
  const manifest = JSON.parse(await readFile(resolve(packageRoot, 'package.json'), 'utf8')) as {
    readonly name: string;
    readonly version: string;
  };
  const useLocal =
    options.forceLocal === true || shouldUseLocalEngineSource(manifest.version, options.env);
  if (!useLocal) {
    try {
      return await install([]);
    } catch (cause) {
      throw annotateUnpublishedEngineVersionError(cause, manifest);
    }
  }
  const staging = await mkdtemp(join(tmpdir(), 'forgeax-local-engine-'));
  try {
    const packed = await execFileCommand(
      'npm',
      ['pack', packageRoot, '--pack-destination', staging, '--json', '--ignore-scripts'],
      { cwd: staging, maxBuffer: 16 * 1024 * 1024 },
    );
    const filename = parseNpmPackFilename(packed.stdout, manifest.name);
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
