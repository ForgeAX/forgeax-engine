import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  analyzeNativeMemorySources,
  detectCaptureFormat,
  OWNERSHIP_BUCKETS,
  parseAndroidMeminfo,
  parseFootprintWide,
  parseIosJetsam,
  parseMallocHistory,
  parseVmmapSummary,
} from '../native_heap_xray.mjs';
import { buildMetricReport, metricReportSvg } from '../render_metric_report.mjs';

const SAMPLE_VMMAP = `
Process:         forgeax-host [12345]
REGION TYPE                      VIRTUAL RESIDENT    DIRTY  SWAPPED ALLOCATION COUNT
===========                      ======= ========    =====  ======= ================
IOAccelerator                     512.0M   400.0M   300.0M       0K       128
IOSurface                         128.0M    64.0M    64.0M       0K        16
MALLOC_LARGE                      400.0M   380.0M   360.0M       0K        45
MALLOC_MEDIUM                     100.0M    80.0M    40.0M       0K        12
JS JIT generated code              64.0M    20.0M    16.0M       0K         8
mapped file                       200.0M    50.0M       0K       0K        90
===========                      ======= ========    =====  ======= ================
TOTAL                               1.4G   994.0M   780.0M       0K       299
TOTAL, minus reserved VM space      1.4G   994.0M   780.0M       0K       299
`;

const SAMPLE_FOOTPRINT = `
forgeax-host [12345]: 64-bit
phys_footprint: 620.0 MiB
Category                        Dirty      Clean  Reclaimable    Regions
IOAccelerator               256.0 MiB    0.0 MiB      0.0 MiB        40
MALLOC_LARGE                300.0 MiB    0.0 MiB     50.0 MiB        32
JS JIT                       16.0 MiB    0.0 MiB      0.0 MiB         4
VM_ALLOCATE                  48.0 MiB    0.0 MiB     10.0 MiB        12
`;

const SAMPLE_MALLOC_HISTORY = `
Call graph:
    120 (240.0M) 0x1000 main
    + 20 (80.0M) 0x1010 kernel_wgpu::executor_rt::build_rt_indices
    + 15 (60.0M) 0x1020 naga::front::wgsl::parse_str
    + 10 (40.0M) 0x1030 ui_blitz::canvas2d::Canvas2DContext::new
    + 25 (30.0M) 0x1040 ui_blitz::paint::vello_encoding::Scene::append
    + 30 (20.0M) 0x1050 v8::ArrayBufferAllocator::Allocate
    + 20 (10.0M) 0x1060 third_party_unknown::alloc
`;

const SAMPLE_ANDROID_MEMINFO = `
Applications Memory Usage (in Kilobytes):
** MEMINFO in pid 4100 [com.example.host] **
                   Pss  Private  Private  SwapPss
                 Total    Dirty    Clean    Dirty
                ------   ------   ------   ------
  Native Heap   204800   200000        0    10240
  Dalvik Heap    32768    30000        0        0
   EGL mtrack   131072   131072        0        0
    GL mtrack    65536    65536        0        0
        TOTAL   450560   430000    10240    10240

** MEMINFO in pid 4155 [com.example.host:sandboxed_process0] **
                   Pss  Private  Private  SwapPss
                 Total    Dirty    Clean    Dirty
                ------   ------   ------   ------
  Native Heap   102400    98000        0     4096
      Gfx dev    65536    65536        0        0
        TOTAL   184320   170000     2048     4096
`;

const SAMPLE_IOS_IPS = `${JSON.stringify({ bug_type: '298', os_version: 'iPhone OS 18.0' })}
${JSON.stringify({
  pageSize: 16384,
  largestProcess: 'ForgeaxApp',
  processes: [
    {
      pid: 901,
      name: 'ForgeaxApp',
      rpages: 131072,
      jetsamLimit: 3072,
      states: ['frontmost'],
      reason: 'per-process-limit',
    },
  ],
})}`;

test('parses macOS vmmap, footprint, and malloc_history without double-counting MALLOC', () => {
  assert.equal(detectCaptureFormat(SAMPLE_VMMAP), 'vmmap');
  assert.equal(detectCaptureFormat(SAMPLE_FOOTPRINT), 'footprint');
  assert.equal(detectCaptureFormat(SAMPLE_MALLOC_HISTORY), 'malloc-history');

  const vm = parseVmmapSummary(SAMPLE_VMMAP);
  assert.equal(vm.totals.dirtyMiB, 780);
  assert.equal(vm.regions.length, 6);

  const fp = parseFootprintWide(SAMPLE_FOOTPRINT);
  assert.equal(fp.totals.physFootprintMiB, 620);
  assert.equal(fp.totals.reclaimableMiB, 60);

  const mh = parseMallocHistory(SAMPLE_MALLOC_HISTORY, { top: 4 });
  assert.equal(mh.totalMiB, 240);
  assert.equal(mh.topStacks.length, 4);
  assert.equal(mh.topStacks[0].bucket, 'hwrt');
  assert.equal(mh.topStacks[0].mib, 80);

  const merged = analyzeNativeMemorySources(
    { footprint: SAMPLE_FOOTPRINT, mallocHistory: SAMPLE_MALLOC_HISTORY },
    { top: 10 },
  );
  assert.equal(merged.attributionBasis, 'merged-footprint-and-malloc-history');
  assert.equal(merged.buckets.length, OWNERSHIP_BUCKETS.length);
  const byId = Object.fromEntries(merged.buckets.map((b) => [b.id, b.mib]));
  assert.equal(byId.hwrt, 80);
  assert.equal(byId['shader-naga-ir'], 60);
  assert.equal(byId['canvas2d-image-decode'], 40);
  assert.equal(byId['blitz-ui-vello'], 30);
  assert.equal(byId['v8-external-backing'], 36); // 20 malloc + 16 JS JIT
  assert.equal(byId['wgpu-render-kernel'], 256); // IOAccelerator
  assert.equal(byId['allocator-reclaimable'], 60); // 50 + 10 reclaimable
  // Unattributed = 10 unknown stack + 48 VM_ALLOCATE + (300 - 240 = 60 residual malloc) = 118 MiB
  assert.equal(byId.unattributed, 118);
  const sumBytes = merged.buckets.reduce((acc, b) => acc + b.bytes, 0);
  assert.equal(sumBytes, merged.totals.attributedBytes);
});

test('parses multi-process Android dumpsys meminfo across main and renderer processes', () => {
  assert.equal(detectCaptureFormat(SAMPLE_ANDROID_MEMINFO), 'android-meminfo');
  const parsed = parseAndroidMeminfo(SAMPLE_ANDROID_MEMINFO);
  assert.equal(parsed.processes.length, 2);
  assert.equal(parsed.processes[0].role, 'main');
  assert.equal(parsed.processes[1].role, 'renderer');
  assert.equal(parsed.totals.pssMiB, 620); // (450560 + 184320) KiB / 1024 = 620 MiB
  assert.equal(parsed.totals.graphicsMiB, 256); // (131072 + 65536 + 65536) KiB / 1024 = 256 MiB

  const report = analyzeNativeMemorySources({ androidMeminfo: SAMPLE_ANDROID_MEMINFO });
  assert.equal(report.attributionBasis, 'android-meminfo');
  assert.equal(report.totals.androidTreePssMiB, 620);
  assert.equal(report.processes.length, 2);
  const sumBytes = report.buckets.reduce((acc, b) => acc + b.bytes, 0);
  assert.equal(sumBytes, report.totals.attributedBytes);
});

test('parses iOS IPS Jetsam JSON and plain-text phys_footprint logs with headroom', () => {
  assert.equal(detectCaptureFormat(SAMPLE_IOS_IPS), 'ios-jetsam');
  const ips = parseIosJetsam(SAMPLE_IOS_IPS);
  assert.equal(ips.totals.footprintMiB, 2048); // 131072 * 16384 / 1 MiB
  assert.equal(ips.totals.jetsamLimitMiB, 3072);
  assert.equal(ips.totals.headroomMiB, 1024);

  const textLog = `
    process=NativeHost
    phys_footprint: 1500.5 MiB
    highwater: 2000.0 MiB
    jetsam_limit: 3072.0 MiB
  `;
  const textParsed = parseIosJetsam(textLog);
  assert.equal(textParsed.totals.footprintMiB, 2000);
  assert.equal(textParsed.totals.headroomMiB, 1072);
});

test('CLI outputs render_metric_report-compatible JSON and supports --help', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'native-heap-xray-'));
  try {
    const mhFile = join(dir, 'malloc.txt');
    const fpFile = join(dir, 'footprint.txt');
    const outJson = join(dir, 'xray.json');
    await writeFile(mhFile, SAMPLE_MALLOC_HISTORY);
    await writeFile(fpFile, SAMPLE_FOOTPRINT);
    const script = fileURLToPath(new URL('../native_heap_xray.mjs', import.meta.url));
    assert.equal(spawnSync(process.execPath, [script, '--help']).status, 0);

    const run = spawnSync(process.execPath, [script, fpFile, mhFile, '--output', outJson], {
      encoding: 'utf8',
    });
    assert.equal(run.status, 0, run.stderr);
    const json = JSON.parse(await readFile(outJson, 'utf8'));
    assert.equal(json.kind, 'native-heap-xray');
    assert.equal(json.inputs.length, 2);
    assert.match(json.inputs[0].sha256, /^[a-f0-9]{64}$/);

    // Verify direct compatibility with render_metric_report.mjs
    const metricReport = buildMetricReport(json, {
      rowsPointer: '/buckets',
      labelPointer: '/label',
      valuePointers: ['/mib'],
      unit: 'MiB',
      title: 'Native Heap X-Ray',
    });
    assert.equal(metricReport.points.length, OWNERSHIP_BUCKETS.length);
    const svg = metricReportSvg(metricReport);
    assert(svg.startsWith('<svg '));
    assert(svg.includes('Shader/Naga IR'));

    const renderScript = fileURLToPath(new URL('../render_metric_report.mjs', import.meta.url));
    const viewDir = join(dir, 'view');
    const renderRun = spawnSync(
      process.execPath,
      [
        renderScript,
        outJson,
        '--rows-pointer',
        '/buckets',
        '--label-pointer',
        '/label',
        '--value-pointer',
        '/mib',
        '--unit',
        'MiB',
        '--out-dir',
        viewDir,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(renderRun.status, 0, renderRun.stderr);
    assert((await readFile(join(viewDir, 'report.html'), 'utf8')).includes('Shader/Naga IR'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('parses flat ALLOC lines and merges vmmap with malloc_history cleanly', () => {
  const flatLog = [
    'ALLOC 0x1000-0x2000 [size=4194304] : kernel_wgpu::staging_pool::alloc <- submit',
    'ALLOC 0x3000-0x4000 [size=2097152] : naga::back::msl::write_string <- compile',
  ].join('\n');
  const mh = parseMallocHistory(flatLog);
  assert.equal(mh.totalMiB, 6);
  const merged = analyzeNativeMemorySources({ vmmap: SAMPLE_VMMAP, mallocHistory: flatLog });
  assert.equal(merged.attributionBasis, 'merged-vmmap-and-malloc-history');
  const sumBytes = merged.buckets.reduce((acc, b) => acc + b.bytes, 0);
  assert.equal(sumBytes, merged.totals.attributedBytes);
});
