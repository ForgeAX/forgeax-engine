import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import directionalCase from '../cases/directional-forward.json' with { type: 'json' };
import pointCase from '../cases/point-forward.json' with { type: 'json' };
import khrSpotCase from '../cases/khr-spot-forward.json' with { type: 'json' };
import { captureThree, createForgeaxCaptureSession } from '../../../src/main';
import type { SceneCase } from '../../../src/contracts/types';
import {
  asSceneCase,
  createDirectLightPairedRecord,
  currentDirectLightExactSha,
  directLightCarrierIdentity,
  directLightUnavailableByApi,
  measureSpotShadowDelta,
  createDirectLightCanonicalExpected,
  compareSpotShadowToCanonicalExpected,
  perturbDirectLightCanonicalExpected,
  SPOT_SHADOW_SCENES,
  type DirectLightProvenance,
  type SpotShadowReceiverVariant,
} from '../spot-shadow-fixture';

const sceneCase = directionalCase as unknown as SceneCase;
// Browser parity uses a bounded warmup; CI shortens only the redundant warmup
// window because the required 60-frame stability budget remains in Dawn.
const SPOT_SHADOW_BROWSER_CAPTURE_FRAMES =
  import.meta.env.FORGEAX_BROWSER_CI_LIGHTWEIGHT === '1' ? 24 : 60;
async function browserProvenance(backend: string): Promise<DirectLightProvenance> {
  const browserNavigator = navigator as Navigator & {
    readonly userAgentData?: {
      readonly platform?: string;
      readonly brands?: readonly { readonly brand: string; readonly version: string }[];
      getHighEntropyValues?: (hints: readonly string[]) => Promise<{ readonly architecture?: string }>;
    };
  };
  const userAgentData = browserNavigator.userAgentData;
  const highEntropy = userAgentData?.getHighEntropyValues === undefined
    ? undefined
    : await userAgentData.getHighEntropyValues(['architecture']);
  const userAgent = navigator.userAgent;
  const browserMatch = userAgent.match(/(Chrome|Chromium)\/([0-9.]+)/);
  const adapter = navigator.gpu === undefined ? null : await navigator.gpu.requestAdapter();
  const info = (adapter as unknown as { readonly info?: Record<string, unknown> } | null)?.info;
  const adapterInfo = info === undefined
    ? directLightUnavailableByApi('GPUAdapter.info is absent in the browser carrier')
    : { value: Object.fromEntries(Object.entries(info).map(([key, value]) => [key, String(value)])), source: 'GPUAdapter.info' };
  return {
    os: userAgentData?.platform === undefined
      ? directLightUnavailableByApi('Browser User-Agent Client Hints platform is absent')
      : { value: userAgentData.platform, source: 'navigator.userAgentData.platform' },
    arch: highEntropy?.architecture === undefined
      ? directLightUnavailableByApi('Browser User-Agent Client Hints architecture is absent')
      : { value: highEntropy.architecture, source: 'navigator.userAgentData.getHighEntropyValues' },
    runtime: { value: 'chromium-browser', source: 'navigator.userAgent' },
    browser: browserMatch === null
      ? directLightUnavailableByApi('browser name/version is absent from navigator.userAgent')
      : { value: { name: browserMatch[1] ?? 'unavailable-by-api', version: browserMatch[2] ?? 'unavailable-by-api', channel: 'unavailable-by-api' }, source: 'navigator.userAgent; release channel is not exposed' },
    backend: { value: backend, source: 'live linear-HDR observation.backendId' },
    adapter: { value: adapter === null ? 'unavailable-by-api' : 'available', source: 'navigator.gpu.requestAdapter()' },
    device: { value: 'available-by-capture', source: 'live capture session created and read back linear HDR bytes' },
    adapterInfo,
    adapterCreation: { value: adapter === null ? 'unavailable-by-api' : 'available', source: 'navigator.gpu.requestAdapter()' },
    deviceCreation: { value: 'available-by-capture', source: 'live capture session' },
  };
}

describe('direct-light forward browser producer evidence', () => {
  let captureSession: Awaited<ReturnType<typeof createForgeaxCaptureSession>>;

  async function captureBrowser(scene: SceneCase, receiver: SpotShadowReceiverVariant = 'base') {
    return captureSession.capture(scene, undefined, receiver, SPOT_SHADOW_BROWSER_CAPTURE_FRAMES);
  }

  async function assertSpotShadowReceiverParity(receiver: SpotShadowReceiverVariant) {
    const forwardScene = SPOT_SHADOW_SCENES.forward;
    const deferredScene = SPOT_SHADOW_SCENES.deferred;
    const forwardCapture = await captureBrowser(asSceneCase(forwardScene, 'forward'), receiver);
    const deferredCapture = await captureBrowser(asSceneCase(deferredScene, 'deferred'), receiver);
    const forwardObservation = forwardCapture.observations?.linearHdr;
    const deferredObservation = deferredCapture.observations?.linearHdr;
    expect(forwardObservation?.pipelineId).toBe('forgeax::standard');
    expect(deferredObservation?.pipelineId).toBe('forgeax::standard');
    if (!(forwardObservation?.bytes instanceof Uint8Array) || !(deferredObservation?.bytes instanceof Uint8Array)) {
      throw new Error(`spot-shadow ${receiver} browser linear HDR bytes are unavailable`);
    }
    const forwardMetrics = measureSpotShadowDelta(forwardObservation.bytes, forwardScene);
    const deferredMetrics = measureSpotShadowDelta(deferredObservation.bytes, deferredScene);
    expect(forwardMetrics.delta, `${receiver} forward metrics`).toBeGreaterThan(deferredScene.threshold.shadowDelta);
    expect(deferredMetrics.delta, `${receiver} deferred metrics`).toBeGreaterThan(deferredScene.threshold.shadowDelta);
    expect(Math.abs(forwardMetrics.delta - deferredMetrics.delta), `${receiver} cross-pipeline metrics`).toBeLessThanOrEqual(
      deferredScene.threshold.pipelineEpsilon,
    );
    const record = createDirectLightPairedRecord({
      exactSha: currentDirectLightExactSha(),
      scene: deferredScene,
      receiver,
      legacyProjectedExpected: forwardMetrics,
      browser: {
        ...directLightCarrierIdentity('browser', forwardObservation.backendId ?? 'unavailable-by-api'),
        observed: deferredMetrics,
        provenance: await browserProvenance(forwardObservation.backendId ?? 'unavailable-by-api'),
      },
    });
    console.log(`DIRECT_LIGHT_PAIRED_RECORD ${JSON.stringify(record)}`);
  }

  beforeAll(async () => {
    document.body.innerHTML = '<canvas id="forgeax"></canvas><canvas id="three"></canvas>';
    captureSession = await createForgeaxCaptureSession(sceneCase);
  });

  afterAll(async () => {
    await captureSession.dispose();
  });

  // Admit the cold shared renderer through the full lighting comparison first.
  // The attachment contract retains its own capture, frames and 15-second bound.
  it('matches Three r184 at the center of deterministic point and spot receivers', async () => {
    for (const input of [pointCase, khrSpotCase] as unknown as readonly SceneCase[]) {
      const forgeax = await captureBrowser(input);
      const three = await captureThree(input);
      const center =
        (Math.floor(input.scene.height / 2) * input.scene.width + Math.floor(input.scene.width / 2)) * 4;
      const forgeaxRgb = forgeax.final.slice(center, center + 3);
      const threeRgb = three.final.slice(center, center + 3);
      const maxDelta = Math.max(
        ...forgeaxRgb.map((value, index) => Math.abs(value - (threeRgb[index] ?? 0)) / 255),
      );
      expect(maxDelta, `${input.caseId}: ForgeAX=${forgeaxRgb.join(',')} Three=${threeRgb.join(',')}`).toBeLessThanOrEqual(
        input.budget.roiMax,
      );
    }
  }, 120_000);

  it('captures linear HDR from the current producer attachment', async () => {
    // Attachment provenance needs two ready pictures, not shadow convergence.
    const capture = await captureSession.capture(sceneCase, undefined, 'base', 2);
    const observation = capture.observations?.linearHdr;

    expect(observation?.status).toBe('ready');
    expect(observation?.format).toBe('rgba16float');
    expect(observation?.bytes?.byteLength).toBeGreaterThan(0);
    expect(observation?.rawHash).toMatch(/^[0-9a-f]{8,}$/);
    expect(observation?.frameId).toBeTypeOf('number');
    expect(observation?.pipelineId).toBe('forgeax::standard');
    expect(observation?.backendId).toBeTypeOf('string');
    expect(capture.config.readback?.linearReadback).toBe(true);
    expect(capture.config.readback?.namedAttachment).toBe(true);
  });

  it('uses the same fixed spot-shadow scene authority and exposes the baseline RED', async () => {
    const scene = SPOT_SHADOW_SCENES.forward;
    const capture = await captureBrowser(asSceneCase(scene, 'forward'));
    const observation = capture.observations?.linearHdr;
    expect(observation?.status).toBe('ready');
    if (!(observation?.bytes instanceof Uint8Array)) {
      throw new Error('spot-shadow browser linear HDR bytes are unavailable');
    }
    const metrics = measureSpotShadowDelta(observation.bytes, scene);
    expect(observation.pipelineId).toBe('forgeax::standard');
    expect(metrics.lit).toBeGreaterThan(0);
    expect(metrics.delta).toBeGreaterThan(scene.threshold.shadowDelta);
  }, 120_000);

  it('captures the fixed deferred spot-shadow scene through the browser producer', async () => {
    const scene = SPOT_SHADOW_SCENES.deferred;
    const capture = await captureBrowser(asSceneCase(scene, 'deferred'));
    const observation = capture.observations?.linearHdr;
    expect(observation?.status).toBe('ready');
    if (!(observation?.bytes instanceof Uint8Array)) {
      throw new Error('spot-shadow deferred browser linear HDR bytes are unavailable');
    }
    const metrics = measureSpotShadowDelta(observation.bytes, scene);
    expect(observation.pipelineId).toBe('forgeax::standard');
    expect(metrics.lit).toBeGreaterThan(0);
    expect(metrics.delta).toBeGreaterThan(scene.threshold.shadowDelta);
  }, 120_000);

  it.each(['base', 'clearcoat'] as const satisfies readonly SpotShadowReceiverVariant[])(
    'compares %s spot-shadow ROIs across live forward and deferred producers',
    assertSpotShadowReceiverParity,
    120_000,
  );

  it('rejects a perturbed expected spot-shadow ROI oracle', async () => {
    const scene = SPOT_SHADOW_SCENES.forward;
    const capture = await captureBrowser(asSceneCase(scene, 'forward'));
    const observation = capture.observations?.linearHdr;
    expect(observation?.status).toBe('ready');
    if (!(observation?.bytes instanceof Uint8Array)) {
      throw new Error('spot-shadow browser falsifier linear HDR bytes are unavailable');
    }
    const observed = measureSpotShadowDelta(observation.bytes, scene);
    const canonical = createDirectLightCanonicalExpected(scene);
    const perturbedExpected = perturbDirectLightCanonicalExpected(canonical, 'base', 0, canonical.epsilonAbs + 0.01);
    const comparison = compareSpotShadowToCanonicalExpected(perturbedExpected, 'base', observed);
    expect(comparison.verdict).toBe('non-pass');
    console.log(`DIRECT_LIGHT_FALSIFIER_RECORD ${JSON.stringify({
      exactSha: currentDirectLightExactSha(),
      scene: { caseId: scene.caseId, roi: scene.roi, colorDomain: 'linearHdr' },
      oracle: canonical,
      comparison,
    })}`);
  }, 120_000);
});
