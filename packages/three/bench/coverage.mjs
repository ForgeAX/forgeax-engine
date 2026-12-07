// Shared capture for every lane of the renderer comparison.

/** Rotation every object takes for the compared frame, so all lanes capture the same scene. */
export const CAPTURE_POSE = 0.3;

/** Read the canvas and derive the foreground mask the driver compares across lanes. */
export function readCoverage(canvas, objects) {
  const pixels = document.createElement('canvas');
  pixels.width = canvas.width;
  pixels.height = canvas.height;
  const context = pixels.getContext('2d', { willReadFrequently: true });
  context.drawImage(canvas, 0, 0);
  const rgba = context.getImageData(0, 0, pixels.width, pixels.height).data;
  let foreground = 0;
  const mask = new Uint8Array(Math.ceil(rgba.length / 32));
  // Every material keeps green above red, which isolates foreground from the grey clear.
  for (let pixel = 0; pixel < rgba.length / 4; pixel++) {
    if (rgba[4 * pixel + 1] <= rgba[4 * pixel] + 10) continue;
    mask[pixel >> 3] |= 1 << (pixel & 7);
    foreground++;
  }
  if (foreground < objects || foreground > pixels.width * pixels.height * 0.95)
    throw Error('Missing or invalid rendered geometry: ' + foreground);
  return {
    foreground,
    coverageMask: mask.toBase64(),
    // Final-frame color, so the driver can compare shading as well as silhouettes.
    rgba: new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength).toBase64(),
  };
}
