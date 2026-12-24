import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { deflateSync } from 'node:zlib';
import { generateBatchReports } from '../analysis/report.mjs';
import {
  assertAuthorizedTarget,
  ExcludedDeviceError,
  resolveCatalogDevice,
  resolvePhase1DeviceStates,
  runWithDeviceLock,
} from '../devices/pool.mjs';
import { analyzePngScreenshot } from '../hosts/chrome-android.mjs';
import { compareBatches, runOrResumeBatch } from '../runner/batch-runner.mjs';

function makeFakeBuild(sha = 'a'.repeat(64)) {
  return {
    projectId: 'template-game-3d',
    bundleSha256: sha,
    engineCommit: '1edeba37852c4c46dd5ed01b1f395dde4f812aaa',
    engineBranch: 'feat/mobile-lab-phase1',
    templateGitTree: 'b'.repeat(40),
    fileCount: 295,
    totalBytes: 40079397,
  };
}

function makeFakePoolStatus({ swapDimensitySerial = null } = {}) {
  return {
    ok: true,
    devices: [
      {
        serial: '3B15CQ00DAX00000',
        alias: 'android-plg110',
        platform: 'android',
        model: 'PLG110',
        online: true,
        lease: null,
        queue: [],
      },
      {
        serial: swapDimensitySerial || 'T4RGOZPBROONCQ8T',
        alias: 'android-pgz110',
        platform: 'android',
        model: 'PGZ110',
        online: true,
        lease: null,
        queue: [],
      },
      {
        serial: ['XWN0221', '722003940'].join(''),
        alias: 'android-oce-an10',
        platform: 'android',
        model: 'OCE_AN10',
        online: true,
        lease: null,
        queue: [],
      },
      {
        serial: 'BF4DA323-C22F-502D-B23D-15643B76E537',
        alias: 'ios-iphone-13-pro',
        platform: 'ios',
        model: 'iPhone 13 Pro',
        online: true,
        lease: null,
        queue: [],
      },
    ],
  };
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function writeSyntheticPng(filePath, width, height, pixelFn, bitDepth = 8) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = 6;
  const sampleBytes = bitDepth === 16 ? 2 : 1;
  const rowStride = width * 4 * sampleBytes + 1;
  const raw = Buffer.alloc(rowStride * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * rowStride;
    raw[rowOff] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = pixelFn(x, y);
      const p = rowOff + 1 + x * 4 * sampleBytes;
      if (bitDepth === 16) {
        raw.writeUInt16BE((r << 8) | r, p);
        raw.writeUInt16BE((g << 8) | g, p + 2);
        raw.writeUInt16BE((b << 8) | b, p + 4);
        raw.writeUInt16BE((a << 8) | a, p + 6);
      } else {
        raw[p] = r;
        raw[p + 1] = g;
        raw[p + 2] = b;
        raw[p + 3] = a;
      }
    }
  }
  const idat = deflateSync(raw);
  const png = Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
  writeFileSync(filePath, png);
}

describe('tools/mobile-lab Phase-1 unit suite', () => {
  it('strictly excludes 3B15CQ00DAX00000 and android-plg110 everywhere', async () => {
    assert.throws(() => assertAuthorizedTarget('3B15CQ00DAX00000'), ExcludedDeviceError);
    assert.throws(() => assertAuthorizedTarget('android-plg110'), ExcludedDeviceError);
    assert.throws(() => resolveCatalogDevice('3B15CQ00DAX00000'), ExcludedDeviceError);
    await assert.rejects(
      () =>
        runWithDeviceLock({
          serial: '3B15CQ00DAX00000',
          task: 'forbidden-test',
          command: 'true',
        }),
      ExcludedDeviceError,
    );

    const states = resolvePhase1DeviceStates({ poolStatus: makeFakePoolStatus() });
    assert.equal(
      states.some((d) => d.serial === '3B15CQ00DAX00000' || d.poolAlias === 'android-plg110'),
      false,
    );
    assert.deepEqual(
      states.map((d) => d.alias),
      ['snapdragon-4-gen-2', 'dimensity-8100', 'kirin-9000', 'iphone-13-pro'],
    );
    assert.equal(resolveCatalogDevice('c6d36e33fa4e')?.alias, 'snapdragon-4-gen-2');
    assert.equal(resolveCatalogDevice('23077RABDC')?.alias, 'snapdragon-4-gen-2');
    assert.equal(resolveCatalogDevice('river')?.alias, 'snapdragon-4-gen-2');
    assert.equal(resolveCatalogDevice('SM4450')?.alias, 'snapdragon-4-gen-2');
  });

  it('schedules devices in parallel, keeps per-device hosts strictly serial, routes iOS primary browser to Safari + supplementary ios-chrome separately, and resumes after preemption', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'mlab-test-'));
    try {
      const activeByDevice = new Map();
      let activeTotal = 0;
      let maxTotalConcurrency = 0;
      let maxPerDeviceConcurrency = 0;
      const executionLog = [];

      const makeMockHost =
        (hostName) =>
        async ({ batchId, deviceState }) => {
          if (!deviceState.serial || !deviceState.online) {
            return { status: 'pending', statusReason: 'not-connected' };
          }
          const curDev = (activeByDevice.get(deviceState.alias) ?? 0) + 1;
          activeByDevice.set(deviceState.alias, curDev);
          activeTotal += 1;
          maxTotalConcurrency = Math.max(maxTotalConcurrency, activeTotal);
          maxPerDeviceConcurrency = Math.max(maxPerDeviceConcurrency, curDev);
          executionLog.push(`${deviceState.alias}:${hostName}`);

          await new Promise((r) => setTimeout(r, 25));

          activeTotal -= 1;
          activeByDevice.set(deviceState.alias, curDev - 1);
          const isIos = deviceState.platform === 'ios';
          return {
            status: hostName === 'ios-chrome' ? 'blocked' : 'pass',
            statusReason:
              hostName === 'ios-chrome'
                ? 'supplementary-non-blocking'
                : 'mock-5-checkpoints-passed',
            runId: `${batchId}-${deviceState.alias}-${hostName}`,
            hostInfo: {
              browserKind: hostName === 'browser' ? (isIos ? 'safari' : 'chrome') : hostName,
              packageName:
                hostName === 'browser'
                  ? isIos
                    ? 'com.apple.mobilesafari'
                    : 'com.android.chrome'
                  : 'mock.pkg',
              installed: true,
              version: isIos ? '27.2' : '104.0',
            },
            metricsSummary: {
              requestedBackend: 'auto',
              actualBackend: isIos ? 'webgpu' : 'wgpu-webgl2',
              fallbackReason: isIos ? null : 'webgpu-unavailable-in-host',
              executionMode: 'split-worker',
              workerCount: 3,
              effectiveQuality: 'device-default',
              canvasDrawingSize: '720x1290',
              devicePixelRatio: 3,
              completedReadyFramesCold: 64,
              completedReadyFramesRestart: 62,
              startup: { coldFirstSceneFrameMs: 1200, coldFrame60Ms: 2400 },
              steadyPerfSummary: {
                repeats: 3,
                meanIntervalMs: 28.4,
                p50IntervalMs: 27.9,
                p95IntervalMs: 32.8,
                p99IntervalMs: 34.5,
                maxIntervalMs: 41.6,
                worst1sWindowMs: 31.0,
                columns: {
                  completedFrameInterval: {
                    samples: 120,
                    meanMs: 28.4,
                    p50Ms: 27.9,
                    p95Ms: 32.8,
                    p99Ms: 34.5,
                    maxMs: 41.6,
                  },
                  screenPresentTimestampMs: {
                    value: null,
                    unavailableReason:
                      'browser-web-api-does-not-expose-os-display-present-timestamps',
                  },
                },
              },
            },
          };
        };

      const fakeServer = async () => ({ port: 19443, close: async () => {} });
      const fakeProbe = async (dev) => ({
        alias: dev.alias,
        model: dev.expectedModel,
        osSummary: dev.platform === 'ios' ? 'iOS 27.2.1' : 'Android 12',
        hosts: {
          browser: { installed: true, version: dev.platform === 'ios' ? '27.2' : '104.0' },
          safari: { installed: dev.platform === 'ios', version: '27.2' },
          chrome: { installed: true, version: dev.platform === 'ios' ? '159.8' : '104.0' },
        },
      });
      const hostExecutors = {
        browser: makeMockHost('browser'),
        'ios-chrome': makeMockHost('ios-chrome'),
        webview: makeMockHost('webview'),
        native: makeMockHost('native'),
      };

      // Pass 1: dimensity-8100 preempted after 1 cell (browser); kirin-9000 & iphone-13-pro finish all 3 primary hosts + supplementary ios-chrome!
      const pass1 = await runOrResumeBatch({
        mode: 'run',
        batchId: 'preempt-demo',
        labRoot: tmpRoot,
        selectedHosts: ['browser', 'webview', 'native', 'ios-chrome'],
        poolStatus: makeFakePoolStatus(),
        probeFn: fakeProbe,
        hostExecutors,
        startServerFn: fakeServer,
        buildManifest: makeFakeBuild(),
        stopAfterDeviceCells: { 'dimensity-8100': 1 },
      });

      assert.ok(maxTotalConcurrency >= 2, 'Expected cross-device parallelism >= 2');
      assert.equal(maxPerDeviceConcurrency, 1, 'Expected strict per-device serial execution');
      assert.equal(
        pass1.batch.counts.totalCells,
        12,
        'Supplementary ios-chrome must not inflate 12-cell primary matrix',
      );
      assert.equal(pass1.batch.counts.passedCells, 7); // dimensity:1 + kirin:3 + iphone:3
      assert.equal(pass1.batch.counts.blockedCells, 0); // supplementary ios-chrome is non-blocking!
      assert.equal(pass1.batch.counts.concludedCells, 7);
      assert.equal(pass1.batch.counts.pendingCells, 5); // snapdragon:3 + dimensity:2
      assert.equal(pass1.supplementaryCells.length, 1);
      assert.equal(pass1.supplementaryCells[0].cellId, 'iphone-13-pro:ios-chrome');

      executionLog.length = 0;

      // Pass 2: resume -- ONLY dimensity-8100:webview & dimensity-8100:native execute!
      const pass2 = await runOrResumeBatch({
        mode: 'resume',
        batchId: 'preempt-demo',
        labRoot: tmpRoot,
        selectedHosts: ['browser', 'webview', 'native'],
        poolStatus: makeFakePoolStatus(),
        probeFn: fakeProbe,
        hostExecutors,
        startServerFn: fakeServer,
        buildManifest: makeFakeBuild(),
      });

      assert.deepEqual(executionLog, ['dimensity-8100:webview', 'dimensity-8100:native']);
      assert.equal(pass2.batch.resumedCount, 1);
      assert.equal(pass2.batch.counts.passedCells, 9);
      assert.equal(pass2.batch.counts.concludedCells, 9);
      assert.equal(pass2.batch.counts.pendingCells, 3);

      // Reject resume on build SHA mismatch
      await assert.rejects(
        () =>
          runOrResumeBatch({
            mode: 'resume',
            batchId: 'preempt-demo',
            labRoot: tmpRoot,
            selectedHosts: ['browser'],
            poolStatus: makeFakePoolStatus(),
            probeFn: fakeProbe,
            hostExecutors,
            startServerFn: fakeServer,
            buildManifest: makeFakeBuild('f'.repeat(64)),
          }),
        /Build digest mismatch on resume/,
      );

      // Reject resume on device serial replacement
      await assert.rejects(
        () =>
          runOrResumeBatch({
            mode: 'resume',
            batchId: 'preempt-demo',
            labRoot: tmpRoot,
            selectedHosts: ['browser'],
            poolStatus: makeFakePoolStatus({ swapDimensitySerial: 'SWAPPED_OTHER_SERIAL' }),
            probeFn: fakeProbe,
            hostExecutors,
            startServerFn: fakeServer,
            buildManifest: makeFakeBuild(),
          }),
        /Device identity changed for slot/,
      );

      const report = generateBatchReports({ batchId: 'preempt-demo', labRoot: tmpRoot });
      const jsonReport = JSON.parse(readFileSync(report.jsonPath, 'utf8'));
      const htmlReport = readFileSync(report.htmlPath, 'utf8');
      assert.equal(jsonReport.counts.totalCells, 12);
      assert.equal(jsonReport.counts.concludedCells, 9);
      assert.equal(jsonReport.counts.passedCells, 9);
      assert.equal(jsonReport.supplementaryCells.length, 1);
      assert.ok(htmlReport.includes('Safari - PASS - webgpu'));
      assert.ok(htmlReport.includes('Supplementary Host Verification'));
      assert.ok(
        htmlReport.includes('null (browser-web-api-does-not-expose-os-display-present-timestamps)'),
      );

      const cmp = compareBatches(pass2.batchDir, pass2.batchDir);
      assert.equal(cmp.cells.length, 12);
      assert.equal(
        cmp.cells.every((c) => !c.statusChanged),
        true,
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('discriminates blank/dark-cover screenshots from 8-bit and 16-bit Display-P3 real 3D scene screenshots', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'mlab-png-'));
    try {
      const darkPath = join(tmpRoot, 'loading-cover.png');
      writeSyntheticPng(darkPath, 160, 240, () => [11, 13, 16, 255], 8);
      const darkRes = analyzePngScreenshot(darkPath);
      assert.equal(darkRes.validPng, true);
      assert.equal(darkRes.looksLikeReal3dScene, false);

      for (const depth of [8, 16]) {
        const scenePath = join(tmpRoot, `real-scene-${depth}bit.png`);
        writeSyntheticPng(
          scenePath,
          160,
          240,
          (x, y) => {
            if (y < 90) return [70, 130, 210, 255];
            if (x > 65 && x < 95 && y < 155) return [210, 55, 45, 255];
            return [((x * 7) % 180) + 40, ((y * 5) % 160) + 45, (((x + y) * 3) % 150) + 50, 255];
          },
          depth,
        );
        const sceneRes = analyzePngScreenshot(scenePath);
        assert.equal(sceneRes.validPng, true);
        assert.equal(sceneRes.looksLikeReal3dScene, true);
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
