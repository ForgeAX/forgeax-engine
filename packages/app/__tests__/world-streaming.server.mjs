import { createServer } from 'node:http';
import { createLevelStreamingPack } from '../../../scripts/bench/fixtures/level-streaming-pack.mjs';
import {
  ColliderShapeValue,
  installPhysicsDomainHooks,
  RigidBodyTypeValue,
} from '../../physics/dist/index.mjs';
import { cookWorld } from '../dist/world-cook.mjs';

installPhysicsDomainHooks();

const fixtures = new Map();

/** World-space origin of each authored group: two detail groups, their proxy and a far group. */
export const WORLD_STREAMING_CELL_ORIGINS = [
  [0, 0, 0],
  [3, 0, 0],
  [1.5, 0, -3],
  [200, 0, 0],
];

export async function openWorldStreamingFixture() {
  let fixture;
  let rows;
  let origin;
  // A closed gate holds every asset download that arrives after it closed.
  let gate = Promise.resolve();
  let openGate = () => {};
  let held = 0;
  const server = createServer(async (request, response) => {
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    try {
      if (request.url === '/catalog') {
        response.setHeader('Content-Type', 'application/json');
        response.end(
          JSON.stringify({
            schemaVersion: 'runtime-catalog-snapshot-v1',
            ...fixture.producer.catalog.expectedScope,
            authority: 'authoritative',
            entries: rows,
          }),
        );
        return;
      }
      held++;
      await gate;
      const resource = await fixture.producer.fetch(new URL(request.url, origin).href);
      response.statusCode = resource.status;
      response.setHeader(
        'Content-Type',
        resource.headers.get('Content-Type') ?? 'application/octet-stream',
      );
      response.end(new Uint8Array(await resource.arrayBuffer()));
    } catch (cause) {
      response.statusCode = 500;
      response.end(String(cause));
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  origin = `http://127.0.0.1:${server.address().port}`;
  const close = async () => {
    openGate();
    await new Promise((resolve) => {
      server.close(resolve);
      // A browser can hold a connection it never sent a request on; close() alone waits for it.
      server.closeAllConnections();
    });
    await fixture?.producer.dispose();
  };
  try {
    fixture = await createLevelStreamingPack(
      {
        streetBlock: {
          meshEntities: 12,
          // One mesh, material and texture per entity, so no two cells share an asset and an
          // unloaded cell has device memory of its own to give back.
          meshAssets: 12,
          materialAssets: 12,
          textureAssets: 12,
          textureExtent: [32, 32],
          maskedEntities: 0,
          hierarchyDepth: 4,
          nestedInstances: 4,
          colliders: { cuboid: 12 },
        },
      },
      {
        baseUrl: `${origin}/`,
        cellOrigins: WORLD_STREAMING_CELL_ORIGINS,
        extend: cookFixtureWorld,
      },
    );
    rows = (await fixture.producer.catalog.enumerate()).unwrap();
  } catch (cause) {
    await close();
    throw cause;
  }
  fixtures.set(origin, {
    close,
    hold() {
      openGate();
      held = 0;
      gate = new Promise((resolve) => {
        openGate = resolve;
      });
    },
    release() {
      openGate();
      return held;
    },
    held: () => held,
  });
  return {
    origin,
    catalog: `${origin}/catalog`,
    world: fixture.extension.guid,
    cellIds: fixture.extension.cellIds,
    cellOrigins: WORLD_STREAMING_CELL_ORIGINS,
    scope: fixture.producer.catalog.expectedScope,
  };
}

/**
 * Cooks the fixture's groups as one authored world: two detail groups and a far group become
 * grid cells, and the third group is the authored proxy of the ground under the detail groups.
 */
function cookFixtureWorld(outputs, { packageId, guidText }) {
  const byGuid = new Map(Object.entries(outputs).map(([key, asset]) => [guidText(key), asset]));
  const group = (index) => ({
    components: { Transform: {} },
    instance: { source: guidText(`scene/${index}`) },
  });
  const cooked = cookWorld({
    packageId,
    scene: {
      kind: 'scene',
      entities: {
        'detail-0': group(0),
        'detail-1': group(1),
        far: group(3),
        // A gameplay object centered squarely on n1's static collider so it rests inside detail-0.
        crate: {
          components: {
            Transform: { pos: [1.0, 1.0, 0.0] },
            RigidBody: { type: RigidBodyTypeValue.dynamic },
            Collider: { shape: ColliderShapeValue.cuboid, halfExtents: [0.25, 0.25, 0.25] },
          },
        },
      },
    },
    resolve: (guid) => byGuid.get(guid),
    cellSize: 3,
    detail: { activeRadius: 20, preparedRadius: 40, hysteresis: 5 },
    proxies: {
      activeRadius: 150,
      preparedRadius: 220,
      scenes: {
        region: {
          scene: { kind: 'scene', entities: { proxy: group(2) } },
          region: [-1.5, -4, 5.5, 1],
        },
      },
    },
  }).unwrap();
  Object.assign(outputs, cooked.outputs);
  const { cells } = cooked.world;
  if (cells.filter((cell) => cell.objects !== undefined).length !== 1)
    throw Error('The fixture crate must be cooked into one cell');
  const detail = cells
    .filter((cell) => cell.replaces !== undefined)
    .sort((a, b) => a.bounds[0] - b.bounds[0]);
  const proxy = cells.find((cell) => cell.layer === 1);
  const far = cells.find((cell) => cell.layer === 0 && cell.replaces === undefined);
  if (detail.length !== 2 || proxy === undefined || far === undefined)
    throw Error(`Unexpected cooked fixture world: ${cells.map((cell) => cell.id).join(' ')}`);
  return {
    guid: cooked.guid,
    cellIds: { 'detail-0': detail[0].id, 'detail-1': detail[1].id, proxy: proxy.id, far: far.id },
  };
}

function known(origin) {
  const fixture = fixtures.get(origin);
  if (!fixture) throw Error('Unknown world streaming fixture');
  return fixture;
}

export function holdWorldStreamingDownloads(origin) {
  known(origin).hold();
}

/** Downloads that arrived since the gate closed. */
export function heldWorldStreamingDownloads(origin) {
  return known(origin).held();
}

export function releaseWorldStreamingDownloads(origin) {
  return known(origin).release();
}

export async function closeWorldStreamingFixture(origin) {
  const fixture = fixtures.get(origin);
  fixtures.delete(origin);
  await fixture?.close();
}
