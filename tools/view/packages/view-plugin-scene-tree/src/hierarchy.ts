import { classifySceneEntity, type SceneEntityKind } from '@forgeax/view-workspace-core/scene-entity-classification';
export type SceneEntityTypeKey = SceneEntityKind | 'folder' | 'playerStart';
export type HierarchyRow = { id: string; name: string; typeKey?: SceneEntityTypeKey; componentNames?: string[]; depth: number; kind: 'folder' | 'entity'; virtual?: boolean; hidden?: boolean; hasChildren?: boolean; expanded?: boolean };
type EntityNode = { entityId?: string; entity?: number; name?: string; parentId?: string; componentNames?: string[] };
import { buildSceneTreeFilterOptions } from './hierarchy-filters.ts';

/**
 * Normalize Engine `scene.tree.get` payloads into panel rows.
 * View does not author hierarchy; it only projects the latest Engine response.
 */

/**
 * @param {unknown} result
 * @returns {Array<Record<string, unknown>>}
 */
/** Split long entity labels so prefix and suffix remain distinguishable under narrow widths. */
export function splitMiddleEllipsis(label: string, tailChars = 6): { head: string; tail: string } {
  const minSplitLength = tailChars + 4;
  if (label.length <= minSplitLength) return { head: label, tail: '' };
  const cut = label.length - tailChars;
  return { head: label.slice(0, cut), tail: label.slice(cut) };
}

function resolveRowDisplayName(
  node: EntityNode,
  id: string,
  depth: number,
  componentNames: readonly string[],
  cleanSceneLabel: string | undefined,
): string {
  const isRootInstance = depth === 0 && componentNames.includes('SceneInstance');
  const rawName = node.name?.trim() ?? '';
  const isSynthetic = rawName.length === 0
    || (node.entity !== undefined && rawName === `Entity ${node.entity}`)
    || /^Entity \d+$/.test(rawName);
  if (isRootInstance && isSynthetic && cleanSceneLabel) return cleanSceneLabel;
  if (rawName.length > 0) return rawName;
  return node.entity === undefined ? id : `Entity ${node.entity}`;
}

function projectEntityRows(result: unknown, sceneLabel?: string): HierarchyRow[] {
  if (!result || typeof result !== 'object') return [];
  const nodes = 'nodes' in result ? result.nodes : undefined;
  if (!Array.isArray(nodes)) return [];
  const rows: HierarchyRow[] = [];
  const seen = new Set();
  const flat = nodes.filter((node): node is EntityNode => node != null && typeof node === 'object');
  const byId = new Map(flat.map(node => [String(node.entityId), node]));
  const children = new Map<string, EntityNode[]>();
  for (const node of flat) {
    if (node.parentId && byId.has(node.parentId)) {
      const siblings = children.get(node.parentId) ?? [];
      siblings.push(node);
      children.set(node.parentId, siblings);
    }
  }
  const cleanSceneLabel = sceneLabel?.trim() || undefined;
  const visit = (root: EntityNode) => {
    const stack = [{ node: root, depth: 0 }];
    while (stack.length) {
      const { node, depth } = stack.pop()!;
      const id = String(node.entityId ?? '');
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const descendants = children.get(id) ?? [];
      const componentNames = Array.isArray(node.componentNames) ? node.componentNames.filter(name => typeof name === 'string') : [];
      const typeKey = classifySceneEntity(componentNames).kind;
      rows.push({
        id,
        componentNames,
        name: resolveRowDisplayName(node, id, depth, componentNames, cleanSceneLabel),
        typeKey,
        depth,
        kind: 'entity',
        ...(descendants.length ? { hasChildren: true, expanded: depth < 1 } : {}),
      });
      for (let i = descendants.length - 1; i >= 0; i--) stack.push({ node: descendants[i], depth: depth + 1 });
    }
  };
  for (const node of flat) if (!node.parentId || !byId.has(node.parentId)) visit(node);
  // Preserve discoverability for cyclic or partial parent projections.
  for (const node of flat) visit(node);
  return rows;
}

/** Counts describe the loaded rows; Engine owns only component identities. */
export function sceneTreeComponentFilters(rows: readonly HierarchyRow[], options: { showInternal?: boolean } = {}) {
  const counts = new Map();
  for (const row of rows) for (const name of row.componentNames ?? []) counts.set(name, (counts.get(name) ?? 0) + 1);
  return buildSceneTreeFilterOptions([...counts.keys()], counts, options);
}

/** This grouping row belongs only to View and is never sent as an entity reference. */
export const HIERARCHY_SCENE_FOLDER_ID = 'hierarchy:scene-root';
export function isSceneRootRow(row: HierarchyRow) { return row?.id === HIERARCHY_SCENE_FOLDER_ID; }
export function wrapWithVirtualSceneRoot(rows: HierarchyRow[], sceneLabel?: string): HierarchyRow[] {
  const cleanLabel = sceneLabel?.trim() || 'Scene';
  if (rows.some(isSceneRootRow)) return rows.map(row => isSceneRootRow(row) ? { ...row, virtual: true } : row);
  return [{ id: HIERARCHY_SCENE_FOLDER_ID, name: cleanLabel, typeKey: 'folder', depth: 0,
    kind: 'folder', virtual: true, hasChildren: rows.length > 0, expanded: true },
    ...rows.map(row => ({ ...row, depth: row.depth + 1 }))];
}
export function normalizeSceneTreeRows(result: unknown, options: { sceneLabel?: string } = {}) {
  return wrapWithVirtualSceneRoot(projectEntityRows(result, options.sceneLabel), options.sceneLabel);
}
export function normalizeSceneTreeResponse(result: unknown, options: { sceneLabel?: string; showInternal?: boolean } = {}) {
  const rows = normalizeSceneTreeRows(result, options);
  return { rows, filterOptions: sceneTreeComponentFilters(rows, options) };
}

export function isBrowsableSceneAsset(
  asset: { guid?: unknown; lifecycle?: unknown; sourcePath?: unknown; path?: unknown; packageId?: unknown } | undefined,
): boolean {
  if (!asset || typeof asset.guid !== 'string' || asset.guid.trim().length === 0) return false;
  if (asset.lifecycle === 'missing') return false;
  return Boolean(
    (typeof asset.sourcePath === 'string' && asset.sourcePath.trim().length > 0)
    || (typeof asset.path === 'string' && asset.path.trim().length > 0)
    || (typeof asset.packageId === 'string' && asset.packageId.trim().length > 0),
  );
}
