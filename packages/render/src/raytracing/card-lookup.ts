import type {
  Buffer,
  RhiCommandEncoder,
  RhiDevice,
  RhiError,
  ShaderModule,
} from '@forgeax/engine-rhi';
import { ok, type Result } from '@forgeax/engine-types';
import { CARD_BVH_MAGIC, CARD_OWNER_LOOKUP_WGSL, rebuildCardOwnerIndex } from './card-owner-index';
import { createRayBuffers } from './global-sdf-buffers';
import { type RayReferenceError, rayReferenceFailure } from './scene';
import { type SdfQuery, SdfQueryStatus } from './sdf-query';
import {
  CARD_TEXTURES,
  type SurfaceCapture,
  type SurfaceCaptureSource,
  type SurfaceCardSource,
  surfaceCardKey,
  writeCardLookupProjection,
} from './surface-cards';
export const CardLookupStatus = { notSurface: 0, mapped: 1, unmapped: 2, stale: 3 } as const;
export const CARD_LOOKUP_STRIDE = 112;
/** Card lookup at a world point (`lookupCardPoint`); needs no SDF hit type. */
export const CARD_POINT_LOOKUP_WGSL = `
fn decodeCardNormal(p: vec2f) -> vec3f {
 var n = vec3f(p,1.0-abs(p.x)-abs(p.y));
 if(n.z<0.0){n=vec3f((vec2f(1)-abs(n.yx))*select(vec2f(-1),vec2f(1),n.xy>=vec2f(0)),n.z);}
 return normalize(n);
}
fn cardGeoAligned(frame: vec4f, hitNormal: vec3f) -> bool {
 return dot(decodeCardNormal(frame.zw),hitNormal)>=0.5;
}
struct Card { origin: vec4f, u: vec4f, v: vec4f, n: vec4f, ids: vec4u }
struct Lookup { state: vec4u, albedoRoughness: vec4f, normalDepth: vec4f, emissionMetallic: vec4f, f0: vec4f, texels: vec4u, weights: vec4f }
struct CardTexelLookup { state: vec4u, texels: vec4u, weights: vec4f }
${CARD_OWNER_LOOKUP_WGSL}
// Evaluate one candidate Card tile against a surface point; depth-box culling
// skips texture loads whenever the projected depth falls outside [0, 1] +- tol.
fn evalCardCandidate(
 i: u32, card: Card, position: vec3f, hitNormal: vec3f, projectionMargin: f32,
 queryStatus: u32, resolution: u32, atlasWidth: u32, tilesPerRow: u32, maxLocal: vec2u,
 best: ptr<function, f32>, out: ptr<function, CardTexelLookup>,
) {
 if(card.ids.y!=1u){(*out).state.x=${CardLookupStatus.stale}u;return;}
 let alignment=dot(hitNormal,card.n.xyz);if(alignment<0.5||alignment<*best){return;}
 let rel=position-card.origin.xyz;
 let depth=-dot(rel,card.n.xyz)/card.n.w;
 let pixelRadius=0.5*length(vec2f(card.u.w,card.v.w))/f32(resolution);
 let tolerance=projectionMargin+pixelRadius+card.n.w/1024.0;
 let depthMargin=tolerance/max(card.n.w,1e-8);
 if(depth<-depthMargin||depth>1.0+depthMargin){return;}
 let uv=vec2f(dot(rel,card.u.xyz)/card.u.w,dot(rel,card.v.xyz)/card.v.w);
 if(any(uv<vec2f(0))||any(uv>vec2f(1))){
  let edge=clamp(uv,vec2f(0),vec2f(1));
  if(length((uv-edge)*vec2f(card.u.w,card.v.w))>projectionMargin){return;}
 }
 let xy=clamp(uv*f32(resolution)-vec2f(0.5),vec2f(0),vec2f(f32(resolution-1u)));
 let base=vec2u(floor(xy));let fraction=fract(xy);let invFrac=vec2f(1)-fraction;
 let tile=vec2u(i%tilesPerRow,i/tilesPerRow)*resolution;
 var tx0=0xffffffffu;var tx1=0xffffffffu;var tx2=0xffffffffu;var tx3=0xffffffffu;
 var tw0=0.0;var tw1=0.0;var tw2=0.0;var tw3=0.0;
 var n=vec3f(0);var error=0.0;
${(
  [
    ['0', 'invFrac.x*invFrac.y', 'base'],
    ['1', 'fraction.x*invFrac.y', 'base+vec2u(1u,0u)'],
    ['2', 'invFrac.x*fraction.y', 'base+vec2u(0u,1u)'],
    ['3', 'fraction.x*fraction.y', 'base+vec2u(1u,1u)'],
  ] as const
)
  .map(
    ([idx, weight, coord]) => ` {
  let weight=${weight};
  if(weight>0.0){
   let pixel=vec2i(tile+min(${coord},maxLocal));
   let material=textureLoad(f0,pixel,0);
   if((u32(material.w)&3u)==1u){
    let frame=textureLoad(normal,pixel,0);
    if(cardGeoAligned(frame,hitNormal)){
     let sampleDepth=textureLoad(cardDepth,pixel,0);let delta=abs(depth-sampleDepth)*card.n.w;
     if(delta<=tolerance){
      tx${idx}=u32(pixel.y)*atlasWidth+u32(pixel.x);tw${idx}=weight;
      n+=decodeCardNormal(frame.xy)*weight;error+=delta*weight;
     }
    }
   }
  }
 }`,
  )
  .join('\n')}
 let support=tw0+tw1+tw2+tw3;if(support<=0.0||length(n)<1e-10){return;}
 let score=alignment-error/support/max(tolerance,1e-8)*0.1;
 if(score>*best||(score==*best&&i<(*out).state.z)){
  *best=score;
  *out=CardTexelLookup(vec4u(${CardLookupStatus.mapped}u,queryStatus,i,card.ids.x),vec4u(tx0,tx1,tx2,tx3),vec4f(tw0,tw1,tw2,tw3)/support);
 }
}
// Radiance-only card lookup: uses the self-validating trailing per-owner BVH
// when present, falling back to the physical owner linked list otherwise.
fn lookupCardTexels(position: vec3f, hitNormal: vec3f, instanceId: u32, projectionMargin: f32, queryStatus: u32, cardCount: u32, resolution: u32) -> CardTexelLookup {
 var out=CardTexelLookup(vec4u(${CardLookupStatus.unmapped}u,queryStatus,0xffffffffu,instanceId),vec4u(0xffffffffu),vec4f(0));
 var best=-1.0;
 let totalSlots=arrayLength(&cards);
 let count=min(cardCount,totalSlots);
 let atlasWidth=textureDimensions(f0).x;
 if((atlasWidth|textureDimensions(albedo).x|textureDimensions(emission).x)==0u){return out;}
 let tilesPerRow=atlasWidth/resolution;
 let maxLocal=vec2u(resolution-1u);
 let rank=firstOwnerCardRank(instanceId,count);
 if(rank==0xffffffffu){return out;}
 if(totalSlots>=5u&&((totalSlots-1u)&3u)==0u){
  let cap=(totalSlots-1u)>>2u;
  let trailer=cards[totalSlots-1u].ids;
  if(trailer.x==${CARD_BVH_MAGIC}u&&trailer.y==cap&&trailer.w==count){
   let ownerEntry=cards[cap+rank].ids;
   if(ownerEntry.x>=cap*2u&&ownerEntry.x<totalSlots-1u){
    var stack:array<u32,16>;
    var sp=1u;
    stack[0]=ownerEntry.x;
    let invRes=1.0/f32(resolution);
    while(sp>0u){
     sp-=1u;
     let node=cards[stack[sp]];
     let pad=projectionMargin+node.origin.w*invRes+node.u.w;
     if(any(position<node.origin.xyz-vec3f(pad))||any(position>node.u.xyz+vec3f(pad))){continue;}
     let maxAlign=max(hitNormal.x*node.v.x,hitNormal.x*node.n.x)
      +max(hitNormal.y*node.v.y,hitNormal.y*node.n.y)
      +max(hitNormal.z*node.v.z,hitNormal.z*node.n.z);
     if(maxAlign<0.5||maxAlign<best){continue;}
     if(node.ids.w!=0u){
      let c0=node.ids.y;
      if(c0<count){evalCardCandidate(c0,cards[c0],position,hitNormal,projectionMargin,queryStatus,resolution,atlasWidth,tilesPerRow,maxLocal,&best,&out);}
      let c1=u32(node.n.w);
      if(node.ids.w>=2u&&c1<count){evalCardCandidate(c1,cards[c1],position,hitNormal,projectionMargin,queryStatus,resolution,atlasWidth,tilesPerRow,maxLocal,&best,&out);}
     }else if(sp+2u<=16u){
      stack[sp]=u32(node.n.w);sp+=1u;
      stack[sp]=node.ids.y;sp+=1u;
     }
    }
    if(ownerEntry.y!=0u&&(out.state.x==${CardLookupStatus.unmapped}u||(out.state.x==${CardLookupStatus.mapped}u&&ownerEntry.y>out.state.z+1u))){out.state.x=${CardLookupStatus.stale}u;}
    return out;
   }
  }
 }
 var cursor=cards[rank].ids.z;var previous=0u;
 while(cursor!=0u){
  let i=cursor-1u;if(i>=count||cursor<=previous){break;}previous=cursor;
  let card=cards[i];cursor=card.ids.w;if(card.ids.x!=instanceId){break;}
  evalCardCandidate(i,card,position,hitNormal,projectionMargin,queryStatus,resolution,atlasWidth,tilesPerRow,maxLocal,&best,&out);
 }
 return out;
}
fn lookupCardPoint(position: vec3f, hitNormal: vec3f, instanceId: u32, projectionMargin: f32, queryStatus: u32, cardCount: u32, resolution: u32) -> Lookup {
 let tex=lookupCardTexels(position,hitNormal,instanceId,projectionMargin,queryStatus,cardCount,resolution);
 var out=Lookup(tex.state,vec4f(0),vec4f(0),vec4f(0),vec4f(0),tex.texels,tex.weights);
 if(tex.state.x!=${CardLookupStatus.mapped}u){return out;}
 let atlasWidth=textureDimensions(f0).x;
 var a=vec4f(0);var e=vec4f(0);var specular=vec3f(0);var n=vec3f(0);var z=0.0;var materialFlags=0u;var materialWeight=-1.0;
${(['x', 'y', 'z', 'w'] as const)
  .map(
    (c) => ` if(tex.weights.${c}>0.0&&tex.texels.${c}!=0xffffffffu){
  let pixel=vec2i(i32(tex.texels.${c}%atlasWidth),i32(tex.texels.${c}/atlasWidth));
  let w=tex.weights.${c};let material=textureLoad(f0,pixel,0);let frame=textureLoad(normal,pixel,0);
  if(w>materialWeight){materialFlags=u32(material.w);materialWeight=w;}
  a+=textureLoad(albedo,pixel,0)*w;e+=textureLoad(emission,pixel,0)*w;specular+=material.xyz*w;
  n+=decodeCardNormal(frame.xy)*w;z+=textureLoad(cardDepth,pixel,0)*w;
 }`,
  )
  .join('\n')}
 out.albedoRoughness=a;out.normalDepth=vec4f(normalize(n),z);out.emissionMetallic=e;out.f0=vec4f(specular,f32(materialFlags));
 return out;
}
`;
/** `lookupCardPoint` plus the `SdfHit` adapter `lookupSdfCard`. */
export const CARD_LOOKUP_WGSL = `${CARD_POINT_LOOKUP_WGSL}
fn lookupSdfCard(hit: SdfHit, cardCount: u32, resolution: u32) -> Lookup {
 if(hit.state.x!=${SdfQueryStatus.surfaceBand}u&&hit.state.x!=${SdfQueryStatus.visibilityHit}u){
  return Lookup(vec4u(${CardLookupStatus.notSurface}u,hit.state.x,0xffffffffu,hit.state.y),vec4f(0),vec4f(0),vec4f(0),vec4f(0),vec4u(0xffffffffu),vec4f(0));
 }
 return lookupCardPoint(hit.position.xyz,hit.normal.xyz,hit.state.y,hit.metrics.y,hit.state.x,cardCount,resolution);
}

`;
const WGSL = `
struct SdfHit { state: vec4u, metrics: vec4f, position: vec4f, normal: vec4f }
@group(0) @binding(0) var<storage,read> hits: array<SdfHit>;
@group(0) @binding(1) var<storage,read> cards: array<Card>;
@group(0) @binding(2) var<storage,read_write> output: array<Lookup>;
@group(0) @binding(3) var albedo: texture_2d<f32>;
@group(0) @binding(4) var normal: texture_2d<f32>;
@group(0) @binding(5) var emission: texture_2d<f32>;
@group(0) @binding(6) var f0: texture_2d<f32>;
@group(0) @binding(7) var cardDepth: texture_depth_2d;
@group(0) @binding(8) var<uniform> settings: vec4u;
${CARD_LOOKUP_WGSL}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) gid: vec3u){
 if(gid.x<arrayLength(&hits)){output[gid.x]=lookupSdfCard(hits[gid.x],settings.x,settings.y);}
}
`;
export interface SdfCardLookup {
  readonly buffer: Buffer;
  record(encoder: RhiCommandEncoder): Result<void, RayReferenceError>;
  dispose(): void;
}
export function packCardLookupProjections(
  cache: SurfaceCapture,
  sources: readonly { readonly instanceId: number; readonly key: string }[],
  expected: readonly (SurfaceCardSource | Pick<SurfaceCaptureSource, 'instance' | 'captureKey'>)[],
): { readonly bytes: Uint8Array; readonly count: number } {
  const count = cache.allocatedTiles;
  if (!Number.isSafeInteger(count) || count < 0)
    throw new Error('Card lookup requires an admitted physical atlas window');
  const projectionBytes = new Uint8Array(Math.max(1, count) * 80);
  const view = new DataView(projectionBytes.buffer);
  for (let offset = 64; offset < projectionBytes.byteLength; offset += 80)
    view.setUint32(offset, 0xffffffff, true);
  const expectedById = new Map<number, (typeof expected)[number]>();
  for (const source of expected)
    if (!expectedById.has(source.instance.instanceId))
      expectedById.set(source.instance.instanceId, source);
  const sourcesById = new Map<number, (typeof sources)[number]>();
  for (const source of sources)
    if (!sourcesById.has(source.instanceId)) sourcesById.set(source.instanceId, source);
  for (const entry of cache.entries) {
    if (
      !Number.isSafeInteger(entry.firstTile) ||
      entry.firstTile < 0 ||
      entry.firstTile + entry.projections.length > count
    )
      throw new Error('Card lookup projection lies outside its physical atlas window');
    const source = expectedById.get(entry.instanceId);
    const current = sourcesById.get(entry.instanceId);
    const valid =
      source !== undefined &&
      current?.key === entry.geometryKey &&
      ('captureKey' in source ? source.captureKey : surfaceCardKey(source)) === entry.captureKey;
    for (const [index, projection] of entry.projections.entries())
      writeCardLookupProjection(
        projectionBytes,
        entry.firstTile + index,
        projection,
        entry.instanceId,
        valid ? 1 : 0,
      );
  }
  rebuildCardOwnerIndex(projectionBytes, count);
  return { bytes: projectionBytes, count };
}

/** The expected sources are a frozen frame/batch input; stale captures stay explicit data. */
export async function createSdfCardLookup(
  device: RhiDevice,
  compile: (
    device: RhiDevice,
    desc: { code: string; label?: string },
  ) => Promise<Result<ShaderModule, RhiError>>,
  query: SdfQuery,
  cache: SurfaceCapture,
  expected: readonly SurfaceCardSource[],
): Promise<Result<SdfCardLookup, RayReferenceError | RhiError>> {
  if (cache.kind !== 'cards')
    return rayReferenceFailure('card lookup requires an offline card layout');
  const { bytes: projectionBytes, count } = packCardLookupProjections(
    cache,
    query.sources,
    expected,
  );
  const allocation = createRayBuffers(
    device,
    'cards',
    {
      'lookup-projections': projectionBytes,
      lookup: query.rayCount * CARD_LOOKUP_STRIDE,
      'lookup-settings': new Uint8Array(new Uint32Array([count, cache.resolution, 0, 0]).buffer),
    },
    'lookup-settings',
  );
  if (!allocation.ok) return allocation;
  const owner = allocation.value;
  const {
    'lookup-projections': projections,
    lookup: output,
    'lookup-settings': settings,
  } = owner.buffers;
  const views = [];
  for (const name of CARD_TEXTURES) {
    const v = device.createTextureView(cache.textures[name], {});
    if (!v.ok) return owner.fail(v);
    views.push(v.value);
  }
  const layout = device.createBindGroupLayout({
    entries: [0, 1, 2, 3, 4, 5, 6, 7, 8].map((binding) => ({
      binding,
      visibility: 4,
      ...(binding === 7
        ? { texture: { sampleType: 'depth' as const } }
        : binding >= 3 && binding <= 6
          ? { texture: { sampleType: 'unfilterable-float' as const } }
          : {
              buffer: {
                type:
                  binding === 8
                    ? ('uniform' as const)
                    : binding === 2
                      ? ('storage' as const)
                      : ('read-only-storage' as const),
              },
            }),
    })),
  });
  if (!layout.ok) return owner.fail(layout);
  const group = device.createBindGroup({
    layout: layout.value,
    entries: [
      ...[query.buffers.hits, projections, output].map((buffer, binding) => ({
        binding,
        resource: { kind: 'buffer' as const, value: { buffer } },
      })),
      ...views.map((value, i) => ({
        binding: 3 + i,
        resource: { kind: 'textureView' as const, value },
      })),
      { binding: 8, resource: { kind: 'buffer', value: { buffer: settings } } },
    ],
  });
  if (!group.ok) return owner.fail(group);
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout.value] });
  if (!pipelineLayout.ok) return owner.fail(pipelineLayout);
  const shader = await compile(device, { code: WGSL, label: 'cards.lookup' });
  if (!shader.ok) return owner.fail(shader);
  const pipeline = device.createComputePipeline({
    layout: pipelineLayout.value,
    compute: { module: shader.value, entryPoint: 'main' },
  });
  if (!pipeline.ok) return owner.fail(pipeline);
  return ok({
    buffer: output,
    record(encoder) {
      if (owner.disposed) return rayReferenceFailure('card lookup is disposed');
      const p = encoder.beginComputePass({ label: 'cards.lookup' });
      p.setPipeline(pipeline.value);
      p.setBindGroup(0, group.value);
      p.dispatchWorkgroups(Math.ceil(query.rayCount / 64));
      p.end();
      return ok(undefined);
    },
    dispose: owner.dispose,
  });
}
