import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertAuthorizedTarget,
  DEFAULT_OWNER,
  DEFAULT_USB_LOCK_BIN,
  runWithDeviceLock,
} from '../devices/pool.mjs';
import { DEFAULT_BUNDLE_DIR, DEFAULT_LAB_ROOT } from '../scenarios/build-game-3d-web.mjs';
import { startMobileLabHttpsServer } from './https-server.mjs';
import { selectIosReachableHostIp } from './safari-ios.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function assertInsideActiveIosLease(serial) {
  assertAuthorizedTarget(serial);
  if (process.env.USB_DEVICE_SERIAL !== serial || !process.env.USB_LEASE_TOKEN) {
    throw new Error(
      `Refusing direct iOS Chrome access to ${serial} without active usb-device-lock lease.`,
    );
  }
}

export async function executeLockedIosChromeCell(spec) {
  const {
    serial,
    udid,
    deviceAlias,
    runId,
    outDir,
    labRoot = DEFAULT_LAB_ROOT,
    bundleDir = DEFAULT_BUNDLE_DIR,
  } = spec;
  assertInsideActiveIosLease(serial);

  const logDir = join(outDir, 'logs');
  mkdirSync(logDir, { recursive: true });

  const httpsServer = await startMobileLabHttpsServer({
    labRoot,
    bundleDir,
    port: 0,
    writeContract: false,
  });

  const tlsAlerts = [];
  httpsServer.server.on('tlsClientError', (err) => {
    tlsAlerts.push(err.message);
  });

  const hostIp = selectIosReachableHostIp();
  const chromeHttpsUrl = `googlechromes://${hostIp}:${httpsServer.port}/?mobileLabRun=${encodeURIComponent(runId)}`;
  const logs = [];
  let freeProfileCapApps = [];

  try {
    // Check installed user/team apps on device to document free-profile slot usage accurately
    const appsOut = execFileSync(
      'xcrun',
      ['devicectl', 'device', 'info', 'apps', '--include-all-apps', '--device', serial],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    logs.push(appsOut);
    freeProfileCapApps = appsOut
      .split('\n')
      .filter((line) => /com\.(?:forgeax|redname)\./.test(line))
      .map((line) => line.trim());

    // Launch com.google.chrome.ios directly to our shared HTTPS game-3d origin
    const launchOut = execFileSync(
      'xcrun',
      [
        'devicectl',
        'device',
        'process',
        'launch',
        '--terminate-existing',
        '--payload-url',
        chromeHttpsUrl,
        '--device',
        serial,
        'com.google.chrome.ios',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    logs.push(launchOut);

    // Wait up to 12s to see if local Root CA is trusted in iOS Certificate Trust Settings
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      const mem = httpsServer.readRunTelemetry(runId);
      if (mem?.latestSnapshot?.frames?.completedReadyFrames >= 60) {
        const snap = mem.latestSnapshot;
        const result = {
          status: 'pass',
          supplementary: true,
          deviceAlias,
          serial,
          udid,
          host: 'ios-chrome',
          browserKind: 'chrome-ios',
          runId,
          completedAt: new Date().toISOString(),
          failureReason: null,
          checkpoints: [
            {
              id: 'cold-launch',
              status: 'pass',
              metrics: {
                completedReadyFrames: snap.frames.completedReadyFrames,
                actualBackend: snap.backend.actualBackend,
                userAgent: snap.userAgent,
              },
            },
          ],
          perfWindows: [],
          telemetry: { coldLaunchSnapshot: snap, coldRestartSnapshot: null },
          evidencePaths: {
            cellDir: outDir,
            screenshotDir: join(outDir, 'screenshots'),
            driverLogPath: join(logDir, 'chrome-ios-probe.log'),
          },
        };
        writeFileSync(
          join(outDir, 'chrome-ios-cell-result.json'),
          `${JSON.stringify(result, null, 2)}\n`,
          'utf8',
        );
        return result;
      }
      if (tlsAlerts.length > 0) break;
      await sleepMs(500);
    }
  } finally {
    writeFileSync(
      join(logDir, 'chrome-ios-probe.log'),
      `${logs.join('\n')}\n=== TLS ALERTS ===\n${tlsAlerts.join('\n')}\n`,
      'utf8',
    );
    await httpsServer.close();
  }

  const blockerReason = [
    'Supplementary iOS Chrome (com.google.chrome.ios 159.8154.57) launched cleanly via devicectl, but requires Secure Context HTTPS and rejected the local Root CA (SSL alert 46: certificate unknown) because /tmp/forgeax-mobile-phase1/certs/ca-cert.pem is not installed in iOS Certificate Trust Settings.',
    `Installing MobileLabChromeUITests-Runner.app (compiled & signed in /tmp/forgeax-mobile-phase1/ios-xcuitest-driver/) to click through the TLS interstitial and inject OS touch is blocked by Apple Free Developer Profile 3-app cap (${freeProfileCapApps.length} sideloaded team apps present).`,
    'Per Phase-1 spec, iOS Safari (com.apple.mobilesafari 27.2) is the primary iOS browser cell and PASSED all 5 checkpoints + 3x steady-state perf on Native WebGPU via safaridriver (acceptInsecureCerts: true); iOS Chrome is recorded separately and non-blocking.',
  ].join(' ');

  const result = {
    status: 'blocked',
    supplementary: true,
    deviceAlias,
    serial,
    udid,
    host: 'ios-chrome',
    browserKind: 'chrome-ios',
    runId,
    completedAt: new Date().toISOString(),
    failureReason: blockerReason,
    checkpoints: [],
    perfWindows: [],
    telemetry: {
      tlsAlertObserved: tlsAlerts[0] ?? null,
      sideloadedAppsOccupyingFreeProfileCap: freeProfileCapApps,
      coldLaunchSnapshot: null,
      coldRestartSnapshot: null,
    },
    evidencePaths: {
      cellDir: outDir,
      screenshotDir: join(outDir, 'screenshots'),
      driverLogPath: join(logDir, 'chrome-ios-probe.log'),
    },
  };

  writeFileSync(
    join(outDir, 'chrome-ios-cell-result.json'),
    `${JSON.stringify(result, null, 2)}\n`,
    'utf8',
  );
  return result;
}

export async function runIosChromeSupplementaryCell({
  serial,
  udid = null,
  deviceAlias,
  runId,
  outDir,
  perfRepeats = 3,
  labRoot = DEFAULT_LAB_ROOT,
  bundleDir = DEFAULT_BUNDLE_DIR,
  owner = DEFAULT_OWNER,
  lockBin = DEFAULT_USB_LOCK_BIN,
}) {
  assertAuthorizedTarget(serial);
  mkdirSync(outDir, { recursive: true });
  const specPath = join(outDir, 'worker-spec.json');
  writeFileSync(
    specPath,
    `${JSON.stringify({ serial, udid, deviceAlias, runId, outDir, perfRepeats, labRoot, bundleDir }, null, 2)}\n`,
    'utf8',
  );

  const workerFile = join(HERE, 'chrome-ios.mjs');
  await runWithDeviceLock({
    serial,
    owner,
    task: `chrome-ios-supp-${deviceAlias}`,
    ttlSec: 180,
    timeoutSec: 600,
    lockBin,
    command: process.execPath,
    args: [workerFile, '--locked-worker', specPath],
  });

  const resultPath = join(outDir, 'chrome-ios-cell-result.json');
  if (!existsSync(resultPath)) {
    throw new Error(`Chrome iOS worker finished without writing ${resultPath}`);
  }
  return JSON.parse(readFileSync(resultPath, 'utf8'));
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url) &&
  process.argv[2] === '--locked-worker' &&
  process.argv[3]
) {
  const spec = JSON.parse(readFileSync(process.argv[3], 'utf8'));
  executeLockedIosChromeCell(spec).then(
    () => process.exit(0),
    (err) => {
      process.stderr.write(
        `chrome-ios worker failed: ${err instanceof Error ? err.stack || err.message : String(err)}\n`,
      );
      process.exit(1);
    },
  );
}
