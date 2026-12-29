import type { WorkspaceCloudMaterialInspection, WorkspaceInspection, WorkspaceProject, WorkspaceState } from '@forgeax/view-workspace-core/contract';
import { selectWorkspaceFallbackSubject } from '@forgeax/view-workspace-core/resource-open';

/** Detect external/mounted read-only engine library asset sources consistently with Pack parameters. */
export function isReadOnlyLibraryAssetSource(
  sourcePath: string | undefined,
  project?: Pick<WorkspaceProject, 'root' | 'assetRoots' | 'assetLibraries'> | null,
): boolean {
  if (!sourcePath) return false;
  const normalized = sourcePath.replaceAll('\\', '/').trim();
  if (!normalized) return false;
  if (/^@[^/]+\/[^/]+\//.test(normalized)) return true;
  if (/(?:^|\/)node_modules\//.test(normalized)) return true;
  const libraries = project?.assetLibraries ?? [];
  for (const specifier of libraries) {
    const clean = specifier.replaceAll('\\', '/').replace(/\/+$/, '');
    if (clean && (normalized === clean || normalized.startsWith(`${clean}/`))) return true;
  }
  return false;
}

export function cloudMaterialDetails(inspection: WorkspaceInspection) {
  const meta = inspection.meta;
  if (!meta || !['cloud-material', 'cloud-material-instance'].includes(String(meta.kind)) || !Array.isArray(meta.parameters)) return null;
  return meta as WorkspaceCloudMaterialInspection['meta'];
}

export function cloudProgramDetails(details: WorkspaceCloudMaterialInspection['meta']) {
  return typeof details.cookIdentity === 'string' && Array.isArray(details.variants) && Array.isArray(details.declaredDependencies)
    ? details : null;
}

export function cloudDeclaredDependencyReference(dependency: WorkspaceCloudMaterialInspection['meta']['declaredDependencies'][number], assets: WorkspaceState['assets']) {
  const asset = assets?.find(asset => asset.guid === dependency.guid && asset.kind === dependency.kind);
  return { guid: dependency.guid, kind: dependency.kind, name: asset?.name || asset?.sourceKey || dependency.guid,
    missing: !asset || asset.lifecycle === 'missing' };
}

export function cloudParameterGroups(details: WorkspaceCloudMaterialInspection['meta'], query = '') {
  const groups = new Map<string, typeof details.parameters>();
  for (const row of details.parameters) {
    const group = row.definition.group ?? 'Parameters';
    if (query && !`${group} ${row.name} ${row.definition.label ?? ''} ${row.value}`.toLowerCase().includes(query.toLowerCase())) continue;
    const rows = groups.get(group) ?? [];
    rows.push(row);
    groups.set(group, rows);
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([group, rows]) => [group,
    rows.sort((a, b) => Number(b.definition.kind === 'texture') - Number(a.definition.kind === 'texture'))] as const);
}

export function cloudThumbnailScope(state: WorkspaceState | null, guids: readonly string[]) {
  const subject = selectWorkspaceFallbackSubject(state) ?? state?.openRequest?.asset;
  if (!state?.project || !state.projectTarget || state.workspaceTargetLost || !subject) return null;
  return JSON.stringify([state.project.id, state.project.root, state.projectTarget, state.browserGeneration, state.catalogEpoch,
    subject.guid, guids.map(guid => { const asset = state.assets?.find(asset => asset.guid === guid); return [guid, asset?.publicationId, asset?.revision, asset?.lifecycle]; })]);
}

/** Omit duplicate `meta.kind` when `asset.kind` already carries the same asset kind. */
export function assetFactsInspection(
  inspection: WorkspaceInspection,
  cloud: WorkspaceCloudMaterialInspection['meta'] | null,
): WorkspaceInspection {
  if (cloud) {
    const facts = cloud as Record<string, unknown>;
    return {
      ...inspection,
      meta: {
        ...('model' in facts && facts.model !== undefined ? { model: facts.model } : {}),
        ...('settings' in facts && facts.settings !== undefined ? { settings: facts.settings } : {}),
        ...(cloud.material ? { material: cloud.material } : {}),
        ...('sample' in facts && facts.sample !== undefined ? { sample: facts.sample } : {}),
      },
    };
  }
  const meta = inspection.meta;
  const assetKind = inspection.asset?.kind;
  if (meta && typeof meta === 'object' && !Array.isArray(meta) && assetKind && meta.kind === assetKind) {
    const { kind: _duplicateKind, ...restMeta } = meta as Record<string, unknown>;
    return { ...inspection, meta: restMeta };
  }
  return inspection;
}
