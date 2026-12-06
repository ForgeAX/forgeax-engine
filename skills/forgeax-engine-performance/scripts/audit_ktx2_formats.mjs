#!/usr/bin/env node
import { open, readdir, stat } from 'node:fs/promises';
import { extname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { emitJson, requireFact, runCli } from './lib.mjs';

const MIB = 1024 * 1024;
const KTX2_HEADER_BYTES = 80;
export const KTX2_MAGIC = Uint8Array.from([
  0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a,
]);

export const SUPERCOMPRESSION_NAMES = {
  0: 'NONE',
  1: 'BASIS_LZ',
  2: 'ZSTANDARD',
  3: 'ZLIB',
  4: 'UASTC_HDR_6X6I',
};

const ASTC_BLOCK_DIMS = [
  [4, 4],
  [5, 4],
  [5, 5],
  [6, 5],
  [6, 6],
  [8, 5],
  [8, 6],
  [8, 8],
  [10, 5],
  [10, 6],
  [10, 8],
  [10, 10],
  [12, 10],
  [12, 12],
];

const BC_FORMAT_INFO = {
  131: ['VK_FORMAT_BC1_RGB_UNORM_BLOCK', 4, 4, 8],
  132: ['VK_FORMAT_BC1_RGB_SRGB_BLOCK', 4, 4, 8],
  133: ['VK_FORMAT_BC1_RGBA_UNORM_BLOCK', 4, 4, 8],
  134: ['VK_FORMAT_BC1_RGBA_SRGB_BLOCK', 4, 4, 8],
  135: ['VK_FORMAT_BC2_UNORM_BLOCK', 4, 4, 16],
  136: ['VK_FORMAT_BC2_SRGB_BLOCK', 4, 4, 16],
  137: ['VK_FORMAT_BC3_UNORM_BLOCK', 4, 4, 16],
  138: ['VK_FORMAT_BC3_SRGB_BLOCK', 4, 4, 16],
  139: ['VK_FORMAT_BC4_UNORM_BLOCK', 4, 4, 8],
  140: ['VK_FORMAT_BC4_SNORM_BLOCK', 4, 4, 8],
  141: ['VK_FORMAT_BC5_UNORM_BLOCK', 4, 4, 16],
  142: ['VK_FORMAT_BC5_SNORM_BLOCK', 4, 4, 16],
  143: ['VK_FORMAT_BC6H_UFLOAT_BLOCK', 4, 4, 16],
  144: ['VK_FORMAT_BC6H_SFLOAT_BLOCK', 4, 4, 16],
  145: ['VK_FORMAT_BC7_UNORM_BLOCK', 4, 4, 16],
  146: ['VK_FORMAT_BC7_SRGB_BLOCK', 4, 4, 16],
};

const ETC2_FORMAT_INFO = {
  147: ['VK_FORMAT_ETC2_R8G8B8_UNORM_BLOCK', 4, 4, 8],
  148: ['VK_FORMAT_ETC2_R8G8B8_SRGB_BLOCK', 4, 4, 8],
  149: ['VK_FORMAT_ETC2_R8G8B8A1_UNORM_BLOCK', 4, 4, 8],
  150: ['VK_FORMAT_ETC2_R8G8B8A1_SRGB_BLOCK', 4, 4, 8],
  151: ['VK_FORMAT_ETC2_R8G8B8A8_UNORM_BLOCK', 4, 4, 16],
  152: ['VK_FORMAT_ETC2_R8G8B8A8_SRGB_BLOCK', 4, 4, 16],
  153: ['VK_FORMAT_EAC_R11_UNORM_BLOCK', 4, 4, 8],
  154: ['VK_FORMAT_EAC_R11_SNORM_BLOCK', 4, 4, 8],
  155: ['VK_FORMAT_EAC_R11G11_UNORM_BLOCK', 4, 4, 16],
  156: ['VK_FORMAT_EAC_R11G11_SNORM_BLOCK', 4, 4, 16],
};

const UNCOMPRESSED_FORMAT_INFO = {
  9: ['VK_FORMAT_R8_UNORM', 1],
  16: ['VK_FORMAT_R8G8_UNORM', 2],
  23: ['VK_FORMAT_R8G8B8_UNORM', 3],
  29: ['VK_FORMAT_R8G8B8_SRGB', 3],
  37: ['VK_FORMAT_R8G8B8A8_UNORM', 4],
  43: ['VK_FORMAT_R8G8B8A8_SRGB', 4],
  44: ['VK_FORMAT_B8G8R8A8_UNORM', 4],
  50: ['VK_FORMAT_B8G8R8A8_SRGB', 4],
  64: ['VK_FORMAT_A2B10G10R10_UNORM_PACK32', 4],
  76: ['VK_FORMAT_R16_SFLOAT', 2],
  83: ['VK_FORMAT_R16G16_SFLOAT', 4],
  97: ['VK_FORMAT_R16G16B16A16_SFLOAT', 8],
  100: ['VK_FORMAT_R32_SFLOAT', 4],
  103: ['VK_FORMAT_R32G32_SFLOAT', 8],
  109: ['VK_FORMAT_R32G32B32A32_SFLOAT', 16],
  122: ['VK_FORMAT_B10G11R11_UFLOAT_PACK32', 4],
};

function roundMiB(bytes) {
  return Math.round((bytes / MIB) * 1000) / 1000;
}

export function classifyVkFormat(
  vkFormat,
  { supercompressionScheme = 0, dfdColorModel = null } = {},
) {
  if (vkFormat === 0) {
    if (supercompressionScheme === 1 || dfdColorModel === 163) {
      return {
        family: 'universal',
        formatName: 'VK_FORMAT_UNDEFINED(BasisLZ/ETC1S)',
        blockWidth: 4,
        blockHeight: 4,
        blockBytes: 8,
      };
    }
    if (dfdColorModel === 166 || dfdColorModel === 167 || dfdColorModel === 168) {
      return {
        family: 'universal',
        formatName: 'VK_FORMAT_UNDEFINED(UASTC)',
        blockWidth: 4,
        blockHeight: 4,
        blockBytes: 16,
      };
    }
    return {
      family: 'universal',
      formatName: 'VK_FORMAT_UNDEFINED(Universal)',
      blockWidth: 4,
      blockHeight: 4,
      blockBytes: 16,
    };
  }
  const bc = BC_FORMAT_INFO[vkFormat];
  if (bc) {
    return {
      family: 'desktop-bc',
      formatName: bc[0],
      blockWidth: bc[1],
      blockHeight: bc[2],
      blockBytes: bc[3],
    };
  }
  const etc2 = ETC2_FORMAT_INFO[vkFormat];
  if (etc2) {
    return {
      family: 'mobile-etc2',
      formatName: etc2[0],
      blockWidth: etc2[1],
      blockHeight: etc2[2],
      blockBytes: etc2[3],
    };
  }
  if (vkFormat >= 157 && vkFormat <= 184) {
    const idx = Math.floor((vkFormat - 157) / 2);
    const suffix = (vkFormat - 157) % 2 === 0 ? 'UNORM' : 'SRGB';
    const [bw, bh] = ASTC_BLOCK_DIMS[idx];
    return {
      family: 'mobile-astc',
      formatName: `VK_FORMAT_ASTC_${bw}x${bh}_${suffix}_BLOCK`,
      blockWidth: bw,
      blockHeight: bh,
      blockBytes: 16,
    };
  }
  if (vkFormat >= 1000066000 && vkFormat <= 1000066013) {
    const [bw, bh] = ASTC_BLOCK_DIMS[vkFormat - 1000066000];
    return {
      family: 'mobile-astc',
      formatName: `VK_FORMAT_ASTC_${bw}x${bh}_SFLOAT_BLOCK`,
      blockWidth: bw,
      blockHeight: bh,
      blockBytes: 16,
    };
  }
  if (vkFormat >= 1 && vkFormat <= 130) {
    const known = UNCOMPRESSED_FORMAT_INFO[vkFormat];
    return {
      family: 'uncompressed',
      formatName: known ? known[0] : `VK_FORMAT_UNCOMPRESSED_${vkFormat}`,
      blockWidth: 1,
      blockHeight: 1,
      blockBytes: known ? known[1] : 4,
    };
  }
  return {
    family: 'unknown',
    formatName: `VK_FORMAT_UNKNOWN_${vkFormat}`,
    blockWidth: 1,
    blockHeight: 1,
    blockBytes: 4,
  };
}

export function estimateGpuTextureBytes(header, formatInfo) {
  const width0 = Math.max(1, header.pixelWidth);
  const height0 = Math.max(1, header.pixelHeight);
  const depth0 = Math.max(1, header.pixelDepth);
  const levels = Math.max(1, header.levelCount);
  const layers = Math.max(1, header.layerCount);
  const faces = Math.max(1, header.faceCount);
  let bytesPerSlice = 0;
  for (let level = 0; level < levels; level += 1) {
    const w = Math.max(1, width0 >> level);
    const h = Math.max(1, height0 >> level);
    const d = Math.max(1, depth0 >> level);
    const bx = Math.ceil(w / formatInfo.blockWidth);
    const by = Math.ceil(h / formatInfo.blockHeight);
    bytesPerSlice += bx * by * d * formatInfo.blockBytes;
  }
  return bytesPerSlice * layers * faces;
}

export function parseKtx2Header(buffer) {
  if (!buffer || buffer.byteLength < KTX2_HEADER_BYTES) {
    return { ok: false, reason: `File shorter than ${KTX2_HEADER_BYTES}-byte KTX2 header` };
  }
  for (let i = 0; i < KTX2_MAGIC.length; i += 1) {
    if (buffer[i] !== KTX2_MAGIC[i]) {
      return { ok: false, reason: 'Invalid KTX2 magic identifier' };
    }
  }
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const vkFormat = view.getUint32(12, true);
  const typeSize = view.getUint32(16, true);
  const pixelWidth = view.getUint32(20, true);
  const pixelHeight = view.getUint32(24, true);
  const pixelDepth = view.getUint32(28, true);
  const layerCount = view.getUint32(32, true);
  const faceCount = view.getUint32(36, true);
  const levelCount = view.getUint32(40, true);
  const supercompressionScheme = view.getUint32(44, true);
  const dfdByteOffset = view.getUint32(48, true);
  const dfdByteLength = view.getUint32(52, true);
  let dfdColorModel = null;
  if (
    vkFormat === 0 &&
    dfdByteOffset >= KTX2_HEADER_BYTES &&
    dfdByteLength >= 16 &&
    dfdByteOffset + 13 <= buffer.byteLength
  ) {
    dfdColorModel = view.getUint8(dfdByteOffset + 12);
  }
  const formatInfo = classifyVkFormat(vkFormat, { supercompressionScheme, dfdColorModel });
  const header = {
    vkFormat,
    typeSize,
    pixelWidth,
    pixelHeight,
    pixelDepth,
    layerCount,
    faceCount,
    levelCount,
    supercompressionScheme,
    supercompressionName:
      SUPERCOMPRESSION_NAMES[supercompressionScheme] ?? `SCHEME_${supercompressionScheme}`,
    dfdColorModel,
    ...formatInfo,
  };
  return {
    ok: true,
    header,
    estimatedGpuBytes: estimateGpuTextureBytes(header, formatInfo),
  };
}

export function evaluateTargetViolation(record, options) {
  const {
    target,
    allowUniversal = true,
    allowEtc2OnAstc = false,
    allowUncompressedMaxDim = 0,
  } = options;
  if (!record.ok) {
    return { code: 'MALFORMED_KTX2', message: record.reason };
  }
  const { family, vkFormat, pixelWidth, pixelHeight } = record;
  if (family === 'unknown') {
    return {
      code: 'UNKNOWN_VK_FORMAT',
      message: `Unsupported or unrecognized vkFormat ${vkFormat}`,
    };
  }
  if (family === 'uncompressed') {
    const maxDim = Math.max(pixelWidth, pixelHeight);
    if (allowUncompressedMaxDim > 0 && maxDim <= allowUncompressedMaxDim) return null;
    return {
      code: 'UNCOMPRESSED_FALLBACK',
      message: `Uncompressed ${record.formatName} (${pixelWidth}x${pixelHeight}) inflates GPU residency`,
    };
  }
  if (family === 'universal') {
    return allowUniversal
      ? null
      : {
          code: 'UNIVERSAL_DISALLOWED',
          message: 'Universal vkFormat=0 disallowed under --strict-native-blocks',
        };
  }
  if (target === 'desktop-bc') {
    return family === 'desktop-bc'
      ? null
      : {
          code: 'MOBILE_FORMAT_IN_DESKTOP',
          message: `Mobile ${family} texture found in desktop-bc bundle`,
        };
  }
  if (family === 'desktop-bc') {
    return {
      code: 'DESKTOP_BC_LEAK',
      message: `Desktop BC format ${record.formatName} (vkFormat=${vkFormat}) leaked into ${target} bundle`,
    };
  }
  if (target === 'mobile-astc') {
    if (family === 'mobile-astc') return null;
    if (family === 'mobile-etc2' && allowEtc2OnAstc) return null;
    return {
      code: 'TARGET_MISMATCH',
      message: `${family} texture does not match target ${target}`,
    };
  }
  return family === 'mobile-etc2'
    ? null
    : { code: 'TARGET_MISMATCH', message: `${family} texture does not match target ${target}` };
}

async function readKtx2Prefix(filePath) {
  const handle = await open(filePath, 'r');
  try {
    const fileStat = await handle.stat();
    const readLen = Math.min(fileStat.size, 256);
    const buf = Buffer.alloc(readLen);
    if (readLen > 0) await handle.read(buf, 0, readLen, 0);
    const parsed = parseKtx2Header(buf);
    if (!parsed.ok) return { ok: false, reason: parsed.reason, fileBytes: fileStat.size };
    return {
      ok: true,
      fileBytes: fileStat.size,
      estimatedGpuBytes: parsed.estimatedGpuBytes,
      ...parsed.header,
    };
  } finally {
    await handle.close();
  }
}

export async function collectKtx2Paths(inputs) {
  const found = [];
  const walk = async (entryPath) => {
    const info = await stat(entryPath);
    if (info.isFile()) {
      if (extname(entryPath).toLowerCase() === '.ktx2') found.push(resolve(entryPath));
      return;
    }
    if (!info.isDirectory()) return;
    const entries = await readdir(entryPath, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const child of entries) {
      await walk(join(entryPath, child.name));
    }
  };
  for (const input of inputs) await walk(input);
  return [...new Set(found)].sort();
}

function summarizeFamilies(records) {
  const groups = new Map();
  let totalGpu = 0;
  for (const rec of records) {
    const family = rec.ok ? rec.family : 'malformed';
    const gpuBytes = rec.ok ? rec.estimatedGpuBytes : 0;
    totalGpu += gpuBytes;
    const row = groups.get(family) ?? {
      family,
      count: 0,
      fileBytes: 0,
      estimatedGpuBytes: 0,
    };
    row.count += 1;
    row.fileBytes += rec.fileBytes;
    row.estimatedGpuBytes += gpuBytes;
    groups.set(family, row);
  }
  return [...groups.values()]
    .sort((a, b) => b.estimatedGpuBytes - a.estimatedGpuBytes || a.family.localeCompare(b.family))
    .map((row) => ({
      ...row,
      fileMiB: roundMiB(row.fileBytes),
      estimatedGpuMiB: roundMiB(row.estimatedGpuBytes),
      sharePercent: totalGpu > 0 ? Math.round((row.estimatedGpuBytes / totalGpu) * 10000) / 100 : 0,
    }));
}

function summarizeFormats(records) {
  const groups = new Map();
  for (const rec of records) {
    if (!rec.ok) continue;
    const key = `${rec.vkFormat}:${rec.supercompressionName}`;
    const row = groups.get(key) ?? {
      vkFormat: rec.vkFormat,
      formatName: rec.formatName,
      family: rec.family,
      supercompression: rec.supercompressionName,
      count: 0,
      fileBytes: 0,
      estimatedGpuBytes: 0,
    };
    row.count += 1;
    row.fileBytes += rec.fileBytes;
    row.estimatedGpuBytes += rec.estimatedGpuBytes;
    groups.set(key, row);
  }
  return [...groups.values()]
    .sort((a, b) => b.estimatedGpuBytes - a.estimatedGpuBytes || a.vkFormat - b.vkFormat)
    .map((row) => ({
      ...row,
      fileMiB: roundMiB(row.fileBytes),
      estimatedGpuMiB: roundMiB(row.estimatedGpuBytes),
    }));
}

function buildFileRecord(displayPath, rec) {
  if (!rec.ok) {
    return {
      path: displayPath,
      ok: false,
      vkFormat: null,
      formatName: null,
      family: 'malformed',
      supercompression: null,
      pixelWidth: null,
      pixelHeight: null,
      levelCount: null,
      fileBytes: rec.fileBytes,
      fileMiB: roundMiB(rec.fileBytes),
      estimatedGpuBytes: null,
      estimatedGpuMiB: null,
    };
  }
  return {
    path: displayPath,
    ok: true,
    vkFormat: rec.vkFormat,
    formatName: rec.formatName,
    family: rec.family,
    supercompression: rec.supercompressionName,
    pixelWidth: rec.pixelWidth,
    pixelHeight: rec.pixelHeight,
    levelCount: rec.levelCount,
    fileBytes: rec.fileBytes,
    fileMiB: roundMiB(rec.fileBytes),
    estimatedGpuBytes: rec.estimatedGpuBytes,
    estimatedGpuMiB: roundMiB(rec.estimatedGpuBytes),
  };
}

function buildViolationRecord(displayPath, rec, violation) {
  return {
    path: displayPath,
    code: violation.code,
    vkFormat: rec.ok ? rec.vkFormat : null,
    formatName: rec.ok ? rec.formatName : null,
    family: rec.ok ? rec.family : 'malformed',
    dimensions: rec.ok ? `${rec.pixelWidth}x${rec.pixelHeight}` : null,
    fileBytes: rec.fileBytes,
    estimatedGpuMiB: rec.ok ? roundMiB(rec.estimatedGpuBytes) : null,
    message: violation.message,
  };
}

export async function auditKtx2Paths(paths, options) {
  const { target, baseDir = process.cwd(), allowEmpty = false } = options;
  requireFact(
    ['desktop-bc', 'mobile-astc', 'mobile-etc2'].includes(target),
    'target must be desktop-bc, mobile-astc, or mobile-etc2',
  );
  const records = [];
  const violations = [];
  let totalFileBytes = 0;
  let estimatedGpuBytes = 0;
  let malformedFiles = 0;
  let uncompressedCount = 0;
  let desktopBcLeakCount = 0;

  for (const filePath of paths) {
    const rec = await readKtx2Prefix(filePath);
    const displayPath = relative(baseDir, filePath) || filePath;
    totalFileBytes += rec.fileBytes;
    if (rec.ok) {
      estimatedGpuBytes += rec.estimatedGpuBytes;
      if (rec.family === 'uncompressed') uncompressedCount += 1;
    } else {
      malformedFiles += 1;
    }
    const violation = evaluateTargetViolation(rec, options);
    if (violation) {
      if (violation.code === 'DESKTOP_BC_LEAK') desktopBcLeakCount += 1;
      violations.push(buildViolationRecord(displayPath, rec, violation));
    }
    records.push(buildFileRecord(displayPath, rec));
  }

  const ok = (records.length > 0 || allowEmpty) && violations.length === 0;
  return {
    schemaVersion: 1,
    kind: 'ktx2-format-audit',
    target,
    ok,
    status: ok ? 'pass' : 'fail',
    totals: {
      files: records.length,
      validFiles: records.length - malformedFiles,
      malformedFiles,
      violationCount: violations.length,
      totalFileBytes,
      totalFileMiB: roundMiB(totalFileBytes),
      estimatedGpuBytes,
      estimatedGpuMiB: roundMiB(estimatedGpuBytes),
      uncompressedCount,
      desktopBcLeakCount,
    },
    families: summarizeFamilies(records),
    formats: summarizeFormats(records),
    violations,
    files: records,
    interpretation:
      'Header-level KTX2 format gate checking vkFormat, supercompressionScheme, and estimated mipchain GPU residency. Non-zero exit indicates target capability leaks, uncompressed fallback bloat, malformed headers, or empty input.',
  };
}

function printHelp() {
  process.stdout.write(
    [
      'Usage:',
      '  node audit_ktx2_formats.mjs <DIR_OR_KTX2...> --target desktop-bc|mobile-astc|mobile-etc2 [options]',
      '',
      'Options:',
      '  --target <profile>              Target capability gate: desktop-bc, mobile-astc, mobile-etc2',
      '  --strict-native-blocks          Reject universal vkFormat=0 BasisLZ/UASTC textures',
      '  --allow-etc2                    Permit ETC2/EAC textures when auditing mobile-astc',
      '  --allow-uncompressed-max-dim N  Allow uncompressed KTX2 when max(w,h) <= N (default 0)',
      '  --allow-empty                   Exit 0 when no .ktx2 files are discovered',
      '  --output FILE.json              Write JSON report to file instead of stdout',
      '  --help                          Show this help message',
      '',
      'Compatible with render_metric_report.mjs:',
      '  render_metric_report.mjs audit.json --rows-pointer /families --label-pointer /family --value-pointer /estimatedGpuMiB --unit MiB --out-dir VIEW_DIR',
      '',
    ].join('\n'),
  );
}

runCli(import.meta.url, async () => {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean' },
      target: { type: 'string' },
      'strict-native-blocks': { type: 'boolean', default: false },
      'allow-etc2': { type: 'boolean', default: false },
      'allow-uncompressed-max-dim': { type: 'string', default: '0' },
      'allow-empty': { type: 'boolean', default: false },
      output: { type: 'string' },
    },
  });
  if (values.help) {
    printHelp();
    return;
  }
  requireFact(positionals.length > 0, 'Provide at least one directory or .ktx2 file');
  requireFact(Boolean(values.target), '--target desktop-bc|mobile-astc|mobile-etc2 is required');
  const allowUncompressedMaxDim = Number(values['allow-uncompressed-max-dim']);
  requireFact(
    Number.isInteger(allowUncompressedMaxDim) && allowUncompressedMaxDim >= 0,
    '--allow-uncompressed-max-dim must be a non-negative integer',
  );
  const paths = await collectKtx2Paths(positionals);
  const report = await auditKtx2Paths(paths, {
    target: values.target,
    baseDir: positionals.length === 1 ? resolve(positionals[0]) : process.cwd(),
    allowUniversal: !values['strict-native-blocks'],
    allowEtc2OnAstc: values['allow-etc2'],
    allowUncompressedMaxDim,
    allowEmpty: values['allow-empty'],
  });
  await emitJson(report, values.output);
  if (!report.ok) process.exitCode = 1;
});
