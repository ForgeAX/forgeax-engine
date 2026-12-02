import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  type AssetCliContext,
  emitAssetCliError,
  serializeMetaJson,
} from '@forgeax/engine-pack/build';
import { SCANNER_BLACKLIST } from '@forgeax/engine-pack/scanner';
import { GLTF_ERROR_HINTS } from './errors.js';
import { dracoDecoder, meshoptDecoder } from './node-importer-entry.js';
import { parseGlb, parseGltf, toAssetPack } from './parse-gltf.js';

const HELP_BODY =
  'forgeax asset import — glTF / GLB sidecar importer (internal producer)\n\n' +
  'Usage:\n' +
  '  forgeax asset import <path.gltf|path.glb> --root <project>\n' +
  '  forgeax asset import <dir> --dry-run --root <project>\n\n' +
  'produces texture, mesh, material, and scene sub-asset entries in a sibling\n' +
  '<source>.meta.json sidecar.\n';

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const toArrayBuffer = (buf: Buffer) =>
  buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;

const isGltfExt = (p: string) => {
  const lower = p.toLowerCase();
  return lower.endsWith('.gltf') || lower.endsWith('.glb');
};

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

export async function runCliGltf(rest: string[], ctx: AssetCliContext): Promise<number> {
  const [sub, ...subRest] = rest;
  if (sub === undefined || sub === '--help' || sub === '-h') {
    ctx.stdoutWrite(HELP_BODY);
    return 0;
  }
  if (sub !== 'import') {
    return emitAssetCliError(ctx, {
      code: 'unknown-subcommand',
      expected: "subcommand 'import'",
      hint: "run 'forgeax help asset import' for usage",
      detail: { subcommand: sub },
    });
  }
  let target: string | undefined;
  let check = false;
  try {
    const parsed = parseArgs({
      args: subRest,
      allowPositionals: true,
      strict: true,
      options: { check: { type: 'boolean' } },
    });
    target = parsed.positionals[0];
    check = parsed.values.check === true;
  } catch (e) {
    return emitAssetCliError(ctx, {
      code: 'cli-parse-error',
      expected: 'forgeax asset import [--dry-run] <path> --root <project>',
      hint: "run 'forgeax help asset import' for usage",
      detail: { message: errMsg(e) },
    });
  }
  if (target === undefined) {
    return emitAssetCliError(ctx, {
      code: 'cli-parse-error',
      expected: check
        ? 'forgeax asset import <dir> --dry-run --root <project>'
        : 'forgeax asset import <path.gltf|path.glb> --root <project>',
      hint: 'pass a positional <gltf-or-glb> argument; with --check pass a directory',
    });
  }
  return check ? runCheck(target, ctx) : runWrite(target, ctx);
}

async function findGltfSources(dir: string, out: string[]): Promise<void> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = (await readdir(dir, { withFileTypes: true })) as import('node:fs').Dirent[];
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SCANNER_BLACKLIST.has(entry.name)) await findGltfSources(full, out);
    } else if (entry.isFile() && isGltfExt(entry.name)) {
      out.push(full);
    }
  }
}

async function runCheck(target: string, ctx: AssetCliContext): Promise<number> {
  const root = resolve(target);
  let st: import('node:fs').Stats;
  try {
    st = await stat(root);
  } catch (e) {
    return emitAssetCliError(ctx, {
      code: 'cli-parse-error',
      expected: 'forgeax asset import <dir> --dry-run --root <project>',
      hint: 'pass a directory that exists and is readable',
      detail: { path: target, message: errMsg(e) },
    });
  }
  const found: string[] = [];
  if (st.isDirectory()) await findGltfSources(root, found);
  else if (st.isFile() && isGltfExt(root)) found.push(root);
  found.sort();
  for (const sourcePath of found) {
    const metaPath = `${sourcePath}.meta.json`;
    if (!(await fileExists(metaPath))) {
      return emitAssetCliError(ctx, {
        code: 'gltf-meta-missing',
        expected: "sidecar <source>.meta.json (importer: 'gltf') present in same directory",
        hint: GLTF_ERROR_HINTS['gltf-meta-missing'],
        detail: { filePath: sourcePath, expectedMetaPath: metaPath },
      });
    }
  }
  return 0;
}

async function runWrite(target: string, ctx: AssetCliContext): Promise<number> {
  const sourcePath = resolve(target);
  if (!isGltfExt(sourcePath)) {
    return emitAssetCliError(ctx, {
      code: 'cli-parse-error',
      expected: '<path>.gltf or <path>.glb',
      hint: 'pass a .gltf / .glb source file; for batch dry-run use --check <dir>',
      detail: { path: target },
    });
  }
  const isGlb = sourcePath.toLowerCase().endsWith('.glb');
  let buf: Buffer;
  try {
    buf = await readFile(sourcePath);
  } catch (e) {
    return emitAssetCliError(ctx, {
      code: 'cli-parse-error',
      expected: `readable ${isGlb ? '.glb' : '.gltf'} at <path>`,
      hint: 'check the file exists and the process has read access',
      detail: { path: target, message: errMsg(e) },
    });
  }

  const parseOpts = { draco: dracoDecoder, meshopt: meshoptDecoder };
  let docResult: Awaited<ReturnType<typeof parseGlb>>;
  if (isGlb) {
    docResult = await parseGlb(toArrayBuffer(buf), sourcePath, parseOpts);
  } else {
    let json: unknown;
    try {
      json = JSON.parse(buf.toString('utf-8'));
    } catch (e) {
      return emitAssetCliError(ctx, {
        code: 'gltf-malformed-header',
        expected: 'valid JSON document at the .gltf root',
        hint: GLTF_ERROR_HINTS['gltf-malformed-header'],
        detail: { filePath: sourcePath, byteOffset: 0, parseError: errMsg(e) },
      });
    }
    const baseDir = dirname(sourcePath);
    docResult = await parseGltf(
      json,
      async (uri) => toArrayBuffer(await readFile(resolve(baseDir, uri))),
      sourcePath,
      parseOpts,
    );
  }
  if (!docResult.ok) return emitAssetCliError(ctx, docResult.error);

  const metaPath = `${sourcePath}.meta.json`;
  let existingMeta: unknown;
  if (await fileExists(metaPath)) {
    try {
      existingMeta = JSON.parse(await readFile(metaPath, 'utf-8'));
    } catch {
      existingMeta = undefined;
    }
  }
  const sourceRelative = sourcePath.slice(dirname(sourcePath).length + 1);
  const pack = toAssetPack(
    docResult.value,
    existingMeta as Parameters<typeof toAssetPack>[1],
    sourceRelative,
  );
  if (!pack.ok) return emitAssetCliError(ctx, pack.error);
  await writeFile(metaPath, serializeMetaJson(pack.value.meta), 'utf-8');
  return 0;
}
