import { isMultisampleAntialias, isTemporalAntialias } from '../components/camera';
import {
  isViewportOutputMode,
  type ViewportOutputCaveat,
  type ViewportOutputExtension,
  type ViewportOutputMode,
  type ViewportOutputResolution,
  type ViewportOutputResolveInput,
  type ViewportOutputTopologyBucket,
} from '../viewport-output-contract';

function topologyBucketForMode(mode: ViewportOutputMode): ViewportOutputTopologyBucket | undefined {
  switch (mode) {
    case 'lit':
      return undefined;
    case 'screen-ao':
      return 'surface-with-ao';
    case 'lighting-only':
    case 'indirect-gi':
    case 'reflections':
    case 'screen-probes':
    case 'radiance-cache':
    case 'radiance-cache-surface':
    case 'radiance-cache-atlas':
    case 'gi-history':
      return 'lighting-only';
    case 'overview':
      return 'overview';
    default:
      return 'surface-only';
  }
}

function supportsDeferredGbuffer(
  caps: ViewportOutputResolveInput['deviceCaps'],
  maxColorAttachmentBytesPerSample: number,
): boolean {
  return (
    caps.storageBuffer && caps.maxColorAttachments >= 4 && maxColorAttachmentBytesPerSample >= 32
  );
}

/**
 * Create a self-contained viewport debug-visualization extension.
 */
export function createViewportOutputExtension(
  initialMode: ViewportOutputMode = 'lit',
): ViewportOutputExtension {
  let currentMode: ViewportOutputMode = isViewportOutputMode(initialMode) ? initialMode : 'lit';

  return {
    kind: 'viewport-output-extension/1',
    getMode(): ViewportOutputMode {
      return currentMode;
    },
    setMode(mode: ViewportOutputMode): void {
      if (!isViewportOutputMode(mode)) {
        throw new RangeError(`Unsupported viewport output mode: ${String(mode)}`);
      }
      currentMode = mode;
    },
    resolveView(input: ViewportOutputResolveInput): ViewportOutputResolution {
      if (currentMode === 'lit') {
        return {
          enabled: true,
          requestedMode: 'lit',
          effectiveMode: 'lit',
          activePath: 'native',
          caveats: [],
          suspendMsaa: false,
          suspendTemporalAa: false,
        };
      }

      const deferredCapable = supportsDeferredGbuffer(
        input.deviceCaps,
        input.deviceLimits.maxColorAttachmentBytesPerSample,
      );
      if (!deferredCapable) {
        return {
          enabled: true,
          requestedMode: currentMode,
          effectiveMode: 'lit',
          activePath: 'unavailable',
          unavailableReason: 'device-lacks-gbuffer',
          caveats: [],
          suspendMsaa: false,
          suspendTemporalAa: false,
        };
      }

      const caveats: ViewportOutputCaveat[] = ['forward-only-omitted'];
      const suspendMsaa = isMultisampleAntialias(input.antialias);
      if (suspendMsaa) caveats.push('msaa-suspended-for-gbuffer');
      if (currentMode === 'roughness' || currentMode === 'overview') {
        caveats.push('roughness-includes-specular-aa');
      }
      if (
        (currentMode === 'screen-ao' || currentMode === 'overview') &&
        !input.ambientOcclusionEnabled
      ) {
        caveats.push('screen-ao-disabled');
      }
      if (
        currentMode === 'geometric-normal' &&
        input.compactGbuffer &&
        !input.hasReceiverGeometry
      ) {
        caveats.push('geometric-normal-unavailable-in-compact-gbuffer');
      }
      return {
        enabled: true,
        requestedMode: currentMode,
        effectiveMode: currentMode,
        activePath: 'gbuffer-visualizer',
        topologyBucket: topologyBucketForMode(currentMode),
        caveats,
        suspendMsaa,
        suspendTemporalAa: isTemporalAntialias(input.antialias),
      };
    },
  };
}
