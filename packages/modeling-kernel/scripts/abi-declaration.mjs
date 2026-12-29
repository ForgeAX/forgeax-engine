import { readdirSync, readFileSync } from 'node:fs';

// The modeling kernel exposes a scalar C ABI. Reject unrecognized signatures
// instead of publishing widened parameter types for a new calling convention.
function jsType(type) {
  if (type === undefined) return 'void';
  if (/^[ui]64$/.test(type)) return 'bigint';
  if (/^(?:[ui](?:8|16|32)|f(?:32|64))$/.test(type)) return 'number';
  throw new Error(`Unsupported modeling ABI scalar: ${type}`);
}

function formatParameter(fnName, rawParam) {
  const parsed = /^(\w+)\s*:\s*(\w+)$/.exec(rawParam);
  if (!parsed) throw new Error(`Unsupported ${fnName} parameter: ${rawParam}`);
  const label = parsed[1].replace(/_([a-z0-9])/g, (_, ch) => ch.toUpperCase());
  return `${label}: ${jsType(parsed[2])}`;
}

function collectFromFile(srcDir, file, fnPattern, target) {
  const rust = readFileSync(new URL(`../rust/crates/kernel-wasm/src/${file}`, import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
  for (const match of rust.matchAll(fnPattern)) {
    const [, attrs, name, parameters, result] = match;
    const args = parameters
      .split(',')
      .map((arg) => arg.trim())
      .filter(Boolean)
      .map((arg) => formatParameter(name, arg));
    const signature = `  ${name}(${args.join(', ')}): ${jsType(result)};`;
    target(name, signature, attrs);
  }
}

export function collectTieredAbiDeclarations() {
  const core = new Map();
  const poly = new Map();
  const bake = new Map();
  const srcDir = new URL('../rust/crates/kernel-wasm/src/', import.meta.url);
  const files = readdirSync(srcDir)
    .filter((file) => file.endsWith('.rs') && file !== 'lib.rs')
    .sort();
  const fnPattern =
    /((?:#\[[^\]]*\]\s*)*)pub\s+extern\s+"C"\s+fn\s+(mk_\w+)\s*\(([^()]*)\)\s*(?:->\s*(\w+)\s*)?\{/g;
  for (const file of files) {
    if (file === 'solid_abi.rs') {
      collectFromFile(srcDir, file, fnPattern, (name, signature) => {
        core.set(name, signature);
      });
    } else {
      collectFromFile(srcDir, file, fnPattern, (name, signature, attrs) => {
        if (/cfg\s*\(\s*feature\s*=\s*"bake"\s*\)/.test(attrs)) {
          bake.set(name, signature);
        } else {
          poly.set(name, signature);
        }
      });
    }
  }
  return { core, poly, bake };
}

function validateWasmExports(module, expectedMap, tier) {
  const exports = WebAssembly.Module.exports(module);
  const methods = exports.filter((item) => item.kind === 'function');
  const hasMemory = exports.some((item) => item.name === 'memory' && item.kind === 'memory');
  const exactMatch =
    hasMemory &&
    methods.length === expectedMap.size &&
    methods.every((item) => expectedMap.has(item.name));
  if (!exactMatch) {
    const actualNames = methods.map((m) => m.name).sort();
    const expectedNames = [...expectedMap.keys()].sort();
    const missing = expectedNames.filter((n) => !actualNames.includes(n));
    const extra = actualNames.filter((n) => !expectedNames.includes(n));
    throw new Error(
      `Modeling WASM exports (${tier}) differ from Rust ABI declarations (missing=[${missing.join(',')}], extra=[${extra.join(',')}])`,
    );
  }
}

export function abiDeclaration(module, options = {}) {
  const tier = options.tier ?? 'full';
  if (tier !== 'core' && tier !== 'poly' && tier !== 'full') {
    throw new Error(`Unsupported modeling WASM tier: ${String(tier)}`);
  }
  const { core, poly, bake } = collectTieredAbiDeclarations();
  const full = new Map([...poly, ...bake]);
  if (module) {
    const expected = tier === 'core' ? core : tier === 'poly' ? poly : full;
    validateWasmExports(module, expected, tier);
  }
  const coreNames = [...core.keys()].sort();
  const polyNames = [...poly.keys()].sort();
  const bakeNames = [...bake.keys()].sort();
  return [
    '// Generated from the modeling kernel Rust C ABI. Run pnpm build:wasm to update.',
    "export type ModelingKernelWasmTier = 'core' | 'poly' | 'partial' | 'full';",
    '',
    'export interface ModelingKernelCoreWasmExports {',
    '  readonly memory: WebAssembly.Memory;',
    ...coreNames.map((name) => core.get(name)),
    '}',
    '',
    'export interface ModelingKernelPolyWasmExports {',
    '  readonly memory: WebAssembly.Memory;',
    ...polyNames.map((name) => poly.get(name)),
    '}',
    '',
    'export interface ModelingKernelWasmExports extends ModelingKernelPolyWasmExports {',
    ...bakeNames.map((name) => bake.get(name)),
    '}',
    '',
  ].join('\n');
}
