/** The source module behind a pass-through public addon subpath. */
export function upstreamThreeAddon(exportKey) {
  if (exportKey.startsWith('./addons/') && exportKey.endsWith('.js')) {
    return `three/examples/jsm/${exportKey.slice('./addons/'.length)}`;
  }
}
