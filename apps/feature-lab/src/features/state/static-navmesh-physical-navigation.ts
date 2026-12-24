import { AssetRegistry } from '@forgeax/engine/assets-runtime';
import { createNavigationMesh, navigationMeshContribution } from '@forgeax/engine/geometry/navmesh';
import type { NavigationMeshAsset } from '@forgeax/engine/types';
import { defineFeature } from '../../lab/feature';

export default defineFeature({
  title: 'Static NavMesh geometry queries',
  catalog: 'Static NavMesh and physical character navigation',
  kind: 'headless',
  summary:
    'Portable clearance polygons feed bounded world-space NavMesh projection, corridor pathfinding, and late-loaded decoder registration through @forgeax/engine/geometry/navmesh.',
  expect:
    'Projection within clearance succeeds, excessive projection fails explicitly, findPath returns a valid corridor across the NavMesh, and navigationMeshContribution decodes through AssetRegistry.',
  async run(checks) {
    const asset: NavigationMeshAsset = {
      kind: 'navigation-mesh',
      version: 'recast-poly/1',
      sourceDigest: 'feature-lab-flat',
      settings: {
        radius: 0.35,
        height: 1.8,
        maxSlopeDeg: 45,
        maxStep: 0.3,
        cellSize: 0.1,
        cellHeight: 0.05,
      },
      vertices: [-5, 0.05, -5, 5, 0.05, -5, 5, 0.05, 5, -5, 0.05, 5],
      polygons: [[0, 1, 2, 3]],
    };
    const mesh = createNavigationMesh(JSON.parse(JSON.stringify(asset))).unwrap();
    checks.ok('explicit projection limit rejects distant point', !mesh.project([10, 0, 0], 0.1).ok);
    const projected = mesh.project([-2, 0.05, 0], 0.5);
    checks.ok('in-bounds projection succeeds', projected.ok);
    const route = mesh.findPath([-2, 0.05, 0], [2, 0.05, 0], { maxProjection: 0.5 });
    checks.ok('corridor path succeeds', route.ok && route.value.points.length >= 2);

    const assets = new AssetRegistry();
    assets.installDecoder(navigationMeshContribution.kind, navigationMeshContribution.decoder);
    try {
      const surface = assets.create(asset).unwrap();
      assets.release(surface).unwrap();
      checks.ok('navigationMeshContribution registers and releases', true);
    } finally {
      assets.dispose();
    }
  },
});
