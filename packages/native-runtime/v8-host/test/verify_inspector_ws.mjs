#!/usr/bin/env node
// Live Chrome DevTools Protocol (HTTP /json/list + RFC 6455 WebSocket) verification
// against a running `forgeax-v8-host --inspect=<port>` process.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const hostBin = join(here, '..', 'build', 'forgeax-v8-host');
const port = 19229 + Math.floor(Math.random() * 1000);

// Keep host alive for 5 seconds so inspector client can connect, inspect, and evaluate.
const keepAliveScript = join(here, 'inspector_target.mjs');
import { writeFileSync, unlinkSync } from 'node:fs';
writeFileSync(
  keepAliveScript,
  `globalThis.__expectedAnswer = 1337;\nconst t = setTimeout(() => {}, 5000);\nglobalThis.__stopTarget = () => clearTimeout(t);\n`,
  'utf8',
);

const child = spawn(hostBin, [keepAliveScript, `--inspect=${port}`], {
  stdio: ['ignore', 'pipe', 'pipe'],
});

let stderrBuf = '';
child.stderr.on('data', (d) => {
  stderrBuf += d.toString();
});

async function waitForListening() {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (stderrBuf.includes(`ws://127.0.0.1:${port}/forgeax`)) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Inspector did not start listening on port ${port}. stderr:\n${stderrBuf}`);
}

function sendMaskedText(socket, text) {
  const payload = Buffer.from(text, 'utf8');
  const mask = randomBytes(4);
  const hdr = [0x81];
  if (payload.length <= 125) {
    hdr.push(0x80 | payload.length);
  } else {
    hdr.push(0x80 | 126, (payload.length >> 8) & 0xff, payload.length & 0xff);
  }
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
  socket.write(Buffer.concat([Buffer.from(hdr), mask, masked]));
}

function connectWs(targetPort) {
  return new Promise((resolve, reject) => {
    const key = randomBytes(16).toString('base64');
    const expectedAccept = createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    const sock = net.createConnection({ host: '127.0.0.1', port: targetPort }, () => {
      sock.write(
        `GET /forgeax HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );
    });
    let buf = Buffer.alloc(0);
    let upgraded = false;
    const listeners = [];
    const parseFrames = () => {
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        if (buf.length < off + len) return;
        const body = buf.subarray(off, off + len).toString('utf8');
        buf = buf.subarray(off + len);
        if (opcode === 0x1) {
          for (const fn of listeners) fn(body);
        }
      }
    };
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) return;
        const header = buf.subarray(0, idx).toString('utf8');
        buf = buf.subarray(idx + 4);
        if (!header.includes('101 Switching Protocols') || !header.includes(expectedAccept)) {
          reject(new Error(`Bad WS handshake:\n${header}`));
          return;
        }
        upgraded = true;
        resolve({
          send: (obj) => sendMaskedText(sock, JSON.stringify(obj)),
          onMessage: (fn) => listeners.push(fn),
          close: () => sock.end(),
        });
      }
      parseFrames();
    });
    sock.on('error', reject);
  });
}

try {
  await waitForListening();
  // 1. Check HTTP /json/list discovery
  const listResp = await fetch(`http://127.0.0.1:${port}/json/list`);
  const list = await listResp.json();
  if (!Array.isArray(list) || list[0]?.webSocketDebuggerUrl !== `ws://127.0.0.1:${port}/forgeax`) {
    throw new Error(`Unexpected /json/list: ${JSON.stringify(list)}`);
  }
  console.log(`[INSPECTOR 1/3 PASS] HTTP /json/list -> ${list[0].webSocketDebuggerUrl}`);

  // 2. Connect RFC 6455 WebSocket & run Debugger.enable + Runtime.evaluate
  const ws = await connectWs(port);
  const waitReply = (id) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for CDP id=${id}`)), 3000);
      ws.onMessage((raw) => {
        const msg = JSON.parse(raw);
        if (msg.id === id) {
          clearTimeout(timer);
          resolve(msg);
        }
      });
    });

  const p1 = waitReply(1);
  ws.send({ id: 1, method: 'Debugger.enable' });
  const r1 = await p1;
  if (!r1.result?.debuggerId) throw new Error(`Debugger.enable failed: ${JSON.stringify(r1)}`);
  console.log(`[INSPECTOR 2/3 PASS] CDP Debugger.enable -> debuggerId=${r1.result.debuggerId}`);

  const p2 = waitReply(2);
  ws.send({
    id: 2,
    method: 'Runtime.evaluate',
    params: { expression: 'globalThis.__expectedAnswer * 2', returnByValue: true },
  });
  const r2 = await p2;
  if (r2.result?.result?.value !== 2674) {
    throw new Error(`Runtime.evaluate mismatch: ${JSON.stringify(r2)}`);
  }
  console.log(`[INSPECTOR 3/3 PASS] CDP Runtime.evaluate(__expectedAnswer * 2) -> ${r2.result.result.value}`);

  // Cleanly stop target timer so process exits 0
  ws.send({ id: 3, method: 'Runtime.evaluate', params: { expression: 'globalThis.__stopTarget()' } });
  await new Promise((r) => setTimeout(r, 80));
  ws.close();
} finally {
  child.kill('SIGTERM');
  try {
    unlinkSync(keepAliveScript);
  } catch {}
}
