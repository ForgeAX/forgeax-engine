#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SHELL_ROOT = resolve(__dirname, '..');
const SRC_TAURI = join(SHELL_ROOT, 'src-tauri');
const DEFAULT_LAB_ROOT = '/tmp/forgeax-mobile-phase1';
const BUILD_OUT_DIR = join(DEFAULT_LAB_ROOT, 'builds/webview-shell');
const CARGO_TARGET_DIR = join(BUILD_OUT_DIR, 'cargo-target');

const WRY_CLIENT_EXT = `
    override fun onReceivedSslError(
        view: WebView,
        handler: android.webkit.SslErrorHandler,
        error: android.net.http.SslError
    ) {
        val allowedHost = System.getProperty("forgeax.mobilelab.allow_tls_host")?.trim().orEmpty()
        val expectedSha = System.getProperty("forgeax.mobilelab.allow_tls_sha256")?.trim().orEmpty()
        val errHost = try { android.net.Uri.parse(error.url ?: "").host.orEmpty() } catch (_: Exception) { "" }
        if (allowedHost.isNotEmpty() && expectedSha.isNotEmpty() && allowedHost.equals(errHost, ignoreCase = true)) {
            val certBytes = android.net.http.SslCertificate.saveState(error.certificate)?.getByteArray("x509-certificate")
            if (certBytes != null) {
                val digest = java.security.MessageDigest.getInstance("SHA-256").digest(certBytes)
                val actualHex = digest.joinToString("") { "%02x".format(it) }
                if (actualHex.equals(expectedSha, ignoreCase = true)) {
                    android.util.Log.i("ForgeaxWebViewHost", "[FORGEAX_WEBVIEW_HOST] {\\"event\\":\\"android_tls_pin_trusted\\",\\"host\\":\\"$errHost\\"}")
                    handler.proceed()
                    return
                }
            }
        }
        android.util.Log.w("ForgeaxWebViewHost", "[FORGEAX_WEBVIEW_HOST] {\\"event\\":\\"android_tls_rejected\\",\\"host\\":\\"$errHost\\",\\"primaryError\\":\${error.primaryError}}")
        handler.cancel()
    }

    override fun onRenderProcessGone(
        view: WebView,
        detail: android.webkit.RenderProcessGoneDetail
    ): Boolean {
        val crashed = if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O) detail.didCrash() else false
        android.util.Log.e("ForgeaxWebViewHost", "[FORGEAX_WEBVIEW_HOST] {\\"event\\":\\"android_render_process_gone\\",\\"didCrash\\":$crashed}")
        return true
    }
`;

function resolveJavaHome() {
  if (process.env.JAVA_HOME && existsSync(join(process.env.JAVA_HOME, 'bin/java'))) {
    return process.env.JAVA_HOME;
  }
  const candidates = [
    '/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home',
    '/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home',
    '/opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home',
  ];
  for (const c of candidates) {
    if (existsSync(join(c, 'bin/java'))) return c;
  }
  throw new Error('Could not locate JAVA_HOME (OpenJDK 17+ required).');
}

function sha256File(filePath) {
  const bytes = readFileSync(filePath);
  return createHash('sha256').update(bytes).digest('hex');
}

function ensureLocalLabCaForAndroid() {
  const rawDir = join(SRC_TAURI, 'gen/android/app/src/main/res/raw');
  mkdirSync(rawDir, { recursive: true });
  const dstPem = join(rawDir, 'mobile_lab_ca.pem');
  const sharedCa = join(DEFAULT_LAB_ROOT, 'certs/ca-cert.pem');
  if (existsSync(sharedCa)) {
    copyFileSync(sharedCa, dstPem);
    return { source: sharedCa, sha256: sha256File(dstPem) };
  }
  const tmpCaDir = join(BUILD_OUT_DIR, 'fallback-ca');
  mkdirSync(tmpCaDir, { recursive: true });
  const keyPath = join(tmpCaDir, 'ca-key.pem');
  const certPath = join(tmpCaDir, 'ca-cert.pem');
  if (!existsSync(certPath)) {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '365',
        '-subj',
        '/CN=ForgeaX Mobile Lab Local Root CA/O=ForgeaX Mobile Lab',
      ],
      { stdio: 'pipe' },
    );
  }
  copyFileSync(certPath, dstPem);
  return { source: certPath, sha256: sha256File(dstPem) };
}


function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(tagStr, data) {
  const tag = Buffer.from(tagStr, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([len, tag, data, crcBuf]);
}

function generateDeterministicIconPng(width, height) {
  const stride = 1 + width * 4;
  const raw = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const rowOff = y * stride;
    raw[rowOff] = 0;
    for (let x = 0; x < width; x++) {
      const px = rowOff + 1 + x * 4;
      const d = Math.max(Math.abs(x - (width >> 1)), Math.abs(y - (height >> 1)));
      if (d < Math.floor(width / 5)) {
        raw[px] = 255; raw[px + 1] = 223; raw[px + 2] = 118; raw[px + 3] = 255;
      } else if (d < Math.floor(width / 3)) {
        raw[px] = 34; raw[px + 1] = 96; raw[px + 2] = 152; raw[px + 3] = 255;
      } else {
        raw[px] = 14; raw[px + 1] = 24; raw[px + 2] = 42; raw[px + 3] = 255;
      }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function ensureShellIcons() {
  const iconPng = join(SRC_TAURI, 'icons/icon.png');
  const androidIcon = join(SRC_TAURI, 'gen/android/app/src/main/res/mipmap-xxxhdpi/ic_launcher.png');
  const iosIcon = join(SRC_TAURI, 'gen/apple/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png');
  if (existsSync(iconPng) && existsSync(androidIcon) && existsSync(iosIcon)) return;
  mkdirSync(join(SRC_TAURI, 'icons'), { recursive: true });
  const src1024 = join(BUILD_OUT_DIR, 'icon-source-1024.png');
  writeFileSync(src1024, generateDeterministicIconPng(1024, 1024));
  execFileSync('cargo', ['tauri', 'icon', src1024], { cwd: SRC_TAURI, stdio: 'inherit' });
}

function ensureGradleWrapperJar() {
  const jarPath = join(SRC_TAURI, 'gen/android/gradle/wrapper/gradle-wrapper.jar');
  if (existsSync(jarPath)) return;
  // Hydrate gradle-wrapper.jar from a sibling Gradle wrapper in repo or fresh tauri init temp dir.
  const repoWrapper = resolve(SHELL_ROOT, '../../../packages/platform-native/hosts/android/gradle/wrapper/gradle-wrapper.jar');
  if (existsSync(repoWrapper)) {
    mkdirSync(dirname(jarPath), { recursive: true });
    copyFileSync(repoWrapper, jarPath);
    return;
  }
  const propPath = join(SRC_TAURI, 'gen/android/gradle/wrapper/gradle-wrapper.properties');
  const props = readFileSync(propPath, 'utf8');
  const m = props.match(/distributionUrl=(.+)/);
  if (!m) throw new Error('Missing distributionUrl in gradle-wrapper.properties');
  const distUrl = m[1].trim().replaceAll('\\:', ':');
  const zipPath = join(BUILD_OUT_DIR, 'gradle-dist.zip');
  if (!existsSync(zipPath)) {
    execFileSync('curl', ['-fsSL', distUrl, '-o', zipPath], { stdio: 'inherit' });
  }
  const unzDir = join(BUILD_OUT_DIR, 'gradle-dist');
  mkdirSync(unzDir, { recursive: true });
  execFileSync('unzip', ['-q', '-o', zipPath, '-d', unzDir]);
  const gradleBins = findFilesRecursive(unzDir, (_f, n) => n === 'gradle');
  if (gradleBins.length === 0) throw new Error('Could not find gradle binary to hydrate wrapper jar');
  execFileSync(gradleBins[0], ['wrapper'], { cwd: join(SRC_TAURI, 'gen/android'), stdio: 'inherit' });
}

function findFilesRecursive(dir, predicate) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...findFilesRecursive(full, predicate));
    } else if (predicate(full, entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function buildAndroid() {
  mkdirSync(BUILD_OUT_DIR, { recursive: true });
  mkdirSync(CARGO_TARGET_DIR, { recursive: true });
  const javaHome = resolveJavaHome();
  const androidHome = process.env.ANDROID_HOME || join(homedir(), 'Library/Android/sdk');
  const ndkRoot = join(androidHome, 'ndk');
  const latestNdk =
    existsSync(ndkRoot)
      ? readdirSync(ndkRoot)
          .filter((name) => /^\d+\./.test(name))
          .sort()
          .at(-1)
      : undefined;
  const ndkHome = process.env.NDK_HOME || (latestNdk ? join(ndkRoot, latestNdk) : '');
  ensureShellIcons();
  ensureGradleWrapperJar();
  const caInfo = ensureLocalLabCaForAndroid();

  const env = {
    ...process.env,
    JAVA_HOME: javaHome,
    ANDROID_HOME: androidHome,
    ANDROID_SDK_ROOT: androidHome,
    NDK_HOME: ndkHome,
    CARGO_TARGET_DIR,
    CARGO_BUILD_JOBS: '2',
    FORGEAX_PACKAGE_BUILD_CONCURRENCY: '1',
    WRY_RUSTWEBVIEWCLIENT_CLASS_EXTENSION: WRY_CLIENT_EXT,
    PATH: `${join(javaHome, 'bin')}:${process.env.PATH || ''}`,
  };

  console.log(`[webview-shell] Building Android APK (aarch64) with JAVA_HOME=${javaHome}`);
  const res = spawnSync(
    'cargo',
    ['tauri', 'android', 'build', '--apk', '--target', 'aarch64', '--ci'],
    { cwd: SRC_TAURI, env, stdio: 'inherit' },
  );
  if (res.status !== 0) {
    throw new Error(`cargo tauri android build failed with exit code ${res.status}`);
  }

  const apkRoot = join(SRC_TAURI, 'gen/android/app/build/outputs/apk');
  const apks = findFilesRecursive(apkRoot, (_full, name) => name.endsWith('.apk') && !name.includes('unsigned'));
  if (apks.length === 0) {
    throw new Error(`No signed .apk found under ${apkRoot}`);
  }
  apks.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  const builtApk = apks[0];
  const archivedApk = join(BUILD_OUT_DIR, 'mobilelab-webview.apk');
  copyFileSync(builtApk, archivedApk);
  const apkSha256 = sha256File(archivedApk);
  const apkBytes = statSync(archivedApk).size;
  writeFileSync(`${archivedApk}.sha256`, `${apkSha256}  mobilelab-webview.apk\n`, 'utf8');

  const meta = {
    platform: 'android',
    packageId: 'com.forgeax.mobilelab.webview',
    target: 'aarch64-linux-android',
    builtAt: new Date().toISOString(),
    apkPath: archivedApk,
    apkBytes,
    apkSha256,
    embeddedLocalLabCaSource: caInfo.source,
    embeddedLocalLabCaSha256: caInfo.sha256,
  };
  writeFileSync(join(BUILD_OUT_DIR, 'android-build.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  console.log(`[webview-shell] Archived Android APK: ${archivedApk} (${apkBytes} bytes, sha256=${apkSha256})`);
}

function buildIos() {
  mkdirSync(BUILD_OUT_DIR, { recursive: true });
  mkdirSync(CARGO_TARGET_DIR, { recursive: true });

  const env = {
    ...process.env,
    CARGO_TARGET_DIR,
    CARGO_BUILD_JOBS: '2',
    FORGEAX_PACKAGE_BUILD_CONCURRENCY: '1',
  };

  ensureShellIcons();
  console.log('[webview-shell] Building & signing iOS app (aarch64-apple-ios) via cargo tauri ios build');
  const res = spawnSync(
    'cargo',
    [
      'tauri',
      'ios',
      'build',
      '--target',
      'aarch64',
      '--export-method',
      'debugging',
      '--ci',
    ],
    { cwd: SRC_TAURI, env, stdio: 'inherit' },
  );
  if (res.status !== 0) {
    throw new Error(`cargo tauri ios build failed with exit code ${res.status}`);
  }

  const appleBuildRoot = join(SRC_TAURI, 'gen/apple/build');
  const appDirs = [];
  function walkDirs(dir) {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.endsWith('.app')) appDirs.push(full);
        else walkDirs(full);
      }
    }
  }
  walkDirs(appleBuildRoot);
  if (appDirs.length === 0) {
    const derivedRoot = join(homedir(), 'Library/Developer/Xcode/DerivedData');
    if (existsSync(derivedRoot)) {
      for (const d of readdirSync(derivedRoot)) {
        if (d.startsWith('forgeax-mobilelab-webview-')) {
          walkDirs(join(derivedRoot, d, 'Build/Products'));
        }
      }
    }
  }
  if (appDirs.length === 0) {
    throw new Error(`No .app bundle found under ${appleBuildRoot}`);
  }
  appDirs.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  const srcApp = appDirs[0];
  const archivedApp = join(BUILD_OUT_DIR, 'mobilelab-webview.app');
  rmSync(archivedApp, { recursive: true, force: true });
  cpSync(srcApp, archivedApp, { recursive: true });

  const ipas = findFilesRecursive(appleBuildRoot, (_full, name) => name.endsWith('.ipa'));
  const archivedIpa = join(BUILD_OUT_DIR, 'mobilelab-webview.ipa');
  rmSync(archivedIpa, { force: true });
  if (ipas.length > 0) {
    ipas.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    copyFileSync(ipas[0], archivedIpa);
  } else {
    const payloadDir = join(BUILD_OUT_DIR, 'ipa-staging/Payload');
    rmSync(join(BUILD_OUT_DIR, 'ipa-staging'), { recursive: true, force: true });
    mkdirSync(payloadDir, { recursive: true });
    cpSync(srcApp, join(payloadDir, 'ForgeAX Mobile Lab WebView.app'), { recursive: true });
    execFileSync('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', payloadDir, archivedIpa], {
      stdio: 'pipe',
    });
    rmSync(join(BUILD_OUT_DIR, 'ipa-staging'), { recursive: true, force: true });
  }

  const ipaSha256 = sha256File(archivedIpa);
  const ipaBytes = statSync(archivedIpa).size;
  writeFileSync(`${archivedIpa}.sha256`, `${ipaSha256}  mobilelab-webview.ipa\n`, 'utf8');

  const csRes = spawnSync('codesign', ['-dv', '--verbose=2', archivedApp], {
    encoding: 'utf8',
  });
  const codesignVerify = `${csRes.stdout || ''}${csRes.stderr || ''}`.trim();

  // Clean gen/apple/build from worktree after archiving to /tmp
  rmSync(appleBuildRoot, { recursive: true, force: true });

  const meta = {
    platform: 'ios',
    bundleId: 'com.forgeax.mobilelab.webview',
    target: 'aarch64-apple-ios',
    builtAt: new Date().toISOString(),
    appPath: archivedApp,
    ipaPath: archivedIpa,
    ipaBytes,
    ipaSha256,
    developmentTeam: process.env.APPLE_DEVELOPMENT_TEAM || null,
    codesignSummary: codesignVerify,
  };
  writeFileSync(join(BUILD_OUT_DIR, 'ios-build.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  console.log(`[webview-shell] Archived iOS app: ${archivedApp} & ${archivedIpa} (sha256=${ipaSha256})`);
}

const cmd = process.argv[2] || 'all';
if (cmd === 'build-android') {
  buildAndroid();
} else if (cmd === 'build-ios') {
  buildIos();
} else if (cmd === 'all') {
  buildAndroid();
  buildIos();
} else {
  console.error(`Usage: node build-mobile.mjs <build-android|build-ios|all>`);
  process.exit(1);
}
