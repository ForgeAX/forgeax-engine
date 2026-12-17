// Execution bootstrap for the ECS lanes of the renderer comparison. The same module builds
// the scene on the main thread (local lane) and inside the Engine Worker (Worker lane).
import { defineSystem, Update } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import { Camera, Materials, MeshFilter, MeshRenderer } from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';

const entry = (data) => ({
  plugins: [
    {
      name: 'renderer-comparison-ecs-lane',
      inject: ['world', 'assets', 'executionBootstrapHost'],
      apply(ctx) {
        const { world, assets } = ctx;
        const { objects, changed, geometries = 1, materials = 1, churn = 0 } = data;
        const side = Math.ceil(Math.sqrt(objects));
        // Distinct mesh and material assets, assigned as the reference lanes assign theirs.
        const meshes = Array.from({ length: geometries }, () =>
          assets.create(createPrimitiveMesh('cube').unwrap()).unwrap(),
        );
        // Linear equivalents of the reference colors: sRGB red 0x49 + (m * 7) % 48, green 0xc9,
        // blue 0x83.
        const linear = (byte) => {
          const c = byte / 255;
          return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        };
        const materialList = Array.from({ length: materials }, (_, m) =>
          assets
            .create(Materials.unlit([linear(0x49 + ((m * 7) % 48)), linear(0xc9), linear(0x83), 1]))
            .unwrap(),
        );
        // Each row keeps its last rotation so a row spawned again continues where it was.
        const angles = new Float32Array(objects);
        const spawnRow = (i) =>
          world
            .spawn(
              {
                component: Transform,
                data: {
                  pos: [(i % side) - (side - 1) / 2, Math.floor(i / side) - (side - 1) / 2, 0],
                  quat: [0, Math.sin(angles[i] / 2), 0, Math.cos(angles[i] / 2)],
                  scale: [0.6, 0.6, 0.6],
                },
              },
              { component: MeshFilter, data: { assetHandle: meshes[(i * 7) % geometries] } },
              {
                component: MeshRenderer,
                data: { materials: [materialList[(i * 11) % materials]] },
              },
            )
            .unwrap();
        const rows = [];
        for (let i = 0; i < objects; i++) rows.push(spawnRow(i));
        world
          .spawn(
            {
              component: Transform,
              data: { pos: [0, 0, (0.55 * side) / Math.tan((25 * Math.PI) / 180)] },
            },
            {
              component: Camera,
              data: {
                fov: (50 * Math.PI) / 180,
                aspect: 1,
                near: 0.1,
                far: side * 10,
                clearColor: [0.0144, 0.0144, 0.0144, 1],
              },
            },
          )
          .unwrap();
        // The reference lanes rotate `changed` rows per completed frame through a rotating
        // window; this system applies the same edit once per admitted World update. A `settle`
        // message moves every row to the shared capture pose and ends the edits.
        let frame = 0;
        let settle = false;
        const port = ctx.executionBootstrapHost.port;
        if (port !== undefined) {
          port.onmessage = (event) => {
            if (event.data?.kind === 'settle') settle = true;
          };
        }
        const pose = (i, angle) => {
          angles[i] = angle;
          // A row that churn has despawned takes the rotation when it is spawned again.
          if (rows[i] !== undefined)
            world.set(rows[i], Transform, {
              quat: [0, Math.sin(angle / 2), 0, Math.cos(angle / 2)],
            });
        };
        // Churn despawns a rotating window of rows each update and spawns the previous window
        // again, as the reference lanes remove and re-add theirs.
        const gone = [];
        const respawnGone = () => {
          for (const i of gone) rows[i] = spawnRow(i);
          gone.length = 0;
        };
        // Rotating every object is a column write over the query's spans; rotating chosen
        // objects addresses them by entity.
        const poseAll = (meshes, angle) => {
          angles.fill(angle);
          const y = Math.sin(angle / 2);
          const w = Math.cos(angle / 2);
          for (const span of meshes.spans().unwrap()) {
            const quat = span.mut(Transform).quat;
            for (let row = 0; row < span.length; row++) {
              quat[4 * row] = 0;
              quat[4 * row + 1] = y;
              quat[4 * row + 2] = 0;
              quat[4 * row + 3] = w;
            }
          }
        };
        const rotate = defineSystem({
          name: 'renderer-comparison-rotate',
          queries: [{ write: [Transform], with: [MeshFilter] }],
          fn(_world, [meshes]) {
            if (settle) {
              if (frame < 0) return;
              respawnGone();
              for (let i = 0; i < objects; i++) pose(i, data.capturePose);
              frame = -1;
              port?.postMessage({ kind: 'settled' });
              return;
            }
            if (churn > 0) {
              respawnGone();
              for (let j = 0; j < churn; j++) {
                const i = (frame * 29 + j) % objects;
                world.despawn(rows[i]).unwrap();
                rows[i] = undefined;
                gone.push(i);
              }
            }
            const angle = 0.03 * (1 + frame);
            if (changed === objects && churn === 0) poseAll(meshes, angle);
            else for (let j = 0; j < changed; j++) pose((frame * 17 + j) % objects, angle);
            frame += 1;
          },
        });
        world.addSystem(Update, rotate).unwrap();
        ctx.effect(() => () => world.removeSystem(Update, rotate), 'renderer-comparison/rotate');
      },
    },
  ],
});

export default entry;
