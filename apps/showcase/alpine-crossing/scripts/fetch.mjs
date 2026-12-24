// Poly Haven supplies CC0 environment and surface maps. Pin the exact bytes used.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const dir = resolve(process.argv[2] ?? 'dist', 'textures');
mkdirSync(dir, { recursive: true });
const maps = JSON.parse(readFileSync(new URL('./materials.json', import.meta.url), 'utf8'));
for (const { file, url, sha256 } of maps) {
  const path = resolve(dir, file);
  const data = existsSync(path)
    ? readFileSync(path)
    : execFileSync(
        'curl',
        [
          '--fail',
          '--silent',
          '--show-error',
          '--location',
          '--retry',
          '2',
          '--max-time',
          '60',
          '--user-agent',
          'ForgeAX-Alpine-Crossing/1.0',
          url,
        ],
        { maxBuffer: 48 * 1024 * 1024 },
      );
  if (createHash('sha256').update(data).digest('hex') !== sha256)
    throw Error(`Unexpected material bytes: ${file}`);
  if (!existsSync(path)) writeFileSync(path, data);
}
