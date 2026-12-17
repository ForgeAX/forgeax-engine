import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type { World } from '@forgeax/engine-ecs';
import { MeshRenderer } from '@forgeax/engine-render';

interface BlendLike {
  readonly color?: { readonly srcFactor?: string; readonly dstFactor?: string };
  readonly alpha?: { readonly srcFactor?: string; readonly dstFactor?: string };
}
interface RenderStateLike {
  readonly blend?: BlendLike | null;
}
interface MaterialLike {
  readonly kind?: unknown;
  readonly renderState?: RenderStateLike;
  readonly passes?: readonly { readonly renderState?: RenderStateLike }[];
  readonly values?: Readonly<Record<string, unknown>>;
}

/** One material's answer at the asset revision it was derived from. */
interface Fact {
  revision: number;
  reads: boolean;
}

/** A replaced map costs one pass over borrowed bodies, so a fixed bound is enough. */
const MAX_FACTS = 4096;
const factsByOwner = new WeakMap<object, Map<number, Fact>>();

function readsFactor(factor: string | undefined): boolean {
  return factor === 'dst-alpha' || factor === 'one-minus-dst-alpha';
}

/**
 * A material needs destination alpha when a blend state names it, or when it is
 * translucent by base colour alone: no blend state, not alpha-tested, alpha below one.
 */
export function materialReadsDestinationAlpha(material: unknown): boolean {
  const value = material as MaterialLike | null | undefined;
  if (value?.kind !== 'material') return false;
  let blended = false;
  const passes = value.passes;
  for (let i = -1; i < (passes?.length ?? 0); i++) {
    const blend = (i < 0 ? value.renderState : passes?.[i]?.renderState)?.blend;
    if (blend === undefined || blend === null) continue;
    blended = true;
    if (
      readsFactor(blend.color?.srcFactor) ||
      readsFactor(blend.color?.dstFactor) ||
      readsFactor(blend.alpha?.srcFactor) ||
      readsFactor(blend.alpha?.dstFactor)
    )
      return true;
  }
  if (blended) return false;
  const alphaCutoff = value.values?.alphaCutoff;
  if (
    value.values?.alphaMode === 1 ||
    (typeof alphaCutoff === 'number' && Number.isFinite(alphaCutoff) && alphaCutoff > 0)
  )
    return false;
  const baseColor = value.values?.baseColor;
  if (!Array.isArray(baseColor) || baseColor.length < 4) return false;
  const alpha: unknown = baseColor[3];
  return typeof alpha === 'number' && Number.isFinite(alpha) && alpha < 0.999;
}

/**
 * Whether any MeshRenderer of the World draws with a material that reads destination
 * alpha, which a three-channel scene colour target cannot hold.
 *
 * Each material is examined once per asset revision, on its borrowed stored body. A frame
 * pays one revision lookup per material slot and allocates nothing once its materials
 * are known.
 */
export function worldReadsDestinationAlpha(world: World, fallback: AssetRegistry): boolean {
  const owner = (world as unknown as { readonly assets?: AssetRegistry }).assets ?? fallback;
  const rows = world.query({ read: [MeshRenderer] });
  if (!rows.ok) return false;
  const records = runtimeAssets(owner);
  let facts = factsByOwner.get(owner);
  if (facts === undefined) {
    facts = new Map();
    factsByOwner.set(owner, facts);
  }
  const known = facts;
  let reads = false;
  rows.value.forEach((row) => {
    if (reads) return;
    const handles: readonly unknown[] | undefined = row.get(MeshRenderer).materials;
    if (handles === undefined) return;
    for (let i = 0; i < handles.length; i++) {
      const handle = handles[i];
      if (typeof handle !== 'number' || handle <= 0) continue;
      const revision = records.revisionOf(handle);
      if (revision === undefined) {
        known.delete(handle);
        continue;
      }
      let fact = known.get(handle);
      if (fact === undefined || fact.revision !== revision) {
        const body = records.resolveStoredAsset<unknown>(handle);
        const derived = body.ok && materialReadsDestinationAlpha(body.value);
        if (fact === undefined) {
          if (known.size >= MAX_FACTS) known.clear();
          fact = { revision, reads: derived };
          known.set(handle, fact);
        } else {
          fact.revision = revision;
          fact.reads = derived;
        }
      }
      if (fact.reads) {
        reads = true;
        return;
      }
    }
  });
  return reads;
}
