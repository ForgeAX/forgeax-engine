import type {
  BindGroup,
  BindGroupEntry,
  BindGroupLayout,
  BindGroupLayoutEntry,
  Buffer,
  RhiComputePassEncoder,
  RhiDevice,
  RhiError,
  ShaderModule,
  TextureView,
  Tlas,
} from '@forgeax/engine-rhi';
import { ok, type Result } from '@forgeax/engine-types';
import { CARD_POINT_LOOKUP_WGSL, CardLookupStatus } from './card-lookup';
import { cardRadiosityKernelSources } from './card-radiosity-kernels';
import { CARD_RECEIVER_WGSL } from './card-receiver';
import { GlobalSdfQueryStatus } from './global-sdf-query';
import {
  IRRADIANCE_FIELD_MIP_TEXELS,
  IRRADIANCE_FIELD_OCT,
  IRRADIANCE_FIELD_PROBE_STRIDE,
  IRRADIANCE_FIELD_TEXELS,
  type IrradianceFieldPlan,
} from './irradiance-field-plan';
import { prepareRayKernel } from './prepare-pipeline';
import { type RayReferenceError, rayReferenceFailure } from './scene';
import {
  packWorldFrameSource,
  WORLD_CARD_RADIANCE_WGSL,
  WORLD_TRAVERSAL_ROSTER,
  WorldCardSampleStatus,
  type WorldFrameSource,
  type WorldTraversal,
  type WorldTraversalInput,
  worldTraversalWgsl,
} from './world-traversal';

/** Probe ray record: radiance + clamped hit distance, direction + status. */
export const IRRADIANCE_FIELD_RAY_BYTES = 32;
/** Placed position, probe index and metadata-derived update count; WGSL stride. */
export const IRRADIANCE_FIELD_ORIGIN_BYTES = 32;
/** Card surface record: position + light mask, shading normal + validity,
 * fully-rough transport reflectance + authored roughness, emission + metallic. */
export const IRRADIANCE_FIELD_SURFACE_BYTES = 64;
export const IRRADIANCE_FIELD_FRAME_BYTES = 128;
export const IRRADIANCE_FIELD_UNIFORM_BYTES = 256;
/** `IrradianceField.levels.z`: pending native instances, copied from the TLAS roster. */
export const IRRADIANCE_FIELD_PENDING_OFFSET = 56;
/** levels.w: scene bounds and the independently traced radiance domain. */
export const IRRADIANCE_FIELD_OUTSIDE_EMPTY = 1;
export const IRRADIANCE_FIELD_FAR_RADIANCE = 2;
export const IRRADIANCE_FIELD_LIGHTS_BYTES = 32 * 64;
/** `unlit` retains known hit depth when Card radiance is unavailable, including
 * unmapped, stale or unlit Cards and invalid candidates. It shapes depth moments
 * but leaves radiance history untouched. */
export const IrradianceFieldRayStatus = {
  miss: 0,
  hit: 1,
  backface: 2,
  skip: 3,
  unlit: 4,
} as const;
/** Probe classification (`meta.y`); only `active` probes contribute to a receiver.
 * `inside`: more than a quarter of the traced rays hit backfaces after relocation.
 * `relocated`: the offset moved this update, so the history restarts next update. */
export const IrradianceFieldProbeState = {
  untraced: 0,
  active: 1,
  inside: 2,
  relocated: 3,
} as const;
/** Relocation bounds in probe cells: an inside probe steps `clearance` past the
 * surface it escapes through, offsets stay within `limit` per axis of the lattice point, and a
 * move longer than `restart` discards the history traced at the old position. */
export const IRRADIANCE_FIELD_RELOCATION = { clearance: 0.25, limit: 0.45, restart: 0.1 } as const;

/** Per-frame schedule. The probe list (see `probe-clipmap.ts`) names this
 * frame's `probeBudget` probes; it advances only after a physical submit. */
export interface IrradianceFieldFrame {
  readonly probeBudget: number;
  readonly raysPerProbe: number;
  readonly frameIndex: number;
  readonly tileOffset: number;
  readonly tileBudget: number;
  readonly tileCount: number;
  readonly lightCount: number;
  readonly atlasWidth: number;
  readonly cardResolution: number;
  readonly radiosity: boolean;
  readonly environment: readonly [number, number, number];
  readonly hysteresis: number;
  readonly maxDistance: number;
  readonly surfaceBias: number;
  readonly depthClamp: number;
  readonly cardMargin: number;
  readonly gather: readonly [number, number, number, number];
  /** Global SDF query settings: u32 max steps and f32 min step factor bytes. */
  readonly query: Uint8Array;
  /** Lite reflections trace limit and fade (query.zw); zero when reflections are off. */
  readonly reflections: readonly [number, number];
  readonly worldSource: WorldFrameSource;
}

export function packIrradianceFieldFrame(frame: IrradianceFieldFrame): Uint8Array {
  const bytes = new Uint8Array(IRRADIANCE_FIELD_FRAME_BYTES);
  const u = new Uint32Array(bytes.buffer);
  const f = new Float32Array(bytes.buffer);
  u.set([0, frame.probeBudget, frame.raysPerProbe, frame.frameIndex >>> 0], 0);
  u.set([frame.tileOffset, frame.tileBudget, frame.tileCount, frame.lightCount], 4);
  u.set([frame.atlasWidth, frame.cardResolution, frame.tileCount, frame.radiosity ? 1 : 0], 8);
  f.set([...frame.environment, frame.hysteresis], 12);
  f.set([frame.maxDistance, frame.surfaceBias, frame.depthClamp, frame.cardMargin], 16);
  u.set(frame.gather, 20);
  bytes.set(frame.query.subarray(0, 8), 96);
  f.set(frame.reflections, 26);
  u.set(packWorldFrameSource(frame.worldSource).unwrap(), 28);
  return bytes;
}

/** Cross-level blend band, in cells of the finer clipmap level. */
export const IRRADIANCE_FIELD_BLEND_CELLS = 2;

/** One clipmap level's uniform row: window min cell and traced box `[min, max)`. */
export interface IrradianceFieldLevelWindow {
  readonly window: readonly [number, number, number];
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}

/** The `forgeax_ray::irradiance_field_sample` uniform: lattice, biases and the
 * per-level clipmap windows (rewritten whenever a window scrolls or a slab lands). */
export function packIrradianceFieldUniform(
  plan: Pick<IrradianceFieldPlan, 'origin' | 'spacing' | 'dimensions' | 'probeCount' | 'levels'>,
  levels: readonly IrradianceFieldLevelWindow[],
  hasFarRadiance = false,
): Uint8Array {
  const bytes = new Uint8Array(IRRADIANCE_FIELD_UNIFORM_BYTES);
  const u = new Uint32Array(bytes.buffer);
  const i = new Int32Array(bytes.buffer);
  const f = new Float32Array(bytes.buffer);
  const [dx, dy, dz] = plan.dimensions;
  f.set([...plan.origin, plan.spacing], 0);
  u.set([dx, dy, dz, plan.probeCount], 4);
  const band = plan.levels > 1 ? IRRADIANCE_FIELD_BLEND_CELLS : 0;
  f.set([0.25 * plan.spacing, 0.1 * plan.spacing, irradianceFieldDepthClamp(plan), band], 8);
  u.set([plan.levels, dx * dy * dz, 0, 0], 12);
  levels.forEach((level, l) => {
    i.set(level.window, 16 + 4 * l);
    i.set(level.min, 32 + 4 * l);
    i.set(level.max, 48 + 4 * l);
  });
  // The fourth word of the first clipmap window stores level-zero ProbeTMin.
  // Both domains bind the same distance; only the far producer applies it.
  if (hasFarRadiance) f[19] = Math.sqrt(3) * plan.spacing;
  return bytes;
}

/** Enclose every biased-cell corner plus its per-axis relocation. Otherwise
 * clamped open-space moments falsely occlude a valid relocated probe. */
export function irradianceFieldDepthClamp(plan: Pick<IrradianceFieldPlan, 'spacing'>): number {
  return Math.ceil(Math.sqrt(3) * (1 + IRRADIANCE_FIELD_RELOCATION.limit)) * plan.spacing;
}

const SHARED_WGSL = `
struct Ray { origin: vec3f, tMin: f32, direction: vec3f, tMax: f32, mask: vec4u }
struct Frame { schedule: vec4u, cards: vec4u, atlas: vec4u, environment: vec4f, trace: vec4f, gather: vec4u, query: vec4u, expectedSource:vec4u }
struct Field { originSpacing: vec4f, dimensionsCount: vec4u, bias: vec4f, levels: vec4u, window: array<vec4i,4>, validMin: array<vec4i,4>, validMax: array<vec4i,4> }
struct CardSurface { position: vec3f, mask: u32, normal: vec3f, valid: u32, albedo: vec4f, emission: vec4f }
struct ProbeRay { radianceDistance: vec4f, directionStatus: vec4f }
struct ProbeOrigin { position: vec3f, probe: u32, updates: u32 }
fn linearId(gid: vec3u, groups: vec3u) -> u32 { return gid.x + gid.y * groups.x * 64u; }
fn probeScale(probe: u32) -> f32 { return f32(1u<<(probe/probeField.levels.y)); }
// Toroidal decode: storage slot p of level l holds the window cell congruent to p.
fn probePosition(probe: u32) -> vec3f {
 let level=probe/probeField.levels.y;let local=probe%probeField.levels.y;
 let d=probeField.dimensionsCount.xyz;let di=vec3i(d);
 let p=vec3i(vec3u(local%d.x,(local/d.x)%d.y,local/(d.x*d.y)));
 let w=probeField.window[level].xyz;
 let c=w+(((p-w)%di)+di)%di;
 return probeField.originSpacing.xyz+vec3f(c)*(probeField.originSpacing.w*probeScale(probe));
}
const PROBE_FRESH=0x80000000u;const PROBE_FAST=0x40000000u;const PROBE_INDEX=0x3fffffffu;
// meta.zw: relocation offset in probe spacings from the lattice point, f16 xyz.
fn probeOffset(state: vec4u, spacing: f32) -> vec3f { return vec3f(unpack2x16float(state.z),unpack2x16float(state.w).x)*spacing; }
fn farRadianceProbeField() -> bool { return (probeField.levels.w&${IRRADIANCE_FIELD_FAR_RADIANCE}u)!=0u; }
// Screen Probe Gather's radiance cache traces from the lattice. A displaced
// slot saved by an older producer has history from a different origin.
fn restartProbePlacement(entry: u32, state: vec4u) -> bool {
 return (entry&PROBE_FRESH)!=0u || (farRadianceProbeField() && any(probeOffset(state,1.0)!=vec3f(0)));
}
`;

const WORLD_TRACE_SHARED_WGSL = SHARED_WGSL.replace(
  'struct Ray { origin: vec3f, tMin: f32, direction: vec3f, tMax: f32, mask: vec4u }',
  '',
);

/** Card texel -> world surface and analytic light visibility through the world
 * traversal: shadow rays find any surface before the light (Ray Query reports a
 * backface start as a hit, the Global SDF as `negativeStart`). */
const irradianceFieldCardSurfaceWgsl = (
  traversal: WorldTraversal,
) => `${worldTraversalWgsl(traversal, false, traversal === 'global-sdf')}
struct Light { positionKind: vec4f, radiance: vec4f, directionRange: vec4f, cone: vec4f }
@group(0) @binding(5) var<storage,read> cards: array<Card>;
@group(0) @binding(6) var<uniform> lights: array<Light,32>;
@group(0) @binding(7) var<uniform> frame: Frame;
@group(0) @binding(8) var<uniform> settings: vec4u;
@group(0) @binding(9) var<storage,read_write> surfaces: array<CardSurface>;
@group(0) @binding(10) var albedo: texture_2d<f32>;
@group(0) @binding(11) var normal: texture_2d<f32>;
@group(0) @binding(12) var emission: texture_2d<f32>;
@group(0) @binding(13) var f0: texture_2d<f32>;
@group(0) @binding(14) var cardDepth: texture_depth_2d;
${traversal === 'global-sdf' ? '@group(0) @binding(15) var<storage,read> cardReceivers:array<vec4u>;\n@group(0) @binding(16) var cardPrimitiveIndex:texture_2d<u32>;' : ''}
${WORLD_TRACE_SHARED_WGSL.replace(/fn probeScale[\s\S]*$/, '')}
fn worldSceneExpected()->vec4u{return frame.expectedSource;}
${CARD_POINT_LOOKUP_WGSL}
${traversal === 'global-sdf' ? CARD_RECEIVER_WGSL : ''}
@compute @workgroup_size(64) fn cardSurface(@builtin(global_invocation_id) gid: vec3u, @builtin(num_workgroups) groups: vec3u) {
 let res=frame.atlas.y;let i=linearId(gid,groups);
 if(i>=frame.cards.y*res*res){return;}
 let tile=(frame.cards.x+i/(res*res))%frame.cards.z;let localTexel=i%(res*res);
 let tilesPerRow=frame.atlas.x/res;
 let pixel=vec2u((tile%tilesPerRow)*res+localTexel%res,(tile/tilesPerRow)*res+localTexel/res);
 let texel=pixel.y*frame.atlas.x+pixel.x;
 var out=CardSurface(vec3f(0),0u,vec3f(0),0u,vec4f(0),vec4f(0));
 let card=cards[tile];let material=textureLoad(f0,vec2i(pixel),0);
 if(tile>=settings.x||card.ids.y==0u||(u32(material.w)&3u)!=1u){surfaces[texel]=out;return;}
 let uv=(vec2f(f32(localTexel%res),f32(localTexel/res))+vec2f(0.5))/f32(res);
 let depth=textureLoad(cardDepth,vec2i(pixel),0);
 let position=card.origin.xyz+card.u.xyz*(uv.x*card.u.w)+card.v.xyz*(uv.y*card.v.w)-card.n.xyz*(depth*card.n.w);
 let frameNormal=textureLoad(normal,vec2i(pixel),0);
 let shading=decodeCardNormal(frameNormal.xy);let geometric=decodeCardNormal(frameNormal.zw);
 ${traversal === 'ray-query' ? 'let origin=worldSurfaceOrigin(position,geometric,frame.trace.y);let bias=length(origin-position);' : ''}var mask=0u;var complete=true;${
   traversal === 'global-sdf'
     ? '\n let receiver=cardReceiver(tile,pixel,vec2u(localTexel%res,localTexel/res),res);'
     : ''
 }
 for(var l=0u;l<frame.cards.w;l++){
  let light=lights[l];let kind=u32(light.positionKind.w);
  // A zero-energy light has a known zero contribution, regardless of whether
  // a visibility query could finish. It cannot invalidate known emission.
  if(kind==0u||all(light.radiance.xyz==vec3f(0))){continue;}
  var incoming=normalize(-light.directionRange.xyz);${traversal === 'ray-query' ? 'var tMax=frame.trace.x;' : ''}
  if(kind>=2u){let delta=light.positionKind.xyz-position;let d=length(delta);if(light.directionRange.w>0.0&&d*d*light.directionRange.w>=1.0){continue;}incoming=delta/max(d,1e-8);${traversal === 'ray-query' ? 'tMax=d-bias;' : ''}if(kind==3u&&dot(-incoming,normalize(light.directionRange.xyz))<light.cone.y){continue;}}
  if(dot(geometric,incoming)<=0.0||dot(shading,incoming)<=0.0){continue;}
  ${
    traversal === 'global-sdf'
      ? `let segment=cardLightSegment(receiver,light,incoming,frame.trace.x);
  if(segment.state==0u){complete=false;continue;}
  if(segment.state==1u){mask|=1u<<l;continue;}
  let contact=cardReceiverContact(receiver,segment.world);
  if(contact.valid!=1u&&contact.valid!=2u){complete=false;continue;}
  let ray=Ray(bitcast<vec3f>(segment.world.originLo),0.0,bitcast<vec3f>(segment.world.directionLo),bitcast<f32>(segment.world.tRange.y),vec4u(1u,0u,0u,0u));
  let hit=traceWorld(ray,frame.query.x,bitcast<f32>(frame.query.y),segment.world.originHi,segment.world.directionHi,contact);`
      : `if(tMax<=0.0){mask|=1u<<l;continue;}
  let hit=traceWorldVisibility(Ray(origin,0.0,incoming,tMax,vec4u(1u,0u,0u,0u)),frame.query.x,bitcast<f32>(frame.query.y));`
  }
  if(hit.state.x==${GlobalSdfQueryStatus.miss}u){mask|=1u<<l;}
  else if(hit.state.x!=${GlobalSdfQueryStatus.hit}u&&hit.state.x!=${GlobalSdfQueryStatus.negativeStart}u){complete=false;}
 }
 let authoredAlbedo=textureLoad(albedo,vec2i(pixel),0);let authoredEmission=textureLoad(emission,vec2i(pixel),0);
 // Fully-rough cache transport; the authored capture planes remain unchanged.
 // material.xyz already contains metallic-mixed F0 from evaluateRayMaterial.
 let rho=authoredAlbedo.xyz*(1.0-authoredEmission.w)+0.45*material.xyz;
 out=CardSurface(position,mask,shading,select(0u,1u,complete),vec4f(rho,authoredAlbedo.w),authoredEmission);
 surfaces[texel]=out;
}
`;

/** World traversal (slots 0..4) + Card lookup bindings shared by every
 * world-trace kernel; bindings 7 and 8 are the kernel's own ray records. */
const worldTraceWgsl = (
  traversal: WorldTraversal,
  records: string,
  shared: string,
) => `${worldTraversalWgsl(traversal)}
@group(0) @binding(5) var<storage,read> cards: array<Card>;
@group(0) @binding(6) var<storage,read> cardLit: array<vec4f>;
${records}
@group(0) @binding(9) var<uniform> frame: Frame;
@group(0) @binding(10) var<uniform> settings: vec4u;
@group(0) @binding(11) var albedo: texture_2d<f32>;
@group(0) @binding(12) var normal: texture_2d<f32>;
@group(0) @binding(13) var emission: texture_2d<f32>;
@group(0) @binding(14) var f0: texture_2d<f32>;
@group(0) @binding(15) var cardDepth: texture_depth_2d;
${shared}
fn worldSceneExpected()->vec4u{return frame.expectedSource;}
${WORLD_CARD_RADIANCE_WGSL}
`;

/** Displacement that carries an origin inside geometry to its surface. Only the
 * Global SDF knows it (distance x gradient); a Ray Query backface start is an
 * ordinary backface hit with a real distance and direction instead.
 * `probeSurface` is the near-surface frame (normal, lift to one SDF voxel) of an
 * open-space origin closer than one voxel; Ray Query has no such blind band. */
const PROBE_ESCAPE_WGSL: Record<WorldTraversal, string> = {
  'global-sdf': `fn sampleGlobalGradient(p: vec3f, h: f32) -> vec4f {
 var gradient=vec3f(0);
 for(var a=0u;a<3u;a++){
  var offset=vec3f(0);offset[a]=h;
  let positive=sampleGlobal(p+offset);let negative=sampleGlobal(p-offset);
  if(positive.status!=1u||negative.status!=1u){return vec4f(0);}
  gradient[a]=positive.distance-negative.distance;
 }
 let g=length(gradient);
 return select(vec4f(0),vec4f(gradient/g,1.0),g>1e-12);
}
fn probeEscape(p: vec3f) -> vec3f {
 let center=sampleGlobal(p);
 if(center.status!=1u){return vec3f(0);}
 let g=sampleGlobalGradient(p,grid.originSpacing.w*0.5);
 return select(vec3f(0),g.xyz*max(-center.distance,0.0),g.w>0.0);
}
fn probeVoxel() -> f32 { return grid.originSpacing.w; }
fn probeSurface(p: vec3f) -> vec4f {
 let s=grid.originSpacing.w;let center=sampleGlobal(p);
 if(center.status!=1u||center.distance<0.0||center.distance>=s){return vec4f(0);}
 let g=sampleGlobalGradient(p,0.5*s);
 return select(vec4f(0),vec4f(g.xyz,s-center.distance),g.w>0.0);
}`,
  'ray-query':
    'fn probeEscape(p: vec3f) -> vec3f { return vec3f(0); }\nfn probeSurface(p: vec3f) -> vec4f { return vec4f(0); }\nfn probeVoxel() -> f32 { return 0.0; }',
};

/** `placeProbes` expands the CPU probe list into trace origins (relocated
 * position bits + list entry), so the trace stage stays within the default
 * eight storage buffers per stage. A fresh slot's stored offset belongs to the
 * clipmap cell it held before, so it traces from the lattice point. Far
 * radiance probes also discard any retained displacement from an older producer. */
const IRRADIANCE_FIELD_PLACE_WGSL = `
@group(0) @binding(0) var<storage,read> probeList: array<u32>;
@group(0) @binding(1) var<storage,read> probeMeta: array<vec4u>;
@group(0) @binding(2) var<uniform> probeField: Field;
@group(0) @binding(3) var<uniform> frame: Frame;
@group(0) @binding(4) var<storage,read_write> probeOrigins: array<ProbeOrigin>;
${SHARED_WGSL}
@compute @workgroup_size(64) fn placeProbes(@builtin(global_invocation_id) gid: vec3u, @builtin(num_workgroups) groups: vec3u) {
 let i=linearId(gid,groups);
 if(i>=frame.schedule.y){return;}
 let entry=probeList[i];let probe=entry&PROBE_INDEX;
 let spacing=probeField.originSpacing.w*probeScale(probe);
 let state=probeMeta[probe];
 let restart=restartProbePlacement(entry,state);
 let origin=probePosition(probe)+select(probeOffset(state,spacing),vec3f(0),restart);
 let updates=select(state.x,0u,restart);
 probeOrigins[i]=ProbeOrigin(origin,probe,updates);
}
`;

/** Probe ray emission from the relocated probe position, world trace and Card
 * radiance lookup. A backface record keeps zero radiance in the splat; its xyz
 * carries the Global SDF escape displacement of a negative start instead. */
const irradianceFieldTraceWgsl = (traversal: WorldTraversal) => `${worldTraceWgsl(
  traversal,
  `@group(0) @binding(7) var<storage,read_write> probeRays: array<ProbeRay>;
@group(0) @binding(8) var<uniform> probeField: Field;
@group(0) @binding(16) var<storage,read> probeOrigins: array<ProbeOrigin>;`,
  WORLD_TRACE_SHARED_WGSL,
)}
${PROBE_ESCAPE_WGSL[traversal]}
fn hash(x: u32) -> u32 { var v=x*747796405u+2891336453u; v=((v>>((v>>28u)+4u))^v)*277803737u; return (v>>22u)^v; }
// Digital shifts decorrelate the height and azimuth phases across probe updates.
fn rayCellSample(updates: u32, seed: u32) -> vec2f {
 var second=updates;
 second ^= (second >> 1u) & 0x55555555u;
 second ^= (second >> 2u) & 0x33333333u;
 second ^= (second >> 4u) & 0x0f0f0f0fu;
 second ^= (second >> 8u) & 0x00ff00ffu;
 second ^= (second >> 16u) & 0x0000ffffu;
 let bits=vec2u(reverseBits(updates)^seed,reverseBits(second)^hash(seed^0x9e3779b9u));
 return vec2f(bits>>vec2u(8u))*(1.0/16777216.0);
}
fn rotation(probe: u32) -> mat3x3f {
 let sample=vec3f(f32(hash(probe)>>8u),f32(hash(probe^0x9e3779b9u)>>8u),f32(hash(probe^0x85ebca6bu)>>8u))/16777216.0;
 let a=sample.x*6.28318530718;let b=sample.y*6.28318530718;let c=sample.z;
 let r=mat3x3f(vec3f(cos(a),sin(a),0),vec3f(-sin(a),cos(a),0),vec3f(0,0,1));
 let v=vec3f(cos(b)*sqrt(c),sin(b)*sqrt(c),sqrt(1.0-c));
 let h=mat3x3f(vec3f(1,0,0)-2.0*v*v.x,vec3f(0,1,0)-2.0*v*v.y,vec3f(0,0,1)-2.0*v*v.z);
 return (h*r)*-1.0;
}
fn probeDirection(probe: u32, updates: u32, ray: u32, rays: u32) -> vec3f {
 // A spherical Fibonacci lattice spans the entire sphere at every ray budget.
 // Each ray owns an equal-area height interval. The irrational turn avoids
 // aligned meridians and the probe rotation decorrelates adjacent origins.
 // Adjacent SIMD lanes visit nearby longitudes within each height band.
 // Consecutive Fibonacci numbers are coprime, so the permutation covers
 // exactly the same samples. A partial final band retains its natural order.
 let width=select(8u,55u,rays>=128u);let stride=select(5u,34u,rays>=128u);
 let base=ray-ray%width;
 let index=select(ray,base+((ray-base)*stride)%width,base+width<=rays);
 // At one ray per directional texel or less, neighboring probes must
 // decorrelate their sparse updates. Denser lattices retain the ordered Sobol
 // sequence so short temporal windows balance the angular integral.
 let temporalStride=select(1u,hash(probe^0x9e3779b9u)|1u,rays<=${IRRADIANCE_FIELD_TEXELS}u);
 let phase=rayCellSample(updates*temporalStride,hash(probe));
 let z=1.0-2.0*(f32(index)+phase.x)/f32(rays);
 let phi=6.28318530718*fract(f32(index)*0.61803398875+phase.y);
 let radius=sqrt(max(0.0,1.0-z*z));
 return normalize(rotation(probe)*vec3f(radius*cos(phi),radius*sin(phi),z));
}
fn farProbeDirection(ray: u32, rays: u32) -> vec3f {
 // Keep the far domain's angular strata attached to its octahedral cache.
 // Equal-area UV rows admit every configured ray, including non-square counts.
 let rows=max(1u,u32(sqrt(f32(rays))));let count=rays/rows;let extra=rays%rows;
 var first=0u;var columns=count;
 for(var row=0u;row<rows;row++){
  columns=count+u32(row<extra);if(ray<first+columns){break;}first+=columns;
 }
 // Radiance cache traces texel centers so an unchanged source repeats its sample.
 let uv=vec2f((f32(ray-first)+0.5)/f32(columns),
  (f32(first)+0.5*f32(columns))/f32(rays));
 let p=uv*2.0-vec2f(1.0);
 let z=1.0-abs(p.x)-abs(p.y);
 let folded=(vec2f(1.0)-abs(p.yx))*select(vec2f(-1.0),vec2f(1.0),p>=vec2f(0.0));
 return normalize(vec3f(select(p,folded,z<0.0),z));
}
fn traceProbeDirection(probe: u32, updates: u32, ray: u32, rays: u32, far: bool) -> vec3f {
 if(far){return farProbeDirection(ray,rays);}
 return probeDirection(probe,updates,ray,rays);
}
${traversal === 'global-sdf' ? 'var<workgroup> nearSurfaces: array<vec4f,64>;\n' : ''}@compute @workgroup_size(64) fn traceProbes(@builtin(global_invocation_id) gid: vec3u, @builtin(num_workgroups) groups: vec3u${traversal === 'global-sdf' ? ', @builtin(local_invocation_index) lane: u32' : ''}) {
 let rays=frame.schedule.z;let i=linearId(gid,groups);${
   traversal === 'global-sdf'
     ? `
 // Only the origin determines its near-surface frame. Each run of rays for
 // one probe in this workgroup shares that sample, including partial groups.
 let rayIndex=i%max(rays,1u);let first=lane-min(lane,rayIndex);
 if(i<frame.schedule.y*rays && first==lane && !farRadianceProbeField()){
  nearSurfaces[lane]=probeSurface(probeOrigins[i/rays].position);
 }
 workgroupBarrier();`
     : ''
 }
 if(i>=frame.schedule.y*rays){return;}
 let placed=probeOrigins[i/rays];let probe=placed.probe;
 // Stable probe identity decorrelates neighbours without tying samples to view cadence.
 let far=farRadianceProbeField();
 // A far trace interval denotes the Screen Probe cache. Its companion
 // near cache repeats its directional samples when lighting is unchanged.
 let traceUpdate=select(placed.updates,0u,bitcast<f32>(probeField.window[0].w)>0.0);
 let direction=traceProbeDirection(probe,traceUpdate,i%rays,rays,far);
 let origin=placed.position;
 let clampDistance=frame.trace.z*probeScale(probe);
 let tMin=select(0.0,bitcast<f32>(probeField.window[0].w)*probeScale(probe),far);
 if(far&&tMin>=frame.trace.x){
  probeRays[i]=ProbeRay(vec4f(0,0,0,clampDistance),vec4f(direction,${IrradianceFieldRayStatus.skip}.0));
  return;
 }
 var tracedRay=Ray(origin,tMin,direction,frame.trace.x,vec4u(1u,0u,0u,0u));
 var hit: Hit;
 var liftAlong=0.0;
 var retraced=false;
 // A single call site keeps software GPU compilers from duplicating the SDF marcher.
 loop {
  hit=traceWorld(tracedRay,frame.query.x,bitcast<f32>(frame.query.y));
  if(far||retraced){break;}
  // A start closer than one SDF voxel can step through a sub-voxel wall.
  // When the first trace runs past it, retry from one voxel off the surface.
  let surface=${traversal === 'global-sdf' ? 'nearSurfaces[first]' : 'probeSurface(origin)'};let cosine=dot(surface.xyz,direction);
  let voxel=probeVoxel();let expected=(voxel-surface.w)/max(-cosine,1e-4)+voxel;
  let needsRetrace=cosine<0.0&&surface.w>0.0&&(hit.state.x!=${GlobalSdfQueryStatus.hit}u||hit.metrics.x>expected);
  if(!needsRetrace){break;}
  liftAlong=surface.w*cosine;
  tracedRay.origin=origin+surface.xyz*surface.w;
  retraced=true;
 }
 var out=ProbeRay(vec4f(0,0,0,clampDistance),vec4f(direction,${IrradianceFieldRayStatus.skip}.0));
 let status=hit.state.x;
 if(status==${GlobalSdfQueryStatus.miss}u){
  out.radianceDistance=vec4f(frame.environment.xyz,clampDistance);out.directionStatus.w=${IrradianceFieldRayStatus.miss}.0;
 } else if(status==${GlobalSdfQueryStatus.negativeStart}u){
  out.radianceDistance=vec4f(probeEscape(origin),0.0);out.directionStatus.w=${IrradianceFieldRayStatus.backface}.0;
 } else if(status==${GlobalSdfQueryStatus.hit}u&&worldHitBackface(hit,tracedRay)){
  out.radianceDistance=vec4f(0,0,0,clamp(hit.metrics.x+liftAlong,0.0,clampDistance));out.directionStatus.w=${IrradianceFieldRayStatus.backface}.0;
 } else if(status==${GlobalSdfQueryStatus.hit}u){
   let card=worldCardRadiance(hit,frame.trace.w,${traversal === 'ray-query' ? '!far' : 'true'},tracedRay);
   out.radianceDistance=vec4f(max(card.xyz,vec3f(0)),clamp(hit.metrics.x+liftAlong,0.0,clampDistance));
   out.directionStatus.w=select(${IrradianceFieldRayStatus.unlit}.0,${IrradianceFieldRayStatus.hit}.0,card.w==${WorldCardSampleStatus.mapped}.0);
   if(card.w==${WorldCardSampleStatus.backface}.0){out.directionStatus.w=${IrradianceFieldRayStatus.backface}.0;}
 }
 probeRays[i]=out;
}
`;

/** Per pixel reflection ray: biased origin + trace weight, direction + interval,
 * radiance-cache fallback + traced hit distance (-2 = needs miss fallback). */
export const IRRADIANCE_FIELD_REFLECTION_RAY_BYTES = 48;
/** Denoiser history per pixel: radiance + frames, normal + roughness, position + valid. */
export const IRRADIANCE_FIELD_REFLECTION_HISTORY_BYTES = 48;
/** Indirect dispatch args + atomic counters (UE FInitReflectionIndirectArgsCS): 16 x u32. */
export const IRRADIANCE_FIELD_REFLECTION_ARGS_BYTES = 64;
/** Compacted tile + ray index list byte size: 4-word header + active/inactive tiles + count + rays. */
export function irradianceFieldReflectionListBytes(width: number, height: number): number {
  const tileCap = Math.ceil(width / 8) * Math.ceil(height / 8);
  return (4 + 2 * tileCap + 1 + width * height) * 4;
}
/** Coarse rough-specular buffer dimensions (quarter-res on HD+, half-res on tiny extents). */
export function irradianceFieldReflectionRoughSize(width: number, height: number) {
  const step = width >= 256 && height >= 256 ? 4 : 2;
  return { width: Math.ceil(width / step), height: Math.ceil(height / step) };
}

/** Lite reflections for the field lanes: rays with a positive trace weight march
 * the world traversal and read lit Card radiance. Misses and region exits read the
 * environment exactly as probe rays do; backfaces, negative starts, exhausted
 * step budgets and unmapped hits write `fallback.w = -2.0` so the miss-only
 * `resolveReflectionFallbacks` pass evaluates the radiance cache strictly for
 * unresolved rays (UE LumenReflectionHardwareRayTracing.usf:354-368). Under
 * `ray-query`, threads iterate the Morton Z-order compacted ray list via indirect
 * dispatch (UE LumenReflectionTracing.usf:288-408). */
const REFLECTION_HIT_LIGHTING_WGSL = `
struct Light { positionKind: vec4f, radiance: vec4f, directionRange: vec4f, cone: vec4f }
@group(0) @binding(17) var<uniform> lights: array<Light,32>;
@group(0) @binding(18) var<storage,read> cardDirect: array<vec4f>;
const HIT_INV_PI = 0.318309886183790671538;
fn hitDistanceAttenuation(dSq: f32, invRangeSq: f32, decay: f32) -> f32 {
 let safe=max(dSq,1e-4);
 let w=clamp(1.0-(safe*invRangeSq)*(safe*invRangeSq),0.0,1.0);
 if(decay==2.0){return w*w/safe;}
 if(decay==0.0){return w*w;}
 let ld=log2(safe);
 if(ld<0.0&&decay>=2.0*log2(1e-4)/ld){return w*w/1e-4;}
 if(ld>0.0&&decay>=254.0/ld){return 0.0;}
 return w*w/max(pow(safe,0.5*decay),1e-4);
}
fn hitSpotAttenuation(light: Light, pos: vec3f) -> f32 {
 let toL=light.positionKind.xyz-pos;let dSq=dot(toL,toL);
 let enc=bitcast<u32>(light.radiance.w);let decay=select(bitcast<f32>(enc),2.0,enc==0u);
 let dist=hitDistanceAttenuation(dSq,light.directionRange.w,decay);
 let dir=normalize(select(vec3f(0,0,-1),toL,dSq>1e-4));
 let c=dot(dir,-normalize(light.directionRange.xyz));
 let cone=select(smoothstep(light.cone.y,light.cone.x,c),step(light.cone.y,c),light.cone.x<=light.cone.y);
 return dist*cone;
}
// UE 5.8 LumenReflections Hit Lighting: evaluate full Cook-Torrance GGX direct
// specular + energy-conserving diffuse with 1-hit hardware visibility at the exact
// HWRT hit point for glossy hits, combining with the Surface Cache multi-bounce
// indirect (cardLit - cardDirect) plus emission. Single call site avoids duplicating
// lookupCardPoint registers.
fn hitGgxBrdf(
 n: vec3f, v: vec3f, l: vec3f, baseColor: vec3f, f0Color: vec3f, metallic: f32, a2: f32, ndv: f32, ndl: f32,
) -> vec3f {
 let h=normalize(v+l);
 let ndh=max(dot(n,h),0.0);
 let vdh=max(dot(v,h),0.0);
 let dDenom=ndh*ndh*(a2-1.0)+1.0;
 let dTerm=a2*HIT_INV_PI/max(dDenom*dDenom,1e-7);
 let visV=ndl*sqrt(ndv*ndv*(1.0-a2)+a2);
 let visL=ndv*sqrt(ndl*ndl*(1.0-a2)+a2);
 let vis=0.5/max(visV+visL,1e-5);
 let om=clamp(1.0-vdh,0.0,1.0);
 let om2=om*om;
 let fresnel=f0Color+(vec3f(1.0)-f0Color)*(om2*om2*om);
 let kd=(vec3f(1.0)-fresnel)*(1.0-metallic);
 return min(kd*baseColor*HIT_INV_PI+(dTerm*vis)*fresnel,vec3f(64.0));
}
fn worldReflectionHitRadiance(hit: Hit, projectionMargin: f32, ray: Ray, hitLight: bool) -> vec4f {
 let candidates=worldHitCandidates(hit);
 if(candidates.state.y!=0u||candidates.state.x==0u){return vec4f(0);}
 let lookup=lookupCardTexels(hit.position.xyz,hit.normal.xyz,candidates.ids.x,projectionMargin,hit.state.x,settings.x,settings.y);
 if(lookup.state.x!=${CardLookupStatus.mapped}u){return vec4f(0,0,0,select(0.0,-1.0,settings.z!=0u));}
 var litVal=vec3f(0);var directVal=vec3f(0);var directOk=true;
 var nearestTexel=lookup.texels.x;var nearestW=select(-1.0,lookup.weights.x,lookup.texels.x!=0xffffffffu);
 if(lookup.texels.x!=0xffffffffu&&lookup.weights.x>0.0){
  let lv=cardLit[lookup.texels.x];if(!(lv.w>0.0)){return vec4f(0,0,0,-1);}
  litVal+=lv.xyz*lookup.weights.x;
  if(hitLight){let dv=cardDirect[lookup.texels.x];if(dv.w>0.0){directVal+=dv.xyz*lookup.weights.x;}else{directOk=false;}}
 }
${(['y', 'z', 'w'] as const)
  .map(
    (c) => ` if(lookup.texels.${c}!=0xffffffffu){
  if(lookup.weights.${c}>nearestW){nearestTexel=lookup.texels.${c};nearestW=lookup.weights.${c};}
  if(lookup.weights.${c}>0.0){
   let lv=cardLit[lookup.texels.${c}];if(!(lv.w>0.0)){return vec4f(0,0,0,-1);}
   litVal+=lv.xyz*lookup.weights.${c};
   if(hitLight){let dv=cardDirect[lookup.texels.${c}];if(dv.w>0.0){directVal+=dv.xyz*lookup.weights.${c};}else{directOk=false;}}
  }
 }`,
  )
  .join('\n')}
 if(!hitLight||!directOk||frame.cards.w==0u){return vec4f(litVal,1.0);}
 let texel=nearestTexel;let width=textureDimensions(albedo).x;
 let pixel=vec2i(i32(texel%width),i32(texel/width));
 let authoredAlbedo=textureLoad(albedo,pixel,0);
 let authoredEmission=textureLoad(emission,pixel,0);
 let material=textureLoad(f0,pixel,0);
 let cardShading=decodeCardNormal(textureLoad(normal,pixel,0).xy);
 let shading=select(hit.normal.xyz,cardShading,dot(cardShading,hit.normal.xyz)>0.2);
 let baseColor=max(authoredAlbedo.xyz,vec3f(0.0));
 let roughness=clamp(authoredAlbedo.w,0.045,1.0);
 let metallic=clamp(authoredEmission.w,0.0,1.0);
 let f0Color=clamp(material.xyz,vec3f(0.0),vec3f(1.0));
 let a=roughness*roughness;let a2=max(a*a,1e-6);
 let viewDir=normalize(-ray.direction);
 let ndv=max(dot(shading,viewDir),1e-4);
 let origin=worldSurfaceOrigin(hit.position.xyz,hit.normal.xyz,frame.trace.y);
 let bias=length(origin-hit.position.xyz);
 var directRad=vec3f(0);var complete=true;
 for(var l=0u;l<frame.cards.w;l++){
  let light=lights[l];let kind=u32(light.positionKind.w);
  if(kind==0u||all(light.radiance.xyz==vec3f(0))){continue;}
  var incoming=normalize(-light.directionRange.xyz);var tMax=frame.trace.x;var scale=1.0;
  if(kind>=2u){
   let delta=light.positionKind.xyz-hit.position.xyz;let d=length(delta);
   if(light.directionRange.w>0.0&&d*d*light.directionRange.w>=1.0){continue;}
   incoming=delta/max(d,1e-8);tMax=d-bias;
   if(kind==3u){
    if(dot(-incoming,normalize(light.directionRange.xyz))<light.cone.y){continue;}
    scale=hitSpotAttenuation(light,hit.position.xyz);
   }else{
    scale=hitDistanceAttenuation(d*d,light.directionRange.w,light.radiance.w);
   }
  }
  let ndl=dot(shading,incoming);
  if(dot(hit.normal.xyz,incoming)<=0.0||ndl<=0.0){continue;}
  if(tMax>0.0){
   let vis=traceWorldVisibility(Ray(origin,0.0,incoming,tMax,vec4u(1u,0u,0u,0u)),frame.query.x,bitcast<f32>(frame.query.y));
   if(vis.state.x==${GlobalSdfQueryStatus.hit}u||vis.state.x==${GlobalSdfQueryStatus.negativeStart}u){continue;}
   if(vis.state.x!=${GlobalSdfQueryStatus.miss}u){complete=false;break;}
  }
  let brdf=hitGgxBrdf(shading,viewDir,incoming,baseColor,f0Color,metallic,a2,ndv,ndl);
  directRad+=brdf*light.radiance.xyz*(scale*ndl);
 }
 if(!complete){return vec4f(litVal,1.0);}
 let indirect=max(litVal-directVal,vec3f(0));
 return vec4f(directRad+authoredEmission.xyz+indirect,1.0);
}
`;

const irradianceFieldReflectionWgsl = (traversal: WorldTraversal) => {
  const compacted = traversal === 'ray-query';
  return `${worldTraceWgsl(
    traversal,
    `struct ReflectionRay { originWeight: vec4f, directionDistance: vec4f, fallback: vec4f }
@group(0) @binding(7) var<storage,read_write> reflectionRays: array<ReflectionRay>;
@group(0) @binding(8) var<storage,read_write> reflectionSignal: array<vec4f>;${
      compacted ? '\n@group(0) @binding(16) var<storage,read> reflectionLists: array<u32>;' : ''
    }`,
    WORLD_TRACE_SHARED_WGSL.replace(/fn probeScale[\s\S]*$/, ''),
  )}${compacted ? REFLECTION_HIT_LIGHTING_WGSL : ''}
@compute @workgroup_size(64) fn traceReflections(@builtin(global_invocation_id) gid: vec3u, @builtin(num_workgroups) groups: vec3u) {
 ${
   compacted
     ? `let t=linearId(gid,groups);
 if(arrayLength(&reflectionLists)<5u){return;}
 let rayCount=reflectionLists[2u];let tileCap=reflectionLists[3u];
 if(t>=rayCount){return;}
 let listIdx=4u+2u*tileCap+1u+t;
 if(listIdx>=arrayLength(&reflectionLists)){return;}
 let i=reflectionLists[listIdx];`
     : 'let i=linearId(gid,groups);'
 }
 if(i>=arrayLength(&reflectionSignal)||i>=arrayLength(&reflectionRays)){return;}
 let ray=reflectionRays[i];let weight=ray.originWeight.w;
 if(!(weight>0.0)){return;}
 let direction=ray.directionDistance.xyz;
 let queryRay=Ray(ray.originWeight.xyz,0.0,direction,ray.directionDistance.w,vec4u(1u,0u,0u,0u));
 let hit=traceWorld(queryRay,frame.query.x,bitcast<f32>(frame.query.y));
 let status=hit.state.x;
 var radiance=vec3f(0.0);
 var distance=0.0;
 var resolved=false;
 if(status==${GlobalSdfQueryStatus.miss}u){
  radiance=frame.environment.xyz;distance=-1.0;resolved=true;
 } else if(status==${GlobalSdfQueryStatus.hit}u){
  distance=max(hit.metrics.x,1e-4);
  if(!worldHitBackface(hit,queryRay)){
   let card=${compacted ? 'worldReflectionHitRadiance(hit,frame.trace.w,queryRay,weight>=0.5&&distance<40.0)' : 'worldCardRadiance(hit,frame.trace.w,false,queryRay)'};
   if(card.w==1.0){radiance=card.xyz;resolved=true;}
  }
 }
 if(resolved){
  reflectionRays[i].fallback=vec4f(0.0,0.0,0.0,distance);
  let signal=reflectionSignal[i];
  reflectionSignal[i]=vec4f(signal.xyz+radiance*weight,signal.w);
 } else {
  reflectionRays[i].fallback=vec4f(1.0,0.0,0.0,distance);
 }
}
`;
};

/** Coverage record of one diagnostic ray, 96 bytes:
 * state (Global SDF status, candidate flags, candidates seen, Card lookup status),
 * detail (Card index, instance id, march steps, Cards owned by the candidates),
 * metrics (t, expansion, first sampled distance, coverage),
 * normal (SDF normal, dot(direction, normal)), Card albedo/roughness, and
 * lit Card radiance (w = 1 when mapped). */
export const IRRADIANCE_FIELD_COVERAGE_BYTES = 96;

/** Diagnostic world-trace over caller rays: the exact Global SDF march, Card
 * candidate search and lookup the probe and reflection kernels consume, with
 * every intermediate outcome kept instead of folded into radiance. Bindings
 * 0-6 and 9-15 are the trace kernels'; 7 holds 48-byte rays, 8 the records. */
export const IRRADIANCE_FIELD_COVERAGE_WGSL = `
${worldTraceWgsl(
  'global-sdf',
  `struct Coverage { state: vec4u, detail: vec4u, metrics: vec4f, normal: vec4f, albedoRoughness: vec4f, radiance: vec4f }
@group(0) @binding(7) var<storage,read> coverageRays: array<Ray>;
@group(0) @binding(8) var<storage,read_write> coverage: array<Coverage>;`,
  WORLD_TRACE_SHARED_WGSL.replace(/fn probeScale[\s\S]*$/, ''),
)}
struct WorldCard { candidates: Candidates, lookup: Lookup, radiance: vec4f }
// worldCardRadiance with the candidates and the most specific failed lookup kept,
// so diagnostics classify exactly what the lighting kernels skip.
fn worldCard(hit: Hit, projectionMargin: f32, ray: Ray) -> WorldCard {
 var out=WorldCard(worldHitCandidates(hit),Lookup(vec4u(${CardLookupStatus.notSurface}u,hit.state.x,0xffffffffu,0xffffffffu),vec4f(0),vec4f(0),vec4f(0),vec4f(0),vec4u(0xffffffffu),vec4f(0)),vec4f(0));
 if(out.candidates.state.y!=0u){return out;}
 for(var k=0u;k<out.candidates.state.x;k++){
  let lookup=lookupCardPoint(hit.position.xyz,hit.normal.xyz,out.candidates.ids[k],projectionMargin,hit.state.x,settings.x,settings.y);
  if(lookup.state.x!=${CardLookupStatus.mapped}u){
   if(k==0u||lookup.state.x==${CardLookupStatus.stale}u){out.lookup=lookup;}
   continue;
  }
  out.lookup=lookup;out.radiance=worldCardRadiance(hit,projectionMargin,false,ray);
  return out;
 }
 return out;
}
@compute @workgroup_size(64) fn classifyRays(@builtin(global_invocation_id) gid: vec3u, @builtin(num_workgroups) groups: vec3u) {
 let i=linearId(gid,groups);
 if(i>=arrayLength(&coverage)||i>=arrayLength(&coverageRays)){return;}
 let ray=coverageRays[i];
 let hit=traceWorld(ray,frame.query.x,bitcast<f32>(frame.query.y));
 let status=hit.state.x;
 var out=Coverage(vec4u(status,0u,0u,${CardLookupStatus.notSurface}u),vec4u(0xffffffffu,0xffffffffu,hit.state.z,0u),hit.metrics,vec4f(hit.normal.xyz,dot(ray.direction,hit.normal.xyz)),vec4f(0),vec4f(0));
 if(status==${GlobalSdfQueryStatus.hit}u){
  let card=worldCard(hit,frame.trace.w,ray);
  out.state.y=card.candidates.state.y;out.state.z=card.candidates.state.w;out.state.w=card.lookup.state.x;
  out.detail.x=card.lookup.state.z;
  out.detail.y=select(card.candidates.ids.x,card.lookup.state.w,card.lookup.state.w!=0xffffffffu);
  var owned=0u;
  for(var c=0u;c<settings.x;c++){
   let id=cards[c].ids.x;
   for(var k=0u;k<card.candidates.state.x;k++){if(card.candidates.ids[k]==id){owned++;break;}}
  }
  out.detail.w=owned;out.albedoRoughness=card.lookup.albedoRoughness;out.radiance=card.radiance;
 }
 coverage[i]=out;
}
`;

/** Unit direction and relative solid angle (1 / |v|^3 on the octahedron) of each 8x8 texel. */
const OCT_LOBES = Array.from({ length: IRRADIANCE_FIELD_TEXELS }, (_, texel) => {
  const x = (((texel % IRRADIANCE_FIELD_OCT) + 0.5) / IRRADIANCE_FIELD_OCT) * 2 - 1;
  const y = ((Math.floor(texel / IRRADIANCE_FIELD_OCT) + 0.5) / IRRADIANCE_FIELD_OCT) * 2 - 1;
  const z = 1 - Math.abs(x) - Math.abs(y);
  const fold = (a: number, b: number) => (z < 0 ? (1 - Math.abs(b)) * (a >= 0 ? 1 : -1) : a);
  const v = [fold(x, y), fold(y, x), z] as const;
  const length = Math.hypot(...v);
  return `vec4f(${v.map((c) => (c / length).toFixed(7)).join(',')},${(1 / length ** 3).toFixed(7)})`;
}).join(',');
/** Threads per probe in `updateProbes` and `deriveProbes` (one lane per octahedral texel). */
const PROBE_THREADS = IRRADIANCE_FIELD_TEXELS;

/** One 64-thread workgroup integrates one probe (one lane per 8x8 octahedral
 * texel) with cooperative LDS ray caching and lane-sharded spherical moments
 * (zero local-array register spills, bit-exact summation order). Rays splat
 * into the 8x8 signed angular level (the hysteresis authority) and the depth
 * moments with the same cos^16 kernel. Skipped and backface rays carry zero
 * radiance, so the ray loop is branch-free. `deriveProbes` re-derives the
 * other two levels from LDS. */
export const IRRADIANCE_FIELD_UPDATE_WGSL = `
@group(0) @binding(0) var<storage,read> probeRays: array<ProbeRay>;
@group(0) @binding(1) var<storage,read_write> irradiance: array<vec4f>;
@group(0) @binding(2) var<storage,read_write> moments: array<vec2f>;
@group(0) @binding(3) var<storage,read_write> probeMeta: array<vec4u>;
@group(0) @binding(4) var<uniform> probeField: Field;
@group(0) @binding(5) var<uniform> frame: Frame;
@group(0) @binding(6) var<storage,read> probeList: array<u32>;
${SHARED_WGSL}
var<workgroup> previous: vec4u;
var<workgroup> wgRayDir: array<vec4f,${PROBE_THREADS}>;
var<workgroup> wgRayRad: array<vec4f,${PROBE_THREADS}>;
var<workgroup> wgMom: array<vec4f,14>;
var<workgroup> wgFlags: vec4u;
// Centered spherical moments preserve a constant signal exactly. Only a full
// spherical sample can supply the low-order reconstruction correction; partial
// support keeps the original normalized angular splat.
fn momentTerm(lane: u32, value: vec3f, direction: vec3f) -> vec3f {
 switch(lane){
  case 1u: { return value; }
  case 2u: { return direction; }
  case 3u: { return direction*direction; }
  case 4u: { return vec3f(direction.x*direction.y,direction.y*direction.z,direction.z*direction.x); }
  case 5u: { return value*direction.x; }
  case 6u: { return value*direction.y; }
  case 7u: { return value*direction.z; }
  case 8u: { return value*(direction.x*direction.x); }
  case 9u: { return value*(direction.y*direction.y); }
  case 10u: { return value*(direction.z*direction.z); }
  case 11u: { return value*(direction.x*direction.y); }
  case 12u: { return value*(direction.y*direction.z); }
  default: { return value*(direction.z*direction.x); }
 }
}
fn radianceMomentCorrection(direction: vec3f) -> vec3f {
 let count=wgMom[0].x;
 if(count!=f32(frame.schedule.z)||!(count>0.0)){return vec3f(0);}
 let mean=wgMom[1].xyz/count;let diagonal=direction*direction;
 let off=vec3f(direction.x*direction.y,direction.y*direction.z,direction.z*direction.x);
 let first=wgMom[5].xyz*direction.x+wgMom[6].xyz*direction.y+wgMom[7].xyz*direction.z-mean*dot(wgMom[2].xyz,direction);
 let second=wgMom[8].xyz*diagonal.x+wgMom[9].xyz*diagonal.y+wgMom[10].xyz*diagonal.z+2.0*(wgMom[11].xyz*off.x+wgMom[12].xyz*off.y+wgMom[13].xyz*off.z)-mean*(dot(wgMom[3].xyz,diagonal)+2.0*dot(wgMom[4].xyz,off));
 // The normalized cos^16 splat attenuates l=1 by 17/18 and l=2 by 16/19.
 // Restore the missing parts of 3<E[L*w]> and (15/2)<E[L*(n.w)^2]>.
 // This leaves the broad high-frequency noise filter and the DC gain intact.
 return first/(6.0*count)+second*(22.5/(19.0*count));
}
fn octSurface(texel: u32) -> vec3f {
 let p=(vec2f(f32(texel%${IRRADIANCE_FIELD_OCT}u),f32(texel/${IRRADIANCE_FIELD_OCT}u))+vec2f(0.5))/${IRRADIANCE_FIELD_OCT}.0*2.0-vec2f(1.0);
 var n=vec3f(p,1.0-abs(p.x)-abs(p.y));
 if(n.z<0.0){n=vec3f((vec2f(1)-abs(n.yx))*select(vec2f(-1),vec2f(1),n.xy>=vec2f(0)),n.z);}
 return n;
}
fn storeTexel(probe: u32, texel: u32, radiance: vec3f, depth: vec2f, weight: f32, depthWeight: f32, direction: vec3f, isFirst: bool, h: f32, noUnlit: bool) {
 let level0=probe*${IRRADIANCE_FIELD_PROBE_STRIDE}u+${IRRADIANCE_FIELD_TEXELS}u+texel;
 let index=probe*${IRRADIANCE_FIELD_TEXELS}u+texel;
 // A recycled block must not leak its previous radiance into the derivation.
 if(weight>0.0){
  let stored=select(irradiance[level0],vec4f(0),isFirst);
  // The low-order reconstruction correction is signed. Clamping individual
  // angular samples before cosine convolution breaks constant-shift invariance
  // and injects energy. Keep this intermediate linear; public cache queries
  // impose nonnegativity after angular, spatial and clipmap reconstruction.
  let fresh=radiance/weight+radianceMomentCorrection(direction);
  let updated=vec4f(select(mix(fresh,stored.xyz,h),fresh,stored.w==0.0),1.0);
  // Missing Card radiance is not a black observation. Preserve a valid cache;
  // first/invalid texels retain the existing partial initialization policy.
  irradiance[level0]=select(stored,updated,noUnlit||stored.w==0.0);
 } else if(isFirst){irradiance[level0]=vec4f(0);}
 if(depthWeight>0.0){
  let freshDepth=depth/depthWeight;
  moments[index]=select(mix(freshDepth,moments[index],h),freshDepth,isFirst);
 } else if(isFirst){moments[index]=vec2f(0);}
}
@compute @workgroup_size(${PROBE_THREADS}) fn updateProbes(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_index) lane: u32, @builtin(num_workgroups) groups: vec3u) {
 let slot=wid.x+wid.y*groups.x;
 if(slot>=frame.schedule.y){return;}
 let entry=probeList[slot];let probe=entry&PROBE_INDEX;
 if(lane==0u){previous=probeMeta[probe];}
 let old=workgroupUniformLoad(&previous);
 let restart=restartProbePlacement(entry,old);
 let rays=frame.schedule.z;let depthClamp=probeField.bias.z*probeScale(probe);
 let far=farRadianceProbeField();
 var backfaces=0u;var traced=0u;var litCount=0u;var momCount=0.0;var momAcc=vec3f(0);
 // Relocation evidence: the closest backface beyond the origin and the Global
 // SDF escape of a negative start.
 var back=depthClamp;var backDirection=vec3f(0);var escape=vec3f(0);
 let direction=normalize(octSurface(lane));
 var radiance=vec3f(0);var depth=vec2f(0);var weight=0.0;var depthWeight=0.0;
 let rayBase=slot*rays;
 for(var base=0u;base<rays;base+=${PROBE_THREADS}u){
  let chunk=min(rays-base,${PROBE_THREADS}u);
  if(lane<chunk){
   let ray=probeRays[rayBase+base+lane];
   wgRayDir[lane]=ray.directionStatus;
   wgRayRad[lane]=ray.radianceDistance;
  }
  workgroupBarrier();
  for(var r=0u;r<chunk;r++){
   let dirStatus=wgRayDir[r];let radDist=wgRayRad[r];
   let status=u32(dirStatus.w);
   let isBack=status==${IrradianceFieldRayStatus.backface}u;
   // Unlit hits (non-resident Cards) shape depth only; radiance keeps its history.
   let lit=select(0.0,1.0,status<${IrradianceFieldRayStatus.backface}u);
   // The normalized octahedral UV-to-solid-angle Jacobian is proportional to
   // the cube of the decoded direction's L1 norm. Near rays are equal-angle.
   var measure=1.0;
   if(far){
    let octL1=dot(abs(dirStatus.xyz),vec3f(1.0));
    measure=octL1*octL1*octL1;
   }
   let live=status<${IrradianceFieldRayStatus.backface}u||status==${IrradianceFieldRayStatus.unlit}u;
   // DDGI backface depth moments: backfaces never inject radiance (lit == 0),
   // but still record occluder distance so Chebyshev visibility blocks probes
   // behind single-sided walls or below floors from leaking sky/void light.
   let hasDepth=live||(isBack&&radDist.w>0.0);
   let d=min(radDist.w,depthClamp);let moment=vec2f(d,d*d);
   if(lane==0u){
    traced+=u32(status!=${IrradianceFieldRayStatus.skip}u);
    backfaces+=u32(isBack);
    litCount+=u32(lit);
    if(lit>0.0&&!far){momCount+=1.0;}
    if(isBack&&d>0.0&&d<back){back=d;backDirection=dirStatus.xyz;}
    if(isBack&&d==0.0&&any(radDist.xyz!=vec3f(0))){escape=radDist.xyz;}
   }else if(!far&&lane<14u&&lit>0.0){
    momAcc+=momentTerm(lane,radDist.xyz,dirStatus.xyz);
   }
   let c=select(0.0,max(dot(direction,dirStatus.xyz),0.0),hasDepth);
   let c2=c*c;let c4=c2*c2;let c8=c4*c4;let w=c8*c8*measure;
   radiance+=radDist.xyz*(w*lit);depth+=moment*w;weight+=w*lit;depthWeight+=w;
  }
  if(base+${PROBE_THREADS}u<rays){workgroupBarrier();}
 }
 if(lane==0u){
  wgMom[0]=vec4f(momCount,0.0,0.0,0.0);
  // traced excludes skip; known radiance plus backfaces excludes unlit only.
  // Keep skip/backface policy unchanged while separating missing Card lighting.
  wgFlags=vec4u(u32(litCount+backfaces==traced),0u,0u,0u);
 }else if(lane<14u){
  wgMom[lane]=vec4f(momAcc,0.0);
 }
 workgroupBarrier();
 let noUnlit=wgFlags.x!=0u;
 let isFirst=old.x==0u||restart;
 let h=select(frame.environment.w,min(frame.environment.w,0.5),(entry&PROBE_FAST)!=0u);
 storeTexel(probe,lane,radiance,depth,weight,depthWeight,direction,isFirst,h,noUnlit);
 if(lane==0u){
  let spacing=probeField.originSpacing.w*probeScale(probe);
  let clearance=${IRRADIANCE_FIELD_RELOCATION.clearance}*spacing;let limit=${IRRADIANCE_FIELD_RELOCATION.limit}*spacing;
  let offset=select(probeOffset(old,spacing),vec3f(0),restart);
  // Far transport starts outside the probe's local placement interval.
  // Its backfaces do not provide evidence that the probe origin is inside geometry.
  let inside=!far&&traced>0u&&backfaces*4u>traced;
  // Inside geometry: step out through the closest backface (or the SDF escape)
  // plus the clearance. Open-space probes stay on the lattice: thin walls next to
  // them are resolved by the trace (probeSurface), not by moving the probe.
  var moved=offset;
  if(inside&&any(escape!=vec3f(0))){moved=offset+escape+normalize(escape)*clearance;}
  else if(inside&&back<depthClamp){moved=offset+backDirection*(back+clearance);}
  moved=clamp(moved,vec3f(-limit),vec3f(limit));
  let relocated=length(moved-offset)>${IRRADIANCE_FIELD_RELOCATION.restart}*spacing;
  var state=${IrradianceFieldProbeState.untraced}u;
  if(relocated){state=${IrradianceFieldProbeState.relocated}u;}
  else if(inside){state=${IrradianceFieldProbeState.inside}u;}
  else if(traced>0u){state=${IrradianceFieldProbeState.active}u;}
  // A relocated probe restarts its history at the next update (updates = 0).
  let updates=select(select(old.x,0u,restart)+select(0u,1u,traced>0u),0u,relocated);
  // Bounded in spacings, not world units: large legal fields must not saturate f16.
  let normalized=moved/spacing;
  probeMeta[probe]=vec4u(updates,state,pack2x16float(normalized.xy),pack2x16float(vec2f(normalized.z,0.0)));
 }
}
`;

/** Re-derives the irradiance level and the 4x4 radiance prefilter from the
 * filtered radiance level every update (SSOT), in the same pass as
 * `updateProbes`. One 64-thread workgroup cooperatively loads the 64 solid-angle
 * weighted radiance texels into LDS once (9x fewer global loads), convolves
 * all 64 irradiance texels in parallel, and derives the 16 4x4 prefilter texels
 * directly from LDS. */
export const IRRADIANCE_FIELD_DERIVE_WGSL = `
@group(0) @binding(1) var<storage,read_write> irradiance: array<vec4f>;
@group(0) @binding(4) var<uniform> probeField: Field;
@group(0) @binding(5) var<uniform> frame: Frame;
@group(0) @binding(6) var<storage,read> probeList: array<u32>;
${SHARED_WGSL}
const OCT_LOBE=array<vec4f,${IRRADIANCE_FIELD_TEXELS}>(${OCT_LOBES});
var<workgroup> wgRad: array<vec4f,${IRRADIANCE_FIELD_TEXELS}>;
@compute @workgroup_size(${PROBE_THREADS}) fn deriveProbes(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_index) lane: u32, @builtin(num_workgroups) groups: vec3u) {
 let slot=wid.x+wid.y*groups.x;
 if(slot>=frame.schedule.y){return;}
 let probe=probeList[slot]&PROBE_INDEX;
 let block=probe*${IRRADIANCE_FIELD_PROBE_STRIDE}u;
 let level0=block+${IRRADIANCE_FIELD_TEXELS}u;
 let stored=irradiance[level0+lane];
 let sa=select(0.0,OCT_LOBE[lane].w,stored.w>0.0);
 wgRad[lane]=vec4f(stored.xyz*sa,sa);
 workgroupBarrier();
 let direction=OCT_LOBE[lane].xyz;
 var e=vec3f(0);var ew=0.0;
 for(var j=0u;j<${IRRADIANCE_FIELD_TEXELS}u;j++){
  let rad=wgRad[j];
  let c=max(dot(direction,OCT_LOBE[j].xyz),0.0);
  e+=rad.xyz*c;ew+=rad.w*c;
 }
 if(ew>0.0){irradiance[block+lane]=vec4f(e/ew,1.0);} else {irradiance[block+lane]=vec4f(0);}
 if(lane<${IRRADIANCE_FIELD_MIP_TEXELS}u){
  let m=vec2u(lane%${IRRADIANCE_FIELD_OCT / 2}u,lane/${IRRADIANCE_FIELD_OCT / 2}u)*2u;
  let s0=m.y*${IRRADIANCE_FIELD_OCT}u+m.x;
  let s1=s0+1u;
  let s2=s0+${IRRADIANCE_FIELD_OCT}u;
  let s3=s2+1u;
  let r0=wgRad[s0];let r1=wgRad[s1];let r2=wgRad[s2];let r3=wgRad[s3];
  let mip=r0.xyz+r1.xyz+r2.xyz+r3.xyz;
  let weight=r0.w+r1.w+r2.w+r3.w;
  if(weight>0.0){irradiance[block+${IRRADIANCE_FIELD_TEXELS * 2}u+lane]=vec4f(mip/weight,1.0);}
  else {irradiance[block+${IRRADIANCE_FIELD_TEXELS * 2}u+lane]=vec4f(0);}
 }
}
`;

export type Binding =
  | 'uniform'
  | 'storage'
  | 'read'
  | 'float'
  | 'filtered-float'
  | 'storage-rgba16float'
  | 'storage-r32float'
  | 'depth'
  | 'uint'
  | 'tlas';

function layoutEntry(binding: number, kind: Binding) {
  if (kind === 'tlas') return { binding, visibility: 4, accelerationStructure: {} };
  if (kind === 'storage-rgba16float' || kind === 'storage-r32float') {
    return {
      binding,
      visibility: 4,
      storageTexture: {
        format: kind === 'storage-r32float' ? ('r32float' as const) : ('rgba16float' as const),
        access: 'write-only' as const,
      },
    };
  }
  if (kind === 'filtered-float') {
    return { binding, visibility: 4, texture: { sampleType: 'float' as const } };
  }
  return kind === 'float' || kind === 'depth' || kind === 'uint'
    ? {
        binding,
        visibility: 4,
        texture: {
          sampleType:
            kind === 'depth'
              ? ('depth' as const)
              : kind === 'uint'
                ? ('uint' as const)
                : ('unfilterable-float' as const),
        },
      }
    : {
        binding,
        visibility: 4,
        buffer: {
          type:
            kind === 'uniform'
              ? ('uniform' as const)
              : kind === 'storage'
                ? ('storage' as const)
                : ('read-only-storage' as const),
        },
      };
}

export function createComputeLayout(
  device: RhiDevice,
  bindings: readonly (readonly [number, Binding, name?: string])[],
  fixed?: readonly BindGroupLayoutEntry[],
): Result<BindGroupLayout, RhiError> {
  const entries: BindGroupLayoutEntry[] = bindings.map(([binding, kind]) =>
    layoutEntry(binding, kind),
  );
  if (fixed !== undefined) entries.push(...fixed);
  return device.createBindGroupLayout({ entries });
}

/** Binding names of the TS-owned kernels; textures use the Card atlas plane names. */
export type IrradianceFieldKernelInput =
  | WorldTraversalInput
  | 'cards'
  | 'cardSettings'
  | 'lights'
  | 'frame'
  | 'field'
  | 'surfaces'
  | 'cardReceivers'
  | 'cardPrimitiveIndex'
  | 'cardLit'
  | CardRadiosityInput
  | 'probeRays'
  | 'irradiance'
  | 'moments'
  | 'meta'
  | 'probeList'
  | 'probeOrigins'
  | 'reflectionRays'
  | 'reflectionSignal'
  | 'reflectionLists'
  | 'albedoRoughness'
  | 'normals'
  | 'emissionMetallic'
  | 'f0Validity'
  | 'depth';

export type CardRadiosityInput =
  | 'cardDirect'
  | 'cardRadiosityFrame'
  | 'cardRadiosityPages'
  | 'cardRadiosityOrigins'
  | 'cardRadiosityBounce'
  | 'cardRadiosityIndirect'
  | 'cardRadiosityRays'
  | 'cardRadiosityFiltered'
  | 'cardRadiositySh'
  | 'cardRadiosityMeta'
  | 'cardRadiosityVisibility';

export type IrradianceFieldKernelStage =
  | keyof ReturnType<typeof cardRadiosityKernelSources>
  | 'cardSurface'
  | 'placeProbes'
  | 'traceProbes'
  | 'updateProbes'
  | 'deriveProbes'
  | 'traceReflections';

type Roster = readonly (readonly [number, Binding, IrradianceFieldKernelInput])[];
const CARD_ATLAS_ROSTER: Roster = [
  [10, 'uniform', 'cardSettings'],
  [11, 'float', 'albedoRoughness'],
  [12, 'float', 'normals'],
  [13, 'float', 'emissionMetallic'],
  [14, 'float', 'f0Validity'],
  [15, 'depth', 'depth'],
];
/** World-trace stages: traversal slots 0..4, then Cards, records, frame, atlas. */
const worldTraceRoster = (traversal: WorldTraversal, records: Roster): Roster => [
  ...WORLD_TRAVERSAL_ROSTER[traversal],
  [5, 'read', 'cards'],
  [6, 'read', 'cardLit'],
  ...records,
  [9, 'uniform', 'frame'],
  ...CARD_ATLAS_ROSTER,
];

const stages = (traversal: WorldTraversal): Record<IrradianceFieldKernelStage, Roster> => ({
  prepareCardRadiosityBounce: [
    [0, 'uniform', 'cardRadiosityFrame'],
    [1, 'read', 'surfaces'],
    [2, 'read', 'cardDirect'],
    [3, 'read', 'cardRadiosityIndirect'],
    [4, 'storage', 'cardRadiosityBounce'],
    [5, 'read', 'cardRadiosityMeta'],
  ],
  placeCardRadiosity: [
    [0, 'uniform', 'cardRadiosityFrame'],
    [1, 'read', 'cardRadiosityPages'],
    [2, 'read', 'surfaces'],
    [3, 'storage', 'cardRadiosityOrigins'],
    [4, 'float', 'normals'],
  ],
  traceCardRadiosity: worldTraceRoster(traversal, [
    [7, 'storage', 'cardRadiosityRays'],
    [8, 'uniform', 'cardRadiosityFrame'],
    [16, 'read', 'cardRadiosityOrigins'],
  ]).map(([binding, kind, name]) => [
    binding,
    kind,
    name === 'cardLit' ? 'cardRadiosityBounce' : name,
  ]),
  filterCardRadiosity: [
    [0, 'uniform', 'cardRadiosityFrame'],
    [1, 'read', 'cardRadiosityPages'],
    [2, 'read', 'cardRadiosityRays'],
    [3, 'storage', 'cardRadiosityFiltered'],
    [4, 'read', 'cardRadiosityOrigins'],
    [5, 'read', 'cardRadiosityVisibility'],
  ],
  visibilityCardRadiosity: [
    ...WORLD_TRAVERSAL_ROSTER[traversal],
    [5, 'read', 'cardRadiosityPages'],
    [6, 'read', 'surfaces'],
    [7, 'read', 'cardRadiosityOrigins'],
    [8, 'storage', 'cardRadiosityVisibility'],
    [9, 'uniform', 'frame'],
    [10, 'uniform', 'cardRadiosityFrame'],
    [11, 'float', 'normals'],
  ],
  integrateCardRadiosity: [
    [0, 'uniform', 'cardRadiosityFrame'],
    [1, 'read', 'cardRadiosityPages'],
    [2, 'read', 'cardRadiosityFiltered'],
    [3, 'storage', 'cardRadiositySh'],
    [4, 'storage', 'cardRadiosityMeta'],
  ],
  resolveCardRadiosity: [
    [0, 'uniform', 'cardRadiosityFrame'],
    [1, 'read', 'surfaces'],
    [2, 'read', 'cardDirect'],
    [3, 'storage', 'cardLit'],
    [4, 'read', 'cardRadiositySh'],
    [5, 'read', 'cardRadiosityMeta'],
    [6, 'read', 'cardRadiosityOrigins'],
    [7, 'storage', 'cardRadiosityIndirect'],
    [8, 'read', 'cardRadiosityVisibility'],
  ],
  traceProbes: [
    ...worldTraceRoster(traversal, [
      [7, 'storage', 'probeRays'],
      [8, 'uniform', 'field'],
    ]),
    [16, 'read', 'probeOrigins'],
  ],
  placeProbes: [
    [0, 'read', 'probeList'],
    [1, 'read', 'meta'],
    [2, 'uniform', 'field'],
    [3, 'uniform', 'frame'],
    [4, 'storage', 'probeOrigins'],
  ],
  traceReflections: [
    ...worldTraceRoster(traversal, [
      [7, 'storage', 'reflectionRays'],
      [8, 'storage', 'reflectionSignal'],
    ]),
    ...(traversal === 'ray-query'
      ? ([
          [16, 'read', 'reflectionLists'],
          [17, 'uniform', 'lights'],
          [18, 'read', 'cardDirect'],
        ] as const)
      : []),
  ],
  cardSurface: [
    ...WORLD_TRAVERSAL_ROSTER[traversal],
    [5, 'read', 'cards'],
    [6, 'uniform', 'lights'],
    [7, 'uniform', 'frame'],
    [8, 'uniform', 'cardSettings'],
    [9, 'storage', 'surfaces'],
    [10, 'float', 'albedoRoughness'],
    [11, 'float', 'normals'],
    [12, 'float', 'emissionMetallic'],
    [13, 'float', 'f0Validity'],
    [14, 'depth', 'depth'],
    ...(traversal === 'global-sdf'
      ? ([
          [15, 'read', 'cardReceivers'],
          [16, 'uint', 'cardPrimitiveIndex'],
        ] as const)
      : []),
  ],
  updateProbes: [
    [0, 'read', 'probeRays'],
    [1, 'storage', 'irradiance'],
    [2, 'storage', 'moments'],
    [3, 'storage', 'meta'],
    [4, 'uniform', 'field'],
    [5, 'uniform', 'frame'],
    [6, 'read', 'probeList'],
  ],
  deriveProbes: [
    [1, 'storage', 'irradiance'],
    [4, 'uniform', 'field'],
    [5, 'uniform', 'frame'],
    [6, 'read', 'probeList'],
  ],
});

/** The descriptor and graph access roster share this source-owned authority. */
export function irradianceFieldKernelBindings(
  traversal: WorldTraversal,
  stage: IrradianceFieldKernelStage,
) {
  return stages(traversal)[stage];
}

/** Kernel sources of one world traversal: Card light visibility, probe rays and
 * Lite reflections all trace through the same `traceWorld` seam. */
export function irradianceFieldKernelWgsl(
  traversal: WorldTraversal,
): Record<IrradianceFieldKernelStage, string> {
  return {
    ...cardRadiosityKernelSources(
      (records) =>
        worldTraceWgsl(
          traversal,
          records,
          WORLD_TRACE_SHARED_WGSL.replace(/fn probeScale[\s\S]*$/, ''),
        ),
      SHARED_WGSL,
      (records) => `${worldTraversalWgsl(traversal)}
${WORLD_TRACE_SHARED_WGSL.replace(/fn probeScale[\s\S]*$/, '')}
${records}
fn worldSceneExpected()->vec4u{return frame.expectedSource;}
`,
    ),
    cardSurface: irradianceFieldCardSurfaceWgsl(traversal),
    placeProbes: IRRADIANCE_FIELD_PLACE_WGSL,
    traceProbes: irradianceFieldTraceWgsl(traversal),
    updateProbes: IRRADIANCE_FIELD_UPDATE_WGSL,
    deriveProbes: IRRADIANCE_FIELD_DERIVE_WGSL,
    traceReflections: irradianceFieldReflectionWgsl(traversal),
  };
}

/** Group-0 bind-group entry for one roster slot; buffers bind whole unless `size` narrows them. */
export function kernelResource(
  binding: number,
  kind: Binding,
  value: TextureView | Tlas | { readonly buffer: Buffer; readonly size?: number },
): BindGroupEntry {
  switch (kind) {
    case 'tlas':
      return { binding, resource: { kind: 'accelerationStructure', value: value as Tlas } };
    case 'float':
    case 'filtered-float':
    case 'storage-rgba16float':
    case 'storage-r32float':
    case 'depth':
    case 'uint':
      return { binding, resource: { kind: 'textureView', value: value as TextureView } };
    case 'uniform':
    case 'storage':
    case 'read':
      return {
        binding,
        resource: {
          kind: 'buffer',
          value: value as { readonly buffer: Buffer; readonly size?: number },
        },
      };
  }
}

/** Splits a linear thread count into a dispatch within the per-dimension limit. */
export function linearDispatch(device: RhiDevice, threads: number): readonly [number, number] {
  const groups = Math.ceil(threads / 64);
  const max = device.limits.maxComputeWorkgroupsPerDimension;
  const x = Math.min(groups, max);
  return [x, Math.ceil(groups / x)];
}

export async function createIrradianceFieldKernel(
  device: RhiDevice,
  stage: IrradianceFieldKernelStage,
  module: ShaderModule,
  traversal: WorldTraversal,
) {
  const roster = irradianceFieldKernelBindings(traversal, stage);
  const layout = createComputeLayout(device, roster);
  if (!layout.ok) return layout;
  const pipeline = await prepareRayKernel(
    device,
    module,
    layout.value,
    `irradiance-field.${stage}`,
    stage,
  );
  if (!pipeline.ok) return pipeline;
  const bind = (
    pass: RhiComputePassEncoder,
    resolve: (
      name: IrradianceFieldKernelInput,
    ) => TextureView | Tlas | { readonly buffer: Buffer; readonly size?: number },
  ): Result<void, RhiError> => {
    const group = device.createBindGroup({
      layout: layout.value,
      entries: roster.map(([binding, kind, name]) => kernelResource(binding, kind, resolve(name))),
    });
    if (!group.ok) return group;
    pass.setPipeline(pipeline.value);
    pass.setBindGroup(0, group.value);
    return ok(undefined);
  };
  return ok({
    /** The stage's roster, declared by the caller as graph accesses. */
    bindings: roster,
    /** `work` is tile texels or probe rays; the update and derive stages dispatch one group per probe. */
    record(
      pass: RhiComputePassEncoder,
      resolve: (
        name: IrradianceFieldKernelInput,
      ) => TextureView | Tlas | { readonly buffer: Buffer; readonly size?: number },
      work: number,
    ): Result<void, RayReferenceError | RhiError> {
      if (!Number.isSafeInteger(work) || work < 1)
        return rayReferenceFailure(`irradiance field ${stage} requires positive work`);
      const bound = bind(pass, resolve);
      if (!bound.ok) return bound;
      if (stage === 'updateProbes' || stage === 'deriveProbes') {
        const max = device.limits.maxComputeWorkgroupsPerDimension;
        const x = Math.min(work, max);
        pass.dispatchWorkgroups(x, Math.ceil(work / x));
      } else {
        const [x, y] = linearDispatch(device, work);
        pass.dispatchWorkgroups(x, y);
      }
      return ok(undefined);
    },
    recordIndirect(
      pass: RhiComputePassEncoder,
      resolve: (
        name: IrradianceFieldKernelInput,
      ) => TextureView | Tlas | { readonly buffer: Buffer; readonly size?: number },
      indirectBuffer: Buffer,
      indirectOffset: number,
      fallbackWork: number,
    ): Result<void, RayReferenceError | RhiError> {
      const bound = bind(pass, resolve);
      if (!bound.ok) return bound;
      if (device.caps.indirectDrawing) {
        pass.dispatchWorkgroupsIndirect(indirectBuffer, indirectOffset);
      } else {
        const [x, y] = linearDispatch(device, fallbackWork);
        pass.dispatchWorkgroups(x, y);
      }
      return ok(undefined);
    },
  });
}

/** Entry points of the published `forgeax_ray::irradiance_field` module. */
export type IrradianceFieldViewStage =
  | 'lightCards'
  | 'radiateCards'
  | 'gatherField'
  | 'upsampleField'
  | 'initReflectionIndirectArgs'
  | 'gatherRoughReflections'
  | 'generateFieldReflections'
  | 'setupReflectionTraceArgs'
  | 'resolveReflectionFallbacks'
  | 'copyRoughReflectionTiles'
  | 'accumulateFieldReflections'
  | 'filterFieldReflections';
const VIEW_DEPTH_PREFIX: readonly (readonly [number, Binding])[] = [
  [0, 'uniform'],
  [6, 'depth'],
  [7, 'uint'],
  [8, 'uniform'],
];
const VIEW_STAGES: Record<IrradianceFieldViewStage, readonly (readonly [number, Binding])[]> = {
  lightCards: [
    [0, 'uniform'],
    [1, 'uniform'],
    [2, 'read'],
    [3, 'storage'],
  ],
  radiateCards: [
    [0, 'uniform'],
    [2, 'read'],
    [4, 'read'],
    [5, 'storage'],
  ],
  gatherField: [...VIEW_DEPTH_PREFIX, [9, 'storage']],
  upsampleField: [...VIEW_DEPTH_PREFIX, [10, 'read'], [11, 'storage']],
  initReflectionIndirectArgs: [[23, 'storage']],
  gatherRoughReflections: [...VIEW_DEPTH_PREFIX, [21, 'storage']],
  generateFieldReflections: [
    ...VIEW_DEPTH_PREFIX,
    [12, 'storage'],
    [13, 'storage'],
    [22, 'read'],
    [23, 'storage'],
    [25, 'storage'],
  ],
  setupReflectionTraceArgs: [
    [0, 'uniform'],
    [23, 'storage'],
    [25, 'storage'],
  ],
  resolveReflectionFallbacks: [
    ...VIEW_DEPTH_PREFIX,
    [13, 'storage'],
    [20, 'read'],
    [22, 'read'],
    [26, 'read'],
  ],
  copyRoughReflectionTiles: [
    [0, 'uniform'],
    [14, 'read'],
    [16, 'storage'],
    [19, 'storage'],
    [26, 'read'],
  ],
  accumulateFieldReflections: [
    ...VIEW_DEPTH_PREFIX,
    [14, 'read'],
    [15, 'read'],
    [16, 'storage'],
    [17, 'float'],
    [20, 'read'],
    [26, 'read'],
    [29, 'storage'],
    [30, 'read'],
  ],
  filterFieldReflections: [
    [0, 'uniform'],
    [8, 'uniform'],
    [18, 'read'],
    [19, 'storage'],
    [26, 'read'],
    [30, 'read'],
  ],
};
/** Stages that sample the probe field through the shared group(1). */
const FIELD_SAMPLING_STAGES: ReadonlySet<IrradianceFieldViewStage> = new Set([
  'radiateCards',
  'gatherField',
  'upsampleField',
  'gatherRoughReflections',
  'generateFieldReflections',
  'resolveReflectionFallbacks',
]);
/** `forgeax_ray::irradiance_field_sample` group(1): field uniform, irradiance, moments, meta. */
export const IRRADIANCE_FIELD_SAMPLE_BINDINGS = [
  [0, 'uniform'],
  [1, 'read'],
  [2, 'read'],
  [3, 'read'],
] as const;

/** Buffers bind whole unless `size` narrows them; texture slots take a view. */
export type IrradianceFieldViewResource =
  | { readonly buffer: Buffer; readonly size?: number }
  | TextureView;

/** One compute pipeline per published entry; the sample group is shared and
 * built once per field generation by the owner. */
export function createIrradianceFieldSampleLayout(device: RhiDevice, mode: 'live' | 'baked') {
  return device.createBindGroupLayout({
    entries: [
      ...IRRADIANCE_FIELD_SAMPLE_BINDINGS.map(([binding, kind]) => layoutEntry(binding, kind)),
      ...(mode === 'live'
        ? [
            { binding: 4, visibility: 4, buffer: { type: 'uniform' as const } },
            {
              binding: 5,
              visibility: 4,
              texture: { sampleType: 'unfilterable-float' as const, viewDimension: '3d' as const },
            },
            {
              binding: 6,
              visibility: 4,
              texture: { sampleType: 'uint' as const, viewDimension: '2d' as const },
            },
          ]
        : []),
    ],
  });
}

const CARD_VIEW_STAGES = ['lightCards', 'radiateCards'] as const;
// Keep `generateFieldReflections` first so pipeline-layout order assertions on
// the field-sampling reflection stage remain stable.
const REFLECTION_VIEW_STAGES = [
  'generateFieldReflections',
  'initReflectionIndirectArgs',
  'gatherRoughReflections',
  'setupReflectionTraceArgs',
  'resolveReflectionFallbacks',
  'copyRoughReflectionTiles',
  'accumulateFieldReflections',
  'filterFieldReflections',
] as const;

function fieldViewProgram(
  stage: IrradianceFieldViewStage,
  mode: 'live' | 'baked',
  radiosity: boolean,
) {
  if (stage === 'radiateCards' && !radiosity)
    return { entryPoint: 'copyDirectCards', samplesField: false };
  const entryPoint =
    mode === 'baked' && (stage === 'gatherField' || stage === 'upsampleField')
      ? stage.replace('Field', 'BakedField')
      : stage;
  return { entryPoint, samplesField: FIELD_SAMPLING_STAGES.has(stage) };
}

async function createFieldViewKernels<Stage extends IrradianceFieldViewStage>(
  device: RhiDevice,
  module: ShaderModule,
  mode: 'live' | 'baked',
  sampleLayout: BindGroupLayout,
  selected: readonly Stage[],
  radiosity: boolean,
  overrides?: Partial<
    Record<Stage, { readonly module: ShaderModule; readonly entryPoint: string }>
  >,
) {
  const kernels = {} as Record<
    Stage,
    {
      record(
        pass: RhiComputePassEncoder,
        resources: readonly IrradianceFieldViewResource[],
        sample: BindGroup | undefined,
        threads: number,
      ): Result<void, RhiError>;
      recordGroups(
        pass: RhiComputePassEncoder,
        resources: readonly IrradianceFieldViewResource[],
        sample: BindGroup | undefined,
        groupsX: number,
        groupsY?: number,
      ): Result<void, RhiError>;
      recordIndirect(
        pass: RhiComputePassEncoder,
        resources: readonly IrradianceFieldViewResource[],
        sample: BindGroup | undefined,
        indirectBuffer: Buffer,
        indirectOffset: number,
        fallbackGroupsX: number,
        fallbackGroupsY?: number,
      ): Result<void, RhiError>;
    }
  >;
  for (const stage of selected) {
    const roster = VIEW_STAGES[stage];
    const layout = createComputeLayout(device, roster);
    if (!layout.ok) return layout;
    const program = fieldViewProgram(stage, mode, radiosity);
    const override = overrides?.[stage];
    const usesField = program.samplesField;
    const pipeline = await prepareRayKernel(
      device,
      override?.module ?? module,
      layout.value,
      `irradiance-field.${stage}`,
      override?.entryPoint ?? program.entryPoint,
      usesField ? sampleLayout : undefined,
    );
    if (!pipeline.ok) return pipeline;
    const bind = (
      pass: RhiComputePassEncoder,
      resources: readonly IrradianceFieldViewResource[],
      sample: BindGroup | undefined,
    ): Result<void, RhiError> => {
      const group = device.createBindGroup({
        layout: layout.value,
        entries: roster.map(([binding, kind], i) => {
          const value = resources[i];
          if (value === undefined) throw new Error(`irradiance field ${stage} missing ${binding}`);
          return kernelResource(binding, kind, value);
        }),
      });
      if (!group.ok) return group;
      pass.setPipeline(pipeline.value);
      pass.setBindGroup(0, group.value);
      if (usesField) {
        if (sample === undefined) throw new Error(`irradiance field ${stage} needs the field`);
        pass.setBindGroup(1, sample);
      }
      return ok(undefined);
    };
    kernels[stage] = {
      record(pass, resources, sample, threads) {
        const bound = bind(pass, resources, sample);
        if (!bound.ok) return bound;
        const [x, y] = linearDispatch(device, threads);
        pass.dispatchWorkgroups(x, y);
        return ok(undefined);
      },
      recordGroups(pass, resources, sample, groupsX, groupsY = 1) {
        const bound = bind(pass, resources, sample);
        if (!bound.ok) return bound;
        pass.dispatchWorkgroups(groupsX, groupsY);
        return ok(undefined);
      },
      recordIndirect(
        pass,
        resources,
        sample,
        indirectBuffer,
        indirectOffset,
        fallbackGroupsX,
        fallbackGroupsY = 1,
      ) {
        const bound = bind(pass, resources, sample);
        if (!bound.ok) return bound;
        if (device.caps.indirectDrawing) {
          pass.dispatchWorkgroupsIndirect(indirectBuffer, indirectOffset);
        } else {
          pass.dispatchWorkgroups(fallbackGroupsX, fallbackGroupsY);
        }
        return ok(undefined);
      },
    };
  }
  return ok(kernels);
}

export async function createBakedIrradianceFieldViewKernels(
  device: RhiDevice,
  module: ShaderModule,
) {
  const layout = createIrradianceFieldSampleLayout(device, 'baked');
  if (!layout.ok) return layout;
  const kernels = await createFieldViewKernels(
    device,
    module,
    'baked',
    layout.value,
    ['gatherField', 'upsampleField'] as const,
    false,
  );
  if (!kernels.ok) return kernels;
  return ok({ sampleLayout: layout.value, kernels: kernels.value });
}

/** One field owns one sample layout. Screen Probes omit the view gather;
 * switching back prepares it without resetting probe or Card history. */
export async function createIrradianceFieldViewKernels(
  device: RhiDevice,
  module: ShaderModule,
  mode: 'live' | 'baked',
  demand: {
    readonly resolution: 'full' | 'half';
    readonly radiosity: boolean;
    readonly gatherView: boolean;
    /** The owning field generation must still accept a late completion. */
    readonly current?: () => boolean;
  },
) {
  const sampleLayout = createIrradianceFieldSampleLayout(device, mode);
  if (!sampleLayout.ok) return sampleLayout;
  const basePreparation = createFieldViewKernels(
    device,
    module,
    mode,
    sampleLayout.value,
    CARD_VIEW_STAGES,
    demand.radiosity,
  );
  type Gather = Extract<
    Awaited<ReturnType<typeof createFieldViewKernels<'gatherField' | 'upsampleField'>>>,
    { ok: true }
  >['value'];
  let gather: (Pick<Gather, 'gatherField'> & Partial<Pick<Gather, 'upsampleField'>>) | undefined;
  let gathering: Promise<Result<void, RhiError>> | undefined;
  const prepareGather = (requested: boolean): Promise<Result<void, RhiError>> => {
    if (!requested || gather !== undefined) return Promise.resolve(ok(undefined));
    gathering ??= (async () => {
      const result = await createFieldViewKernels(
        device,
        module,
        mode,
        sampleLayout.value,
        demand.resolution === 'half'
          ? (['gatherField', 'upsampleField'] as const)
          : (['gatherField'] as const),
        demand.radiosity,
      );
      if (!result.ok) return result;
      if (demand.current?.() !== false) gather = result.value;
      return ok(undefined);
    })();
    return gathering;
  };
  // Both PSO groups depend only on the module and this exact sample layout.
  // Drain both on failure so the owner cannot retire with preparation orphaned.
  const [cards, sampling] = await Promise.allSettled([
    basePreparation,
    prepareGather(demand.gatherView),
  ]);
  if (cards.status === 'rejected') throw cards.reason;
  if (sampling.status === 'rejected') throw sampling.reason;
  const base = cards.value;
  if (!base.ok) return base;
  const prepared = sampling.value;
  if (!prepared.ok) return prepared;
  return ok({
    sampleLayout: sampleLayout.value,
    kernels: {
      ...base.value,
      get gatherField() {
        return gather?.gatherField;
      },
      get upsampleField() {
        return gather?.upsampleField;
      },
    },
    prepareGather,
    reflectionKernels: async (
      reflectionModule: ShaderModule,
      chebyshevGenerateModule?: ShaderModule,
    ) =>
      await createFieldViewKernels(
        device,
        reflectionModule,
        mode,
        sampleLayout.value,
        REFLECTION_VIEW_STAGES,
        true,
        chebyshevGenerateModule === undefined
          ? undefined
          : {
              gatherRoughReflections: {
                module: chebyshevGenerateModule,
                entryPoint: 'gatherRoughReflectionsChebyshev',
              },
              generateFieldReflections: {
                module: chebyshevGenerateModule,
                entryPoint: 'generateReflectionsChebyshev',
              },
              resolveReflectionFallbacks: {
                module: chebyshevGenerateModule,
                entryPoint: 'resolveReflectionFallbacksChebyshev',
              },
            },
      ),
  });
}
