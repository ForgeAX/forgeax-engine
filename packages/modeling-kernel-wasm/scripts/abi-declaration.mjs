import { readdirSync, readFileSync } from 'node:fs';

// The modeling kernel exposes a scalar C ABI. Reject unrecognized signatures
// instead of publishing widened parameter types for a new calling convention.
function jsType(type) {
  if (type === undefined) return 'void';
  if (/^[ui]64$/.test(type)) return 'bigint';
  if (/^(?:[ui](?:8|16|32)|f(?:32|64))$/.test(type)) return 'number';
  throw new Error(`Unsupported modeling ABI scalar: ${type}`);
}

export function abiDeclaration(module) {
  const functions = new Map();
  const srcDir = new URL('../src/', import.meta.url);
  const files = readdirSync(srcDir)
    .filter((file) => file.endsWith('.rs'))
    .sort();
  for (const file of files) {
    const rust = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')
      .replace(/\/\/[^\n]*/g, '');
    for (const match of rust.matchAll(/pub extern "C" fn (mk_\w+)\s*\(([^()]*)\)\s*(?:->\s*(\w+)\s*)?\{/g)) {
      const [, name, parameters, result] = match;
      const args = parameters.split(',').map(arg => arg.trim()).filter(Boolean).map(arg => {
        const parsed = /^(\w+)\s*:\s*(\w+)$/.exec(arg);
        if (!parsed) throw new Error(`Unsupported ${name} parameter: ${arg}`);
        const label = parsed[1].replace(/_([a-z0-9])/g, (_, ch) => ch.toUpperCase());
        return `${label}: ${jsType(parsed[2])}`;
      });
      functions.set(name, `  ${name}(${args.join(', ')}): ${jsType(result)};`);
    }
  }
  const names = [...functions.keys()].sort();
  if (module) {
    const exports = WebAssembly.Module.exports(module);
    const methods = exports.filter(item => item.kind === 'function');
    if (!exports.some(item => item.name === 'memory' && item.kind === 'memory') ||
        methods.length !== functions.size || methods.some(item => !functions.has(item.name))) {
      throw new Error('Modeling WASM exports differ from Rust ABI declarations');
    }
  }
  return [
    '// Generated from the modeling kernel Rust C ABI. Run pnpm build:wasm to update.',
    'export interface ModelingKernelWasmExports {',
    '  readonly memory: WebAssembly.Memory;',
    ...names.map(name => functions.get(name)),
    '}', '',
  ].join('\n');
}
