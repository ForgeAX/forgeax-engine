import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const packageRoot = resolve(import.meta.dirname, '../..');

/** Source files each declaration project of this package compiles, after `extends`. */
function projectSources(): ReadonlyMap<string, readonly string[]> {
  const projects = new Map<string, readonly string[]>();
  for (const name of readdirSync(packageRoot).filter((file) =>
    /^tsconfig(\.\w+)?\.json$/.test(file),
  )) {
    const path = resolve(packageRoot, name);
    const config = ts.readConfigFile(path, ts.sys.readFile);
    if (config.error)
      throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
    const parsed = ts.parseJsonConfigFileContent(
      config.config,
      ts.sys,
      packageRoot,
      undefined,
      path,
    );
    projects.set(
      name,
      parsed.fileNames.map((file) => resolve(file)),
    );
  }
  return projects;
}

describe('water entry declarations', () => {
  // `tsc -b` succeeds on a project whose inherited `exclude` removes its own entry and emits
  // nothing, so a missing entry declaration surfaces only in a consumer typecheck.
  it('compiles every typed export in exactly one declaration project', () => {
    const manifest = JSON.parse(readFileSync(resolve(packageRoot, 'package.json'), 'utf8')) as {
      exports: Record<string, { types?: string }>;
    };
    const projects = projectSources();
    const owners = Object.entries(manifest.exports)
      .filter(([, entry]) => entry.types !== undefined)
      .map(([subpath, entry]) => {
        const source = resolve(
          packageRoot,
          (entry.types as string).replace('./dist/', 'src/').replace(/\.d\.ts$/, '.ts'),
        );
        const names = [...projects]
          .filter(([, files]) => files.includes(source))
          .map(([name]) => name);
        return [subpath, names] as const;
      });
    expect(owners.length).toBeGreaterThan(0);
    for (const [subpath, names] of owners)
      expect({ subpath, names }).toEqual({ subpath, names: [expect.any(String)] });
  });
});
