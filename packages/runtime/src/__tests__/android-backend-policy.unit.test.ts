import { describe, expect, it, vi } from 'vitest';
import {
  type AndroidGpuProfile,
  type AndroidWatchdogStorage,
  buildAndroidGpuFingerprint,
  evaluateAndroidWebGpuPolicy,
  isAndroidBrowserHost,
  parseAndroidOsMajor,
  resolveAndroidBrowserBackend,
} from '../android-backend-policy';

function makeMemoryStorage(): AndroidWatchdogStorage & { readonly map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

function makeProfile(overrides: Partial<AndroidGpuProfile> = {}): AndroidGpuProfile {
  return {
    androidMajor: 14,
    vendor: 'qualcomm',
    architecture: 'adreno-7xx',
    device: 'Adreno (TM) 740',
    description: 'Qualcomm Adreno 740',
    isFallbackAdapter: false,
    ...overrides,
  };
}

describe('Android dual-policy backend selection', () => {
  it('bypasses completely on non-Android hosts without touching GPU', async () => {
    const requestAdapter = vi.fn();
    for (const host of [
      { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
      { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X)' },
      { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
      { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' },
    ]) {
      expect(isAndroidBrowserHost(host)).toBe(false);
      expect(parseAndroidOsMajor(host)).toBeUndefined();
      const res = await resolveAndroidBrowserBackend({
        policy: 'conservative',
        host,
        gpu: { requestAdapter },
      });
      expect(res).toEqual({ backend: 'webgpu', reason: 'non-android' });
    }
    expect(requestAdapter).not.toHaveBeenCalled();
  });

  it('parses Android major version from User-Agent and Client Hints', () => {
    const ua = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36';
    expect(isAndroidBrowserHost({ userAgent: ua })).toBe(true);
    expect(parseAndroidOsMajor({ userAgent: ua })).toBe(13);
    expect(parseAndroidOsMajor({ platform: 'Android', platformVersion: '14.0.0' })).toBe(14);
  });

  it('conservative policy requires Android 12+, known-good GPU tier, and clean watchdog', () => {
    expect(evaluateAndroidWebGpuPolicy('conservative', makeProfile(), 'unknown')).toEqual({
      backend: 'webgpu',
      reason: 'conservative-all-checks-passed',
      needsSelftest: true,
    });

    // Android 11 fails conservative even on flagship GPU.
    expect(
      evaluateAndroidWebGpuPolicy('conservative', makeProfile({ androidMajor: 11 }), 'unknown'),
    ).toEqual({
      backend: 'wgpu-webgl2',
      reason: 'conservative-android-version-below-12',
    });

    // Budget Adreno 619 and Mali-G57 fail conservative.
    for (const desc of ['Adreno (TM) 619', 'Mali-G57 MC2', 'Unknown OEM GPU']) {
      expect(
        evaluateAndroidWebGpuPolicy(
          'conservative',
          makeProfile({ vendor: 'oem', architecture: '', device: desc, description: desc }),
          'unknown',
        ),
      ).toEqual({
        backend: 'wgpu-webgl2',
        reason: 'conservative-gpu-not-in-known-good-tier',
      });
    }

    // Known-good flagship tiers pass conservative.
    for (const desc of [
      'Adreno (TM) 650',
      'Immortalis-G715',
      'Mali-G78 MP24',
      'Mali-G1-Ultra MC12',
      'Xclipse 920',
    ]) {
      expect(
        evaluateAndroidWebGpuPolicy(
          'conservative',
          makeProfile({ vendor: 'v', architecture: '', device: desc, description: desc }),
          'ok',
        ),
      ).toEqual({
        backend: 'webgpu',
        reason: 'conservative-all-checks-passed',
        needsSelftest: false,
      });
    }
  });

  it('permissive policy prefers WebGPU unless explicit broken condition or watchdog trips', () => {
    // Mid-tier Adreno 619 on Android 11 passes permissive.
    expect(
      evaluateAndroidWebGpuPolicy(
        'permissive',
        makeProfile({
          androidMajor: 11,
          vendor: 'qualcomm',
          architecture: '',
          device: 'Adreno (TM) 619',
          description: 'Adreno 619',
        }),
        'unknown',
      ),
    ).toEqual({
      backend: 'webgpu',
      reason: 'permissive-default-webgpu',
      needsSelftest: true,
    });

    // Known-broken Vulkan families fail even under permissive.
    for (const bad of [
      'PowerVR Rogue GE8320',
      'Mali-T880',
      'Adreno (TM) 540',
      'Adreno (TM) 613',
      'SwiftShader',
    ]) {
      expect(
        evaluateAndroidWebGpuPolicy(
          'permissive',
          makeProfile({ vendor: 'v', architecture: '', device: bad, description: bad }),
          'unknown',
        ),
      ).toEqual({
        backend: 'wgpu-webgl2',
        reason: 'gpu-known-broken-vulkan',
      });
    }

    // Android 9 fails permissive.
    expect(
      evaluateAndroidWebGpuPolicy('permissive', makeProfile({ androidMajor: 9 }), 'unknown'),
    ).toEqual({
      backend: 'wgpu-webgl2',
      reason: 'permissive-android-version-below-10',
    });
  });

  it('persists crash-watchdog state across boots and falls back on pending or failed selftest', async () => {
    const storage = makeMemoryStorage();
    const androidHost = { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8)' };
    const adapter = {
      isFallbackAdapter: false,
      info: {
        vendor: 'qualcomm',
        architecture: 'adreno-7xx',
        device: 'Adreno 740',
        description: 'Qualcomm Adreno 740',
      },
    };
    const gpu = { requestAdapter: vi.fn(async () => adapter) };

    // First boot: selftest fails -> marks failed and falls back to wgpu-webgl2.
    const first = await resolveAndroidBrowserBackend({
      policy: 'conservative',
      host: androidHost,
      gpu,
      storage,
      runSelftest: async () => false,
    });
    expect(first.backend).toBe('wgpu-webgl2');
    expect(first.reason).toBe('selftest-failed');

    // Second boot with same driver: watchdog short-circuits directly to wgpu-webgl2 without re-running selftest.
    const selftestSpy = vi.fn(async () => true);
    const second = await resolveAndroidBrowserBackend({
      policy: 'permissive',
      host: androidHost,
      gpu,
      storage,
      runSelftest: selftestSpy,
    });
    expect(second.backend).toBe('wgpu-webgl2');
    expect(second.reason).toBe('watchdog-previous-failure');
    expect(selftestSpy).not.toHaveBeenCalled();

    // Simulated prior driver crash ('pending') forces wgpu-webgl2 on next launch.
    const fp = buildAndroidGpuFingerprint(
      makeProfile({
        androidMajor: 14,
        vendor: 'qualcomm',
        architecture: 'adreno-7xx',
        device: 'Adreno 740',
        description: 'Qualcomm Adreno 740',
      }),
    );
    storage.setItem('forgeax.android.webgpu.probe.v1', `pending|${fp}`);
    const afterCrash = await resolveAndroidBrowserBackend({
      policy: 'permissive',
      host: androidHost,
      gpu,
      storage,
      runSelftest: selftestSpy,
    });
    expect(afterCrash.backend).toBe('wgpu-webgl2');
    expect(afterCrash.reason).toBe('watchdog-previous-crash');

    // Driver/OS upgrade changes fingerprint -> fresh probe passes and caches 'ok'.
    const upgradedHost = { userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 8)' };
    const upgraded = await resolveAndroidBrowserBackend({
      policy: 'conservative',
      host: upgradedHost,
      gpu,
      storage,
      runSelftest: selftestSpy,
    });
    expect(upgraded.backend).toBe('webgpu');
    expect(selftestSpy).toHaveBeenCalledTimes(1);

    // Subsequent boot after 'ok' skips selftest.
    const steady = await resolveAndroidBrowserBackend({
      policy: 'conservative',
      host: upgradedHost,
      gpu,
      storage,
      runSelftest: selftestSpy,
    });
    expect(steady.backend).toBe('webgpu');
    expect(selftestSpy).toHaveBeenCalledTimes(1);
  });
});

it('selects WebGL2 before requesting WebGPU for an affected Android GPU family', async () => {
  const loseContext = vi.fn();
  const runSelftest = vi.fn(async () => true);
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      getContext() {
        return {
          getExtension: (key: string) =>
            key === 'WEBGL_lose_context' ? { loseContext } : { UNMASKED_RENDERER_WEBGL: 123 },
          getParameter: () => 'ANGLE (Qualcomm, Adreno (TM) 613, OpenGL ES)',
        };
      }
    },
  );
  try {
    const requestAdapter = vi.fn(async () => null);
    const result = await resolveAndroidBrowserBackend({
      host: { userAgent: 'Android 15' },
      gpu: { requestAdapter },
      storage: makeMemoryStorage(),
      runSelftest,
    });
    expect(requestAdapter).not.toHaveBeenCalled();
    expect(result).toEqual({ backend: 'wgpu-webgl2', reason: 'gpu-known-broken-vulkan' });
    expect(runSelftest).not.toHaveBeenCalled();
    expect(loseContext).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});
