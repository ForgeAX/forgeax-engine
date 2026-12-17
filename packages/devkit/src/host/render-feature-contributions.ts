import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, extname, relative, resolve, sep } from 'node:path';
import { sha256 } from '@forgeax/engine-types';
import ts from 'typescript';
import { isFilesystemPathWithin } from '../filesystem-path.js';
import type { DevKitAppOptions } from '../plugin-build.js';

type Declaration = NonNullable<DevKitAppOptions['renderFeatures']>[number];

function requireJsonProperty(value: object, key: string, descriptor: PropertyDescriptor): void {
  if (!descriptor.enumerable || (Array.isArray(value) && !/^(0|[1-9][0-9]*)$/.test(key)))
    throw new TypeError('Render feature config cannot contain properties omitted by JSON');
  if (!('value' in descriptor))
    throw new TypeError('Render feature config cannot contain accessors');
}

function assertDenseArray(value: unknown): void {
  if (!Array.isArray(value)) return;
  for (let i = 0; i < value.length; i++)
    if (!Object.hasOwn(value, i))
      throw new TypeError('Render feature config cannot contain sparse arrays');
}

function requireDataConfig(value: unknown, ancestors = new Set<object>()): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (typeof value !== 'object' || ancestors.has(value))
    throw new TypeError('Render feature config must contain finite JSON data without cycles');
  const proto = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && proto !== Object.prototype && proto !== null)
    throw new TypeError('Render feature config requires plain data objects');
  if (Object.getOwnPropertySymbols(value).length !== 0)
    throw new TypeError('Render feature config cannot contain symbol keys');
  ancestors.add(value);
  try {
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
      if (Array.isArray(value) && key === 'length') continue;
      requireJsonProperty(value, key, descriptor);
      requireDataConfig(descriptor.value, ancestors);
    }
    assertDenseArray(value);
  } finally {
    ancestors.delete(value);
  }
}

function validFeatureModule(mod: unknown): boolean {
  return (
    typeof mod === 'string' &&
    mod.startsWith('./') &&
    !/[\\?#]/.test(mod) &&
    /\.(?:ts|mts|js|mjs)$/.test(mod)
  );
}

const FEATURE_KEYS = new Set(['id', 'module', 'export', 'config']);

export function validateRenderFeatureContributions(value: unknown): void {
  if (value === undefined) return;
  if (!Array.isArray(value))
    throw new TypeError('devkitAppOptions.renderFeatures must be an array');
  const ids = new Set<string>();
  for (const row of value) {
    if (
      !row ||
      typeof row !== 'object' ||
      Array.isArray(row) ||
      Object.keys(row).some((k) => !FEATURE_KEYS.has(k)) ||
      typeof row.id !== 'string' ||
      !row.id ||
      ids.has(row.id) ||
      !validFeatureModule(row.module) ||
      typeof row.export !== 'string' ||
      !/^[A-Za-z_$][\w$]*$/.test(row.export) ||
      (row.config !== undefined &&
        (!row.config || typeof row.config !== 'object' || Array.isArray(row.config)))
    )
      throw new TypeError(
        'Each render feature requires a unique id, project-relative module, named factory export and data config',
      );
    ids.add(row.id);
    if (row.config !== undefined) requireDataConfig(row.config);
  }
}

function projectFile(root: string, candidate: string): string {
  const file = realpathSync(candidate);
  if (!isFilesystemPathWithin(root, file))
    throw new TypeError('Project render feature modules must remain inside the project');
  return file;
}

function importedFile(root: string, parent: string, specifier: string): string {
  const raw = resolve(dirname(parent), specifier.split('?')[0] ?? '');
  const candidates = [raw];
  if (/\.[cm]?js$/.test(raw))
    candidates.push(raw.replace(/\.[cm]?js$/, '.ts'), raw.replace(/\.[cm]?js$/, '.mts'));
  if (!extname(raw))
    candidates.push(
      ...['.ts', '.mts', '.js', '.mjs', '/index.ts', '/index.js'].map((s) => raw + s),
    );
  const found = candidates.find(existsSync);
  if (!found) throw new TypeError(`Project render feature input is missing: ${specifier}`);
  return projectFile(root, found);
}

export function renderFeatureSourceInputs(
  root: string,
  declarations: readonly Declaration[] = [],
): readonly (readonly [string, string])[] {
  const canonicalRoot = realpathSync(root);
  const seen = new Map<string, string>();
  const visit = (file: string): void => {
    if (seen.has(file)) return;
    const bytes = readFileSync(file);
    seen.set(file, `sha256:${sha256(bytes)}`);
    if (!/\.[cm]?[jt]sx?$/.test(file)) return;
    const source = ts.createSourceFile(file, bytes.toString('utf8'), ts.ScriptTarget.Latest, true);
    const add = (spec: string): void => {
      if (spec.startsWith('.')) visit(importedFile(canonicalRoot, file, spec));
    };
    const walk = (node: ts.Node): void => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      )
        add(node.moduleSpecifier.text);
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const arg = node.arguments[0];
        if (!arg || !ts.isStringLiteral(arg))
          throw new TypeError('Render feature factory imports must declare their source module');
        add(arg.text);
      }
      ts.forEachChild(node, walk);
    };
    walk(source);
  };
  for (const decl of declarations)
    visit(projectFile(canonicalRoot, resolve(canonicalRoot, decl.module)));
  return [...seen.entries()]
    .map(([file, digest]) => [relative(canonicalRoot, file).split(sep).join('/'), digest] as const)
    .sort(([a], [b]) => a.localeCompare(b));
}

export function gameRenderFeaturesSource(
  root: string,
  generated: string,
  declarations: readonly Declaration[] = [],
): string {
  validateRenderFeatureContributions(declarations);
  const canonicalRoot = realpathSync(root);
  const imports = declarations.map((row, index) => {
    const rel = relative(generated, projectFile(canonicalRoot, resolve(root, row.module)))
      .split(sep)
      .join('/');
    return `import * as feature${index} from ${JSON.stringify(rel.startsWith('.') ? rel : `./${rel}`)};`;
  });
  return `${imports.join('\n')}
import type { RenderFeature } from '@forgeax/engine/render';
import type { Plugin } from '@forgeax/engine/plugin';
import type { createVfxRuntimeHost } from '@forgeax/engine/vfx/render';
type VfxProviders = NonNullable<NonNullable<Parameters<typeof createVfxRuntimeHost>[0]>['providers']>;
type VfxProvidersForWorld = NonNullable<NonNullable<Parameters<typeof createVfxRuntimeHost>[0]>['providersForWorld']>;
interface Contribution { readonly features: readonly RenderFeature[]; readonly plugin?: Plugin.Object; readonly vfxProviders?: VfxProviders; readonly vfxProvidersForWorld?: VfxProvidersForWorld }
export function createGameRenderFeatures() {
  const contributions: Contribution[] = [];
  ${declarations
    .map(
      (row, index) => `{
    const factory = feature${index}[${JSON.stringify(row.export)}];
    if (typeof factory !== 'function') throw new TypeError(${JSON.stringify(`Render feature factory export is missing: ${row.id}`)});
    const contribution = factory(${JSON.stringify(row.config ?? {})}) as Contribution;
    if (!Array.isArray(contribution?.features) || contribution.features.length === 0 || contribution.features.some(f => !f))
      throw new TypeError(${JSON.stringify(`Render feature contribution requires its feature list: ${row.id}`)});
    contributions.push(contribution);
  }`,
    )
    .join('\n')}
  return { features: contributions.flatMap(r => r.features), plugins: contributions.flatMap(r => r.plugin ? [r.plugin] : []), vfxProviders: contributions.flatMap(r => r.vfxProviders ?? []), vfxProvidersForWorld: (w: Parameters<VfxProvidersForWorld>[0]) => contributions.flatMap(r => r.vfxProvidersForWorld?.(w) ?? []) };
}
`;
}
