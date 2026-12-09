import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runUnifiedCli } from '../unified-cli.js';
import { buildXrAndroidApk, inspectXrToolchainDoctor, verifyXrDevice } from '../xr-commands.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('xr CLI commands (xr.doctor, xr.build-apk, xr.verify)', () => {
  it('exposes xr doctor via direct helper and unified CLI', async () => {
    const root = await makeTempDir('forgeax-xr-cli-');
    const direct = await inspectXrToolchainDoctor(root);
    expect(direct.ok).toBe(true);
    if (direct.ok) {
      expect(direct.value.platform).toBe(process.platform);
      expect(direct.value.arch).toBe(process.arch);
      expect(Array.isArray(direct.value.availableFlavors)).toBe(true);
      expect(Array.isArray(direct.value.onlineAdbDevices)).toBe(true);
    }

    const cli = await runUnifiedCli(['xr', 'doctor', '--root', root, '--json']);
    expect(cli.ok).toBe(true);
    expect(cli.command).toBe('xr doctor');
    expect(cli.value).toMatchObject({ platform: process.platform, arch: process.arch });
  });

  it('fails closed in xr verify when neither --device nor --auto-emulator is supplied', async () => {
    const root = await makeTempDir('forgeax-xr-verify-');
    const direct = await verifyXrDevice({ root });
    expect(direct.ok).toBe(false);
    if (!direct.ok) {
      expect(direct.error.code).toBe('xr-device-target-required');
    }

    const cli = await runUnifiedCli(['xr', 'verify', '--root', root, '--json']);
    expect(cli.ok).toBe(false);
    expect(cli.error?.code).toBe('xr-device-target-required');
  });

  it('rejects unsupported XR Android flavors in buildXrAndroidApk', async () => {
    const root = await makeTempDir('forgeax-xr-build-');
    const res = await buildXrAndroidApk({
      root,
      flavor: 'invalid-flavor' as 'openxr-generic',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('xr-flavor-invalid');
    }
  });
});
