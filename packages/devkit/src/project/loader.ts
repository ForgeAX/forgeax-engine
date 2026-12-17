import { AssetGuid, type GuidResult } from '@forgeax/engine-pack/guid';
import { z } from 'zod';
import {
  GameProjectError,
  type GameProjectErrorArgs,
  type GameProjectErrorCode,
} from './errors.js';

export const GuidString = z
  .string()
  .refine(
    (value) => value === value.toLowerCase() && AssetGuid.parse(value).ok,
    'expected a canonical UUID string',
  );

export const AssetLibrarySpecifier = z
  .string()
  .regex(
    /^(?:@forgeax\/engine\/[a-z0-9][a-z0-9-]*|(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)$/,
    'expected @forgeax/engine/<package-directory> or a bare npm package name',
  );

export const PluginRealmSchema = z.enum(['host', 'engine', 'build', 'frontend']);
export const GameProjectRootsSchema = z
  .object({
    engine: GuidString.optional(),
    host: GuidString.optional(),
    frontend: GuidString.optional(),
    build: GuidString.optional(),
  })
  .strict();

export const GameProjectSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    schemaVersion: z.literal('3.0.0'),
    roots: GameProjectRootsSchema,
    assetRoots: z
      .array(
        z
          .string()
          .min(1)
          .refine(
            (path) =>
              !path.includes('\\') &&
              !path.includes(':') &&
              !path.includes('\0') &&
              path.split('/').every((part) => part !== '' && part !== '.' && part !== '..'),
            'expected a project-relative asset directory with forward slashes',
          ),
      )
      .default(['assets']),
    assetLibraries: z
      .array(AssetLibrarySpecifier)
      .refine((items) => new Set(items).size === items.length, 'expected unique asset libraries')
      .default([]),
  })
  .strict();

export type GameProject = z.infer<typeof GameProjectSchema>;
export type GameProjectRoots = z.infer<typeof GameProjectRootsSchema>;

/** The forge.json manifest filename, relative to a game root directory. */
export const FORGE_JSON = 'forge.json' as const;

function err<C extends GameProjectErrorCode>(
  code: C,
  expected: string,
  hint: string,
  detail: GameProjectErrorArgs<C>['detail'],
) {
  return { ok: false as const, error: new GameProjectError({ code, expected, hint, detail }) };
}

function ok<T>(value: T) {
  return { ok: true as const, value };
}

function missingManifest() {
  return err(
    'forge-missing',
    'forge.json file to exist at the game root',
    'verify the game directory contains forge.json; if this is a new game, scaffold via the Studio UI or create a schema 3.0 forge.json with id, name, schemaVersion=3.0.0, and roots',
    { path: FORGE_JSON },
  );
}

/** Validate the contents of forge.json without reading the filesystem. */
export function validateGameProject(raw: string): GuidResult<GameProject, GameProjectError> {
  // ── 1. Parse JSON ─────────────────────────────────────────────────────────
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e: unknown) {
    return err(
      'forge-parse-failed',
      'forge.json to be valid JSON',
      'check forge.json for JSON syntax errors (trailing commas, unquoted keys, etc.)',
      {
        path: FORGE_JSON,
        rawMessage: e instanceof Error ? e.message : String(e),
      },
    );
  }

  // ── 2. Schema validate (.strict() rejects unknown fields) ─────────────────
  const schemaResult = GameProjectSchema.safeParse(parsed);
  if (!schemaResult.success) {
    const zodErrors = schemaResult.error.issues;

    // 2a: unknown fields (scenes[] etc.) — detect by looking for unrecognized_keys
    const unknownFieldIssues = zodErrors.filter((i) => i.code === 'unrecognized_keys');
    if (unknownFieldIssues.length > 0) {
      const fieldNames = unknownFieldIssues.flatMap((i) => (i as { keys?: string[] }).keys ?? []);
      return err(
        'forge-unknown-field',
        'forge.json to not contain unknown fields (e.g. scenes[])',
        'remove unknown fields from forge.json; refer to GameProjectSchema in @forgeax/engine-devkit/project for the authoritative field list',
        { path: FORGE_JSON, fieldNames },
      );
    }

    const guidIssue = zodErrors.find(
      (issue) => issue.path[0] === 'roots' && issue.path.length === 2,
    );
    if (guidIssue) {
      const field = String(guidIssue.path[1]);
      const roots = (parsed as { roots?: Record<string, unknown> }).roots;
      return err(
        'forge-guid-malformed',
        'a canonical root plugin asset UUID',
        'repair the named root asset reference',
        { field: `roots.${field}`, rawInput: String(roots?.[field] ?? '') },
      );
    }

    return err(
      'forge-schema-invalid',
      'forge.json to satisfy GameProjectSchema',
      'check forge.json against GameProjectSchema (z.infer for types); required fields: id, name, schemaVersion=3.0.0, and roots',
      { path: FORGE_JSON, zodErrors },
    );
  }

  // ── 3. Success ────────────────────────────────────────────────────────────
  return ok(schemaResult.data);
}

/** Read and validate forge.json through the host reader. */
export async function loadGameProject(
  read: (path: string) => Promise<string>,
): Promise<GuidResult<GameProject, GameProjectError>> {
  let raw: string;
  try {
    raw = await read(FORGE_JSON);
  } catch {
    return missingManifest();
  }

  return validateGameProject(raw);
}

/** Synchronous counterpart for hosts that supply a synchronous reader. */
export function loadGameProjectSync(
  read: (path: string) => string,
): GuidResult<GameProject, GameProjectError> {
  let raw: string;
  try {
    raw = read(FORGE_JSON);
  } catch {
    return missingManifest();
  }

  return validateGameProject(raw);
}
