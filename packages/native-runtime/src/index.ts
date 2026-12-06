export * from './batch.js';
export * from './cabi-addon.js';

export type NativeRuntimeTarget =
  | 'darwin-arm64'
  | 'darwin-x64'
  | 'win32-x64'
  | 'linux-x64'
  | 'android-arm64'
  | 'ios-arm64';

export interface NativeRuntimeAddonManifestEntry {
  readonly triple: string;
  readonly file: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly abiVersion: number;
  readonly abiHash: string;
  readonly features: readonly string[];
  readonly builtAt: string;
}

export interface NativeRuntimeAddonManifest {
  readonly schemaVersion: 'forgeax-native-runtime/1';
  readonly targets: Readonly<Record<string, NativeRuntimeAddonManifestEntry>>;
}

export function nativeAddonFileName(target: NativeRuntimeTarget): string {
  return `forgeax-native.${target}.node`;
}

export function legacyRenderKernelAddonFileName(target: NativeRuntimeTarget): string {
  return `forgeax-render-kernel.${target}.node`;
}
