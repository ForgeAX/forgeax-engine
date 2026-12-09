import { createServer } from 'node:http';
import { createLevelStreamingPack } from '../../../scripts/bench/fixtures/level-streaming-pack.mjs';

const fixtures = new Map();

/** World-space origin of each cooked cell Scene: two detail cells, their proxy and a far cell. */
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
    await new Promise((resolve) => server.close(resolve));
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
      { baseUrl: `${origin}/`, cellOrigins: WORLD_STREAMING_CELL_ORIGINS },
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
    cellGuids: fixture.cellGuids,
    cellOrigins: WORLD_STREAMING_CELL_ORIGINS,
    scope: fixture.producer.catalog.expectedScope,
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
