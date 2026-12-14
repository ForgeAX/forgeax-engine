export type ThemePreference = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

const THEME_STORAGE_KEY = 'blitz-studio-theme';

function readSavedPreference(): ThemePreference {
  try {
    const raw =
      typeof localStorage !== 'undefined' ? localStorage.getItem(THEME_STORAGE_KEY) : null;
    if (raw === 'system' || raw === 'light' || raw === 'dark') return raw;
  } catch {
    // Ignore restricted storage.
  }
  return 'system';
}

function detectSystemTheme(): ResolvedTheme {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  return 'dark';
}

let currentPref: ThemePreference = readSavedPreference();
let currentResolved: ResolvedTheme = currentPref === 'system' ? detectSystemTheme() : currentPref;

const listeners = new Set<(resolved: ResolvedTheme, pref: ThemePreference) => void>();

function applyDomTheme(): void {
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.theme = currentResolved;
    document.documentElement.style.colorScheme = currentResolved;
  }
}

applyDomTheme();

if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
  const mq = window.matchMedia('(prefers-color-scheme: light)');
  const onSystemChange = (): void => {
    if (currentPref !== 'system') return;
    const next: ResolvedTheme = mq.matches ? 'light' : 'dark';
    if (next === currentResolved) return;
    currentResolved = next;
    applyDomTheme();
    for (const fn of listeners) fn(currentResolved, currentPref);
  };
  if (typeof mq.addEventListener === 'function') {
    mq.addEventListener('change', onSystemChange);
  }
}

export function getThemePreference(): ThemePreference {
  return currentPref;
}

export function getResolvedTheme(): ResolvedTheme {
  return currentResolved;
}

export function setThemePreference(next: ThemePreference): void {
  currentPref = next;
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(THEME_STORAGE_KEY, next);
  } catch {
    // Ignore restricted storage.
  }
  currentResolved = next === 'system' ? detectSystemTheme() : next;
  applyDomTheme();
  for (const fn of listeners) fn(currentResolved, currentPref);
}

export function onThemeChange(
  fn: (resolved: ResolvedTheme, pref: ThemePreference) => void,
): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
