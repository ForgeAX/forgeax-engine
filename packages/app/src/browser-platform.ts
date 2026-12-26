import type { HostDeviceFacts } from './configuration-core';

export interface BrowserPlatformNavigator {
  readonly userAgent?: string;
  readonly maxTouchPoints?: number;
}

const IOS_UA_RE = /iPhone|iPad|iPod/i;
const ANDROID_LIKE_UA_RE = /Android|OpenHarmony|HarmonyOS|ArkWeb/i;
const MACINTOSH_UA_RE = /\bMacintosh\b/i;
const NON_SAFARI_DESKTOP_BROWSER_RE =
  /\b(?:Chrome|Chromium|CriOS|Firefox|FxiOS|Edg|EdgA|EdgiOS)\b/i;

/**
 * Classifies the browser host OS/platform from `navigator` facts.
 * Recognizes iOS, iPadOS desktop-mode Safari (`Macintosh` + multi-touch without non-Safari
 * desktop browser tokens), Android, and HarmonyOS / OpenHarmony / ArkWeb hosts.
 */
export function detectBrowserHostPlatform(
  nav: BrowserPlatformNavigator | undefined = globalThis.navigator,
): HostDeviceFacts['platform'] {
  const ua = nav?.userAgent ?? '';
  if (IOS_UA_RE.test(ua)) return 'ios';
  if (
    MACINTOSH_UA_RE.test(ua) &&
    typeof nav?.maxTouchPoints === 'number' &&
    nav.maxTouchPoints > 1 &&
    !NON_SAFARI_DESKTOP_BROWSER_RE.test(ua)
  ) {
    return 'ios';
  }
  if (ANDROID_LIKE_UA_RE.test(ua)) return 'android';
  if (/Windows/i.test(ua)) return 'windows';
  if (/Macintosh|Mac OS/i.test(ua)) return 'macos';
  if (/Linux/i.test(ua)) return 'linux';
  return 'unknown';
}

export function isMobileBrowserHost(
  nav: BrowserPlatformNavigator | undefined = globalThis.navigator,
): boolean {
  const platform = detectBrowserHostPlatform(nav);
  return platform === 'ios' || platform === 'android';
}
