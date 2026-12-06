import type {
  RenderTarget,
  RenderTargetDescriptor,
  RenderTargetTextureSource,
  RenderTargetTextureSourceOptions,
} from '../targets/contracts';
import { resolveRenderTargetMaterialSource } from '../targets/material-source';
import { isCanvasTextureSource, type MaterialTextureSource } from '../textures/canvas-texture';
import { isExternalTextureSource } from '../textures/external-texture';
import { renderTextureSourceKey } from '../textures/source-token';
import type { RenderPublication } from './contract';
import { RenderPublicationError } from './contract';
import { createRenderTargetAuthoring } from './target-authoring';

/** Author descriptions synchronously; the consuming Renderer owns physical resources. */
export type RenderTargetAuthoring = Pick<
  ReturnType<typeof createRenderTargetAuthoring>,
  | 'createRenderTarget'
  | 'resizeRenderTarget'
  | 'createRenderTargetTextureSource'
  | 'destroyRenderTarget'
>;
export interface PublishedRenderTarget {
  readonly id: number;
  readonly token: RenderTarget;
  readonly descriptor: RenderTargetDescriptor;
}
export interface PublishedRenderTargetSource {
  readonly token: RenderTargetTextureSource;
  readonly target: RenderTarget;
  readonly options: RenderTargetTextureSourceOptions;
}
export class RenderPublicationTargetOwner {
  private readonly host = createRenderTargetAuthoring();
  private readonly ids = new WeakMap<object, number>();
  private nextId = 0;
  readonly authoring: RenderTargetAuthoring = this.host;
  snapshot(): readonly PublishedRenderTarget[] {
    return this.host.descriptions().map(({ target, descriptor }) => {
      let id = this.ids.get(target);
      if (id === undefined) {
        id = ++this.nextId;
        this.ids.set(target, id);
      }
      return { id, token: target, descriptor };
    });
  }
  dispose(): void {
    this.host.dispose();
  }
}

function shapeError(subject: string): never {
  throw new RenderPublicationError({ reason: 'shape', subject });
}

function isNonTargetSource(
  source: MaterialTextureSource,
): source is Exclude<MaterialTextureSource, RenderTargetTextureSource> {
  return (
    source.source === 'feature' || isCanvasTextureSource(source) || isExternalTextureSource(source)
  );
}

export function publicationTargetSources(
  materials: RenderPublication['materials'],
): readonly PublishedRenderTargetSource[] {
  const sources = new Map<string, PublishedRenderTargetSource>();
  for (const { value: material } of materials) {
    for (const source of material.textureSources?.values() ?? []) {
      if (isNonTargetSource(source) || sources.has(renderTextureSourceKey(source))) continue;
      const binding = resolveRenderTargetMaterialSource(source);
      if (binding === undefined) shapeError('unknown material target source');
      sources.set(renderTextureSourceKey(source), {
        token: source,
        target: binding.target,
        options: {
          aspect: 'color',
          dimension: binding.view.dimension,
          mipLevel: binding.view.mipLevel,
          ...(binding.view.mipChain ? { mipLevels: 'chain' as const } : {}),
        },
      });
    }
  }
  return [...sources.values()];
}
