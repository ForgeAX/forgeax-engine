import type { EngineWorkspacePresentation } from '@forgeax/engine/app/workspace';
import type { Context } from '@forgeax/engine-plugin';
export type PreviewOwner = { panelId: string; pageType: string };
export type PreviewCameraFinish = { targetId: string; generation?: number };
export type ViewPresentation = {
  attachProjectDocument?: (input: { document: NonNullable<import('./contract.ts').WorkspaceState['projectDocument']>; container: HTMLElement }) => () => void;
  attachScene?: (input: { target: Parameters<NonNullable<EngineWorkspacePresentation['attach']>>[0]['target']; container: HTMLElement }) => () => void;
  attachPreview?: (input: { target: Parameters<NonNullable<EngineWorkspacePresentation['attach']>>[0]['target']; container: HTMLElement; owner: PreviewOwner }) => { ready: Promise<void>; dispose(): Promise<void> };
  retainPlacement?: (target: { targetId: string; generation?: number }, release: () => Promise<void>) => () => void;
  releaseSurface?: (target: { targetId: string; generation?: number }) => Promise<void>;
  finishPreviewCamera?: (target: PreviewCameraFinish) => Promise<void> | void;
} & Omit<EngineWorkspacePresentation, 'attach'> & { owner?: PreviewOwner; attach?: (input: Parameters<NonNullable<EngineWorkspacePresentation['attach']>>[0] & { owner?: PreviewOwner }) => ReturnType<NonNullable<EngineWorkspacePresentation['attach']>> };
export type PresentationConfig = { presentation?: ViewPresentation; targetPresentation?: ViewPresentation };
declare module '@forgeax/engine-plugin' {
  interface EngineContextServices { viewNativePreviewPresentation?: ViewPresentation; }
}

export function readEnginePresentation(config: PresentationConfig = {}, ctx?: Context): ViewPresentation | undefined {
  return (ctx?.get?.('viewNativePreviewPresentation', false) || undefined) ?? config.presentation
    ?? config.targetPresentation
    ?? (ctx?.get?.('engineWorkspacePresentation', false) || undefined);
}

/** Resolve Engine presentation at call time so either side can appear first. */
export function liveEnginePresentation(ctx: Context, config: PresentationConfig = {}): ViewPresentation {
  const read = () => readEnginePresentation(config, ctx);
  return {
    get surfacePlacement() {
      return read()?.surfacePlacement;
    },
    createSurface(input) {
      return read()?.createSurface?.(input);
    },
    attach(input) {
      return read()?.attach?.(input);
    },
    detach(input) {
      return read()?.detach?.(input);
    },
    resolveTarget(targetId) {
      return read()?.resolveTarget?.(targetId);
    },
    async finishPreviewCamera(target) {
      await read()?.finishPreviewCamera?.(target);
    },
    get attachProjectDocument() { return read()?.attachProjectDocument; },
    get attachPreview() { return read()?.attachPreview; },
  };
}
