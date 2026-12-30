import {
  type AnalyzeTarget,
  MODULARITY_MRI_SCHEMA_VERSION,
  type ModularityBudgetResult,
  type ModularityBudgetSpec,
  type ModularityMriReport,
  type MriArchitectureReport,
  type MriCapabilityEntry,
  type MriCategory,
  type MriCategorySummary,
  type MriFallbackPeerGroup,
  type MriFileEntry,
  type MriModuleContribution,
  type MriPackageEntry,
  type MriPackageKind,
  type MriProjectInfo,
  type MriPullChain,
  type MriRuntimeReport,
  type MriWasmFileReport,
} from './types.js';

/** Observed module dependency record collected from a bundler graph. */
export interface ObservedModuleRecord {
  readonly id: string;
  readonly importedIds: readonly string[];
  readonly dynamicallyImportedIds: readonly string[];
  readonly isEntry: boolean;
}

/** Chunk-to-module byte breakdown collected during bundle emission. */
export interface BundleChunkRecord {
  readonly fileName: string;
  readonly isEntry: boolean;
  readonly modules: readonly { readonly id: string; readonly renderedLength: number }[];
  readonly emittedPluginIds?: readonly string[];
}

/** Input payload consumed by {@link buildModularityMriReport}. */
export interface BuildModularityMriInput {
  readonly project: MriProjectInfo;
  readonly target: AnalyzeTarget;
  readonly files: readonly MriFileEntry[];
  readonly wasm: readonly MriWasmFileReport[];
  readonly modules: readonly ObservedModuleRecord[];
  readonly chunks: readonly BundleChunkRecord[];
  readonly knownEnginePackages: readonly string[];
  readonly runtime?: MriRuntimeReport;
  readonly architecture?: MriArchitectureReport;
  readonly generatedAt?: string;
}

interface CapabilityDefinition {
  readonly id: string;
  readonly displayName: string;
  readonly group: string;
  readonly patterns: readonly RegExp[];
}

const ALL_CATEGORIES: readonly MriCategory[] = [
  'js',
  'wasm',
  'asset',
  'shader',
  'font',
  'html',
  'other',
];

const DUPLICATE_HEAVY_MODULE_BYTES = 100_000;
const HEAVY_FILE_STEM_PATTERN = /(?:rapier-simd|rapier|naga|basis_transcoder|draco_decoder)/i;
const HASHED_SUFFIX_PATTERN = /-[A-Za-z0-9_-]{8}(?=\.(?:mjs|js|wasm)$)/;

/** Closed catalog of fine-grained capabilities tracked by modularity MRI reports. */
export const FINE_CAPABILITIES: readonly CapabilityDefinition[] = [
  {
    id: 'ssao',
    displayName: 'SSAO / GTAO',
    group: 'lighting',
    patterns: [/\/(?:ssao|gtao)(?:[-_/]|$|\.)/i],
  },
  {
    id: 'dynamic-gi',
    displayName: 'Hardware Ray Traced GI',
    group: 'lighting',
    patterns: [
      /\/(?:hybrid-?gi|hwrt|ray-?query|radiance-?cache|surface-?cache|global-?illumination)(?:[-_/]|$|\.)/i,
    ],
  },
  {
    id: 'temporal-upscaler',
    displayName: 'Temporal Upsampling (Temporal Upscaler / TAA)',
    group: 'anti-aliasing',
    patterns: [/\/(?:temporal-?upscaler|taa)(?:[-_/]|$|\.)/i],
  },
  {
    id: 'vsm',
    displayName: 'Virtual Shadow Maps',
    group: 'shadows',
    patterns: [/\/(?:vsm|virtual-?shadow)(?:[-_/]|$|\.)/i],
  },
  {
    id: 'cluster-lod',
    displayName: 'Cluster LOD / Meshlets',
    group: 'geometry',
    patterns: [/\/(?:cluster-?lod|virtual-?geom|meshlet)(?:[-_/]|$|\.)/i],
  },
  {
    id: 'modeling',
    displayName: 'Procedural Modeling',
    group: 'geometry',
    patterns: [/\/(?:engine-)?modeling(?:-kernel)?(?:[-_/]|$|\.)/i],
  },
  {
    id: 'vis-buffer',
    displayName: 'Visibility Buffer',
    group: 'geometry',
    patterns: [/\/(?:vis-?buffer|visibility-?buffer)(?:[-_/]|$|\.)/i],
  },
  {
    id: 'volumetric-fog',
    displayName: 'Volumetric Fog',
    group: 'atmosphere',
    patterns: [/\/volumetric-?fog(?:[-_/]|$|\.)/i, /\/fog[-_/]volumetric/i],
  },
  {
    id: 'clouds',
    displayName: 'Volumetric Clouds',
    group: 'atmosphere',
    patterns: [/\/(?:volumetric-?)?clouds?(?:[-_/]|$|\.)/i],
  },
  {
    id: 'dof',
    displayName: 'Depth of Field',
    group: 'post-process',
    patterns: [/\/(?:dof|depth-?of-?field)(?:[-_/]|$|\.)/i],
  },
  {
    id: 'ssr',
    displayName: 'Screen-Space Reflections',
    group: 'reflections',
    patterns: [/\/ssr(?:[-_/]|$|\.)/i, /screen-?space-?reflection/i],
  },
  {
    id: 'bloom',
    displayName: 'Bloom',
    group: 'post-process',
    patterns: [/\/bloom(?:[-_/]|$|\.)/i],
  },
  {
    id: 'motion-blur',
    displayName: 'Motion Blur',
    group: 'post-process',
    patterns: [/\/motion-?blur(?:[-_/]|$|\.)/i],
  },
  {
    id: 'outline',
    displayName: 'Outline',
    group: 'post-process',
    patterns: [/\/outline(?:[-_/]|$|\.)/i],
  },
  {
    id: 'planar-reflection',
    displayName: 'Planar Reflections',
    group: 'reflections',
    patterns: [/\/planar-?reflection(?:[-_/]|$|\.)/i],
  },
  {
    id: 'decals',
    displayName: 'Decals',
    group: 'rendering',
    patterns: [/\/decals?(?:[-_/]|$|\.)/i],
  },
  {
    id: 'capsule-shadow',
    displayName: 'Capsule Shadows',
    group: 'shadows',
    patterns: [/\/capsule-?shadow(?:[-_/]|$|\.)/i],
  },
  {
    id: 'sss',
    displayName: 'Subsurface Scattering',
    group: 'materials',
    patterns: [/\/(?:sss|subsurface)(?:[-_/]|$|\.)/i],
  },
  {
    id: 'light-shafts',
    displayName: 'Light Shafts',
    group: 'atmosphere',
    patterns: [/\/light-?shafts?(?:[-_/]|$|\.)/i, /\/god-?rays?(?:[-_/]|$|\.)/i],
  },
  {
    id: 'oit',
    displayName: 'Order-Independent Transparency',
    group: 'transparency',
    patterns: [/\/(?:oit|order-?independent)(?:[-_/]|$|\.)/i],
  },
  {
    id: 'water',
    displayName: 'Water / Ocean FFT',
    group: 'environment',
    patterns: [/\/(?:engine-)?water(?:[-_/]|$|\.)/i, /ocean-?fft/i],
  },
  {
    id: 'terrain',
    displayName: 'Terrain',
    group: 'environment',
    patterns: [/\/(?:engine-)?terrain(?:[-_/]|$|\.)/i],
  },
  {
    id: 'audio',
    displayName: 'Audio',
    group: 'subsystem',
    patterns: [/\/(?:engine-)?audio(?:[-_/]|$|\.)/i],
  },
  {
    id: 'physics',
    displayName: 'Physics / Rapier',
    group: 'subsystem',
    patterns: [/\/(?:engine-)?physics(?:-rapier3d)?(?:[-_/]|$|\.)/i, /rapier/i],
  },
  {
    id: 'ui',
    displayName: 'UI Runtime',
    group: 'subsystem',
    patterns: [
      /\/(?:engine-)?ui(?:-blitz)?(?:[-_/]|$|\.)/i,
      /node_modules\/(?:css-tree|parse5)\//i,
    ],
  },
  {
    id: 'vfx',
    displayName: 'VFX',
    group: 'subsystem',
    patterns: [/\/(?:engine-)?vfx(?:-compiler)?(?:[-_/]|$|\.)/i],
  },
  {
    id: 'animation',
    displayName: 'Animation',
    group: 'subsystem',
    patterns: [/\/(?:engine-)?animation(?:[-_/]|$|\.)/i],
  },
  {
    id: 'input',
    displayName: 'Input',
    group: 'subsystem',
    patterns: [/\/(?:engine-)?input(?:[-_/]|$|\.)/i],
  },
  {
    id: 'profiler',
    displayName: 'Profiler',
    group: 'diagnostics',
    patterns: [/\/(?:engine-)?profiler(?:[-_/]|$|\.)/i],
  },
  {
    id: 'rhi-debug',
    displayName: 'RHI Debug',
    group: 'diagnostics',
    patterns: [/\/(?:engine-)?rhi-?debug(?:[-_/]|$|\.)/i],
  },
];

function normalizePath(raw: string): string {
  return raw.replace(/\\/g, '/');
}

function stripQueryAndHash(id: string): string {
  const index = id.indexOf('?');
  return index >= 0 ? id.slice(0, index) : id;
}

function sanitizeVirtualHop(raw: string, projectRoot: string): string {
  const labeled = raw.startsWith('virtual:') ? raw : `virtual:${raw}`;
  const qIndex = labeled.indexOf('?');
  if (qIndex < 0) return labeled;
  const base = labeled.slice(0, qIndex);
  const rootNorm = normalizePath(projectRoot).replace(/\/+$/, '');
  try {
    const params = new URLSearchParams(labeled.slice(qIndex + 1));
    const cleaned: string[] = [];
    for (const [k, v] of params) {
      let value = normalizePath(v);
      if (rootNorm.length > 0) value = value.replaceAll(`${rootNorm}/`, '');
      value = value.replace(/\/(?:Users|home|tmp|var|private)\/[^"',\]\s]+/g, (segment) => {
        const pkgIdx = segment.lastIndexOf('/packages/');
        if (pkgIdx >= 0) return segment.slice(pkgIdx + 1);
        const nmIdx = segment.lastIndexOf('/node_modules/');
        if (nmIdx >= 0) return segment.slice(nmIdx + '/node_modules/'.length);
        return segment.split('/').filter(Boolean).slice(-2).join('/');
      });
      cleaned.push(`${k}=${value}`);
    }
    return cleaned.length > 0 ? `${base}?${cleaned.join('&')}` : base;
  } catch {
    return base;
  }
}

export function formatHop(rawId: string, projectRoot: string): string {
  if (rawId.startsWith('\0')) return sanitizeVirtualHop(rawId.slice(1), projectRoot);
  const normalized = normalizePath(rawId);
  const rootPrefix = `${normalizePath(projectRoot).replace(/\/+$/, '')}/`;
  const nmIndex = normalized.lastIndexOf('/node_modules/');
  if (nmIndex >= 0) {
    return normalized.slice(nmIndex + '/node_modules/'.length);
  }
  if (normalized.startsWith(rootPrefix)) {
    return normalized.slice(rootPrefix.length);
  }
  const pkgIndex = normalized.lastIndexOf('/packages/');
  if (pkgIndex >= 0) {
    return normalized.slice(pkgIndex + 1);
  }
  return normalized;
}

function classifyModuleOwner(
  rawId: string,
  projectRoot: string,
  knownEngineSet: ReadonlySet<string>,
): { readonly name: string; readonly kind: MriPackageKind } {
  if (rawId.startsWith('\0')) {
    const stripped = rawId.slice(1).replace(/^virtual:/, '');
    const label = stripped.split(/[/:]/)[0];
    return { name: label && label.length > 0 ? label : 'virtual', kind: 'virtual' };
  }
  const cleaned = normalizePath(stripQueryAndHash(rawId));
  const nmIndex = cleaned.lastIndexOf('/node_modules/');
  if (nmIndex >= 0) {
    const afterNm = cleaned.slice(nmIndex + '/node_modules/'.length);
    const nmMatch = /^(@[^/]+\/[^/]+|[^/]+)(?:\/|$)/.exec(afterNm);
    if (nmMatch?.[1]) {
      const pkgName = nmMatch[1];
      const kind: MriPackageKind =
        pkgName.startsWith('@forgeax/engine') || knownEngineSet.has(pkgName) ? 'engine' : 'npm';
      return { name: pkgName, kind };
    }
  }

  const rootPrefix = `${normalizePath(projectRoot).replace(/\/+$/, '')}/`;
  if (!cleaned.startsWith(rootPrefix)) {
    const pkgDirMatch = /\/packages\/([^/]+)\//.exec(cleaned);
    if (pkgDirMatch?.[1]) {
      const dir = pkgDirMatch[1];
      const engineName = dir === 'engine' ? '@forgeax/engine' : `@forgeax/engine-${dir}`;
      if (knownEngineSet.has(engineName)) {
        return { name: engineName, kind: 'engine' };
      }
      const modelingName = `@forgeax/${dir}`;
      if (knownEngineSet.has(modelingName)) {
        return { name: modelingName, kind: 'engine' };
      }
    }
  }

  return { name: '<project>', kind: 'project' };
}

function enqueueNeighbors(
  nextIds: readonly string[],
  current: string,
  dynamic: boolean,
  visited: Set<string>,
  parent: Map<string, { readonly prev: string; readonly dynamic: boolean }>,
  queue: string[],
): void {
  for (const next of nextIds) {
    if (visited.has(next)) continue;
    visited.add(next);
    parent.set(next, { prev: current, dynamic });
    queue.push(next);
  }
}

function reconstructPullPath(
  matched: string,
  parent: ReadonlyMap<string, { readonly prev: string; readonly dynamic: boolean }>,
): { readonly rawPath: readonly string[]; readonly dynamic: boolean } {
  const rawPath: string[] = [matched];
  let dynamic = false;
  let cursor = matched;
  for (let edge = parent.get(cursor); edge !== undefined; edge = parent.get(cursor)) {
    if (edge.dynamic) dynamic = true;
    rawPath.push(edge.prev);
    cursor = edge.prev;
  }
  rawPath.reverse();
  return { rawPath, dynamic };
}

function buildPullChain(
  modules: readonly ObservedModuleRecord[],
  targetIds: ReadonlySet<string>,
  targetLabel: string,
  projectRoot: string,
): MriPullChain | undefined {
  if (targetIds.size === 0 || modules.length === 0) return undefined;
  const byId = new Map<string, ObservedModuleRecord>();
  const visited = new Set<string>();
  const queue: string[] = [];
  for (const mod of modules) {
    byId.set(mod.id, mod);
    if (mod.isEntry && !visited.has(mod.id)) {
      visited.add(mod.id);
      queue.push(mod.id);
    }
  }
  if (queue.length === 0) return undefined;

  const parent = new Map<string, { readonly prev: string; readonly dynamic: boolean }>();
  let matched: string | undefined;
  for (let head = 0; head < queue.length; head += 1) {
    const current = queue[head];
    if (current === undefined) break;
    if (targetIds.has(current)) {
      matched = current;
      break;
    }
    const record = byId.get(current);
    if (!record) continue;
    // Explore static imports before dynamic imports so ties prefer static pull chains.
    enqueueNeighbors(record.importedIds, current, false, visited, parent, queue);
    enqueueNeighbors(record.dynamicallyImportedIds, current, true, visited, parent, queue);
  }
  if (matched === undefined) return undefined;

  const { rawPath, dynamic } = reconstructPullPath(matched, parent);
  const hops = rawPath.map((id) => formatHop(id, projectRoot));
  return {
    target: targetLabel,
    entry: hops[0] ?? targetLabel,
    hops,
    dynamic,
  };
}

function buildCategorySummary(files: readonly MriFileEntry[]): {
  readonly byCategory: Record<MriCategory, MriCategorySummary>;
  readonly totalRawBytes: number;
  readonly totalGzipBytes: number;
} {
  const byCategory = Object.fromEntries(
    ALL_CATEGORIES.map((category) => [category, { files: 0, rawBytes: 0, gzipBytes: 0 }]),
  ) as Record<MriCategory, { files: number; rawBytes: number; gzipBytes: number }>;

  let totalRawBytes = 0;
  let totalGzipBytes = 0;
  for (const file of files) {
    const bucket = byCategory[file.category];
    bucket.files += 1;
    bucket.rawBytes += file.rawBytes;
    bucket.gzipBytes += file.gzipBytes;
    totalRawBytes += file.rawBytes;
    totalGzipBytes += file.gzipBytes;
  }
  return { byCategory, totalRawBytes, totalGzipBytes };
}

function enrichFilesWithTopModules(
  files: readonly MriFileEntry[],
  chunks: readonly BundleChunkRecord[],
  projectRoot: string,
): readonly MriFileEntry[] {
  const chunkByFile = new Map<string, BundleChunkRecord>();
  for (const chunk of chunks) {
    chunkByFile.set(normalizePath(chunk.fileName), chunk);
  }
  return files.map((file) => {
    const chunk = chunkByFile.get(normalizePath(file.path));
    if (!chunk) return file;
    const topModules: MriModuleContribution[] =
      file.topModules !== undefined
        ? [...file.topModules]
        : [...chunk.modules]
            .filter((mod) => mod.renderedLength > 0)
            .sort((a, b) => b.renderedLength - a.renderedLength || a.id.localeCompare(b.id))
            .slice(0, 5)
            .map((mod) => ({ id: formatHop(mod.id, projectRoot), rawBytes: mod.renderedLength }));
    return {
      ...file,
      ...(file.isEntry !== undefined || chunk.isEntry
        ? { isEntry: file.isEntry ?? chunk.isEntry }
        : {}),
      ...(topModules.length > 0 ? { topModules } : {}),
    };
  });
}

function normalizedBasenameStem(path: string): string {
  const base = normalizePath(path).split('/').pop() ?? path;
  return base.replace(HASHED_SUFFIX_PATTERN, '');
}

const WASM_FALLBACK_FAMILIES: readonly {
  readonly pattern: RegExp;
  readonly fallbackGroup: string;
  readonly stem: string;
}[] = [
  {
    pattern: /^render_wasm(?:_(?:webgpu|webgl2|composer))?_bg\.wasm$/i,
    fallbackGroup: 'forgeax.kernel.render-wasm',
    stem: 'render_wasm_bg.wasm',
  },
  {
    pattern: /^rapier(?:-simd)?(?:_bg)?\.wasm$/i,
    fallbackGroup: 'forgeax.physics.rapier-wasm',
    stem: 'rapier.wasm',
  },
];

function stripCompressionSuffix(path: string): string {
  return path.replace(/\.(?:br|gz)$/i, '');
}

function classifyWasmPeerFamily(
  peers: readonly MriFileEntry[],
  fallbackGroup: string,
  stem: string,
  warnings: string[],
  fallbackPeers: MriFallbackPeerGroup[],
): void {
  if (peers.length < 2) return;
  const bySize = new Map<number, MriFileEntry[]>();
  for (const peer of peers) {
    const group = bySize.get(peer.rawBytes) ?? [];
    group.push(peer);
    bySize.set(peer.rawBytes, group);
  }
  for (const [size, sameSizePeers] of bySize) {
    if (sameSizePeers.length < 2) continue;
    warnings.push(
      `Duplicate WASM artifact "${stem}" (${size} B) emitted ${sameSizePeers.length} times: ${sameSizePeers
        .map((entry) => entry.path)
        .sort()
        .join(', ')}`,
    );
  }
  if (bySize.size >= 2) {
    fallbackPeers.push({
      fallbackGroup,
      stem,
      reason: 'fallback-peer',
      peers: [...peers]
        .sort((a, b) => a.path.localeCompare(b.path))
        .map((peer) => ({ path: peer.path, rawBytes: peer.rawBytes })),
    });
  }
}

function classifyWasmDuplicates(files: readonly MriFileEntry[]): {
  readonly warnings: readonly string[];
  readonly fallbackPeers: readonly MriFallbackPeerGroup[];
} {
  const warnings: string[] = [];
  const fallbackPeers: MriFallbackPeerGroup[] = [];
  const wasmByStem = new Map<string, MriFileEntry[]>();
  const peersByFamily = new Map<string, MriFileEntry[]>();

  for (const file of files) {
    if (file.category !== 'wasm') continue;
    const stem = normalizedBasenameStem(stripCompressionSuffix(file.path)).toLowerCase();
    const family = WASM_FALLBACK_FAMILIES.find((entry) => entry.pattern.test(stem));
    if (family) {
      const list = peersByFamily.get(family.fallbackGroup) ?? [];
      list.push(file);
      peersByFamily.set(family.fallbackGroup, list);
    } else {
      const list = wasmByStem.get(stem) ?? [];
      list.push(file);
      wasmByStem.set(stem, list);
    }
  }
  for (const [stem, entries] of wasmByStem) {
    if (entries.length < 2) continue;
    warnings.push(
      `Duplicate WASM artifact "${stem}" emitted ${entries.length} times: ${entries
        .map((entry) => entry.path)
        .sort()
        .join(', ')}`,
    );
  }
  for (const family of WASM_FALLBACK_FAMILIES) {
    const peers = peersByFamily.get(family.fallbackGroup);
    if (peers)
      classifyWasmPeerFamily(peers, family.fallbackGroup, family.stem, warnings, fallbackPeers);
  }
  return { warnings, fallbackPeers };
}

function detectDuplicateModuleWarnings(
  chunks: readonly BundleChunkRecord[],
  files: readonly MriFileEntry[],
): {
  readonly warnings: readonly string[];
  readonly fallbackPeers: readonly MriFallbackPeerGroup[];
} {
  const warnings = new Set<string>();
  const heavyModuleChunks = new Map<string, { chunks: Set<string>; maxBytes: number }>();

  for (const chunk of chunks) {
    for (const mod of chunk.modules) {
      if (mod.renderedLength < DUPLICATE_HEAVY_MODULE_BYTES) continue;
      const normalizedId = normalizePath(stripQueryAndHash(mod.id));
      const baseName = normalizedId.split('/').pop() ?? normalizedId;
      const key = HEAVY_FILE_STEM_PATTERN.test(baseName)
        ? `module:${baseName.toLowerCase()}`
        : `module:${normalizedId}`;
      let record = heavyModuleChunks.get(key);
      if (!record) {
        record = { chunks: new Set<string>(), maxBytes: 0 };
        heavyModuleChunks.set(key, record);
      }
      record.chunks.add(chunk.fileName);
      if (mod.renderedLength > record.maxBytes) record.maxBytes = mod.renderedLength;
    }
  }
  for (const [key, record] of heavyModuleChunks) {
    if (record.chunks.size < 2) continue;
    const label = key.slice('module:'.length);
    warnings.add(
      `Duplicate heavy module "${label}" (${record.maxBytes} B max) appears in ${record.chunks.size} chunks: ${[...record.chunks].sort().join(', ')}`,
    );
  }

  const wasmResult = classifyWasmDuplicates(files);
  for (const warning of wasmResult.warnings) warnings.add(warning);
  return { warnings: [...warnings].sort(), fallbackPeers: wasmResult.fallbackPeers };
}

function buildPackageEntries(
  input: BuildModularityMriInput,
  knownEngineSet: ReadonlySet<string>,
): readonly MriPackageEntry[] {
  const fileByPath = new Map<string, MriFileEntry>();
  for (const file of input.files) {
    fileByPath.set(normalizePath(file.path), file);
  }

  const acc = new Map<
    string,
    {
      kind: MriPackageKind;
      moduleIds: Set<string>;
      rawBytes: number;
      gzipBytesEst: number;
      chunks: Set<string>;
    }
  >();

  for (const chunk of input.chunks) {
    const file = fileByPath.get(normalizePath(chunk.fileName));
    const totalRendered = chunk.modules.reduce((sum, mod) => sum + mod.renderedLength, 0);
    for (const mod of chunk.modules) {
      const owner = classifyModuleOwner(mod.id, input.project.root, knownEngineSet);
      let entry = acc.get(owner.name);
      if (!entry) {
        entry = {
          kind: owner.kind,
          moduleIds: new Set<string>(),
          rawBytes: 0,
          gzipBytesEst: 0,
          chunks: new Set<string>(),
        };
        acc.set(owner.name, entry);
      }
      entry.moduleIds.add(mod.id);
      entry.rawBytes += mod.renderedLength;
      if (file && totalRendered > 0 && mod.renderedLength > 0) {
        entry.gzipBytesEst += (file.gzipBytes * mod.renderedLength) / totalRendered;
      }
      entry.chunks.add(chunk.fileName);
    }
  }

  for (const enginePkg of knownEngineSet) {
    if (!acc.has(enginePkg)) {
      acc.set(enginePkg, {
        kind: 'engine',
        moduleIds: new Set<string>(),
        rawBytes: 0,
        gzipBytesEst: 0,
        chunks: new Set<string>(),
      });
    }
  }

  const entries: MriPackageEntry[] = [];
  for (const [name, data] of acc) {
    const used = data.moduleIds.size > 0;
    const pullChain = used
      ? buildPullChain(input.modules, data.moduleIds, name, input.project.root)
      : undefined;
    entries.push({
      name,
      kind: data.kind,
      used,
      moduleCount: data.moduleIds.size,
      rawBytes: data.rawBytes,
      gzipBytesEst: Math.round(data.gzipBytesEst),
      chunks: [...data.chunks].sort(),
      ...(pullChain ? { pullChain } : {}),
    });
  }

  entries.sort((a, b) => {
    if (a.used !== b.used) return a.used ? -1 : 1;
    if (a.rawBytes !== b.rawBytes) return b.rawBytes - a.rawBytes;
    return a.name.localeCompare(b.name);
  });
  return entries;
}

function buildCapabilityEntries(input: BuildModularityMriInput): readonly MriCapabilityEntry[] {
  const entries: MriCapabilityEntry[] = [];
  const rootPrefix = `${normalizePath(input.project.root).replace(/\/+$/, '')}/`;
  const capabilityMatchPath = (rawId: string): string => {
    const normalized = normalizePath(stripQueryAndHash(rawId));
    return normalized.startsWith(rootPrefix)
      ? `/${normalized.slice(rootPrefix.length)}`
      : normalized;
  };

  for (const def of FINE_CAPABILITIES) {
    const matchedModuleIds = new Set<string>();
    const matchedFiles = new Set<string>();
    let rawBytes = 0;

    for (const chunk of input.chunks) {
      let chunkMatched = false;
      for (const mod of chunk.modules) {
        const matchPath = capabilityMatchPath(mod.id);
        if (def.patterns.some((pattern) => pattern.test(matchPath))) {
          matchedModuleIds.add(mod.id);
          rawBytes += mod.renderedLength;
          chunkMatched = true;
        }
      }
      if (chunkMatched) matchedFiles.add(chunk.fileName);
    }

    // Include standalone non-JS artifacts (for example `rapier.wasm`) matching the capability.
    for (const file of input.files) {
      if (file.category === 'js') continue;
      const normalized = `/${normalizePath(file.path)}`;
      if (def.patterns.some((pattern) => pattern.test(normalized))) {
        matchedFiles.add(file.path);
        rawBytes += file.rawBytes;
      }
    }

    const bundled = rawBytes > 0 && (matchedModuleIds.size > 0 || matchedFiles.size > 0);
    const pullChain =
      bundled && matchedModuleIds.size > 0
        ? buildPullChain(input.modules, matchedModuleIds, def.id, input.project.root)
        : undefined;

    entries.push({
      id: def.id,
      displayName: def.displayName,
      group: def.group,
      status: bundled ? 'bundled' : 'pruned',
      fileCount: bundled ? matchedFiles.size : 0,
      rawBytes,
      ...(pullChain ? { pullChain } : {}),
    });
  }

  return entries;
}

/** Build a complete `forgeax-modularity-mri/1` report from build outputs and graph metadata. */
export function buildModularityMriReport(input: BuildModularityMriInput): ModularityMriReport {
  const knownEngineSet = new Set(input.knownEnginePackages);
  const files = enrichFilesWithTopModules(input.files, input.chunks, input.project.root);
  const { byCategory, totalRawBytes, totalGzipBytes } = buildCategorySummary(files);
  const packages = buildPackageEntries(input, knownEngineSet);
  const capabilities = buildCapabilityEntries(input);
  const { warnings: duplicateModuleWarnings, fallbackPeers } = detectDuplicateModuleWarnings(
    input.chunks,
    files,
  );

  const enginePackages = packages.filter((pkg) => pkg.kind === 'engine');
  const enginePackagesUsed = enginePackages.filter((pkg) => pkg.used).length;
  const capabilitiesBundled = capabilities.filter((cap) => cap.status === 'bundled').length;

  return {
    schemaVersion: MODULARITY_MRI_SCHEMA_VERSION,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    project: input.project,
    target: input.target,
    summary: {
      totalFiles: files.length,
      totalRawBytes,
      totalGzipBytes,
      byCategory,
      enginePackagesTotal: enginePackages.length,
      enginePackagesUsed,
      enginePackagesUnused: enginePackages.length - enginePackagesUsed,
      capabilitiesBundled,
      capabilitiesPruned: capabilities.length - capabilitiesBundled,
      duplicateModuleWarnings,
      ...(fallbackPeers.length > 0 ? { fallbackPeers } : {}),
    },
    files,
    wasm: input.wasm,
    packages,
    capabilities,
    ...(input.runtime ? { runtime: input.runtime } : {}),
    ...(input.architecture ? { architecture: input.architecture } : {}),
  };
}

/** Evaluate a modularity MRI report against explicit byte, package, capability, and dedup budgets. */
export function checkModularityBudget(
  report: ModularityMriReport,
  spec: ModularityBudgetSpec,
): ModularityBudgetResult {
  const violations: string[] = [];

  if (spec.maxRawBytes !== undefined && report.summary.totalRawBytes > spec.maxRawBytes) {
    violations.push(
      `Total raw bytes ${report.summary.totalRawBytes} exceed maxRawBytes ${spec.maxRawBytes}`,
    );
  }
  if (spec.maxGzipBytes !== undefined && report.summary.totalGzipBytes > spec.maxGzipBytes) {
    violations.push(
      `Total gzip bytes ${report.summary.totalGzipBytes} exceed maxGzipBytes ${spec.maxGzipBytes}`,
    );
  }

  if (spec.forbidPackages && spec.forbidPackages.length > 0) {
    const usedPackages = new Set(report.packages.filter((pkg) => pkg.used).map((pkg) => pkg.name));
    for (const forbidden of spec.forbidPackages) {
      if (usedPackages.has(forbidden)) {
        violations.push(`Forbidden package bundled: ${forbidden}`);
      }
    }
  }

  if (spec.forbidCapabilities && spec.forbidCapabilities.length > 0) {
    const bundledCapabilities = new Set(
      report.capabilities.filter((cap) => cap.status === 'bundled').map((cap) => cap.id),
    );
    for (const forbidden of spec.forbidCapabilities) {
      if (bundledCapabilities.has(forbidden)) {
        violations.push(`Forbidden capability bundled: ${forbidden}`);
      }
    }
  }

  if (spec.noDuplicateWarnings && report.summary.duplicateModuleWarnings.length > 0) {
    for (const warning of report.summary.duplicateModuleWarnings) {
      violations.push(`Duplicate module warning: ${warning}`);
    }
  }

  return {
    ok: violations.length === 0,
    violations,
  };
}
