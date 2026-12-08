import { Worker } from 'node:worker_threads';
import { type AssetError, ok, type Result } from '@forgeax/engine-types';
import { BufferAttribute, BufferGeometry, Mesh } from 'three';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { formatFailure, geometryToMesh, type ImportedMesh, runMeshWorker } from './geometry.js';

export function parseObj(text: string): Result<readonly ImportedMesh[], AssetError> {
  try {
    const object = new OBJLoader().parse(text);
    const meshes: ImportedMesh[] = [];
    for (const child of object.children) {
      if (!(child instanceof Mesh))
        return formatFailure('OBJ', 'line and point objects cannot be imported as triangle meshes');
      const mesh = geometryToMesh(child.geometry);
      if (!mesh.ok) return mesh;
      const materials = Array.isArray(child.material) ? child.material : [child.material];
      meshes.push({
        name: child.name || `Mesh_${meshes.length}`,
        mesh: {
          ...mesh.value,
          materialSlots: mesh.value.materialSlots.map((slot, index) => ({
            ...slot,
            slotName: materials[index]?.name || slot.slotName,
          })),
        },
      });
    }
    return meshes.length === 0 ? formatFailure('OBJ', 'no triangle mesh') : ok(meshes);
  } catch (cause) {
    return formatFailure('OBJ', cause instanceof Error ? cause.message : String(cause));
  }
}

export function parseStl(bytes: Uint8Array): Result<readonly ImportedMesh[], AssetError> {
  try {
    const buffer = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
    const mesh = geometryToMesh(new STLLoader().parse(buffer));
    return mesh.ok ? ok([{ name: 'Mesh', mesh: mesh.value }]) : mesh;
  } catch (cause) {
    return formatFailure('STL', cause instanceof Error ? cause.message : String(cause));
  }
}

export async function parseSvg(
  text: string,
  curveSegments = 24,
): Promise<Result<readonly ImportedMesh[], AssetError>> {
  if (!Number.isInteger(curveSegments) || curveSegments < 2 || curveSegments > 256)
    return formatFailure('curveSegments', 'expected an integer in [2, 256]');
  return svgWorker(text, curveSegments);
}

/** DOM ownership is isolated from the Host; every Worker exits after one bounded parse. */
export async function svgWorker(
  text: string,
  curveSegments: number,
): Promise<Result<readonly ImportedMesh[], AssetError>> {
  if (
    text.length > 16_000_000 ||
    /<!DOCTYPE|<!ENTITY|<(?:script|image|foreignObject|linearGradient|radialGradient|filter|mask|clipPath)\b|url\(/i.test(
      text,
    )
  )
    return formatFailure(
      'SVG',
      'external content, gradients, filters, masks and clipping are unsupported',
    );
  const source = `
    const { parentPort, workerData } = require('node:worker_threads');
    (async () => {
      const [{ DOMParser }, { SVGLoader }, { ShapeGeometry, Float32BufferAttribute, Color }] = await Promise.all([
        import(workerData.dom),
        import(workerData.loader),
        import(workerData.three),
      ]);
      globalThis.DOMParser = DOMParser;
      const warnings = [];
      console.warn = (...args) => warnings.push(args.join(' '));
      const parsed = new SVGLoader().parse(workerData.text);
      if (parsed.xml.nodeName !== 'svg') throw new Error('expected an SVG root');
      const output = [];
      for (const [pathIndex, path] of parsed.paths.entries()) {
        const style = path.userData.style;
        const geometries = [];
        if (style.fill !== 'none' && style.fillOpacity > 0) {
          for (const shape of path.toShapes()) geometries.push({ geometry: new ShapeGeometry(shape, workerData.segments), color: path.color, opacity: style.fillOpacity * (style.opacity ?? 1) });
        }
        if (style.stroke !== undefined && style.stroke !== 'none' && style.strokeOpacity > 0 && style.strokeWidth > 0) {
          for (const subpath of path.subPaths) {
            const geometry = SVGLoader.pointsToStroke(subpath.getPoints(workerData.segments), style, workerData.segments);
            if (geometry) geometries.push({ geometry, color: new Color(style.stroke), opacity: style.strokeOpacity * (style.opacity ?? 1) });
          }
        }
        for (const [part, { geometry, color, opacity }] of geometries.entries()) {
          const position = geometry.getAttribute('position');
          if (position.count > 1000000) throw new Error('SVG exceeds one million vertices');
          const colors = new Float32Array(position.count * 4);
          for (let i = 0; i < position.count; i++) colors.set([color.r, color.g, color.b, opacity], i * 4);
          geometry.setAttribute('color', new Float32BufferAttribute(colors, 4));
          output.push({ name: (path.userData.node.id || 'Path_' + pathIndex) + '_' + part, attributes: Object.fromEntries(Object.entries(geometry.attributes).map(([key, value]) => [key, value.array])), indices: geometry.index?.array });
          geometry.dispose();
        }
      }
      if (warnings.length) throw new Error(warnings.join('; '));
      parentPort.postMessage({ output });
    })().catch(error => parentPort.postMessage({ error: error.message }));
  `;
  const worker = new Worker(source, {
    eval: true,
    workerData: {
      text,
      segments: curveSegments,
      dom: import.meta.resolve('linkedom/worker'),
      loader: import.meta.resolve('three/addons/loaders/SVGLoader.js'),
      three: import.meta.resolve('three'),
    },
  });
  const result = await runMeshWorker<{
    error?: string;
    output?: {
      name: string;
      attributes: Record<string, Float32Array>;
      indices?: Uint16Array | Uint32Array;
    }[];
  }>(worker, 'SVG', 'parse exceeded thirty seconds');
  if (!result.ok) return result;
  const { output, error } = result.value;
  if (error !== undefined || output === undefined || output.length === 0)
    return formatFailure('SVG', error ?? 'no visible paths');
  const meshes: ImportedMesh[] = [];
  for (const entry of output) {
    const geometry = new BufferGeometry();
    for (const [key, values] of Object.entries(entry.attributes))
      geometry.setAttribute(
        key,
        new BufferAttribute(values, key === 'uv' ? 2 : key === 'color' ? 4 : 3),
      );
    if (entry.indices !== undefined) geometry.setIndex(new BufferAttribute(entry.indices, 1));
    const mesh = geometryToMesh(geometry);
    geometry.dispose();
    if (!mesh.ok) return mesh;
    meshes.push({ name: entry.name, mesh: mesh.value });
  }
  return ok(meshes);
}
