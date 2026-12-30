#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const GIT_LIST_MAX_BUFFER = 64 * 1024 * 1024;
const TIER_RANK = { green: 0, yellow: 1, red: 2 };

export const GREEN_LICENSES = new Set([
  '0BSD',
  'Apache-2.0',
  'BlueOak-1.0.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'BSL-1.0',
  'CC0-1.0',
  'ISC',
  'MIT',
  'MIT-0',
  'NCSA',
  'Python-2.0',
  'Unicode-3.0',
  'Unicode-DFS-2016',
  'Unlicense',
  'WTFPL',
  'Zlib',
]);

export const GREEN_WITH_EXCEPTIONS = new Set(['Apache-2.0 WITH LLVM-exception']);

export const YELLOW_LICENSES = new Set([
  'Artistic-2.0',
  'CC-BY-3.0',
  'CC-BY-4.0',
  'CDDL-1.0',
  'CDDL-1.1',
  'EPL-1.0',
  'EPL-2.0',
  'LGPL-2.0',
  'LGPL-2.0-only',
  'LGPL-2.0-or-later',
  'LGPL-2.1',
  'LGPL-2.1-only',
  'LGPL-2.1-or-later',
  'LGPL-3.0',
  'LGPL-3.0-only',
  'LGPL-3.0-or-later',
  'MPL-2.0',
  'OFL-1.1',
  'OpenSSL',
]);

const RED_PREFIX_PATTERN =
  /^(?:A?GPL(?:-[0-9.]+)?(?:-(?:only|or-later))?\+?|SSPL(?:-[0-9.]+)?|BUSL(?:-[0-9.]+)?|CC-BY-(?:SA|NC)(?:-[0-9.]+)?|UNLICENSED|PROPRIETARY)$/i;

export const DEFAULT_LICENSE_POLICY = {
  npm: [
    {
      id: 'npm-lightningcss-mpl2',
      matches: (name) => name === 'lightningcss' || name.startsWith('lightningcss-'),
      license: 'MPL-2.0',
      allowedScopes: new Set(['shipped-runtime', 'shipped-optional', 'app-tool-runtime', 'dev']),
      rationale:
        'Unmodified transitive dependency of vite in @forgeax/engine-devkit (Node CLI/dev server); MPL-2.0 file-level weak copyleft is compatible with Apache-2.0 Larger Work (MPL-2.0 Section 3.3).',
    },
    {
      id: 'npm-noto-sans-sc-ofl',
      matches: (name) => name === '@fontsource-variable/noto-sans-sc',
      license: 'OFL-1.1',
      allowedScopes: new Set(['shipped-runtime', 'app-tool-runtime', 'dev']),
      rationale:
        'Bundled CJK UI font asset in @forgeax/engine-devkit; emitNativeUiFonts preserves ui-fonts/LICENSE alongside unmodified font files per SIL OFL-1.1.',
    },
    {
      id: 'npm-axe-core-mpl2',
      matches: (name) => name === 'axe-core',
      license: 'MPL-2.0',
      allowedScopes: new Set(['dev']),
      rationale:
        'Dev-only Storybook accessibility addon dependency in tools/view/packages/view-components; never shipped in engine artifacts.',
    },
    {
      id: 'npm-caniuse-lite-ccby4',
      matches: (name) => name === 'caniuse-lite',
      license: 'CC-BY-4.0',
      allowedScopes: new Set(['dev']),
      rationale:
        'Dev-only browserslist database pulled via jscodeshift/@babel/core; never shipped in engine artifacts.',
    },
  ],
  cargo: [
    {
      id: 'cargo-blitz-stylo-mpl2',
      names: new Set([
        'app_units',
        'cssparser',
        'cssparser-macros',
        'dtoa-short',
        'selectors',
        'stylo',
        'stylo_atoms',
        'stylo_derive',
        'stylo_dom',
        'stylo_static_prefs',
        'stylo_traits',
        'to_shmem',
        'to_shmem_derive',
        'uluru',
      ]),
      license: 'MPL-2.0',
      allowedScopes: new Set(['shipped-rust', 'dev-tool-rust']),
      rationale:
        'Servo/Stylo CSS engine crates pulled via third_party/blitz (ui-blitz, native-runtime, render-wasm/wechat); MPL-2.0 file-level weak copyleft is compatible with Apache-2.0 Larger Work (MPL-2.0 Section 3.3) provided third_party/blitz/vendor/stylo remains publicly available under MPL-2.0.',
    },
    {
      id: 'cargo-tauri-option-ext-mpl2',
      names: new Set(['option-ext']),
      license: 'MPL-2.0',
      allowedScopes: new Set(['dev-tool-rust']),
      rationale:
        'Dev/lab-only dependency of Tauri in tools/mobile-lab/webview-shell/src-tauri; never shipped in engine artifacts.',
    },
  ],
};

function normalizeLicenseId(rawId) {
  const trimmed = rawId.trim();
  if (trimmed.endsWith('+')) {
    const base = trimmed.slice(0, -1);
    if (GREEN_LICENSES.has(base)) return base;
    if (/^LGPL-/i.test(base)) return `${base}-or-later`;
  }
  return trimmed;
}

export function classifyLicenseAtom(licenseId, exceptionId = null) {
  const normalized = normalizeLicenseId(licenseId);
  if (exceptionId) {
    const combined = `${normalized} WITH ${exceptionId.trim()}`;
    if (GREEN_WITH_EXCEPTIONS.has(combined)) {
      return { tier: 'green', elected: combined, reason: 'permissive-with-exception' };
    }
    const baseResult = classifyLicenseAtom(normalized, null);
    if (baseResult.tier === 'red') return baseResult;
    return { tier: 'yellow', elected: combined, reason: 'unreviewed-exception' };
  }
  if (GREEN_LICENSES.has(normalized)) {
    return { tier: 'green', elected: normalized, reason: 'permissive' };
  }
  if (YELLOW_LICENSES.has(normalized)) {
    return { tier: 'yellow', elected: normalized, reason: 'weak-copyleft-or-attribution' };
  }
  if (RED_PREFIX_PATTERN.test(normalized)) {
    return { tier: 'red', elected: normalized, reason: 'incompatible-license' };
  }
  return { tier: 'red', elected: normalized, reason: 'unknown-license' };
}

function tokenizeSpdx(expression) {
  const tokens = [];
  let index = 0;
  while (index < expression.length) {
    const ch = expression[index];
    if (/\s/.test(ch)) {
      index += 1;
      continue;
    }
    if (ch === '(' || ch === ')' || ch === '/') {
      tokens.push({ type: ch === '/' ? 'OR' : ch, value: ch });
      index += 1;
      continue;
    }
    const start = index;
    while (index < expression.length && !/[\s()/]/.test(expression[index])) index += 1;
    const word = expression.slice(start, index);
    if (word === 'OR' || word === 'AND' || word === 'WITH') {
      tokens.push({ type: word, value: word });
    } else {
      tokens.push({ type: 'ID', value: word });
    }
  }
  return tokens;
}

function combineOr(left, right) {
  if (TIER_RANK[left.tier] <= TIER_RANK[right.tier]) return left;
  return right;
}

function combineAnd(left, right) {
  const tier = TIER_RANK[left.tier] >= TIER_RANK[right.tier] ? left.tier : right.tier;
  const reason = TIER_RANK[left.tier] >= TIER_RANK[right.tier] ? left.reason : right.reason;
  const elected =
    left.elected === right.elected ? left.elected : `${left.elected} AND ${right.elected}`;
  return { tier, elected, reason };
}

function createSpdxParser(tokens) {
  let cursor = 0;
  const peek = () => tokens[cursor];
  const consume = () => {
    const tok = tokens[cursor];
    cursor += 1;
    return tok;
  };

  function parseOr() {
    let result = parseAnd();
    while (peek()?.type === 'OR') {
      consume();
      result = combineOr(result, parseAnd());
    }
    return result;
  }

  function parseAnd() {
    let result = parsePrimary();
    while (peek()?.type === 'AND') {
      consume();
      result = combineAnd(result, parsePrimary());
    }
    return result;
  }

  function parsePrimary() {
    const tok = peek();
    if (!tok) throw new Error('unexpected end of SPDX expression');
    if (tok.type === '(') {
      consume();
      const inner = parseOr();
      if (peek()?.type !== ')') throw new Error('unclosed parenthesis in SPDX expression');
      consume();
      return inner;
    }
    if (tok.type !== 'ID') throw new Error(`unexpected token ${tok.value}`);
    consume();
    if (peek()?.type === 'WITH') {
      consume();
      const exc = peek();
      if (!exc || exc.type !== 'ID') throw new Error('missing exception after WITH');
      consume();
      return classifyLicenseAtom(tok.value, exc.value);
    }
    return classifyLicenseAtom(tok.value, null);
  }

  return {
    parse() {
      const result = parseOr();
      if (cursor !== tokens.length) {
        throw new Error(`unexpected trailing token ${tokens[cursor].value}`);
      }
      return result;
    },
  };
}

export function classifySpdxExpression(rawExpression) {
  if (typeof rawExpression !== 'string' || rawExpression.trim().length === 0) {
    return { tier: 'red', elected: 'UNKNOWN', reason: 'missing-license' };
  }
  const trimmed = rawExpression.trim();
  if (/^SEE\s+LICENSE\s+IN\s+/i.test(trimmed) || /^LicenseRef-/i.test(trimmed)) {
    return { tier: 'red', elected: trimmed, reason: 'unverified-custom-license' };
  }
  const tokens = tokenizeSpdx(trimmed);
  if (tokens.length === 0) {
    return { tier: 'red', elected: 'UNKNOWN', reason: 'missing-license' };
  }
  try {
    return createSpdxParser(tokens).parse();
  } catch {
    return { tier: 'red', elected: trimmed, reason: 'invalid-spdx-expression' };
  }
}

function unquoteYamlScalar(raw) {
  const value = raw.trim();
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replaceAll("''", "'");
  }
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    return value.slice(1, -1);
  }
  return value;
}

function parseYamlKeyValue(trimmedLine) {
  if (trimmedLine.startsWith("'")) {
    const closeIdx = trimmedLine.indexOf("':", 1);
    if (closeIdx === -1) return null;
    const key = trimmedLine.slice(1, closeIdx).replaceAll("''", "'");
    return { key, rest: trimmedLine.slice(closeIdx + 2).trim() };
  }
  const colonIdx = trimmedLine.indexOf(':');
  if (colonIdx === -1) return null;
  const key = unquoteYamlScalar(trimmedLine.slice(0, colonIdx));
  return { key, rest: trimmedLine.slice(colonIdx + 1).trim() };
}

function parseInlineStringArray(raw) {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  return inner.split(',').map((part) => unquoteYamlScalar(part));
}

function handleImportersLine(state, indent, trimmed) {
  const kv = parseYamlKeyValue(trimmed);
  if (!kv) return;
  if (indent === 2) {
    state.importer = kv.key;
    state.depGroup = '';
    state.depName = '';
    if (!state.importers[kv.key]) state.importers[kv.key] = {};
    return;
  }
  if (indent === 4 && state.importer) {
    state.depGroup = kv.key;
    state.depName = '';
    if (!state.importers[state.importer][kv.key]) state.importers[state.importer][kv.key] = {};
    return;
  }
  if (indent === 6 && state.importer && state.depGroup) {
    state.depName = kv.key;
    if (kv.rest && kv.rest !== '{}') {
      state.importers[state.importer][state.depGroup][kv.key] = {
        version: unquoteYamlScalar(kv.rest),
      };
    } else if (!state.importers[state.importer][state.depGroup][kv.key]) {
      state.importers[state.importer][state.depGroup][kv.key] = {};
    }
    return;
  }
  if (indent === 8 && state.importer && state.depGroup && state.depName && kv.key === 'version') {
    state.importers[state.importer][state.depGroup][state.depName].version = unquoteYamlScalar(
      kv.rest,
    );
  }
}

function handlePackagesLine(state, indent, trimmed) {
  const kv = parseYamlKeyValue(trimmed);
  if (!kv) return;
  if (indent === 2) {
    state.pkgKey = kv.key;
    if (!state.packages[kv.key]) state.packages[kv.key] = {};
    return;
  }
  if (indent === 4 && state.pkgKey && (kv.key === 'os' || kv.key === 'cpu')) {
    const arr = parseInlineStringArray(kv.rest);
    if (arr) state.packages[state.pkgKey][kv.key] = arr;
  }
}

function handleSnapshotsLine(state, indent, trimmed) {
  const kv = parseYamlKeyValue(trimmed);
  if (!kv) return;
  if (indent === 2) {
    state.snapKey = kv.key;
    state.snapGroup = '';
    if (!state.snapshots[kv.key]) {
      state.snapshots[kv.key] = { dependencies: {}, optionalDependencies: {} };
    }
    return;
  }
  if (indent === 4 && state.snapKey) {
    state.snapGroup = kv.key;
    return;
  }
  if (
    indent === 6 &&
    state.snapKey &&
    (state.snapGroup === 'dependencies' || state.snapGroup === 'optionalDependencies')
  ) {
    state.snapshots[state.snapKey][state.snapGroup][kv.key] = unquoteYamlScalar(kv.rest);
  }
}

export function parsePnpmLockfile(content) {
  const state = {
    section: '',
    importer: '',
    depGroup: '',
    depName: '',
    pkgKey: '',
    snapKey: '',
    snapGroup: '',
    importers: {},
    packages: {},
    snapshots: {},
  };
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed === '---') {
      state.section = '';
      continue;
    }
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      const kv = parseYamlKeyValue(trimmed);
      state.section = kv ? kv.key : '';
      continue;
    }
    if (state.section === 'importers') handleImportersLine(state, indent, trimmed);
    else if (state.section === 'packages') handlePackagesLine(state, indent, trimmed);
    else if (state.section === 'snapshots') handleSnapshotsLine(state, indent, trimmed);
  }
  return { importers: state.importers, packages: state.packages, snapshots: state.snapshots };
}

function stripPeerSuffix(snapshotKey) {
  const parenIdx = snapshotKey.indexOf('(');
  return parenIdx === -1 ? snapshotKey : snapshotKey.slice(0, parenIdx);
}

function splitPackageKey(pkgKey) {
  const atIdx = pkgKey.lastIndexOf('@');
  if (atIdx <= 0) return { name: pkgKey, version: '' };
  return { name: pkgKey.slice(0, atIdx), version: pkgKey.slice(atIdx + 1) };
}

function resolveSnapshotKey(snapshots, depName, depVersion) {
  if (snapshots[depVersion]) return depVersion;
  return `${depName}@${depVersion}`;
}

function findShippedWorkspaceImporters(root, importers) {
  const shipped = new Set();
  const warnings = [];
  for (const imp of Object.keys(importers)) {
    if (!imp.startsWith('packages/')) continue;
    const pkgPath = resolve(root, imp, 'package.json');
    if (!existsSync(pkgPath)) continue;
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    if (pkg.private !== true) {
      shipped.add(imp);
      if (!pkg.license) {
        warnings.push(
          `${imp}/package.json: published workspace package is missing a license field`,
        );
      }
    }
  }
  return { shipped, warnings };
}

function walkNpmReachability(snapshots, roots, depGroups) {
  const reached = new Map();
  const seenSnaps = new Set();
  const queue = [];
  for (const { imp, entry } of roots) {
    for (const grp of depGroups) {
      for (const [depName, depInfo] of Object.entries(entry[grp] ?? {})) {
        const ver = typeof depInfo === 'string' ? depInfo : depInfo?.version;
        if (!ver || ver.startsWith('link:')) continue;
        const snap = resolveSnapshotKey(snapshots, depName, ver);
        queue.push({
          snap,
          chain: [`${imp}(${grp})`, snap],
          optional: grp === 'optionalDependencies',
        });
      }
    }
  }
  while (queue.length > 0) {
    const { snap, chain, optional } = queue.shift();
    if (seenSnaps.has(snap)) continue;
    seenSnaps.add(snap);
    const pkgKey = stripPeerSuffix(snap);
    const existing = reached.get(pkgKey);
    if (!existing) reached.set(pkgKey, { chain, optional });
    else if (!optional) existing.optional = false;
    enqueueSnapshotChildren(snapshots[snap], chain, optional, seenSnaps, queue, snapshots);
  }
  return reached;
}

function enqueueSnapshotChildren(snapNode, chain, optional, seenSnaps, queue, snapshots) {
  if (!snapNode) return;
  for (const [grp, depMap] of [
    ['dependencies', snapNode.dependencies],
    ['optionalDependencies', snapNode.optionalDependencies],
  ]) {
    for (const [depName, depVer] of Object.entries(depMap ?? {})) {
      const nextSnap = resolveSnapshotKey(snapshots, depName, depVer);
      if (seenSnaps.has(nextSnap)) continue;
      const nextChain = chain.length < 10 ? [...chain, nextSnap] : chain;
      queue.push({
        snap: nextSnap,
        chain: nextChain,
        optional: optional || grp === 'optionalDependencies',
      });
    }
  }
}

function extractNpmPackageLicense(pkgJson) {
  if (typeof pkgJson.license === 'string') return pkgJson.license;
  if (pkgJson.license && typeof pkgJson.license === 'object' && pkgJson.license.type) {
    return String(pkgJson.license.type);
  }
  if (Array.isArray(pkgJson.licenses) && pkgJson.licenses.length > 0) {
    return pkgJson.licenses
      .map((entry) => (typeof entry === 'string' ? entry : (entry?.type ?? '')))
      .filter(Boolean)
      .join(' OR ');
  }
  return null;
}

function readRealPackageDir(pkgDir, targetMap) {
  const stats = lstatSync(pkgDir, { throwIfNoEntry: false });
  if (!stats?.isDirectory()) return;
  const pjPath = join(pkgDir, 'package.json');
  if (!existsSync(pjPath)) return;
  try {
    const pkg = JSON.parse(readFileSync(pjPath, 'utf8'));
    if (!pkg.name || !pkg.version) return;
    const key = `${pkg.name}@${pkg.version}`;
    if (!targetMap.has(key)) {
      targetMap.set(key, {
        name: pkg.name,
        version: pkg.version,
        license: extractNpmPackageLicense(pkg),
      });
    }
  } catch {
    // Ignore unreadable non-package folders inside virtual store
  }
}

function indexInstalledPnpmPackages(root) {
  const pnpmDir = resolve(root, 'node_modules', '.pnpm');
  const installed = new Map();
  if (!existsSync(pnpmDir)) return { present: false, installed };
  for (const entry of readdirSync(pnpmDir)) {
    if (entry === 'node_modules' || entry === 'lock.yaml') continue;
    const nmDir = join(pnpmDir, entry, 'node_modules');
    if (!existsSync(nmDir)) continue;
    for (const item of readdirSync(nmDir)) {
      if (item.startsWith('.')) continue;
      const itemPath = join(nmDir, item);
      if (item.startsWith('@')) {
        const scopeStats = lstatSync(itemPath, { throwIfNoEntry: false });
        if (!scopeStats?.isDirectory()) continue;
        for (const sub of readdirSync(itemPath)) readRealPackageDir(join(itemPath, sub), installed);
      } else {
        readRealPackageDir(itemPath, installed);
      }
    }
  }
  return { present: true, installed };
}

function platformFamilyKey(name, version) {
  const match = name.match(
    /^(.+?)[./-](?:darwin|linux|win32|android|freebsd|netbsd|openbsd|sunos|aix|openharmony|wasm32)(?:-[a-z0-9]+)*$/,
  );
  if (!match) return null;
  return `${match[1]}@${version}`;
}

function buildPlatformSiblingIndex(installed) {
  const familyLicenses = new Map();
  for (const meta of installed.values()) {
    if (!meta.license) continue;
    const fam = platformFamilyKey(meta.name, meta.version);
    if (fam && !familyLicenses.has(fam)) familyLicenses.set(fam, meta.license);
  }
  return familyLicenses;
}

function classifyNpmScope(pkgKey, scopes) {
  const shipped = scopes.shipped.get(pkgKey);
  if (shipped)
    return {
      scope: shipped.optional ? 'shipped-optional' : 'shipped-runtime',
      chain: shipped.chain,
    };
  const appTool = scopes.appTool.get(pkgKey);
  if (appTool) return { scope: 'app-tool-runtime', chain: appTool.chain };
  const dev = scopes.dev.get(pkgKey);
  if (dev) return { scope: 'dev', chain: dev.chain };
  const pm = scopes.pm.get(pkgKey);
  if (pm) return { scope: 'package-manager', chain: pm.chain };
  return { scope: 'dev', chain: [] };
}

function matchNpmAllowlist(policy, name, electedLicense, scope) {
  for (const rule of policy.npm) {
    if (!rule.matches(name)) continue;
    if (rule.license !== electedLicense) continue;
    if (!rule.allowedScopes.has(scope)) continue;
    return rule;
  }
  return null;
}

function evaluateNpmPackage(pkgKey, installed, siblingIndex, scopeInfo, policy) {
  const { name, version } = splitPackageKey(pkgKey);
  const directMeta = installed.get(pkgKey);
  let license = directMeta?.license ?? null;
  let resolution = directMeta ? 'installed' : 'uninstalled-optional';
  if (!directMeta) {
    const fam = platformFamilyKey(name, version);
    const siblingLic = fam ? siblingIndex.get(fam) : null;
    if (siblingLic) {
      license = siblingLic;
      resolution = 'platform-sibling';
    }
  }
  if (resolution === 'uninstalled-optional') {
    return {
      ecosystem: 'npm',
      key: pkgKey,
      name,
      version,
      scope: scopeInfo.scope,
      chain: scopeInfo.chain,
      license: null,
      tier: 'uninstalled',
      resolution,
      allowlistId: null,
    };
  }
  const classified = classifySpdxExpression(license);
  const allowlist =
    classified.tier === 'yellow'
      ? matchNpmAllowlist(policy, name, classified.elected, scopeInfo.scope)
      : null;
  return {
    ecosystem: 'npm',
    key: pkgKey,
    name,
    version,
    scope: scopeInfo.scope,
    chain: scopeInfo.chain,
    license: license ?? 'UNKNOWN',
    elected: classified.elected,
    reason: classified.reason,
    tier: classified.tier,
    resolution,
    allowlistId: allowlist?.id ?? null,
    rationale: allowlist?.rationale ?? null,
  };
}

export function scanNpmLicenses(root, policy = DEFAULT_LICENSE_POLICY) {
  const lockPath = resolve(root, 'pnpm-lock.yaml');
  if (!existsSync(lockPath)) {
    return {
      present: false,
      nodeModulesPresent: false,
      records: [],
      warnings: ['pnpm-lock.yaml not found'],
    };
  }
  const lock = parsePnpmLockfile(readFileSync(lockPath, 'utf8'));
  const { shipped: shippedImporters, warnings } = findShippedWorkspaceImporters(
    root,
    lock.importers,
  );
  const allEntries = Object.entries(lock.importers).map(([imp, entry]) => ({ imp, entry }));
  const shippedRoots = allEntries.filter(({ imp }) => shippedImporters.has(imp));
  const appToolRoots = allEntries.filter(({ imp }) => !shippedImporters.has(imp));
  const pmRoots = allEntries.filter(({ imp }) => imp === '.');
  const scopes = {
    shipped: walkNpmReachability(lock.snapshots, shippedRoots, [
      'dependencies',
      'optionalDependencies',
    ]),
    appTool: walkNpmReachability(lock.snapshots, appToolRoots, [
      'dependencies',
      'optionalDependencies',
    ]),
    dev: walkNpmReachability(lock.snapshots, allEntries, ['devDependencies']),
    pm: walkNpmReachability(lock.snapshots, pmRoots, ['packageManagerDependencies']),
  };
  const { present: nodeModulesPresent, installed } = indexInstalledPnpmPackages(root);
  if (!nodeModulesPresent) {
    warnings.push(
      'node_modules/.pnpm not present; npm package licenses could not be read from disk',
    );
  }
  const siblingIndex = buildPlatformSiblingIndex(installed);
  const records = Object.keys(lock.packages)
    .sort()
    .map((pkgKey) => {
      const scopeInfo = classifyNpmScope(pkgKey, scopes);
      return evaluateNpmPackage(pkgKey, installed, siblingIndex, scopeInfo, policy);
    });
  return { present: true, nodeModulesPresent, records, warnings };
}

function listTrackedFilesOrWalk(root) {
  if (existsSync(resolve(root, '.git'))) {
    try {
      return execFileSync('git', ['-C', root, 'ls-files', '-z'], {
        encoding: 'utf8',
        maxBuffer: GIT_LIST_MAX_BUFFER,
      })
        .split('\0')
        .filter(Boolean);
    } catch {
      // Fallback to directory walk
    }
  }
  const results = [];
  function walk(dir, relPrefix) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'target' || entry.name.startsWith('.')) {
        continue;
      }
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), rel);
      else results.push(rel);
    }
  }
  walk(root, '');
  return results;
}

export function parseCargoLock(content) {
  const packages = [];
  let current = null;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '[[package]]') {
      if (current) packages.push(current);
      current = { name: '', version: '', source: null };
      continue;
    }
    if (!current) continue;
    const match = line.match(/^(name|version|source)\s*=\s*"([^"]*)"/);
    if (match) current[match[1]] = match[2];
  }
  if (current) packages.push(current);
  return packages;
}

function extractWorkspaceCargoLicense(text) {
  let section = '';
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const sec = line.match(/^\[([^\]]+)\]/);
    if (sec) {
      section = sec[1].trim();
      continue;
    }
    if (section === 'workspace.package') {
      const m = line.match(/^license\s*=\s*"([^"]+)"/);
      if (m) return m[1];
    }
  }
  return null;
}

export function parseCargoTomlMetadata(text, inheritedWorkspaceLicense = null) {
  const wsLicense = extractWorkspaceCargoLicense(text) ?? inheritedWorkspaceLicense;
  let section = '';
  let name = null;
  let version = null;
  let license = null;
  let licenseFile = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const sec = line.match(/^\[([^\]]+)\]/);
    if (sec) {
      section = sec[1].trim();
      continue;
    }
    if (section !== 'package') continue;
    const strMatch = line.match(/^(name|version|license|license-file)\s*=\s*"([^"]+)"/);
    if (strMatch) {
      if (strMatch[1] === 'name') name = strMatch[2];
      else if (strMatch[1] === 'version') version = strMatch[2];
      else if (strMatch[1] === 'license') license = strMatch[2];
      else if (strMatch[1] === 'license-file') licenseFile = strMatch[2];
    } else if (
      /^license(?:\.workspace)?\s*=\s*(?:true|\{\s*workspace\s*=\s*true\s*\})/.test(line)
    ) {
      license = wsLicense;
    }
  }
  return { name, version, license, licenseFile, wsLicense };
}

function indexCargoDirectoryTree(rootDir, targetMap, origin, maxDepth = 5) {
  if (!existsSync(rootDir)) return;
  function walk(dir, depth, wsLic) {
    if (depth > maxDepth) return;
    let curWsLic = wsLic;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !/(?:^|\.)Cargo\.toml$/.test(entry.name)) continue;
      const tomlPath = join(dir, entry.name);
      const meta = parseCargoTomlMetadata(readFileSync(tomlPath, 'utf8'), curWsLic);
      if (meta.wsLicense) curWsLic = meta.wsLicense;
      if (!meta.name) continue;
      const record = {
        license: meta.license,
        licenseFile: meta.licenseFile,
        origin,
        path: tomlPath,
      };
      if (meta.version) targetMap.set(`${meta.name}@${meta.version}`, record);
      if (!targetMap.has(`__local__:${meta.name}`)) targetMap.set(`__local__:${meta.name}`, record);
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || entry.name === 'target' || entry.name === 'node_modules')
        continue;
      walk(join(dir, entry.name), depth + 1, curWsLic);
    }
  }
  walk(rootDir, 0, null);
}

function indexCargoRegistryHome(cargoHome, neededCrates, targetMap) {
  const regSrc = join(cargoHome, 'registry', 'src');
  if (existsSync(regSrc)) {
    for (const indexDir of readdirSync(regSrc)) {
      const fullIndex = join(regSrc, indexDir);
      for (const crate of neededCrates.values()) {
        if (targetMap.has(crate.key)) continue;
        const tomlPath = join(fullIndex, `${crate.name}-${crate.version}`, 'Cargo.toml');
        if (!existsSync(tomlPath)) continue;
        const meta = parseCargoTomlMetadata(readFileSync(tomlPath, 'utf8'));
        if (!meta.name || !meta.version) continue;
        targetMap.set(crate.key, {
          license: meta.license,
          licenseFile: meta.licenseFile,
          origin: 'cargo-registry',
        });
      }
    }
  }
  const gitCheckouts = join(cargoHome, 'git', 'checkouts');
  if (existsSync(gitCheckouts)) {
    for (const repo of readdirSync(gitCheckouts)) {
      const repoDir = join(gitCheckouts, repo);
      let revs;
      try {
        revs = readdirSync(repoDir);
      } catch {
        continue;
      }
      for (const rev of revs) {
        indexCargoDirectoryTree(join(repoDir, rev), targetMap, 'cargo-git-checkout', 4);
      }
    }
  }
}

function indexTrackedCargoTomls(root, allFiles, targetMap) {
  const tomls = allFiles
    .filter((f) => /(?:^|\/)(?:[^/]+\.)?Cargo\.toml$/.test(f) && !/(?:^|\/)__tests__\//.test(f))
    .sort((a, b) => a.split('/').length - b.split('/').length);
  const workspaceLicenses = new Map();
  for (const rel of tomls) {
    const absPath = resolve(root, rel);
    if (!existsSync(absPath)) continue;
    const inherited = findInheritedWorkspaceLicense(rel, workspaceLicenses);
    const meta = parseCargoTomlMetadata(readFileSync(absPath, 'utf8'), inherited);
    const dirKey = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
    if (meta.wsLicense) workspaceLicenses.set(dirKey, meta.wsLicense);
    if (!meta.name) continue;
    const origin = /(?:^|\/)vendor\//.test(rel) ? 'vendored' : 'first-party';
    const record = { license: meta.license, licenseFile: meta.licenseFile, origin, path: absPath };
    if (meta.version) targetMap.set(`${meta.name}@${meta.version}`, record);
    if (!targetMap.has(`__local__:${meta.name}`)) targetMap.set(`__local__:${meta.name}`, record);
  }
}

function findInheritedWorkspaceLicense(relPath, workspaceLicenses) {
  let dir = relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '';
  while (true) {
    if (workspaceLicenses.has(dir)) return workspaceLicenses.get(dir);
    if (!dir) return null;
    dir = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '';
  }
}

function classifyCargoLockScope(lockPath) {
  if (/(?:^|\/)vendor\//.test(lockPath)) return 'vendored-upstream';
  if (/^(?:tools|skills)\//.test(lockPath) || lockPath.endsWith('native-tests.Cargo.lock')) {
    return 'dev-tool-rust';
  }
  return 'shipped-rust';
}

function pickPrimaryCargoScope(scopes) {
  if (scopes.has('shipped-rust')) return 'shipped-rust';
  if (scopes.has('vendored-upstream')) return 'vendored-upstream';
  return 'dev-tool-rust';
}

function matchCargoAllowlist(policy, name, electedLicense, scope) {
  for (const rule of policy.cargo) {
    if (!rule.names.has(name)) continue;
    if (rule.license !== electedLicense) continue;
    if (!rule.allowedScopes.has(scope)) continue;
    return rule;
  }
  return null;
}

function resolveCargoMetadata(crate, metadataMap, warnings) {
  const exact = metadataMap.get(crate.key);
  const meta = exact ?? (!crate.source ? metadataMap.get(`__local__:${crate.name}`) : null);
  if (!meta) return { license: null, resolution: 'cache-unavailable' };
  if (meta.license) return { license: meta.license, resolution: meta.origin };
  if (meta.origin === 'first-party' && crate.name.startsWith('forgeax-')) {
    warnings.push(
      `${crate.key}: first-party Cargo.toml omits license field; inheriting root Apache-2.0`,
    );
    return { license: 'Apache-2.0', resolution: 'first-party-inherited' };
  }
  return { license: null, resolution: meta.origin };
}

export function scanCargoLicenses(root, options = {}) {
  const policy = options.policy ?? DEFAULT_LICENSE_POLICY;
  const cargoHomes = options.cargoHomes ?? defaultCargoHomes();
  const warnings = [];
  const allFiles = listTrackedFilesOrWalk(root);
  const lockfiles = allFiles
    .filter((f) => /(?:^|\/)(?:[^/]+\.)?Cargo\.lock$/.test(f) && !/(?:^|\/)__tests__\//.test(f))
    .sort();
  if (lockfiles.length === 0) return { lockfiles: [], records: [], warnings };

  const crates = new Map();
  for (const lockRel of lockfiles) {
    const scope = classifyCargoLockScope(lockRel);
    for (const pkg of parseCargoLock(readFileSync(resolve(root, lockRel), 'utf8'))) {
      const key = `${pkg.name}@${pkg.version}`;
      let entry = crates.get(key);
      if (!entry) {
        entry = {
          key,
          name: pkg.name,
          version: pkg.version,
          source: pkg.source,
          scopes: new Set(),
          lockfiles: new Set(),
        };
        crates.set(key, entry);
      }
      entry.scopes.add(scope);
      entry.lockfiles.add(lockRel);
    }
  }

  const metadataMap = new Map();
  for (const home of cargoHomes) indexCargoRegistryHome(home, crates, metadataMap);
  for (const sub of ['third_party/wgpu', 'third_party/blitz']) {
    indexCargoDirectoryTree(resolve(root, sub), metadataMap, 'submodule', 4);
  }
  indexTrackedCargoTomls(root, allFiles, metadataMap);

  const records = [...crates.values()]
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((crate) => {
      const scope = pickPrimaryCargoScope(crate.scopes);
      const { license, resolution } = resolveCargoMetadata(crate, metadataMap, warnings);
      if (resolution === 'cache-unavailable') {
        return {
          ecosystem: 'cargo',
          key: crate.key,
          name: crate.name,
          version: crate.version,
          scope,
          lockfiles: [...crate.lockfiles].sort(),
          license: null,
          tier: 'cache-unavailable',
          resolution,
          allowlistId: null,
        };
      }
      const classified = classifySpdxExpression(license);
      const allowlist =
        classified.tier === 'yellow'
          ? matchCargoAllowlist(policy, crate.name, classified.elected, scope)
          : null;
      return {
        ecosystem: 'cargo',
        key: crate.key,
        name: crate.name,
        version: crate.version,
        scope,
        lockfiles: [...crate.lockfiles].sort(),
        license: license ?? 'UNKNOWN',
        elected: classified.elected,
        reason: classified.reason,
        tier: classified.tier,
        resolution,
        allowlistId: allowlist?.id ?? null,
        rationale: allowlist?.rationale ?? null,
      };
    });

  return { lockfiles, records, warnings };
}

function defaultCargoHomes() {
  const homes = new Set();
  if (process.env.CARGO_HOME) homes.add(resolve(process.env.CARGO_HOME));
  homes.add(resolve(homedir(), '.cargo'));
  if (process.env.HOME) homes.add(resolve(process.env.HOME, '.cargo'));
  return [...homes];
}

function summarizeEcosystem(records, strictCache) {
  let green = 0;
  let yellowAllowed = 0;
  let yellowBlocked = 0;
  let red = 0;
  let unresolved = 0;
  const violations = [];
  const allowlisted = [];

  for (const record of records) {
    if (record.tier === 'green') {
      green += 1;
    } else if (record.tier === 'yellow') {
      if (record.allowlistId) {
        yellowAllowed += 1;
        allowlisted.push(record);
      } else {
        yellowBlocked += 1;
        violations.push({ ...record, failureKind: 'unreviewed-yellow' });
      }
    } else if (record.tier === 'red') {
      red += 1;
      violations.push({ ...record, failureKind: 'red-license' });
    } else {
      unresolved += 1;
      if (strictCache && record.ecosystem === 'cargo') {
        violations.push({ ...record, failureKind: 'unresolved-cargo-cache' });
      }
    }
  }
  return {
    total: records.length,
    green,
    yellowAllowed,
    yellowBlocked,
    red,
    unresolved,
    violations,
    allowlisted,
  };
}

export function auditRepositoryLicenses(root, options = {}) {
  const policy = options.policy ?? DEFAULT_LICENSE_POLICY;
  const strictCargoCache = options.strictCargoCache === true;
  const npm = scanNpmLicenses(root, policy);
  const cargo = scanCargoLicenses(root, { policy, cargoHomes: options.cargoHomes });
  const npmSummary = summarizeEcosystem(npm.records, false);
  const cargoSummary = summarizeEcosystem(cargo.records, strictCargoCache);
  const violations = [...npmSummary.violations, ...cargoSummary.violations];
  const warnings = [...npm.warnings, ...cargo.warnings];
  return {
    ok: violations.length === 0,
    npm: { present: npm.present, nodeModulesPresent: npm.nodeModulesPresent, ...npmSummary },
    cargo: { lockfiles: cargo.lockfiles, ...cargoSummary },
    violations,
    warnings,
  };
}

function formatSummaryText(report) {
  const tag = '[third-party-licenses]';
  const lines = [
    `${tag} ${report.ok ? 'PASS' : 'FAIL'}`,
    `  npm:   total=${report.npm.total} green=${report.npm.green} yellow_allowlisted=${report.npm.yellowAllowed} yellow_blocked=${report.npm.yellowBlocked} red=${report.npm.red} uninstalled_optional=${report.npm.unresolved}`,
    `  cargo: lockfiles=${report.cargo.lockfiles.length} total=${report.cargo.total} green=${report.cargo.green} yellow_allowlisted=${report.cargo.yellowAllowed} yellow_blocked=${report.cargo.yellowBlocked} red=${report.cargo.red} cache_unavailable=${report.cargo.unresolved}`,
  ];
  const allowlisted = [...report.npm.allowlisted, ...report.cargo.allowlisted];
  if (allowlisted.length > 0) {
    lines.push(`  reviewed_yellow_exceptions (${allowlisted.length}):`);
    for (const item of allowlisted) {
      lines.push(
        `    - [${item.ecosystem}] ${item.key} (${item.license}, scope=${item.scope}, rule=${item.allowlistId})`,
      );
    }
  }
  if (report.warnings.length > 0) {
    lines.push(`  warnings (${report.warnings.length}):`);
    for (const warning of report.warnings) lines.push(`    - ${warning}`);
  }
  if (report.violations.length > 0) {
    lines.push(`  violations (${report.violations.length}):`);
    for (const v of report.violations) {
      const origin = v.chain?.length
        ? ` chain=${v.chain.join(' -> ')}`
        : v.lockfiles?.length
          ? ` locks=${v.lockfiles.join(',')}`
          : '';
      lines.push(
        `    - FAIL [${v.ecosystem}] ${v.key} license=${v.license ?? 'UNKNOWN'} scope=${v.scope} kind=${v.failureKind}${origin}`,
      );
    }
  }
  return `${lines.join('\n')}\n`;
}

function parseCliArgs(argv) {
  const args = [...argv];
  const opts = {
    root: process.cwd(),
    summary: false,
    json: false,
    strictCargoCache: false,
    help: false,
    cargoHomes: undefined,
  };
  const customCargoHomes = [];
  while (args.length > 0) {
    const arg = args.shift();
    if (arg === '--root') opts.root = resolve(args.shift() ?? '');
    else if (arg === '--summary') opts.summary = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--strict-cargo-cache') opts.strictCargoCache = true;
    else if (arg === '--cargo-home') customCargoHomes.push(resolve(args.shift() ?? ''));
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`third-party-licenses: unknown argument ${arg}`);
  }
  if (customCargoHomes.length > 0) opts.cargoHomes = customCargoHomes;
  return opts;
}

export function main(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    process.stdout.write(
      'usage: node scripts/ci/check-third-party-licenses.mjs [--root <repo>] [--summary] [--json] [--cargo-home <dir>] [--strict-cargo-cache]\n',
    );
    return 0;
  }
  const report = auditRepositoryLicenses(opts.root, {
    cargoHomes: opts.cargoHomes,
    strictCargoCache: opts.strictCargoCache,
  });
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (opts.summary || !report.ok) {
    const output = formatSummaryText(report);
    if (report.ok) process.stdout.write(output);
    else process.stderr.write(output);
  } else {
    process.stdout.write(
      `[third-party-licenses] PASS npm=${report.npm.green}/${report.npm.total} cargo=${report.cargo.green}/${report.cargo.total} allowlisted_yellow=${report.npm.yellowAllowed + report.cargo.yellowAllowed}\n`,
    );
  }
  return report.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write(
      `[third-party-licenses] setup error: ${String(error?.message ?? error)}\n`,
    );
    process.exitCode = 2;
  }
}
