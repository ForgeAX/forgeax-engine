import { RENDER_WGSL_ASSETS } from '@forgeax/engine-shader';

function nodePalette(binding: number, texture: boolean, volume: boolean) {
  const source = texture
    ? RENDER_WGSL_ASSETS['deformation__shader/001']
        .replaceAll('__FX_RTPL_0__', String(binding))
        .replaceAll(
          '__FX_RTPL_1__',
          String(volume ? 'loadVector(i),vec3f(0)' : 'loadVector(i*2u),loadVector(i*2u+1u)'),
        )
    : `@group(0) @binding(${binding}) var<storage, read> palette: array<f32>;
fn loadVector(i:u32) -> vec3f {return vec3f(palette[i],palette[i+1u],palette[i+2u]);}
fn loadNode(i:u32) -> ControlNode {return ControlNode(${volume ? 'loadVector(i*3u),vec3f(0)' : 'loadVector(i*6u),loadVector(i*6u+3u)'});}`;
  return RENDER_WGSL_ASSETS['deformation__shader/002']
    .replaceAll('__FX_RTPL_0__', String(source))
    .replaceAll(
      '__FX_RTPL_1__',
      String(
        volume
          ? `
  let origin = loadNode(ids.x).position;
  let edges = mat3x3f(loadNode(ids.y).position-origin,loadNode(ids.z).position-origin,loadNode(fourth).position-origin);
  let t = edges * normalWeights;
  let n = handedness * cross(t, edges * tangentWeights);
  var normal = fallbackNormal; var tangent = fallbackTangent;
  if (dot(n,n)>1e-12 && dot(t,t)>1e-12) {normal=normalize(n); tangent=normalize(t);}
  return DeformedFrame(origin+edges*positionWeights,normal,tangent);`
          : `
  let a = loadNode(ids.x); let b = loadNode(ids.y); let c = loadNode(ids.z);
  let p = endpoint(a, b, c, positionWeights);
  let normal = endpoint(a, b, c, normalWeights) - p;
  var n = fallbackNormal;
  var t = fallbackTangent;
  if (dot(normal, normal) > 1e-12) {
    n = normalize(normal);
    let tangent = endpoint(a, b, c, tangentWeights) - p;
    let projected = tangent - n*dot(n, tangent);
    if (dot(projected, projected) > 1e-12) { t = normalize(projected); }
  }
  return DeformedFrame(p, n, t);`,
      ),
    );
}

export function deformationComputeShader(volume: boolean) {
  return RENDER_WGSL_ASSETS['deformation__shader/003']
    .replaceAll('__FX_RTPL_0__', String(nodePalette(1, false, volume)))
    .replaceAll('__FX_RTPL_1__', String(volume ? 13 : 12))
    .replaceAll('__FX_RTPL_2__', String(volume ? 'u32(bindingRows[i+12u])' : '0u'));
}

export function deformationRasterShader(volume: boolean) {
  return RENDER_WGSL_ASSETS['deformation__shader/004'].replaceAll(
    '__FX_RTPL_0__',
    String(nodePalette(0, true, volume)),
  );
}
