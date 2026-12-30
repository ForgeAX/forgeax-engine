import {
  BATCH_OMISSION_HINT,
  condenseMultiLineJsDoc,
  isCompactComponentDeclaration,
  packDeclarationWhitespace,
  stripComponentFieldDocs,
  stripJsDocComments,
} from './compact.js';
import {
  BATCH_CONCISE_TARGET_CHARS,
  MAX_DECL_CHARS,
  type ResolvedSymbol,
  type SearchMatch,
  SINGLE_CONCISE_TARGET_CHARS,
  SINGLE_SECONDARY_CAP_CHARS,
  type WgslContractEntry,
} from './types.js';

const HARD_TEXT_BUDGET_BYTES = BATCH_CONCISE_TARGET_CHARS;

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function clipToUtf8Bytes(text: string, maxBytes: number): string {
  if (utf8Bytes(text) <= maxBytes) return text;
  const suffix = '\n// ... (truncated)';
  const targetBytes = Math.max(0, maxBytes - utf8Bytes(suffix));
  let lo = 0;
  let hi = Math.min(text.length, targetBytes);
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (utf8Bytes(text.slice(0, mid)) <= targetBytes) lo = mid;
    else hi = mid - 1;
  }
  if (lo > 0 && text.charCodeAt(lo - 1) >= 0xd800 && text.charCodeAt(lo - 1) <= 0xdbff) {
    lo -= 1;
  }
  const slice = text.slice(0, lo);
  const nl = slice.lastIndexOf('\n');
  const clean = nl > slice.length * 0.5 ? slice.slice(0, nl) : slice;
  return `${clean.trimEnd()}${suffix}`;
}

function formatCompactJson(value: unknown): string {
  const raw = JSON.stringify(value, null, 2);
  // Collapse short primitive arrays (e.g. vec3/vec4 defaults) onto one line.
  return raw.replace(
    /\[\n([ \t]+(?:-?\d+(?:\.\d+)?(?:e[+-]?\d+)?|"[^"\n]{0,24}"|true|false|null),?\n){1,8}[ \t]+\]/g,
    (block) =>
      block
        .replace(/\[\n\s+/g, '[')
        .replace(/,\n\s+/g, ', ')
        .replace(/\n\s+\]/g, ']'),
  );
}

const RESULT_RETURN_RE = /\)\s*:\s*(?:Promise<\s*)?Result\s*</;
const CONTAINER_DECL_RE =
  /^(?:export\s+)?(?:declare\s+)?(?:abstract\s+)?(?:class|interface)\b|^(?:export\s+)?(?:declare\s+)?const\s+[A-Za-z_$][A-Za-z0-9_$]*\s*:\s*\{/;
const CONTAINER_RESULT_METHOD_RE =
  /\b([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>\n]*>)?\s*\([^;\n]*\)\s*:\s*(?:Promise<\s*)?Result\s*</g;

/**
 * Returns a concise header comment identifying `Result<T, E>` return semantics:
 * - For multi-member classes/interfaces/namespaces: lists the exact methods returning `Result`
 *   so callers never misapply `.unwrap()` to constructors or plain-returning methods.
 * - For single functions/methods: emits a single `// returns Result` reminder.
 */
export function formatResultReturnHint(name: string, declaration: string): string | undefined {
  if (name === 'Result' || name === 'ok' || name === 'err') return undefined;
  const trimmed = declaration.trim();
  if (CONTAINER_DECL_RE.test(trimmed)) {
    const methods: string[] = [];
    for (const match of trimmed.matchAll(CONTAINER_RESULT_METHOD_RE)) {
      const methodName = match[1];
      if (methodName && methodName !== 'constructor' && !methods.includes(methodName)) {
        methods.push(methodName);
      }
    }
    if (methods.length === 0) return undefined;
    return `// Result-returning methods (check .ok / .unwrap()): ${methods.join(', ')}`;
  }
  if (RESULT_RETURN_RE.test(trimmed)) {
    return '// returns Result — check r.ok or call r.unwrap()';
  }
  return undefined;
}

function compactSingleDeclaration(decl: string): string {
  if (isCompactComponentDeclaration(decl) || decl.length < 360) return decl;
  return packDeclarationWhitespace(decl, 110);
}

function declaredTypeName(decl: string): string | undefined {
  const m = decl.match(
    /^(?:export\s+)?(?:declare\s+)?(?:interface|type|class|enum|const)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/,
  );
  return m?.[1];
}

function collectExtendsTargets(decls: readonly string[]): Set<string> {
  const targets = new Set<string>();
  for (const decl of decls) {
    for (const m of decl.matchAll(/\bextends\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) {
      if (m[1]) targets.add(m[1]);
    }
  }
  return targets;
}

function formatCompactRelatedTypes(
  relatedTypes: readonly string[],
  budgetBytes: number,
  secondaryCapBytes: number,
): { readonly kept: readonly string[]; readonly omitted: number } {
  const packedAll = relatedTypes.map((rel) =>
    rel.length >= 120 ? packDeclarationWhitespace(rel, 110) : rel,
  );
  // Prioritize base interfaces referenced by `extends` ahead of trailing secondary aliases
  // so option bases (e.g. `StandardOpts` via `DefaultStandardOptions extends StandardOpts`)
  // are never crowded out by small auxiliary types.
  const extendsTargets = collectExtendsTargets(packedAll.slice(0, 6));
  const isCore = (rel: string, idx: number): boolean => {
    if (idx === 0) return true;
    const name = declaredTypeName(rel);
    return name !== undefined && extendsTargets.has(name);
  };
  const coreEntries = packedAll.filter((rel, idx) => isCore(rel, idx));
  const restEntries = packedAll.filter((rel, idx) => !isCore(rel, idx));
  const kept: string[] = [];
  let usedBytes = 0;
  for (const packed of coreEntries) {
    const sepBytes = kept.length > 0 ? 2 : 0;
    const addBytes = sepBytes + utf8Bytes(packed);
    if (kept.length > 0 && usedBytes + addBytes > budgetBytes) continue;
    kept.push(packed);
    usedBytes += addBytes;
  }
  const restBudget = Math.min(budgetBytes, Math.max(usedBytes + 1_200, secondaryCapBytes));
  for (const packed of restEntries) {
    const sepBytes = kept.length > 0 ? 2 : 0;
    const addBytes = sepBytes + utf8Bytes(packed);
    if (kept.length > 0 && usedBytes + addBytes > restBudget) continue;
    kept.push(packed);
    usedBytes += addBytes;
  }
  return { kept, omitted: relatedTypes.length - kept.length };
}

function formatResolvedSymbolBlocks(
  m: ResolvedSymbol,
  includeRelatedTypes = true,
  compactSingle = false,
): readonly string[] {
  const blocks: string[] = [];
  const header =
    m.kind === 'augmentation-member'
      ? [`// import type {} from '${m.importPath}'; // augments '${m.moduleSpecifier ?? ''}'`]
      : [`// import { ${m.name} } from '${m.importPath}';`];
  if (m.alsoExportedFrom && m.alsoExportedFrom.length > 0) {
    header.push(`// also exported from: ${m.alsoExportedFrom.join(', ')}`);
  }
  const resultHint = formatResultReturnHint(m.name, m.declaration);
  if (resultHint !== undefined) {
    header.push(resultHint);
  }
  const declaration = compactSingle ? compactSingleDeclaration(m.declaration) : m.declaration;
  blocks.push(`${header.join('\n')}\n${declaration}`);
  // Compact ECS Component declarations already include every field's type and default value inline.
  if (m.runtimeValue !== undefined && !isCompactComponentDeclaration(m.declaration)) {
    const json = formatCompactJson(m.runtimeValue);
    const clipped =
      json.length > MAX_DECL_CHARS ? `${json.slice(0, MAX_DECL_CHARS)}\n// ... (truncated)` : json;
    blocks.push(`// --- Runtime Value (--values) ---\n${clipped}`);
  }
  if (includeRelatedTypes && m.relatedTypes && m.relatedTypes.length > 0) {
    if (!compactSingle) {
      blocks.push(`// --- Related Types ---\n${m.relatedTypes.join('\n\n')}`);
    } else {
      const headerOverhead = utf8Bytes(blocks.join('\n\n')) + 120;
      const relatedBudget = Math.max(1_200, SINGLE_CONCISE_TARGET_CHARS - headerOverhead);
      const secondaryCap = Math.max(1_200, SINGLE_SECONDARY_CAP_CHARS - headerOverhead);
      const { kept, omitted } = formatCompactRelatedTypes(
        m.relatedTypes,
        relatedBudget,
        secondaryCap,
      );
      if (kept.length > 0) {
        const footer =
          omitted > 0
            ? `\n\n// (+${omitted} related ${omitted === 1 ? 'type' : 'types'} omitted for concise output; pass --expand for full definitions)`
            : '';
        blocks.push(`// --- Related Types ---\n${kept.join('\n\n')}${footer}`);
      } else if (omitted > 0) {
        blocks.push(
          `// (+${omitted} related ${omitted === 1 ? 'type' : 'types'} omitted for concise output; pass --expand for full definitions)`,
        );
      }
    }
  }
  return blocks;
}

function formatBatchOmissionNote(omittedRelated: number, omittedDocs: boolean): string | undefined {
  if (omittedRelated > 0 && omittedDocs) {
    return `// (${omittedRelated} related types and verbose JSDoc omitted for concise batch output; ${BATCH_OMISSION_HINT})`;
  }
  if (omittedRelated > 0) {
    return `// (${omittedRelated} related types omitted for concise batch output; ${BATCH_OMISSION_HINT})`;
  }
  if (omittedDocs) {
    return `// (verbose JSDoc omitted for concise batch output; ${BATCH_OMISSION_HINT})`;
  }
  return undefined;
}

function batchItemLabel(item: Record<string, unknown>, index: number): string {
  if (typeof item.query === 'string' && item.query.trim().length > 0) return item.query.trim();
  if (typeof item.wgsl === 'string' && item.wgsl.trim().length > 0) return item.wgsl.trim();
  if (Array.isArray(item.matches) && item.matches.length > 0) {
    const first = item.matches[0] as { readonly name?: unknown } | undefined;
    if (typeof first?.name === 'string' && first.name.trim().length > 0) return first.name.trim();
  }
  return `#${index + 1}`;
}

function formatOmittedSymbolsFooter(omittedNames: readonly string[], maxBytes: number): string {
  const suffix = '; query individually with `forgeax api <Symbol>`)';
  const noun = omittedNames.length === 1 ? 'symbol' : 'symbols';
  const prefix = `// (omitted ${omittedNames.length} ${noun} to stay <= 8.8 KB: `;
  const full = `${prefix}${omittedNames.join(', ')}${suffix}`;
  if (utf8Bytes(full) <= maxBytes) return full;
  const kept: string[] = [];
  for (let i = 0; i < omittedNames.length; i++) {
    const remaining = omittedNames.length - (i + 1);
    const tail = remaining > 0 ? `, +${remaining} more` : '';
    const candidate = `${prefix}${[...kept, omittedNames[i]].join(', ')}${tail}${suffix}`;
    if (utf8Bytes(candidate) > maxBytes) break;
    kept.push(omittedNames[i] as string);
  }
  if (kept.length === 0) {
    return `// (omitted ${omittedNames.length} ${noun} to stay <= 8.8 KB${suffix}`;
  }
  const remaining = omittedNames.length - kept.length;
  return `${prefix}${kept.join(', ')}${remaining > 0 ? `, +${remaining} more` : ''}${suffix}`;
}

function fitSectionsToByteBudget(
  sections: readonly string[],
  labels: readonly string[],
  separator: string,
  maxBytes: number,
  hoistImports: boolean,
): { readonly text: string; readonly omittedNames: readonly string[] } {
  const joinSubset = (subset: readonly string[]): string =>
    (hoistImports ? hoistSharedBatchImports(subset) : subset).join(separator);

  const full = joinSubset(sections);
  if (utf8Bytes(full) <= maxBytes) {
    return { text: full, omittedNames: [] };
  }

  const footerLimit = Math.min(360, Math.floor(maxBytes / 2));
  for (let keep = sections.length - 1; keep >= 1; keep--) {
    const omittedNames = labels.slice(keep);
    const footer = formatOmittedSymbolsFooter(omittedNames, footerLimit);
    const body = joinSubset(sections.slice(0, keep));
    const combined = `${body}\n\n${footer}`;
    if (utf8Bytes(combined) <= maxBytes) {
      return { text: combined, omittedNames };
    }
  }

  const omittedNames = labels.slice(1);
  const footer =
    omittedNames.length > 0 ? formatOmittedSymbolsFooter(omittedNames, footerLimit) : undefined;
  const bodyBudget = footer !== undefined ? maxBytes - utf8Bytes(footer) - 2 : maxBytes;
  const clippedFirst = clipToUtf8Bytes(sections[0] ?? '', Math.max(64, bodyBudget));
  const combined = footer !== undefined ? `${clippedFirst}\n\n${footer}` : clippedFirst;
  return { text: combined, omittedNames };
}

function hoistSharedBatchImports(sections: readonly string[]): readonly string[] {
  const byPkg = new Map<string, string[]>();
  const stripped: string[] = [];
  for (const section of sections) {
    const m = section.match(/^\/\/ import \{ ([A-Za-z0-9_$, ]+) \} from '([^']+)';\n([\s\S]*)$/);
    if (!m?.[1] || !m[2] || m[3] === undefined) {
      stripped.push(section);
      continue;
    }
    const list = byPkg.get(m[2]) ?? [];
    for (const name of m[1]
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)) {
      if (!list.includes(name)) list.push(name);
    }
    byPkg.set(m[2], list);
    stripped.push(m[3]);
  }
  if (byPkg.size === 0) return sections;
  const headers = [...byPkg.entries()].map(
    ([pkg, names]) => `// import { ${names.join(', ')} } from '${pkg}';`,
  );
  return [`${headers.join('\n')}\n\n${stripped[0] ?? ''}`, ...stripped.slice(1)];
}

interface CompactedBatchPrimary {
  readonly sections: readonly string[];
  readonly separator: string;
  readonly hoisted: boolean;
  readonly text: string;
  readonly compactedDocs: boolean;
}

function compactBatchPrimaryText(
  sections: readonly string[],
  budgetBytes: number,
): CompactedBatchPrimary {
  let current = [...sections];
  let separator = '\n\n---\n\n';
  let text = current.join(separator);
  let compactedDocs = false;
  if (utf8Bytes(text) <= budgetBytes) {
    return { sections: current, separator, hoisted: false, text, compactedDocs };
  }

  const condensed = current.map((s) => condenseMultiLineJsDoc(s));
  const condensedText = condensed.join(separator);
  if (utf8Bytes(condensedText) < utf8Bytes(text)) {
    current = condensed;
    text = condensedText;
    compactedDocs = true;
  }
  if (utf8Bytes(text) <= budgetBytes) {
    return { sections: current, separator, hoisted: false, text, compactedDocs };
  }

  const stripped = current.map((s) => stripComponentFieldDocs(stripJsDocComments(s)));
  const strippedText = stripped.join(separator);
  if (utf8Bytes(strippedText) < utf8Bytes(text)) {
    current = stripped;
    text = strippedText;
    compactedDocs = true;
  }
  if (utf8Bytes(text) <= budgetBytes) {
    return { sections: current, separator, hoisted: false, text, compactedDocs };
  }

  for (const width of [110, 0]) {
    current = current.map((s) =>
      packDeclarationWhitespace(s.replace(/^\/\/ also exported from:[^\n]*\n/gm, ''), width),
    );
    separator = width === 0 ? '\n' : '\n\n---\n\n';
    text = current.join(separator);
    if (utf8Bytes(text) <= budgetBytes) {
      return { sections: current, separator, hoisted: false, text, compactedDocs };
    }
  }

  const hoisted = hoistSharedBatchImports(current);
  const hoistedText = hoisted.join(separator);
  if (utf8Bytes(hoistedText) < utf8Bytes(text)) {
    return { sections: current, separator, hoisted: true, text: hoistedText, compactedDocs };
  }
  return { sections: current, separator, hoisted: false, text, compactedDocs };
}

function appendRelatedWithinBudget(
  primaryText: string,
  dedupedRelated: readonly string[],
  priorOmittedRelated: number,
  initialOmittedDocs: boolean,
  allowCondense: boolean,
): string {
  const noteReserve = 160;
  let omittedDocs = initialOmittedDocs;
  const relatedHeader = '\n\n// --- Related Types ---\n';
  const keptRelated: string[] = [];
  let usedBytes =
    utf8Bytes(primaryText) + (dedupedRelated.length > 0 ? utf8Bytes(relatedHeader) : 0);
  const budgetForRelated = HARD_TEXT_BUDGET_BYTES - noteReserve;

  for (const rel of dedupedRelated) {
    let candidate = rel;
    const sepBytes = keptRelated.length > 0 ? 2 : 0;
    if (allowCondense && usedBytes + sepBytes + utf8Bytes(candidate) > budgetForRelated) {
      const condensed = condenseMultiLineJsDoc(candidate);
      if (utf8Bytes(condensed) < utf8Bytes(candidate)) {
        candidate = condensed;
        omittedDocs = true;
      }
    }
    if (allowCondense && usedBytes + sepBytes + utf8Bytes(candidate) > budgetForRelated) {
      const packed = packDeclarationWhitespace(candidate, 110);
      if (utf8Bytes(packed) < utf8Bytes(candidate)) {
        candidate = packed;
      }
    }
    const addition = sepBytes + utf8Bytes(candidate);
    if (usedBytes + addition > budgetForRelated) continue;
    keptRelated.push(candidate);
    usedBytes += addition;
  }

  const omittedCount = priorOmittedRelated + (dedupedRelated.length - keptRelated.length);
  const parts = [primaryText];
  if (keptRelated.length > 0) {
    parts.push(`// --- Related Types ---\n${keptRelated.join('\n\n')}`);
  }
  const note = formatBatchOmissionNote(omittedCount, omittedDocs);
  if (note !== undefined) {
    const candidate = [...parts, note].join('\n\n');
    if (utf8Bytes(candidate) <= HARD_TEXT_BUDGET_BYTES) return candidate;
  }
  const joined = parts.join('\n\n');
  return utf8Bytes(joined) <= HARD_TEXT_BUDGET_BYTES
    ? joined
    : clipToUtf8Bytes(joined, HARD_TEXT_BUDGET_BYTES);
}

function formatBatchItemError(label: string, error: unknown): string {
  if (error !== null && typeof error === 'object') {
    const code = Reflect.get(error, 'code');
    const hint = Reflect.get(error, 'hint');
    if (typeof code === 'string' && typeof hint === 'string') {
      return `// [${label}] ${code}: ${hint}`;
    }
  }
  return `// [${label}] ${JSON.stringify(error)}`;
}

function formatBatchOutput(v: Record<string, unknown>): string {
  const results = v.results as readonly Record<string, unknown>[];
  const expanded = v.expanded === true;
  const priorOmittedRelated = typeof v.omittedRelatedCount === 'number' ? v.omittedRelatedCount : 0;
  const priorOmittedDocs = v.omittedDocs === true;
  const primarySections: string[] = [];
  const labels: string[] = [];
  const primaryDecls = new Set<string>();
  const relatedCandidates: string[] = [];
  const seenRelated = new Set<string>();

  for (let i = 0; i < results.length; i++) {
    const item = results[i] as Record<string, unknown>;
    labels.push(batchItemLabel(item, i));
    if (item.error !== undefined) {
      primarySections.push(formatBatchItemError(String(item.query ?? item.wgsl ?? ''), item.error));
      continue;
    }
    if (typeof item.wgsl === 'string' && Array.isArray(item.matches)) {
      primarySections.push(
        (item.matches as readonly WgslContractEntry[]).map(formatWgslMatch).join('\n\n'),
      );
      continue;
    }
    if (Array.isArray(item.matches)) {
      const matches = item.matches as readonly ResolvedSymbol[];
      primarySections.push(
        matches.flatMap((m) => formatResolvedSymbolBlocks(m, false)).join('\n\n'),
      );
      for (const m of matches) {
        primaryDecls.add(m.declaration.trim());
        for (const rel of m.relatedTypes ?? []) {
          const normalized = rel.trim();
          if (normalized.length > 0 && !seenRelated.has(normalized)) {
            seenRelated.add(normalized);
            relatedCandidates.push(rel);
          }
        }
      }
      continue;
    }
    primarySections.push(formatApiInspectOutput(item));
  }

  const dedupedRelated = relatedCandidates.filter((rel) => !primaryDecls.has(rel.trim()));
  if (expanded) {
    const primaryText = primarySections.join('\n\n---\n\n');
    const fullExpanded =
      dedupedRelated.length === 0
        ? primaryText
        : `${primaryText}\n\n// --- Related Types ---\n${dedupedRelated.join('\n\n')}`;
    if (utf8Bytes(fullExpanded) <= HARD_TEXT_BUDGET_BYTES) {
      return fullExpanded;
    }
    if (utf8Bytes(primaryText) <= HARD_TEXT_BUDGET_BYTES) {
      return appendRelatedWithinBudget(
        primaryText,
        dedupedRelated,
        priorOmittedRelated,
        priorOmittedDocs,
        false,
      );
    }
    return fitSectionsToByteBudget(
      primarySections,
      labels,
      '\n\n---\n\n',
      HARD_TEXT_BUDGET_BYTES,
      false,
    ).text;
  }

  const noteReserve = 160;
  const compacted = compactBatchPrimaryText(primarySections, HARD_TEXT_BUDGET_BYTES - noteReserve);
  if (utf8Bytes(compacted.text) > HARD_TEXT_BUDGET_BYTES) {
    return fitSectionsToByteBudget(
      compacted.sections,
      labels,
      compacted.separator,
      HARD_TEXT_BUDGET_BYTES,
      compacted.hoisted,
    ).text;
  }
  return appendRelatedWithinBudget(
    compacted.text,
    dedupedRelated,
    priorOmittedRelated,
    priorOmittedDocs || compacted.compactedDocs,
    true,
  );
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

function formatCombinedQueryAndSearch(v: Record<string, unknown>): string {
  const queryResult = v.queryResult;
  const queryText =
    queryResult !== null &&
    typeof queryResult === 'object' &&
    Reflect.get(queryResult, 'error') !== undefined
      ? formatBatchItemError(
          String(Reflect.get(queryResult, 'query') ?? v.query ?? ''),
          Reflect.get(queryResult, 'error'),
        )
      : formatApiInspectOutput(queryResult);
  const searchResult = v.searchResult;
  const searchText =
    searchResult !== null &&
    typeof searchResult === 'object' &&
    Reflect.get(searchResult, 'error') !== undefined
      ? formatBatchItemError(
          String(Reflect.get(searchResult, 'search') ?? ''),
          Reflect.get(searchResult, 'error'),
        )
      : formatApiInspectOutput(searchResult);
  const separator = '\n\n---\n\n';
  const combined = `${queryText}${separator}${searchText}`;
  if (utf8Bytes(combined) <= HARD_TEXT_BUDGET_BYTES) return combined;
  const budget = HARD_TEXT_BUDGET_BYTES - utf8Bytes(separator);
  const maxSearchBytes = Math.min(utf8Bytes(searchText), Math.floor(budget * 0.4));
  const clippedSearch = clipToUtf8Bytes(searchText, Math.max(128, maxSearchBytes));
  const remainingForQuery = Math.max(128, budget - utf8Bytes(clippedSearch));
  const clippedQuery = clipToUtf8Bytes(queryText, remainingForQuery);
  return `${clippedQuery}${separator}${clippedSearch}`;
}

export function formatApiInspectOutput(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  const v = value as Record<string, unknown>;
  if (v.queryResult !== undefined && v.searchResult !== undefined) {
    return formatCombinedQueryAndSearch(v);
  }
  if (v.batch === true && Array.isArray(v.results)) {
    return formatBatchOutput(v);
  }
  if (v.wgslList === true && Array.isArray(v.modules)) return formatWgslModuleList(v);
  if (typeof v.wgsl === 'string' && Array.isArray(v.matches)) {
    return (v.matches as readonly WgslContractEntry[]).map(formatWgslMatch).join('\n\n');
  }
  if (Array.isArray(v.facades)) return formatFacadeList(v);
  if (Array.isArray(v.symbols) && typeof v.importPath === 'string') return formatFacadeSymbols(v);
  if (typeof v.search === 'string' && Array.isArray(v.matches)) return formatSearchMatches(v);
  if (Array.isArray(v.matches)) {
    const compactSingle = v.expanded !== true && v.docs !== true;
    return (v.matches as readonly ResolvedSymbol[])
      .flatMap((m) => formatResolvedSymbolBlocks(m, true, compactSingle))
      .join('\n\n');
  }
  return JSON.stringify(value);
}
