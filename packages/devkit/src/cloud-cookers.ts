import { createHash } from 'node:crypto';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import { createCloudCookers } from '@forgeax/engine-render/authoring';
import { compileShader, getShaderCompilerFingerprint } from '@forgeax/engine-shader-compiler';
import { loadCloudRendererModules } from '@forgeax/engine-vite-plugin-shader';

async function collectWgslFiles(dir: string, out: string[]): Promise<void> {
  let entries: readonly import('node:fs').Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.forgeax') {
      continue;
    }
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      await collectWgslFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.wgsl')) {
      out.push(full);
    }
  }
}

async function computeCloudWgslSourceIdentity(
  roots: readonly string[],
  readText: (path: string) => Promise<string>,
): Promise<string> {
  const hash = createHash('sha256').update('cloud-wgsl-sources:v1\0');
  const seenRoots = new Set<string>();
  const resolvedRoots: string[] = [];
  for (const root of roots) {
    const canonical = await realpath(root).catch(() => resolve(root));
    if (seenRoots.has(canonical)) continue;
    seenRoots.add(canonical);
    resolvedRoots.push(canonical);
  }
  resolvedRoots.sort();
  for (const root of resolvedRoots) {
    const files: string[] = [];
    await collectWgslFiles(root, files);
    files.sort();
    for (const file of files) {
      const rel = relative(root, file).replaceAll('\\', '/');
      const content = await readText(file);
      hash.update(rel).update('\0').update(content).update('\0');
    }
  }
  return `sha256:${hash.digest('hex')}`;
}

/** Build-host defaults; runtime only receives the existing cooked cloud artifacts. */
export function createDefaultCloudCookers(
  readText: (path: string) => Promise<string> = (path) => readFile(path, 'utf8'),
  roots?: readonly string[],
): ReturnType<typeof createCloudCookers> {
  return createCloudCookers({
    loadRendererModules: () => loadCloudRendererModules(readText),
    ...(roots === undefined
      ? {}
      : { sourceIdentity: () => computeCloudWgslSourceIdentity(roots, readText) }),
    async loadSource(packSourcePath, siblingWgsl) {
      const root = dirname(await realpath(packSourcePath));
      const path = await realpath(resolve(root, siblingWgsl));
      if (dirname(path) !== root) throw new Error('Cloud WGSL must stay beside its Pack source.');
      return { path, source: await readText(path) };
    },
    async compilerIdentity() {
      return (await getShaderCompilerFingerprint()).unwrap();
    },
    compile: (source, id, imports) =>
      compileShader(source, { id, ...(imports === undefined ? {} : { imports }) }),
  });
}
