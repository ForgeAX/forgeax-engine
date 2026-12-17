import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  auditKtx2Paths,
  classifyVkFormat,
  collectKtx2Paths,
  KTX2_MAGIC,
  parseKtx2Header,
} from '../audit_ktx2_formats.mjs';
import { buildMetricReport, metricReportSvg } from '../render_metric_report.mjs';

function makeKtx2Bytes({
  vkFormat,
  width = 1024,
  height = 1024,
  depth = 0,
  layers = 0,
  faces = 1,
  levels = 1,
  supercompressionScheme = 0,
  dfdColorModel = null,
}) {
  const hasDfd = dfdColorModel !== null;
  const buf = Buffer.alloc(hasDfd ? 128 : 96);
  KTX2_MAGIC.forEach((byte, i) => {
    buf[i] = byte;
  });
  buf.writeUInt32LE(vkFormat, 12);
  buf.writeUInt32LE(1, 16);
  buf.writeUInt32LE(width, 20);
  buf.writeUInt32LE(height, 24);
  buf.writeUInt32LE(depth, 28);
  buf.writeUInt32LE(layers, 32);
  buf.writeUInt32LE(faces, 36);
  buf.writeUInt32LE(levels, 40);
  buf.writeUInt32LE(supercompressionScheme, 44);
  if (hasDfd) {
    buf.writeUInt32LE(80, 48);
    buf.writeUInt32LE(32, 52);
    buf.writeUInt32LE(32, 80);
    buf.writeUInt8(dfdColorModel, 92);
  }
  return buf;
}

test('parses KTX2 headers across BC, ASTC, ETC2, Universal, and uncompressed formats', () => {
  const bc7 = parseKtx2Header(
    makeKtx2Bytes({
      vkFormat: 145,
      width: 1024,
      height: 1024,
      levels: 1,
      supercompressionScheme: 2,
    }),
  );
  assert.equal(bc7.ok, true);
  assert.equal(bc7.header.family, 'desktop-bc');
  assert.equal(bc7.header.formatName, 'VK_FORMAT_BC7_UNORM_BLOCK');
  assert.equal(bc7.header.supercompressionName, 'ZSTANDARD');
  assert.equal(bc7.estimatedGpuBytes, 1024 * 1024);

  const astc6x6 = parseKtx2Header(makeKtx2Bytes({ vkFormat: 166, width: 1024, height: 1024 }));
  assert.equal(astc6x6.ok, true);
  assert.equal(astc6x6.header.family, 'mobile-astc');
  assert.equal(astc6x6.header.formatName, 'VK_FORMAT_ASTC_6x6_SRGB_BLOCK');

  const astcHdr = classifyVkFormat(1000066000);
  assert.equal(astcHdr.family, 'mobile-astc');
  assert.equal(astcHdr.formatName, 'VK_FORMAT_ASTC_4x4_SFLOAT_BLOCK');

  const uastc = parseKtx2Header(
    makeKtx2Bytes({
      vkFormat: 0,
      width: 512,
      height: 512,
      supercompressionScheme: 2,
      dfdColorModel: 166,
    }),
  );
  assert.equal(uastc.ok, true);
  assert.equal(uastc.header.family, 'universal');
  assert.equal(uastc.header.formatName, 'VK_FORMAT_UNDEFINED(UASTC)');

  const rgba8 = parseKtx2Header(makeKtx2Bytes({ vkFormat: 37, width: 2048, height: 2048 }));
  assert.equal(rgba8.ok, true);
  assert.equal(rgba8.header.family, 'uncompressed');
  assert.equal(rgba8.estimatedGpuBytes, 2048 * 2048 * 4);

  const bad = parseKtx2Header(Buffer.from('not-a-ktx2-file'));
  assert.equal(bad.ok, false);
});

test('blocks desktop BC leaks (131..146) and uncompressed bloat in mobile bundles', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ktx2-audit-mobile-'));
  try {
    await mkdir(join(dir, 'nested'));
    await writeFile(
      join(dir, 'albedo.ktx2'),
      makeKtx2Bytes({ vkFormat: 157, width: 1024, height: 1024 }),
    );
    await writeFile(
      join(dir, 'nested', 'uastc.ktx2'),
      makeKtx2Bytes({
        vkFormat: 0,
        width: 512,
        height: 512,
        supercompressionScheme: 2,
        dfdColorModel: 166,
      }),
    );
    const cleanPaths = await collectKtx2Paths([dir]);
    const cleanAudit = await auditKtx2Paths(cleanPaths, { target: 'mobile-astc', baseDir: dir });
    assert.equal(cleanAudit.ok, true);
    assert.equal(cleanAudit.totals.violationCount, 0);

    // Inject a desktop BC7 leak and an uncompressed RGBA8 fallback
    await writeFile(
      join(dir, 'leaked_bc7.ktx2'),
      makeKtx2Bytes({ vkFormat: 146, width: 1024, height: 1024 }),
    );
    await writeFile(
      join(dir, 'fallback_rgba.ktx2'),
      makeKtx2Bytes({ vkFormat: 37, width: 1024, height: 1024 }),
    );
    await writeFile(
      join(dir, 'tiny_lut.ktx2'),
      makeKtx2Bytes({ vkFormat: 37, width: 64, height: 1 }),
    );

    const dirtyPaths = await collectKtx2Paths([dir]);
    const dirtyAudit = await auditKtx2Paths(dirtyPaths, { target: 'mobile-astc', baseDir: dir });
    assert.equal(dirtyAudit.ok, false);
    assert.equal(dirtyAudit.totals.desktopBcLeakCount, 1);
    assert.equal(dirtyAudit.totals.uncompressedCount, 2);
    const codes = new Set(dirtyAudit.violations.map((v) => v.code));
    assert(codes.has('DESKTOP_BC_LEAK'));
    assert(codes.has('UNCOMPRESSED_FALLBACK'));

    // Tiny LUT is exempt when allowUncompressedMaxDim=64, while 1024x1024 RGBA8 still fails
    const lutAllowed = await auditKtx2Paths(dirtyPaths, {
      target: 'mobile-astc',
      baseDir: dir,
      allowUncompressedMaxDim: 64,
    });
    assert.equal(lutAllowed.violations.length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('enforces desktop-bc and mobile-etc2 profiles and --strict-native-blocks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ktx2-audit-targets-'));
  try {
    const bcPath = join(dir, 'bc1.ktx2');
    const etcPath = join(dir, 'etc2.ktx2');
    const uniPath = join(dir, 'basis.ktx2');
    const badPath = join(dir, 'corrupt.ktx2');
    await writeFile(bcPath, makeKtx2Bytes({ vkFormat: 131, width: 512, height: 512 }));
    await writeFile(etcPath, makeKtx2Bytes({ vkFormat: 147, width: 512, height: 512 }));
    await writeFile(
      uniPath,
      makeKtx2Bytes({
        vkFormat: 0,
        width: 512,
        height: 512,
        supercompressionScheme: 1,
        dfdColorModel: 163,
      }),
    );
    await writeFile(badPath, Buffer.alloc(16));

    const desktopPass = await auditKtx2Paths([bcPath, uniPath], {
      target: 'desktop-bc',
      baseDir: dir,
    });
    assert.equal(desktopPass.ok, true);

    const strictDesktop = await auditKtx2Paths([bcPath, uniPath], {
      target: 'desktop-bc',
      baseDir: dir,
      allowUniversal: false,
    });
    assert.equal(strictDesktop.ok, false);
    assert.equal(strictDesktop.violations[0].code, 'UNIVERSAL_DISALLOWED');

    const etcAudit = await auditKtx2Paths([etcPath, bcPath, badPath], {
      target: 'mobile-etc2',
      baseDir: dir,
    });
    assert.equal(etcAudit.ok, false);
    assert.deepEqual(etcAudit.violations.map((v) => v.code).sort(), [
      'DESKTOP_BC_LEAK',
      'MALFORMED_KTX2',
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('CLI exits non-zero on violations, 0 on pass, and feeds render_metric_report.mjs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ktx2-audit-cli-'));
  try {
    const goodDir = join(dir, 'good');
    const badDir = join(dir, 'bad');
    await mkdir(goodDir);
    await mkdir(badDir);
    await writeFile(
      join(goodDir, 'astc.ktx2'),
      makeKtx2Bytes({ vkFormat: 157, width: 1024, height: 1024 }),
    );
    await writeFile(
      join(badDir, 'bc7.ktx2'),
      makeKtx2Bytes({ vkFormat: 145, width: 1024, height: 1024 }),
    );

    const script = fileURLToPath(new URL('../audit_ktx2_formats.mjs', import.meta.url));
    assert.equal(spawnSync(process.execPath, [script, '--help']).status, 0);

    const outJson = join(dir, 'audit.json');
    const passRun = spawnSync(
      process.execPath,
      [script, goodDir, '--target', 'mobile-astc', '--output', outJson],
      { encoding: 'utf8' },
    );
    assert.equal(passRun.status, 0, passRun.stderr);
    const report = JSON.parse(await readFile(outJson, 'utf8'));
    assert.equal(report.kind, 'ktx2-format-audit');
    assert.equal(report.ok, true);

    const failRun = spawnSync(process.execPath, [script, badDir, '--target', 'mobile-astc'], {
      encoding: 'utf8',
    });
    assert.equal(failRun.status, 1);
    const failJson = JSON.parse(failRun.stdout);
    assert.equal(failJson.ok, false);
    assert.equal(failJson.totals.desktopBcLeakCount, 1);

    // Direct compatibility with render_metric_report.mjs
    const metric = buildMetricReport(report, {
      rowsPointer: '/families',
      labelPointer: '/family',
      valuePointers: ['/estimatedGpuMiB'],
      unit: 'MiB',
      title: 'KTX2 Format Residency',
    });
    const svg = metricReportSvg(metric);
    assert(svg.startsWith('<svg '));
    assert(svg.includes('mobile-astc'));

    const renderScript = fileURLToPath(new URL('../render_metric_report.mjs', import.meta.url));
    const viewDir = join(dir, 'view');
    const renderRun = spawnSync(
      process.execPath,
      [
        renderScript,
        outJson,
        '--rows-pointer',
        '/families',
        '--label-pointer',
        '/family',
        '--value-pointer',
        '/estimatedGpuMiB',
        '--unit',
        'MiB',
        '--out-dir',
        viewDir,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(renderRun.status, 0, renderRun.stderr);
    assert((await readFile(join(viewDir, 'report.html'), 'utf8')).includes('mobile-astc'));

    const emptyDir = join(dir, 'empty');
    await mkdir(emptyDir);
    assert.equal(
      spawnSync(process.execPath, [script, emptyDir, '--target', 'mobile-astc']).status,
      1,
    );
    assert.equal(
      spawnSync(process.execPath, [script, emptyDir, '--target', 'mobile-astc', '--allow-empty'])
        .status,
      0,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
