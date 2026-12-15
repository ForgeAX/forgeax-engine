import { randomUUID, createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import WebSocket from 'ws';
import { createHostWebSocketClient } from '@forgeax/engine-devkit/host/transport';
import { HTTP_BATCH_SIZE, SOURCE_OPEN_TOPIC, SOURCE_REPLY_SERVICE } from '../contract.ts';
import { createWorkspaceRequest, VIEW_WORKSPACE_SERVICES } from '@forgeax/view/workspace/contract';
import { bundlePackProgram, taskPackProgramSources } from './program-bundler.mjs';
const RESOURCE_BYTE_BUDGET = 256 * 1024 * 1024;
const HOST_HANDSHAKE_TIMEOUT_MS = 10_000;
export const DEFAULT_HOST_IDLE_MS = 30_000;
export function createNetworkBroker(config, { bundle, trace = () => {}, hostIdleMs = DEFAULT_HOST_IDLE_MS } = {}) {
  const originKey = (url) => {
    const protocol =
      url.protocol === 'ws:' ? 'http:' : url.protocol === 'wss:' ? 'https:' : url.protocol;
    const hostname = ['localhost', '127.0.0.1'].includes(url.hostname) ? 'localhost' : url.hostname;
    return `${protocol}//${hostname}:${url.port}`;
  };
  const origins = new Set([originKey(new URL(config.viewUrl))]);
  const lifetime = new AbortController();
  const hosts = new Map();
  const resources = new Map();
  const sourceRequests = new Map();
  let openingSource;
  const sourceError = (code, hint) => Object.assign(new Error(hint), { code, hint });
  const endOpening = error => {
    if (!openingSource) return;
    const pending = openingSource;
    openingSource = undefined;
    clearTimeout(pending.timer);
    if (error) pending.reject(error); else pending.resolve();
  };
  const retireHost = (id, reason) => {
    const state = hosts.get(id);
    if (!state) return;
    hosts.delete(id);
    state.closed = true;
    for (const request of [...sourceRequests.values()])
      if (request.connectionId === id) request.finish(sourceError('view-source-disconnected', reason));
    for (const request of state.requests.values()) request.abort();
    for (const unsubscribe of state.subscriptions.values()) unsubscribe();
    if (state.client) state.client.close(reason);
    else state.socket.close(1000, reason);
  };
  // The socket lives in Node, while its reader lives in an App document.
  // Abrupt document destruction cannot complete asynchronous Host teardown.
  let lastExpiry = performance.now();
  const expiryInterval = Math.min(hostIdleMs, 1000);
  const expiry = setInterval(() => {
    const now = performance.now();
    const stalled = now - lastExpiry > expiryInterval + hostIdleMs;
    lastExpiry = now;
    // Native bundlers can occupy Node's event loop. A stalled broker cannot
    // judge reader liveness until it has served queued poll requests again.
    if (stalled) {
      for (const state of hosts.values())
        if (state.lastRead !== undefined) state.lastRead = now;
      return;
    }
    for (const [id, state] of hosts)
      if (state.lastRead !== undefined && now - state.lastRead >= hostIdleMs)
        retireHost(id, 'MCP document reader expired');
  }, expiryInterval);
  expiry.unref();
  const admit = (value) => {
    if (!value || typeof value !== 'object') return;
    for (const [key, item] of Object.entries(value)) {
      if (key === 'url' && typeof item === 'string') {
        try {
          const u = new URL(item);
          if (
            ['127.0.0.1', 'localhost'].includes(u.hostname) &&
            u.protocol === 'http:' &&
            u.searchParams.has('forgeaxWorkspaceTarget')
          )
            origins.add(originKey(u));
        } catch {}
      } else if (['endpoint', 'frontendEndpoint'].includes(key) && typeof item === 'string') {
        try {
          const u = new URL(item);
          if (['127.0.0.1', 'localhost'].includes(u.hostname) && u.protocol === 'ws:' &&
              u.pathname === '/__forgeax/view-workspace') origins.add(originKey(u));
        } catch {}
      } else if (item && typeof item === 'object') admit(item);
    }
  };
  const allow = (input) => {
    const url = new URL(input);
    if (!origins.has(originKey(url)) || !['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol))
      throw new Error(`URL outside selected View/project services: ${url.origin}${url.pathname}`);
    return url;
  };
  const store = (bytes, mime, url) => {
    lifetime.signal.throwIfAborted();
    const raw = Buffer.from(bytes);
    const started = performance.now();
    // Pack artifacts may carry binary MIME even when their bytes are WGSL.
    // Choose wire compression by its measured size, independently of domain metadata.
    let compressed = raw.length > 32768 ? gzipSync(raw, { level: 1 }) : raw;
    // Repeated inline base64 must fit gzip's 32 KiB history window inside a
    // batch, including the resource envelope. Leave headroom for metadata and
    // codec differences; retain the cheap level-1 path for large payloads.
    if (compressed.length > 16384 && compressed.length <= 49152) {
      const compact = gzipSync(raw, { level: 6 });
      if (compact.length < compressed.length) compressed = compact;
    }
    const encoding = compressed.length < raw.length ? 'gzip' : undefined;
    const data = encoding ? compressed : raw;
    const id = createHash('sha256').update(data).digest('hex');
    resources.delete(id);
    resources.set(id, { data });
    while (
      [...resources.values()].reduce((sum, value) => sum + value.data.length, 0) >
      RESOURCE_BYTE_BUDGET
    )
      resources.delete(resources.keys().next().value);
    if (raw.length > 32768)
      trace({
        event: 'resource',
        mime,
        originalBytes: raw.length,
        wireBytes: data.length,
        compressMs: Math.round((performance.now() - started) * 100) / 100,
      });
    return {
      resourceId: id,
      bytes: data.length,
      decodedBytes: raw.length,
      ...(encoding ? { encoding } : {}),
      ...(data.length <= 49152 ? { base64: data.toString('base64') } : {}),
      mime,
      url,
    };
  };
  async function requestProgram(input, signal) {
    if (input.kind !== 'worker') return store(await bundlePackProgram(input), 'text/javascript');
    const bundler = broker.bundle ?? bundle;
    if (!bundler) throw new Error('Bundler missing');
    const { entryUrl, sources } = taskPackProgramSources(input, allow);
    const result = await bundler(entryUrl, 'pack-worker', sources, signal);
    return store(result.source, 'text/javascript');
  }
  async function invoke(input, { signal } = {}) {
    lifetime.signal.throwIfAborted();
    const { action } = input;
    if (action === 'program') return requestProgram(input, signal);
    if (action === 'http-batch') {
      if (!Array.isArray(input.requests) || input.requests.length < 1 || input.requests.length > HTTP_BATCH_SIZE)
        throw new Error(`HTTP batch requires one to ${HTTP_BATCH_SIZE} reads`);
      if (input.requests.some(request => !['GET', 'HEAD'].includes(request.method)))
        throw new Error('HTTP batching accepts reads only');
      const replies = await Promise.all(input.requests.map(async request => {
        try { return { ok: true, value: await invoke({ ...request, action: 'http' }, { signal }) }; }
        catch (error) { return { ok: false, error: String(error) }; }
      }));
      return store(JSON.stringify(replies), 'application/json');
    }
    if (action === 'http' || action === 'bundle')
      trace({ event: 'request', action, path: new URL(input.url).pathname });
    if (action === 'http') {
      return requestHttp(input, signal);
    }
    async function requestHttp(input, signal) {
      const url = allow(input.url);
      const response = await fetch(url, {
        method: input.method ?? 'GET',
        headers: input.headers ?? {},
        ...(input.body ? { body: Buffer.from(input.body, 'base64') } : {}),
        redirect: 'error',
        signal: signal
          ? AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(30000)])
          : AbortSignal.any([lifetime.signal, AbortSignal.timeout(30000)]),
      });
      const chunks = [];
      let length = 0;
      for await (const chunk of response.body ?? []) {
        length += chunk.length;
        if (length > RESOURCE_BYTE_BUDGET)
          throw new Error('Response exceeds View transport bound');
        chunks.push(chunk);
      }
      const data = Buffer.concat(chunks, length);
      const headers = Object.fromEntries(response.headers);
      delete headers['content-encoding'];
      delete headers['content-length'];
      if (headers['content-type']?.includes('application/json')) {
        try {
          admit(JSON.parse(data));
        } catch {}
      }
      return {
        status: response.status,
        headers,
        ...store(data, headers['content-type'] ?? 'application/octet-stream', url.href),
      };
    }
    if (action === 'chunk') {
      const resource = resources.get(input.resourceId);
      if (!resource) {
        trace({ event: 'resource-miss', resourceId: input.resourceId });
        throw new Error('Expired resource');
      }
      const offset = input.offset ?? 0;
      if (!Number.isInteger(offset) || offset < 0 || offset > resource.data.length)
        throw new Error('Invalid offset');
      return { base64: resource.data.subarray(offset, offset + 192 * 1024).toString('base64') };
    }
    if (action === 'host-open') {
      const url = allow(input.url);
      if (hosts.size >= 12) throw new Error('Host connection bound exceeded');
      trace({ event: 'host-open', path: url.pathname });
      const socket = new WebSocket(url, { handshakeTimeout: HOST_HANDSHAKE_TIMEOUT_MS });
      const id = randomUUID();
      const state = {
        socket,
        client: undefined,
        queue: [],
        subscriptions: new Map(),
        requests: new Map(),
        closed: false,
        lastRead: undefined,
        appDocumentId: input.appDocumentId,
        displayMode: input.displayMode,
        token: url.searchParams.get('token'),
      };
      hosts.set(id, state);
      const admitted = createHostWebSocketClient(socket);
      const abort = () => socket.close(1000, 'MCP admission cancelled');
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      try {
        const client = await admitted;
        state.client = client;
        if (state.closed || lifetime.signal.aborted) throw new Error('MCP service retired');
        // The App can start reading once the socket is admitted.
        state.lastRead = performance.now();
        client.onDisconnect((error) => {
          state.closed = true;
          state.error = error;
          retireHost(id, 'Host disconnected');
        });
        return { connectionId: id, caller: client.caller, generation: client.generation };
      } catch (error) {
        hosts.delete(id);
        socket.close();
        throw error;
      } finally {
        signal?.removeEventListener('abort', abort);
      }
    }
    if (action === 'app-context') {
      for (const state of hosts.values())
        if (state.appDocumentId === input.appDocumentId) state.displayMode = input.displayMode;
      return {};
    }
    const state = hosts.get(input.connectionId);
    if (state && state.appDocumentId !== input.appDocumentId) throw new Error('Host connection belongs to another App document');
    if (action === 'host-request') {
      if (!state || state.closed) throw new Error('Host connection retired');
      const requestId = input.requestId;
      if (typeof requestId !== 'string' || state.requests.has(requestId))
        throw new Error('Unique Host request ID required');
      if (state.requests.size >= 512) throw new Error('Host pending request bound exceeded');
      const controller = new AbortController();
      state.requests.set(requestId, controller);
      const started = performance.now();
      void (async () => {
        let packet;
        try {
          let value;
          if (input.service === SOURCE_REPLY_SERVICE) {
            const request = sourceRequests.get(input.payload?.requestId);
            const accepted = !!request && request.connectionId === input.connectionId;
            if (accepted) {
              if (input.payload.ok === true) request.finish();
              else request.finish(sourceError('view-source-open-failed', input.payload.error ?? 'View could not open this asset source.'));
            }
            value = { accepted };
          } else value = await state.client.request(input.service, input.payload, {
            signal: controller.signal,
            ...(input.generation === undefined ? {} : { generation: input.generation }),
          });
          admit(value);
          if (input.service === VIEW_WORKSPACE_SERVICES.call && input.payload?.operation === 'project.present'
            && value?.projectDocumentPresentation === 'presenter') {
            state.presented = true;
            if (state.displayMode === 'fullscreen' && state.subscriptions.has(SOURCE_OPEN_TOPIC)
              && openingSource?.appDocumentId === state.appDocumentId) endOpening();
          }
          packet = { ok: true, value, generation: state.client.generation };
        } catch (error) {
          packet = {
            ok: false,
            error: {
              code: error.code,
              expected: error.expected,
              hint: error.hint,
              detail: error.detail,
              message: error.message,
            },
          };
        } finally {
          state.requests.delete(requestId);
        }
        if (state.closed) return;
        trace({
          event: 'host-result',
          service: input.service,
          operation: input.payload?.operation,
          ms: Math.round(performance.now() - started),
          ok: packet.ok,
        });
        state.queue.push({
          requestId,
          response: store(JSON.stringify(packet), 'application/json'),
        });
      })();
      return {};
    }
    if (action === 'host-cancel') {
      state?.requests.get(input.requestId)?.abort();
      return {};
    }
    if (action === 'host-subscribe') {
      if (!state || state.closed) throw new Error('Host connection retired');
      if (input.topic === SOURCE_OPEN_TOPIC) {
        state.subscriptions.set(input.topic, () => {});
        if (state.presented && state.displayMode === 'fullscreen' && openingSource?.appDocumentId === state.appDocumentId) endOpening();
        return {};
      }
      if (!state.subscriptions.has(input.topic))
        state.subscriptions.set(
          input.topic,
          state.client.subscribe(input.topic, (value) => {
            if (state.queue.length >= 1000) {
              state.client.close('MCP event bound exceeded');
              return;
            }
            admit(value);
            state.queue.push({ topic: input.topic, value });
          }),
        );
      return {};
    }
    if (action === 'host-unsubscribe') {
      if (input.topic === SOURCE_OPEN_TOPIC) {
        for (const request of [...sourceRequests.values()])
          if (request.connectionId === input.connectionId) request.finish(sourceError('view-source-disconnected', 'View source receiver retired.'));
      }
      state?.subscriptions.get(input.topic)?.();
      state?.subscriptions.delete(input.topic);
      return {};
    }
    if (action === 'host-read') {
      const read = (connectionId) => {
        const state = hosts.get(connectionId);
        if (state && state.appDocumentId !== input.appDocumentId) throw new Error('Host connection belongs to another App document');
        if (!state)
          return store(
            JSON.stringify({
              events: [],
              closed: true,
              error: { message: 'Host connection retired' },
            }),
            'application/json',
          );
        state.lastRead = performance.now();
        const json = JSON.stringify({
          events: state.queue.splice(0, 100),
          closed: state.closed,
          error: state.error,
        });
        const bytes = Buffer.from(json);
        return bytes.length <= 32768
          ? {
              mime: 'application/json',
              bytes: bytes.length,
              decodedBytes: bytes.length,
              base64: bytes.toString('base64'),
            }
          : store(bytes, 'application/json');
      };
      if (input.connectionIds)
        return {
          connections: input.connectionIds.map((connectionId) => ({
            connectionId,
            response: read(connectionId),
          })),
        };
      return read(input.connectionId);
    }
    if (action === 'host-close') {
      retireHost(input.connectionId, 'MCP document retired');
      return {};
    }
    if (action === 'bundle') {
      const url = allow(input.url);
      const bundler = broker.bundle ?? bundle;
      if (!bundler) throw new Error('Bundler missing');
      const result = await bundler(url.href, input.kind ?? 'module');
      return store(result.source, 'text/javascript', url.href);
    }
    throw new Error('Unknown transport action');
  }
  async function selectSource(file, input, { signal } = {}) {
    const requestSignal = AbortSignal.any([lifetime.signal, ...(signal ? [signal] : []), AbortSignal.timeout(120000)]);
    requestSignal.throwIfAborted();
    if (input.reuse !== false && openingSource && openingSource.appDocumentId !== input.appDocumentId) {
      await new Promise((resolve, reject) => {
        const abort = () => { cleanup(); reject(requestSignal.reason); };
        const cleanup = () => requestSignal.removeEventListener('abort', abort);
        requestSignal.addEventListener('abort', abort, { once: true });
        openingSource.ready.then(() => { cleanup(); resolve(); }, error => { cleanup(); reject(error); });
        if (requestSignal.aborted) abort();
      });
    }
    const candidates = [...hosts.entries()].filter(([, state]) =>
      !state.closed && state.client?.connected && state.presented === true
      && state.displayMode === 'fullscreen' && state.subscriptions.has(SOURCE_OPEN_TOPIC)
      && (input.reuse !== false || state.appDocumentId === input.appDocumentId));
    const presenters = [];
    for (const [connectionId, state] of candidates) {
      // Read the project's single presenter from View authority, not tab order.
      const snapshot = await state.client.request(VIEW_WORKSPACE_SERVICES.call,
        createWorkspaceRequest('tabs.get', {}, { clientId: 'forgeax-mcp-source', token: state.token }), { signal: requestSignal });
      if (snapshot.projectDocumentPresentation === 'presenter') presenters.push([connectionId, state]);
    }
    if (presenters.length > 1) throw sourceError('view-source-page-ambiguous', 'More than one View document claims project presentation. Reconnect View before retrying.');
    if (!presenters.length) {
      // The direct fullscreen diagnostic intentionally owns its current App.
      if (input.reuse === false) return { disposition: 'open' };
      // A different request can reserve initial admission while the authority
      // queries above are in flight. Re-enter the wait path before opening.
      if (openingSource && openingSource.appDocumentId !== input.appDocumentId)
        return selectSource(file, input, { signal: requestSignal });
      if (openingSource?.appDocumentId === input.appDocumentId) return { disposition: 'open' };
      const ready = Promise.withResolvers();
      ready.promise.catch(() => {});
      openingSource = { appDocumentId: input.appDocumentId, ready: ready.promise, resolve: ready.resolve, reject: ready.reject,
        timer: setTimeout(() => endOpening(sourceError('view-source-open-timeout', 'The initial View page did not connect. Retry after closing it.')), 120000) };
      openingSource.timer.unref();
      return { disposition: 'open' };
    }
    const [connectionId, state] = presenters[0];
    requestSignal.throwIfAborted();
    if (hosts.get(connectionId) !== state || state.closed) throw sourceError('view-source-disconnected', 'The selected View page disconnected before delivery.');
    if (sourceRequests.size >= 32) throw sourceError('view-source-busy', 'Wait for pending View resource actions to finish.');
    const requestId = randomUUID();
    await new Promise((resolve, reject) => {
      const abort = () => finish(sourceError('view-source-cancelled', 'View resource action was cancelled or timed out. It may already have applied; do not open a second page.'));
      const finish = error => {
        if (!sourceRequests.delete(requestId)) return;
        requestSignal.removeEventListener('abort', abort);
        if (error) {
          if (!state.closed) state.queue.push({ topic: SOURCE_OPEN_TOPIC, value: { requestId, cancelled: true } });
          reject(error);
        } else resolve();
      };
      sourceRequests.set(requestId, { connectionId, finish });
      requestSignal.addEventListener('abort', abort, { once: true });
      if (requestSignal.aborted) { abort(); return; }
      state.queue.push({ topic: SOURCE_OPEN_TOPIC, value: { requestId, file } });
    });
    return { disposition: 'reused' };
  }
  const broker = {
    invoke,
    selectSource,
    cancelSourceOpening(appDocumentId) {
      if (openingSource?.appDocumentId === appDocumentId)
        endOpening(sourceError('view-source-open-cancelled', 'Initial View page could not open. Retry the resource button.'));
    },
    store,
    admit,
    allow,
    bundle,
    closeDocument(appDocumentId) {
      if (openingSource?.appDocumentId === appDocumentId) endOpening(sourceError('view-source-disconnected', 'Initial View document retired.'));
      for (const [id, state] of hosts)
        if (state.appDocumentId === appDocumentId) retireHost(id, 'MCP App document retired');
    },
    close() {
      endOpening(sourceError('view-source-disconnected', 'MCP service retired'));
      lifetime.abort(new Error('MCP service retired'));
      clearInterval(expiry);
      for (const id of hosts.keys()) retireHost(id, 'MCP service retired');
      resources.clear();
    },
  };
  return broker;
}
