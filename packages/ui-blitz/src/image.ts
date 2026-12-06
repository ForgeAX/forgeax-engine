export interface NativeImagePixels {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

interface NativeImageElement extends EventTarget {
  src: string;
  width: number;
  height: number;
  readonly naturalWidth: number;
  readonly naturalHeight: number;
  readonly data: Uint8Array | undefined;
  readonly complete: boolean;
  onload: ((event: Event) => void) | null;
  onerror: ((event: Event) => void) | null;
  decode(): Promise<void>;
}

/** Creates an image constructor backed by the host's resource reader and decoder. */
export function createNativeImage(
  load: (source: string) => Promise<NativeImagePixels>,
): new (
  width?: number,
  height?: number,
) => NativeImageElement {
  return class NativeImage extends EventTarget {
    private source = '';
    private request?: Promise<boolean>;
    private pixels: NativeImagePixels | undefined;
    private displayWidth: number | undefined;
    private displayHeight: number | undefined;
    complete = true;
    onload: ((event: Event) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;

    constructor(width?: number, height?: number) {
      super();
      this.displayWidth = width;
      this.displayHeight = height;
      this.addEventListener('load', (event) => this.onload?.(event));
      this.addEventListener('error', (event) => this.onerror?.(event));
    }

    get width(): number {
      return this.displayWidth ?? this.naturalWidth;
    }
    set width(value: number) {
      this.displayWidth = value;
    }
    get height(): number {
      return this.displayHeight ?? this.naturalHeight;
    }
    set height(value: number) {
      this.displayHeight = value;
    }
    get naturalWidth(): number {
      return this.pixels?.width ?? 0;
    }
    get naturalHeight(): number {
      return this.pixels?.height ?? 0;
    }
    get data(): Uint8Array | undefined {
      return this.pixels?.data;
    }
    get src(): string {
      return this.source;
    }
    set src(value: string) {
      this.source = String(value);
      this.complete = false;
      this.pixels = undefined;
      const source = this.source;
      const request = Promise.resolve()
        .then(() => (source === '' ? undefined : load(source)))
        .catch(() => undefined)
        .then((pixels) => {
          if (this.request !== request) return false;
          this.pixels = pixels;
          this.complete = true;
          this.dispatchEvent(new Event(pixels ? 'load' : 'error'));
          return pixels !== undefined;
        });
      this.request = request;
    }

    async decode(): Promise<void> {
      const request = this.request;
      if (!(await request) || this.request !== request) {
        throw new DOMException('The image could not be decoded.', 'EncodingError');
      }
    }
  };
}
