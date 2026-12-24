import { type AssetHandle, err, type MeshAsset, ok, type Result } from '@forgeax/engine-types';

export type EditorAssistanceDepth = 'occluded' | 'always';
export type EditorAssistanceVector = readonly [number, number, number];
export type EditorAssistanceColor = readonly [number, number, number, number];
export type EditorAssistanceAction<TEntity = number> =
  | { readonly kind: 'entity'; readonly entity: TEntity }
  | {
      readonly kind: 'gizmo';
      readonly entity: TEntity;
      readonly handle: string;
      readonly interactionFrame?: number;
    };
export type EditorAssistancePrimitive<TEntity = number> = {
  readonly depth: EditorAssistanceDepth;
  readonly color: EditorAssistanceColor;
  readonly action?: EditorAssistanceAction<TEntity>;
} & (
  | (Readonly<Record<'start' | 'end', EditorAssistanceVector>> & { readonly kind: 'line' })
  | {
      readonly kind: 'mesh';
      readonly mesh: AssetHandle<'mesh'>;
      readonly transform: readonly number[];
    }
  | {
      readonly kind: 'icon';
      readonly icon: 'camera' | 'light';
      readonly position: EditorAssistanceVector;
      readonly pixels: number;
    }
);
export type CapturedEditorAssistancePrimitive<TEntity = number> =
  EditorAssistancePrimitive<TEntity> & {
    readonly meshRevision?: number;
  };
export interface EditorAssistanceMeshVersion {
  readonly handle: number;
  readonly revision: number | undefined;
  readonly value?: MeshAsset;
}
export type EditorAssistanceOptions<TEntity = number> = Readonly<
  Record<'enabled' | 'icons' | 'cameraFrusta' | 'lightRanges' | 'bounds' | 'collision', boolean>
> & {
  readonly depth: EditorAssistanceDepth;
  readonly camera?: TEntity | undefined;
};
export const EDITOR_ASSISTANCE_LIMITS = Object.freeze({
  selection: 256,
  contributions: 16,
  primitives: 4096,
  icons: 512,
  submittedFrames: 2,
});
export type EditorAssistanceErrorCode =
  | 'editor-assistance-invalid-input'
  | 'editor-assistance-unavailable'
  | 'editor-assistance-stale-frame';
export class EditorAssistanceError extends Error {
  readonly expected =
    'valid editor assistance input bound to the current target and submitted frame';
  readonly hint = 'refresh the target and submitted frame, then retry the editor intent';
  constructor(
    readonly code: EditorAssistanceErrorCode,
    readonly detail: { readonly reason: string },
  ) {
    super(`${code}: ${detail.reason}`);
    this.name = 'EditorAssistanceError';
  }
}
export interface EditorAssistanceInput<TEntity = number> {
  readonly revision: number;
  readonly options: EditorAssistanceOptions<TEntity>;
  readonly selected: readonly TEntity[];
  readonly hovered: TEntity | undefined;
  readonly primitives: readonly CapturedEditorAssistancePrimitive<TEntity>[];
  readonly meshes: readonly EditorAssistanceMeshVersion[];
}
export interface EditorAssistanceMeshLease {
  readonly handle: number;
  readonly revision: number;
  readonly value: MeshAsset;
  dispose(): void;
}
export interface EditorAssistanceWorldPort<TEntity = number> {
  isAlive(entity: TEntity): boolean;
  retainMesh(mesh: AssetHandle<'mesh'>): EditorAssistanceMeshLease | undefined;
}
const DEFAULT_OPTIONS: EditorAssistanceOptions<never> = Object.freeze({
  enabled: false,
  icons: false,
  cameraFrusta: false,
  lightRanges: false,
  bounds: false,
  collision: false,
  depth: 'occluded',
});
export const EDITOR_ASSISTANCE_SOURCE_INPUT = Symbol.for(
  'forgeax.render.EditorAssistanceSourceInput',
);
const finite = (values: readonly number[], count: number): boolean =>
  values.length === count && values.every(Number.isFinite);

function isValidPrimitiveGeom<TEntity>(row: EditorAssistancePrimitive<TEntity>): boolean {
  if (row.depth !== 'always' && row.depth !== 'occluded') return false;
  if (!finite(row.color, 4) || row.color.some((v) => v < 0 || v > 1)) return false;
  if (row.kind === 'line') return finite(row.start, 3) && finite(row.end, 3);
  if (row.kind === 'mesh')
    return finite(row.transform, 16) && Number.isSafeInteger(row.mesh) && row.mesh > 0;
  return (
    row.kind === 'icon' &&
    finite(row.position, 3) &&
    Number.isFinite(row.pixels) &&
    row.pixels > 0 &&
    row.pixels <= 256
  );
}
function freezePrimitiveRow<TEntity>(
  row: EditorAssistancePrimitive<TEntity>,
): EditorAssistancePrimitive<TEntity> {
  const act = row.action;
  const base = {
    ...row,
    color: Object.freeze([...row.color]) as EditorAssistanceColor,
    ...(act === undefined ? {} : { action: Object.freeze({ ...act }) }),
  };
  if (row.kind === 'line') {
    return Object.freeze({
      ...base,
      kind: 'line',
      start: Object.freeze([...row.start]) as EditorAssistanceVector,
      end: Object.freeze([...row.end]) as EditorAssistanceVector,
    });
  }
  if (row.kind === 'mesh') {
    return Object.freeze({
      ...base,
      kind: 'mesh',
      mesh: row.mesh,
      transform: Object.freeze([...row.transform]),
    });
  }
  return Object.freeze({
    ...base,
    kind: 'icon',
    icon: row.icon,
    position: Object.freeze([...row.position]) as EditorAssistanceVector,
    pixels: row.pixels,
  });
}

export class KernelEditorAssistanceState<TEntity = number> {
  private optionsValue: EditorAssistanceOptions<TEntity> = DEFAULT_OPTIONS;
  private selectedValue: readonly TEntity[] = [];
  private hoveredValue: TEntity | undefined;
  private selectionOwner: object | undefined;
  private readonly contributions = new Map<
    object,
    {
      readonly primitives: readonly CapturedEditorAssistancePrimitive<TEntity>[];
      readonly assets: readonly EditorAssistanceMeshLease[];
    }
  >();
  private revisionValue = 0;
  private captured: EditorAssistanceInput<TEntity> | undefined;
  constructor(private readonly port: EditorAssistanceWorldPort<TEntity>) {}
  get revision(): number {
    return this.revisionValue;
  }
  get options(): EditorAssistanceOptions<TEntity> {
    return this.optionsValue;
  }
  private changed(): void {
    this.revisionValue++;
    this.captured = undefined;
  }
  configure(patch: Partial<EditorAssistanceOptions<TEntity>>): Result<void, EditorAssistanceError> {
    const next = { ...this.optionsValue, ...patch };
    if (
      (next.depth !== 'always' && next.depth !== 'occluded') ||
      (next.camera !== undefined && !this.port.isAlive(next.camera)) ||
      ['enabled', 'icons', 'cameraFrusta', 'lightRanges', 'bounds', 'collision'].some(
        (key) => typeof next[key as keyof EditorAssistanceOptions<TEntity>] !== 'boolean',
      )
    )
      return err(
        new EditorAssistanceError('editor-assistance-invalid-input', { reason: 'options' }),
      );
    this.optionsValue = Object.freeze(next);
    this.changed();
    return ok(undefined);
  }
  select(
    entities: readonly TEntity[],
    hovered?: TEntity,
    owner?: object,
  ): Result<void, EditorAssistanceError> {
    if (
      entities.length > EDITOR_ASSISTANCE_LIMITS.selection ||
      [...entities, ...(hovered === undefined ? [] : [hovered])].some((e) => !this.port.isAlive(e))
    )
      return err(
        new EditorAssistanceError('editor-assistance-invalid-input', { reason: 'selection' }),
      );
    this.selectedValue = Object.freeze([...new Set(entities)]);
    this.hoveredValue = hovered;
    this.selectionOwner = owner;
    this.changed();
    return ok(undefined);
  }
  releaseSelection(owner: object): void {
    if (this.selectionOwner !== owner) return;
    this.selectedValue = [];
    this.hoveredValue = undefined;
    this.selectionOwner = undefined;
    this.changed();
  }
  private isValidAction(act: EditorAssistanceAction<TEntity> | undefined): boolean {
    if (act === undefined) return true;
    if (!this.port.isAlive(act.entity) || !['entity', 'gizmo'].includes(act.kind)) return false;
    if (act.kind !== 'gizmo') return true;
    const frameOk =
      act.interactionFrame === undefined ||
      (Number.isSafeInteger(act.interactionFrame) && act.interactionFrame >= 1);
    return (
      typeof act.handle === 'string' && act.handle.length > 0 && act.handle.length <= 64 && frameOk
    );
  }
  contribute(
    owner: object,
    primitives: readonly EditorAssistancePrimitive<TEntity>[],
  ): Result<void, EditorAssistanceError> {
    if (
      (!this.contributions.has(owner) &&
        this.contributions.size >= EDITOR_ASSISTANCE_LIMITS.contributions) ||
      primitives.length +
        [...this.contributions].reduce(
          (sum, [k, r]) => sum + (k === owner ? 0 : r.primitives.length),
          0,
        ) >
        EDITOR_ASSISTANCE_LIMITS.primitives
    )
      return err(
        new EditorAssistanceError('editor-assistance-invalid-input', { reason: 'geometry-budget' }),
      );
    const captured: EditorAssistancePrimitive<TEntity>[] = [];
    for (const row of primitives) {
      if (!this.isValidAction(row.action) || !isValidPrimitiveGeom(row)) {
        return err(
          new EditorAssistanceError('editor-assistance-invalid-input', { reason: 'geometry' }),
        );
      }
      captured.push(freezePrimitiveRow(row));
    }
    const assets: EditorAssistanceMeshLease[] = [];
    const fixed: CapturedEditorAssistancePrimitive<TEntity>[] = [];
    for (const row of captured) {
      if (row.kind !== 'mesh') {
        fixed.push(row);
        continue;
      }
      const lease = this.port.retainMesh(row.mesh);
      if (lease === undefined) {
        for (const a of assets) a.dispose();
        return err(
          new EditorAssistanceError('editor-assistance-invalid-input', { reason: 'mesh-asset' }),
        );
      }
      assets.push(lease);
      fixed.push(Object.freeze({ ...row, meshRevision: lease.revision }));
    }
    const previous = this.contributions.get(owner);
    this.contributions.set(
      owner,
      Object.freeze({ primitives: Object.freeze(fixed), assets: Object.freeze(assets) }),
    );
    for (const lease of previous?.assets ?? []) lease.dispose();
    this.changed();
    return ok(undefined);
  }
  release(owner: object): void {
    const previous = this.contributions.get(owner);
    if (previous === undefined) return;
    this.contributions.delete(owner);
    for (const lease of previous.assets) lease.dispose();
    this.changed();
  }
  clear(): void {
    this.optionsValue = DEFAULT_OPTIONS;
    this.selectedValue = [];
    this.hoveredValue = undefined;
    this.selectionOwner = undefined;
    for (const c of this.contributions.values()) for (const lease of c.assets) lease.dispose();
    this.contributions.clear();
    this.changed();
  }
  [EDITOR_ASSISTANCE_SOURCE_INPUT](): EditorAssistanceInput<TEntity> | undefined {
    const input = this.snapshot();
    if (input === undefined) return undefined;
    return Object.freeze({
      ...input,
      meshes: Object.freeze(
        [...this.contributions.values()].flatMap((row) =>
          row.assets.map((a) =>
            Object.freeze({ handle: Number(a.handle), revision: a.revision, value: a.value }),
          ),
        ),
      ),
    });
  }
  snapshot(): EditorAssistanceInput<TEntity> | undefined {
    if (!this.optionsValue.enabled) return undefined;
    this.captured ??= Object.freeze({
      revision: this.revisionValue,
      options: this.optionsValue,
      selected: this.selectedValue,
      hovered: this.hoveredValue,
      primitives: Object.freeze([...this.contributions.values()].flatMap((r) => r.primitives)),
      meshes: Object.freeze(
        [...this.contributions.values()].flatMap((r) =>
          r.assets.map((a) => Object.freeze({ handle: Number(a.handle), revision: a.revision })),
        ),
      ),
    });
    return this.captured;
  }
}

export interface EditorAssistanceHit<TEntity = number> {
  readonly action: EditorAssistanceAction<TEntity>;
  readonly depth: EditorAssistanceDepth;
  readonly triangle: readonly [number, number, number, number, number, number];
}
export type SubmittedEditorAssistanceFrame<TEntity = number> = Readonly<
  Record<'frameId' | 'deviceGeneration' | 'sourceMutationEpoch' | 'revision', number>
> & {
  readonly views: readonly (Readonly<Record<'width' | 'height', number>> & {
    readonly identity: string;
    readonly hits: readonly EditorAssistanceHit<TEntity>[];
  })[];
  readonly sourceIdentity: string;
};
export type EditorAssistancePickRequest = Readonly<
  Record<'frameId' | 'deviceGeneration' | 'sourceMutationEpoch' | 'x' | 'y', number>
> &
  Readonly<Record<'sourceIdentity' | 'viewIdentity', string>>;
export type EditorAssistancePick<TEntity = number> =
  | { readonly status: 'hit'; readonly action: EditorAssistanceAction<TEntity> }
  | { readonly status: 'miss' }
  | {
      readonly status: 'unavailable';
      readonly reason:
        | 'missing-frame'
        | 'stale-frame'
        | 'missing-view'
        | 'invalid-position'
        | 'depth-not-observed';
    };
function contains(
  triangle: readonly [number, number, number, number, number, number],
  x: number,
  y: number,
): boolean {
  const [ax, ay, bx, by, cx, cy] = triangle;
  const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  if (Math.abs(area) < 1e-8) return false;
  const u = ((bx - x) * (cy - y) - (by - y) * (cx - x)) / area;
  const v = ((cx - x) * (ay - y) - (cy - y) * (ax - x)) / area;
  return u >= 0 && v >= 0 && u + v <= 1;
}
export function pickSubmittedEditorAssistance<TEntity = number>(
  frame: SubmittedEditorAssistanceFrame<TEntity> | undefined,
  request: EditorAssistancePickRequest,
): EditorAssistancePick<TEntity> {
  if (frame === undefined) return { status: 'unavailable', reason: 'missing-frame' };
  if (
    frame.frameId !== request.frameId ||
    frame.deviceGeneration !== request.deviceGeneration ||
    frame.sourceIdentity !== request.sourceIdentity ||
    frame.sourceMutationEpoch !== request.sourceMutationEpoch
  )
    return { status: 'unavailable', reason: 'stale-frame' };
  const view = frame.views.find((v) => v.identity === request.viewIdentity);
  if (view === undefined) return { status: 'unavailable', reason: 'missing-view' };
  if (
    !Number.isFinite(request.x) ||
    !Number.isFinite(request.y) ||
    request.x < 0 ||
    request.y < 0 ||
    request.x >= view.width ||
    request.y >= view.height
  )
    return { status: 'unavailable', reason: 'invalid-position' };
  for (const kind of ['gizmo', 'entity'] as const) {
    for (let i = view.hits.length - 1; i >= 0; i--) {
      const hit = view.hits[i] as EditorAssistanceHit<TEntity>;
      if (hit.action.kind !== kind || !contains(hit.triangle, request.x, request.y)) continue;
      if (hit.depth === 'occluded') return { status: 'unavailable', reason: 'depth-not-observed' };
      return { status: 'hit', action: hit.action };
    }
  }
  return { status: 'miss' };
}
const ownedFrames = new WeakSet<object>();
const ownedViews = new WeakSet<object>();
export function freezeSubmittedEditorAssistanceFrame<TEntity = number>(
  frame: SubmittedEditorAssistanceFrame<TEntity>,
): SubmittedEditorAssistanceFrame<TEntity> {
  if (ownedFrames.has(frame)) return frame;
  const fixed: SubmittedEditorAssistanceFrame<TEntity> = Object.freeze({
    ...frame,
    views: ownedViews.has(frame.views)
      ? frame.views
      : Object.freeze(
          frame.views.map((view) =>
            Object.freeze({
              ...view,
              hits: Object.freeze(
                view.hits.map((hit) =>
                  Object.freeze({
                    ...hit,
                    action: Object.freeze({ ...hit.action }),
                    triangle: Object.freeze([
                      ...hit.triangle,
                    ]) as EditorAssistanceHit<TEntity>['triangle'],
                  }),
                ),
              ),
            }),
          ),
        ),
  });
  ownedViews.add(fixed.views);
  ownedFrames.add(fixed);
  return fixed;
}
