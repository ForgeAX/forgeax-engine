import { withCombinedSignal } from '@forgeax/engine-platform';
import { DEFAULT_LOAD_PROGRESS_LABELS } from '@forgeax/engine-types';
import type { HostVersions } from './versions.js';

export interface StartupCacheIdentity extends HostVersions {
  readonly project: string;
  readonly version: string;
  readonly revision?: string;
}

/** Keep literal imports visible to Vite CSS preloading and embedded module transport. */
export function startupEntrySource(identity?: StartupCacheIdentity, entry = './main.ts'): string {
  const normal =
    identity === undefined ? entry : `${entry}?forgeax-startup-version=${identity.version}`;
  const retry = `${normal}${normal.includes('?') ? '&' : '?'}forgeax-startup-retry=1`;
  return `try {
    await globalThis.__forgeaxStartup?.ready?.();
    if (new URLSearchParams(globalThis.location?.search ?? '').get('forgeax-startup-retry') === '1')
      await import(${JSON.stringify(retry)});
    else await import(${JSON.stringify(normal)});
  } catch (error) { globalThis.__forgeaxStartup?.fail?.(error); }`;
}

/** Inline browser startup policy: it must exist before any Engine module loads.
 * CacheStorage stays with its owner; the Host never enumerates/deletes origin data. */
export function startupCacheSource(
  identity?: StartupCacheIdentity,
  labels: Readonly<{ game: string; engine: string }> = DEFAULT_LOAD_PROGRESS_LABELS.host,
): string {
  if (identity === undefined) return 'undefined';
  const { version, ...facts } = identity;
  return `(() => {
    if (host !== undefined || !gamePage || query.has('forgeaxWorkspace') || query.has('forgeaxBridge') || query.has('forgeaxBridgeOwner') || !/^https?:$/.test(globalThis.location?.protocol ?? '')) return undefined;
    const identity = ${JSON.stringify(facts).replaceAll('<', '\\u003c')};
    const versionLabels = ${JSON.stringify({ game: labels.game, engine: labels.engine }).replaceAll('<', '\\u003c')};
    const version = ${JSON.stringify(version)}, protocol = 'forgeax-startup-cache/1', retryKey = 'forgeax-startup-retry';
    const original = new URL(location.href), scope = new URL('./', document.baseURI).href;
    const key = 'forgeax.startup/' + encodeURIComponent(identity.project) + '/' + scope;
    const retried = original.searchParams.get(retryKey) === '1';
    let complete = false, recovering = false, owner = false, preparation;
    const cancellation = new AbortController();
    const retire = () => { complete = true; cancellation.abort(); globalThis.removeEventListener('pagehide', retire); };
    globalThis.addEventListener('pagehide', retire, { once: true });
    const withCombinedSignal = (${withCombinedSignal.toString()});
    const withSignal = operation => {
      const timeout = new AbortController();
      const timer = setTimeout(() => timeout.abort(Error('Startup request timed out')), 10000);
      return Promise.resolve().then(() => withCombinedSignal([cancellation.signal, timeout.signal], operation)).finally(() => clearTimeout(timer));
    };
    const read = (s, n) => { try { return globalThis[s]?.getItem(n); } catch { return null; } };
    const write = (s, n, v) => { try { globalThis[s]?.setItem(n, v); } catch {} };
    const remove = (s, n) => { try { globalThis[s]?.removeItem(n); } catch {} };
    const command = (action, timeout) => {
      const controller = globalThis.navigator?.serviceWorker?.controller;
      if (!controller || typeof MessageChannel !== 'function') return Promise.resolve(null);
      return new Promise((resolve, reject) => {
        const channel = new MessageChannel();
        const finish = (error, value) => { clearTimeout(timer); channel.port1.close(); error ? reject(error) : resolve(value); };
        let timer = setTimeout(() => action === 'reset' && owner ? finish(Error('Startup cache owner reset timed out')) : finish(undefined, null), timeout);
        channel.port1.onmessage = event => {
          const response = event.data;
          if (response?.protocol !== protocol) return;
          owner = true;
          if (response.accepted === true) { clearTimeout(timer); timer = setTimeout(() => finish(Error('Startup cache owner timed out')), 30000); return; }
          finish(response.ok === true ? undefined : Error(response.error ?? 'Startup cache owner failed'), response);
        };
        try { controller.postMessage({ kind: 'forgeax-startup-cache', protocol, action, project: identity.project, version, versions: identity }, [channel.port2]); } catch (error) { finish(error); }
      });
    };
    const refreshHttp = () => withSignal(async signal => {
      const target = new URL(original); target.searchParams.set('forgeax-startup-cache-reset', '1');
      const response = await fetch(target, { cache: 'reload', signal });
      if (!response.ok) throw Error('Startup HTTP cache refresh failed: ' + response.status);
      await response.arrayBuffer();
    });
    const updateController = async () => {
      const workers = globalThis.navigator?.serviceWorker;
      if (!workers?.controller) return;
      await Promise.race([(async () => {
        const reg = await workers.getRegistration(location.href);
        if (!reg) return;
        await reg.update();
        const inst = reg.installing;
        if (inst && !['activated', 'redundant'].includes(inst.state)) await new Promise(r => inst.addEventListener('statechange', () => { if (['activated', 'redundant'].includes(inst.state)) r(); }));
      })(), new Promise(r => setTimeout(r, 5000))]);
    };
    return {
      ready: () => preparation ??= (async () => { const prev = read('localStorage', key); if (prev && prev !== version) await refreshHttp(); await command('prepare', 500); })(),
      complete: () => {
        retire(); write('localStorage', key, version); remove('sessionStorage', key + '/failure');
        if (retried) { const target = new URL(location.href); target.searchParams.delete(retryKey); try { history.replaceState(history.state, '', target); } catch {} }
      },
      retire,
      recover: async (details, onRetry) => {
        if (complete || recovering) return { status: 'disabled' };
        recovering = true;
        if (retried) return { status: 'exhausted', previous: read('sessionStorage', key + '/failure') };
        write('sessionStorage', key + '/failure', versionLabels.game + ' ' + identity.game + ' | ' + versionLabels.engine + ' ' + identity.engine + '\\n' + details.slice(0, 12000));
        onRetry?.();
        try {
          await updateController(); if (complete) return { status: 'disabled' };
          await command('reset', owner ? 30000 : 500); if (complete) return { status: 'disabled' };
          await refreshHttp();
          const modules = [...document.querySelectorAll('script[type=module][src],link[rel=modulepreload][href]')].map(n => n.src || n.href);
          for (let i = 0; i < modules.length; i += 4)
            await Promise.allSettled(modules.slice(i, i + 4).map(url => withSignal(async signal => {
              const res = await fetch(url, { cache: 'reload', signal });
              if (!res.ok) throw Error('Startup module refresh failed: ' + res.status);
              await res.arrayBuffer();
            })));
          if (complete) return { status: 'disabled' };
          const target = new URL(original); target.searchParams.set(retryKey, '1');
          location.replace(target.href);
          return { status: 'reloaded' };
        } catch (error) { return complete ? { status: 'disabled' } : { status: 'failed', error: String(error) }; }
      },
    };
  })()`;
}
