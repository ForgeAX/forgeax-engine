#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { digest, emitJson, requireFact, runCli } from './lib.mjs';

const execFileAsync = promisify(execFile);
const MIB = 1024 * 1024;
const MAX_EXEC_BUFFER = 64 * 1024 * 1024;

export const OWNERSHIP_BUCKETS = [
  { id: 'v8-external-backing', label: 'V8 ExternalBackingStore' },
  { id: 'wgpu-render-kernel', label: 'wgpu/RenderKernel' },
  { id: 'shader-naga-ir', label: 'Shader/Naga IR' },
  { id: 'hwrt', label: 'HWRT' },
  { id: 'canvas2d-image-decode', label: 'Canvas2D/ImageDecode' },
  { id: 'blitz-ui-vello', label: 'Blitz UI/Vello' },
  { id: 'allocator-reclaimable', label: 'Allocator Reclaimable' },
  { id: 'unattributed', label: 'Unattributed' },
];

const BUCKET_RULES = [
  {
    id: 'hwrt',
    pattern:
      /\b(?:executor_rt|rt_indices|rt_face_normals|acceleration_structure|mtlaccelerationstructure|ray_query|ray_tracing|blas|tlas|bvh)\b/i,
  },
  {
    id: 'shader-naga-ir',
    pattern:
      /(?:naga::|naga_|create_shader_module|shadermodule|pipeline_cache|vkpipelinecache|compile_shader|wgsl|spirv|msl_out|hlsl_out|shader_ir)/i,
  },
  {
    id: 'canvas2d-image-decode',
    pattern:
      /(?:canvas2d|tiny_skia|vello_cpu|pixmap|imagebitmap|decode_image|image::|libpng|libjpeg|libwebp|ktx2|basis|zstd|swash|fontique|parley|glifo|shared_font|coregraphics|cg image|image decode)/i,
  },
  {
    id: 'blitz-ui-vello',
    pattern:
      /(?:ui_blitz|blitz_dom|blitz_paint|blitz_html|blitz_shell|stylo|style::|taffy|vello::|vello_encoding|vello_shaders|anyrender)/i,
  },
  {
    id: 'v8-external-backing',
    pattern:
      /(?:v8::|arraybufferallocator|backing_store|backingstore|externalbackingstore|js jit|webkit malloc|v8_isolate|v8_platform|dalvik heap)/i,
  },
  {
    id: 'wgpu-render-kernel',
    pattern:
      /(?:wgpu_core|wgpu_hal|wgpu::|kernel_wgpu|render_kernel|forgeax_render|ioaccelerator|iosurface|iokit|mtl(?:device|buffer|texture|heap)|metal|egl mtrack|gl mtrack|gfx dev|vkdevice|vulkan|d3d12|dx12|staging_pool|buffer_pool|command_encoder)/i,
  },
  {
    id: 'allocator-reclaimable',
    pattern:
      /(?:reclaimable|purgeable|madv_free|malloc_reclaim|scudo_purge|jemalloc_purge|mimalloc_purge|swappss|swap pss)/i,
  },
];

const UNIT_MULTIPLIERS = {
  b: 1,
  bytes: 1,
  k: 1024,
  kb: 1024,
  kib: 1024,
  m: 1024 ** 2,
  mb: 1024 ** 2,
  mib: 1024 ** 2,
  g: 1024 ** 3,
  gb: 1024 ** 3,
  gib: 1024 ** 3,
  t: 1024 ** 4,
  tb: 1024 ** 4,
  tib: 1024 ** 4,
};

export function parseSizeBytes(token) {
  if (typeof token !== 'string') return null;
  const trimmed = token.trim().replaceAll(',', '');
  if (!trimmed || trimmed === '-' || trimmed === '0B') return trimmed === '0B' ? 0 : null;
  const match = trimmed.match(/^([0-9]+(?:\.[0-9]+)?)\s*([a-zA-Z]+)?$/);
  if (!match) return null;
  const numeric = Number(match[1]);
  if (!Number.isFinite(numeric)) return null;
  const unitKey = (match[2] ?? 'b').toLowerCase();
  const scale = UNIT_MULTIPLIERS[unitKey];
  return scale === undefined ? null : Math.round(numeric * scale);
}

function roundMiB(bytes) {
  return bytes === null ? null : Math.round((bytes / MIB) * 1000) / 1000;
}

export function classifyOwner(text) {
  const value = String(text ?? '');
  for (const rule of BUCKET_RULES) {
    if (rule.pattern.test(value)) return rule.id;
  }
  return 'unattributed';
}

export function detectCaptureFormat(text) {
  const sample = String(text ?? '').slice(0, 4096);
  if (
    /\*\*\s*MEMINFO in pid\s+\d+/i.test(sample) ||
    /Applications Memory Usage \(in Kilobytes\)/i.test(sample)
  ) {
    return 'android-meminfo';
  }
  if (
    /Call graph:|malloc_history|Total number in stack|^\s*[+!|: ]*\d+\s+\([0-9.]+[KMGT]?B?\)/m.test(
      sample,
    )
  ) {
    return 'malloc-history';
  }
  if (/REGION TYPE\s+START|REGION TYPE\s+VIRTUAL\s+RESIDENT/i.test(sample)) {
    return 'vmmap';
  }
  if (
    /phys_footprint|jetsam|memoryStatus|"bug_type"\s*:\s*"298"/i.test(sample) &&
    !/Dirty\s+Clean\s+Reclaimable/i.test(sample)
  ) {
    return 'ios-jetsam';
  }
  if (/Dirty\s+Clean\s+Reclaimable|VM Regions|Auxiliary Data|phys_footprint/i.test(sample)) {
    return 'footprint';
  }
  return 'unknown';
}

export function parseVmmapSummary(text) {
  const regions = [];
  let inTable = false;
  let total = null;
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!inTable) {
      if (/^REGION TYPE\s+VIRTUAL\s+RESIDENT/i.test(line)) inTable = true;
      continue;
    }
    if (!line || /^[=]+$/.test(line)) continue;
    if (/^TOTAL\b/i.test(line)) {
      const parsed = parseVmmapRow(line);
      if (parsed && !line.includes('minus reserved')) total = parsed;
      continue;
    }
    const row = parseVmmapRow(line);
    if (row) regions.push(row);
  }
  const totalDirtyBytes = total?.dirtyBytes ?? sumBy(regions, (r) => r.dirtyBytes);
  const totalResidentBytes = total?.residentBytes ?? sumBy(regions, (r) => r.residentBytes);
  const totalVirtualBytes = total?.virtualBytes ?? sumBy(regions, (r) => r.virtualBytes);
  return {
    format: 'vmmap',
    regions,
    totals: {
      virtualBytes: totalVirtualBytes,
      residentBytes: totalResidentBytes,
      dirtyBytes: totalDirtyBytes,
      swappedBytes: total?.swappedBytes ?? sumBy(regions, (r) => r.swappedBytes),
      dirtyMiB: roundMiB(totalDirtyBytes),
      residentMiB: roundMiB(totalResidentBytes),
    },
  };
}

function parseVmmapRow(line) {
  const match = line.match(
    /^(.+?)\s+([0-9.]+[KMGTP]?B?)\s+([0-9.]+[KMGTP]?B?)\s+([0-9.]+[KMGTP]?B?)\s+([0-9.]+[KMGTP]?B?)\s+(\d+)/,
  );
  if (!match) return null;
  const virtualBytes = parseSizeBytes(match[2]);
  const residentBytes = parseSizeBytes(match[3]);
  const dirtyBytes = parseSizeBytes(match[4]);
  const swappedBytes = parseSizeBytes(match[5]);
  if (dirtyBytes === null || residentBytes === null) return null;
  return {
    regionType: match[1].trim(),
    virtualBytes: virtualBytes ?? 0,
    residentBytes,
    dirtyBytes,
    swappedBytes: swappedBytes ?? 0,
    allocationCount: Number(match[6]),
    isMalloc: /^MALLOC(?:[_ (]|$)/i.test(match[1].trim()),
  };
}

export function parseFootprintWide(text) {
  const categories = [];
  let physFootprintBytes = null;
  let dirtyTotalBytes = 0;
  let cleanTotalBytes = 0;
  let reclaimableTotalBytes = 0;
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const fpMatch = line.match(/phys_footprint:\s*([0-9.]+\s*[KMGTP]?i?B)/i);
    if (fpMatch) {
      physFootprintBytes = parseSizeBytes(fpMatch[1]);
      continue;
    }
    const rowMatch = line.match(
      /^([A-Za-z0-9_./:+ -]+?)\s+([0-9.]+\s*[KMGTP]?i?B)\s+([0-9.]+\s*[KMGTP]?i?B)\s+([0-9.]+\s*[KMGTP]?i?B)\s+(\d+)$/,
    );
    if (!rowMatch) continue;
    const name = rowMatch[1].trim();
    if (/^(?:Category|Dirty|TOTAL)$/i.test(name)) continue;
    const dirtyBytes = parseSizeBytes(rowMatch[2]) ?? 0;
    const cleanBytes = parseSizeBytes(rowMatch[3]) ?? 0;
    const reclaimableBytes = parseSizeBytes(rowMatch[4]) ?? 0;
    dirtyTotalBytes += dirtyBytes;
    cleanTotalBytes += cleanBytes;
    reclaimableTotalBytes += reclaimableBytes;
    categories.push({
      category: name,
      dirtyBytes,
      cleanBytes,
      reclaimableBytes,
      regions: Number(rowMatch[5]),
      isMalloc: /^MALLOC(?:[_ (]|$)/i.test(name),
    });
  }
  const footprintBytes = physFootprintBytes ?? dirtyTotalBytes;
  return {
    format: 'footprint',
    categories,
    totals: {
      physFootprintBytes: footprintBytes,
      physFootprintMiB: roundMiB(footprintBytes),
      dirtyBytes: dirtyTotalBytes,
      cleanBytes: cleanTotalBytes,
      reclaimableBytes: reclaimableTotalBytes,
      reclaimableMiB: roundMiB(reclaimableTotalBytes),
    },
  };
}

export function parseMallocHistory(text, { top = 20 } = {}) {
  const nodes = parseCallTreeNodes(text);
  const leaves = extractMallocLeaves(nodes);
  const flatLeaves = leaves.length > 0 ? leaves : parseFlatAllocLines(text);
  const sorted = [...flatLeaves].sort(
    (a, b) => b.bytes - a.bytes || a.label.localeCompare(b.label),
  );
  const totalBytes = sumBy(sorted, (item) => item.bytes);
  const totalAllocations = sumBy(sorted, (item) => item.allocations);
  return {
    format: 'malloc-history',
    totalBytes,
    totalMiB: roundMiB(totalBytes),
    totalAllocations,
    entries: sorted,
    topStacks: sorted.slice(0, top).map((entry, index) => ({
      rank: index + 1,
      bucket: entry.bucket,
      label: entry.label,
      bytes: entry.bytes,
      mib: roundMiB(entry.bytes),
      allocations: entry.allocations,
      frames: entry.frames,
    })),
  };
}

function parseCallTreeNodes(text) {
  const nodes = [];
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const match = rawLine.match(
      /^([ \t+!|:]*?)(\d+)\s+\(([0-9.]+\s*[KMGTP]?i?B?)\)\s+(?:0x[0-9a-fA-F]+\s+)?(.+)$/,
    );
    if (!match) continue;
    const bytes = parseSizeBytes(match[3]);
    if (bytes === null) continue;
    nodes.push({
      depth: match[1].length,
      allocations: Number(match[2]),
      bytes,
      frame: match[4].trim(),
    });
  }
  return nodes;
}

function extractMallocLeaves(nodes) {
  const stack = [];
  const leaves = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    while (stack.length > 0 && stack[stack.length - 1].depth >= node.depth) stack.pop();
    stack.push(node);
    const next = nodes[i + 1];
    const isLeaf = next === undefined || next.depth <= node.depth;
    if (!isLeaf) continue;
    const frames = stack.map((item) => item.frame);
    const fullPath = frames.join(' <- ');
    const bucket = classifyOwner(fullPath);
    leaves.push({
      bucket,
      label: frames.slice(-3).join(' -> '),
      bytes: node.bytes,
      allocations: node.allocations,
      frames,
    });
  }
  return leaves;
}

function parseFlatAllocLines(text) {
  const grouped = new Map();
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const match = rawLine.match(
      /ALLOC\s+0x[0-9a-fA-F]+.*?\bsize[=:\s]+(\d+)\b.*?(?::|\|)\s*(.+)$/i,
    );
    if (!match) continue;
    const bytes = Number(match[1]);
    if (!Number.isFinite(bytes)) continue;
    const frames = match[2]
      .split(/\s*<-\s*|\s*\|\s*/)
      .map((item) => item.trim())
      .filter(Boolean);
    const key = frames.join(' <- ');
    const bucket = classifyOwner(key);
    const existing = grouped.get(key) ?? {
      bucket,
      label: frames.slice(0, 3).join(' -> ') || 'unknown',
      bytes: 0,
      allocations: 0,
      frames,
    };
    existing.bytes += bytes;
    existing.allocations += 1;
    grouped.set(key, existing);
  }
  return [...grouped.values()];
}

function classifyAndroidProcessRole(name) {
  if (/sandboxed_process|isolated|renderer/i.test(name)) return 'renderer';
  if (/gpu|surfaceflinger|composer/i.test(name)) return 'gpu';
  if (/webview|chrome/i.test(name)) return 'webview';
  if (name.includes(':')) return 'child';
  return 'main';
}

export function parseAndroidMeminfo(text) {
  const sections = String(text ?? '').split(/(?=\*\*\s*MEMINFO in pid\s+\d+)/i);
  const processes = [];
  for (const section of sections) {
    const header = section.match(/\*\*\s*MEMINFO in pid\s+(\d+)\s+\[([^\]]+)\]/i);
    if (!header) continue;
    processes.push(parseAndroidProcessSection(Number(header[1]), header[2].trim(), section));
  }
  const totals = {
    processCount: processes.length,
    pssBytes: sumBy(processes, (p) => p.pssBytes),
    privateDirtyBytes: sumBy(processes, (p) => p.privateDirtyBytes),
    swapPssBytes: sumBy(processes, (p) => p.swapPssBytes),
    nativeHeapBytes: sumBy(processes, (p) => p.nativeHeapBytes),
    dalvikHeapBytes: sumBy(processes, (p) => p.dalvikHeapBytes),
    graphicsBytes: sumBy(processes, (p) => p.graphicsBytes),
  };
  return {
    format: 'android-meminfo',
    processes,
    totals: {
      ...totals,
      pssMiB: roundMiB(totals.pssBytes),
      privateDirtyMiB: roundMiB(totals.privateDirtyBytes),
      swapPssMiB: roundMiB(totals.swapPssBytes),
      nativeHeapMiB: roundMiB(totals.nativeHeapBytes),
      graphicsMiB: roundMiB(totals.graphicsBytes),
    },
  };
}

function parseAndroidProcessSection(pid, name, section) {
  const rows = {};
  for (const rawLine of section.split(/\r?\n/)) {
    const match = rawLine.match(
      /^\s*(Native Heap|Dalvik Heap|EGL mtrack|GL mtrack|Gfx dev|Stack|Ashmem|Unknown|TOTAL(?:\s+PSS)?)\s+(\d+)(?:\s+(\d+))?(?:\s+(\d+))?(?:\s+(\d+))?/i,
    );
    if (!match) continue;
    const key = match[1].toLowerCase().replace(/\s+/g, ' ');
    if (key.startsWith('total') && rows.total) continue;
    const targetKey = key.startsWith('total') ? 'total' : key;
    rows[targetKey] = {
      pssBytes: Number(match[2]) * 1024,
      privateDirtyBytes: Number(match[3] ?? 0) * 1024,
      privateCleanBytes: Number(match[4] ?? 0) * 1024,
      swapPssBytes: Number(match[5] ?? 0) * 1024,
    };
  }
  const graphicsBytes =
    (rows['egl mtrack']?.pssBytes ?? 0) +
    (rows['gl mtrack']?.pssBytes ?? 0) +
    (rows['gfx dev']?.pssBytes ?? 0);
  const pssBytes = rows.total?.pssBytes ?? sumBy(Object.values(rows), (item) => item.pssBytes);
  const privateDirtyBytes = rows.total?.privateDirtyBytes ?? 0;
  const swapPssBytes = rows.total?.swapPssBytes ?? 0;
  const nativeHeapBytes = rows['native heap']?.pssBytes ?? 0;
  const dalvikHeapBytes = rows['dalvik heap']?.pssBytes ?? 0;
  return {
    pid,
    name,
    role: classifyAndroidProcessRole(name),
    pssBytes,
    pssMiB: roundMiB(pssBytes),
    privateDirtyBytes,
    privateDirtyMiB: roundMiB(privateDirtyBytes),
    swapPssBytes,
    swapPssMiB: roundMiB(swapPssBytes),
    nativeHeapBytes,
    nativeHeapMiB: roundMiB(nativeHeapBytes),
    dalvikHeapBytes,
    graphicsBytes,
    graphicsMiB: roundMiB(graphicsBytes),
    footprintMiB: null,
    jetsamLimitMiB: null,
    headroomMiB: null,
  };
}

export function parseIosJetsam(text) {
  const ipsResult = tryParseIpsJetsam(text);
  if (ipsResult) return ipsResult;
  return parseTextIosFootprint(text);
}

function normalizeIpsProcess(proc, pageSize) {
  const footprintBytes = Number(proc.rpages ?? 0) * pageSize;
  const limitBytes = resolveIpsLimitBytes(proc, pageSize);
  const headroomBytes = limitBytes === null ? null : limitBytes - footprintBytes;
  const isForeground = Array.isArray(proc.states) && proc.states.includes('frontmost');
  return {
    pid: proc.pid ?? null,
    name: String(proc.name ?? proc.uuid ?? 'unknown'),
    role: isForeground ? 'foreground' : 'background',
    pssMiB: null,
    privateDirtyMiB: null,
    swapPssMiB: null,
    nativeHeapMiB: null,
    graphicsMiB: null,
    footprintBytes,
    footprintMiB: roundMiB(footprintBytes),
    jetsamLimitBytes: limitBytes,
    jetsamLimitMiB: roundMiB(limitBytes),
    headroomBytes,
    headroomMiB: roundMiB(headroomBytes),
    reason: proc.reason ?? null,
  };
}

function resolveIpsLimitBytes(proc, pageSize) {
  if (typeof proc.jetsamLimit === 'number') return proc.jetsamLimit * MIB;
  if (typeof proc.limitPages === 'number') return proc.limitPages * pageSize;
  return null;
}

function tryParseIpsJetsam(text) {
  const body = parseIpsJsonBody(text);
  if (!body || (!Array.isArray(body.processes) && typeof body.memoryStatus !== 'object')) {
    return null;
  }
  const pageSize = Number(body.pageSize ?? body.memoryStatus?.memoryPages?.pageSize ?? 16384);
  const processes = (body.processes ?? []).map((proc) => normalizeIpsProcess(proc, pageSize));
  const primary =
    processes.find((proc) => proc.name === body.largestProcess || proc.role === 'foreground') ??
    processes[0] ??
    null;
  return {
    format: 'ios-jetsam',
    pageSize,
    largestProcess: body.largestProcess ?? primary?.name ?? null,
    processes,
    totals: {
      footprintBytes: primary?.footprintBytes ?? 0,
      footprintMiB: primary?.footprintMiB ?? 0,
      jetsamLimitBytes: primary?.jetsamLimitBytes ?? null,
      jetsamLimitMiB: primary?.jetsamLimitMiB ?? null,
      headroomBytes: primary?.headroomBytes ?? null,
      headroomMiB: primary?.headroomMiB ?? null,
    },
  };
}

function parseIpsJsonBody(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const firstNewline = trimmed.indexOf('\n');
    const secondPart = firstNewline >= 0 ? trimmed.slice(firstNewline + 1).trim() : '';
    return secondPart.startsWith('{') ? JSON.parse(secondPart) : JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function parseTextIosFootprint(text) {
  let footprintBytes = null;
  let highwaterBytes = null;
  let limitBytes = null;
  let processName = 'ios-app';
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const procMatch = rawLine.match(/\b(?:process|app)\s*[:=]\s*([A-Za-z0-9_.-]+)/i);
    if (procMatch) processName = procMatch[1];
    const fpMatch = rawLine.match(
      /\b(?:phys_footprint|footprint)\s*[:=]\s*([0-9.]+\s*[KMGTP]?i?B)/i,
    );
    if (fpMatch) footprintBytes = Math.max(footprintBytes ?? 0, parseSizeBytes(fpMatch[1]) ?? 0);
    const peakMatch = rawLine.match(
      /\b(?:highwater|peak_footprint|peak)\s*[:=]\s*([0-9.]+\s*[KMGTP]?i?B)/i,
    );
    if (peakMatch)
      highwaterBytes = Math.max(highwaterBytes ?? 0, parseSizeBytes(peakMatch[1]) ?? 0);
    const limMatch = rawLine.match(
      /\b(?:jetsam_limit|jetsam limit|memory_limit|limit)\s*[:=]\s*([0-9.]+\s*[KMGTP]?i?B)/i,
    );
    if (limMatch) limitBytes = parseSizeBytes(limMatch[1]);
  }
  const effectiveBytes = highwaterBytes ?? footprintBytes ?? 0;
  const headroomBytes = limitBytes === null ? null : limitBytes - effectiveBytes;
  return {
    format: 'ios-jetsam',
    pageSize: 16384,
    largestProcess: processName,
    processes: [
      {
        pid: null,
        name: processName,
        role: 'foreground',
        pssMiB: null,
        privateDirtyMiB: null,
        swapPssMiB: null,
        nativeHeapMiB: null,
        graphicsMiB: null,
        footprintBytes: effectiveBytes,
        footprintMiB: roundMiB(effectiveBytes),
        jetsamLimitBytes: limitBytes,
        jetsamLimitMiB: roundMiB(limitBytes),
        headroomBytes,
        headroomMiB: roundMiB(headroomBytes),
      },
    ],
    totals: {
      footprintBytes: effectiveBytes,
      footprintMiB: roundMiB(effectiveBytes),
      jetsamLimitBytes: limitBytes,
      jetsamLimitMiB: roundMiB(limitBytes),
      headroomBytes,
      headroomMiB: roundMiB(headroomBytes),
    },
  };
}

function sumBy(items, select) {
  let total = 0;
  for (const item of items) total += select(item);
  return total;
}

function emptyBuckets() {
  return new Map(
    OWNERSHIP_BUCKETS.map(({ id, label }) => [
      id,
      { id, label, bytes: 0, allocations: 0, sources: new Set() },
    ]),
  );
}

function addBucket(buckets, id, bytes, allocations, source) {
  if (!bytes || bytes <= 0) return;
  const entry = buckets.get(id) ?? buckets.get('unattributed');
  entry.bytes += bytes;
  entry.allocations += allocations;
  entry.sources.add(source);
}

function attributeMallocHistory(buckets, mallocReport) {
  for (const item of mallocReport.entries) {
    addBucket(buckets, item.bucket, item.bytes, item.allocations, 'malloc-history');
  }
}

function attributeRegionSummary(buckets, parsed, { skipMalloc }) {
  let mallocDirty = 0;
  if (parsed.format === 'footprint') {
    for (const cat of parsed.categories) {
      if (cat.reclaimableBytes > 0) {
        addBucket(buckets, 'allocator-reclaimable', cat.reclaimableBytes, 0, 'footprint');
      }
      if (cat.isMalloc) {
        mallocDirty += cat.dirtyBytes;
        if (skipMalloc) continue;
      }
      addBucket(buckets, classifyOwner(cat.category), cat.dirtyBytes, cat.regions, 'footprint');
    }
    return mallocDirty;
  }
  for (const reg of parsed.regions) {
    if (reg.isMalloc) {
      mallocDirty += reg.dirtyBytes;
      if (skipMalloc) continue;
    }
    addBucket(buckets, classifyOwner(reg.regionType), reg.dirtyBytes, reg.allocationCount, 'vmmap');
  }
  return mallocDirty;
}

function attributeAndroid(buckets, parsed) {
  for (const proc of parsed.processes) {
    addBucket(buckets, 'wgpu-render-kernel', proc.graphicsBytes, 1, 'android-meminfo');
    addBucket(buckets, 'v8-external-backing', proc.dalvikHeapBytes, 1, 'android-meminfo');
    addBucket(buckets, 'allocator-reclaimable', proc.swapPssBytes, 1, 'android-meminfo');
    const accounted = proc.graphicsBytes + proc.dalvikHeapBytes + proc.swapPssBytes;
    const residual = Math.max(0, proc.pssBytes - accounted);
    addBucket(buckets, 'unattributed', residual, 1, 'android-meminfo');
  }
}

function parseProvidedSources(sources, top) {
  const parsed = {};
  if (sources.vmmap !== undefined) parsed.vmmap = parseVmmapSummary(sources.vmmap);
  if (sources.footprint !== undefined) parsed.footprint = parseFootprintWide(sources.footprint);
  if (sources.mallocHistory !== undefined) {
    parsed.mallocHistory = parseMallocHistory(sources.mallocHistory, { top });
  }
  if (sources.androidMeminfo !== undefined) {
    parsed.androidMeminfo = parseAndroidMeminfo(sources.androidMeminfo);
  }
  if (sources.iosJetsam !== undefined) parsed.iosJetsam = parseIosJetsam(sources.iosJetsam);
  return parsed;
}

function populateBuckets(buckets, parsed) {
  const primaryVm = parsed.footprint ?? parsed.vmmap ?? null;
  if (parsed.mallocHistory) {
    attributeMallocHistory(buckets, parsed.mallocHistory);
    if (!primaryVm) return 'malloc-history';
    const vmMallocDirty = attributeRegionSummary(buckets, primaryVm, { skipMalloc: true });
    const residualMalloc = Math.max(0, vmMallocDirty - parsed.mallocHistory.totalBytes);
    addBucket(buckets, 'unattributed', residualMalloc, 0, `${primaryVm.format}-malloc-residual`);
    return `merged-${primaryVm.format}-and-malloc-history`;
  }
  if (primaryVm) {
    attributeRegionSummary(buckets, primaryVm, { skipMalloc: false });
    return primaryVm.format;
  }
  if (parsed.androidMeminfo) {
    attributeAndroid(buckets, parsed.androidMeminfo);
    return 'android-meminfo';
  }
  if (parsed.iosJetsam) {
    addBucket(buckets, 'unattributed', parsed.iosJetsam.totals.footprintBytes, 1, 'ios-jetsam');
    return 'ios-jetsam';
  }
  return 'none';
}

function summarizeParsedSources(parsed) {
  const mh = parsed.mallocHistory;
  return {
    vmmap: parsed.vmmap?.totals ?? null,
    footprint: parsed.footprint?.totals ?? null,
    mallocHistory: mh
      ? {
          totalBytes: mh.totalBytes,
          totalMiB: mh.totalMiB,
          totalAllocations: mh.totalAllocations,
          stackCount: mh.entries.length,
        }
      : null,
    androidMeminfo: parsed.androidMeminfo?.totals ?? null,
    iosJetsam: parsed.iosJetsam?.totals ?? null,
  };
}

function buildXrayTotals(totalBytes, parsed) {
  return {
    attributedBytes: totalBytes,
    attributedMiB: roundMiB(totalBytes),
    vmmapDirtyMiB: parsed.vmmap?.totals.dirtyMiB ?? null,
    footprintMiB:
      parsed.footprint?.totals.physFootprintMiB ?? parsed.iosJetsam?.totals.footprintMiB ?? null,
    reclaimableMiB: parsed.footprint?.totals.reclaimableMiB ?? null,
    mallocHistoryMiB: parsed.mallocHistory?.totalMiB ?? null,
    androidTreePssMiB: parsed.androidMeminfo?.totals.pssMiB ?? null,
    iosJetsamLimitMiB: parsed.iosJetsam?.totals.jetsamLimitMiB ?? null,
    iosHeadroomMiB: parsed.iosJetsam?.totals.headroomMiB ?? null,
  };
}

export function analyzeNativeMemorySources(sources, { top = 20 } = {}) {
  const buckets = emptyBuckets();
  const parsed = parseProvidedSources(sources, top);
  const attributionBasis = populateBuckets(buckets, parsed);
  const totalBytes = sumBy([...buckets.values()], (b) => b.bytes);
  const bucketRows = [...buckets.values()].map((b) => ({
    id: b.id,
    label: b.label,
    bytes: b.bytes,
    mib: roundMiB(b.bytes),
    sharePercent: totalBytes > 0 ? Math.round((b.bytes / totalBytes) * 10000) / 100 : 0,
    allocations: b.allocations,
    sources: [...b.sources].sort(),
  }));
  const processes = parsed.androidMeminfo?.processes ?? parsed.iosJetsam?.processes ?? [];
  return {
    schemaVersion: 1,
    kind: 'native-heap-xray',
    status: attributionBasis === 'none' ? 'empty' : 'ok',
    ok: attributionBasis !== 'none',
    attributionBasis,
    totals: buildXrayTotals(totalBytes, parsed),
    buckets: bucketRows,
    topStacks: parsed.mallocHistory?.topStacks ?? [],
    processes,
    sources: summarizeParsedSources(parsed),
    interpretation:
      'Attribution follows captured OS counters and symbolicated stack names. Bytes are conserved across the 8 ownership buckets without double-counting MALLOC regions when malloc_history is merged with vmmap/footprint. Symbolized stacks require unstripped binaries and MallocStackLogging=lite.',
  };
}

async function captureMacOsPid(pid, { outDir, includeMallocHistory }) {
  requireFact(process.platform === 'darwin', 'Live capture --pid is only supported on macOS');
  requireFact(/^\d+$/.test(String(pid)), '--pid must be a positive integer');
  const sources = {};
  const warnings = [];
  if (outDir) await mkdir(outDir, { recursive: true });
  const runTool = async (key, bin, args, filename) => {
    try {
      const { stdout } = await execFileAsync(bin, args, {
        encoding: 'utf8',
        maxBuffer: MAX_EXEC_BUFFER,
      });
      sources[key] = stdout;
      if (outDir) await writeFile(join(outDir, filename), stdout, { flag: 'wx' });
    } catch (error) {
      warnings.push(`${bin} failed: ${error.stderr?.trim() || error.message}`);
    }
  };
  await runTool('vmmap', 'vmmap', ['-summary', String(pid)], 'vmmap-summary.txt');
  await runTool('footprint', 'footprint', ['--wide', '-p', String(pid)], 'footprint-wide.txt');
  if (includeMallocHistory) {
    await runTool(
      'mallocHistory',
      'malloc_history',
      [String(pid), '--fullStacks', '--callTree'],
      'malloc-history.txt',
    );
  }
  return { sources, warnings };
}

function printHelp() {
  process.stdout.write(
    [
      'Usage:',
      '  node native_heap_xray.mjs [INPUT_FILES...] [--format auto|vmmap|footprint|malloc-history|android-meminfo|ios-jetsam]',
      '  node native_heap_xray.mjs [--vmmap FILE] [--footprint FILE] [--malloc-history FILE] [--android-meminfo FILE] [--ios-jetsam FILE] [--top 20] [--output OUT.json]',
      '  node native_heap_xray.mjs capture --pid PID [--out-dir DIR] [--include-malloc-history] [--top 20] [--output OUT.json]',
      '',
      'Parses macOS vmmap/footprint/malloc_history, Android multi-process dumpsys meminfo, and iOS phys_footprint/Jetsam logs.',
      'Outputs conserved JSON across 8 engine ownership buckets compatible with render_metric_report.mjs:',
      '  render_metric_report.mjs xray.json --rows-pointer /buckets --label-pointer /label --value-pointer /mib --unit MiB --out-dir VIEW_DIR',
      '',
    ].join('\n'),
  );
}

async function loadInputSources(values, positionals) {
  const sources = {};
  const inputDigests = [];
  const inputPaths = [];
  const loadKey = async (key, path) => {
    const bytes = await readFile(path);
    inputPaths.push(path);
    inputDigests.push({ key, path, sha256: digest(bytes) });
    sources[key] = bytes.toString('utf8');
  };
  const explicitFlags = [
    ['vmmap', values.vmmap],
    ['footprint', values.footprint],
    ['mallocHistory', values['malloc-history']],
    ['androidMeminfo', values['android-meminfo']],
    ['iosJetsam', values['ios-jetsam']],
  ];
  for (const [key, path] of explicitFlags) {
    if (path) await loadKey(key, path);
  }
  const formatToKey = {
    vmmap: 'vmmap',
    footprint: 'footprint',
    'malloc-history': 'mallocHistory',
    'android-meminfo': 'androidMeminfo',
    'ios-jetsam': 'iosJetsam',
  };
  for (const path of positionals) {
    const bytes = await readFile(path);
    const text = bytes.toString('utf8');
    const format = values.format === 'auto' ? detectCaptureFormat(text) : values.format;
    const key = formatToKey[format];
    requireFact(key !== undefined, `Unable to detect native memory capture format for ${path}`);
    inputPaths.push(path);
    inputDigests.push({ key, path, sha256: digest(bytes) });
    sources[key] = text;
  }
  return { sources, inputDigests, inputPaths };
}

runCli(import.meta.url, async () => {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean' },
      format: { type: 'string', default: 'auto' },
      vmmap: { type: 'string' },
      footprint: { type: 'string' },
      'malloc-history': { type: 'string' },
      'android-meminfo': { type: 'string' },
      'ios-jetsam': { type: 'string' },
      pid: { type: 'string' },
      'out-dir': { type: 'string' },
      'include-malloc-history': { type: 'boolean', default: false },
      top: { type: 'string', default: '20' },
      output: { type: 'string' },
    },
  });
  if (values.help) {
    printHelp();
    return;
  }
  const top = Number(values.top);
  requireFact(Number.isInteger(top) && top > 0 && top <= 500, '--top must be an integer in 1..500');
  const isCapture = positionals[0] === 'capture' || values.pid !== undefined;
  if (isCapture) {
    requireFact(values.pid !== undefined, 'capture mode requires --pid PID');
    const { sources, warnings } = await captureMacOsPid(values.pid, {
      outDir: values['out-dir'],
      includeMallocHistory: values['include-malloc-history'],
    });
    const report = analyzeNativeMemorySources(sources, { top });
    report.capture = { pid: Number(values.pid), platform: process.platform, warnings };
    if (warnings.length > 0 && report.ok) report.status = 'partial';
    await emitJson(report, values.output);
    return;
  }
  const { sources, inputDigests, inputPaths } = await loadInputSources(values, positionals);
  requireFact(inputDigests.length > 0, 'Provide at least one capture input or use capture --pid');
  const report = analyzeNativeMemorySources(sources, { top });
  report.inputs = inputDigests;
  await emitJson(report, values.output, inputPaths);
});
