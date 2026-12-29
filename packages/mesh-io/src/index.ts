export { exportMeshes, type MeshExportFormat } from './export.js';
export type { ImportedMesh, MeshExportItem, MeshExportMaterial } from './geometry.js';
export * from './importer.js';
export { type MeshSourcePackage, parseObjPackage } from './obj-package';
export { parseObj, parseStl, parseSvg } from './svg.js';

import { definePlugin, type Plugin } from '@forgeax/engine-plugin/core';

/** Descriptor plugin for OBJ/STL/SVG mesh import and export utilities. */
export function meshIoPlugin(): Plugin {
  return definePlugin(
    {
      id: 'forgeax.mesh-io',
      displayName: 'Mesh I/O',
      realm: 'shared',
      origin: 'engine',
      summary: 'OBJ, STL, and SVG mesh parsing and export helpers.',
    },
    {
      name: 'mesh-io',
      apply() {
        // Pure mesh format helpers; zero startup work.
      },
    },
  );
}
