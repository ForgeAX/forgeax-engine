import { Time } from '@forgeax/engine/ecs';
import type {
  RenderFeature,
  RenderFeatureExtractContext,
  RenderFeaturePlan,
  RenderFeaturePlanContext,
  RenderFeatureTextureReference,
  RenderFeatureWork,
} from '@forgeax/engine/render';
import { ok } from '@forgeax/engine/types';

export const RT2D_RIPPLE_FEATURE_ID = 'courtyard.rt2d-ripple';
export const RT2D_RIPPLE_TARGET_NAME = 'rt2d-ripple';
export const RT2D_RIPPLE_SIZE = 256;

const RT2D_RIPPLE_COMPUTE_WGSL = /* wgsl */ `
struct RippleParams {
  timeAndSize : vec4<f32>, // x = elapsedTime, y = size, z = ringFreq, w = unused
};

@group(0) @binding(0) var<storage, read> params : RippleParams;
@group(0) @binding(1) var outTex : texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn generateRipple(@builtin(global_invocation_id) gid : vec3<u32>) {
  let dim = u32(params.timeAndSize.y);
  if (gid.x >= dim || gid.y >= dim) {
    return;
  }

  let t = params.timeAndSize.x;
  let freq = params.timeAndSize.z;
  let uv = (vec2<f32>(gid.xy) + vec2<f32>(0.5, 0.5)) / params.timeAndSize.y;
  let p = uv - vec2<f32>(0.5, 0.5);
  let r = length(p);
  let angle = atan2(p.y, p.x);

  // Primary expanding concentric wave rings + two orbiting interference sources.
  let srcA = vec2<f32>(cos(t * 0.95) * 0.14, sin(t * 0.95) * 0.14);
  let srcB = vec2<f32>(cos(-t * 0.75 + 2.1) * 0.16, sin(-t * 0.75 + 2.1) * 0.16);
  let rA = length(p - srcA);
  let rB = length(p - srcB);

  let tau = 6.28318530718;
  let waveMain = 0.5 + 0.5 * sin(r * freq * tau - t * 4.6);
  let waveA = 0.5 + 0.5 * sin(rA * (freq * 0.75) * tau - t * 3.6);
  let waveB = 0.5 + 0.5 * sin(rB * (freq * 0.85) * tau - t * 4.0);

  // Rotating radar sweep sector + crisp leading edge for unmistakable per-frame motion.
  let sweepPhase = fract((angle - t * 1.35) / tau + 1.0);
  let radarTail = pow(1.0 - sweepPhase, 6.0) * 0.95;
  let radarEdge = smoothstep(0.96, 1.0, 1.0 - sweepPhase) * 1.15;

  let interference = smoothstep(0.38, 0.92, waveMain * 0.52 + waveA * 0.24 + waveB * 0.24);
  let rings = pow(interference, 1.8);
  let coreGlow = exp(-r * r * 42.0) * 0.85;
  let outerRing = exp(-pow((r - 0.41) * 28.0, 2.0)) * 0.72;
  let outerMask = 1.0 - smoothstep(0.41, 0.48, r);

  let aqua = vec3<f32>(0.08, 0.86, 1.0) * rings;
  let cyanSweep = vec3<f32>(0.22, 1.0, 0.72) * radarTail * smoothstep(0.04, 0.42, r);
  let goldNeedle = vec3<f32>(1.0, 0.88, 0.45) * radarEdge * smoothstep(0.03, 0.42, r);
  let rim = vec3<f32>(0.18, 0.72, 1.0) * outerRing;
  let core = vec3<f32>(0.88, 0.98, 1.0) * coreGlow;
  let color = clamp((aqua + cyanSweep + goldNeedle + rim + core) * outerMask, vec3<f32>(0.0), vec3<f32>(1.0));

  textureStore(outTex, vec2<i32>(gid.xy), vec4<f32>(color, 1.0));
}
`;

interface Rt2dRippleFrameData {
  readonly elapsed: number;
}

/**
 * Offscreen 256x256 RT2D dynamic ripple RenderFeature for Zone C L_C2.
 * Runs at placement 'environment' (strictly before 'light-function-atlas-bake')
 * and publishes the view-scoped live texture via renderFeatureTextureSource('rt2d-ripple').
 */
export function createRt2dRippleRenderFeature(): RenderFeature<Rt2dRippleFrameData> {
  return {
    identity: RT2D_RIPPLE_FEATURE_ID,
    placement: 'environment',
    shaderModuleMode: 'immediate',
    extract(context: RenderFeatureExtractContext) {
      let elapsed = context.frameNumber / 60;
      try {
        const time = context.world.getResource(Time);
        if (time && Number.isFinite(time.elapsed)) {
          elapsed = time.elapsed;
        }
      } catch {
        // Fallback to frameNumber/60 when Time resource is absent.
      }
      return ok({ elapsed });
    },
    plan(data: Rt2dRippleFrameData, context: RenderFeaturePlanContext) {
      const uniformData = new Float32Array([data.elapsed, RT2D_RIPPLE_SIZE, 9.0, 0.0]);
      const activeViews = context.views.filter((v) => v.render).map((v) => v.identity);
      const viewIdentities = activeViews.length > 0 ? activeViews : ['camera:0'];

      const work: RenderFeatureWork[] = viewIdentities.map((viewIdentity) => {
        const logicalTarget: RenderFeatureTextureReference = {
          kind: 'feature-texture',
          featureIdentity: RT2D_RIPPLE_FEATURE_ID,
          name: RT2D_RIPPLE_TARGET_NAME,
          viewIdentity,
          format: 'rgba16float',
          sampleCount: 1,
        };
        return {
          scope: { view: viewIdentity },
          resources: [
            {
              kind: 'graph-texture',
              name: RT2D_RIPPLE_TARGET_NAME,
              allocationKey: RT2D_RIPPLE_TARGET_NAME,
              materialSource: true,
              retainWhileUnused: true,
              descriptor: {
                format: 'rgba16float',
                size: { width: RT2D_RIPPLE_SIZE, height: RT2D_RIPPLE_SIZE, depthOrArrayLayers: 1 },
                sampleCount: 1,
                dimension: '2d',
                lifetime: 'persistent',
                // COPY_SRC | TEXTURE_BINDING | STORAGE_BINDING | RENDER_ATTACHMENT
                usage: 0x01 | 0x04 | 0x08 | 0x10,
              },
            },
            {
              kind: 'prepared-gpu-resource',
              name: `${RT2D_RIPPLE_TARGET_NAME}-view`,
              resource: { kind: 'texture-view', value: undefined },
              logicalTarget,
            },
            {
              kind: 'buffer',
              name: `${RT2D_RIPPLE_TARGET_NAME}-params`,
              size: 16,
              usage: ['storage'],
              data: uniformData,
            },
            {
              kind: 'compute-program',
              name: `${RT2D_RIPPLE_TARGET_NAME}-program`,
              preparePipelines: true,
              program: {
                wgsl: RT2D_RIPPLE_COMPUTE_WGSL,
                entryPoints: ['generateRipple'],
                bindings: [
                  {
                    entries: [
                      {
                        binding: 0,
                        visibility: 4, // COMPUTE
                        buffer: { type: 'read-only-storage' },
                      },
                      {
                        binding: 1,
                        visibility: 4, // COMPUTE
                        storageTexture: {
                          access: 'write-only',
                          format: 'rgba16float',
                          viewDimension: '2d',
                        },
                      },
                    ],
                  },
                ],
              },
            },
            {
              kind: 'compute-bindings',
              name: `${RT2D_RIPPLE_TARGET_NAME}-bindings`,
              program: `${RT2D_RIPPLE_TARGET_NAME}-program`,
              entries: [
                { binding: 0, resource: `${RT2D_RIPPLE_TARGET_NAME}-params` },
                { binding: 1, resource: `${RT2D_RIPPLE_TARGET_NAME}-view` },
              ],
            },
          ],
          passes: [
            {
              kind: 'compute',
              name: RT2D_RIPPLE_TARGET_NAME,
              program: `${RT2D_RIPPLE_TARGET_NAME}-program`,
              bindings: `${RT2D_RIPPLE_TARGET_NAME}-bindings`,
              dispatches: [
                {
                  kind: 'direct',
                  entryPoint: 'generateRipple',
                  workgroups: [RT2D_RIPPLE_SIZE / 8, RT2D_RIPPLE_SIZE / 8, 1],
                },
              ],
            },
          ],
        };
      });

      const plan: RenderFeaturePlan = { work };
      return ok(plan);
    },
  };
}

/** DevKit renderFeatures factory exported for assets/project-configuration.ts. */
export function createRt2dRippleContribution() {
  return {
    features: [createRt2dRippleRenderFeature()],
  };
}
