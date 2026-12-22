import {
  MAX_DECL_CHARS,
  type ResolvedSymbol,
  type SearchMatch,
  type WgslContractEntry,
} from './types.js';

function formatResolvedSymbolBlocks(m: ResolvedSymbol): readonly string[] {
  const blocks: string[] = [];
  const header =
    m.kind === 'augmentation-member'
      ? [`// import type {} from '${m.importPath}'; // augments '${m.moduleSpecifier ?? ''}'`]
      : [`// import { ${m.name} } from '${m.importPath}';`];
  if (m.alsoExportedFrom && m.alsoExportedFrom.length > 0) {
    header.push(`// also exported from: ${m.alsoExportedFrom.join(', ')}`);
  }
  blocks.push(`${header.join('\n')}\n${m.declaration}`);
  if (m.runtimeValue !== undefined) {
    const json = JSON.stringify(m.runtimeValue, null, 2);
    const clipped =
      json.length > MAX_DECL_CHARS ? `${json.slice(0, MAX_DECL_CHARS)}\n// ... (truncated)` : json;
    blocks.push(`// --- Runtime Value (--values) ---\n${clipped}`);
  }
  if (m.relatedTypes && m.relatedTypes.length > 0) {
    blocks.push(`// --- Related Types ---\n${m.relatedTypes.join('\n\n')}`);
  }
  return blocks;
}

function formatWgslMatch(m: WgslContractEntry): string {
  return `// #import ${m.modulePath}::{${m.name}} (${m.file})\n${m.declaration}`;
}

function formatWgslModuleList(v: Record<string, unknown>): string {
  const modules = v.modules as readonly {
    modulePath: string;
    structs: readonly string[];
    functions: readonly string[];
  }[];
  const lines = [`@forgeax/engine public WGSL contract modules (${v.moduleCount}):`];
  for (const mod of modules) {
    const items = [...mod.structs, ...mod.functions.map((fn) => `${fn}()`)].join(', ');
    lines.push(`  ${mod.modulePath.padEnd(48)} ${items}`);
  }
  return lines.join('\n');
}

function formatFacadeList(v: Record<string, unknown>): string {
  const facades = v.facades as readonly { facade: string; importPath: string }[];
  const lines = [`@forgeax/engine public facades (${v.facadeCount} top-level):`];
  for (const f of facades) {
    lines.push(`  ${f.facade.padEnd(20)} ${f.importPath}`);
  }
  return lines.join('\n');
}

function formatFacadeSymbols(v: Record<string, unknown>): string {
  const symbols = v.symbols as readonly { name: string; kind: string }[];
  const lines = [
    `${v.importPath} (${v.totalExports} exports${v.truncated ? `, showing ${symbols.length}` : ''}):`,
  ];
  for (const s of symbols) {
    lines.push(`  ${s.kind.padEnd(10)} ${s.name}`);
  }
  return lines.join('\n');
}

function formatSearchMatches(v: Record<string, unknown>): string {
  const matches = v.matches as readonly SearchMatch[];
  const lines = [
    `Search "${v.search}" (${v.totalMatches} matches${v.truncated ? `, showing ${matches.length}` : ''}):`,
  ];
  for (const m of matches) {
    const extra = m.moduleSpecifier ? ` (augments ${m.moduleSpecifier})` : '';
    lines.push(`  ${m.name.padEnd(40)} ${m.kind.padEnd(20)} ${m.importPath}${extra}`);
  }
  return lines.join('\n');
}

export function formatApiInspectOutput(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  const v = value as Record<string, unknown>;
  if (v.batch === true && Array.isArray(v.results)) {
    return (v.results as readonly Record<string, unknown>[])
      .map((item) =>
        item.error !== undefined
          ? `// [${String(item.query ?? item.wgsl ?? '')}] ${JSON.stringify(item.error)}`
          : formatApiInspectOutput(item),
      )
      .join('\n\n---\n\n');
  }
  if (v.wgslList === true && Array.isArray(v.modules)) return formatWgslModuleList(v);
  if (typeof v.wgsl === 'string' && Array.isArray(v.matches)) {
    return (v.matches as readonly WgslContractEntry[]).map(formatWgslMatch).join('\n\n');
  }
  if (Array.isArray(v.facades)) return formatFacadeList(v);
  if (Array.isArray(v.symbols) && typeof v.importPath === 'string') return formatFacadeSymbols(v);
  if (typeof v.search === 'string' && Array.isArray(v.matches)) return formatSearchMatches(v);
  if (Array.isArray(v.matches)) {
    return (v.matches as readonly ResolvedSymbol[])
      .flatMap(formatResolvedSymbolBlocks)
      .join('\n\n');
  }
  return JSON.stringify(value);
}
