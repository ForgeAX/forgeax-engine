#!/usr/bin/env node
// AC-06 (b): @forgeax/engine-shader/package.json deps/peerDeps/devDeps must not
// list build-core (@forgeax/engine-shader-compiler or @forgeax/engine-render-wasm).
import { readFileSync } from 'node:fs';
import process from 'node:process';

const banned = [
  '@forgeax/engine-shader-compiler',
  '@forgeax/engine-render-wasm',
  '@forgeax/engine-naga',
];
const segments = ['dependencies', 'peerDependencies', 'devDependencies'];
const pkgPath = process.argv[2] ?? 'packages/shader/package.json';
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
const hits = [];

for (const seg of segments) {
  const obj = pkg[seg];
  if (typeof obj !== 'object' || obj === null) continue;
  for (const name of Object.keys(obj)) if (banned.includes(name)) hits.push({ seg, name });
}

if (hits.length > 0) {
  process.stderr.write(`AC-06 (b) FAIL: ${pkgPath} runtime deps contain banned packages:\n`);
  for (const h of hits) process.stderr.write(`  ${h.seg}.${h.name}\n`);
  process.stderr.write(
    `[hint] @forgeax/engine-shader is a runtime registry; build-core packages (shader-compiler including ./naga, render-wasm) must stay isolated from runtime shader. Move the dep to packages/shader-compiler or remove it.\n`,
  );
  process.exit(1);
}
process.stdout.write(`AC-06 (b) OK: ${pkgPath} runtime deps clean\n`);
