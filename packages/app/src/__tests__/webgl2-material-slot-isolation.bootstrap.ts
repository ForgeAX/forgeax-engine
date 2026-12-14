import { createCatalogSource } from '@forgeax/engine-assets-runtime';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import {
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  perspective,
} from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import type { ExecutionBootstrapEntry } from '../execution/bootstrap-entry';

export interface Webgl2WorkerBootstrapInput {
  readonly packIndexUrl: string;
  readonly webgpuOnlyGuid: string;
  readonly portableGuid: string;
}

const entry: ExecutionBootstrapEntry = (data) => ({
  plugins: [
    {
      name: 'webgl2-material-slot-isolation-worker-fixture',
      inject: ['assets', 'world', 'executionBootstrapHost'],
      async apply({ assets, world, executionBootstrapHost }) {
        if (assets === undefined || typeof data !== 'string') {
          throw new Error('Missing worker material isolation bootstrap inputs');
        }
        const input = JSON.parse(data) as Webgl2WorkerBootstrapInput;
        assets.setCatalogSource(createCatalogSource({ url: input.packIndexUrl }));
        const webgpuOnly = (await assets.load(input.webgpuOnlyGuid, 'material')).unwrap();
        const portable = (await assets.load(input.portableGuid, 'material')).unwrap();
        const mesh = assets.create(createBoxGeometry(1, 1, 0.16).unwrap()).unwrap();
        const healthyOrange = assets.create(Materials.unlit([1, 0.22, 0.02, 1])).unwrap();

        world
          .spawn({
            component: DirectionalLight,
            data: {
              castShadow: false,
              direction: [0, -0.3, -1],
              color: [1, 1, 1],
              intensity: 3,
            },
          })
          .unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: [0, 0, 4] } },
            {
              component: Camera,
              data: {
                ...perspective({ fov: Math.PI / 4, aspect: 240 / 135, near: 0.1, far: 20 }),
                tonemap: 0,
                antialias: 0,
                clearColor: [0, 0, 0, 1],
              },
            },
          )
          .unwrap();

        const leftEntity = world
          .spawn(
            { component: Transform, data: { pos: [-0.95, 0, 0] } },
            { component: MeshFilter, data: { assetHandle: mesh } },
            { component: MeshRenderer, data: { materials: [healthyOrange] } },
          )
          .unwrap();
        const rightEntity = world
          .spawn(
            { component: Transform, data: { pos: [0.95, 0, 0] } },
            { component: MeshFilter, data: { assetHandle: mesh } },
            { component: MeshRenderer, data: { materials: [webgpuOnly] } },
          )
          .unwrap();

        const port = executionBootstrapHost.port;
        if (port !== undefined) {
          port.onmessage = (event) => {
            const msg = event.data as { readonly cmd?: string } | undefined;
            if (msg?.cmd === 'rebind-portable') {
              world.set(rightEntity, MeshRenderer, { materials: [portable] }).unwrap();
              port.postMessage({ rebound: 'portable', rightEntity: Number(rightEntity) });
            } else if (msg?.cmd === 'rebind-webgpu-only') {
              world.set(rightEntity, MeshRenderer, { materials: [webgpuOnly] }).unwrap();
              port.postMessage({ rebound: 'webgpu-only', rightEntity: Number(rightEntity) });
            }
          };
          port.postMessage({
            ready: true,
            leftEntity: Number(leftEntity),
            rightEntity: Number(rightEntity),
            webgpuOnlyHandle: Number(webgpuOnly),
            portableHandle: Number(portable),
          });
        }
      },
    },
  ],
});

export default entry;
