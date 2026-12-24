import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import { networkInterfaces } from 'node:os';
import { extname, join, normalize, resolve } from 'node:path';
import {
  DEFAULT_BUNDLE_DIR,
  DEFAULT_LAB_ROOT,
  readExistingBundleManifest,
} from '../scenarios/build-game-3d-web.mjs';

const LOOPBACK_IPV4 = ['127', '0', '0', '1'].join('.');
export const DEFAULT_HTTPS_PORT = 18443;

const FALLBACK_MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.bin': 'application/octet-stream',
  '.bytes': 'application/octet-stream',
  '.ktx2': 'image/ktx2',
});

export const SHARED_WEB_SECURITY_HEADERS = Object.freeze({
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'cross-origin',
});

export function discoverLanIpv4Addresses() {
  const nets = networkInterfaces();
  const ips = new Set();
  for (const entries of Object.values(nets)) {
    for (const info of entries ?? []) {
      const family = typeof info.family === 'string' ? info.family : `IPv${info.family}`;
      if (family === 'IPv4' && !info.internal && info.address) {
        ips.add(info.address);
      }
    }
  }
  return Array.from(ips).sort();
}

export function ensureTlsCertificates({ labRoot = DEFAULT_LAB_ROOT, force = false } = {}) {
  const certDir = join(labRoot, 'certs');
  mkdirSync(certDir, { recursive: true });
  const caKeyPath = join(certDir, 'ca-key.pem');
  const caCertPath = join(certDir, 'ca-cert.pem');
  const serverKeyPath = join(certDir, 'server-key.pem');
  const serverCertPath = join(certDir, 'server-cert.pem');
  const sanMetaPath = join(certDir, 'san.json');

  const lanIps = discoverLanIpv4Addresses();
  const allIps = [LOOPBACK_IPV4, ...lanIps];
  const sanEntries = ['DNS:localhost', ...allIps.map((ip) => `IP:${ip}`)];
  const desiredSanKey = JSON.stringify(sanEntries);

  let reuse =
    !force &&
    existsSync(caCertPath) &&
    existsSync(caKeyPath) &&
    existsSync(serverCertPath) &&
    existsSync(serverKeyPath) &&
    existsSync(sanMetaPath);
  if (reuse) {
    try {
      const prev = JSON.parse(readFileSync(sanMetaPath, 'utf8'));
      if (JSON.stringify(prev.subjectAltNames) !== desiredSanKey) reuse = false;
    } catch {
      reuse = false;
    }
  }

  if (!reuse) {
    const caCnfPath = join(certDir, 'ca-openssl.cnf');
    writeFileSync(
      caCnfPath,
      [
        '[req]',
        'distinguished_name = dn',
        'x509_extensions = v3_ca',
        'prompt = no',
        '[dn]',
        'CN = ForgeaX Mobile Lab Local Root CA',
        'O = ForgeaX Mobile Lab',
        '[v3_ca]',
        'subjectKeyIdentifier = hash',
        'authorityKeyIdentifier = keyid:always,issuer',
        'basicConstraints = critical, CA:TRUE, pathlen:0',
        'keyUsage = critical, keyCertSign, cRLSign',
      ].join('\n'),
      'utf8',
    );
    if (!existsSync(caCertPath) || !existsSync(caKeyPath) || force) {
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
          caKeyPath,
          '-out',
          caCertPath,
          '-days',
          '365',
          '-sha256',
          '-config',
          caCnfPath,
        ],
        { stdio: 'pipe' },
      );
    }

    const csrPath = join(certDir, 'server.csr');
    const leafCnfPath = join(certDir, 'server-openssl.cnf');
    writeFileSync(
      leafCnfPath,
      [
        '[req]',
        'distinguished_name = dn',
        'req_extensions = v3_leaf',
        'prompt = no',
        '[dn]',
        'CN = localhost',
        'O = ForgeaX Mobile Lab',
        '[v3_leaf]',
        'basicConstraints = critical, CA:FALSE',
        'keyUsage = critical, digitalSignature, keyEncipherment',
        'extendedKeyUsage = serverAuth',
        `subjectAltName = ${sanEntries.join(', ')}`,
      ].join('\n'),
      'utf8',
    );
    execFileSync(
      'openssl',
      [
        'req',
        '-new',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-keyout',
        serverKeyPath,
        '-out',
        csrPath,
        '-config',
        leafCnfPath,
      ],
      { stdio: 'pipe' },
    );
    execFileSync(
      'openssl',
      [
        'x509',
        '-req',
        '-in',
        csrPath,
        '-CA',
        caCertPath,
        '-CAkey',
        caKeyPath,
        '-CAcreateserial',
        '-out',
        serverCertPath,
        '-days',
        '365',
        '-sha256',
        '-extfile',
        leafCnfPath,
        '-extensions',
        'v3_leaf',
      ],
      { stdio: 'pipe' },
    );
    writeFileSync(
      sanMetaPath,
      `${JSON.stringify({ subjectAltNames: sanEntries, generatedAt: new Date().toISOString() }, null, 2)}\n`,
      'utf8',
    );
  }

  const caCertPem = readFileSync(caCertPath, 'utf8');
  const serverCertPem = readFileSync(serverCertPath, 'utf8');
  const serverKeyPem = readFileSync(serverKeyPath, 'utf8');
  const caX509 = new X509Certificate(caCertPem);
  const serverX509 = new X509Certificate(serverCertPem);
  const spkiDer = serverX509.publicKey.export({ type: 'spki', format: 'der' });
  const spkiSha256Base64 = createHash('sha256').update(spkiDer).digest('base64');

  return {
    certDir,
    caCertPath,
    serverCertPath,
    serverKeyPath,
    caCertPem,
    serverCertPem,
    serverKeyPem,
    caSha256Fingerprint: caX509.fingerprint256,
    serverCertSha256Fingerprint: serverX509.fingerprint256,
    serverSpkiSha256Base64: spkiSha256Base64,
    subjectAltNames: sanEntries,
    lanIps,
  };
}

function loadArtifactMetadataMap(bundleDir) {
  const distJsonPath = join(bundleDir, 'forgeax-dist.json');
  const map = new Map();
  if (!existsSync(distJsonPath)) return map;
  try {
    const parsed = JSON.parse(readFileSync(distJsonPath, 'utf8'));
    for (const item of parsed.artifacts ?? []) {
      if (item?.path) {
        map.set(item.path, {
          mediaType: item.mediaType || null,
          sha256: item.sha256 || null,
        });
      }
    }
  } catch {
    // fallback to extension map
  }
  return map;
}

function cacheControlForPath(relPath) {
  if (relPath === 'index.html' || relPath.endsWith('.json')) {
    return 'no-cache';
  }
  if (
    relPath.startsWith('assets/bundles/') ||
    /-[A-Za-z0-9_-]{8,}\.(?:js|mjs|wasm|css)$/.test(relPath)
  ) {
    return 'public, max-age=31536000, immutable';
  }
  return 'public, max-age=300';
}

function sanitizeRunId(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .slice(0, 128);
}

export function buildWebContract({
  bundleDir = DEFAULT_BUNDLE_DIR,
  port = DEFAULT_HTTPS_PORT,
  manifest,
  tls,
}) {
  const localhostUrl = `https://localhost:${port}/`;
  const lanUrls = tls.lanIps.map((ip) => `https://${ip}:${port}/`);
  return {
    schemaVersion: 'forgeax-mobile-lab-web-contract/v1',
    updatedAt: new Date().toISOString(),
    projectId: manifest.projectId,
    engineCommit: manifest.engineCommit,
    templateGitTree: manifest.templateGitTree,
    bundleDir,
    manifestPath: join(bundleDir, 'build-manifest.json'),
    bundleSha256: manifest.bundleSha256,
    fileCount: manifest.fileCount,
    totalBytes: manifest.totalBytes,
    https: {
      bindHost: '0.0.0.0',
      port,
      localhostUrl,
      lanUrls,
      primaryLanUrl: lanUrls[0] ?? localhostUrl,
      healthPath: '/__mobile-lab/health',
      ingestPath: '/__mobile-lab/ingest',
      runStatusPathPrefix: '/__mobile-lab/runs/',
      runQueryParam: 'mobileLabRun',
      ingestQueryParam: 'mobileLabIngest',
      exampleRunUrl: `${localhostUrl}?mobileLabRun=<runId>`,
    },
    headers: {
      security: SHARED_WEB_SECURITY_HEADERS,
      bundleDigestHeader: 'X-Mobile-Lab-Bundle-Sha256',
      cachePolicy: {
        htmlAndJson: 'no-cache',
        hashedAssets: 'public, max-age=31536000, immutable',
        otherStatic: 'public, max-age=300',
      },
    },
    tls: {
      caCertPath: tls.caCertPath,
      serverCertPath: tls.serverCertPath,
      caSha256Fingerprint: tls.caSha256Fingerprint,
      serverCertSha256Fingerprint: tls.serverCertSha256Fingerprint,
      serverSpkiSha256Base64: tls.serverSpkiSha256Base64,
      subjectAltNames: tls.subjectAltNames,
    },
  };
}

export async function startMobileLabHttpsServer({
  labRoot = DEFAULT_LAB_ROOT,
  bundleDir = DEFAULT_BUNDLE_DIR,
  port = DEFAULT_HTTPS_PORT,
  bindHost = '0.0.0.0',
  writeContract = true,
} = {}) {
  const manifest = readExistingBundleManifest(bundleDir);
  if (!manifest) {
    throw new Error(`Missing game-3d-web build manifest in ${bundleDir}. Run build-web first.`);
  }
  const tls = ensureTlsCertificates({ labRoot });
  const artifactMeta = loadArtifactMetadataMap(bundleDir);
  const ingestDir = join(labRoot, 'ingest');
  mkdirSync(ingestDir, { recursive: true });
  const runMemory = new Map();
  const pageCmdQueues = new Map();
  const pageCmdWaiters = new Map();
  const xcuiQueues = new Map();
  const xcuiWaiters = new Map();
  const POLL_BRIDGE_SNIPPET =
    "\n<script>\n(() => {\n  const sp = new URLSearchParams(location.search);\n  const runId = sp.get('mobileLabRun');\n  if (!runId || sp.get('mobileLabPoll') !== '1') return;\n  let after = 0;\n  let busy = false;\n  const poll = async () => {\n    if (busy) return;\n    busy = true;\n    try {\n      const r = await fetch('/__mobile-lab/cmd/poll?runId=' + encodeURIComponent(runId) + '&after=' + after, { cache: 'no-store' });\n      const data = await r.json();\n      for (const cmd of data.commands || []) {\n        after = Math.max(after, cmd.seq);\n        let ok = true, result = null, error = null;\n        try {\n          const api = globalThis.__forgeaxMobileLab;\n          if (cmd.kind === 'snapshot') result = await api?.snapshot?.();\n          else if (cmd.kind === 'readPlayer') result = await api?.readPlayer?.();\n          else if (cmd.kind === 'inspectControlsRects') result = api?.inspectControlsRects?.() ?? null;\n          else if (cmd.kind === 'lastPointer') result = api?.lastPointer?.() ?? null;\n          else if (cmd.kind === 'beginPerfWindow') result = api?.beginPerfWindow?.(cmd.arg || 'perf') ?? null;\n          else if (cmd.kind === 'endPerfWindow') result = api?.endPerfWindow?.() ?? null;\n          else if (cmd.kind === 'flush') result = await api?.flush?.(cmd.arg || 'poll');\n          else if (cmd.kind === 'startJumpTrace') {\n            const base = Number(cmd.arg || 0);\n            const st = { peakY: base, airborne: false, active: true };\n            globalThis.__mlabJumpTrace = st;\n            const step = async () => {\n              if (!st.active) return;\n              try {\n                const p = await api.readPlayer();\n                if (p?.position) {\n                  if (p.position[1] > st.peakY) st.peakY = p.position[1];\n                  if (p.grounded === false || p.position[1] > base + 0.12) st.airborne = true;\n                }\n              } catch {}\n              requestAnimationFrame(step);\n            };\n            requestAnimationFrame(step);\n            result = true;\n          } else if (cmd.kind === 'stopJumpTrace') {\n            const st = globalThis.__mlabJumpTrace;\n            if (st) st.active = false;\n            result = st || null;\n          }\n        } catch (err) {\n          ok = false;\n          error = err instanceof Error ? err.message : String(err);\n        }\n        await fetch('/__mobile-lab/cmd/reply', {\n          method: 'POST',\n          headers: { 'content-type': 'application/json' },\n          body: JSON.stringify({ runId, seq: cmd.seq, ok, result, error }),\n        });\n      }\n    } catch {}\n    finally { busy = false; }\n  };\n  setInterval(poll, 160);\n})();\n</script>";

  const applyCommonHeaders = (res) => {
    for (const [k, v] of Object.entries(SHARED_WEB_SECURITY_HEADERS)) {
      res.setHeader(k, v);
    }
    res.setHeader('X-Mobile-Lab-Bundle-Sha256', manifest.bundleSha256);
  };

  const sendJsonNoStore = (res, statusCode, bodyObj) => {
    res.statusCode = statusCode;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify(bodyObj));
  };

  const handleBridgeRoutes = (req, res, pathname, urlObj) => {
    if (pathname === '/__mobile-lab/cmd/poll') {
      const runId = sanitizeRunId(urlObj.searchParams.get('runId') || '');
      const after = Number.parseInt(urlObj.searchParams.get('after') || '0', 10) || 0;
      const cmds = (pageCmdQueues.get(runId) || []).filter((c) => c.seq > after);
      sendJsonNoStore(res, 200, { ok: true, commands: cmds });
      return true;
    }
    if (pathname === '/__mobile-lab/cmd/reply' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        try {
          const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const key = `${sanitizeRunId(msg.runId)}:${msg.seq}`;
          const waiter = pageCmdWaiters.get(key);
          if (waiter) {
            pageCmdWaiters.delete(key);
            if (msg.ok) waiter.resolve(msg.result);
            else waiter.reject(new Error(msg.error || 'page cmd failed'));
          }
          sendJsonNoStore(res, 200, { ok: true });
        } catch (e) {
          sendJsonNoStore(res, 400, { ok: false, error: String(e) });
        }
      });
      return true;
    }
    return false;
  };

  const handleXcuiRoutes = (req, res, pathname, urlObj) => {
    if (pathname === '/__mobile-lab/xcui/poll') {
      const session = sanitizeRunId(urlObj.searchParams.get('session') || '');
      const after = Number.parseInt(urlObj.searchParams.get('after') || '0', 10) || 0;
      const cmds = (xcuiQueues.get(session) || []).filter((c) => c.seq > after);
      sendJsonNoStore(res, 200, { ok: true, commands: cmds });
      return true;
    }
    if (pathname === '/__mobile-lab/xcui/reply' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        try {
          const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const key = `${sanitizeRunId(msg.session)}:${msg.seq}`;
          const waiter = xcuiWaiters.get(key);
          if (waiter) {
            xcuiWaiters.delete(key);
            if (msg.ok) waiter.resolve(msg.result ?? null);
            else waiter.reject(new Error(msg.error || 'xcui cmd failed'));
          }
          sendJsonNoStore(res, 200, { ok: true });
        } catch (e) {
          sendJsonNoStore(res, 400, { ok: false, error: String(e) });
        }
      });
      return true;
    }
    if (pathname === '/__mobile-lab/xcui/screenshot' && req.method === 'POST') {
      const session = sanitizeRunId(urlObj.searchParams.get('session') || '');
      const seq = Number.parseInt(urlObj.searchParams.get('seq') || '0', 10);
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const buf = Buffer.concat(chunks);
        const waiter = xcuiWaiters.get(`${session}:${seq}`);
        if (waiter) {
          xcuiWaiters.delete(`${session}:${seq}`);
          waiter.resolve(buf);
        }
        sendJsonNoStore(res, 200, { ok: true, bytes: buf.length });
      });
      return true;
    }
    return false;
  };

  const handleIngestAndRuns = (req, res, pathname) => {
    if (pathname === '/__mobile-lab/health') {
      sendJsonNoStore(res, 200, {
        ok: true,
        bundleSha256: manifest.bundleSha256,
        engineCommit: manifest.engineCommit,
        serverCertSha256Fingerprint: tls.serverCertSha256Fingerprint,
      });
      return true;
    }
    if (pathname === '/__mobile-lab/ingest') {
      if (req.method === 'OPTIONS') {
        res.statusCode = 204;
        res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'content-type');
        res.end();
        return true;
      }
      if (req.method !== 'POST') {
        res.statusCode = 405;
        res.end('Method Not Allowed');
        return true;
      }
      const chunks = [];
      let total = 0;
      req.on('data', (chunk) => {
        total += chunk.length;
        if (total <= 4 * 1024 * 1024) chunks.push(chunk);
      });
      req.on('end', () => {
        try {
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const runId = sanitizeRunId(payload.runId || 'anonymous');
          const record = {
            receivedAt: new Date().toISOString(),
            remoteAddress: req.socket?.remoteAddress || null,
            ...payload,
          };
          appendFileSync(join(ingestDir, `${runId}.jsonl`), `${JSON.stringify(record)}\n`, 'utf8');
          const prev = runMemory.get(runId) ?? {
            runId,
            events: [],
            latestSnapshot: null,
            perfWindows: [],
          };
          prev.events.push({
            event: record.event,
            atMs: record.atMs ?? null,
            receivedAt: record.receivedAt,
          });
          if (record.snapshot) {
            prev.latestSnapshot = record.snapshot;
            writeFileSync(
              join(ingestDir, `${runId}.latest.json`),
              `${JSON.stringify(record.snapshot, null, 2)}\n`,
              'utf8',
            );
          }
          if (record.perfWindow) prev.perfWindows.push(record.perfWindow);
          runMemory.set(runId, prev);
          sendJsonNoStore(res, 200, { ok: true, runId });
        } catch (err) {
          sendJsonNoStore(res, 400, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
      return true;
    }
    if (pathname.startsWith('/__mobile-lab/runs/')) {
      const runId = sanitizeRunId(pathname.slice('/__mobile-lab/runs/'.length));
      const state = runMemory.get(runId) ?? null;
      const latestPath = join(ingestDir, `${runId}.latest.json`);
      const diskSnapshot =
        !state?.latestSnapshot && existsSync(latestPath)
          ? JSON.parse(readFileSync(latestPath, 'utf8'))
          : null;
      sendJsonNoStore(res, 200, {
        ok: true,
        runId,
        events: state?.events ?? [],
        perfWindows: state?.perfWindows ?? [],
        latestSnapshot: state?.latestSnapshot ?? diskSnapshot,
      });
      return true;
    }
    return false;
  };

  const serveStaticAsset = (req, res, pathname, urlObj) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.statusCode = 405;
      res.end('Method Not Allowed');
      return;
    }
    const relRaw = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const relNorm = normalize(relRaw).replaceAll('\\', '/');
    const fullPath = resolve(bundleDir, relNorm);
    const bundleRootResolved = resolve(bundleDir);
    if (
      !fullPath.startsWith(`${bundleRootResolved}/`) &&
      fullPath !== join(bundleRootResolved, 'index.html')
    ) {
      res.statusCode = 403;
      res.end('Forbidden');
      return;
    }
    if (!existsSync(fullPath) || !statSync(fullPath).isFile()) {
      res.statusCode = 404;
      res.end('Not Found');
      return;
    }
    const meta = artifactMeta.get(relNorm);
    const ext = extname(relNorm).toLowerCase();
    const contentType = meta?.mediaType || FALLBACK_MIME[ext] || 'application/octet-stream';
    let bytes = readFileSync(fullPath);
    const isOptInPolledHtml =
      relNorm === 'index.html' && urlObj.searchParams.get('mobileLabPoll') === '1';
    if (isOptInPolledHtml) {
      bytes = Buffer.from(
        bytes.toString('utf8').replace('</head>', `${POLL_BRIDGE_SNIPPET}</head>`),
        'utf8',
      );
    }
    const sha =
      (!isOptInPolledHtml && meta?.sha256) || createHash('sha256').update(bytes).digest('hex');
    const etag = `"sha256-${sha}"`;
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', cacheControlForPath(relNorm));
    res.setHeader('ETag', etag);
    if (req.headers['if-none-match'] === etag) {
      res.statusCode = 304;
      res.end();
      return;
    }
    res.statusCode = 200;
    res.setHeader('Content-Length', bytes.byteLength);
    res.end(req.method === 'HEAD' ? undefined : bytes);
  };

  const server = createHttpsServer(
    { key: tls.serverKeyPem, cert: tls.serverCertPem },
    (req, res) => {
      applyCommonHeaders(res);
      const scheme = ['https', '://'].join('');
      const urlObj = new URL(req.url || '/', `${scheme}localhost`);
      const pathname = decodeURIComponent(urlObj.pathname);
      if (handleBridgeRoutes(req, res, pathname, urlObj)) return;
      if (handleXcuiRoutes(req, res, pathname, urlObj)) return;
      if (handleIngestAndRuns(req, res, pathname)) return;
      serveStaticAsset(req, res, pathname, urlObj);
    },
  );

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, bindHost, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  const boundPort = typeof addr === 'object' && addr ? addr.port : port;
  const contract = buildWebContract({
    bundleDir,
    port: boundPort,
    manifest,
    tls,
  });
  const contractPath = join(labRoot, 'builds/web-contract.json');
  if (writeContract) {
    mkdirSync(join(labRoot, 'builds'), { recursive: true });
    writeFileSync(contractPath, `${JSON.stringify(contract, null, 2)}\n`, 'utf8');
  }

  return {
    server,
    port: boundPort,
    contractPath,
    contract,
    readRunTelemetry: (runId) => runMemory.get(sanitizeRunId(runId)) ?? null,
    sendPageCommand: (runId, kind, arg = null, timeoutMs = 20000) => {
      const cleanId = sanitizeRunId(runId);
      const list = pageCmdQueues.get(cleanId) ?? [];
      const seq = list.length + 1;
      list.push({ seq, kind, arg });
      pageCmdQueues.set(cleanId, list);
      return new Promise((resolveCmd, rejectCmd) => {
        const key = `${cleanId}:${seq}`;
        const timer = setTimeout(() => {
          if (pageCmdWaiters.has(key)) {
            pageCmdWaiters.delete(key);
            rejectCmd(new Error(`Page poll command '${kind}' timed out for ${cleanId}`));
          }
        }, timeoutMs);
        pageCmdWaiters.set(key, {
          resolve: (v) => {
            clearTimeout(timer);
            resolveCmd(v);
          },
          reject: (e) => {
            clearTimeout(timer);
            rejectCmd(e);
          },
        });
      });
    },
    sendXcuiCommand: (session, action, timeoutMs = 30000) => {
      const cleanSession = sanitizeRunId(session);
      const list = xcuiQueues.get(cleanSession) ?? [];
      const seq = list.length + 1;
      list.push({ seq, ...action });
      xcuiQueues.set(cleanSession, list);
      return new Promise((resolveCmd, rejectCmd) => {
        const key = `${cleanSession}:${seq}`;
        const timer = setTimeout(() => {
          if (xcuiWaiters.has(key)) {
            xcuiWaiters.delete(key);
            rejectCmd(new Error(`XCUITest command '${action.kind}' timed out for ${cleanSession}`));
          }
        }, timeoutMs);
        xcuiWaiters.set(key, {
          resolve: (v) => {
            clearTimeout(timer);
            resolveCmd(v);
          },
          reject: (e) => {
            clearTimeout(timer);
            rejectCmd(e);
          },
        });
      });
    },
    close: () =>
      new Promise((resolveClose) => {
        server.close(() => resolveClose());
      }),
  };
}
