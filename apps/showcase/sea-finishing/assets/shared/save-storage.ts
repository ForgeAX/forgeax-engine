/** Web Storage is shared by an entire origin, so a deployed subdirectory needs its own save keys. */
export function gameSaveKey(key: string, pathname = globalThis.location?.pathname ?? '/'): string {
  const directory = pathname.replace(/\/index\.html$/, '').replace(/\/+$/, '');
  return directory ? `${key}:${directory}` : key;
}
