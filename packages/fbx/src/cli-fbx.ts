import { readFile, writeFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import {
  type AssetCliContext,
  emitAssetCliError,
  serializeMetaJson,
} from '@forgeax/engine-pack/build';
import {
  createFbxMeta,
  type FbxMetaPreviousDocument,
  type FbxMetaSourceDocument,
  isFbxMetaDocument,
} from './meta.js';
import { initFbxWasm, parseFbx } from './wasm.js';

const HELP_BODY =
  'forgeax asset import — FBX sidecar importer (internal producer)\n\n' +
  'Usage:\n' +
  '  forgeax asset import <path.fbx> --root <project>\n' +
  '  forgeax asset import <path.fbx> --dry-run --root <project>\n\n' +
  'produces mesh, material, scene, texture, skin, skeleton, and animation\n' +
  'sub-asset entries in the sibling <source>.meta.json sidecar.\n';

const errMsg = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

async function readExistingMeta(
  sourcePath: string,
  ctx: AssetCliContext,
): Promise<
  | {
      readonly ok: true;
      readonly path: string;
      readonly value: FbxMetaPreviousDocument | undefined;
    }
  | { readonly ok: false; readonly exitCode: number }
> {
  const metaPath = `${sourcePath}.meta.json`;
  const fail = (
    code: string,
    expected: string,
    hint: string,
    extra?: Readonly<Record<string, unknown>>,
  ) => ({
    ok: false as const,
    exitCode: emitAssetCliError(ctx, {
      code,
      expected,
      hint,
      detail: { source: sourcePath, metaPath, ...extra },
    }),
  });
  let raw: string;
  try {
    raw = await readFile(metaPath, 'utf8');
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: true, path: metaPath, value: undefined };
    }
    return fail(
      'asset-meta-unreadable',
      'an absent or readable JSON sidecar',
      'repair the existing FBX sidecar before importing the source again',
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (cause) {
    return fail(
      'asset-meta-unreadable',
      'the existing sidecar to contain valid JSON',
      'repair the existing FBX sidecar before importing the source again',
      { reason: errMsg(cause) },
    );
  }
  if (!isFbxMetaDocument(parsed)) {
    return fail(
      'asset-meta-conflict',
      'the existing sidecar to describe an FBX source package',
      'resolve the sidecar conflict explicitly; the importer will not replace another producer identity',
    );
  }
  return { ok: true, path: metaPath, value: parsed };
}

export async function runCliFbx(rest: readonly string[], ctx: AssetCliContext): Promise<number> {
  const fail = (
    code: string,
    expected: string,
    hint: string,
    detail?: Readonly<Record<string, unknown>>,
  ) =>
    emitAssetCliError(ctx, { code, expected, hint, ...(detail === undefined ? {} : { detail }) });

  const [sub, ...subRest] = rest;
  if (sub === undefined || sub === '--help' || sub === '-h') {
    ctx.stdoutWrite(HELP_BODY);
    return 0;
  }
  if (sub !== 'import') {
    return fail(
      'unknown-subcommand',
      "subcommand 'import'",
      "run 'forgeax help asset import' for usage",
      { subcommand: sub },
    );
  }
  const dryRun = subRest.includes('--dry-run');
  const sourcePath = subRest.find((arg) => !arg.startsWith('-'));
  if (sourcePath === undefined) {
    return fail(
      'cli-parse-error',
      'forgeax asset import [--dry-run] <path.fbx> --root <project>',
      "pass a positional <fbx> argument; run 'forgeax help asset import' for usage",
    );
  }
  if (extname(sourcePath).toLowerCase() !== '.fbx') {
    return fail(
      'fbx-source-extension-unsupported',
      'a .fbx source path',
      'pass an FBX source to the FBX producer or use the matching built-in importer',
      { path: sourcePath },
    );
  }
  const existing = await readExistingMeta(sourcePath, ctx);
  if (!existing.ok) return existing.exitCode;
  if (dryRun) return 0;

  let sourceBytes: Uint8Array;
  try {
    sourceBytes = new Uint8Array(await readFile(sourcePath));
  } catch (cause) {
    return fail(
      'fbx-source-read-failed',
      'a readable FBX source file',
      'check the source path and file permissions, then retry the import',
      { path: sourcePath, reason: errMsg(cause) },
    );
  }

  let parsed: unknown;
  try {
    await initFbxWasm();
    parsed = JSON.parse(parseFbx(sourceBytes)) as unknown;
  } catch (cause) {
    return fail(
      'fbx-import-failed',
      'the FBX producer to parse the source and expose a supported topology',
      cause instanceof Error ? cause.message : 'inspect the FBX source and retry',
      { path: sourcePath },
    );
  }

  const parserErr =
    parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as { readonly error?: unknown }).error
      : undefined;
  if (parserErr !== undefined && typeof parserErr === 'object' && parserErr !== null) {
    const detail = parserErr as Record<string, unknown>;
    return fail(
      typeof detail.code === 'string' ? detail.code : 'fbx-import-failed',
      'the FBX producer to expose a supported topology',
      'repair or convert the FBX source, then retry the import',
      { path: sourcePath, parser: detail },
    );
  }

  const meta = createFbxMeta(parsed as FbxMetaSourceDocument, basename(sourcePath), existing.value);
  if (!meta.ok) return emitAssetCliError(ctx, meta.error);

  try {
    await writeFile(existing.path, serializeMetaJson(meta.value), 'utf8');
  } catch (cause) {
    return fail(
      'asset-meta-write-failed',
      'the FBX sidecar to be writable beside the source',
      'check the project asset directory permissions and retry',
      { path: existing.path, reason: errMsg(cause) },
    );
  }
  return 0;
}
