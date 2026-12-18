// Verifies that every example under `packages/engine/examples/` typechecks strictly
// against the public `@forgeax/engine` facade surface and that consumer `SKILL.md`
// files contain no unverified hand-written TS/JS code blocks.
//
// Usage:
//   node scripts/forgeax/check-engine-examples.mjs

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SDK_OWNED_FACADES } from '../../packages/engine/scripts/public-facades.mjs';
import { CONSUMER_EXCLUDED_SKILLS } from './engine-package-lib.mjs';

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(resolve(defaultRoot, 'package.json'));
const ts = require('typescript');

const CODE_FENCE_RE = /^```(ts|tsx|js|mjs|typescript|javascript)\s*$/;
const VERIFIED_ANCHOR_RE =
  /^<!--\s*verified-example:\s*(packages\/engine\/examples\/[A-Za-z0-9._/-]+\.ts)(?:#([A-Za-z0-9_-]+))?\s*-->$/;

const SDK_FACADE_BY_SUBPATH = new Map(
  SDK_OWNED_FACADES.map((entry) => [entry.subpath, entry.source]),
);

function resolveFacadeSource(root, directory, subpath) {
  const fullSubpath = subpath === undefined ? directory : `${directory}/${subpath}`;
  const sdkSource = SDK_FACADE_BY_SUBPATH.get(fullSubpath);
  if (sdkSource !== undefined) {
    const candidate = resolve(root, 'packages/engine', sdkSource);
    if (existsSync(candidate)) return candidate;
  }
  const manifestPath = resolve(root, 'packages', directory, 'package.json');
  if (!existsSync(manifestPath)) return undefined;
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const entry = manifest.exports?.[subpath === undefined ? '.' : `./${subpath}`];
  const types = typeof entry === 'string' ? entry : entry?.types;
  if (typeof types !== 'string') return undefined;
  const candidate = resolve(
    root,
    'packages',
    directory,
    types.replace(/^\.\/dist\//, 'src/').replace(/\.d\.ts$/, '.ts'),
  );
  if (existsSync(candidate)) return candidate;
  const dtsCandidate = resolve(root, 'packages', directory, types);
  return existsSync(dtsCandidate) ? dtsCandidate : undefined;
}

export function listExampleFiles(root = defaultRoot) {
  const dir = resolve(root, 'packages/engine/examples');
  if (!existsSync(dir)) return [];
  const results = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = resolve(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts'))
        results.push(full);
    }
  };
  walk(dir);
  return results.sort();
}

export function extractExampleRegion(source, region) {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  if (region === undefined) return source.replace(/\r\n/g, '\n').trimEnd();
  const startMarker = `// #region ${region}`;
  const endMarker = `// #endregion ${region}`;
  const startIndex = lines.findIndex((line) => line.trim() === startMarker);
  if (startIndex < 0) return undefined;
  const endIndex = lines.findIndex(
    (line, index) => index > startIndex && line.trim() === endMarker,
  );
  if (endIndex < 0) return undefined;
  return lines
    .slice(startIndex + 1, endIndex)
    .join('\n')
    .trimEnd();
}

/**
 * Typecheck all `.ts` files under `packages/engine/examples/` using strict consumer rules:
 * example files may import only `@forgeax/engine` or `@forgeax/engine/<subpath>` (plus
 * standard library / ambient types), never internal `@forgeax/engine-*` package names.
 */
export function typecheckEngineExamples(root = defaultRoot) {
  const files = listExampleFiles(root);
  if (files.length === 0) return ['packages/engine/examples: no .ts example files found'];

  const examplesDir = resolve(root, 'packages/engine/examples');
  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ['lib.es2022.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
    strict: true,
    noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true,
    verbatimModuleSyntax: true,
    noUnusedLocals: true,
    noUnusedParameters: true,
    noFallthroughCasesInSwitch: true,
    noImplicitReturns: true,
    skipLibCheck: true,
    noEmit: true,
    types: ['node', '@webgpu/types'],
    typeRoots: [resolve(root, 'node_modules/@types'), resolve(root, 'node_modules')],
  };

  const host = ts.createCompilerHost(options);
  const originalResolve = host.resolveModuleNameLiterals?.bind(host);
  const facadeCache = new Map();
  const resolveEngineSpecifier = (specifier, fromExample) => {
    if (specifier === '@forgeax/engine') {
      const file = resolveFacadeSource(root, 'runtime', undefined);
      return file === undefined
        ? undefined
        : { resolvedFileName: file, extension: ts.Extension.Ts };
    }
    const publicMatch = /^@forgeax\/engine\/([a-z0-9-]+)(?:\/(.+))?$/.exec(specifier);
    if (publicMatch !== null) {
      const key = `${publicMatch[1]}/${publicMatch[2] ?? ''}`;
      if (!facadeCache.has(key))
        facadeCache.set(key, resolveFacadeSource(root, publicMatch[1], publicMatch[2]));
      const file = facadeCache.get(key);
      if (file === undefined) return undefined;
      return {
        resolvedFileName: file,
        extension: file.endsWith('.d.ts') ? ts.Extension.Dts : ts.Extension.Ts,
      };
    }
    if (!fromExample) {
      const internalMatch = /^@forgeax\/engine-([a-z0-9-]+)(?:\/(.+))?$/.exec(specifier);
      if (internalMatch !== null) {
        const key = `${internalMatch[1]}/${internalMatch[2] ?? ''}`;
        if (!facadeCache.has(key))
          facadeCache.set(key, resolveFacadeSource(root, internalMatch[1], internalMatch[2]));
        const file = facadeCache.get(key);
        if (file === undefined) return undefined;
        return {
          resolvedFileName: file,
          extension: file.endsWith('.d.ts') ? ts.Extension.Dts : ts.Extension.Ts,
        };
      }
    }
    return null;
  };

  host.resolveModuleNameLiterals = (literals, containing, redirected, opts, sourceFile, reused) =>
    literals.map((literal, _index) => {
      const text = literal.text;
      const fromExample = resolve(containing).startsWith(`${examplesDir}/`);
      if (fromExample && text.startsWith('@forgeax/engine-')) {
        return { resolvedModule: undefined };
      }
      const engineResolved = resolveEngineSpecifier(text, fromExample);
      if (engineResolved !== null) return { resolvedModule: engineResolved };
      if (originalResolve)
        return originalResolve([literal], containing, redirected, opts, sourceFile, reused)[0];
      return ts.resolveModuleName(text, containing, opts, host);
    });

  const program = ts.createProgram({ rootNames: files, options, host });
  const diagnostics = [];
  for (const file of files) {
    const sf = program.getSourceFile(file);
    if (!sf) {
      diagnostics.push(`${relative(root, file)}: failed to load into TypeScript program`);
      continue;
    }
    const fileDiagnostics = [
      ...program.getSyntacticDiagnostics(sf),
      ...program.getSemanticDiagnostics(sf),
    ];
    for (const d of fileDiagnostics) {
      const loc =
        d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start) : undefined;
      const where = loc
        ? `${relative(root, d.file.fileName)}:${loc.line + 1}:${loc.character + 1}`
        : relative(root, file);
      const message = ts.flattenDiagnosticMessageText(d.messageText, '\n');
      diagnostics.push(`${where}: TS${d.code} ${message}`);
    }
  }
  return diagnostics;
}

/**
 * Ensures consumer `SKILL.md` files contain no unverified hand-written TS/JS code blocks.
 * Any fenced `ts`/`tsx`/`js`/`mjs` block must be preceded by a `<!-- verified-example: ... -->`
 * comment and match the referenced compiled source file (or region) verbatim.
 */
export function checkConsumerSkillCodeBlocks(root = defaultRoot) {
  const skillsRoot = resolve(root, 'skills');
  const failures = [];
  const entries = readdirSync(skillsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !CONSUMER_EXCLUDED_SKILLS.has(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const skillPath = resolve(skillsRoot, entry.name, 'SKILL.md');
    if (!existsSync(skillPath)) continue;
    const relSkill = relative(root, skillPath);
    const lines = readFileSync(skillPath, 'utf8').replace(/\r\n/g, '\n').split('\n');
    let i = 0;
    while (i < lines.length) {
      if (!CODE_FENCE_RE.test(lines[i])) {
        i += 1;
        continue;
      }
      const startLine = i + 1;
      let end = i + 1;
      while (end < lines.length && !lines[end].startsWith('```')) end += 1;
      const body = lines
        .slice(i + 1, end)
        .join('\n')
        .trimEnd();

      // Look at the nearest non-empty line immediately before the code fence.
      let prev = i - 1;
      while (prev >= 0 && lines[prev].trim() === '') prev -= 1;
      const anchorMatch = prev >= 0 ? VERIFIED_ANCHOR_RE.exec(lines[prev].trim()) : null;
      if (anchorMatch === null) {
        failures.push(
          `${relSkill}:${startLine}: unverified TS/JS code block (move example to packages/engine/examples/ and link it, or add <!-- verified-example: packages/engine/examples/<file>.ts -->)`,
        );
      } else {
        const [, exampleRel, region] = anchorMatch;
        const exampleAbs = resolve(root, exampleRel);
        if (!existsSync(exampleAbs)) {
          failures.push(`${relSkill}:${startLine}: verified-example target missing: ${exampleRel}`);
        } else {
          const expected = extractExampleRegion(readFileSync(exampleAbs, 'utf8'), region);
          if (expected === undefined) {
            failures.push(
              `${relSkill}:${startLine}: region "${region}" not found in ${exampleRel}`,
            );
          } else if (body !== expected) {
            failures.push(
              `${relSkill}:${startLine}: inline snippet drifted from ${exampleRel}${region ? `#${region}` : ''}`,
            );
          }
        }
      }
      i = end + 1;
    }
  }
  return failures;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const exampleErrors = typecheckEngineExamples();
  const skillErrors = checkConsumerSkillCodeBlocks();
  const all = [...exampleErrors, ...skillErrors];
  if (all.length > 0) {
    console.error(all.join('\n'));
    process.exitCode = 1;
  } else {
    console.log(
      `engine-examples-ok: ${listExampleFiles().length} compiled examples, 0 unverified consumer skill code blocks`,
    );
  }
}
