type HistoryEntry = { url: URL; state: unknown };

/** Same-document session entries for a native window with a single document. */
export function createSessionHistory(url: string, onTraverse: (state: unknown) => void) {
  const origin = new URL(url).origin;
  const entries: HistoryEntry[] = [{ url: new URL(url), state: null }];
  let index = 0;
  const current = (): HistoryEntry => {
    const item = entries[index];
    if (!item) throw new Error('Session history index out of bounds');
    return item;
  };
  const location = () => current().url;
  const entry = (state: unknown, url?: string | URL | null): HistoryEntry => {
    const next = url == null ? location() : new URL(url, location());
    if (next.origin !== origin)
      throw new DOMException('History URL is cross-origin', 'SecurityError');
    return { url: next, state: structuredClone(state) };
  };
  const go = (delta = 0) => {
    if (!Number.isFinite(delta) || Math.trunc(delta) === 0) return;
    setTimeout(() => {
      const next = index + Math.trunc(delta);
      if (next < 0 || next >= entries.length) return;
      index = next;
      onTraverse(structuredClone(current().state));
    }, 0);
  };
  const history = {
    get length() {
      return entries.length;
    },
    get state() {
      return current().state;
    },
    pushState(state: unknown, _title: string, url?: string | URL | null) {
      entries.splice(index + 1, entries.length, entry(state, url));
      index++;
    },
    replaceState(state: unknown, _title: string, url?: string | URL | null) {
      entries[index] = entry(state, url);
    },
    go,
    back: () => go(-1),
    forward: () => go(1),
  };
  return { history, location };
}
