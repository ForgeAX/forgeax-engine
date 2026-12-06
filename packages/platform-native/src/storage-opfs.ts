// Origin Private File System (OPFS) implementation backed exclusively by NativeHostSpi.
import type { NativeHostSpi } from './spi.js';

class NativeOpfsFileHandle {
  readonly kind = 'file' as const;

  constructor(
    private readonly spi: NativeHostSpi,
    readonly name: string,
    private readonly relPath: string,
  ) {}

  async getFile(): Promise<{
    readonly name: string;
    readonly size: number;
    arrayBuffer(): Promise<ArrayBuffer>;
    text(): Promise<string>;
  }> {
    const bytes = this.spi.readData(this.relPath) ?? new Uint8Array(0);
    return {
      name: this.name,
      size: bytes.byteLength,
      async arrayBuffer() {
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        return copy.buffer;
      },
      async text() {
        return new TextDecoder().decode(bytes);
      },
    };
  }

  async createWritable(): Promise<{
    write(data: Uint8Array | ArrayBuffer | string): Promise<void>;
    close(): Promise<void>;
  }> {
    const chunks: Uint8Array[] = [];
    const spi = this.spi;
    const relPath = this.relPath;
    return {
      async write(data) {
        if (typeof data === 'string') {
          chunks.push(new TextEncoder().encode(data));
        } else if (data instanceof Uint8Array) {
          chunks.push(data);
        } else {
          chunks.push(new Uint8Array(data));
        }
      },
      async close() {
        const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const c of chunks) {
          merged.set(c, offset);
          offset += c.byteLength;
        }
        spi.writeDataAtomic(relPath, merged);
      },
    };
  }
}

export class NativeOpfsDirectoryHandle {
  readonly kind = 'directory' as const;

  constructor(
    private readonly spi: NativeHostSpi,
    readonly name: string,
    private readonly relDir: string,
  ) {}

  private childPath(name: string): string {
    return this.relDir ? `${this.relDir}/${name}` : name;
  }

  async getDirectoryHandle(name: string): Promise<NativeOpfsDirectoryHandle> {
    return new NativeOpfsDirectoryHandle(this.spi, name, this.childPath(name));
  }

  async getFileHandle(name: string, options?: { create?: boolean }): Promise<NativeOpfsFileHandle> {
    const rel = this.childPath(name);
    if (!options?.create && this.spi.readData(rel) === null) {
      throw new Error(`OPFS file not found: ${rel}`);
    }
    return new NativeOpfsFileHandle(this.spi, name, rel);
  }

  async removeEntry(name: string): Promise<void> {
    this.spi.deleteData(this.childPath(name));
  }

  async *entries(): AsyncIterableIterator<[string, NativeOpfsFileHandle]> {
    for (const name of this.spi.listData(this.relDir)) {
      yield [name, new NativeOpfsFileHandle(this.spi, name, this.childPath(name))];
    }
  }
}

export function createNativeOpfsStorage(spi: NativeHostSpi) {
  return {
    async getDirectory(): Promise<NativeOpfsDirectoryHandle> {
      return new NativeOpfsDirectoryHandle(spi, '', 'opfs');
    },
  };
}
