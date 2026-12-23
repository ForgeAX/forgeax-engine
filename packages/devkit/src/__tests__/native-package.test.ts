import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  buildNativeInstaller,
  nativeInstallerSource,
  nativeLauncherSource,
  planNativePackage,
  stageWindowsPackageIcon,
} from '../native-package';

const project = {
  root: resolve('fixtures/game'),
  id: 'native-sample',
  name: 'Game & Demo',
  packageJson: { version: '1.2.3' },
};
const options = {
  format: 'native',
  publisher: 'ForgeaX & Friends',
  nodeDist: 'test-runtime',
  vcRuntime: 'test-redist',
} as const;

function plan(overrides = {}) {
  const result = planNativePackage(project, { ...options, ...overrides });
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}

it('keeps the installation identity across upgrades and separates channels', () => {
  const original = plan();
  const update = plan({ version: '1.2.4' });
  const preview = plan({ channel: 'preview' });
  expect(update.upgradeCode).toBe(original.upgradeCode);
  expect(update.installKey).toBe(original.installKey);
  expect(update.productCode).not.toBe(original.productCode);
  expect(plan().productCode).toBe(original.productCode);
  expect(preview.upgradeCode).not.toBe(original.upgradeCode);
  expect(preview.shortcutName).not.toBe(original.shortcutName);
  const wxs = nativeInstallerSource(original);
  expect(wxs).toContain('Manufacturer="ForgeaX &amp; Friends"');
  expect(wxs).toContain('<Icon Id="GameIcon.ico" SourceFile="Game.ico" />');
  expect(wxs).toContain('<Property Id="ARPPRODUCTICON" Value="GameIcon.ico" />');
  expect(wxs).toContain('Icon="GameIcon.ico"');
});

it('plans portable Windows native bundles without WiX/runtime flags and validates custom icons', () => {
  const portable = planNativePackage(project, {
    format: 'native',
    platform: 'windows',
    portable: true,
  });
  expect(portable.ok).toBe(true);
  if (portable.ok) {
    expect(portable.value.portable).toBe(true);
    expect(portable.value.publisher).toBe('ForgeaX');
    expect(portable.value.executableName).toBe('Game & Demo.exe');
    expect(portable.value.nodeDist).toBeUndefined();
    expect(portable.value.vcRuntime).toBeUndefined();
    expect(portable.value.output.endsWith('.msi')).toBe(false);
  }
  expect(
    planNativePackage(project, {
      format: 'native',
      platform: 'windows',
      portable: true,
      output: 'release/game.msi',
    }),
  ).toMatchObject({ ok: false, error: { code: 'native-package-output-invalid' } });
  expect(
    planNativePackage(project, {
      format: 'native',
      platform: 'windows',
      portable: true,
      icon: 'assets/logo.png',
    }),
  ).toMatchObject({ ok: false, error: { code: 'native-package-icon-invalid' } });
});

it('plans Windows zero-Node v8-host portable & MSI packages without nodeDist and generates forgeax-v8-host.exe launcher', () => {
  const portableV8 = planNativePackage(project, {
    format: 'native',
    platform: 'windows',
    portable: true,
    v8HostBinary: 'runtime/forgeax-v8-host.exe',
  });
  expect(portableV8.ok).toBe(true);
  if (portableV8.ok) {
    expect(portableV8.value.runtimeTrack).toBe('v8-host');
    expect(portableV8.value.v8HostBinary).toBe(
      resolve(project.root, 'runtime/forgeax-v8-host.exe'),
    );
    expect(portableV8.value.nodeDist).toBeUndefined();
  }
  const msiV8 = planNativePackage(project, {
    format: 'native',
    platform: 'windows',
    publisher: 'ForgeaX',
    v8HostBinary: 'runtime/forgeax-v8-host.exe',
    vcRuntime: 'test-redist',
  });
  expect(msiV8.ok).toBe(true);
  if (msiV8.ok) {
    expect(msiV8.value.runtimeTrack).toBe('v8-host');
  }
  const launcher = nativeLauncherSource('ForgeaX-demo-12345678', 'Game & Demo', 'v8-host');
  expect(launcher).toContain('forgeax-v8-host.exe');
  expect(launcher).toContain('--asset-root');
  expect(launcher).toContain('--data-root');
  expect(launcher).toContain('--pipeline-cache-dir');
  expect(launcher).not.toContain('node.exe');
});

it('stages the official default ForgeAX multi-size .ico and rejects corrupt custom icons', async () => {
  const stage = await mkdtemp(resolve(tmpdir(), 'forgeax-win-icon-'));
  try {
    const staged = await stageWindowsPackageIcon(stage, undefined);
    expect(staged.source).toBe('engine-default');
    const bytes = await readFile(staged.path);
    expect(bytes.readUInt16LE(0)).toBe(0);
    expect(bytes.readUInt16LE(2)).toBe(1);
    expect(bytes.readUInt16LE(4)).toBe(6);

    const corrupt = resolve(stage, 'bad.ico');
    await writeFile(corrupt, 'not-an-ico');
    await expect(stageWindowsPackageIcon(stage, corrupt)).rejects.toThrow(
      /Invalid Windows \.ico icon file/,
    );
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
});

it('rejects incompatible targets, empty signing inputs, and in-dist output', () => {
  for (const [override, code] of [
    [{ arch: 'arm64' }, 'native-package-target-invalid'],
    [{ version: '1.256.0' }, 'native-package-identity-invalid'],
    [{ timestampUrl: 'https://timestamp.example.org' }, 'native-package-signing-invalid'],
    [{ output: 'dist/final.msi' }, 'native-package-output-invalid'],
  ] as const) {
    expect(planNativePackage(project, { ...options, ...override })).toMatchObject({
      ok: false,
      error: { code },
    });
  }
});

it('plans signing with a selected certificate store and a timestamp endpoint', () => {
  const thumbprint = 'A1'.repeat(20);
  const signed = plan({
    signThumbprint: thumbprint.toLowerCase(),
    signStore: 'machine',
    timestampUrl: 'https://timestamp.example.org/sign',
  });
  expect(signed.signature).toEqual({
    thumbprint,
    timestamp: 'https://timestamp.example.org/sign',
    machine: true,
  });
});

it('admits the output before preflight and retires a failed installer stage', async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'forgeax-installer-stage-'));
  try {
    const occupied = resolve(root, 'occupied.msi');
    await writeFile(occupied, 'existing installer');
    const preflight = vi.fn(async () => {});
    const failure = Object.assign(new Error('signing failed'), { stderr: 'signing diagnostic' });
    const build = vi.fn(async (stage: string, progress: { phase: string }) => {
      await writeFile(resolve(stage, 'payload'), 'unpublished');
      progress.phase = 'installer-signing';
      throw failure;
    });
    expect(await buildNativeInstaller(occupied, 'msi', build, preflight)).toMatchObject({
      ok: false,
      error: { code: 'native-package-output-exists' },
    });
    expect(preflight).not.toHaveBeenCalled();
    expect(build).not.toHaveBeenCalled();
    expect(
      await buildNativeInstaller(resolve(root, 'game.msi'), 'msi', build, preflight),
    ).toMatchObject({
      ok: false,
      error: {
        code: 'native-package-failed',
        detail: {
          phase: 'installer-signing',
          reason: 'signing failed',
          toolOutput: 'signing diagnostic',
        },
      },
    });
    expect(preflight).toHaveBeenCalledOnce();
    expect(build).toHaveBeenCalledOnce();
    expect(await readdir(root)).toEqual(['occupied.msi']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
