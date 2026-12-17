// Serves the finish-flag, jelly-block and deformables showcase modes and runs their browser verifiers.
// usage: smoke-deformables-browser.mjs [--backend webgpu|webgl2] [--output DIR] [--mode finish-flag|jelly-block|deformables]
import { spawn } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const app = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at < 0 ? fallback : args[at + 1];
};
const backend = option('backend', 'webgpu');
const only = option('mode', undefined);
const output = resolve(
  option('output', await mkdtemp(join(tmpdir(), 'forgeax-deformables-'))),
);
const modes = ['finish-flag', 'jelly-block', 'deformables'].filter((mode) => only === undefined || mode === only);
if (modes.length === 0 || !['webgpu', 'webgl2'].includes(backend)) {
  console.error('unknown --mode or --backend');
  process.exit(2);
}

const freePort = () =>
  new Promise((done, fail) => {
    const probe = createServer();
    probe.once('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });

const exit = (child) => new Promise((done) => child.once('exit', (code) => done(code ?? 1)));

async function ready(url, server) {
  let stopped = false;
  server.once('exit', () => {
    stopped = true;
  });
  for (let attempt = 0; attempt < 240 && !stopped; attempt++) {
    try {
      if ((await fetch(url)).ok) return true;
    } catch {}
    await new Promise((done) => setTimeout(done, 500));
  }
  return false;
}

let failed = false;
for (const mode of modes) {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}/${mode}.html`;
  const server = spawn(
    'pnpm',
    ['exec', 'vite', '--mode', mode, '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    { cwd: app, stdio: ['ignore', 'inherit', 'inherit'] },
  );
  try {
    if (!(await ready(url, server))) {
      console.error(`[deformables] ${mode}: dev server did not become ready`);
      failed = true;
      continue;
    }
    const verifier = spawn(
      process.execPath,
      [join(app, 'scripts', `verify-${mode}.mjs`), url, join(output, `${mode}-${backend}`), backend],
      { stdio: 'inherit' },
    );
    const code = await exit(verifier);
    console.log(`[deformables] ${mode} ${backend} exit=${code}`);
    if (code !== 0) failed = true;
  } finally {
    if (server.exitCode === null) {
      server.kill('SIGTERM');
      await exit(server);
    }
  }
}
console.log(`[deformables] evidence: ${output}`);
process.exit(failed ? 1 : 0);
