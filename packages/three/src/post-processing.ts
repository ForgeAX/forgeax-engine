import type { AmbientOcclusionData } from '@forgeax/engine-render';
import type * as RK from '@forgeax/engine-render-kernel';
import * as THREE from 'three/src/Three.Core.js';
import * as PA from './tsl/post-feature-adapter.js';
export const renderThreePostProcessing = Symbol('renderThreePostProcessing');
export const disposeThreePostProcessing = Symbol('disposeThreePostProcessing');
export const activeThreePostProcessing = Symbol('activeThreePostProcessing');
export const getDirectCompatibilityLedger = Symbol('getDirectCompatibilityLedger');
export interface ThreePostProcessing {
  readonly postPlan?: PA.TslPostGraphPlan | undefined;
  readonly tslPostGraph?: ReturnType<JSON['parse']>;
  readonly ao?:
    | (Omit<Partial<AmbientOcclusionData>, 'quality'> & {
        readonly thickness?: number | undefined;
        readonly samples: number | undefined;
        readonly downsample?: boolean | undefined;
      })
    | undefined;
  readonly bloom?: PA.TslPostBloomConfig | undefined;
  readonly fxaa?: boolean | undefined;
  readonly outputEffects?: RK.KernelStandardOutputEffectsInput | undefined;
  readonly toneMapping?: THREE.ToneMapping | undefined;
  readonly toneMappingExposure?: number | undefined;
}
export interface PostRendererHostLike {
  toneMapping?: THREE.ToneMapping | undefined;
  toneMappingExposure?: number | undefined;
  waitForGPU?(): Promise<void>;
  addRenderFeature?(feature: RK.RenderPathFeature): unknown;
  render?(scene: THREE.Object3D, camera: THREE.Camera): void;
  [activeThreePostProcessing]?: ThreePostProcessing | undefined;
  [renderThreePostProcessing]?(
    scene: THREE.Object3D,
    camera: THREE.Camera,
    post: ThreePostProcessing,
  ): void;
  [disposeThreePostProcessing]?(plan: PA.TslPostGraphPlan): void;
}
export class RenderPipeline {
  readonly renderer: PostRendererHostLike;
  outputNode: unknown;
  outputColorTransform = true;
  needsUpdate = true;
  private cached:
    | { node: unknown; ct: boolean; tm: THREE.ToneMapping; plan: PA.TslPostGraphPlan | undefined }
    | undefined;
  constructor(renderer: PostRendererHostLike, outputNode?: unknown) {
    this.renderer = renderer;
    this.outputNode = outputNode ?? null;
  }
  compilePlan(): PA.TslPostGraphPlan | undefined {
    if (this.outputNode == null) {
      this.cached = undefined;
      return undefined;
    }
    const tm = this.renderer.toneMapping ?? THREE.ACESFilmicToneMapping;
    const ct = this.outputColorTransform;
    const c = this.cached;
    if (!this.needsUpdate && c?.node === this.outputNode && c.ct === ct && c.tm === tm)
      return c.plan;
    this.needsUpdate = false;
    const plan = PA.compileTslPostGraph(this.outputNode, {
      outputColorTransform: ct,
      toneMapping: tm,
    });
    this.cached = { node: this.outputNode, ct, tm, plan };
    return plan;
  }
  render(): void {
    const plan = this.compilePlan();
    if (!plan) return;
    const r = this.renderer;
    const fuseBare =
      plan.isBareScenePass && (plan.outputColorTransform || plan.bareToneMapping !== undefined);
    const g = fuseBare ? undefined : plan;
    const fx = plan.fxaa ? { fxaa: true } : {};
    const tm = {
      toneMapping: plan.bareToneMapping ?? r.toneMapping,
      toneMappingExposure: r.toneMappingExposure,
    };
    const p: ThreePostProcessing = {
      postPlan: g,
      tslPostGraph: g,
      ao: plan.ao,
      bloom: plan.bloom,
      ...fx,
      ...tm,
    };
    if (typeof r.render === 'function' && activeThreePostProcessing in r) {
      r[activeThreePostProcessing] = p;
      try {
        r.render(plan.primaryScene, plan.primaryCamera);
      } finally {
        r[activeThreePostProcessing] = undefined;
      }
    } else if (typeof r[renderThreePostProcessing] === 'function')
      r[renderThreePostProcessing](plan.primaryScene, plan.primaryCamera, p);
    else r.render?.(plan.primaryScene, plan.primaryCamera);
  }
  async renderAsync(): Promise<void> {
    this.render();
    await this.renderer.waitForGPU?.();
  }
  dispose(): void {
    const plan = this.cached?.plan;
    this.outputNode = null;
    this.cached = undefined;
    if (plan) this.renderer[disposeThreePostProcessing]?.(plan);
  }
}
export { RenderPipeline as PostProcessing };
