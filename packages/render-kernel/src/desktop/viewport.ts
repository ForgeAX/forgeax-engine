/** Physical drawable dimensions and the platform's logical scaling factor. */
export interface NativeDrawableSize {
  readonly width: number;
  readonly height: number;
  readonly scaleFactor: number;
}

export interface NativeViewport {
  readonly pixelWidth: number;
  readonly pixelHeight: number;
  readonly logicalWidth: number;
  readonly logicalHeight: number;
  readonly pixelRatio: number;
}

/** Use the live drawable when available and the configured size for headless or detached surfaces. */
export function resolveNativeViewport(
  drawable: NativeDrawableSize | undefined,
  fallback: NativeDrawableSize,
  pixelRatioOverride?: number,
): NativeViewport {
  const size =
    drawable && validExtent(drawable.width) && validExtent(drawable.height) ? drawable : fallback;
  const pixelRatio = pixelRatioOverride ?? size.scaleFactor;
  if (!validExtent(size.width) || !validExtent(size.height))
    throw new RangeError('Native viewport dimensions must be positive integers');
  if (!Number.isFinite(pixelRatio) || pixelRatio <= 0)
    throw new RangeError('Native viewport pixel ratio must be positive and finite');
  return {
    pixelWidth: size.width,
    pixelHeight: size.height,
    logicalWidth: size.width / pixelRatio,
    logicalHeight: size.height / pixelRatio,
    pixelRatio,
  };
}

function validExtent(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}
