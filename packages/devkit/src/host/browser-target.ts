/**
 * Browser bundle syntax floor: Safari 15.0+ (first iOS WebGL2 + top-level await release)
 * and matching Chromium/Firefox baselines. Lowers ES2022+ syntax such as class static
 * initialization blocks (Safari 16.4+) while preserving native top-level await.
 */
export const BROWSER_BUILD_TARGET = [
  'es2021',
  'chrome89',
  'edge89',
  'firefox89',
  'safari15',
] as const;

export type BuildTargetPlatformKind = 'browser' | 'native' | 'player' | 'wechat';

export function buildTargetForPlatform(kind: BuildTargetPlatformKind): string | string[] {
  if (kind === 'wechat') return 'chrome70';
  if (kind === 'native' || kind === 'player') return 'esnext';
  return [...BROWSER_BUILD_TARGET];
}
