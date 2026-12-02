import { err, type FbxError, fbxErr, ok, type Result } from '../errors.js';

export interface FbxLodGroupInput {
  readonly children?: readonly {
    readonly meshIndex?: unknown;
    readonly distance?: unknown;
    readonly display?: unknown;
  }[];
  readonly threshold?: unknown;
  readonly mode?: unknown;
  readonly relative?: unknown;
  readonly displayMode?: unknown;
}

export interface FbxLodGroupPod {
  readonly childMeshIndices: readonly number[];
  readonly nativeThreshold?: number;
  readonly nativeMode?: string;
  readonly nativeDistances?: readonly number[];
  readonly nativeDisplays?: readonly string[];
  readonly relativeDistances?: boolean;
  readonly displayMode?: string;
}

/** Project one native FbxLODGroup without inventing distance semantics. */
export function parseFbxLodGroup(
  input: FbxLodGroupInput,
): Result<
  FbxLodGroupPod,
  Extract<FbxError, { readonly code: 'fbx-lod-display-mode-unsupported' }>
> {
  const unsupported = (displayMode: 'eShow' | 'eHide') =>
    err(fbxErr('fbx-lod-display-mode-unsupported', { displayMode }));
  if (input.displayMode === 'eShow' || input.displayMode === 'eHide') {
    return unsupported(input.displayMode);
  }
  const children = input.children ?? [];
  const forced = children.find((c) => c.display === 'show' || c.display === 'hide')?.display;
  if (forced !== undefined) return unsupported(forced === 'show' ? 'eShow' : 'eHide');
  const childMeshIndices: number[] = [];
  for (const child of children) {
    if (!Number.isInteger(child.meshIndex) || (child.meshIndex as number) < 0) {
      return unsupported('eShow');
    }
    childMeshIndices.push(child.meshIndex as number);
  }
  if (childMeshIndices.length === 0) return unsupported('eShow');
  const nativeDistances = children.flatMap((c) =>
    typeof c.distance === 'number' && Number.isFinite(c.distance) ? [c.distance] : [],
  );
  const nativeDisplays = children.flatMap((c) =>
    typeof c.display === 'string' ? [c.display] : [],
  );
  return ok({
    childMeshIndices,
    ...(typeof input.threshold === 'number' && Number.isFinite(input.threshold)
      ? { nativeThreshold: input.threshold }
      : {}),
    ...(typeof input.mode === 'string' ? { nativeMode: input.mode } : {}),
    ...(nativeDistances.length === children.length ? { nativeDistances } : {}),
    ...(nativeDisplays.length === children.length ? { nativeDisplays } : {}),
    ...(typeof input.relative === 'boolean' ? { relativeDistances: input.relative } : {}),
    ...(typeof input.displayMode === 'string' ? { displayMode: input.displayMode } : {}),
  });
}
